// 构建弹窗共用：按流程模板启用类型显示，一键发版只触发已启用类型。
const BuildReleaseMixin = {
  data() {
    return {
      releaseTypes: [],
      releaseLoaded: false,
      oneClickBranch: { backend: 'master', frontend: 'master', h5: 'master' },
      oneClickOptions: { backend: [], frontend: [], h5: [] },
      oneClickLoading: { backend: false, frontend: false, h5: false },
    };
  },
  computed: {
    oneClickMode() {
      return this.buildType === 'all';
    },
    canOneClick() {
      return !this.multiBuildMode && this.releaseLoaded && this.releaseTypes.length >= 2;
    },
    releaseDialogEmpty() {
      return this.releaseLoaded && !this.multiBuildMode && !this.releaseTypes.length;
    },
    buildDialogTitleText() {
      const envName = this.buildEnv
        ? ((this.buildEnv.project || this.selectedProject || '') + '-' + (this.buildEnv.environment || this.selectedEnv || ''))
        : '';
      if (this.oneClickMode) return '一键发版 - ' + envName;
      const label = this.buildType === 'h5' ? 'H5' : (this.buildType === 'frontend' ? '前端' : '后端');
      return '构建' + label + ' - ' + envName;
    },
  },
  methods: {
    releaseTypeLabel(type) {
      if (type === 'h5') return 'H5';
      if (type === 'frontend') return '前端';
      return '后端';
    },
    showReleaseType(type) {
      if (this.multiBuildMode) return true;
      if (!this.releaseLoaded) return false;
      return this.releaseTypes.includes(type);
    },
    lastReleaseBranch(row, type) {
      const last = row && row.builds && row.builds[type] && row.builds[type].branch;
      return last || 'master';
    },
    resetReleaseState() {
      this.releaseTypes = [];
      this.releaseLoaded = false;
      this.oneClickBranch = { backend: 'master', frontend: 'master', h5: 'master' };
      this.oneClickOptions = { backend: [], frontend: [], h5: [] };
      this.oneClickLoading = { backend: false, frontend: false, h5: false };
    },
    applyReleaseTypes(row, done) {
      ajax('GET', '/api/cicd/templates/by-project/' + row.project_id, null, (res) => {
        this.releaseLoaded = true;
        if (res.code !== 200) {
          this.releaseTypes = [];
          ElementPlus.ElMessage.error(res.msg || res.message || '该项目未配置模板');
          if (done) done(false);
          return;
        }
        this.releaseTypes = (res.data && res.data.release_types) || [];
        if (!this.releaseTypes.length) {
          if (done) done(false);
          return;
        }
        if (this.buildType === 'all') {
          if (this.releaseTypes.length < 2) this.buildType = this.releaseTypes[0];
        } else if (!this.releaseTypes.includes(this.buildType)) {
          this.buildType = this.releaseTypes[0];
        }
        if (done) done(true);
      }, () => {
        this.releaseLoaded = true;
        this.releaseTypes = [];
        if (done) done(false);
      });
    },
    loadOneClickContext(row) {
      this.releaseTypes.forEach(type => {
        this.oneClickBranch[type] = this.lastReleaseBranch(row, type);
        this.oneClickLoading[type] = true;
        ajax('GET', '/api/cicd/builds/branches?project_id=' + row.project_id + '&project_type=' + type, null, (r) => {
          this.oneClickLoading[type] = false;
          if (r.code === 200) {
            let branches = r.data || [];
            const last = this.oneClickBranch[type];
            if (last && !branches.includes(last)) branches.unshift(last);
            this.oneClickOptions[type] = branches;
            if (!this.oneClickBranch[type]) this.oneClickBranch[type] = branches.includes('master') ? 'master' : (branches[0] || 'master');
          } else {
            this.oneClickOptions[type] = [this.oneClickBranch[type] || 'master'];
            ElementPlus.ElMessage.error((r.msg || r.message || '获取分支失败') + '，可手动选择默认分支');
          }
        }, () => { this.oneClickLoading[type] = false; });
      });
      if (this.releaseTypes.includes('backend')) this._loadBuildServices(row);
    },
    escapeConfirmText(value) {
      return String(value || '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      }[ch]));
    },
    oneClickEnvName() {
      if (!this.buildEnv) return '';
      return (this.buildEnv.project || this.selectedProject || '') + '-' + (this.buildEnv.environment || this.selectedEnv || '');
    },
    collectOneClickItems() {
      if (!this.buildEnv || !this.releaseTypes.length) {
        ElementPlus.ElMessage.warning('当前没有已启用的构建类型');
        return null;
      }
      const items = [];
      for (const type of this.releaseTypes) {
        const branch = (this.oneClickBranch[type] || '').trim() || 'master';
        const item = { project_type: type, branch: branch };
        if (type === 'backend') {
          let services = [];
          if (this.serviceOptions.length > 1) {
            services = this.serviceOptions.filter(s => this.serviceToggles[s]);
            if (!services.length) {
              ElementPlus.ElMessage.warning('请至少开启一个要构建的服务');
              return null;
            }
          }
          item.services = services;
        }
        items.push(item);
      }
      return items;
    },
    confirmOneClick() {
      const items = this.collectOneClickItems();
      if (!items) return;
      const rows = items.map(item => (
        '<li><strong>' + this.releaseTypeLabel(item.project_type) + '</strong>'
        + '<span class="one-click-confirm-branch">' + this.escapeConfirmText(item.branch) + '</span></li>'
      )).join('');
      const html = '<div class="one-click-confirm">'
        + '<p class="one-click-confirm-env">' + this.escapeConfirmText(this.oneClickEnvName()) + '</p>'
        + '<p class="one-click-confirm-lead">分支和发版内容采用最近一次参数；没有记录时，分支使用 master。</p>'
        + '<ul>' + rows + '</ul></div>';
      ElementPlus.ElMessageBox.confirm(html, '确认一键发版', {
        dangerouslyUseHTMLString: true,
        confirmButtonText: '确认发版',
        cancelButtonText: '取消',
        customClass: 'one-click-confirm-box',
        closeOnClickModal: false,
      }).then(() => this.executeOneClick()).catch(() => {});
    },
    executeOneClick() {
      const items = this.collectOneClickItems();
      if (!items) return;
      this.buildTriggering = true;
      const env = this.buildEnv;
      ajax('POST', '/api/cicd/builds/trigger-release', {
        project_id: env.project_id,
        environment_id: env.id,
        fixed_ip: this.buildFixedIp,
        items: items,
      }, (res) => {
        this.buildTriggering = false;
        if (res.code === 200) {
          const builds = (res.data && res.data.builds) || [];
          ElementPlus.ElMessage.success(res.msg || ('已触发 ' + builds.length + ' 个发版任务'));
          this.buildDialogVisible = false;
          if (typeof this._afterOneClick === 'function') this._afterOneClick(builds);
        } else {
          ElementPlus.ElMessage.error(res.msg || res.message || '触发失败');
        }
      }, () => { this.buildTriggering = false; });
    },
  },
};
