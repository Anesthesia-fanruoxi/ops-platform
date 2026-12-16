// ============================================================
// 服务信息页 mixin：运行日志弹窗（承载 SvcLogWorkspace 日志工作区）
//   - 弹窗头只负责标题 / 全屏 / 新标签页；服务侧栏、单屏/分屏、搜索、清屏
//     全部由 log-workspace.js 的 SvcLogWorkspace 提供（与 /log-view 独立页共用）
//   - ESC：全屏 → 先退出全屏；非全屏 → 关闭弹窗
//   - Ctrl+F：聚焦当前单屏窗格的搜索框
// ============================================================

const SvcMixinLog = {
  data() {
    return {
      logVisible: false,
      logFullscreen: false,  // 日志全屏模式（覆盖整个窗口，ESC 先退出全屏，再按才关闭）
      logServiceName: '',
      logPods: [],
      logPod: '',
      logTail: 500,
      logWsKey: 0,           // 每次打开重建工作区（关闭旧 SSE，不带入上次窗格状态）
    };
  },
  created() {
    // 日志弹窗键盘事件（Ctrl+F 聚焦搜索 / ESC 全屏缩小或关闭）；capture 捕获阶段注册，
    // 保证先于弹窗/下拉自身的 document 级 ESC 处理执行
    window.addEventListener('keydown', this.onLogKeydown, true);
  },
  unmounted() {
    window.removeEventListener('keydown', this.onLogKeydown, true);
  },
  methods: {
    openLog(row, pod) {
      this.logServiceName = row.name;
      this.logPods = row.pods || [];
      this.logPod = pod ? pod.name : (this.logPods[0] ? this.logPods[0].name : '');
      this.logTail = 500;
      this.logWsKey++;
      this.logVisible = true;
    },
    // 在独立浏览器标签页打开运行日志（当前窗格服务 / Pod）
    openLogInNewTab() {
      const ws = this.$refs.logWs;
      if (ws && ws.openInNewTab) { ws.openInNewTab(); return; }
      const params = new URLSearchParams({
        type: 'live',
        project: this.selectedProject,
        env: this.selectedEnv,
        service: this.logServiceName || '',
        pod: this.logPod || '',
        tail: String(this.logTail),
      });
      window.open('/log-view?' + params.toString(), '_blank');
    },
    onLogKeydown(e) {
      if (!this.logVisible) return;
      if (e.key === 'Escape') {
        // 弹窗内展开的下拉/弹层（如日志行数选择）的 ESC 先交由组件自身关闭，避免误退出全屏
        const t = e.target;
        if (t && t.closest && t.closest('.el-select, .el-select-dropdown, .el-popper')) return;
        // ESC 两级语义：全屏 → 先退出全屏；非全屏 → 再关闭弹窗。
        // 弹窗自身的 closeOnPressEscape 已固定为 false，ESC 全部由这里统一处理，
        // 并用 stopPropagation 拦住焦点陷阱（ElFocusTrap）的 release-requested，
        // 否则退出全屏的同一按键会继续冒泡把弹窗一起关掉。
        e.preventDefault();
        e.stopPropagation();
        if (this.logFullscreen) {
          this.logFullscreen = false;
        } else {
          this.logVisible = false;
        }
        return;
      }
      if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        if (this.$refs.logWs && this.$refs.logWs.focusSearch) this.$refs.logWs.focusSearch();
      }
    },
    toggleLogFullscreen() {
      this.logFullscreen = !this.logFullscreen;
    },
    onLogDialogClose() {
      this.logFullscreen = false;
    },
  },
};
