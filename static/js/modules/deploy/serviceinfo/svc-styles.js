// ============================================================
// 服务信息页样式注入（带版本号：样式改动后强制覆盖旧节点，避免硬刷新后旧 CSS 缓存不更新）
// ============================================================
(function() {
  const OLD = document.getElementById('service-info-style');
  if (OLD) OLD.remove();
  const style = document.createElement('style');
  style.id = 'service-info-style';
  style.textContent = `
.svc-log-terminal {
  background: #0a2e3c; color: #a8bcc0; border-radius: 6px;
  padding: 12px 14px; height: 74vh; overflow-y: auto;
  font-family: Consolas, 'Courier New', monospace; font-size: 12.5px;
  line-height: 1.6; white-space: pre-wrap; word-break: break-all;
}
.svc-yaml-pre {
  margin: 0; padding: 12px 14px; background: #f6f8fa; border-radius: 6px;
  max-height: 62vh; overflow: auto; font-size: 12.5px;
  font-family: Consolas, Menlo, monospace; white-space: pre;
}
.svc-copy-btn {
  position: absolute; top: 8px; right: 10px; z-index: 2;
  padding: 2px 10px; font-size: 12px; line-height: 1.6;
  color: #555; background: #fff; border: 1px solid #dcdfe6;
  border-radius: 4px; cursor: pointer;
}
.svc-copy-btn:hover { color: #409eff; border-color: #c6e2ff; background: #ecf5ff; }
/* 配置弹窗自适应高度：上下各留 10%，内容擑满 */
.svc-config-dialog { height: 80vh; display: flex; flex-direction: column; --el-dialog-bg-color: #0a2e3c; }
.svc-config-dialog .el-dialog { background: #0a2e3c; }
.svc-config-dialog .el-dialog__header { background: #0a2e3c !important; border-bottom: 1px solid #1c4a5e; }
.svc-config-dialog .el-dialog__title { color: #a8bcc0 !important; font-size: 15px; }
.svc-config-dialog .el-dialog__headerbtn .el-dialog__close { color: #7fa3ad; }
.svc-config-dialog .el-dialog__headerbtn .el-dialog__close:hover { color: #d4e6ea; }
.svc-config-dialog .el-dialog__body { background: #0a2e3c !important; padding-top: 12px; }
.svc-config-header { display: flex; align-items: center; gap: 12px; width: 100%; }
.svc-config-title { color: #a8bcc0; font-size: 15px; font-weight: 600; white-space: nowrap; }
.svc-config-count { color: #7fa3ad; font-size: 12px; white-space: nowrap; }
.svc-cfg-code { position: relative; flex: 1; min-height: 0; display: flex; border-radius: 6px; overflow: hidden; background: #0a2e3c; border: 1px solid #1c4a5e; }
.svc-cfg-gutter { width: 46px; flex-shrink: 0; overflow: hidden; background: #0d3545; color: #5c8490; text-align: right; padding: 12px 8px 12px 0; font-family: Consolas, Menlo, monospace; font-size: 12.5px; line-height: 1.7; user-select: none; }
.svc-cfg-gutter-line { white-space: nowrap; }
.svc-config-dialog .el-dialog__body { flex: 1; min-height: 0; overflow: auto; }
.svc-config-dialog .el-dialog__body > div { height: 100%; display: flex; flex-direction: column; }
.svc-config-dialog .el-textarea { flex: 1; min-height: 0; display: flex; }
.svc-config-dialog .el-textarea__inner { flex: 1; height: 100%; }
/* 工具栏 / 护眼查看区 / 搜索高亮 */
.svc-cfg-toolbar { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.svc-cfg-matches { color: #888; font-size: 12px; }
.svc-cfg-content { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.svc-cfg-copy-btn {
  position: absolute; top: 8px; right: 8px; z-index: 2;
  background: rgba(10, 46, 60, 0.9); border: 1px solid #2f5a6b; color: #a8bcc0;
}
.svc-cfg-copy-btn:hover { color: #d4e6ea; border-color: #3f7a8f; background: rgba(20, 60, 78, 0.95); }
/* Nacos 配置弹窗：深色适配（搜索框/普通按钮） */
.svc-config-dialog .el-input__wrapper { background: #0d3545; box-shadow: 0 0 0 1px #1c4a5e inset; }
.svc-config-dialog .el-input__inner { color: #a8bcc0; }
.svc-config-dialog .el-input__inner::placeholder { color: #5c8490; }
.svc-config-dialog .el-input__clear { color: #5c8490; }
/* 搜索输入框内置放大镜图标（prefix 内嵌，青色，替代搜索按钮） */
.svc-input-icon { font-size: 13px; line-height: 1; color: #3aa3b8; display: inline-flex; align-items: center; }
.svc-log-dialog .svc-input-icon { color: #3aa3b8; }
.svc-config-dialog .el-button:not(.el-button--primary):not(.el-button--text) {
  background: #0d3545; border-color: #1c4a5e; color: #a8bcc0;
}
.svc-config-dialog .el-button:not(.el-button--primary):not(.el-button--text):hover {
  color: #d4e6ea; border-color: #3f7a8f; background: #123f52;
}
/* Nacos 配置弹窗滚动条：品牌靛蓝。经设计令牌变量覆盖（common.css 基座），
   含上下限位箭头着色；scrollbar-color 由变量继承兜底，避免被全局浅灰压过 */
.svc-config-dialog { --sb-size: 10px; --sb-thumb: #2f5a6b; --sb-thumb-hover: #3f7a8f; --sb-track: rgba(47, 90, 107, 0.18); }
.svc-config-pre { scrollbar-color: #2f5a6b rgba(47, 90, 107, 0.18); scrollbar-width: thin; }
.svc-config-pre::-webkit-scrollbar { width: 10px; height: 10px; }
.svc-config-pre::-webkit-scrollbar-track { background: transparent; }
.svc-config-pre::-webkit-scrollbar-thumb { background: #2f5a6b; border: 2px solid transparent; background-clip: padding-box; border-radius: 5px; }
.svc-config-pre::-webkit-scrollbar-thumb:hover { background: #3f7a8f; border: 2px solid transparent; background-clip: padding-box; }
.svc-config-dialog ::-webkit-scrollbar-button { background: #2f5a6b; }
.svc-config-dialog ::-webkit-scrollbar-button:hover { background: #3f7a8f; }
.svc-config-dialog ::-webkit-scrollbar-button:vertical:start:decrement, .svc-config-dialog ::-webkit-scrollbar-button:vertical:end:increment { height: 14px; }
.svc-config-pre {
  position: relative; z-index: 0;   /* 层叠上下文：段落参考线走 z-index:-1，压在文字下、底色上 */
  flex: 1; min-height: 0; margin: 0; padding: 12px 14px; overflow: auto;
  background: #0a2e3c; color: #a8bcc0; border-radius: 6px;
  font-family: Consolas, Menlo, monospace; font-size: 12.5px; line-height: 1.7;
}
/* YAML 段落缩进参考线：图层零尺寸不影响 pre 滚动区，竖线由 JS 按行高/字符宽定位 */
.svc-cfg-guides { position: absolute; left: 0; top: 0; width: 0; height: 0; z-index: -1; }
.svc-cfg-guide {
  position: absolute; width: 1px; background: rgba(168, 188, 192, 0.09);
  pointer-events: none;
}
.svc-cfg-guide.lvl-0 { background: rgba(168, 188, 192, 0.22); }
.svc-cfg-guide.lvl-1 { background: rgba(168, 188, 192, 0.16); }
.svc-cfg-guide.lvl-2 { background: rgba(168, 188, 192, 0.12); }

/* 日志弹窗：整体 Nacos 配置护眼背景色 */
.svc-log-dialog { --el-dialog-bg-color: #0a2e3c; }
.svc-log-dialog .el-dialog { background: #0a2e3c; }
.svc-log-dialog .el-dialog__header { background: #0a2e3c !important; border-bottom: 1px solid #1c4a5e; }
.svc-log-dialog .el-dialog__title { color: #a8bcc0 !important; font-size: 15px; }
.svc-log-dialog .el-dialog__headerbtn .el-dialog__close { color: #7fa3ad; }
.svc-log-dialog .el-dialog__headerbtn .el-dialog__close:hover { color: #d4e6ea; }
.svc-log-dialog .el-dialog__body { background: #0a2e3c !important; padding-top: 12px; }
/* 搜索命中行：整行淡青蓝底（与行内黄色 mark 形成冷暖对比，贴合终端时间戳配色） */
.svc-log-match { background: rgba(108, 182, 232, 0.10); }
/* 当前定位到的匹配行：底色加深 + 左侧青色标记条 */
.svc-log-current { background: rgba(108, 182, 232, 0.20); box-shadow: inset 3px 0 0 #6cb6e8; }
.svc-log-time { color: #6cb6e8; }
.svc-log-method { color: #c678dd; }
.svc-log-line { color: #e5c07b; }


.svc-log-header { display: flex; align-items: center; gap: 12px; width: 100%; padding-right: 30px; }
.svc-log-title { font-size: 15px; color: #a8bcc0; white-space: nowrap; }
.svc-log-count { font-size: 12px; color: #6f94a0; background: rgba(168,188,192,.12); padding: 2px 8px; border-radius: 10px; white-space: nowrap; }
.svc-log-header-tools { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; }
.svc-log-fs-tip { color: #6f94a0; font-size: 12px; white-space: nowrap; }
/* 日志全屏模式：终端铺满窗口剩余高度 */
.svc-log-dialog.svc-log-fs .svc-log-terminal { height: calc(100vh - 120px); }
.svc-log-status { display: inline-flex; align-items: center; gap: 6px; color: #a8bcc0; font-size: 12px; white-space: nowrap; }
/* 日志弹窗控件全暗色：输入框/下拉/按钮去白底 */
.svc-log-dialog .el-input__wrapper {
  background: #0f3a4c;
  box-shadow: 0 0 0 1px #1c4a5e inset;
}
.svc-log-dialog .el-input__inner { color: #a8bcc0; }
.svc-log-dialog .el-input__inner::placeholder { color: #6f94a0; }
.svc-log-dialog .el-select__caret { color: #6f94a0; }
.svc-log-dialog .el-button {
  background: #0f3a4c; border-color: #1c4a5e; color: #a8bcc0;
}
.svc-log-dialog .el-button:hover:not(:disabled) { background: #14465c; border-color: #2f5a6b; color: #d4e6ea; }
.svc-log-dialog .el-button:disabled { background: #0c3140; border-color: #164052; color: #4d6d78; }
/* 日志弹窗滚动条：品牌靛蓝。终端具体元素直接写实色，避免变量继承在深色容器失效回落浅灰；其余容器走变量 */
.svc-log-dialog { --sb-size: 8px; --sb-thumb: #2f5a6b; --sb-thumb-hover: #3f7a8f; --sb-track: rgba(47, 90, 107, 0.18); }
.svc-log-terminal { scrollbar-color: #2f5a6b rgba(47, 90, 107, 0.18); scrollbar-width: thin; }
.svc-log-terminal::-webkit-scrollbar { width: 8px; height: 8px; }
.svc-log-terminal::-webkit-scrollbar-track { background: transparent; }
.svc-log-terminal::-webkit-scrollbar-thumb { background: #2f5a6b; border-radius: 4px; }
.svc-log-terminal::-webkit-scrollbar-thumb:hover { background: #3f7a8f; }
.svc-log-dialog ::-webkit-scrollbar-button { background: #2f5a6b; }
.svc-log-dialog ::-webkit-scrollbar-button:hover { background: #3f7a8f; }
/* el-select 新版触发器（.el-select__wrapper）去白底 */
.svc-log-dialog .el-select__wrapper { background: #0f3a4c; box-shadow: 0 0 0 1px #1c4a5e inset; }
.svc-log-dialog .el-select__placeholder, .svc-log-dialog .el-select__selected-item { color: #a8bcc0; }
.svc-log-dialog .el-select__caret.el-icon, .svc-log-dialog .el-input__clear { color: #6f94a0; }
/* 下拉弹出层暗色（popper teleport 到 body，用 popper-class 单独着色） */
.svc-log-popper.el-popper { background: #0f3a4c; border: 1px solid #1c4a5e; }
.svc-log-popper .el-popper__arrow::before { background: #0f3a4c; border-color: #1c4a5e; }
.svc-log-popper .el-select-dropdown__item { color: #a8bcc0; }
.svc-log-popper .el-select-dropdown__item.is-hovering, .svc-log-popper .el-select-dropdown__item:hover { background: #14465c; color: #d4e6ea; }
.svc-log-popper .el-select-dropdown__item.is-selected { color: #6cb6e8; font-weight: 600; }
.svc-log-popper { --sb-thumb: #2f5a6b; --sb-thumb-hover: #3f7a8f; --sb-track: #0f3a4c; }

.bp-log-box {
  background: #0a2e3c;
  color: #a8bcc0;
  font-family: 'JetBrains Mono', 'Cascadia Code', 'Consolas', 'Microsoft YaHei', monospace;
  font-size: 12px;
  line-height: 1.7;
  padding: 14px 18px;
  border-radius: 6px;
  height: calc(100vh - 210px);
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
.bp-drawer {
  box-shadow: -8px 0 32px rgba(0, 0, 0, 0.28) !important;
  border-left: 3px solid #409eff;
}
.bp-drawer .el-drawer__header {
  background: #f0f6ff;
  border-bottom: 1px solid #d9e6f5;
  margin-bottom: 0;
  padding: 14px 20px;
}
.bp-drawer .el-drawer__body {
  background: #fafbfc;
  padding: 20px;
}
.bp-drawer .el-step__head,
.bp-drawer .el-step__title {
  cursor: pointer;
}
.bp-drawer .el-step__head:hover .el-step__icon {
  transform: scale(1.15);
  box-shadow: 0 0 0 4px rgba(64, 158, 255, 0.15);
}
.bp-drawer .el-step__title:hover {
  color: #409eff;
}
.bp-drawer .el-step__icon {
  transition: transform .15s, box-shadow .15s;
}
.bp-step-overview {
  font-size: 16px;
  line-height: 1;
}
.bp-drawer .el-step.bp-step-selected .el-step__icon {
  box-shadow: 0 0 0 3px rgba(64, 158, 255, 0.45);
  border-color: #409eff;
}
.bp-drawer .el-step.bp-step-selected .el-step__title {
  color: #409eff;
  font-weight: 600;
}
.build-dialog {
  height: 75vh;              /* 上留 10vh + 高 75vh = 下留 15vh */
  margin-top: 10vh !important;
  margin-bottom: 15vh !important;
  display: flex;
  flex-direction: column;
}
.build-dialog .el-dialog__header {
  flex-shrink: 0;
}
.build-dialog .el-dialog__body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
}
.build-dialog .el-dialog__body .build-two-col,
.build-dialog .el-dialog__body .build-one-click {
  flex: 1;
  min-height: 0;
}
.build-one-click {
  overflow: auto;
  padding-right: 4px;
}
.build-one-click-hint {
  color: #909399;
  font-size: 12px;
  margin: 0 0 10px;
}
.build-one-click-row {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr) minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  padding: 8px 0;
  border-bottom: 1px solid #ebeef5;
}
.build-one-click-scope { color: #909399; font-size: 12px; }
.one-click-confirm-box { width: 460px; }
.one-click-confirm-box .el-message-box__message { color: #303133; }
.one-click-confirm-env {
  margin: 0 0 8px;
  font-size: 14px;
  font-weight: 600;
  color: #303133;
}
.one-click-confirm-lead {
  margin: 0 0 12px;
  color: #303133;
  font-size: 13px;
  line-height: 1.7;
}
.one-click-confirm ul {
  list-style: none;
  margin: 0;
  padding: 0;
  border: 1px solid #c0c4cc;
  border-radius: 4px;
}
.one-click-confirm li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 11px 14px;
  border-top: 1px solid #dcdfe6;
}
.one-click-confirm li:first-child { border-top: 0; }
.one-click-confirm li strong {
  font-size: 14px;
  font-weight: 600;
  color: #303133;
}
.one-click-confirm-branch {
  font-family: Consolas, "Courier New", monospace;
  font-size: 14px;
  font-weight: 600;
  color: #1f2d3d;
}
.build-dialog .el-dialog__footer {
  flex-shrink: 0;
}
.build-scope-box {
  width: 100%;
  border: 1px solid #e4e7ed;
  border-radius: 4px;
  background: #fafafa;
  padding: 8px;
}
.build-scope-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 10px 8px;
  border-bottom: 1px solid #ebeef5;
  margin-bottom: 8px;
}
.build-scope-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 412px;
  overflow-y: auto;
}
.build-two-col {
  display: grid; grid-template-columns: 1fr 1fr; gap: 16px;
  min-height: 0;
}
.build-two-col .build-col {
  display: flex; flex-direction: column; min-height: 0; overflow: hidden;
}
.build-two-col .build-col-head { flex-shrink: 0; }
.build-two-col .svc-branch-tree {
  flex: 1; min-height: 0; max-height: none;
  overflow-y: auto;
}
.build-two-col .build-scope-list {
  flex: 1; min-height: 0; max-height: none;
}
.build-col {
  border: 1px solid #e4e7ed; border-radius: 8px; padding: 12px; background: #fafbfc;
  min-width: 0;
}
.build-col-head {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 10px; padding-bottom: 8px; border-bottom: 1px solid #ebeef5;
}
.build-col-title { font-size: 13.5px; font-weight: 600; color: #303133; }
.svc-branch-pane { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.svc-branch-pane .svc-branch-list { flex: 1; }
.svc-branch-group {
  font-size: 11.5px; color: #909399; background: #f5f7fa;
  padding: 4px 10px; position: sticky; top: 0; z-index: 1;
  border-bottom: 1px solid #ebeef5;
}
.svc-branch-recent-tag {
  background: #fdf6ec; color: #e6a23c; font-size: 10.5px; border-radius: 3px;
  padding: 0 4px; margin-right: 6px;
}
.svc-branch-item.recent { background: #fdf6ec; }
.svc-branch-item.recent:hover { background: #f5e7d0; }
.svc-col-loading { color: #909399; font-size: 12.5px; padding: 24px 0; text-align: center; }
.svc-col-empty { color: #c0c4cc; font-size: 12px; padding: 24px 0; text-align: center; }
/* 左栏分支平铺列表：直接展示全部，超出滚动 */
.svc-branch-list {
  flex: 1; min-height: 0; overflow-y: auto;
  border: 1px solid #e4e7ed; border-radius: 4px; background: #fff;
}
.svc-branch-item {
  padding: 6px 10px; font-family: monospace; font-size: 12.5px; color: #606266;
  cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  border-bottom: 1px solid #f0f2f5;
}
.svc-branch-item:hover { background: #f5f7fa; }
.svc-branch-item.active { background: #ecf5ff; color: #409eff; font-weight: 500; }
/* 右栏服务列表：直接铺满，独立滚动 */
.svc-service-list {
  flex: 1; min-height: 0; overflow-y: auto;
  display: flex; flex-direction: column; gap: 6px;
}
.svc-service-item {
  display: flex; align-items: center; justify-content: space-between;
  padding: 6px 10px; border: 1px solid #e4e7ed; border-radius: 4px; background: #fff;
}
.svc-branch-tree {
  border: 1px solid #e4e7ed; border-radius: 4px; padding: 8px; background: #fff;
  max-height: 260px; overflow-y: auto;
}
.svc-branch-tree .el-tree { background: transparent; }
.svc-toolbar-lastbuild {
  display: flex; align-items: center; gap: 6px;
  font-size: 12px; color: #606266; cursor: pointer; user-select: none;
  background: #f4f4f5; border-radius: 6px; padding: 4px 10px;
  transition: box-shadow .15s;
}
.svc-toolbar-lastbuild:hover { box-shadow: 0 0 0 3px rgba(64, 158, 255, 0.15); }
/* 构建记录弹窗：仅编号可点进日志，分支旁提供一键复制 */
.build-records-dialog .el-table__row { transition: background .15s; }
.build-records-dialog .br-no { color: #409eff; cursor: pointer; font-family: Consolas, Menlo, monospace; }
.build-records-dialog .br-no:hover { text-decoration: underline; }
.build-records-dialog .br-branch { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; }
.build-records-dialog .br-branch-name { font-family: Consolas, Menlo, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.build-records-dialog .br-copy-btn {
  flex-shrink: 0; border: none; background: transparent; color: #409eff;
  cursor: pointer; font-size: 12px; padding: 0 2px; font-family: inherit; line-height: 1.4;
}
.build-records-dialog .br-copy-btn:hover { color: #66b1ff; }
.svc-lb-label { color: #909399; flex-shrink: 0; }
.svc-lb-user { color: #303133; font-weight: 500; }
.svc-lb-branch { color: #409eff; font-family: monospace; }
.svc-lb-time { color: #c0c4cc; }
/* 摘要底色随构建结果：成功绿/失败红（EP 标准色）；构建中/取消保持默认灰 */
.svc-toolbar-lastbuild.svc-lb-success { background: #f0f9eb; }
.svc-toolbar-lastbuild.svc-lb-success .svc-lb-user,
.svc-toolbar-lastbuild.svc-lb-success .svc-lb-branch,
.svc-toolbar-lastbuild.svc-lb-success .svc-lb-time { color: #529b2e; }
.svc-toolbar-lastbuild.svc-lb-failed { background: #fef0f0; }
.svc-toolbar-lastbuild.svc-lb-failed .svc-lb-user,
.svc-toolbar-lastbuild.svc-lb-failed .svc-lb-branch,
.svc-toolbar-lastbuild.svc-lb-failed .svc-lb-time { color: #c45656; }
/* 工具栏与内容区之间的虚线分割线 */
.svc-toolbar-divider {
  border-top: 1px dashed #dcdfe6;
  margin: 0 0 12px
}
/* 工具栏运行状态指示器：监听环境构建 SSE，无任务灰显，有任务橙色高亮 */
.svc-run-status {
  display: inline-flex; align-items: center; gap: 6px;
  border: 1px solid #e4e7ed; background: #fafafa; border-radius: 6px;
  padding: 4px 10px; font-size: 12px; color: #909399;
  white-space: nowrap; user-select: none;
}
.svc-run-status.svc-run-active {
  border-color: #f3d19e; background: #fdf6ec; cursor: pointer;
  transition: box-shadow .15s;
}
.svc-run-status.svc-run-active:hover { box-shadow: 0 0 0 3px rgba(230, 162, 60, 0.18); }
.svc-run-text { color: #e6a23c; font-weight: 600; }
.svc-run-idle { color: #909399; }
.svc-active-build {
  display: flex; align-items: center; gap: 8px;
  background: #fdf6ec; border: 1px solid #f3d19e; border-radius: 6px;
  padding: 7px 12px; margin-bottom: 8px; cursor: pointer;
  transition: box-shadow .15s;
}
.svc-active-build:hover { box-shadow: 0 0 0 3px rgba(230, 162, 60, 0.18); }
.svc-active-dot {
  width: 9px; height: 9px; border-radius: 50%;
  background: #e6a23c; flex-shrink: 0;
  animation: svc-blink 1s ease-in-out infinite;
}
@keyframes svc-blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.svc-active-label { color: #e6a23c; font-weight: 600; font-size: 12.5px; flex-shrink: 0; }
.svc-active-no { font-family: Consolas, monospace; color: #303133; font-weight: 500; font-size: 12.5px; }
.svc-active-branch { color: #909399; font-size: 12px; }
.svc-active-tip { margin-left: auto; color: #c0c4cc; font-size: 11.5px; flex-shrink: 0; }
.svc-env-builds {
  background: #fff; border: 1px solid #e4e7ed; border-radius: 10px; padding: 10px 14px; margin-bottom: 12px;
}
.svc-env-builds-title { font-size: 13px; font-weight: 600; color: #303133; margin-bottom: 8px; }
.svc-env-builds-list { display: flex; flex-direction: column; gap: 6px; }
.svc-env-build { display: flex; align-items: center; gap: 10px; font-size: 12px; color: #606266; }
.svc-env-build-type { background: #ecf5ff; color: #409eff; border-radius: 4px; padding: 1px 6px; font-size: 11px; flex-shrink: 0; }
.svc-env-build-no { font-family: Consolas, monospace; color: #303133; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.svc-env-build-branch { color: #909399; flex-shrink: 0; }
.svc-env-build-status { font-weight: 500; flex-shrink: 0; }
.svc-env-build-status.bs-success { color: #67c23a; }
.svc-env-build-status.bs-running, .svc-env-build-status.bs-pending { color: #e6a23c; }
.svc-env-build-status.bs-failed { color: #f56c6c; }
.svc-env-build-time { margin-left: auto; color: #c0c4cc; font-size: 11.5px; flex-shrink: 0; }
.svc-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
  gap: 16px;
  min-height: 80px;
}
.svc-card {
  border: 1px solid #e4e7ed; border-radius: 8px; padding: 12px 14px;
  background: #fff; transition: box-shadow .2s, transform .2s;
}
.svc-card:hover { box-shadow: 0 2px 12px rgba(0,0,0,.08); transform: translateY(-1px); }
.svc-card-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.svc-card-name { font-weight: bold; font-size: 14px; color: #303133; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.svc-card-replicas { font-size: 12px; color: #606266; background: #f0f2f5; padding: 1px 8px; border-radius: 10px; flex-shrink: 0; }
.svc-card-dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
.svc-card-dot.ok { background: #67c23a; }
.svc-card-dot.warn { background: #e6a23c; }
.svc-card-dot.err { background: #f56c6c; }
.svc-card-dot.off { background: #c0c4cc; }
.svc-card-row { display: flex; gap: 8px; margin-bottom: 6px; font-size: 13px; align-items: flex-start; }
.svc-card-label { color: #909399; width: 34px; flex-shrink: 0; line-height: 22px; }
.svc-card-value { flex: 1; min-width: 0; line-height: 22px; color: #606266; }
.svc-card-image { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.svc-card-actions { border-top: 1px dashed #ebeef5; margin-top: 8px; padding-top: 8px; display: flex; justify-content: space-between; }   /* 按钮均匀分布撑满整行 */
.svc-card-actions .el-button + .el-button { margin-left: 0; }   /* 清零全局收紧间距，避免均匀分布时首间隙偏小 */
.svc-empty { padding: 40px 0; text-align: center; }
/* 首次进入、未选环境时的引导提示 */
.svc-empty-hint {
  grid-column: 1 / -1; padding: 80px 0;
  display: flex; flex-direction: column; align-items: center; gap: 6px;
}
.svc-empty-icon { font-size: 44px; line-height: 1; opacity: .7; margin-bottom: 8px; }
.svc-empty-text { font-size: 15px; color: #606266; font-weight: 500; }
.svc-empty-sub { font-size: 13px; color: #c0c4cc; }
.svc-config-pre code { background: transparent; font-family: inherit; font-size: inherit; }
/* hljs 深青蓝底配色（与部署日志同款护眼色） */
.svc-config-pre .hljs-comment, .svc-config-pre .hljs-meta { color: #6a9955; }
.svc-config-pre .hljs-attr, .svc-config-pre .hljs-attribute { color: #9cdcfe; }
.svc-config-pre .hljs-string { color: #ce9178; }
.svc-config-pre .hljs-number, .svc-config-pre .hljs-literal { color: #b5cea8; }
.svc-config-pre .hljs-bullet, .svc-config-pre .hljs-section { color: #569cd6; }
.svc-config-pre .hljs-title { color: #dcdcaa; }
.svc-search-mark { background: #e6a23c; color: #1e1e1e; border-radius: 2px; padding: 0 1px; }
.svc-search-mark.svc-search-active { background: #f56c6c; color: #fff; outline: 1px solid #ff8a8a; }
/* Nacos 配置弹窗全屏：覆盖弹窗固定 80vh 高度，铺满窗口 */
.svc-config-dialog.el-dialog--fullscreen { height: 100vh; max-width: none; margin: 0; }
.svc-config-dialog.el-dialog--fullscreen .el-dialog__body { padding: 12px 24px; }
/* 配置不存在空状态 */
.svc-cfg-empty {
  flex: 1; min-height: 300px;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  background: #fafafa; border: 1px dashed #dcdfe6; border-radius: 6px;
}
/* 编辑模式：透明 textarea 叠在高亮层上，输入即实时语法高亮 */
.svc-editor-wrap { position: relative; flex: 1; min-height: 0; }
/* 单滚动体架构：textarea 唯一滚动体，高亮层 overflow:hidden 只做视口裁剪，
   滚动跟随由 canvas transform 平移完成——scrollTop 赋值会被 clamp 导致两层失步，
   transform 平移数学精确，从根上消除重影/光标错行 */
.svc-editor-wrap .svc-editor-pre { position: absolute; inset: 0; overflow: hidden; }
.svc-editor-canvas { display: block; position: relative; will-change: transform; }
.svc-editor-textarea {
  position: absolute; inset: 0; width: 100%; height: 100%;
  padding: 12px 14px; margin: 0; border: none; outline: none; resize: none;
  background: transparent; color: transparent; caret-color: #a8bcc0;
  font-family: Consolas, Menlo, monospace; font-size: 12.5px; line-height: 1.7;
  white-space: pre; overflow: auto; box-sizing: border-box;
  overscroll-behavior: contain;   /* 滚到底后滚动不再传递给弹窗，避免视口跟动产生错位感 */
}
/* 选区：底色用比背景更沉的深蓝，浅色高亮文字在其上才清晰；
   高亮 pre 层自身选区背景置透明，避免两层叠加把文字压暗 */
/* 编辑态 textarea 滚动条：与查看区同色（宽度保持 8px，避免破坏两层滚动槽对齐） */
.svc-editor-textarea { scrollbar-color: #2f5a6b rgba(47, 90, 107, 0.18); scrollbar-width: thin; }
.svc-editor-textarea::-webkit-scrollbar { width: 8px; height: 8px; }
.svc-editor-textarea::-webkit-scrollbar-track { background: transparent; }
.svc-editor-textarea::-webkit-scrollbar-thumb { background: #2f5a6b; border: 2px solid transparent; background-clip: padding-box; border-radius: 4px; }
.svc-editor-textarea::-webkit-scrollbar-thumb:hover { background: #3f7a8f; border: 2px solid transparent; background-clip: padding-box; }
.svc-editor-textarea::selection { background: rgba(38, 79, 120, 0.92); color: transparent; }
.svc-editor-textarea::-moz-selection { background: rgba(38, 79, 120, 0.92); color: transparent; }
.svc-editor-pre ::selection, .svc-editor-pre ::-moz-selection { background: transparent; }
/* ═══ 配置弹窗右侧 Minimap 缩略图（查看/编辑通用） ═══ */
.svc-cfg-code { padding-right: 274px; }   /* 右侧为 minimap(264px) + 自绘滚动条(10px) 预留，不遮内容 */
.svc-cfg-minimap {
  position: absolute; top: 0; right: 10px; bottom: 0; width: 264px; z-index: 5;
  background: #0d3545; border-left: 1px solid #1c4a5e;
  overflow: hidden; cursor: pointer; user-select: none;
}
.svc-cfg-minimap:hover { border-left-color: #2f6a82; }
/* 布局宽 880px = 容器 264px ÷ scale 0.3，scale 后恰好铺满列宽；origin 必须左上角，否则内容以中心缩放跑偏出容器 */
.svc-cfg-minimap-pre {
  width: 880px; margin: 0; padding: 10px 8px; white-space: pre; pointer-events: none; will-change: transform;
  transform-origin: top left;
  font-family: Consolas, Menlo, monospace; font-size: 12.5px; line-height: 1.7; color: #4d7482;
}
.svc-cfg-minimap-view {
  position: absolute; left: 0; right: 0; pointer-events: none;
  background: rgba(64, 158, 255, .14);
  border-top: 1px solid rgba(103, 194, 255, .6); border-bottom: 1px solid rgba(103, 194, 255, .6);
}
/* 主内容原生竖向滚动条隐藏（自绘条贴最外缘）；横向原生条保留，Firefox scrollbar-width:none 会连横向一并隐藏（Shift+滚轮仍可横滚） */
.svc-config-pre, .svc-editor-textarea { scrollbar-width: none; }
.svc-config-pre::-webkit-scrollbar:vertical, .svc-editor-textarea::-webkit-scrollbar:vertical { display: none; }
/* 自绘竖向滚动条：thumb 品牌靛蓝（同弹窗滚动条配色规范） */
.svc-cfg-scrollbar { position: absolute; top: 0; right: 0; bottom: 0; width: 10px; z-index: 6; cursor: pointer; }
.svc-cfg-scrollbar-thumb { position: absolute; left: 2px; right: 2px; background: #2f5a6b; border-radius: 4px; }
.svc-cfg-scrollbar:hover .svc-cfg-scrollbar-thumb { background: #3f7a8f; }
/* diff 折叠占位行 */
.diff-fold-cell {
  text-align: center; padding: 4px 0; font-size: 12px;
  color: #909399; background: #fafafa; border-top: 1px solid #ebeef5; border-bottom: 1px solid #ebeef5;
}

/* ═══ 环境收藏栏（按用户落库，页面专属前缀 serviceinfo-）═══ */
/* .main 可视高 = 100vh - topbar(56) - padding上下(48)；收藏栏铺满该高度，主区仍可滚动 */
.serviceinfo-layout {
  display: flex; width: 100%; gap: 16px; align-items: stretch;
  height: calc(100vh - 104px);   /* 锁定视口高，卡片多时由内部滚动框消化，不撑开整页 */
}
/* EP 相邻按钮间距收紧（默认 12px 压半为 6px） */
.serviceinfo-layout .el-button + .el-button { margin-left: 6px; }
.serviceinfo-favbar {
  flex: 0 0 220px; width: 220px;
  background: #fafbfc; border: 1px solid #ebeef5; border-radius: 8px;
  padding: 12px; display: flex; flex-direction: column;
  transition: flex-basis .2s ease, width .2s ease, padding .2s ease;
}
.serviceinfo-favbar.collapsed { flex: 0 0 44px; width: 44px; padding: 12px 6px; }
.serviceinfo-favhead { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
.serviceinfo-favbar.collapsed .serviceinfo-favhead { justify-content: center; }
.serviceinfo-favtitle { font-size: 14px; font-weight: 600; color: #303133; white-space: nowrap; }
.serviceinfo-favbar.collapsed .serviceinfo-favtitle { display: none; }
.serviceinfo-favtoggle { font-size: 14px; color: #909399; padding: 2px 4px; }
.serviceinfo-favlist { display: flex; flex-direction: column; gap: 8px; flex: 1; min-height: 0; overflow-y: auto; }
.serviceinfo-favempty { color: #c0c4cc; font-size: 12px; text-align: center; padding: 24px 8px; line-height: 1.6; flex: 1; display: flex; align-items: center; justify-content: center; }
.serviceinfo-favcard {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  background: #fff; border: 1px solid #ebeef5; border-radius: 8px;
  padding: 8px 10px; cursor: pointer
  transition: transform .15s ease, box-shadow .15s ease, border-color .15s ease;
}
.serviceinfo-favcard[draggable="true"] { cursor: grab; }
.serviceinfo-favcard:active { cursor: grabbing; }
.svc-fav-dragging { opacity: .35; }
.serviceinfo-favcard:hover { transform: translateY(-1px); box-shadow: 0 2px 8px rgba(64, 158, 255, .10); }
.serviceinfo-favcard.is-active { background: #ecf5ff; }   /* 选中态：仅底色+圆圈变蓝，不加左侧蓝条（避免与 L 连线冲突） */
.serviceinfo-favmain { min-width: 0; flex: 1; }
.serviceinfo-favproj { font-weight: 600; font-size: 13px; color: #303133; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.serviceinfo-favenv { font-size: 12px; color: #909399; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.serviceinfo-favdot { color: #c0c4cc; margin-right: 4px; }
.serviceinfo-favcard.is-active .serviceinfo-favdot { color: #409eff; }
.serviceinfo-favdel { color: #c0c4cc; opacity: 0; transition: opacity .15s, color .15s; flex-shrink: 0; padding: 2px 4px; }
.serviceinfo-favcard:hover .serviceinfo-favdel { opacity: 1; color: #f56c6c; }
/* 收藏按项目父归纳：组头 RAL 5022 夜蓝（rgb(34,45,90)）色框（仅展示+整组拖拽），子项 L 形树状连线挂接 */
.serviceinfo-favgroup { display: flex; flex-direction: column; gap: 6px; }
.serviceinfo-favgroup + .serviceinfo-favgroup { margin-top: 10px; padding-top: 10px; border-top: 1px dashed #ebeef5; }
.serviceinfo-favgroup-head {
  display: flex; align-items: center; gap: 5px;
  background: linear-gradient(135deg, #2c3870, #222d5a);
  border: 1px solid #3d4a88; border-left: 3px solid #7488cc;
  border-radius: 6px; padding: 5px 8px;
  font-size: 13px; color: #ccd7f4;
  cursor: grab; user-select: none;
}
.serviceinfo-favgroup-head:active { cursor: grabbing; }
.serviceinfo-favgroup-icon { color: #8ea6dd; font-size: 10px; line-height: 1; }
.serviceinfo-favgroup-name { font-weight: 700; letter-spacing: .3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.serviceinfo-favgroup-cnt { margin-left: auto; font-size: 12px; color: #ccd7f4; background: rgba(255, 255, 255, .14); border-radius: 8px; padding: 0 6px; line-height: 1.6; }
/* L 形连线：竖线自组头底沿引下（top 跨过组间距），每卡一条横线 └ 挂接；末端收在最后卡中线 */
.serviceinfo-favgroup-items { position: relative; display: flex; flex-direction: column; gap: 6px; padding-left: 12px; }
.serviceinfo-favgroup-items::before {
  content: ''; position: absolute; left: 5px; top: -6px; bottom: 24px;
  width: 1px; background: #c6e2ff;
}
.serviceinfo-favcard { position: relative; }
.serviceinfo-favcard::before {
  content: ''; position: absolute; left: -7px; top: 50%; margin-top: -1px;
  width: 7px; height: 2px; background: #c6e2ff; border-radius: 1px;
}
.serviceinfo-main { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.serviceinfo-main .toolbar, .serviceinfo-main .svc-toolbar-divider { flex-shrink: 0; }
/* 工具栏下方整体内容框：卡片多时仅在框内滚动 */
.svc-main-scroll { flex: 1; min-height: 0; overflow-y: auto; }

/* ═══ 日志目录弹窗 ═══ */
.svc-logfile-name { cursor: pointer; transition: color .15s; }
.svc-logfile-name:hover { color: #409eff; text-decoration: underline; }
.svc-logfile-name.is-running { color: #67c23a; font-weight: 600; }
.svc-logfile-name.is-running:hover { color: #85ce61; }
.svc-logfile-name.is-disabled { cursor: not-allowed; color: #5c6b70; text-decoration: none; }
.svc-logfile-name.is-disabled:hover { color: #5c6b70; text-decoration: none; }
.lf-view-disabled { color: #a8abb2 !important; cursor: not-allowed !important; }
/* 内容查看弹窗暗色主题（与运行日志弹窗风格一致） */
.svc-logfile-dialog { --el-dialog-bg-color: #0a2e3c; }
.svc-logfile-dialog .el-dialog { background: #0a2e3c !important; }
.svc-logfile-dialog .el-dialog__header { background: #0a2e3c !important; border-bottom: 1px solid #1c4a5e; }
.svc-logfile-dialog .el-dialog__title { color: #a8bcc0 !important; }
.svc-logfile-dialog .el-dialog__headerbtn .el-dialog__close { color: #7fa3ad; }
.svc-logfile-dialog .el-dialog__headerbtn .el-dialog__close:hover { color: #d4e6ea; }
.svc-logfile-dialog .el-dialog__body { background: #0a2e3c !important; padding: 12px; }
.svc-logfile-dialog .el-dialog__footer { background: #0a2e3c !important; }
.svc-logfile-dialog .el-input__wrapper { background: #0f3a4c; box-shadow: 0 0 0 1px #1c4a5e inset; }
.svc-logfile-dialog .el-input__inner { color: #a8bcc0; }
.svc-logfile-dialog .el-input__inner::placeholder { color: #4d6d78; }
/* 搜索定位按钮深色（与运行日志弹窗一致，含无匹配时 disabled 态） */
.svc-logfile-dialog .el-button {
  background: #0f3a4c; border-color: #1c4a5e; color: #a8bcc0;
}
.svc-logfile-dialog .el-button:hover:not(:disabled) { background: #14465c; border-color: #2f5a6b; color: #d4e6ea; }
.svc-logfile-dialog .el-button:disabled { background: #0c3140; border-color: #164052; color: #4d6d78; }
.svc-logfile-pre {
  height: 70vh; overflow: auto; margin: 0; padding: 12px 14px;
  background: #0a2e3c; color: #a8bcc0; border-radius: 6px;
  font-family: Consolas, Menlo, monospace; font-size: 12.5px; line-height: 1.7;
  white-space: pre-wrap; word-break: break-all; min-height: 120px;
  scrollbar-color: #2f5a6b #0a2e3c; scrollbar-width: thin;
}
.svc-logfile-pre { --sb-thumb: #2f5a6b; --sb-thumb-hover: #3f7a8f; --sb-track: #0a2e3c; }
/* 搜索定位当前行：与运行日志终端同款青色整行底 + 左侧标记条 */
.lf-cur-match { background: rgba(108, 182, 232, 0.20); box-shadow: inset 3px 0 0 #6cb6e8; }
/* 服务日志独立标签页（/log-view）：整页只放日志，无侧边栏/顶栏 */
.svc-logview { height: 100vh; display: flex; flex-direction: column; background: #0a2e3c; overflow: hidden; }
.svc-logview-bar {
  flex: 0 0 auto; display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
  padding: 10px 16px; border-bottom: 1px solid #1c4a5e;
}
/* 文件名可能很长：标题限宽省略，工具区右对齐且可换行 */
.svc-logview .svc-log-title { max-width: 42vw; overflow: hidden; text-overflow: ellipsis; }
.svc-logview .svc-log-header-tools { flex-wrap: wrap; justify-content: flex-end; }
.svc-logview .svc-logview-body { flex: 1 1 auto; min-height: 0; height: auto; border-radius: 0; }
.svc-logview-empty { color: #6f94a0; font-size: 13px; padding: 12px 0; }
/* 积压提示：可点击 → 回到底部并恢复实时渲染 */
.svc-log-backlog {
  display: inline-flex; align-items: center; gap: 4px; cursor: pointer;
  padding: 2px 9px; border-radius: 10px; font-size: 12px; white-space: nowrap;
  color: #e6a23c; background: rgba(230, 162, 60, 0.14); border: 1px solid rgba(230, 162, 60, 0.45);
  transition: background .15s, color .15s;
}
.svc-log-backlog:hover { background: rgba(230, 162, 60, 0.26); color: #f3c37a; }

/* ═══ 日志工作区（左侧服务列表 + 单屏 / 多服务 2×2 分屏；独立页与弹窗共用） ═══ */
.svc-log-ws {
  display: flex; flex-direction: column; min-height: 0; min-width: 0;
  background: #0a2e3c; color: #a8bcc0; font-size: 13px;
  border-radius: 8px; overflow: hidden;
}
.svc-log-ws.lvws-standalone { height: 100vh; width: 100%; border-radius: 0; }
.svc-log-ws.lvws-embedded { height: 78vh; border-radius: 0; }
.svc-log-dialog.svc-log-fs .svc-log-ws.lvws-embedded { height: 100vh; }
.svc-log-ws-dialog .el-dialog__header { display: none !important; }
.svc-log-ws-dialog .el-dialog__body { padding: 0 !important; overflow: hidden; background: #0a2e3c !important; }
.svc-log-ws-dialog.svc-log-fs { height: 100vh; margin: 0; max-width: none; }
.svc-log-ws * { box-sizing: border-box; }
/* 顶部统一栏：标题/项目环境在左，全部按钮/搜索在右 */
.lvws-topbar {
  flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between;
  gap: 8px 14px; padding: 8px 14px; border-bottom: 1px solid #1c4a5e; background: #0b3141;
  flex-wrap: wrap; min-height: 46px;
}
.lvws-topbar-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.lvws-topbar-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end; margin-left: auto; }
.lvws-title { font-size: 14.5px; font-weight: 700; color: #d6ebee; white-space: nowrap; }
.lvws-sep { width: 1px; height: 15px; background: #24576b; flex: 0 0 auto; }
.lvws-crumb { font-size: 12px; color: #6f94a0; white-space: nowrap; }
.lvws-crumb b { color: #6cb6e8; font-weight: 600; }
.lvws-close-btn { padding: 4px 7px; color: #8fb6c1; }
.lvws-close-btn:hover { background: rgba(245, 108, 108, .16); border-color: rgba(245, 108, 108, .5); color: #f28282; }
.lvws-body { flex: 1 1 auto; min-height: 0; display: flex; }
.lvws-sidebar {
  flex: 0 0 224px; width: 224px; background: #0d3545; border-right: 1px solid #1c4a5e;
  display: flex; flex-direction: column; min-height: 0;
  transition: flex-basis .18s ease, width .18s ease;
}
.lvws-sidebar.collapsed { flex: 0 0 38px; width: 38px; align-items: center; padding-top: 8px; }
.lvws-sb-rail { flex: 1 1 auto; display: flex; justify-content: center; align-items: flex-start; }
.lvws-sb-toggle {
  margin-left: auto; border: none; background: transparent; color: #6f94a0; font-size: 15px;
  line-height: 1.2; cursor: pointer; padding: 1px 5px; border-radius: 4px; font-family: inherit;
}
.lvws-sb-toggle:hover { background: #14465c; color: #d4e6ea; }
.lvws-sidebar.collapsed .lvws-sb-toggle { margin-left: 0; }
.lvws-sb-head { display: flex; align-items: center; gap: 7px; padding: 11px 12px 8px; }
.lvws-sb-head .t { font-size: 13px; font-weight: 600; color: #cfe2e6; }
.lvws-sb-head .cnt {
  font-size: 11px; color: #6f94a0; background: rgba(168, 188, 192, .12);
  border-radius: 9px; padding: 1px 7px;
}
.lvws-sb-search {
  margin: 0 10px 8px; background: #0f3a4c; border: 1px solid #1c4a5e; border-radius: 6px;
  padding: 5px 9px; font-size: 12px; color: #5c8490; display: flex; gap: 6px; align-items: center;
}
.lvws-sb-search .ic { color: #3aa3b8; font-size: 12px; }
.lvws-sb-search input {
  flex: 1; min-width: 0; background: transparent; border: none; outline: none;
  color: #d9ecef; font-family: inherit; font-size: 12px; padding: 0;
}
.lvws-sb-search input::placeholder { color: #5c8490; }
.lvws-sb-group { font-size: 11px; color: #5c8490; padding: 4px 12px; letter-spacing: .4px; }
.lvws-sb-list {
  flex: 1 1 auto; overflow-y: auto; padding: 0 6px 8px;
  display: flex; flex-direction: column; gap: 2px;
}
.lvws-sb-list::-webkit-scrollbar { width: 6px; }
.lvws-sb-list::-webkit-scrollbar-thumb { background: #2f5a6b; border-radius: 3px; }
.lvws-sb-empty { color: #5c8490; font-size: 12px; padding: 18px 8px; text-align: center; line-height: 1.6; }
.lvws-svc-item {
  display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px;
  color: #a8bcc0; cursor: pointer; position: relative; font-size: 12.5px; line-height: 1.5;
  border: 1px solid transparent; user-select: none;
}
.lvws-svc-item:hover { background: rgba(20, 70, 92, .65); color: #d4e6ea; }
.lvws-svc-item.active { background: #123f52; border-color: #2f6a82; color: #dff1f5; font-weight: 600; }
.lvws-svc-item.active::before {
  content: ''; position: absolute; left: -6px; top: 7px; bottom: 7px; width: 3px;
  border-radius: 0 3px 3px 0; background: #6cb6e8;
}
.lvws-svc-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lvws-svc-meta { font-size: 10.5px; color: #5c8490; font-weight: 400; white-space: nowrap; }
.lvws-opened {
  font-size: 10px; padding: 0 5px; border-radius: 4px; background: rgba(108, 182, 232, .16);
  color: #9ad0ec; border: 1px solid rgba(108, 182, 232, .35); font-weight: 400; white-space: nowrap;
}
.lvws-dot {
  width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto; display: inline-block; background: #4d6d78;
}
.lvws-dot.g, .lvws-dot.green { background: #67c23a; box-shadow: 0 0 0 2px rgba(103, 194, 58, .16); }
.lvws-dot.a, .lvws-dot.amber { background: #e6a23c; box-shadow: 0 0 0 2px rgba(230, 162, 60, .16); }
.lvws-dot.r, .lvws-dot.red { background: #f56c6c; box-shadow: 0 0 0 2px rgba(245, 108, 108, .16); }
.lvws-dot.o { background: #4d6d78; }

.lvws-main { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.lvws-toolbar {
  flex: 0 0 auto; display: flex; align-items: center; gap: 8px; padding: 8px 14px;
  border-bottom: 1px solid #1c4a5e; flex-wrap: wrap;
}
.lvws-active-svc {
  display: inline-flex; align-items: center; gap: 7px; font-size: 13px; color: #d4e6ea;
  font-weight: 600; white-space: nowrap;
}
.lvws-pod-sel, .lvws-add-sel {
  background: #0f3a4c; border: 1px solid #1c4a5e; color: #b6d2d8; border-radius: 6px;
  padding: 4px 7px; font-size: 11.5px; font-family: inherit; max-width: 150px; outline: none;
  cursor: pointer;
}
.lvws-pod-sel.sm { max-width: 150px; padding: 1px 4px; font-size: 11px; }
.lvws-pod-sel option, .lvws-add-sel option { background: #0d3545; color: #a8bcc0; }
.lvws-pill {
  font-size: 11.5px; color: #6f94a0; background: rgba(168, 188, 192, .12);
  border-radius: 10px; padding: 2px 8px; white-space: nowrap;
}
.lvws-status { font-size: 11.5px; display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.lvws-status.mini { font-size: 11px; }
.lvws-status.green { color: #67c23a; }
.lvws-status.amber { color: #e6a23c; }
.lvws-status.red { color: #f56c6c; }
.lvws-spacer { flex: 1 1 auto; min-width: 4px; }
.lvws-seg {
  display: inline-flex; background: #0d3545; border: 1px solid #1c4a5e; border-radius: 6px;
  padding: 2px; gap: 2px; flex: 0 0 auto;
}
.lvws-seg button {
  border: none; background: transparent; color: #6f94a0; font-size: 12px; padding: 3px 9px;
  border-radius: 4px; cursor: pointer; font-family: inherit; white-space: nowrap;
}
.lvws-seg button.on { background: #14465c; color: #d6eef4; font-weight: 600; box-shadow: inset 0 0 0 1px #2f6a82; }
.lvws-btn {
  background: #0f3a4c; border: 1px solid #1c4a5e; color: #a8bcc0; font-size: 12px;
  border-radius: 6px; padding: 4px 10px; cursor: pointer; font-family: inherit; white-space: nowrap;
}
.lvws-btn:hover { background: #14465c; border-color: #2f5a6b; color: #d4e6ea; }
.lvws-btn.warning { background: rgba(230, 162, 60, .18); border-color: rgba(230, 162, 60, .55); color: #f3c37a; }
.lvws-btn.warning:hover { background: rgba(230, 162, 60, .28); color: #ffd591; }
.lvws-backlog {
  display: inline-flex; align-items: center; gap: 4px; cursor: pointer;
  padding: 2px 9px; border-radius: 10px; font-size: 12px; white-space: nowrap;
  color: #e6a23c; background: rgba(230, 162, 60, .14); border: 1px solid rgba(230, 162, 60, .45);
  transition: background .15s, color .15s;
}
.lvws-backlog:hover { background: rgba(230, 162, 60, .26); color: #f3c37a; }
.lvws-backlog.mini { padding: 0 6px; font-size: 10.5px; }
.lvws-search {
  display: flex; align-items: center; gap: 5px; width: 248px; flex: 0 1 248px;
  background: #0f3a4c; border: 1px solid #1c4a5e; border-radius: 6px; padding: 3px 8px;
  font-size: 12px; color: #5c8490;
}
.lvws-search .ic { color: #3aa3b8; font-size: 12px; }
.lvws-search input {
  flex: 1; min-width: 0; background: transparent; border: none; outline: none;
  color: #d9ecef; font-family: inherit; font-size: 12px; padding: 0;
}
.lvws-search input::placeholder { color: #5c8490; }
.lvws-hit { color: #6f94a0; font-size: 11px; white-space: nowrap; }
.lvws-mini {
  border: none; background: transparent; color: #8fc6d4; font-size: 12px; cursor: pointer;
  padding: 0 3px; border-radius: 3px; font-family: inherit; line-height: 1.4;
}
.lvws-mini:hover:not(:disabled) { background: #14465c; color: #d6eef4; }
.lvws-mini:disabled { color: #3d6472; cursor: not-allowed; }

.lvws-content { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.lvws-single-pane {
  flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column;
  margin: 10px 12px 12px; border: 1px solid #1c4a5e; border-radius: 8px;
  overflow: hidden; background: #0a2e3c;
}
/* 内容区细服务名称条：只显示状态点 + 服务名（不显示 Pod 名/按钮/状态文字） */
.lvws-svc-bar {
  flex: 0 0 auto; display: flex; align-items: center; gap: 7px; padding: 7px 14px;
  background: #0b3141; border-bottom: 1px solid rgba(28, 74, 94, .7);
  font-size: 12.5px; font-weight: 600; color: #d6ebee; letter-spacing: .2px; min-width: 0;
}
.lvws-svc-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lvws-pane .lvws-svc-bar { padding: 6px 10px; font-size: 12px; }
.lvws-svc-bar { flex-wrap: wrap; row-gap: 5px; }
.lvws-pane-spacer { flex: 1 1 auto; min-width: 4px; }
.lvws-svc-bar .lvws-pbtn {
  background: #0f3a4c; border: 1px solid #1c4a5e; color: #a8bcc0; padding: 3px 8px;
  border-radius: 5px; font-size: 11.5px;
}
.lvws-svc-bar .lvws-pbtn:hover { background: #14465c; border-color: #2f5a6b; color: #d4e6ea; }
.lvws-search.lvws-pane-search { width: 220px; flex: 1 1 160px; max-width: 260px; padding: 2px 7px; }
.lvws-pane .lvws-pane-count { display: none; }
.lvws-pane .lvws-svc-title { max-width: 38%; }
.lvws-pane .lvws-search.lvws-pane-search {
  width: 120px; flex: 1 1 80px; min-width: 64px; max-width: 200px; padding: 1px 5px;
}
.lvws-pane .lvws-search.lvws-pane-search input { font-size: 11px; }
.lvws-pane .lvws-backlog { padding: 0 6px; font-size: 10.5px; }
.lvws-view-seg button { min-width: 72px; }
.lvws-pane-grid {
  flex: 1 1 auto; min-height: 0; display: grid; gap: 8px; padding: 10px 12px 12px;
  grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; overflow: hidden;
}
/* 列展开：横向等分 n 列（具体列数由内联 grid-template-columns 控制） */
.lvws-pane-grid.lvws-cols { grid-template-columns: 1fr; grid-template-rows: 1fr; }
.lvws-cols .lvws-pane-head { gap: 5px; padding: 6px 7px; }
.lvws-cols .lvws-pane-head .lvws-status { display: none; }
.lvws-cols .lvws-pane-name { max-width: 40%; }
.lvws-cols .lvws-pod-sel.sm { max-width: 96px; }
.lvws-layout-seg button { min-width: 52px; }
.lvws-add-sel { max-width: 150px; }
.lvws-add-sel:disabled { color: #4d6d78; cursor: not-allowed; }
.lvws-pane {
  min-width: 0; min-height: 0; display: flex; flex-direction: column;
  border: 1px solid #1c4a5e; border-radius: 8px; overflow: hidden; background: #0a2e3c;
  cursor: pointer;
}
.lvws-pane.focused { border-color: #2f7d96; box-shadow: 0 0 0 1px rgba(58, 163, 184, .45); }
.lvws-pane-head {
  flex: 0 0 auto; display: flex; align-items: center; gap: 7px; padding: 6px 9px;
  background: #0d3545; border-bottom: 1px solid #1c4a5e; min-width: 0;
}
.lvws-pane-head .sp { flex: 1 1 auto; min-width: 4px; }
.lvws-pane-name {
  font-size: 12px; font-weight: 600; color: #d6ebee; white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis; max-width: 45%;
}
.lvws-pbtn {
  border: none; background: transparent; color: #6f94a0; font-size: 11.5px; cursor: pointer;
  padding: 1px 4px; border-radius: 4px; font-family: inherit; white-space: nowrap;
}
.lvws-pbtn:hover { background: #0f3a4c; color: #d4e6ea; }
.lvws-term {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px 14px; background: #0a2e3c;
  font-family: Consolas, 'Courier New', monospace; font-size: 12px; line-height: 1.72;
  color: #a8bcc0; white-space: pre-wrap; word-break: break-all;
  scrollbar-color: #2f5a6b rgba(47, 90, 107, 0.18); scrollbar-width: thin;
}
.lvws-pane .lvws-term { font-size: 11.5px; line-height: 1.66; padding: 8px 10px; }
.lvws-term::-webkit-scrollbar { width: 8px; height: 8px; }
.lvws-term::-webkit-scrollbar-track { background: transparent; }
.lvws-term::-webkit-scrollbar-thumb { background: #2f5a6b; border-radius: 4px; }
.lvws-term::-webkit-scrollbar-thumb:hover { background: #3f7a8f; }
.lvws-empty { color: #5c8490; font-size: 12.5px; padding: 14px 4px; text-align: center; }
.lvws-pane-empty {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 7px;
  border: 1px dashed #2b5c70; border-radius: 8px; background: rgba(15, 58, 76, .35);
  color: #5c8490; font-size: 12.5px; text-align: center; padding: 10px; min-height: 0;
}
.lvws-pane-empty .plus { font-size: 22px; line-height: 1; color: #4f8da0; }
.lvws-pane-empty .sub { font-size: 11px; color: #4d7482; }
.lvws-empty-select {
  margin-top: 2px; background: #0f3a4c; border: 1px solid #1c4a5e; color: #9ec8d3;
  border-radius: 6px; padding: 4px 8px; font-size: 11.5px; font-family: inherit; outline: none;
  max-width: 180px; cursor: pointer;
}
.lvws-empty-select option { background: #0d3545; color: #a8bcc0; }
`;

  document.head.appendChild(style);
})();
