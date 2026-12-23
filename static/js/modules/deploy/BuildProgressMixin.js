// 环境管理和服务信息页共用。只跟踪本页发起或打开的进行中构建，历史记录不弹窗。
const BuildProgressMixin = {
  created() {
    this.trackedBuilds = new Map();
  },
  beforeUnmount() {
    this.stopBpPolling();
    this.stopBpTimer();
    clearInterval(this.buildCheckTimer);
    this.trackedBuilds.clear();
    this.buildPageClosed = true;
  },
  methods: {
    trackBuild(build) {
      if (!build?.id || this.buildPageClosed) return;
      this.trackedBuilds.set(build.id, build);
      if (!this.buildCheckTimer) {
        this.buildCheckTimer = setInterval(() => this.checkTrackedBuilds(), 5000);
      }
      this.finishTrackedBuild(build.id, build.status);
    },
    checkTrackedBuilds() {
      // 优先使用抽屉已有的步骤推送和批次轮询，关闭抽屉后才单独查询。
      for (const [id, build] of this.trackedBuilds) {
        if (this.bpStepES && this.bpBuild?.id === id) continue;
        if (build.batch_id && this.batchTimer && this.batchData?.id === build.batch_id) continue;
        this.fetchBuildSteps(id);
      }
    },
    finishTrackedBuild(id, status, detail = {}) {
      const build = this.trackedBuilds.get(id);
      if (!build || !['success', 'failed', 'cancelled'].includes(status)) return;
      this.trackedBuilds.delete(id);
      if (!this.trackedBuilds.size) {
        clearInterval(this.buildCheckTimer);
        this.buildCheckTimer = null;
      }
      if (status !== 'failed') return;
      const label = [detail.repo_name, build.build_no || '#' + id, build.branch].filter(Boolean).join(' · ');
      ElementPlus.ElMessageBox.confirm(label + ' 构建失败，是否查看步骤日志？', '构建失败', {
        type: 'error', confirmButtonText: '去查看', cancelButtonText: '关闭',
      }).then(() => {
        if (this.buildPageClosed || this.trackedBuilds.has(id)) return;
        if (this.bpDrawerVisible && this.bpBuild?.id === id && this.bpSteps.length) {
          this.selectFailedStep();
        } else {
          this.openProgressDrawer({ ...build, ...detail, id, status }, true);
        }
      }, () => {});
    },
    selectFailedStep() {
      const failed = this.bpSteps.find(step => step.status === 'failed');
      if (failed) this.switchBpLog(failed.step_no, failed.key);
      else this.switchBpLogAll();
    },
    openProgressDrawer(build, focusFailure = false) {
      this.stopBpPolling();
      this.bpBuild = build;
      this.bpSteps = [];
      this.resetBpLog();
      this.bpLogMode = 'all';
      this.bpDrawerVisible = true;
      this.stopBpTimer();
      this.bpNow = Date.now();
      this.bpTimer = setInterval(() => { this.bpNow = Date.now(); }, 100);
      if (['pending', 'running'].includes(build.status)) this.trackBuild(build);
      this.connectBuildSteps(focusFailure);
    },
    applyBuildSteps(data, focusFailure) {
      this.bpSteps = data.steps || [];
      if (!this.bpES) this.connectBuildLog('all');
      if (focusFailure) this.selectFailedStep();
      const status = data.build_status;
      if (!status) return;
      const previous = this.bpBuild.status;
      this.bpBuild = { ...this.bpBuild, status };
      this.finishTrackedBuild(this.bpBuild.id, status);
      if (['pending', 'running'].includes(previous) && ['success', 'failed', 'cancelled'].includes(status)) {
        this.loadEnvs();
      }
    },
    connectBuildSteps(focusFailure = false) {
      this.disconnectBpSteps();
      const id = this.bpBuild.id;
      const token = localStorage.getItem('auth_token') || '';
      const es = new EventSource('/api/cicd/builds/' + id + '/steps/stream?token=' + encodeURIComponent(token));
      this.bpStepES = es;
      es.onmessage = (evt) => {
        if (this.bpStepES !== es) return;
        const data = JSON.parse(evt.data);
        this.applyBuildSteps(data, focusFailure);
        focusFailure = false;
        // 构建成功后部署可能仍在执行，等后端确认全部结束。
        if (data.done) this.disconnectBpSteps();
      };
      es.onerror = () => {
        if (this.bpStepES !== es) return;
        this.disconnectBpSteps();
        this.fetchBuildSteps(id, focusFailure);
      };
    },
    disconnectBpSteps() {
      if (this.bpStepES) { this.bpStepES.close(); this.bpStepES = null; }
    },
    fetchBuildSteps(id, focusFailure = false) {
      const tracked = this.trackedBuilds.get(id);
      ajax('GET', '/api/cicd/builds/' + id + '/steps', null, (res) => {
        if (this.buildPageClosed || this.trackedBuilds.get(id) !== tracked) return;
        if ([403, 404].includes(res.code)) {
          this.finishTrackedBuild(id, 'cancelled');
          return;
        }
        if (res.code !== 200 || !res.data) return;
        if (this.bpDrawerVisible && this.bpBuild?.id === id && !this.bpStepES) {
          this.applyBuildSteps(res.data, focusFailure);
        } else {
          this.finishTrackedBuild(id, res.data.build_status);
        }
      });
    },
  },
};
