# -*- coding: utf-8 -*-
"""构建任务 API（触发/列表/详情/取消/步骤/日志代理/环境视图）"""
import json
import os
import time

import requests as http_requests
from flask import request, g, Response, stream_with_context

from core.response import success_response, error_response
from core.security import require_permission, require_any_permission
from modules.cicd.models import Build, BuildAgent, CicdFlowTemplate
from modules.cicd.services import build_service


@require_any_permission('page:cicd', 'op:cicd_build')
def list_builds():
    """构建列表（支持按 project/env/status/project_type 过滤）"""
    q = Build.query
    project_id = request.args.get('project_id', type=int)
    environment_id = request.args.get('environment_id', type=int)
    status = request.args.get('status', '')
    project_type = request.args.get('project_type', '')
    if project_id:
        q = q.filter_by(project_id=project_id)
    if environment_id:
        q = q.filter_by(environment_id=environment_id)
    test_build = request.args.get('test_build', '')
    if str(test_build).lower() in ('1', 'true', 'yes'):
        q = q.filter(Build.environment_id.is_(None))
    if status:
        q = q.filter_by(status=status)
    if project_type in ('backend', 'frontend', 'h5'):
        q = q.filter_by(project_type=project_type)
    builds = q.order_by(Build.created_at.desc()).limit(100).all()
    return success_response([b.to_dict() for b in builds])


@require_permission('op:cicd_build')
def trigger_build():
    """触发构建"""
    data = request.json
    project_id = data.get('project_id')
    environment_id = data.get('environment_id')
    branch = data.get('branch', '')
    services = data.get('services') or []  # 选中的服务 basename 列表，空=构建全部
    project_type = data.get('project_type', 'backend')  # backend / frontend / h5
    multi_item_id = data.get('multi_item_id')  # 多仓库模板的仓库行 id（有值走多仓分支）
    if not project_id and not multi_item_id:
        return error_response('请选择项目', 400)

    triggered_by = g.current_user.display_name() if g.current_user else 'system'
    from modules.cicd.services.fixed_ip import truthy
    fixed_ip = truthy(data.get('fixed_ip', False))
    test_build = truthy(data.get('test_build', False))
    if test_build:
        environment_id = None
        fixed_ip = False
    elif not multi_item_id and not environment_id:
        return error_response('请选择环境', 400)
    build, err = build_service.trigger_build(project_id, environment_id, branch, triggered_by, services,
                                             project_type, multi_item_id=multi_item_id, fixed_ip=fixed_ip,
                                             test_build=test_build)
    if err:
        return error_response(err, 400)
    return success_response(build.to_dict(), '构建已提交')


@require_permission('op:cicd_build')
def trigger_release():
    """一键发版：只触发流程模板里已启用的类型，未启用的直接跳过。"""
    data = request.json or {}
    project_id = data.get('project_id')
    environment_id = data.get('environment_id')
    if not project_id:
        return error_response('请选择项目', 400)
    if not environment_id:
        return error_response('请选择环境', 400)

    template = CicdFlowTemplate.query.filter_by(project_id=project_id).first()
    if not template:
        return error_response('该项目未配置 CI/CD 流程模板', 400)

    from modules.cicd.api.template_api import release_enabled_types
    enabled = release_enabled_types(template)
    if not enabled:
        return error_response('当前流程没有已启用的构建类型', 400)

    items = data.get('items') or []
    if not isinstance(items, list) or not items:
        return error_response('请选择要发版的类型', 400)

    triggered_by = g.current_user.display_name() if g.current_user else 'system'
    from modules.cicd.services.fixed_ip import truthy
    fixed_ip = truthy(data.get('fixed_ip', False))

    builds = []
    errors = []
    seen = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        project_type = build_service.normalize_build_type(item.get('project_type'), default='')
        if project_type not in enabled or project_type in seen:
            continue
        seen.add(project_type)
        branch = (item.get('branch') or '').strip() or 'master'
        services = item.get('services') or []
        build, err = build_service.trigger_build(
            project_id, environment_id, branch, triggered_by, services,
            project_type, fixed_ip=fixed_ip if project_type == 'backend' else False,
        )
        if err:
            errors.append(build_service.build_type_name(project_type) + '：' + err)
            continue
        builds.append(build.to_dict())

    if not builds:
        return error_response(errors[0] if errors else '没有可触发的已启用类型', 400)
    msg = '已触发 ' + str(len(builds)) + ' 个发版任务'
    if errors:
        msg += '，部分未触发：' + '；'.join(errors)
    return success_response({'builds': builds, 'errors': errors, 'count': len(builds)}, msg)


@require_any_permission('page:cicd', 'op:cicd_build')
def get_build(build_id):
    """构建详情"""
    build = Build.query.get(build_id)
    if not build:
        return error_response('构建不存在', 404)
    return success_response(build.to_dict())


@require_permission('op:cicd_build')
def cancel_build(build_id):
    """取消构建"""
    ok, msg = build_service.cancel_build(build_id)
    if not ok:
        return error_response(msg, 400)
    return success_response(msg=msg)


@require_permission('op:cicd_build')
def rerun_build(build_id):
    """从指定步骤重跑构建（复用原节点构建目录，不重新 clone）"""
    data = request.json or {}
    start_step = data.get('start_step', 1)
    build, err = build_service.rerun_build(build_id, start_step)
    if not build:
        return error_response(err, 400)
    return success_response(build.to_dict(), '已开始重跑')


@require_permission('op:cicd_build')
def build_code_dirs(build_id):
    """GET /builds/<id>/code-dirs?path= → 浏览该构建在 Agent 上的 code 目录（编译后目录；只读防越界）"""
    build = Build.query.get(build_id)
    if not build:
        return error_response('构建不存在', 404)
    if not build.agent_id:
        return error_response('构建未绑定执行节点', 400)
    agent = BuildAgent.query.get(build.agent_id)
    if not agent:
        return error_response('执行节点不存在', 404)

    from modules.cicd.services import agent_service
    if agent_service.get_hb(agent) is None:
        return error_response('执行节点离线，无法浏览代码目录', 400)

    # 相对工作目录路径 = {project}-{env}-{type}/{build_no}/code[/{path}]
    rel = build_service.get_build_work_subdir(build)
    path = (request.args.get('path') or '').strip()
    full = f'{rel}/{build.build_no}/code'
    if path:
        full = f'{full}/{path}'

    from modules.cicd.services import dispatch_service
    entries, err = dispatch_service.list_agent_dir(agent, full)
    if err:
        return error_response(err, 502)

    # 当前模板全局产物目录（供前端预填）
    from modules.cicd.models import CicdFlowTemplate
    artifact_dir = ''
    template = CicdFlowTemplate.query.filter_by(project_id=build.project_id).first()
    if template:
        artifact_dir = (template.configs_dict().get('backend') or {}).get('artifact_dir') or ''
    return success_response({'entries': entries, 'path': path, 'artifact_dir': artifact_dir})


@require_permission('op:cicd_build')
def build_configure_dirs(build_id):
    """POST /builds/<id>/configure-dirs {artifact_dirs: [...], artifact_dir: str}
    → 勾选服务目录 + 全局产物目录回填模板（不续跑，需重新构建）"""
    data = request.json or {}
    build, err = build_service.configure_artifact_dirs(
        build_id, data.get('artifact_dirs'), data.get('artifact_dir'))
    if not build:
        return error_response(err, 400)
    return success_response(build.to_dict(), '服务目录与产物目录已回填到流程模板，请重新触发构建完成完整流程')


@require_any_permission('page:cicd', 'op:cicd_build')
def stream_build(build_id):
    """构建步骤状态快照（读 Redis），附带 DB 构建总状态"""
    build = Build.query.get(build_id)
    if not build:
        return error_response('构建不存在', 404)
    steps = build_service.get_build_steps(build.build_no)
    if steps is None:
        steps = {}
    steps['build_status'] = build.status
    return success_response(steps)


def _deploy_step_done(steps, build_status):
    """Master 末步（部署/Webhook通知）是否已结束：终态（含 waiting=未配置服务目录）即结束；
    构建已失败/取消（非 success）且末步未执行也视为结束，避免步骤 SSE 永久挂着；
    仅构建成功时等待末步推进（pending → running → 终态）。"""
    master_steps = [st for st in (steps or {}).get('steps', [])
                    if st.get('key') in ('deploy', 'notify')]
    if not master_steps:
        return True
    if all(st.get('status') in ('success', 'failed', 'skipped', 'waiting') for st in master_steps):
        return True
    # 兜底：部署已结束但通知步骤长时间未推进（进程重启/线程异常），不再无限挂住 SSE
    deploy = next((st for st in master_steps if st.get('key') == 'deploy'), None)
    finished_at = (deploy or {}).get('finished_at') or ''
    if finished_at:
        try:
            from datetime import datetime
            dt = datetime.strptime(finished_at.split('.')[0], '%Y-%m-%d %H:%M:%S')
            if (datetime.now() - dt).total_seconds() > 60:
                return True
        except ValueError:
            pass
    return build_status != 'success'


@require_any_permission('page:cicd', 'op:cicd_build')
def stream_build_steps_sse(build_id):
    """
    SSE 实时推送步骤变化（事件驱动：Redis 步骤状态/DB 构建状态变更处广播唤醒，
    生成器被唤醒后读 Redis 快照 + DB 总状态推帧，空闲期零查询仅心跳保活）
    GET /api/cicd/builds/<id>/steps/stream?token=
    首帧推送当前快照，后续仅在变更时推送，终态（含部署步骤结束）后自动关闭
    注：hub 为进程内广播，依赖 gunicorn 单 worker 部署；多 worker 需升级 Redis pub/sub
    """
    build = Build.query.get(build_id)
    if not build:
        return error_response('构建不存在', 404)

    def generate():
        import queue
        from core.db import db
        from modules.cicd.services import build_steps_hub
        build_no = build.build_no
        sid, events = build_steps_hub.subscribe(build_no)
        try:
            # 首帧：推送当前步骤快照
            steps = build_service.get_build_steps(build_no) or {}
            snapshot = {
                'build_id': build_id,
                'build_status': build.status,
                'steps': steps.get('steps', []),
            }
            if build.status in ('success', 'failed', 'cancelled') and _deploy_step_done(steps, build.status):
                snapshot['done'] = True
            yield f"data: {json.dumps(snapshot, ensure_ascii=False)}\n\n"
            if snapshot.get('done'):
                return

            # 事件驱动：变更广播唤醒后读 Redis + DB 推帧（expire 后重查确保读到其他线程提交的最新状态）
            while True:
                try:
                    events.get(timeout=25)
                except queue.Empty:
                    yield ': heartbeat\n\n'  # SSE 注释行保活，浏览器自动忽略
                    continue
                db.session.expire_all()
                b = Build.query.get(build_id)
                if not b:
                    break
                steps = build_service.get_build_steps(build_no) or {}
                evt = {
                    'build_id': build_id,
                    'build_status': b.status,
                    'steps': steps.get('steps', []),
                }
                if b.status in ('success', 'failed', 'cancelled') and _deploy_step_done(steps, b.status):
                    evt['done'] = True
                yield f"data: {json.dumps(evt, ensure_ascii=False)}\n\n"
                if evt.get('done'):
                    break
        finally:
            build_steps_hub.unsubscribe(sid)

    return Response(
        stream_with_context(generate()),
        content_type='text/event-stream',
        headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'},
    )


# ─── 构建日志 SSE：步骤归属拆分 + 统一终止判定 ─────────────────────
# 步骤标记 → step key（与 agent server.go stepMarkers + Master 部署段严格对齐）
_LOG_STEP_MARKERS = {
    '=== Git Clone ===': 'git',
    '=== 编译构建 ===': 'mvn',
    '=== 产物收集 ===': 'product',
    '=== Docker Build ===': 'build',
    '=== Docker Push ===': 'push',
    '=== 部署 ===': 'deploy',
}


def _log_frame(step, text):
    """SSE 帧：step 归属 + text；json.dumps 保证单行且 \n 转义，前端解析后直接渲染"""
    return 'data: ' + json.dumps({'step': step, 'text': text}, ensure_ascii=False) + '\n\n'


class _AgentSseParser:
    """解析 Agent SSE 字节流：按 \n\n 切帧，忽略注释帧（: xxx），
    去 data: 前缀并反转义 \\n → \n，还原原始日志文本"""

    def __init__(self):
        self._buf = b''

    def feed(self, chunk):
        self._buf += chunk
        texts = []
        while b'\n\n' in self._buf:
            frame, self._buf = self._buf.split(b'\n\n', 1)
            line = frame.strip()
            if not line or line.startswith(b':') or not line.startswith(b'data:'):
                continue
            texts.append(line[5:].lstrip().decode('utf-8', errors='replace').replace('\\n', '\n'))
        return texts


class _StepLineSplitter:
    """原始日志文本按 marker 行拆分为 (step, text) 序列；
    不完整尾行留缓冲（字节切行安全）；marker 前文本 step=''（仅总览展示）"""

    def __init__(self):
        self._buf = ''
        self._cur = ''

    def feed(self, text):
        self._buf += text
        # 按 split 一次性切行（不能循环 buf.split('\n', 1) 切片：大日志下为 O(n²)，1MB 日志可卡 7~9s）
        lines = self._buf.split('\n')
        self._buf = lines.pop()
        out = []
        for line in lines:
            key = _LOG_STEP_MARKERS.get(line.strip())
            if key:
                self._cur = key
            out.append((self._cur, line + '\n'))
        return out


def _merge_step_segments(segments):
    """合并相邻同 step 段，减少帧数；用列表收集后一次 join（避免逐行字符串相加的 O(n²)）"""
    merged = []
    cur_step = None
    cur_parts = None
    for step, text in segments:
        if cur_parts is not None and step == cur_step:
            cur_parts.append(text)
        else:
            if cur_parts is not None:
                merged.append((cur_step, ''.join(cur_parts)))
            cur_step = step
            cur_parts = [text]
    if cur_parts is not None:
        merged.append((cur_step, ''.join(cur_parts)))
    return merged


def _should_stop_log_stream(build_no, agent_done=False, db_status=None):
    """日志流统一终止判定（以 DB 构建状态兜底：Redis 步骤快照的 status 可能长期停留在 pending）：
    ① 步骤快照缺失：Agent 流已毕或 DB 已终态即结束；
    ② deploy 终态 且（Agent 流已毕 / 构建终态）→ 结束；
    ③ 构建 failed 且 deploy 未开始（不会触发部署）→ 结束。"""
    steps = build_service.get_build_steps(build_no) or {}
    step_list = steps.get('steps', [])
    terminal_db = db_status in ('success', 'failed', 'cancelled')
    if not step_list:
        return agent_done or terminal_db
    deploy_status = next((st.get('status') for st in step_list if st.get('key') == 'deploy'), None)
    build_st = steps.get('status')
    deploy_done = deploy_status in ('success', 'failed', 'skipped', 'waiting')
    if deploy_done and (agent_done or build_st in ('success', 'failed') or terminal_db):
        return True
    return (build_st == 'failed' or db_status == 'failed') and deploy_status in (None, 'pending')


@require_any_permission('page:cicd', 'op:cicd_build')
def proxy_build_log(build_id):
    """
    日志代理：转发到 Agent 的日志 HTTP 接口
    GET /api/cicd/builds/<id>/log?type=all&follow=true
    type: all=总览（拼接全部步骤） / git / mvn / product / build / push
    """
    build = Build.query.get(build_id)
    if not build:
        return error_response('构建不存在', 404)

    log_type = request.args.get('type', 'all')
    follow = request.args.get('follow', 'false')
    if log_type not in ('all', 'git', 'mvn', 'product', 'build', 'push', 'deploy'):
        return error_response('无效的日志类型', 400)

    # deploy 日志由 Master 自动部署产生（不经 Agent），单独读取本地文件
    if log_type == 'deploy':
        return _stream_deploy_log(build, follow)

    # 找到执行该构建的 Agent
    agent = BuildAgent.query.get(build.agent_id) if build.agent_id else None
    if not agent or not agent.host:
        return error_response('无法定位构建 Agent', 400)

    subdir = build_service.get_build_work_subdir(build)
    agent_url = f'http://{agent.host}:{agent.port or 9090}/logs?project_env={subdir}&build_no={build.build_no}&type={log_type}&follow={follow}'

    if follow == 'true':
        # 总览日志：并行转发 Agent 流 + Master 侧部署日志（部署由 Master 后台线程执行，不经 Agent）
        if log_type == 'all':
            return _stream_all_log(build, agent_url)
        # SSE 流式代理：客户端断开即释放 Agent 连接（try/finally 中 resp.close()）
        def generate():
            resp = None
            try:
                resp = http_requests.get(agent_url, stream=True, timeout=(5, 300))
                for chunk in resp.iter_content(chunk_size=1024):
                    if chunk:
                        yield chunk
            except Exception as e:
                yield f'data: {{"error": "{str(e)}"}}\n\n'
            finally:
                if resp:
                    resp.close()

        return Response(
            stream_with_context(generate()),
            content_type='text/event-stream',
            headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'}
        )
    else:
        # 一次性返回
        try:
            resp = http_requests.get(agent_url, timeout=10)
            return Response(resp.content, content_type='text/plain; charset=utf-8')
        except Exception as e:
            return error_response(f'Agent 日志获取失败: {e}', 502)


def _stream_all_log(build, agent_url):
    """总览日志：并行转发 Agent 全流程日志（SSE 流）+ Master 侧部署日志（本地文件增量追加）。
    构建在 Agent 上执行、部署由 Master 后台线程执行，两者日志来源不同；仅透传 Agent 流
    会导致总览只见 Docker Push 结果，部署阶段日志缺失。
    生命周期治理：pump 线程随主生成器结束而退出；主生成器 exit 时（客户端断开/结束条件满足）
    daemon 线程自动停止（无需显式 kill）。"""
    import queue
    import threading

    # 构建已终态且没有仍在跑的步骤（含部署）：一次性拉全量（follow=false）+ 部署日志全文后立即结束。
    # 注意 Redis 步骤快照的 status 可能长期为 pending，必须结合 DB 构建状态 + 步骤终态判断
    steps = build_service.get_build_steps(build.build_no) or {}
    step_list = steps.get('steps') or []
    steps_settled = not step_list or all(
        st.get('status') in ('success', 'failed', 'skipped', 'waiting') for st in step_list)
    if steps.get('status') in ('success', 'failed') or (
            build.status in ('success', 'failed', 'cancelled') and steps_settled):
        return _stream_final_log(build, agent_url)

    deploy_path = os.path.join('logs', 'cicd', f'{build.build_no}.deploy.log')
    q = queue.Queue()
    stop_pump = threading.Event()  # 退出信号

    def pump_agent():
        """并行拉取 Agent 流，直到主生成器请求停止或 Agent 连接关闭"""
        resp = None
        try:
            resp = http_requests.get(agent_url, stream=True, timeout=(5, 300))
            for chunk in resp.iter_content(chunk_size=1024):
                if stop_pump.is_set():  # 检查是否应停止
                    break
                if chunk:
                    q.put(('agent', chunk))
        except Exception as e:
            if not stop_pump.is_set():
                q.put(('agent_err', f'data: {{"error": "{str(e)}"}}\n\n'))
        finally:
            if resp:
                resp.close()
            q.put(('agent_done', None))

    pump_thread = threading.Thread(target=pump_agent, daemon=True)
    pump_thread.start()

    def read_deploy():
        try:
            with open(deploy_path, 'r', encoding='utf-8', errors='replace') as f:
                return f.read()
        except OSError:
            return ''

    def generate():
        sent = 0
        idle = 0
        tick = 0
        db_status = build.status  # 步骤快照缺失时的终止兜底
        agent_done = False
        parser = _AgentSseParser()
        splitter = _StepLineSplitter()

        def drain_agent_queue():
            """排空 Agent 队列：SSE 帧解析 → 切行步骤归属 → 出归属帧"""
            nonlocal agent_done, idle
            while True:
                try:
                    kind, payload = q.get_nowait()
                except queue.Empty:
                    return
                if kind == 'agent':
                    for raw in parser.feed(payload):
                        for step, seg in _merge_step_segments(splitter.feed(raw)):
                            yield _log_frame(step, seg)
                    idle = 0
                elif kind == 'agent_err':
                    yield payload
                    idle = 0
                elif kind == 'agent_done':
                    agent_done = True

        try:
            while True:
                # 1. 排空 Agent 流队列，出带步骤归属帧（前端直接渲染，不再本地切分）
                yield from drain_agent_queue()

                # 2. 每轮追加部署日志增量（step=deploy；构建中文件未生成时为空）
                content = read_deploy()
                if len(content) > sent:
                    chunk_text = content[sent:]
                    if sent == 0:
                        chunk_text = '\n=== 部署 ===\n' + chunk_text
                    yield _log_frame('deploy', chunk_text)
                    sent = len(content)
                    idle = 0
                else:
                    idle += 1

                # 3. 统一终止判定；终止前排空 Agent 在途数据（≤3s）
                tick += 1
                if tick % 25 == 0:  # 每 ~5s 刷新一次 DB 状态，供 Redis 快照缺失时兜底
                    try:
                        from modules.cicd.models import Build as _Build
                        b2 = _Build.query.get(build.id)
                        if b2:
                            db_status = b2.status
                    except Exception:
                        pass
                if _should_stop_log_stream(build.build_no, agent_done, db_status):
                    wait = 0
                    while not agent_done and wait < 6:
                        time.sleep(0.5)
                        wait += 1
                        yield from drain_agent_queue()
                    break
                if idle >= 1500:  # 0.2s * 1500 = 5min 无数据才空转退出
                    break
                time.sleep(0.2)
        finally:
            # 主生成器退出时通知 pump 线程停止，释放 Agent 连接
            stop_pump.set()

    return Response(
        stream_with_context(generate()),
        content_type='text/event-stream',
        headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'},
    )


def _stream_final_log(build, agent_url):
    """构建已终态时的一次性总览日志：Agent 全量日志（follow=false）+ Master 部署日志全文，
    包装为 SSE 帧推送后立即结束（不挂连接，避免 follow 流 5 分钟空挂 / 在途数据被截断）。"""
    import re as _re
    url = _re.sub(r'follow=true', 'follow=false', agent_url)
    deploy_path = os.path.join('logs', 'cicd', f'{build.build_no}.deploy.log')

    def generate():
        # 1. Agent 全量构建日志：按步骤归属拆帧逐段推送（帧格式与 follow 流一致）
        splitter = _StepLineSplitter()
        try:
            resp = http_requests.get(url, timeout=30)
            if resp.status_code == 200 and resp.content:
                for step, seg in _merge_step_segments(splitter.feed(resp.content.decode('utf-8', errors='replace'))):
                    yield _log_frame(step, seg)
        except Exception as e:
            yield f'data: {{"error": "{str(e)}"}}\n\n'
        # 2. Master 部署日志全文（部署由 Master 执行，不经 Agent）
        try:
            with open(deploy_path, 'r', encoding='utf-8', errors='replace') as f:
                content = f.read()
        except OSError:
            content = ''
        if content:
            yield _log_frame('deploy', '\n=== 部署 ===\n' + content)

    return Response(
        stream_with_context(generate()),
        content_type='text/event-stream',
        headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'},
    )


def _stream_deploy_log(build, follow):
    """Master 侧自动部署日志（logs/cicd/{build_no}.deploy.log），格式与 Agent 日志 SSE 一致"""
    log_path = os.path.join('logs', 'cicd', f'{build.build_no}.deploy.log')

    def read_all():
        try:
            with open(log_path, 'r', encoding='utf-8', errors='replace') as f:
                return f.read()
        except OSError:
            return ''

    def sse_escape(text):
        return text.replace('\r', '').replace('\n', '\\n')

    if follow != 'true':
        return Response(read_all(), content_type='text/plain; charset=utf-8')

    def generate():
        sent = 0
        idle = 0
        while True:
            content = read_all()
            if len(content) > sent:
                yield f'data: {sse_escape(content[sent:])}\n\n'
                sent = len(content)
                idle = 0
            else:
                idle += 1
            steps = build_service.get_build_steps(build.build_no) or {}
            deploy_status = next((st.get('status') for st in steps.get('steps', []) if st.get('key') == 'deploy'), None)
            deploy_done = deploy_status in ('success', 'failed', 'skipped', 'waiting')
            deploy_never = deploy_status in (None, 'pending')
            build_st = steps.get('status')  # Redis 步骤总状态；部署未开始且构建未成功 → 不会触发部署
            # 部署终态（含 waiting）且日志无新增 → 结束；构建失败且部署未开始（不会触发部署）→ 直接结束
            if (deploy_done and len(content) <= sent) or (deploy_never and build_st == 'failed'):
                break
            if idle >= 1000:  # 0.3s * 1000 = 5min 无新增退出
                break
            time.sleep(0.3)

    return Response(
        stream_with_context(generate()),
        content_type='text/event-stream',
        headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'},
    )


@require_permission('op:cicd_build')
def list_branches():
    """获取项目 Git 远程分支列表（用于构建弹窗下拉选择；按构建类型取 configs 配置）"""
    project_id = request.args.get('project_id', type=int)
    project_type = request.args.get('project_type', 'backend')
    project_type = build_service.normalize_build_type(project_type)
    if not project_id:
        return error_response('缺少 project_id', 400)

    template = CicdFlowTemplate.query.filter_by(project_id=project_id).first()
    if not template:
        return error_response('该项目未配置 CI/CD 流程模板', 400)
    cfg = template.configs_dict().get(project_type) or {}
    git_url = cfg.get('git_url') or ''
    if not git_url:
        type_name = build_service.build_type_name(project_type)
        return error_response(f'模板未配置{type_name}的 Git 地址，请先在「流程模板」中完善{type_name}配置', 400)

    from modules.cicd.services.credential_service import list_git_branches
    branches, err = list_git_branches(git_url, cfg.get('git_credential_id'))
    if err:
        return error_response(err, 502)
    return success_response(branches)


def _build_current_step(build_no):
    """返回构建当前正在执行的步骤名；无 running 步骤时取下一个 pending 步骤（等待开始），都没有则空串"""
    try:
        steps = build_service.get_build_steps(build_no) or {}
        for st in steps.get('steps', []):
            if st.get('status') == 'running':
                return st.get('name') or ''
        for st in steps.get('steps', []):
            if st.get('status') == 'pending':
                return st.get('name') or ''
    except Exception:
        pass
    return ''


def builds_env_frames(app_obj, environment_id):
    """环境级构建状态 payload 生成器（SSE 端点与 /api/stream 多路复用共用）。

    5s 一帧；连续 5min 无进行中构建自动结束（topic 结束后多路复用侧会移除该通道）。
    """
    import time
    idle_count = 0  # 空闲轮数（每 5s 一轮）
    max_idle = 60  # 5s * 60 = 300s = 5min 无报告构建，自动结束
    while True:
        # DB 查询收窄到每轮独立短命 app context，结束即归还连接，避免 SSE 常驻占用连接池
        with app_obj.app_context():
            builds = Build.query.filter(
                Build.environment_id == environment_id,
                Build.status.in_(('running', 'pending', 'waiting')),
            ).order_by(Build.id.desc()).all()
            items = [{
                'id': b.id,
                'build_no': b.build_no,
                'status': b.status,
                'project_type': b.project_type or 'backend',
                'branch': b.branch or '',
                'batch_id': b.batch_id,
                'fixed_ip': bool(getattr(b, 'fixed_ip', False)),
                'current_step': _build_current_step(b.build_no),
            } for b in builds]
        yield {'environment_id': environment_id, 'builds': items}
        # 有构建时重置空闲计数；无构建时递增
        if builds:
            idle_count = 0
        else:
            idle_count += 1
        # 空闲超阈值自动结束
        if idle_count >= max_idle:
            return
        time.sleep(5)


@require_any_permission('page:cicd', 'op:cicd_build')
def env_builds_stream(environment_id):
    """
    环境级构建状态 SSE：实时推送该环境进行中的构建（running/pending），
    供服务信息页顶部显示「构建中」状态（即使构建是从环境信息页触发的）。
    GET /api/cicd/builds/env/<environment_id>/stream?token=
    """
    from flask import current_app
    app_obj = current_app._get_current_object()

    def generate():
        frames = builds_env_frames(app_obj, environment_id)
        try:
            for frame in frames:
                yield f"data: {json.dumps(frame, ensure_ascii=False)}\n\n"
        finally:
            # 生成器可能已被提前关闭/上下文已回收，close 异常一律忽略
            try:
                frames.close()
            except Exception:
                pass

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


def builds_envs_frames(app_obj):
    """全局构建状态 payload 生成器（SSE 端点与 /api/stream 多路复用共用）。5s 一帧。"""
    import time
    while True:
        with app_obj.app_context():
            last_builds = build_service.get_envs_last_builds(only_alive_envs=True)
            builds = {}
            for env_id, lb_map in last_builds.items():
                builds[str(env_id)] = {
                    'backend': build_service.summarize_build(lb_map.get('backend')),
                    'frontend': build_service.summarize_build(lb_map.get('frontend')),
                    'h5': build_service.summarize_build(lb_map.get('h5')),
                }
        yield {'builds': builds}
        time.sleep(5)


@require_any_permission('page:manage', 'page:cicd', 'op:cicd_build')
def envs_builds_stream():
    """
    全局构建状态 SSE：推送所有存活环境（未删除）每种类型的最新构建摘要，
    供环境信息页行内「最近构建」实时同步（构建从任意入口触发都能及时反映，无需手动刷新）。
    GET /api/cicd/builds/envs/stream?token=
    """
    from flask import current_app
    app_obj = current_app._get_current_object()

    def generate():
        frames = builds_envs_frames(app_obj)
        try:
            for frame in frames:
                yield f"data: {json.dumps(frame, ensure_ascii=False)}\n\n"
        finally:
            # 生成器可能已被提前关闭/上下文已回收，close 异常一律忽略
            try:
                frames.close()
            except Exception:
                pass

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


def list_services():
    """获取项目服务列表（模板服务目录的 basename，用于部分构建选择）"""
    project_id = request.args.get('project_id', type=int)
    if not project_id:
        return error_response('缺少 project_id', 400)

    template = CicdFlowTemplate.query.filter_by(project_id=project_id).first()
    if not template:
        return error_response('该项目未配置 CI/CD 流程模板', 400)

    # 与构建触发同数据源：优先读 configs.backend.artifact_dirs（页面修改只更新 configs JSON），
    # 顶层 artifact_dirs 为旧版兼容字段，仅作回退
    backend_cfg = template.configs_dict().get('backend') or {}
    artifact_dirs_raw = backend_cfg.get('artifact_dirs') or ''
    dirs = [line.strip() for line in artifact_dirs_raw.splitlines() if line.strip()]

    # 只取服务目录的最后一级（basename），多级路径自动剔除，去重保序
    services = []
    for d in dirs:
        base = d.strip().rstrip('/').split('/')[-1]
        if base and base not in services:
            services.append(base)
    return success_response(services)


@require_permission('page:cicd')
def env_cicd_view(environment_id):
    """
    环境关联视图：返回继承的项目模板 + last_branch + 最近执行记录
    供 cicd 面板展示（联表查询，环境管理页不改）
    """
    from modules.deploy.models import Environment
    env = Environment.query.get(environment_id)
    if not env:
        return error_response('环境不存在', 404)

    # 继承的项目模板
    template = CicdFlowTemplate.query.filter_by(project_id=env.project_id).first()
    # 上次分支记忆
    last_branch = build_service.get_env_last_branch(environment_id)
    # 最近执行记录
    builds = build_service.get_env_builds(environment_id, limit=10)

    return success_response({
        'environment_id': environment_id,
        'environment_name': env.name,
        'project_id': env.project_id,
        'project_name': env.project.name if env.project else '',
        'template': template.to_dict() if template else None,
        'last_branch': last_branch,
        'recent_builds': [b.to_dict() for b in builds],
    })
