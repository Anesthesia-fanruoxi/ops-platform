// CI/CD 流程模板页：测试构建（不绑环境，只验证打包，不推送）
const CicdTestBuildMixin = {
  data() {
    return {
      tbVisible: false,
      tbTemplate: null,
      tbProjectType: 'backend',
      tbBranch: '',
      tbBranches: [],
      tbBranchLoading: false,
      tbSubmitting: false,
      tbHistory: [],
      tbHistoryLoading: false,
      tbDrawerVisible: false,
      tbBuild: null,
      tbSteps: [],
      tbLogText: '',
      tbStepES: null,
      tbLogES: null,
      tbLogRetry: null,
    };
  },
  beforeUnmount() {
    this.closeTestBuildDrawer();
  },
  methods: {
    canTestBuild() {
      return this.$auth && this.$auth.hasPermission('op:cicd_build');
    },
    tbTypeReady(tpl, projectType) {
      const cfg = ((tpl && tpl.configs) || {})[projectType] || {};
      return !!(cfg.git_url && cfg.build_command);
    },
    openTestBuild(tpl) {
      if (!this.canTestBuild()) {
        ElementPlus.ElMessage.warning('没有构建权限');
        return;
      }
      const openWith = (detail) => {
        this.tbTemplate = detail;
        const backendReady = this.tbTypeReady(detail, 'backend');
        const frontendReady = this.tbTypeReady(detail, 'frontend');
        const h5Ready = this.tbTypeReady(detail, 'h5');
        this.tbProjectType = backendReady ? 'backend' : (frontendReady ? 'frontend' : (h5Ready ? 'h5' : (detail.project_type || 'backend')));
        this.tbBranch = '';
        this.tbBranches = [];
        this.tbVisible = true;
        this.loadTestBuildBranches();
        this.loadTestBuildHistory();
      };
      if (tpl.configs) {
        openWith(tpl);
        return;
      }
      ajax('GET', '/api/cicd/templates/' + tpl.id, null, (res) => {
        if (res.code === 200 && res.data) openWith(res.data);
        else ElementPlus.ElMessage.error(res.msg || '读取模板失败');
      });
    },
    onTestBuildTypeChange() {
      this.tbBranch = '';
      this.tbBranches = [];
      this.loadTestBuildBranches();
    },
    loadTestBuildBranches() {
      if (!this.tbTemplate || !this.tbTemplate.project_id) return;
      this.tbBranchLoading = true;
      ajax('GET', '/api/cicd/builds/branches?project_id=' + this.tbTemplate.project_id + '&project_type=' + this.tbProjectType, null, (res) => {
        this.tbBranchLoading = false;
        if (res.code === 200) {
          this.tbBranches = res.data || [];
          if (!this.tbBranch && this.tbBranches.length) this.tbBranch = this.tbBranches[0];
        } else {
          ElementPlus.ElMessage.error(res.msg || '读取分支失败');
        }
      }, () => { this.tbBranchLoading = false; });
    },
    loadTestBuildHistory() {
      if (!this.tbTemplate || !this.tbTemplate.project_id) return;
      this.tbHistoryLoading = true;
      ajax('GET', '/api/cicd/builds?project_id=' + this.tbTemplate.project_id + '&test_build=1', null, (res) => {
        this.tbHistoryLoading = false;
        if (res.code === 200) this.tbHistory = res.data || [];
      }, () => { this.tbHistoryLoading = false; });
    },
    submitTestBuild() {
      if (!this.tbTemplate) return;
      if (!this.tbTypeReady(this.tbTemplate, this.tbProjectType)) {
        ElementPlus.ElMessage.warning('请先完善该类型的 Git 地址和编译命令');
        return;
      }
      if (!this.tbBranch || !String(this.tbBranch).trim()) {
        ElementPlus.ElMessage.warning('请选择或输入分支');
        return;
      }
      this.tbSubmitting = true;
      ajax('POST', '/api/cicd/builds/trigger', {
        project_id: this.tbTemplate.project_id,
        branch: String(this.tbBranch).trim(),
        project_type: this.tbProjectType,
        test_build: true,
      }, (res) => {
        this.tbSubmitting = false;
        if (res.code === 200) {
          ElementPlus.ElMessage.success('测试构建已提交，不会推送镜像，也不会部署到任何环境');
          this.tbVisible = false;
          this.openTestBuildDrawer(res.data);
        } else {
          ElementPlus.ElMessage.error(res.msg || '触发失败');
        }
      }, () => { this.tbSubmitting = false; });
    },
    openTestBuildDrawer(build) {
      if (!build || !build.id) return;
      this.tbBuild = build;
      this.tbSteps = [];
      this.tbLogText = '';
      this.tbDrawerVisible = true;
      this.connectTestBuildSteps();
      this.connectTestBuildLog();
    },
    closeTestBuildDrawer() {
      this.tbDrawerVisible = false;
      this.disconnectTestBuildSteps();
      this.disconnectTestBuildLog();
    },
    connectTestBuildSteps() {
      this.disconnectTestBuildSteps();
      if (!this.tbBuild) return;
      const token = localStorage.getItem('auth_token') || '';
      const es = new EventSource('/api/cicd/builds/' + this.tbBuild.id + '/steps/stream?token=' + encodeURIComponent(token));
      this.tbStepES = es;
      es.onmessage = (evt) => {
        const data = JSON.parse(evt.data);
        this.tbSteps = data.steps || [];
        if (data.build_status) {
          this.tbBuild = Object.assign({}, this.tbBuild, { status: data.build_status });
        }
        if (data.done) this.disconnectTestBuildSteps();
      };
      es.onerror = () => {
        es.close();
        this.tbStepES = null;
        this.fetchTestBuildSteps();
      };
    },
    disconnectTestBuildSteps() {
      if (this.tbStepES) { this.tbStepES.close(); this.tbStepES = null; }
    },
    fetchTestBuildSteps() {
      if (!this.tbBuild) return;
      ajax('GET', '/api/cicd/builds/' + this.tbBuild.id + '/steps', null, (res) => {
        if (res.code === 200 && res.data) {
          this.tbSteps = res.data.steps || [];
          if (res.data.build_status) {
            this.tbBuild = Object.assign({}, this.tbBuild, { status: res.data.build_status });
          }
        }
      });
    },
    connectTestBuildLog() {
      this.disconnectTestBuildLog();
      if (!this.tbBuild) return;
      const token = localStorage.getItem('auth_token') || '';
      const es = new EventSource('/api/cicd/builds/' + this.tbBuild.id + '/log?type=all&follow=true&token=' + encodeURIComponent(token));
      this.tbLogES = es;
      es.onmessage = (evt) => {
        try {
          const data = JSON.parse(evt.data);
          if (data && data.text) this.tbLogText += data.text;
        } catch (e) {
          if (evt.data) this.tbLogText += evt.data;
        }
        this.$nextTick(() => {
          const box = this.$refs.tbLogBox;
          if (box) box.scrollTop = box.scrollHeight;
        });
      };
      es.onerror = () => {
        es.close();
        if (this.tbLogES === es) this.tbLogES = null;
        const st = this.tbBuild && this.tbBuild.status;
        if (this.tbDrawerVisible && ['pending', 'running'].includes(st)) {
          this.tbLogRetry = setTimeout(() => this.connectTestBuildLog(), 1500);
        }
      };
    },
    disconnectTestBuildLog() {
      if (this.tbLogRetry) { clearTimeout(this.tbLogRetry); this.tbLogRetry = null; }
      if (this.tbLogES) { this.tbLogES.close(); this.tbLogES = null; }
    },
    cancelTestBuild() {
      if (!this.tbBuild) return;
      ajax('POST', '/api/cicd/builds/' + this.tbBuild.id + '/cancel', null, (res) => {
        if (res.code === 200) ElementPlus.ElMessage.success('已请求取消');
        else ElementPlus.ElMessage.error(res.msg || '取消失败');
      });
    },
    tbStatusType(st) {
      return ({ success: 'success', failed: 'danger', running: 'warning', pending: 'info', cancelled: 'info' }[st] || 'info');
    },
    tbStatusText(st) {
      return ({ success: '成功', failed: '失败', running: '构建中', pending: '等待中', cancelled: '已取消' }[st] || st || '-');
    },
    tbStepStatus(step) {
      const st = (step && step.status) || 'pending';
      if (st === 'success' || st === 'skipped') return 'success';
      if (st === 'failed') return 'error';
      if (st === 'running') return 'process';
      return 'wait';
    },
  },
};
