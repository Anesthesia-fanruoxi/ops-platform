# -*- coding: utf-8 -*-
"""发版临时固定 IP 出口调度工具（仅本次构建生效，默认不绑定）

节点约定（VPN 专用节点）：
  label: fixed-ip=true
  taint: dedicated=fixed-ip:NoSchedule
需要固定出口 IP 的服务，在 Deployment 的 spec.template.spec 注入：
  nodeSelector: {fixed-ip: "true"}
  tolerations: [{key: dedicated, operator: Equal, value: fixed-ip, effect: NoSchedule}]
每次发版由 auto_deploy 按 build.fixed_ip 写入/移除；未勾选时自动移除，避免沿用上次绑定。
"""
import re

import yaml

FIXED_IP_LABEL_KEY = 'fixed-ip'
FIXED_IP_LABEL_VALUE = 'true'
FIXED_IP_TAINT_KEY = 'dedicated'
FIXED_IP_TAINT_VALUE = 'fixed-ip'
FIXED_IP_TAINT_EFFECT = 'NoSchedule'

_MARKER_START = '# ops-platform:fixed-ip-start'
_MARKER_END = '# ops-platform:fixed-ip-end'
_RE_START = re.compile(r'^(\s*)' + re.escape(_MARKER_START) + r'\s*$')
_RE_END = re.compile(r'^(\s*)' + re.escape(_MARKER_END) + r'\s*$')
_RE_TEMPLATE = re.compile(r'^(\s*)template:\s*(?:#.*)?$')
_RE_SPEC = re.compile(r'^(\s*)spec:\s*(?:#.*)?$')


def truthy(value):
    """宽松布尔解析（JSON bool / 1 / 'true' / 'on' 等）"""
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    return str(value).strip().lower() in ('1', 'true', 'yes', 'on')


def _strip_line_eol(line):
    return line.rstrip('\r\n')


def _find_marker_span(lines):
    """查找平台管理的固定 IP 调度块（起止标记行下标），无则返回 None"""
    start = None
    indent = ''
    for i, line in enumerate(lines):
        raw = _strip_line_eol(line)
        if start is None:
            m = _RE_START.match(raw)
            if m:
                start = i
                indent = m.group(1)
        else:
            m = _RE_END.match(raw)
            if m and m.group(1) == indent:
                return start, i
            # 异常的嵌套/未闭合起始标记：忽略重新找
            m2 = _RE_START.match(raw)
            if m2:
                start = i
                indent = m2.group(1)
    return None


def _remove_marker_block(lines):
    """移除平台上一次注入的 marker 块，返回 (新行列表, 是否移除)"""
    span = _find_marker_span(lines)
    if not span:
        return lines, False
    start, end = span
    return lines[:start] + lines[end + 1:], True


def _build_marker_lines(indent):
    """按 pod spec 字段缩进生成带起止标记的调度片段"""
    eol = '\n'
    return [
        f'{indent}{_MARKER_START}{eol}',
        f'{indent}nodeSelector:{eol}',
        f'{indent}  {FIXED_IP_LABEL_KEY}: "{FIXED_IP_LABEL_VALUE}"{eol}',
        f'{indent}tolerations:{eol}',
        f'{indent}- key: {FIXED_IP_TAINT_KEY}{eol}',
        f'{indent}  operator: Equal{eol}',
        f'{indent}  value: {FIXED_IP_TAINT_VALUE}{eol}',
        f'{indent}  effect: {FIXED_IP_TAINT_EFFECT}{eol}',
        f'{indent}{_MARKER_END}{eol}',
    ]


def _find_pod_spec_location(lines):
    """定位 Deployment 的 spec.template.spec 行；返回 (行下标, 子字段缩进)

    找不到（非 Deployment 或格式异常）抛 ValueError。
    """
    template_idx = None
    template_indent = 0
    for i, line in enumerate(lines):
        m = _RE_TEMPLATE.match(_strip_line_eol(line))
        if m:
            template_idx = i
            template_indent = len(m.group(1))
            break
    if template_idx is None:
        raise ValueError('未找到 Deployment 的 template 段')
    spec_idx = None
    spec_indent = 0
    for j in range(template_idx + 1, len(lines)):
        raw = _strip_line_eol(lines[j])
        if not raw.strip() or raw.lstrip().startswith('#'):
            continue
        m = _RE_SPEC.match(raw)
        if m and len(m.group(1)) == template_indent + 2:
            spec_idx = j
            spec_indent = len(m.group(1))
            break
        # 缩进已退回 template 同级或更浅，说明不是 template 的子段
        cur_indent = len(raw) - len(raw.lstrip(' '))
        if cur_indent <= template_indent:
            break
    if spec_idx is None:
        raise ValueError('未找到 Deployment 的 spec.template.spec 段')
    # 子字段缩进：取后面第一个非空、非注释行的缩进，无则默认 +2
    child_indent = spec_indent + 2
    for k in range(spec_idx + 1, len(lines)):
        raw = _strip_line_eol(lines[k])
        if not raw.strip() or raw.lstrip().startswith('#'):
            continue
        cur_indent = len(raw) - len(raw.lstrip(' '))
        if cur_indent > spec_indent:
            child_indent = cur_indent
        break
    return spec_idx, child_indent


def _insert_marker_block(lines, enabled):
    """在 spec.template.spec 内插入固定 IP 调度块"""
    if not enabled:
        return lines
    spec_idx, indent = _find_pod_spec_location(lines)
    pad = ' ' * indent
    head = lines[:spec_idx + 1]
    tail = lines[spec_idx + 1:]
    # 保证 spec 行以换行结束，否则插入会黏连
    if head and not head[-1].endswith(('\n', '\r')):
        head[-1] = head[-1] + '\n'
    return head + _build_marker_lines(pad) + tail


def _find_pod_spec_doc(doc):
    """返回 Deployment 文档的 spec.template.spec dict；非 Deployment 返回 None"""
    if not isinstance(doc, dict):
        return None
    if doc.get('kind') not in (None, 'Deployment'):
        return None
    spec = doc.get('spec')
    if not isinstance(spec, dict):
        return None
    template = spec.get('template')
    if not isinstance(template, dict):
        return None
    pod_spec = template.get('spec')
    return pod_spec if isinstance(pod_spec, dict) else None


def _has_managed_toleration(tolerations):
    if not isinstance(tolerations, list):
        return False
    for t in tolerations:
        if (isinstance(t, dict)
                and t.get('key') == FIXED_IP_TAINT_KEY
                and t.get('value') == FIXED_IP_TAINT_VALUE):
            return True
    return False


def _yaml_dump_like(original, doc):
    """保持原文件大致风格（是否带 --- 文档头、结尾换行）输出 YAML"""
    dumped = yaml.safe_dump(doc, sort_keys=False, allow_unicode=True,
                            default_flow_style=False)
    stripped = original.lstrip('\ufeff')
    if stripped.startswith('---'):
        dumped = '---\n' + dumped
    if original.endswith('\n') and not dumped.endswith('\n'):
        dumped += '\n'
    return dumped


def _semantic_sync(content, enabled):
    """当 YAML 已存在 nodeSelector/tolerations 时做结构化合并/清理（避免重复 key）

    返回 (new_content, changed)
    """
    docs = list(yaml.safe_load_all(content))
    changed = False
    for doc in docs:
        pod_spec = _find_pod_spec_doc(doc)
        if pod_spec is None:
            continue
        if enabled:
            node_selector = pod_spec.get('nodeSelector')
            if not isinstance(node_selector, dict):
                node_selector = {}
            if node_selector.get(FIXED_IP_LABEL_KEY) != FIXED_IP_LABEL_VALUE:
                node_selector[FIXED_IP_LABEL_KEY] = FIXED_IP_LABEL_VALUE
                changed = True
            pod_spec['nodeSelector'] = node_selector
            tolerations = pod_spec.get('tolerations')
            if not isinstance(tolerations, list):
                tolerations = []
            if not any(isinstance(t, dict)
                       and t.get('key') == FIXED_IP_TAINT_KEY
                       and t.get('value') == FIXED_IP_TAINT_VALUE
                       for t in tolerations):
                tolerations.append({
                    'key': FIXED_IP_TAINT_KEY,
                    'operator': 'Equal',
                    'value': FIXED_IP_TAINT_VALUE,
                    'effect': FIXED_IP_TAINT_EFFECT,
                })
                changed = True
            pod_spec['tolerations'] = tolerations
        else:
            node_selector = pod_spec.get('nodeSelector')
            if isinstance(node_selector, dict) and FIXED_IP_LABEL_KEY in node_selector:
                node_selector.pop(FIXED_IP_LABEL_KEY, None)
                changed = True
                if node_selector:
                    pod_spec['nodeSelector'] = node_selector
                else:
                    pod_spec.pop('nodeSelector', None)
            tolerations = pod_spec.get('tolerations')
            if isinstance(tolerations, list):
                kept = [
                    t for t in tolerations
                    if not (isinstance(t, dict)
                            and t.get('key') == FIXED_IP_TAINT_KEY
                            and t.get('value') == FIXED_IP_TAINT_VALUE)
                ]
                if len(kept) != len(tolerations):
                    changed = True
                    if kept:
                        pod_spec['tolerations'] = kept
                    else:
                        pod_spec.pop('tolerations', None)
    if not changed:
        return content, False
    if len(docs) == 1:
        return _yaml_dump_like(content, docs[0]), True
    dumped = yaml.safe_dump_all(docs, sort_keys=False, allow_unicode=True,
                                default_flow_style=False)
    if content.lstrip('\ufeff').startswith('---') and not dumped.startswith('---'):
        dumped = '---\n' + dumped
    return dumped, True


def apply_fixed_ip_to_deployment_yaml(content, enabled):
    """对单个 Deployment YAML 应用/移除平台管理的固定 IP 调度字段。

    - 普通情况（YAML 无手动 nodeSelector/tolerations）：用注释 marker 块插入/移除，
      保留原文件格式与注释；重复执行幂等。
    - 已有 nodeSelector/tolerations（如人工配置）：走 YAML 结构化合并/清理，
      只增删 fixed-ip 的 selector 与 dedicated=fixed-ip 的 toleration，保留其他配置。
    返回新的 YAML 文本；无变化时返回原字符串。
    """
    if not content or not content.strip():
        return content
    enabled = truthy(enabled)
    lines = content.splitlines(keepends=True)
    lines, had_marker = _remove_marker_block(lines)
    stripped = ''.join(lines)

    # 解析检查是否仍有 nodeSelector/tolerations 需要结构化处理
    try:
        docs = list(yaml.safe_load_all(stripped))
    except Exception:
        # YAML 非法时保持原样（不破坏现场，调用方据日志排查）
        raise
    has_sched_keys = False
    has_managed_keys = False
    for doc in docs:
        pod_spec = _find_pod_spec_doc(doc)
        if pod_spec is None:
            continue
        if 'nodeSelector' in pod_spec or 'tolerations' in pod_spec:
            has_sched_keys = True
        ns = pod_spec.get('nodeSelector')
        if isinstance(ns, dict) and FIXED_IP_LABEL_KEY in ns:
            has_managed_keys = True
        if _has_managed_toleration(pod_spec.get('tolerations')):
            has_managed_keys = True

    if not enabled:
        if has_sched_keys and has_managed_keys:
            return _semantic_sync(stripped, False)[0]
        return stripped if had_marker else content

    # enabled=True
    if has_sched_keys:
        # 已有手动调度字段：结构化合并（marker 块已先移除，避免重复）
        return _semantic_sync(stripped, True)[0]
    # 无手动调度字段：保留格式用 marker 块插入
    new_lines = _insert_marker_block(lines, True)
    return ''.join(new_lines)
