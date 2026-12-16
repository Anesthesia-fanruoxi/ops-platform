# -*- coding: utf-8 -*-
"""
服务信息接口：选环境查看各服务

- 服务列表（deployment YAML + k8s Pod 状态）
- Pod 运行日志（SSE 实时流：先回放历史，再 follow 跟随）
- 服务部署 YAML 原文
- Nacos 配置查看/修改（Nacos Open API）
- Apollo 配置查看/修改（Apollo Portal 会话 API）
"""
import datetime
import json
import os

import yaml
from flask import g, request, Response

from core.response import success_response, error_response
from core.security import require_permission
from modules.deploy.api.shared import get_output_dir


# ─── 公共工具 ─────────────────────────────────────────────

# Pod 日志 SSE 心跳间隔（秒）：无日志输出时按此周期写 SSE 注释帧，
# 用来探测客户端是否已断开（断开后写失败 → 生成器退出 → 关闭 k8s 日志流，避免线程泄漏）
_POD_LOG_HEARTBEAT_SECONDS = 20
# 日志帧合批：每批最多 50 行或攒够 50ms 立即下发，避免逐行发 SSE 事件导致帧数过多
_LOG_BATCH_LINES = 50
_LOG_BATCH_FLUSH_SECONDS = 0.05

def _env_base_path(project, env):
    """环境生成目录；不存在返回 ('', 错误响应)"""
    base = os.path.join(get_output_dir(), f'{project}-{env}')
    if not os.path.exists(base):
        return '', error_response(f'环境 {project}-{env} 不存在（无生成目录）', 404)
    return base, None


def _parse_deployments(base_path):
    """解析 deployment 目录 → [{name, image, replicas, ports, namespace, file, envs}]
    ports 取 service 映射端口（nodePort，无则 port）；envs 取主容器环境变量（name/value）
    """
    result = []
    deploy_dir = os.path.join(base_path, 'deployment')
    if not os.path.exists(deploy_dir):
        return result
    for f in sorted(os.listdir(deploy_dir)):
        if not (f.endswith('.yaml') or f.endswith('.yml')):
            continue
        try:
            with open(os.path.join(deploy_dir, f), 'r', encoding='utf-8') as fp:
                doc = yaml.safe_load(fp)
            if not doc or doc.get('kind') != 'Deployment':
                continue
            spec = doc.get('spec', {})
            containers = spec.get('template', {}).get('spec', {}).get('containers', [])
            main = None
            envs = []
            for c in containers:
                if c.get('name') == 'filebeat':
                    continue
                if main is None:
                    main = c
                for e in (c.get('env') or []):
                    ename = e.get('name', '')
                    if not ename:
                        continue
                    if 'value' in e:
                        envs.append({'name': ename, 'value': str(e['value'])})
                    elif 'valueFrom' in e:
                        src = 'valueFrom'
                        vf = e['valueFrom'] or {}
                        if 'fieldRef' in vf:
                            src = 'fieldRef:' + (vf['fieldRef'].get('fieldPath', '') or '')
                        elif 'configMapKeyRef' in vf:
                            src = 'configMap:' + (vf['configMapKeyRef'].get('name', '') or '')
                        elif 'secretKeyRef' in vf:
                            src = 'secret:' + (vf['secretKeyRef'].get('name', '') or '')
                        envs.append({'name': ename, 'value': '', 'source': src})
            # 端口：优先 service 映射端口（nodePort），无则 deployment containerPort
            ports = _load_service_ports(base_path, doc.get('metadata', {}).get('name', f.replace('.yaml', '')))
            if not ports:
                for c in containers:
                    if c.get('name') == 'filebeat':
                        continue
                    for p in (c.get('ports') or []):
                        if p.get('containerPort'):
                            ports.append({'label': '端口', 'port': str(p['containerPort'])})
            result.append({
                'name': doc.get('metadata', {}).get('name', f.replace('.yaml', '')),
                'image': (main or {}).get('image', ''),
                'replicas': spec.get('replicas', 1),
                'ports': ports,
                'namespace': doc.get('metadata', {}).get('namespace', ''),
                'file': f,
                'envs': envs,
            })
        except Exception:
            continue
    return result


def _load_service_ports(base_path, service_name):
    """从 service 目录读端口：优先 nodePort（外部映射），无则 port；
    排除 jmx 监控端口，仅保留 debug / 业务端口；
    返回 [{label, port}]，label 为端口用途（debug/服务/端口）"""
    ports = []
    service_dir = os.path.join(base_path, 'service')
    for suffix in ('', '.yaml', '.yml'):
        path = os.path.join(service_dir, service_name + suffix)
        if os.path.exists(path):
            break
    else:
        return ports
    try:
        with open(path, 'r', encoding='utf-8') as fp:
            doc = yaml.safe_load(fp)
        for p in (doc.get('spec', {}).get('ports') or []):
            name = (p.get('name') or '').lower()
            if name == 'jmx':
                continue
            node_port = p.get('nodePort')
            port = p.get('port')
            label = {'debug': 'debug', 'service': '服务'}.get(name, name or '端口')
            if node_port:
                ports.append({'label': label, 'port': str(node_port)})
            elif port:
                ports.append({'label': label, 'port': str(port)})
    except Exception:
        pass
    return ports


# ─── 服务列表 ─────────────────────────────────────────────

@require_permission('page:service_info')
def list_services():
    """环境服务列表：优先全量 K8s 实时快照（镜像/端口/envs/副本/Pod 状态），K8s 不可用时回退 deployment YAML 文件"""
    project = request.args.get('project', '')
    env = request.args.get('env', '')
    if not project or not env:
        return error_response('缺少参数 project / env', 400)

    ns = f'{project}-{env}-service'
    k8s_error = ''
    services = []
    # 环境级中间件判定：middleware 生成目录无 nacos / apollo-portal NodePort 则对应入口隐藏
    from modules.deploy.services.nacos_http_client import env_has_nacos as _env_has_nacos
    from modules.deploy.services.apollo_http_client import env_has_apollo as _env_has_apollo
    env_nacos = _env_has_nacos(project, env)
    env_apollo = _env_has_apollo(project, env)
    try:
        from modules.deploy.services.kube_client import build_service_snapshot
        services = build_service_snapshot(ns, env_nacos=env_nacos, env_apollo=env_apollo)
    except Exception as e:
        k8s_error = str(e)
        # 回退：deployment YAML 文件（镜像/端口/envs）+ Pod 状态留空
        base, err = _env_base_path(project, env)
        if not err:
            services = _parse_deployments(base)
            for svc in services:
                svc['pods'] = []
                # 回退路径无 K8s 无法做服务级判断，仅按环境级 middleware 判定
                svc['show_nacos'] = env_nacos
                svc['show_apollo'] = env_apollo

    return success_response({
        'list': services, 'k8s_error': k8s_error,
        'env_has_nacos': env_nacos, 'env_has_apollo': env_apollo,
    })


# ─── 服务配置文件（K8s ConfigMap 只读）───────

@require_permission('page:service_info')
def service_configmap():
    """读取服务对应 ConfigMap（{服务名}-config）内容（只读）。
    用于环境未部署 Nacos 的服务：配置文件以 ConfigMap 形式挂在集群中，直接读取展示"""
    project = request.args.get('project', '')
    env = request.args.get('env', '')
    service = request.args.get('service', '')
    if not project or not env or not service:
        return error_response('缺少参数 project / env / service', 400)
    namespace = f'{project}-{env}-service'
    from modules.deploy.services.kube_client import read_configmap
    try:
        data = read_configmap(namespace, f'{service}-config')
    except Exception as e:
        return error_response(str(e), 502)
    if data is None:
        return error_response(f'未找到服务 {service} 的配置文件（ConfigMap {service}-config 不存在）', 404)
    return success_response({'name': f'{service}-config', 'data': data})


@require_permission('op:nacos_config_update')
def update_service_configmap():
    """编辑保存服务 ConfigMap（{服务名}-config）。
    单 key 直接整份写回；多 key 内容按「# ═══ key ═══」分段标记拆分还原后 merge patch 写回"""
    body = request.get_json(force=True, silent=True) or {}
    project = body.get('project', '')
    env = body.get('env', '')
    service = body.get('service', '')
    content = body.get('content')
    keys = body.get('keys') or []
    if not project or not env or not service or content is None:
        return error_response('缺少参数 project / env / service / content', 400)
    keys = [k for k in keys if k]
    if not keys:
        return error_response('无法确定写入的 key，请重新打开配置后编辑', 400)
    name = f'{service}-config'
    namespace = f'{project}-{env}-service'
    if len(keys) > 1:
        # 多 key：按「# ═══ key ═══」分段标记拆分还原
        MARK = '# ═══ '
        result, cur = {}, None
        for line in content.split('\n'):
            if line.startswith(MARK) and line.endswith(' ═══'):
                cur = line[len(MARK):-4].strip()
                if not cur:
                    return error_response('分段标记缺少 key 名，请保留「# ═══ key ═══」结构', 400)
                result.setdefault(cur, '')
            elif cur is not None:
                result[cur] += (('\n' if result[cur] else '') + line)
            elif line.strip():
                return error_response('多 key 配置必须保留「# ═══ key ═══」分段标记，请勿删除', 400)
        missing = [k for k in keys if k not in result]
        if missing:
            return error_response('缺少分段标记的 key：' + '、'.join(missing), 400)
        payload = result
    else:
        payload = {keys[0]: content}
    from modules.deploy.services.kube_client import update_configmap
    try:
        update_configmap(namespace, name, payload)
    except Exception as e:
        return error_response(str(e), 502)
    return success_response({'name': name})


# ─── Pod 日志 SSE 流 ──────────────────────────────────────

def pod_log_frames(app_obj, namespace, pod, service, tail):
    """Pod 日志 payload 生成器（SSE 端点与 /api/stream 多路复用共用）。

    yield dict：{'line': str} / {'error': str} / {'end': True} / {'ping': True}。
    {'ping'} 是空转帧：K8s follow 流静默时按心跳周期吐出，
    让外层（SSE 写出 / 多路复用泵线程）有机会感知客户端断开并触发本生成器清理。
    """
    import queue
    import threading
    import time

    from modules.deploy.services.kube_client import read_pod_log, stream_pod_log

    stream = None
    stop = threading.Event()
    q = queue.Queue(maxsize=2000)
    try:
        # app context 按需收窄：仅历史回放/开流等读 DB 配置的段持有，用完即归还连接；
        # follow 迭代期间不持有，避免 SSE 常驻占用连接池（池满拖垮全部 API）
        with app_obj.app_context():
            history = read_pod_log(namespace, pod, tail_lines=tail, prefer_container=service)
            stream = stream_pod_log(namespace, pod, prefer_container=service)
        # 历史回放：按批下发（首屏 500 行不再拆成 500 个 SSE 事件）
        history_lines = history.splitlines()
        for i in range(0, len(history_lines), 500):
            yield {'lines': history_lines[i:i + 500]}

        # 后台线程消费 follow 流：外层才能按时感知断开
        def _pump():
            try:
                for raw in stream:
                    if stop.is_set():
                        break
                    q.put(raw)
            except Exception as e:  # 流被关闭/网络异常
                try:
                    q.put_nowait(e)
                except Exception:
                    pass
            finally:
                try:
                    q.put_nowait(None)
                except Exception:
                    pass

        threading.Thread(target=_pump, daemon=True, name=f'podlog-{pod[:20]}').start()

        last_ping = time.time()
        batch = []
        batch_start = time.time()
        while True:
            if batch:
                wait = _LOG_BATCH_FLUSH_SECONDS - (time.time() - batch_start)
                if wait <= 0:
                    yield {'lines': batch}
                    batch = []
                    batch_start = time.time()
                    last_ping = time.time()
                    continue
                timeout = min(1.0, wait)
            else:
                timeout = 1.0
            try:
                item = q.get(timeout=timeout)
            except queue.Empty:
                if batch:
                    # 静默未满一批：到点也要立刻下发，避免日志滞留
                    yield {'lines': batch}
                    batch = []
                    batch_start = time.time()
                    last_ping = time.time()
                    continue
                # 无日志可推：到点吐空转帧（外层转成 SSE 注释心跳或直接丢弃）
                if time.time() - last_ping >= _POD_LOG_HEARTBEAT_SECONDS:
                    last_ping = time.time()
                    yield {'ping': True}
                continue

            if item is None:
                if batch:
                    yield {'lines': batch}
                    batch = []
                break
            if isinstance(item, Exception):
                if batch:
                    yield {'lines': batch}
                    batch = []
                yield {'error': str(item)}
                return
            if not batch:
                batch_start = time.time()
            batch.append(item.decode('utf-8', errors='replace').rstrip('\n'))
            last_ping = time.time()
            if len(batch) >= _LOG_BATCH_LINES:
                yield {'lines': batch}
                batch = []
                batch_start = time.time()

        yield {'end': True}
    except GeneratorExit:
        return
    except Exception as e:
        yield {'error': str(e)}
    finally:
        # 客户端断开/正常结束时：通知读取线程退出并关闭底层 K8s 日志流
        stop.set()
        if stream is not None:
            try:
                stream.close()
            except Exception:
                pass


@require_permission('page:service_info')
def pod_log_stream():
    """Pod 日志 SSE 流：先回放最近 N 行历史，再 follow 实时跟随。

    EventSource 无法带 Header，token 走 query 参数（core/security 已支持）。
    """
    project = request.args.get('project', '')
    env = request.args.get('env', '')
    pod = request.args.get('pod', '')
    service = request.args.get('service', '')
    tail = request.args.get('tail', 500, type=int)
    if not project or not env or not pod:
        return error_response('缺少参数 project / env / pod', 400)
    tail = max(50, min(tail, 5000))
    namespace = f'{project}-{env}-service'

    from flask import current_app
    app_obj = current_app._get_current_object()

    def generate():
        frames = pod_log_frames(app_obj, namespace, pod, service, tail)
        try:
            for frame in frames:
                if frame.get('ping'):
                    # 空转帧 → SSE 注释行（EventSource 不触发 onmessage，但保持连接活性）
                    yield ': ping\n\n'
                elif 'lines' in frame:
                    yield f'data: {json.dumps({"lines": frame["lines"]}, ensure_ascii=False)}\n\n'
                elif 'line' in frame:
                    yield f'data: {json.dumps({"line": frame["line"]}, ensure_ascii=False)}\n\n'
                elif 'error' in frame:
                    yield f'data: {json.dumps({"error": frame["error"]}, ensure_ascii=False)}\n\n'
                elif frame.get('end'):
                    yield 'data: {"end": true}\n\n'
        finally:
            # 生成器可能已被提前关闭/上下文已回收，close 异常一律忽略
            try:
                frames.close()
            except Exception:
                pass

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


# ─── 服务部署 YAML ────────────────────────────────────────

@require_permission('page:service_info')
def service_yaml():
    """返回服务 deployment YAML 原文"""
    project = request.args.get('project', '')
    env = request.args.get('env', '')
    service = request.args.get('service', '')
    if not project or not env or not service:
        return error_response('缺少参数 project / env / service', 400)

    base, err = _env_base_path(project, env)
    if err:
        return err

    deploy_dir = os.path.join(base, 'deployment')
    for f in (f'{service}.yaml', f'{service}.yml'):
        path = os.path.join(deploy_dir, f)
        if os.path.exists(path):
            with open(path, 'r', encoding='utf-8') as fp:
                return success_response({'file': f, 'content': fp.read()})
    return error_response(f'未找到服务 {service} 的 deployment YAML', 404)


# ─── Nacos 配置 ───────────────────────────────────────────

def _build_nacos_http(project, env, global_config=False):
    """解析环境 Nacos 地址与 tenant，构建客户端；失败返回 (None, None, 错误响应)
    global_config=True 时 tenant 置空（public namespace，读取全局 application.yaml）
    """
    from modules.deploy.services.nacos_http_client import resolve_nacos_endpoint, NacosHttpClient
    try:
        base_url, tenant = resolve_nacos_endpoint(project, env)
    except ValueError as e:
        return None, None, error_response(str(e), 400)
    if global_config:
        tenant = ''
    return NacosHttpClient(base_url), tenant, None


@require_permission('page:service_info')
def nacos_config_detail():
    """单个配置内容"""
    project = request.args.get('project', '')
    env = request.args.get('env', '')
    data_id = request.args.get('dataId', '')
    group = request.args.get('group', 'DEFAULT_GROUP')
    global_config = request.args.get('global', '') == '1'
    if not project or not env or not data_id:
        return error_response('缺少参数 project / env / dataId', 400)

    client, tenant, err = _build_nacos_http(project, env, global_config)
    if err:
        return err
    try:
        content = client.get_config(tenant, data_id, group)
    except ValueError as e:
        msg = str(e)
        # Nacos 对不存在的配置返回 404 config data not exist，透传 404 供前端引导新增
        if '（404）' in msg or 'config data not exist' in msg.lower():
            return error_response(f'配置 {data_id} 不存在', 404)
        return error_response(msg, 500)
    except Exception as e:
        return error_response(str(e), 500)
    return success_response({'dataId': data_id, 'group': group, 'content': content})


@require_permission('op:nacos_config_update')
def nacos_config_publish():
    """发布/更新配置"""
    data = request.json or {}
    project = data.get('project', '')
    env = data.get('env', '')
    data_id = data.get('dataId', '')
    group = data.get('group', 'DEFAULT_GROUP')
    content = data.get('content', '')
    global_config = bool(data.get('global'))
    if not project or not env or not data_id:
        return error_response('缺少参数 project / env / dataId', 400)

    client, tenant, err = _build_nacos_http(project, env, global_config)
    if err:
        return err
    try:
        client.publish_config(tenant, data_id, group, content)
    except Exception as e:
        return error_response(str(e), 500)
    return success_response({'dataId': data_id, 'group': group})


# ─── Apollo 配置 ──────────────────────────────────────────

def _build_apollo_client(project, env):
    """解析环境 Apollo Portal 地址并构建客户端，返回 (client, portal_env, 错误响应)"""
    from modules.deploy.services.apollo_http_client import resolve_apollo_endpoint, ApolloHttpClient
    try:
        base_url = resolve_apollo_endpoint(project, env)
    except ValueError as e:
        return None, None, error_response(str(e), 400)
    client = ApolloHttpClient(base_url)
    try:
        portal_env = client.resolve_env(env)
    except ValueError as e:
        return None, None, error_response(str(e), 502)
    return client, portal_env, None


@require_permission('page:service_info')
def apollo_config_detail():
    """读取服务（appId 由服务名解析，兼容项目前缀）在指定 namespace 的配置文本

    只拉该 namespace 的 items，不再顺带拉全量 namespace 列表（Portal 会带回每个
    namespace 的全部 items，几百 KB）；namespace 下拉走 /apollo/namespaces。
    """
    project = request.args.get('project', '')
    env = request.args.get('env', '')
    service = request.args.get('service', '')
    namespace = request.args.get('namespace', '')
    if not project or not env or not service:
        return error_response('缺少参数 project / env / service', 400)

    client, portal_env, err = _build_apollo_client(project, env)
    if err:
        return err
    try:
        app_id = client.resolve_app_id(project, service)
        if not app_id:
            return error_response(f'Apollo 环境 {portal_env} 中不存在应用 {service}', 404)
        # 仅在列表已缓存时校验，避免为了校验再把全量 namespace 拉一遍
        cached_ns = client.cached_namespaces(app_id, portal_env)
        if namespace and cached_ns and namespace not in [n['name'] for n in cached_ns]:
            return error_response(f'Apollo 应用 {app_id} 不存在 namespace {namespace}', 404)
        namespace = namespace or 'application'
        items = client.get_items(app_id, portal_env, namespace)
        from modules.deploy.services.apollo_http_client import items_to_text
        content = items_to_text(items)
        return success_response({
            'appId': app_id,
            'env': portal_env,
            'namespace': namespace,
            'itemCount': len(items),
            'content': content,
        })
    except ValueError as e:
        return error_response(str(e), 502)
    except Exception as e:
        return error_response(str(e), 500)


@require_permission('page:service_info')
def apollo_namespaces():
    """Apollo 应用的 namespace 列表（弹窗下拉用，独立接口；结果在客户端侧缓存）"""
    project = request.args.get('project', '')
    env = request.args.get('env', '')
    service = request.args.get('service', '')
    if not project or not env or not service:
        return error_response('缺少参数 project / env / service', 400)

    client, portal_env, err = _build_apollo_client(project, env)
    if err:
        return err
    try:
        app_id = client.resolve_app_id(project, service)
        if not app_id:
            return error_response(f'Apollo 环境 {portal_env} 中不存在应用 {service}', 404)
        namespaces = client.list_namespaces(app_id, portal_env)
    except ValueError as e:
        return error_response(str(e), 502)
    except Exception as e:
        return error_response(str(e), 500)
    names = [n['name'] for n in namespaces]
    return success_response({
        'appId': app_id,
        'env': portal_env,
        'namespaces': namespaces,
        'default': 'application' if 'application' in names else (names[0] if names else ''),
    })


@require_permission('op:apollo_config_update')
def apollo_config_publish():
    """按 key/value 文本增删改 Apollo 配置项，并发布 release 使其生效"""
    data = request.json or {}
    project = data.get('project', '')
    env = data.get('env', '')
    service = data.get('service', '')
    namespace = data.get('namespace', '')
    content = data.get('content', '')
    if not project or not env or not service or not namespace:
        return error_response('缺少参数 project / env / service / namespace', 400)

    from modules.deploy.services.apollo_http_client import text_to_items
    new_items, errors = text_to_items(content)
    if errors:
        return error_response('；'.join(errors[:5]), 400)

    client, portal_env, err = _build_apollo_client(project, env)
    if err:
        return err
    try:
        app_id = client.resolve_app_id(project, service)
        if not app_id:
            return error_response(f'Apollo 环境 {portal_env} 中不存在应用 {service}', 404)
        namespaces = client.list_namespaces(app_id, portal_env)
        ns = next((n for n in namespaces if n['name'] == namespace), None)
        if not ns:
            return error_response(f'Apollo 应用 {app_id} 不存在 namespace {namespace}', 404)

        existing = client.get_items(app_id, portal_env, namespace)
        old_by_key = {it['key']: it for it in existing}
        new_by_key = {it['key']: it['value'] for it in new_items}

        created = updated = deleted = 0
        for key, value in new_by_key.items():
            old = old_by_key.get(key)
            if old is None:
                client.create_item(app_id, portal_env, namespace, key, value)
                created += 1
            elif (old.get('value') or '') != value:
                client.update_item(app_id, portal_env, namespace, old, value)
                updated += 1
        for key, old in old_by_key.items():
            if key not in new_by_key:
                client.delete_item(app_id, portal_env, namespace, old)
                deleted += 1

        changed = created + updated + deleted
        released = False
        if changed:
            operator = getattr(getattr(g, 'current_user', None), 'nickname', '') or 'ops-platform'
            client.publish(
                app_id, portal_env, namespace,
                title=f'运维平台修改 {datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")}',
                comment=f'由 {operator} 通过运维平台发布',
            )
            released = True
        return success_response({
            'appId': app_id,
            'env': portal_env,
            'namespace': namespace,
            'created': created,
            'updated': updated,
            'deleted': deleted,
            'released': released,
        }, '配置已发布' if released else '配置没有变化')
    except ValueError as e:
        return error_response(str(e), 502)
    except Exception as e:
        return error_response(str(e), 500)


# ─── Pod 重启（复用部署权限 op:cicd_build，与「快捷部署」同源）────────

@require_permission('op:cicd_build')
def restart_service():
    """单服务重启：rollout restart 该服务对应 Deployment（内部多 container 一并滚动重建）"""
    data = request.json or {}
    project = data.get('project', '')
    env = data.get('env', '')
    service_name = data.get('service_name', '')
    if not project or not env or not service_name:
        return error_response('缺少参数 project / env / service_name', 400)
    ns = f'{project}-{env}-service'
    from modules.deploy.services.kube_client import restart_deployment
    try:
        restart_deployment(ns, service_name)
    except Exception as e:
        return error_response(str(e), 400)
    return success_response({'service': service_name, 'namespace': ns})


@require_permission('op:cicd_build')
def restart_all_services():
    """重启全部服务：对整个 namespace 下所有 Deployment 逐个 rollout restart，返回成功/失败清单"""
    data = request.json or {}
    project = data.get('project', '')
    env = data.get('env', '')
    if not project or not env:
        return error_response('缺少参数 project / env', 400)
    from modules.deploy.services.kube_client import restart_all_deployments
    try:
        result = restart_all_deployments(project, env)
    except Exception as e:
        return error_response(str(e), 400)
    return success_response(result)
