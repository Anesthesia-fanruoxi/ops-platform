# -*- coding: utf-8 -*-
"""
构建服务：触发构建（快照）、取消、结果落库、步骤状态管理
"""
import os
import re
import json
import logging
import threading
from datetime import datetime

logger = logging.getLogger(__name__)

from core.db import db
from modules.cicd.models import Build, CicdFlowTemplate, BuildAgent
from modules.cicd.services.dockerfile_service import render_for_build
from modules.cicd.services import agent_service

# 构建日志目录
BUILD_LOG_DIR = os.path.join('logs', 'cicd')

# 步骤状态 Redis 读改写串行锁（多线程并发读改写会互相覆盖状态，必须原子化）
_build_json_lock = threading.RLock()

# 不能用 test：真实环境名常见就是 test，镜像命名空间/工作目录会撞车
TEST_ENV_LABEL = 'testbuild'

# 静态前端：管理端 frontend 与投放页 h5 共用同一套 clone/编译/收集/发布流水线
STATIC_FRONTEND_TYPES = ('frontend', 'h5')
BUILD_TYPES = ('backend', 'frontend', 'h5')


def is_static_frontend(project_type):
    """是否为静态前端构建（管理端或 H5）。"""
    return (project_type or '') in STATIC_FRONTEND_TYPES


def normalize_build_type(project_type, default='backend'):
    """归一化构建类型；非法值回落到 default。"""
    return project_type if project_type in BUILD_TYPES else default


def build_type_name(project_type):
    """构建类型中文名，用于报错提示。"""
    return {'frontend': '前端', 'h5': 'H5', 'backend': '后端'}.get(project_type or '', '后端')


def is_test_build(build):
    """测试构建：不绑定环境，只验证模板打包，不推镜像、不部署。"""
    if not build:
        return False
    snap = build.get_steps_snapshot() if hasattr(build, 'get_steps_snapshot') else {}
    if snap.get('test_build'):
        return True
    return build.environment_id is None and not getattr(build, 'batch_id', None)


def build_env_label(build):
    """构建所属环境名；测试构建固定为 testbuild，避免与真实环境（含名为 test 的环境）目录/镜像命名冲突。"""
    if build and build.environment:
        return build.environment.name
    if is_test_build(build):
        return TEST_ENV_LABEL
    return 'default'


def serial_lock_key(build):
    """单仓构建串行锁：正式发版按环境互斥，测试构建按项目互斥，互不影响。"""
    if not build or not build.project_id or getattr(build, 'batch_id', None):
        return None
    if is_test_build(build):
        return f'lock:test:{build.project_id}'
    if build.environment_id:
        return f'lock:env:{build.project_id}:{build.environment_id}'
    return f'lock:env:{build.project_id}:none'


def get_build_work_subdir(build):
    """计算 Agent 构建工作子目录名：{project}-{env}-{type}
    前后端隔离（type 后缀），同一 Agent 并发构建前端/后端时互不覆盖（任务推送与日志查询两端一致）
    """
    proj = build.project.name if build.project else 'unknown'
    env = build_env_label(build)
    typ = build.project_type or 'backend'
    return re.sub(r'[^A-Za-z0-9_-]', '-', f'{proj}-{env}-{typ}')

def get_build_image_namespace(build):
    """计算镜像命名空间：{project}-{env}（不含 type 后缀）
    镜像仓库路径 = {harbor}/{namespace}/{服务名}:{tag}；类型由 project_type 单独区分
    """
    proj = build.project.name if build.project else 'unknown'
    env = build_env_label(build)
    return re.sub(r'[^A-Za-z0-9_-]', '-', f'{proj}-{env}').lower()

# 动态步骤定义：根据 project_type 生成
BACKEND_STEPS = [
    {'step_no': 1, 'key': 'clone', 'name': 'Git Clone'},
    {'step_no': 2, 'key': 'build', 'name': '编译构建'},
    {'step_no': 3, 'key': 'collect', 'name': '产物收集'},
    {'step_no': 4, 'key': 'docker_build', 'name': 'Docker Build'},
    {'step_no': 5, 'key': 'docker_push', 'name': 'Docker Push'},
    {'step_no': 6, 'key': 'deploy', 'name': '部署'},
    {'step_no': 7, 'key': 'notify', 'name': 'Webhook通知'},
]

FRONTEND_STEPS = [
    {'step_no': 1, 'key': 'clone', 'name': 'Git Clone'},
    {'step_no': 2, 'key': 'build', 'name': '编译构建'},
    {'step_no': 3, 'key': 'collect', 'name': '产物收集'},
    {'step_no': 4, 'key': 'publish', 'name': '发布到Web目录'},
    {'step_no': 5, 'key': 'notify', 'name': 'Webhook通知'},
]

# 由 Master 执行的步骤（Agent 不感知、不可作为重跑起点）
MASTER_STEP_KEYS = ('deploy', 'notify')

def get_build_steps_def(project_type):
    """根据项目类型获取步骤定义"""
    if is_static_frontend(project_type):
        return FRONTEND_STEPS
    return BACKEND_STEPS

def _generate_build_no():
    """生成构建编号：B + 时间戳 + 4位随机"""
    import random
    ts = datetime.now().strftime('%Y%m%d%H%M%S')
    return f'B{ts}{random.randint(1000, 9999)}'

def trigger_build(project_id, environment_id, branch, triggered_by, services=None, project_type='backend',
                  multi_item_id=None, maven_settings_id=None, fixed_ip=False, test_build=False):
    """
    触发构建：从项目大模板快照配置，创建 pending Build 记录。
    services: 选中的服务 basename 列表，空/None = 构建全部服务。
    project_type: backend / frontend / h5 —— 从模板 configs 取对应类型的配置（语言/Git/编译/产物）。
    multi_item_id: 非空时走多仓库模板分支（独立逻辑，不经过下面的单仓代码）。
    fixed_ip: 本次发版是否绑定固定出口IP（默认 False，仅本次构建生效）。
    test_build: True 时不绑定环境，只跑打包，成功后跳过推送和部署。
    返回 (build, error_msg)
    """
    fixed_ip = bool(fixed_ip)
    test_build = bool(test_build)
    # ── 多仓库分支：与单仓完全隔离，单仓逻辑保持原样 ──
    if multi_item_id:
        from modules.cicd.services.multi_repo_service import trigger_item_build
        return trigger_item_build(multi_item_id, environment_id, branch, triggered_by,
                                  maven_settings_id=maven_settings_id, fixed_ip=fixed_ip)

    if test_build:
        environment_id = None
        fixed_ip = False
    else:
        if not environment_id:
            return None, '请选择环境'
        from modules.deploy.models import Environment
        env = Environment.query.get(environment_id)
        if not env or getattr(env, 'is_deleted', False):
            return None, '环境不存在'
        if project_id and int(env.project_id) != int(project_id):
            return None, '环境与项目不匹配'

    # 查项目大模板
    template = CicdFlowTemplate.query.filter_by(project_id=project_id).first()
    if not template:
        return None, '该项目未配置 CI/CD 流程模板'

    project_type = normalize_build_type(project_type)
    cfg = template.configs_dict().get(project_type) or {}
    if not test_build and not bool(cfg.get('release_enabled')):
        type_name = build_type_name(project_type)
        return None, f'{type_name}未启用，请先在流程模板中打开该类型'
    language = cfg.get('language') or ''
    git_url = cfg.get('git_url') or ''
    if not git_url:
        type_name = build_type_name(project_type)
        return None, f'模板未配置{type_name}的 Git 地址，请先在「流程模板」中完善{type_name}配置'
    git_credential_id = cfg.get('git_credential_id')
    build_docker_image = cfg.get('build_docker_image') or ''
    build_command = cfg.get('build_command') or ''
    artifact_dirs_raw = cfg.get('artifact_dirs') or ''
    artifact_dir = cfg.get('artifact_dir') or ''
    dockerfile_template_id = cfg.get('dockerfile_template_id')
    image_name = cfg.get('image_name') or ''  # 模板冗余列已删除，从 configs 取（无则空，Agent 端有兜底）
    # 前端/H5 产物固定 dist；后端按行解析服务目录
    if is_static_frontend(project_type):
        artifact_dir_list = ['dist']
    else:
        artifact_dir_list = [line.strip() for line in artifact_dirs_raw.splitlines() if line.strip()]

    # 确保日志目录存在
    os.makedirs(BUILD_LOG_DIR, exist_ok=True)

    build_no = _generate_build_no()
    log_file = os.path.join(BUILD_LOG_DIR, f'{build_no}.log')

    # 渲染 Dockerfile 快照（后端才需要）
    dockerfile_content = ''
    if project_type == 'backend' and dockerfile_template_id:
        dockerfile_content = render_for_build(dockerfile_template_id, {
            'image_name': image_name or '',
            'project_type': language or '',
            'project_name': template.project.name if template.project else '',
        })

    # 生成 image_tag（分支含中文 → 纯时间命名，避免非法 tag 字符；否则 分支名 + 短时间戳）
    safe_branch = (branch or 'master').replace('/', '-').replace('\\', '-')
    now_ts = datetime.now().strftime('%Y%m%d%H%M%S')
    if re.search(r'[\u4e00-\u9fff]', branch or ''):
        image_tag = now_ts
    else:
        image_tag = f'{safe_branch}-{now_ts}'

    # 组装完整步骤配置快照
    steps_config = {
        'git_docker_image': cfg.get('git_docker_image') or '',
        'git_url': git_url,
        'git_credential_id': git_credential_id,
        'build_docker_image': build_docker_image,
        'build_command': build_command,
        'artifact_dirs': artifact_dir_list,
        'artifact_dir': artifact_dir if project_type == 'backend' else '',
        'services': services or [],  # 选中的服务 basename，空=构建全部
        'dockerfile_content': dockerfile_content,
        'image_name': image_name,
        'image_tag': image_tag,
        'project_type': project_type,
        'publish_dir': 'h5' if project_type == 'h5' else ((cfg.get('publish_dir') or 'web') if is_static_frontend(project_type) else ''),
        'test_build': test_build,
        'skip_push': test_build,  # 推送依赖环境对应的 Harbor 命名空间，测试构建不推
    }

    build = Build(
        build_no=build_no,
        project_id=project_id,
        environment_id=environment_id,
        branch=branch or 'master',
        project_type=project_type,
        language=language or '',
        steps_snapshot=json.dumps(steps_config, ensure_ascii=False),
        image_name=image_name,
        image_tag=image_tag,
        status='pending',
        fixed_ip=fixed_ip,
        log_file=log_file,
        triggered_by=triggered_by,
    )
    db.session.add(build)
    db.session.commit()

    # 初始化步骤状态文件（按本次构建类型：前端 3 步 / 后端 6 步）
    init_build_steps(build_no, project_type)

    # 触发调度：立即尝试派发给最优空闲 Agent
    from modules.cicd.services.dispatch_service import dispatch_pending
    dispatch_pending()

    return build, None

def cancel_build(build_id):
    """取消构建：pending 可直接取消；running 标记取消意图"""
    build = Build.query.get(build_id)
    if not build:
        return False, '构建不存在'
    if build.status == 'pending':
        build.status = 'cancelled'
        build.finished_at = datetime.now()
        db.session.commit()
        # 广播取消事件（步骤 SSE 收到后推 done 帧并断开）
        from modules.cicd.services.build_steps_hub import publish
        publish(build.build_no)
        from core.redis_client import cache_delete
        cache_delete(f'build:claim:{build.id}')
        if getattr(build, 'batch_id', None):
            try:
                from modules.cicd.services.multi_repo_service import finish_batch_if_done
                finish_batch_if_done(build.batch_id)
            except Exception:
                logger.exception('[build] 更新批次状态失败')
        # pending 可能处于「已派发持锁、尚未收到首步回调」窗口，比对 owner 释放串行锁防残留
        _lock_key = serial_lock_key(build)
        if _lock_key:
            from core.redis_client import cache_get, cache_delete as _cd2
            try:
                if cache_get(_lock_key) == build.build_no:
                    _cd2(_lock_key)
            except Exception as e:
                logger.warning('[build] 释放构建串行锁失败 %s: %s', _lock_key, e)
        return True, '已取消'
    if build.status == 'running':
        build.cancel_requested = True
        db.session.commit()
        # 主动推送 kill 信号到执行节点，即时终止当前运行的容器/进程（失败则由步骤边界检查兜底）
        if build.agent_id:
            # 异步推送：不阻塞取消接口（Agent 响应/超时在后台线程，前端即时返回）。
            # 请求线程的 ORM 实例不能跨线程使用：请求结束 session 关闭后实例 detached，
            # 访问过期属性会抛 DetachedInstanceError（曾致取消推送线程崩溃、成功/失败日志全部丢失）。
            # 仅传标量 id，线程内推入 app context 重查（加密/解密需读 DB 密钥）。
            from flask import current_app
            from modules.cicd.services.dispatch_service import push_cancel_to_agent
            app_obj = current_app._get_current_object()
            agent_id, build_id = build.agent_id, build.id

            def _push_cancel():
                with app_obj.app_context():
                    ag = BuildAgent.query.get(agent_id)
                    bd = Build.query.get(build_id)
                    if ag and bd:
                        push_cancel_to_agent(ag, bd)

            import threading
            threading.Thread(target=_push_cancel, daemon=True).start()
        return True, '已发送取消请求（等待 Agent 响应）'
    return False, f'当前状态 {build.status} 不可取消'

def configure_artifact_dirs(build_id, artifact_dirs, artifact_dir=None):
    """部署步骤 waiting 时勾选服务目录：校验 → 覆盖回填模板 configs.backend.artifact_dirs
    与全局产物目录 configs.backend.artifact_dir。
    不续跑：任务参数已一次性下发 Agent，需用户重新触发构建走完整流程。
    返回 (build, error_msg)
    """
    build = Build.query.get(build_id)
    if not build:
        return None, '构建不存在'
    if not isinstance(artifact_dirs, list) or not artifact_dirs:
        return None, '服务目录不能为空'
    # 路径合法性：禁止绝对路径/上级目录
    cleaned = []
    for d in artifact_dirs:
        if not isinstance(d, str) or not d.strip():
            return None, '服务目录包含空项'
        d = d.strip()
        if d.startswith('/') or d == '..' or d.startswith('../') or '..' in d.split('/'):
            return None, f'服务目录不合法（禁止绝对路径/上级目录）: {d}'
        cleaned.append(d)
    if not cleaned:
        return None, '服务目录不能为空'

    # 全局产物目录：相对子路径，允许为空（空=整服务目录复制）；禁止绝对路径/上级目录
    artifact_dir = (artifact_dir or '').strip()
    if artifact_dir:
        if artifact_dir.startswith('/') or artifact_dir == '..' or artifact_dir.startswith('../') or '..' in artifact_dir.split('/'):
            return None, f'产物目录不合法（禁止绝对路径/上级目录）: {artifact_dir}'

    # 覆盖回填项目模板 configs.backend.artifact_dirs（\n 拼接）+ artifact_dir
    template = CicdFlowTemplate.query.filter_by(project_id=build.project_id).first()
    if not template:
        return None, '项目未配置 CICD 流程模板，无法回填服务目录'
    cfg = template.configs_dict()
    backend = cfg.get('backend') or {}
    backend['artifact_dirs'] = '\n'.join(cleaned)
    backend['artifact_dir'] = artifact_dir
    cfg['backend'] = backend
    template.configs = json.dumps(cfg, ensure_ascii=False)
    db.session.commit()
    return build, None


def rerun_build(build_id, start_step):
    """
    从指定步骤重跑构建（原地复用同一条记录、同一构建目录，不重新 clone）。
    除 running 外任何状态（含 success）均可重跑；必须派发回原构建节点（目录在其磁盘上）。
    start_step 之前的步骤必须均为 success（复用其产物）。
    重跑进入调度队列（状态置 pending、保留 agent_id 钉住原节点），节点繁忙则排队等待。
    返回 (build, error_msg)
    """
    build = Build.query.get(build_id)
    if not build:
        return None, '构建不存在'
    if build.status == 'running':
        return None, '构建正在运行中，请等待完成或取消后再重跑'
    if build.status == 'pending':
        return None, '构建已入队待执行（pending），请勿重复触发重跑'
    if not build.agent_id:
        return None, '该构建未在节点上执行过，无法重跑，请重新触发构建'

    # 校验并重置 Redis 步骤状态
    data = get_build_steps(build.build_no)
    if not data or not data.get('steps'):
        return None, '步骤状态不存在（可能已过期清理），无法重跑'
    steps = data['steps']
    total = len(steps)
    try:
        start_step = int(start_step)
    except (TypeError, ValueError):
        return None, 'start_step 无效'
    if not (1 <= start_step <= total):
        return None, f'start_step 必须在 1~{total} 之间'
    # 部署/通知步骤由 Master 自动执行，Agent 不感知，禁止作为重跑起点
    for s in steps:
        if s.get('key') in MASTER_STEP_KEYS and start_step == s['step_no']:
            return None, f'「{s["name"]}」步骤（第{start_step}步）由平台自动执行，不能作为重跑起点，请选择 1~{start_step - 1}'
    for s in steps:
        if s['step_no'] < start_step and s['status'] != 'success':
            return None, f'前置步骤「{s["name"]}」未完成（{s["status"]}），请从更早步骤重跑'
    for s in steps:
        if s['step_no'] >= start_step:
            s['status'] = 'pending'
            s['started_at'] = None
            s['finished_at'] = None
            s['duration'] = None
            s['error'] = ''
            s['action'] = ''
    data['status'] = 'pending'
    _write_build_steps(build.build_no, data)

    # 记录重跑起点，供 assemble_task 下发给 Agent
    snapshot = build.get_steps_snapshot()
    snapshot['start_step'] = start_step
    build.steps_snapshot = json.dumps(snapshot, ensure_ascii=False)

    # 进入调度队列：保留 agent_id 钉住原节点，状态置 pending 等待调度派发
    build.status = 'pending'
    build.cancel_requested = False
    build.started_at = None
    build.finished_at = None
    build.duration = None
    build.error_msg = ''
    build.image_digest = ''
    db.session.commit()

    # 清除可能残留的领取标记，保证重跑可被正常领取
    from core.redis_client import cache_delete
    cache_delete(f'build:claim:{build.id}')
    # 清除通知防重标记：重跑需要重新推送发版结果
    cache_delete(f'build:notify:{build.build_no}')

    # 触发调度：重跑任务优先派发；节点繁忙/不可用则保持 pending 排队等待
    from modules.cicd.services.dispatch_service import dispatch_pending
    dispatch_pending()

    return build, '已加入重跑队列'

def complete_build(build_id, status, image_digest='', error=''):
    """
    Agent 回调：构建完成，落库终态。
    status: success | failed
    """
    build = Build.query.get(build_id)
    if not build:
        return None

    # 防复活：已取消的构建拒绝回调覆盖终态（竞态下 cancelled 被覆盖成 success 并误触发自动部署）
    if build.status == 'cancelled':
        logger.warning('[build] 构建#%s 已取消，拒绝 Agent 回调覆盖 (status=%s)', build_id, status)
        return build

    # 兼容旧版 Agent：手动取消后旧 Agent 仍以 failed + "构建已取消" 上报，按取消终态落库
    if status == 'failed' and build.cancel_requested and '构建已取消' in (error or ''):
        status = 'cancelled'

    build.status = status
    build.image_digest = image_digest or ''
    build.error_msg = error or ''
    build.finished_at = datetime.now()
    if build.started_at:
        build.duration = (build.finished_at - build.started_at).total_seconds()

    db.session.commit()

    # 批次 child 完成后尝试收口批次并释放批次环境锁
    if getattr(build, 'batch_id', None):
        try:
            from modules.cicd.services.multi_repo_service import finish_batch_if_done
            finish_batch_if_done(build.batch_id)
        except Exception:
            logger.exception('[build] 更新批次状态失败')

    # 补齐未回调步骤为 skipped（Agent 跳过产物收集等无回调，避免 UI 永久 pending）
    fill_skipped_steps(build.build_no)

    # 构建失败/取消：部署不会执行，明确标记部署步骤（构建成功时保持 pending，由 auto_deploy 推进）
    if status == 'failed':
        update_deploy_step(build.build_no, 'skipped', '构建未成功，未执行部署')
    elif status == 'cancelled':
        update_deploy_step(build.build_no, 'skipped', '构建已取消，未执行部署')
    elif status == 'success' and is_test_build(build):
        skip_reason = '测试构建只验证打包，未执行部署'
        if is_static_frontend(build.project_type):
            update_step_by_key(build.build_no, 'publish', 'skipped', '测试构建不发布到环境 Web 目录')
        else:
            update_step_by_key(build.build_no, 'docker_push', 'skipped', '测试构建不推送镜像：推送依赖环境命名空间')
            update_deploy_step(build.build_no, 'skipped', skip_reason)
        update_step_by_key(build.build_no, 'notify', 'skipped', '测试构建，未发送通知')

    # 清除领取标记（终态由 status 兜底）
    from core.redis_client import cache_delete
    cache_delete(f'build:claim:{build.id}')
    # 释放串行锁（终态放行下一个排队构建；owner=build_no 比对防误删）
    _lock_key = serial_lock_key(build)
    if _lock_key:
        from core.redis_client import cache_get, cache_delete as _cd2
        try:
            if cache_get(_lock_key) == build.build_no:
                _cd2(_lock_key)
        except Exception as e:
            logger.warning('[build] 释放构建串行锁失败 %s: %s', _lock_key, e)

    # 释放容量后触发调度，消化排队任务
    from modules.cicd.services.dispatch_service import dispatch_pending
    dispatch_pending()

    # 同步清理超额构建记录（保留数跟随执行节点配置，默认 5）
    keep = 5
    if build.agent_id:
        agent = BuildAgent.query.get(build.agent_id)
        if agent and agent.keep_builds:
            keep = agent.keep_builds
    if is_test_build(build):
        cleanup_old_test_build_records(build.project_id, keep)
    else:
        cleanup_old_build_records(build.environment_id, keep)

    return build

def cleanup_old_build_records(environment_id, keep):
    """与 Agent 目录保留策略同步：每个环境保留最近 keep 个"构建单位"。
    多仓同批次（batch_id 相同）整体算一个单位，避免把同批兄弟记录/日志删掉；
    单仓构建各自为单位。只删除终态记录，批次仍在跑时整批跳过。
    （步骤状态在 Redis 由 TTL 自动过期，无需清理）。"""
    if not environment_id:
        return
    try:
        keep = int(keep)
    except (TypeError, ValueError):
        keep = 5
    if keep < 1:
        keep = 1
    builds = Build.query.filter_by(environment_id=environment_id) \
        .order_by(Build.created_at.desc(), Build.id.desc()).all()
    # 按单位分组（保持创建时间倒序）
    units = []
    unit_map = {}
    for b in builds:
        key = ('batch', b.batch_id) if b.batch_id else ('build', b.id)
        if key not in unit_map:
            unit_map[key] = []
            units.append(unit_map[key])
        unit_map[key].append(b)
    if len(units) <= keep:
        return
    doomed = []
    for unit in units[keep:]:
        if any(b.status in ('pending', 'running') for b in unit):
            continue
        doomed.extend(unit)
    if not doomed:
        return
    try:
        # 调度日志外键指向 cicd_builds.id（RESTRICT），先置空 build_id 解除引用（日志内容保留）再删构建，
        # 否则 DELETE 违反外键约束 → 整个构建完成回调 500、自动部署被跳过
        from modules.cicd.models import ScheduleLog
        ids = [b.id for b in doomed]
        ScheduleLog.query.filter(ScheduleLog.build_id.in_(ids)).update(
            {'build_id': None}, synchronize_session=False)
        removed = 0
        for old in doomed:
            try:
                if old.log_file and os.path.exists(old.log_file):
                    os.remove(old.log_file)
            except OSError:
                pass
            db.session.delete(old)
            removed += 1
        db.session.commit()
        if removed:
            logger.info('[build] 已清理旧构建记录 %d 条（环境 %s 保留 %d 条）', removed, environment_id, keep)
    except Exception as e:
        db.session.rollback()
        logger.warning('[build] 清理旧构建记录失败（环境 %s，%d 条未清理）: %s', environment_id, len(doomed), e)


def cleanup_old_test_build_records(project_id, keep):
    """测试构建不绑环境，按项目保留最近 keep 条终态记录。"""
    if not project_id:
        return
    try:
        keep = int(keep)
    except (TypeError, ValueError):
        keep = 5
    if keep < 1:
        keep = 1
    builds = Build.query.filter_by(project_id=project_id, environment_id=None) \
        .order_by(Build.created_at.desc(), Build.id.desc()).all()
    doomed = [b for b in builds[keep:] if b.status not in ('pending', 'running')]
    if not doomed:
        return
    try:
        from modules.cicd.models import ScheduleLog
        doomed_ids = [b.id for b in doomed]
        ScheduleLog.query.filter(ScheduleLog.build_id.in_(doomed_ids)).update(
            {ScheduleLog.build_id: None}, synchronize_session=False)
        removed = 0
        for old in doomed:
            try:
                if old.log_file and os.path.exists(old.log_file):
                    os.remove(old.log_file)
            except OSError:
                pass
            db.session.delete(old)
            removed += 1
        db.session.commit()
        if removed:
            logger.info('[build] 已清理旧测试构建 %d 条（项目 %s 保留 %d 条）', removed, project_id, keep)
    except Exception as e:
        db.session.rollback()
        logger.warning('[build] 清理旧测试构建失败（项目 %s）: %s', project_id, e)

def get_env_last_branch(environment_id):
    """获取环境最近一次构建的分支（独立记忆）"""
    last_build = Build.query.filter_by(
        environment_id=environment_id
    ).order_by(Build.created_at.desc()).first()
    return last_build.branch if last_build else ''

def get_env_builds(environment_id, limit=20):
    """获取环境的执行记录"""
    return Build.query.filter_by(
        environment_id=environment_id
    ).order_by(Build.created_at.desc()).limit(limit).all()


def get_envs_last_builds(env_ids=None, only_alive_envs=False):
    """批量获取每个环境、每种类型（backend/frontend）的最新构建记录。

    环境列表接口与全局构建状态 SSE 共用，避免两处重复维护子查询。
    env_ids 传则过滤环境；only_alive_envs 为 True 时联表剔除已删除环境。
    返回 {environment_id: {project_type: Build}}
    """
    from sqlalchemy import func
    q = db.session.query(
        Build.environment_id,
        Build.project_type,
        func.max(Build.created_at).label('max_at')
    )
    if env_ids:
        q = q.filter(Build.environment_id.in_(env_ids))
    subq = q.group_by(Build.environment_id, Build.project_type).subquery()

    rows = db.session.query(Build).join(
        subq,
        (Build.environment_id == subq.c.environment_id) &
        (Build.project_type == subq.c.project_type) &
        (Build.created_at == subq.c.max_at)
    )
    if only_alive_envs:
        from modules.deploy.models import Environment
        rows = rows.join(Environment, Build.environment_id == Environment.id).filter(
            (Environment.is_deleted == False) | (Environment.is_deleted == None))
    result = {}
    for b in rows.all():
        result.setdefault(b.environment_id, {})[b.project_type or 'backend'] = b
    return result


def summarize_build(b):
    """构建记录摘要（行内展示用字段；环境列表/项目级构建状态 SSE 共用）"""
    if not b:
        return None
    return {
        'id': b.id,
        'build_no': b.build_no,
        'status': b.status,
        'branch': b.branch,
        'triggered_by': b.triggered_by,
        'batch_id': b.batch_id,
        'fixed_ip': bool(getattr(b, 'fixed_ip', False)),
        'created_at': b.created_at.strftime('%Y-%m-%d %H:%M:%S') if b.created_at else None,
    }

# ─── 步骤状态管理（Redis 存储，事件驱动推送） ───────────────

# 步骤状态 TTL 30 天（与构建记录保留期同量级；过期后历史构建仅展示 DB 总状态）
_STEPS_TTL = 30 * 24 * 3600


def _write_build_steps(build_no, data):
    """步骤状态写入 Redis 并广播变更事件；Redis 不可用时记日志静默降级（构建流程不受影响）"""
    from core.redis_client import cache_set_json
    from modules.cicd.services.build_steps_hub import publish
    ok = cache_set_json(f'build:steps:{build_no}', data, ttl=_STEPS_TTL)
    if not ok:
        logger.warning('[build] 步骤状态写入 Redis 失败（build_no=%s），实时步骤展示降级', build_no)
    publish(build_no)


def _read_build_steps(build_no):
    """读取 Redis 步骤状态；不存在/Redis 不可用返回 None"""
    from core.redis_client import cache_get_json
    return cache_get_json(f'build:steps:{build_no}')


def init_build_steps(build_no, project_type='backend'):
    """初始化步骤状态（Redis），所有步骤为 pending"""
    steps_def = get_build_steps_def(project_type)
    steps = []
    for s in steps_def:
        steps.append({
            'step_no': s['step_no'],
            'key': s['key'],
            'name': s['name'],
            'status': 'pending',
            'started_at': None,
            'finished_at': None,
            'duration': None,
            'error': '',
            'action': '',
        })
    data = {'build_no': build_no, 'status': 'pending', 'project_type': project_type, 'steps': steps}
    _write_build_steps(build_no, data)
    return data

def _parse_step_time(s):
    """解析步骤时间字符串，兼容秒级和毫秒级两种格式

    Returns:
        datetime or None
    """
    if not s:
        return None
    for fmt in ('%Y-%m-%d %H:%M:%S.%f', '%Y-%m-%d %H:%M:%S'):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            continue
    return None

def update_step_status(build_no, step_no, status, error=''):
    """更新指定步骤状态，并同步 build 总状态"""
    with _build_json_lock:
        data = _read_build_steps(build_no)
        if not data:
            data = init_build_steps(build_no)

        now_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S.%f')[:-3]
        for step in data['steps']:
            if step['step_no'] == step_no:
                if status == 'running':
                    step['status'] = 'running'
                    step['started_at'] = now_str
                elif status == 'skipped':
                    # Agent 主动跳过（如未配置服务目录时跳过产物收集/打镜像/推送）
                    step['status'] = 'skipped'
                    step['finished_at'] = now_str
                    step['error'] = error or ''
                elif status in ('success', 'failed'):
                    step['status'] = status
                    step['finished_at'] = now_str
                    step['error'] = error or ''
                    # 计算耗时
                    st = _parse_step_time(step.get('started_at'))
                    if st:
                        step['duration'] = round((datetime.now() - st).total_seconds(), 1)
                    # 失败时后续步骤标记为 skipped
                    if status == 'failed':
                        for s2 in data['steps']:
                            if s2['step_no'] > step_no and s2['status'] == 'pending':
                                s2['status'] = 'skipped'
                break

        # 计算 build 总状态（skipped 视为中性，不影响整体成功判定）
        statuses = [s['status'] for s in data['steps']]
        if any(s == 'failed' for s in statuses):
            data['status'] = 'failed'
        elif all(s in ('success', 'skipped') for s in statuses):
            data['status'] = 'success'
        elif any(s == 'running' for s in statuses):
            data['status'] = 'running'
        else:
            data['status'] = 'pending'

        _write_build_steps(build_no, data)
        return data

def get_build_steps(build_no):
    """读取步骤状态（Redis）"""
    return _read_build_steps(build_no)

def update_step_by_key(build_no, key, status, error='', action=''):
    """按 key 更新 Master 侧步骤状态（Redis）。
    用于「部署」(deploy) 与「Webhook通知」(notify)：由 Master 执行（Agent 不感知）。
    不重算 build 总状态，展示以 DB build.status 为准（通知/部署失败不影响构建终态）。
    status=waiting：后端未配置服务目录，等待平台勾选回填后重新构建。"""
    with _build_json_lock:
        data = _read_build_steps(build_no)
        if not data or not data.get('steps'):
            return
        now_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S.%f')[:-3]
        for step in data['steps']:
            if step.get('key') != key:
                continue
            if status == 'running':
                step['status'] = 'running'
                step['started_at'] = now_str
                step['error'] = ''
                step['action'] = ''
            elif status in ('success', 'failed', 'skipped'):
                step['status'] = status
                step['finished_at'] = now_str
                step['error'] = error or ''
                step['action'] = action or ''
                st = _parse_step_time(step.get('started_at'))
                if st:
                    step['duration'] = round((datetime.now() - st).total_seconds(), 1)
            break
        _write_build_steps(build_no, data)


def update_deploy_step(build_no, status, error='', action=''):
    """更新「部署」步骤（key='deploy'）的状态（Redis）"""
    update_step_by_key(build_no, 'deploy', status, error, action)


def fail_stale_agent_builds(agent_id, reason='Agent 重启，构建中断'):
    """Agent 新进程上报 running_count=0 时自愈：把它上个进程遗留的在途构建置失败、
    补跳步骤、释放环境锁与占用，并触发一次调度消化排队任务。"""
    if not agent_id:
        return 0
    builds = Build.query.filter(
        Build.agent_id == agent_id,
        Build.status.in_(('running', 'pending', 'waiting')),
    ).all()
    if not builds:
        return 0
    from core.redis_client import cache_delete
    now = datetime.now()
    now_str = now.strftime('%Y-%m-%d %H:%M:%S.%f')[:-3]
    for b in builds:
        b.status = 'failed'
        b.finished_at = now
        b.error_msg = reason
        try:
            data = get_build_steps(b.build_no) or {}
            st_list = data.get('steps') or []
            changed = False
            for st in st_list:
                if st.get('status') == 'running':
                    st['status'] = 'failed'
                    st['finished_at'] = now_str
                    st['error'] = reason
                    changed = True
            if changed:
                _write_build_steps(b.build_no, data)
            fill_skipped_steps(b.build_no)
        except Exception:
            logger.exception('[build] 中断构建步骤收尾失败 #%s', b.id)
        cache_delete(f'build:claim:{b.id}')
        _lock_key = serial_lock_key(b)
        if _lock_key:
            cache_delete(_lock_key)
    db.session.commit()
    logger.warning('[build] Agent#%s 重启，已中断 %d 个在途构建', agent_id, len(builds))
    try:
        from modules.cicd.services.dispatch_service import dispatch_pending
        dispatch_pending()
    except Exception:
        logger.exception('[build] 中断在途构建后触发调度失败')
    return len(builds)


def fill_skipped_steps(build_no):
    """构建终态后补齐未回调步骤（Agent 跳过的步骤无回调），避免步骤永久 pending。
    跳过 Master 步骤：部署由自动部署推进、通知由发版通知推进（Agent 不回调），不能补成 skipped。"""
    with _build_json_lock:
        data = _read_build_steps(build_no)
        if not data or not data.get('steps'):
            return
        changed = False
        now_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S.%f')[:-3]
        for step in data['steps']:
            if step.get('key') in MASTER_STEP_KEYS:
                continue
            if step['status'] not in ('success', 'failed', 'skipped'):
                step['status'] = 'skipped'
                step['finished_at'] = now_str
                step['error'] = step.get('error') or ''
                changed = True
        if changed:
            _write_build_steps(build_no, data)
