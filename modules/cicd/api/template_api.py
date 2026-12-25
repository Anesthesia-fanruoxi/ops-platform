# -*- coding: utf-8 -*-
"""流程模板管理 API（项目级大模板）"""
import json

from flask import request

from core.response import success_response, error_response
from core.security import require_permission, require_any_permission
from core.db import db
from core.audit import record_audit_diff
from modules.cicd.models import CicdFlowTemplate

_RELEASE_TYPES = ('backend', 'frontend', 'h5')


def _as_bool(value):
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in ('1', 'true', 'yes', 'on')
    return False


def _normalize_type_cfg(raw, previous=None):
    cfg = dict(raw or {}) if isinstance(raw, dict) else {}
    if 'release_enabled' in cfg:
        cfg['release_enabled'] = _as_bool(cfg.get('release_enabled'))
    elif isinstance(previous, dict) and 'release_enabled' in previous:
        cfg['release_enabled'] = _as_bool(previous.get('release_enabled'))
    else:
        cfg['release_enabled'] = False
    return cfg


def _normalize_configs(data, previous=None):
    """归一化前后端双份配置（configs: {"backend": {...}, "frontend": {...}, "h5": {...}}）"""
    cfg = data.get('configs') or {}
    if not isinstance(cfg, dict):
        cfg = {}
    prev = previous if isinstance(previous, dict) else {}
    return {
        'backend': _normalize_type_cfg(cfg.get('backend'), prev.get('backend')),
        'frontend': _normalize_type_cfg(cfg.get('frontend'), prev.get('frontend')),
        'h5': _normalize_type_cfg(cfg.get('h5'), prev.get('h5')),
    }


def release_enabled_types(template):
    """返回流程模板里已启用的构建类型。"""
    cfg = template.configs_dict() if template else {}
    return [t for t in _RELEASE_TYPES if bool((cfg.get(t) or {}).get('release_enabled'))]


@require_permission('page:cicd')
def list_templates():
    """流程模板列表（精简字段，详情走 GET /<id>）"""
    templates = CicdFlowTemplate.query.order_by(CicdFlowTemplate.created_at.desc()).all()
    return success_response([{
        'id': t.id,
        'project_id': t.project_id,
        'project_name': t.project.name if t.project else '',
        'project_type': t.project_type,
        'language': (t.configs_dict().get(t.project_type) or {}).get('language', ''),
        'git_url': (t.configs_dict().get(t.project_type) or {}).get('git_url', ''),
        'build_docker_image': (t.configs_dict().get(t.project_type) or {}).get('build_docker_image', ''),
        'notify_enabled': bool((t.configs_dict().get(t.project_type) or {}).get('notify_enabled')),
        'description': t.description,
        'updated_at': t.updated_at.strftime('%Y-%m-%d %H:%M:%S') if t.updated_at else None,
    } for t in templates])


@require_permission('page:cicd')
def get_template(template_id):
    """获取单个模板"""
    tpl = CicdFlowTemplate.query.get(template_id)
    if not tpl:
        return error_response('模板不存在', 404)
    return success_response(tpl.to_dict())


@require_permission('op:cicd_admin')
def create_template():
    """新增流程模板（每项目仅一个）"""
    data = request.json
    project_id = data.get('project_id')
    if not project_id:
        return error_response('请选择项目', 400)
    if CicdFlowTemplate.query.filter_by(project_id=project_id).first():
        return error_response('该项目已有流程模板', 400)

    project_type = data.get('project_type', 'backend')

    configs = _normalize_configs(data)

    # 后端服务目录允许留空：编译成功后跳过收集/打镜像，部署步骤等待平台勾选回填后重新构建（见 build-waiting-dirs）

    tpl = CicdFlowTemplate(
        project_id=project_id,
        project_type=project_type,
        description=data.get('description', ''),
        configs=json.dumps(configs, ensure_ascii=False),
    )
    db.session.add(tpl)
    db.session.commit()
    return success_response(tpl.to_dict(), '创建成功')


@require_permission('op:cicd_admin')
def update_template(template_id):
    """编辑流程模板"""
    tpl = CicdFlowTemplate.query.get(template_id)
    if not tpl:
        return error_response('模板不存在', 404)

    _old_cfg = tpl.configs_dict()
    data = request.json

    # 前后端双份配置（configs JSON）为唯一数据源
    if data.get('configs') is not None:
        tpl.configs = json.dumps(_normalize_configs(data, _old_cfg), ensure_ascii=False)

    # 通用字段（configs 为唯一数据源，仅存类型/描述）
    for field in ('project_type', 'description'):
        if field in data:
            setattr(tpl, field, data[field])

    # 后端服务目录允许留空：编译成功后跳过收集/打镜像，部署步骤等待平台勾选回填后重新构建

    db.session.commit()
    _ptype = tpl.project_type or 'backend'
    _new_cfg = tpl.configs_dict()
    _fields = ('language', 'git_docker_image', 'git_url', 'git_credential_id', 'build_docker_image',
               'build_command', 'artifact_dirs', 'artifact_dir', 'dockerfile_template_id',
               'notify_enabled', 'notify_webhook_url', 'notify_webhook_secret')
    record_audit_diff('template', 'update', tpl.id,
                      _old_cfg.get(_ptype) or {}, _new_cfg.get(_ptype) or {}, fields=_fields)
    return success_response(tpl.to_dict(), '更新成功')


@require_any_permission('page:manage', 'page:service_info', 'page:cicd', 'op:cicd_build')
def get_template_by_project(project_id):
    """构建弹窗读取该项目已启用的发版类型。"""
    tpl = CicdFlowTemplate.query.filter_by(project_id=project_id).first()
    if not tpl:
        return error_response('该项目未配置 CI/CD 流程模板', 400)
    types = release_enabled_types(tpl)
    return success_response({
        'id': tpl.id,
        'project_id': tpl.project_id,
        'release_types': types,
    })


@require_permission('op:cicd_admin')
def set_release_enabled(template_id):
    """单独切换某一类型的发版启用，立即生效。"""
    tpl = CicdFlowTemplate.query.get(template_id)
    if not tpl:
        return error_response('模板不存在', 404)
    data = request.json or {}
    project_type = data.get('project_type')
    if project_type not in _RELEASE_TYPES:
        return error_response('构建类型无效', 400)
    cfg = tpl.configs_dict()
    item = dict(cfg.get(project_type) or {})
    item['release_enabled'] = _as_bool(data.get('release_enabled'))
    cfg[project_type] = item
    tpl.configs = json.dumps(cfg, ensure_ascii=False)
    db.session.commit()
    return success_response({
        'id': tpl.id,
        'project_type': project_type,
        'release_enabled': item['release_enabled'],
        'release_types': release_enabled_types(tpl),
    }, '已更新')


@require_permission('op:cicd_admin')
def delete_template(template_id):
    """删除流程模板"""
    tpl = CicdFlowTemplate.query.get(template_id)
    if not tpl:
        return error_response('模板不存在', 404)
    db.session.delete(tpl)
    db.session.commit()
    return success_response(msg='删除成功')
