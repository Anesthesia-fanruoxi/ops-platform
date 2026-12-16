// ============================================================
// 服务日志独立标签页查看（/log-view）
//   type=live：运行日志 → 交给 SvcLogWorkspace（左侧服务列表 + 单屏/多服务分屏）
//   type=file：NFS 日志文件内容（流式加载 + 搜索定位）
// 路由 meta.standalone = true → base.html 不渲染侧边栏/顶栏，整页只放日志
// 依赖：svc-shared.js（svcHighlightLine / SvcLogLines）、svc-styles.js（终端样式）、
//       log-workspace.js（SvcLogWorkspace）
// ============================================================

const SvcLogViewPage = {
  name: 'SvcLogViewPage',
  compilerOptions: { delimiters: ['[[', ']]'] },
  components: { SvcLogLines, SvcLogWorkspace },
  data() {
    return {
      lvType: 'live',
      lvProject: '',
      lvEnv: '',
      lvService: '',
      lvPod: '',
      lvFile: '',
      lvTail: 500,
      // file 模式数据
      lines: [],
      seq: 0,
      loading: false,
      loadingTip: '',
      searchInput: '',
      searchWord: '',
      searchIdx: -1,
      followTail: true,
    };
  },
  computed: {
    lvTitle() {
      if (this.lvType === 'file') return '日志内容 - ' + (this.lvFile || '');
      let t = '运行日志 - ' + (this.lvService || '');
      if (this.lvPod) t += ' / ' + this.lvPod;
      return t;
    },
    // 文件模式：匹配行 key 列表（流式增量填充时自动跟随）
    lvMatches() {
      const q = (this.searchWord || '').toLowerCase();
      if (!q) return [];
      const out = [];
      this.lines.forEach(l => { if (l.t.toLowerCase().includes(q)) out.push(l.k); });
      return out;
    },
    // 当前定位到的匹配行 key（行内深黄 + 整行青色强调）
    lvCurrentKey() {
      if (this.searchIdx < 0) return null;
      const k = this.lvMatches[this.searchIdx];
      return k === undefined ? null : k;
    },
    showBackToBottom() {
      return !this.followTail && !this.searchWord;
    },
  },
  created() {
    // 参数全部来自路由 query（新标签页 URL：#/log-view?type=live&project=..&env=..&service=..）
    const q = this.$route.query || {};
    this.lvType = q.type === 'file' ? 'file' : 'live';
    this.lvProject = q.project || '';
    this.lvEnv = q.env || '';
    this.lvService = q.service || '';
    this.lvPod = q.pod || '';
    this.lvFile = q.file || '';
    this.lvTail = Number(q.tail) || 500;
    // 文件流加载代次：清屏 / 重新加载时自增，用于作废仍在读取中的旧流
    this._loadGen = 0;
  },
  mounted() {
    document.title = this.lvTitle + ' - 运维平台';
    if (this.lvType === 'file') {
      window.addEventListener('keydown', this.onKeydown);
      this.loadFile();
    }
  },
  beforeUnmount() {
    if (this.lvType === 'file') window.removeEventListener('keydown', this.onKeydown);
  },
  methods: {
    // ─── file：滚动 / 搜索定位 ───────────────────────────────
    scrollToBottom(force) {
      const box = this.$refs.box;
      if (!box) return;
      box.scrollTop = box.scrollHeight;
      if (force) this.followTail = true;
    },
    onBoxScroll() {
      const box = this.$refs.box;
      if (!box) return;
      this.followTail = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
    },
    onKeydown(e) {
      if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        if (this.$refs.searchInput) this.$refs.searchInput.focus();
      }
    },
    commitSearch() {
      this.searchWord = this.searchInput;
      if (!this.searchWord) this.searchIdx = -1;
    },
    onSearchEnter() {
      if (this.searchWord !== this.searchInput) {
        this.searchWord = this.searchInput;
        this.$nextTick(() => {
          this.searchIdx = this.lvMatches.length ? 0 : -1;
          if (this.searchIdx >= 0) this.scrollToMatch();
        });
      } else {
        this.searchJump(1);
      }
    },
    searchJump(dir) {
      const n = this.lvMatches.length;
      if (!n) return;
      this.searchIdx = (this.searchIdx + dir + n) % n;
      this.scrollToMatch();
    },
    scrollToMatch() {
      const idx = this.searchIdx;
      const key = this.lvMatches[idx];
      if (key === undefined) return;
      this.$nextTick(() => {
        const box = this.$refs.box;
        const el = document.getElementById('logline-' + key);
        if (!box || !el) return;
        const br = box.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        box.scrollTop += (er.top - br.top) - 40;
      });
    },
    // ─── file：NFS 日志文件内容（流式读取） ─────────────────
    loadFile() {
      const gen = ++this._loadGen;
      this.lines = [];
      this.seq = 0;
      this.loading = true;
      this.loadingTip = '加载中...';
      this.followTail = true;
      const url = '/api/deploy/service-info/logfile/content?project=' + encodeURIComponent(this.lvProject)
        + '&env=' + encodeURIComponent(this.lvEnv) + '&service=' + encodeURIComponent(this.lvService)
        + '&file=' + encodeURIComponent(this.lvFile);
      const token = localStorage.getItem('auth_token') || '';
      fetch(url, { headers: { 'Authorization': 'Bearer ' + token } }).then(async (resp) => {
        if (gen !== this._loadGen) return;
        const ct = resp.headers.get('Content-Type') || '';
        if (!resp.ok || ct.indexOf('application/json') !== -1) {
          let msg = '读取文件失败';
          try { msg = (await resp.json()).msg || msg; } catch (e) { /* 忽略解析失败 */ }
          this.loading = false;
          this.loadingTip = msg;
          ElementPlus.ElMessage.error(msg);
          return;
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let carry = '';
        let first = true;
        while (true) {
          const r = await reader.read();
          if (r.done) break;
          // 清屏 / 重新加载后丢弃本轮剩余内容
          if (gen !== this._loadGen) return;
          carry += decoder.decode(r.value, { stream: true });
          const idx = carry.lastIndexOf('\n');
          if (idx === -1) continue;
          carry.slice(0, idx).split('\n').forEach(t => this.lines.push({ k: ++this.seq, t: t }));
          carry = carry.slice(idx + 1);
          if (first) { first = false; this.loading = false; }
        }
        if (gen !== this._loadGen) return;
        if (carry) this.lines.push({ k: ++this.seq, t: carry });
        this.loading = false;
        this.loadingTip = '';
        this.$nextTick(() => this.scrollToBottom());
      }).catch(() => {
        if (gen !== this._loadGen) return;
        this.loading = false;
        this.loadingTip = '读取文件失败';
        ElementPlus.ElMessage.error('读取文件失败');
      });
    },
    download() {
      const token = localStorage.getItem('auth_token') || '';
      const params = new URLSearchParams({
        project: this.lvProject, env: this.lvEnv,
        service: this.lvService, file: this.lvFile, token: token,
      });
      window.open('/api/deploy/service-info/logfile/download?' + params.toString());
    },
    reload() {
      if (this.lvType === 'file') this.loadFile();
    },
    // 清屏：只清当前展示内容，保留搜索/过滤条件（不重新拉文件，点「刷新」重新加载）
    clearScreen() {
      this._loadGen++;               // 作废仍在读取中的文件流
      this.lines = [];
      this.searchIdx = -1;
      this.followTail = true;
      this.loading = false;
      this.loadingTip = '已清屏，点「刷新」重新加载';
      this.$nextTick(() => this.scrollToBottom(true));
    },
  },
  template: `
  <div v-if="lvType === 'file'" class="svc-logview svc-log-dialog">
    <div class="svc-logview-bar">
      <span class="svc-log-title">[[ lvTitle ]]</span>
      <span class="svc-log-count">共 [[ lines.length ]] 行</span>
      <span class="svc-log-header-tools">
        <el-input v-model="searchInput" ref="searchInput" size="small" style="width:240px;" clearable
                  placeholder="搜索（回车定位，Ctrl+F 聚焦）" @clear="commitSearch" @keydown.enter="onSearchEnter">
          <template #prefix><span style="font-size:13px">🔍</span></template>
        </el-input>
        <span v-if="searchWord" style="color:#a8bcc0;font-size:12px;white-space:nowrap">[[ lvMatches.length ? (searchIdx + 1) + '/' + lvMatches.length : '无匹配' ]]</span>
        <el-button v-if="searchWord" size="small" :disabled="!lvMatches.length" @click="searchJump(-1)">↑</el-button>
        <el-button v-if="searchWord" size="small" :disabled="!lvMatches.length" @click="searchJump(1)">↓</el-button>
        <el-button size="small" @click="reload">刷新</el-button>
        <el-button size="small" @click="download">下载</el-button>
        <el-button size="small" @click="clearScreen">清屏</el-button>
        <el-button v-if="showBackToBottom" size="small" @click="scrollToBottom(true)">⇩ 回到底部</el-button>
      </span>
    </div>
    <div class="svc-log-terminal svc-logview-body" ref="box" @scroll="onBoxScroll">
      <div v-if="loading && !lines.length" class="svc-logview-empty">[[ loadingTip || '加载中...' ]]</div>
      <div v-else-if="!lines.length" class="svc-logview-empty">[[ loadingTip || '暂无日志内容' ]]</div>
      <svc-log-lines v-else :lines="lines" :search-word="searchWord" :current-key="lvCurrentKey"></svc-log-lines>
    </div>
  </div>
  <svc-log-workspace v-else
    :project="lvProject" :env="lvEnv"
    :initial-service="lvService" :initial-pod="lvPod" :tail="lvTail"
    standalone></svc-log-workspace>`,
};
