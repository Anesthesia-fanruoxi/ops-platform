// ============================================================
// 日志工作区（运行日志独立页 / 服务信息页日志弹窗共用）
//   - 左侧常驻服务列表：默认展示从入口进入的服务，点击其他服务立即切换
//   - 单屏 / 多服务分屏（2×2 网格，最多 4 框）：每框独立 SSE
//   - 切换服务 / Pod：关闭旧 SSE、清空旧行、重新订阅（不做积压缓存逻辑）
//   - 清屏：只清当前窗格已显示行，保留搜索/过滤条件
// 依赖：svc-shared.js（SvcLogLines / 常量）、svc-styles.js、utils.js（ajax/SseHub）
// ============================================================

const SvcLogWorkspace = {
  name: 'SvcLogWorkspace',
  compilerOptions: { delimiters: ['[[', ']]'] },
  components: { SvcLogLines },
  props: {
    project: { type: String, default: '' },
    env: { type: String, default: '' },
    initialService: { type: String, default: '' },
    initialPod: { type: String, default: '' },
    tail: { type: Number, default: 500 },
    // embedded：嵌在服务信息页日志弹窗中（隐藏自有顶部标题条，弹窗头负责标题/全屏/新标签页）
    embedded: { type: Boolean, default: false },
    // standalone：独立页面 /log-view 占满视口
    standalone: { type: Boolean, default: false },
  },
  data() {
    return {
      services: [],
      servicesLoading: false,
      servicesError: '',
      svcFilter: '',
      mode: 'single',        // single | multi
      multiLayout: 'grid',   // 分屏布局：grid 田字格（2×2）| columns 列展开（横向等分 n 列）
      panes: [],             // 最多 4 个窗格（单屏时仅 1 个）
      activePaneId: '',
      zoomPaneId: '',        // 分屏中放大的窗格 id（临时单屏）
      paneSeq: 0,
    };
  },
  computed: {
    filteredServices() {
      const q = (this.svcFilter || '').trim().toLowerCase();
      const list = q ? this.services.filter(s => (s.name || '').toLowerCase().includes(q)) : this.services;
      return list.slice().sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    },
    singlePane() {
      return this.panes[0] || null;
    },
    activePane() {
      return this.panes.find(p => p.id === this.activePaneId) || this.panes[0] || null;
    },
    zoomPane() {
      if (!this.zoomPaneId) return null;
      return this.panes.find(p => p.id === this.zoomPaneId) || null;
    },
    // 单屏视图（含分屏放大）下要显示的唯一窗格
    singleDisplayPanes() {
      const p = this.mode === 'single' ? this.singlePane : this.zoomPane;
      return p ? [p] : [];
    },
    emptySlotCount() {
      if (this.mode !== 'multi' || this.zoomPane) return 0;
      // 列展开：只铺已开窗格；无窗格时给 1 个空占位。田字格：固定铺满 4 格
      if (this.multiLayout === 'columns') return this.panes.length ? 0 : 1;
      return Math.max(0, 4 - this.panes.length);
    },
    paneGridStyle() {
      if (this.multiLayout !== 'columns') return null;
      const n = Math.max(1, this.panes.length);
      return { gridTemplateColumns: 'repeat(' + n + ', minmax(0, 1fr))', gridTemplateRows: '1fr' };
    },
    allPaused() {
      return this.panes.length > 0 && this.panes.every(p => p.paused);
    },
  },
  created() {
    // 非响应式运行时：paneId -> { unsub, pending, raf }
    this._rt = {};
    this._keySeq = 0;
    if (this.initialService) {
      this.addPane(this.initialService, this.initialPod || '');
    }
  },
  mounted() {
    this.loadServices();
    if (!this.embedded) window.addEventListener('keydown', this.onWinKeydown);
  },
  beforeUnmount() {
    if (!this.embedded) window.removeEventListener('keydown', this.onWinKeydown);
    this.panes.slice().forEach(p => this._clearPaneRuntime(p));
    this._rt = {};
  },
  methods: {
    // ─── 基础数据 ────────────────────────────────────────────
    loadServices() {
      if (!this.project || !this.env) {
        this.servicesError = '缺少项目或环境参数';
        return;
      }
      this.servicesLoading = true;
      this.servicesError = '';
      const url = '/api/deploy/service-info/list?project=' + encodeURIComponent(this.project)
        + '&env=' + encodeURIComponent(this.env);
      ajax('GET', url, null, (r) => {
        this.servicesLoading = false;
        if (r && r.code === 200 && r.data) {
          this.services = r.data.list || [];
          this.syncPanesWithServices();
          if (!this.panes.length) {
            const first = this.initialService || (this.services[0] && this.services[0].name);
            if (first) this.addPane(first, this.initialPod || '');
          }
        } else {
          this.servicesError = (r && r.msg) || '加载服务列表失败';
        }
      });
    },
    serviceByName(name) {
      return this.services.find(s => s.name === name) || null;
    },
    runningPods(svc) {
      return ((svc && svc.pods) || []).filter(p => p.phase === 'Running' && !p.reason);
    },
    defaultPod(pods) {
      const list = pods || [];
      const running = list.filter(p => p.phase === 'Running' && !p.reason);
      return (running[0] || list[0] || {}).name || '';
    },
    svcDot(svc) {
      const pods = (svc && svc.pods) || [];
      if (pods.some(p => p.phase === 'Running' && !p.reason)) return 'g';
      return pods.length ? 'a' : 'o';
    },
    svcMeta(svc) {
      const n = ((svc && svc.pods) || []).length;
      return n ? n + ' pod' + (n > 1 ? 's' : '') : '0 pod';
    },
    // 服务列表加载完成：同步各窗格 Pod 列表；未指定 Pod 的补齐默认 Pod 并开始连接
    syncPanesWithServices() {
      this.panes.slice().forEach((pane) => {
        const svc = this.serviceByName(pane.service);
        if (!svc) return;
        pane.pods = (svc.pods || []).slice();
        if (!pane.pod) {
          const dp = this.defaultPod(pane.pods);
          if (dp) {
            pane.pod = dp;
            this.connectPane(pane, true);
          }
        } else if (pane.pods.length && !pane.pods.some(p => p.name === pane.pod)) {
          const dp = this.defaultPod(pane.pods);
          if (dp && dp !== pane.pod) {
            pane.pod = dp;
            this.connectPane(pane, false);
          }
        }
      });
    },
    termId(pane) {
      return 'lvws-term-' + pane.id;
    },

    // ─── 窗格管理 ────────────────────────────────────────────
    addPane(serviceName, pod) {
      if (!serviceName) return null;
      const svc = this.serviceByName(serviceName);
      const pods = svc ? (svc.pods || []).slice() : [];
      const podName = pod || this.defaultPod(pods);
      this.panes.push({
        id: ++this.paneSeq,
        service: serviceName,
        pod: podName,
        pods: pods,
        lines: [],
        connected: false,
        connecting: false,
        paused: false,
        ended: false,
        detached: false,
        backlogCount: 0,
        errorText: '',
        reading: false,
        searchInput: '',
        searchWord: '',
        searchIdx: -1,
      });
      const pane = this.panes[this.panes.length - 1];
      this.activePaneId = pane.id;
      this.connectPane(pane, false);
      return pane;
    },
    bindPaneService(pane, serviceName, pod) {
      if (!pane) return;
      const svc = this.serviceByName(serviceName);
      pane.service = serviceName;
      pane.pods = svc ? (svc.pods || []).slice() : [];
      pane.pod = pod || this.defaultPod(pane.pods);
      pane.searchInput = '';
      pane.searchWord = '';
      pane.searchIdx = -1;
      // 切换服务：关闭旧 SSE、清空旧行，重新订阅新主题（不做积压/缓存）
      this.connectPane(pane, false);
    },
    onPodChange(pane, pod) {
      if (!pane || !pod || pod === pane.pod) return;
      pane.pod = pod;
      pane.searchInput = '';
      pane.searchWord = '';
      pane.searchIdx = -1;
      this.connectPane(pane, false);
    },
    closePane(pane) {
      if (!pane || this.mode === 'single') return;
      this._clearPaneRuntime(pane);
      if (this.zoomPaneId === pane.id) this.zoomPaneId = '';
      this.panes = this.panes.filter(p => p.id !== pane.id);
      if (this.activePaneId === pane.id) {
        this.activePaneId = this.panes.length ? this.panes[0].id : '';
      }
    },
    setMode(m) {
      if (this.mode === m) return;
      if (m === 'single') {
        // 切回单屏：只保留当前聚焦窗格，其余窗格断开并丢弃（不做缓存）
        const focus = this.zoomPane || this.activePane || this.panes[0] || null;
        this.panes.slice().forEach((p) => {
          if (p !== focus) this._clearPaneRuntime(p);
        });
        if (focus) {
          this.panes = [focus];
          this.activePaneId = focus.id;
        } else {
          this.panes = [];
          this.activePaneId = '';
        }
        this.zoomPaneId = '';
      }
      this.mode = m;
    },
    toggleZoom(pane) {
      if (!pane) return;
      if (this.zoomPaneId === pane.id) {
        this.zoomPaneId = '';
      } else {
        this.zoomPaneId = pane.id;
        this.activePaneId = pane.id;
      }
    },
    setActive(pane) {
      if (pane) this.activePaneId = pane.id;
    },

    // ─── 侧栏交互 ────────────────────────────────────────────
    isSvcActive(name) {
      if (this.mode === 'single') return !!(this.singlePane && this.singlePane.service === name);
      const focus = this.zoomPane || this.activePane;
      return !!(focus && focus.service === name);
    },
    isSvcOpen(name) {
      return this.panes.some(p => p.service === name);
    },
    onSidebarClick(name) {
      if (this.mode === 'single') {
        const pane = this.singlePane;
        if (!pane) { this.addPane(name); return; }
        if (pane.service !== name) this.bindPaneService(pane, name, '');
        return;
      }
      // 分屏（含放大态）
      const existing = this.panes.find(p => p.service === name);
      if (existing) {
        if (this.zoomPane && this.zoomPane.id !== existing.id) this.zoomPaneId = '';
        this.activePaneId = existing.id;
        return;
      }
      if (this.zoomPane) {
        if (this.zoomPane.service !== name) this.bindPaneService(this.zoomPane, name, '');
        return;
      }
      if (this.panes.length < 4) { this.addPane(name); return; }
      const target = this.activePane;
      if (target) {
        ElementPlus.ElMessage.info('已达 4 个窗格上限，已在当前窗格切换为 ' + name);
        this.bindPaneService(target, name, '');
      }
    },
    onEmptySelect(e) {
      const name = e.target.value;
      e.target.value = '';
      if (name) this.addPane(name);
    },

    // ─── SSE 流（每窗格独立；切换服务/Pod 即重连，旧服务不保留积压） ──
    _clearPaneRuntime(pane) {
      const rt = this._rt[pane.id];
      if (!rt) return;
      if (rt.unsub) {
        try { rt.unsub(); } catch (e) { /* 忽略退订异常 */ }
        rt.unsub = null;
      }
      if (rt.raf) { cancelAnimationFrame(rt.raf); rt.raf = null; }
      if (rt.drainTimer) { clearInterval(rt.drainTimer); rt.drainTimer = null; }
      rt.pending = [];
      rt.backlog = [];
      delete this._rt[pane.id];
    },
    // 该窗格是否处于「追踪中但不实时渲染」：手动暂停 / 搜索中 / 上滚阅读
    _paneBuffering(pane) {
      return pane.paused || !!pane.searchWord || pane.reading;
    },
    _applyBufferingState(pane) {
      if (this._paneBuffering(pane)) {
        this._stopDrain(pane);
      } else {
        const rt = this._rt[pane.id];
        if (rt && rt.backlog && rt.backlog.length) this._startDrain(pane);
      }
    },
    _startDrain(pane) {
      const rt = this._rt[pane.id];
      if (!rt || rt.drainTimer || this._paneBuffering(pane)) return;
      rt.drainTimer = setInterval(() => this._drainStep(pane), SVC_LOG_DRAIN_MS);
    },
    _drainStep(pane) {
      const rt = this._rt[pane.id];
      if (!rt) return;
      if (!rt.backlog.length) { this._stopDrain(pane); return; }
      if (this._paneBuffering(pane)) { this._stopDrain(pane); return; }
      const batch = rt.backlog.splice(0, SVC_LOG_DRAIN_BATCH);
      pane.backlogCount = rt.backlog.length;
      for (let i = 0; i < batch.length; i++) pane.lines.push(batch[i]);
      if (pane.lines.length > SVC_LOG_MAX_LINES) {
        pane.lines.splice(0, pane.lines.length - SVC_LOG_MAX_LINES);
      }
      this._scrollPaneBottom(pane);
      if (!rt.backlog.length) this._stopDrain(pane);
    },
    _stopDrain(pane) {
      const rt = this._rt[pane.id];
      if (rt && rt.drainTimer) {
        clearInterval(rt.drainTimer);
        rt.drainTimer = null;
      }
    },
    connectPane(pane, keepSearch) {
      if (!pane) return;
      this._clearPaneRuntime(pane);
      pane.lines = [];
      pane.connected = false;
      pane.connecting = true;
      pane.paused = false;
      pane.ended = false;
      pane.detached = false;
      pane.backlogCount = 0;
      pane.errorText = '';
      pane.reading = false;
      if (!keepSearch) {
        pane.searchInput = '';
        pane.searchWord = '';
      }
      pane.searchIdx = -1;
      if (!pane.pod) {
        pane.connecting = false;
        pane.errorText = '该服务暂无运行中 Pod';
        return;
      }
      const rt = { unsub: null, pending: [], raf: null, backlog: [], drainTimer: null };
      this._rt[pane.id] = rt;
      const self = this;
      const topic = 'log:' + this.project + ':' + this.env + ':'
        + pane.pod + ':' + (pane.service || '') + ':' + String(this.tail || 500);
      rt.unsub = SseHub.subscribe(topic, {
        onopen: () => {
          if (self._rt[pane.id] !== rt) return;
          pane.connecting = false;
          pane.connected = true;
          pane.ended = false;
          pane.errorText = '';
          // 连接（重）建：服务器会重放最近 tail 行，清空旧行避免重复
          pane.lines = [];
          rt.pending = [];
          if (rt.raf) { cancelAnimationFrame(rt.raf); rt.raf = null; }
        },
        onmessage: (d) => {
          if (self._rt[pane.id] !== rt) return;
          if (d.error) { self._endPane(pane, '[错误] ' + d.error); return; }
          if (d.end) { self._endPane(pane, '── 日志流结束（Pod 退出或重启）──'); return; }
          if (d.line !== undefined) self._receiveLine(pane, rt, d.line);
        },
        onerror: () => {
          if (self._rt[pane.id] !== rt) return;
          pane.connected = false;
          pane.connecting = false;
        },
      });
    },
    _receiveLine(pane, rt, text) {
      const line = { k: ++this._keySeq, t: text };
      // 不渲染状态（手动暂停 / 搜索中 / 上滚阅读）→ 只进积压区
      if (this._paneBuffering(pane)) {
        rt.backlog.push(line);
        pane.backlogCount = rt.backlog.length;
        if (pane.backlogCount >= SVC_LOG_BACKLOG_MAX && !pane.detached) {
          // 积压满额：停止追踪，等用户重连（重连会重建并重新拉取内容）
          this._closePaneStreamOnly(pane);
          pane.connected = false;
          pane.connecting = false;
          pane.detached = true;
        }
        return;
      }
      if (rt.backlog.length) {
        // 还在吐积压：新行排队保序，避免插队导致日志顺序错乱
        rt.backlog.push(line);
        if (rt.backlog.length > SVC_LOG_BACKLOG_HARD_MAX) {
          rt.backlog.splice(0, rt.backlog.length - SVC_LOG_BACKLOG_HARD_MAX);
        }
        pane.backlogCount = rt.backlog.length;
        return;
      }
      rt.pending.push(line);
      if (rt.raf) return;
      rt.raf = requestAnimationFrame(() => {
        rt.raf = null;
        if (this._rt[pane.id] !== rt) return;
        const batch = rt.pending;
        rt.pending = [];
        if (!batch.length) return;
        for (let i = 0; i < batch.length; i++) pane.lines.push(batch[i]);
        if (pane.lines.length > SVC_LOG_MAX_LINES) {
          pane.lines.splice(0, pane.lines.length - SVC_LOG_MAX_LINES);
        }
        this._scrollPaneBottom(pane);
      });
    },
    // 仅关闭订阅与渲染定时器，保留积压区（流结束 / 积压满额时用）
    _closePaneStreamOnly(pane) {
      const rt = this._rt[pane.id];
      if (!rt) return;
      if (rt.unsub) {
        try { rt.unsub(); } catch (e) { /* 忽略 */ }
        rt.unsub = null;
      }
      if (rt.raf) { cancelAnimationFrame(rt.raf); rt.raf = null; }
      if (rt.drainTimer) { clearInterval(rt.drainTimer); rt.drainTimer = null; }
      rt.pending = [];
    },
    _endPane(pane, text) {
      const rt = this._rt[pane.id];
      this._closePaneStreamOnly(pane);
      pane.connected = false;
      pane.connecting = false;
      pane.paused = false;
      pane.reading = false;
      pane.ended = true;
      const line = { k: ++this._keySeq, t: text };
      if (rt && rt.backlog.length) {
        // 有积压时提示行排在积压尾部，按节奏继续吐
        rt.backlog.push(line);
        pane.backlogCount = rt.backlog.length;
        this._applyBufferingState(pane);
      } else {
        pane.lines.push(line);
        if (pane.lines.length > SVC_LOG_MAX_LINES) {
          pane.lines.splice(0, pane.lines.length - SVC_LOG_MAX_LINES);
        }
        this._scrollPaneBottom(pane);
      }
    },
    reconnectPane(pane) {
      this.connectPane(pane, true);
    },
    _scrollPaneBottom(pane) {
      if (!pane || pane.reading || pane.paused) return;
      this.$nextTick(() => {
        const el = document.getElementById(this.termId(pane));
        if (el) el.scrollTop = el.scrollHeight;
      });
    },
    onPaneScroll(pane, e) {
      const el = e && e.target;
      if (!el || !pane) return;
      const reading = el.scrollTop + el.clientHeight < el.scrollHeight - 40;
      if (reading !== pane.reading) {
        pane.reading = reading;
        this._applyBufferingState(pane);
      }
    },

    // ─── 暂停 / 积压 / 清屏 ────────────────────────────────
    // 暂停追踪：SSE 连接保持，新行进积压区不渲染；恢复后按节奏吐出
    togglePause(pane) {
      if (!pane) return;
      pane.paused = !pane.paused;
      // 恢复时若停在历史位置（且未在搜索），回到最新
      if (!pane.paused && !pane.searchWord && pane.reading) {
        pane.reading = false;
        this._scrollPaneBottom(pane);
      }
      this._applyBufferingState(pane);
    },
    toggleAllPause() {
      const next = !this.allPaused;
      this.panes.forEach((p) => {
        p.paused = next;
        if (!next && !p.searchWord && p.reading) p.reading = false;
        this._applyBufferingState(p);
      });
      if (!next) this.panes.forEach(p => this._scrollPaneBottom(p));
    },
    // 点击积压：回到底部 + 立即吐完积压 + 恢复实时渲染（会清空搜索）
    jumpToLive(pane) {
      if (!pane) return;
      pane.paused = false;
      pane.reading = false;
      pane.searchInput = '';
      pane.searchWord = '';
      pane.searchIdx = -1;
      this._stopDrain(pane);
      const rt = this._rt[pane.id];
      if (rt && rt.backlog && rt.backlog.length) {
        const rest = rt.backlog.splice(0, rt.backlog.length);
        for (let i = 0; i < rest.length; i++) pane.lines.push(rest[i]);
        if (pane.lines.length > SVC_LOG_MAX_LINES) {
          pane.lines.splice(0, pane.lines.length - SVC_LOG_MAX_LINES);
        }
      }
      pane.backlogCount = 0;
      this._scrollPaneBottom(pane);
    },
    // 清屏：只清当前窗格已显示行与积压缓冲（保留搜索/过滤条件），SSE 连接保持
    clearPane(pane) {
      if (!pane) return;
      const rt = this._rt[pane.id];
      if (rt) {
        if (rt.raf) { cancelAnimationFrame(rt.raf); rt.raf = null; }
        if (rt.drainTimer) { clearInterval(rt.drainTimer); rt.drainTimer = null; }
        rt.pending = [];
        rt.backlog = [];
      }
      pane.lines = [];
      pane.backlogCount = 0;
      pane.detached = false;
      pane.searchIdx = -1;
      pane.reading = false;
      this.$nextTick(() => {
        const el = document.getElementById(this.termId(pane));
        if (el) el.scrollTop = 0;
      });
    },
    clearAllPanes() {
      this.panes.forEach(p => this.clearPane(p));
    },

    // ─── 搜索定位（单屏；提交式，清屏保留搜索条件） ─────────
    paneMatches(pane) {
      const q = (pane.searchWord || '').toLowerCase();
      if (!q) return [];
      const out = [];
      pane.lines.forEach(l => { if (l.t.toLowerCase().includes(q)) out.push(l.k); });
      return out;
    },
    paneCurrentKey(pane) {
      if (pane.searchIdx < 0) return null;
      const m = this.paneMatches(pane);
      const k = m[pane.searchIdx];
      return k === undefined ? null : k;
    },
    searchHitText(pane) {
      const n = this.paneMatches(pane).length;
      if (!n) return '无匹配';
      return (pane.searchIdx >= 0 ? pane.searchIdx + 1 : 0) + '/' + n;
    },
    onSearchInput(pane, val) {
      // 清空输入框：同步清掉已提交搜索词，取消高亮并恢复渲染
      const v = val === undefined ? pane.searchInput : val;
      if (!v && pane.searchWord) {
        pane.searchWord = '';
        pane.searchIdx = -1;
        this._applyBufferingState(pane);
      }
    },
    onSearchEnter(pane) {
      if (pane.searchWord !== pane.searchInput) {
        const word = pane.searchInput;
        pane.searchWord = word;
        pane.searchIdx = -1;
        this._applyBufferingState(pane);
        this.$nextTick(() => {
          const n = this.paneMatches(pane).length;
          pane.searchIdx = n ? 0 : -1;
          if (n) this.scrollToMatch(pane);
        });
      } else {
        this.searchJump(pane, 1);
      }
    },
    searchJump(pane, dir) {
      const n = this.paneMatches(pane).length;
      if (!n) return;
      let idx = pane.searchIdx;
      if (idx < 0) idx = dir > 0 ? 0 : n - 1;
      else idx = (idx + dir + n) % n;
      pane.searchIdx = idx;
      this.$nextTick(() => this.scrollToMatch(pane));
    },
    clearSearch(pane) {
      pane.searchInput = '';
      pane.searchWord = '';
      pane.searchIdx = -1;
      this._applyBufferingState(pane);
    },
    scrollToMatch(pane) {
      const idx = pane.searchIdx;
      const acts = this.paneMatches(pane);
      const key = acts[idx];
      if (key === undefined) return;
      this.$nextTick(() => {
        const box = document.getElementById(this.termId(pane));
        const el = document.getElementById('logline-' + key);
        if (!box || !el) return;
        const br = box.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        box.scrollTop += (er.top - br.top) - 40;
      });
    },
    focusSearch() {
      if (this.mode === 'single' && this.$refs.searchInput) {
        this.$refs.searchInput.focus();
      }
    },
    onWinKeydown(e) {
      if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
        if (this.mode === 'single') {
          e.preventDefault();
          this.focusSearch();
        }
      } else if (e.key === 'Escape' && this.zoomPaneId) {
        this.zoomPaneId = '';
      }
    },

    // ─── 状态显示 / 新标签页 ────────────────────────────────
    paneStatusText(pane) {
      const n = pane.backlogCount || 0;
      const q = n ? '（积压 ' + n + ' 行）' : '';
      if (pane.connecting) return '连接中…';
      if (!pane.connected) {
        if (pane.detached) return '已断开' + q + '，请重连';
        if (pane.ended) return '日志流已结束';
        if (pane.errorText) return pane.errorText;
        return pane.pod ? '未连接' : '无可用 Pod';
      }
      if (pane.paused) return '已暂停追踪' + q;
      if (pane.searchWord) return '搜索中·暂停渲染' + q;
      if (pane.reading) return '阅读中·暂停渲染' + q;
      if (n) return '正在追平积压（剩 ' + n + ' 行）';
      return '实时跟随中';
    },
    paneStatusClass(pane) {
      if (pane.connecting) return 'amber';
      if (!pane.connected) return 'red';
      if (pane.paused || pane.searchWord || pane.reading || pane.backlogCount) return 'amber';
      return 'green';
    },
    openInNewTab() {
      const p = this.zoomPane || this.activePane || this.panes[0] || null;
      const params = new URLSearchParams({
        type: 'live',
        project: this.project,
        env: this.env,
        service: p ? p.service : (this.initialService || ''),
        pod: p ? p.pod : (this.initialPod || ''),
        tail: String(this.tail || 500),
      });
      window.open('/log-view?' + params.toString(), '_blank');
    },
  },
  template: `
  <div class="svc-log-ws" :class="{ 'lvws-standalone': standalone, 'lvws-embedded': embedded }">
    <div class="lvws-top" v-if="!embedded">
      <span class="lvws-title">运行日志</span>
      <span class="lvws-crumb">项目 <b>[[ project ]]</b> · 环境 <b>[[ env ]]</b></span>
      <span class="lvws-top-right">
        <span class="lvws-note">切换服务即重连 SSE · 不做积压缓存</span>
      </span>
    </div>
    <div class="lvws-body">
      <aside class="lvws-sidebar">
        <div class="lvws-sb-head">
          <span class="t">服务列表</span>
          <span class="cnt">[[ filteredServices.length ]]</span>
        </div>
        <div class="lvws-sb-search">
          <span class="ic">🔍</span>
          <input v-model="svcFilter" placeholder="过滤服务…">
        </div>
        <div class="lvws-sb-group">全部服务</div>
        <div class="lvws-sb-list">
          <div v-if="servicesLoading" class="lvws-sb-empty">加载服务列表…</div>
          <div v-else-if="servicesError" class="lvws-sb-empty">[[ servicesError ]]</div>
          <div v-else-if="!filteredServices.length" class="lvws-sb-empty">暂无匹配服务</div>
          <div v-for="svc in filteredServices" :key="svc.name"
               class="lvws-svc-item" :class="{ active: isSvcActive(svc.name) }"
               @click="onSidebarClick(svc.name)">
            <span class="lvws-dot" :class="svcDot(svc)"></span>
            <span class="lvws-svc-name" :title="svc.name">[[ svc.name ]]</span>
            <span v-if="mode === 'multi' && isSvcOpen(svc.name)" class="lvws-opened">已开</span>
            <span v-else class="lvws-svc-meta">[[ svcMeta(svc) ]]</span>
          </div>
        </div>
      </aside>

      <main class="lvws-main">
        <div class="lvws-toolbar">
          <template v-if="mode === 'single' && singlePane">
            <span class="lvws-active-svc">
              <span class="lvws-dot" :class="paneStatusClass(singlePane)"></span>
              <span class="lvws-active-name">[[ singlePane.service ]]</span>
            </span>
            <select v-if="singlePane.pods && singlePane.pods.length" class="lvws-pod-sel"
                    :value="singlePane.pod" @change="onPodChange(singlePane, $event.target.value)">
              <option v-for="p in singlePane.pods" :key="p.name" :value="p.name">[[ p.name ]][[ p.phase && p.phase !== 'Running' ? ' (' + p.phase + ')' : '' ]]</option>
            </select>
            <span class="lvws-pill">共 [[ singlePane.lines.length ]] 行</span>
            <span class="lvws-status" :class="paneStatusClass(singlePane)">● [[ paneStatusText(singlePane) ]]</span>
            <span v-if="singlePane.backlogCount" class="lvws-backlog"
                  title="点击回到底部并恢复实时渲染（会清空搜索）"
                  @click="jumpToLive(singlePane)">积压 [[ singlePane.backlogCount ]] 行 ⇩</span>
          </template>
          <template v-else-if="mode === 'single'">
            <span class="lvws-active-svc">运行日志</span>
            <span class="lvws-pill">未选择服务</span>
          </template>
          <template v-else>
            <span class="lvws-active-svc">多服务分屏</span>
            <span class="lvws-pill">已开 [[ panes.length ]] / 4</span>
          </template>
          <span class="lvws-spacer"></span>
          <div class="lvws-seg">
            <button :class="{ on: mode === 'single' }" @click="setMode('single')">单屏</button>
            <button :class="{ on: mode === 'multi' }" @click="setMode('multi')">⊞ 分屏</button>
          </div>
          <div class="lvws-seg lvws-layout-seg" v-if="mode === 'multi' && !zoomPane">
            <button :class="{ on: multiLayout === 'grid' }" title="2×2 田字格展示" @click="multiLayout = 'grid'">田字格</button>
            <button :class="{ on: multiLayout === 'columns' }" title="已开窗格横向并排、等分列宽" @click="multiLayout = 'columns'">列展开</button>
          </div>
          <template v-if="mode === 'single'">
            <div class="lvws-search" v-if="singlePane">
              <span class="ic">🔍</span>
              <input ref="searchInput" v-model="singlePane.searchInput"
                     placeholder="搜索（回车定位，Ctrl+F 聚焦）"
                     @input="onSearchInput(singlePane, $event.target.value)"
                     @keydown.enter="onSearchEnter(singlePane)">
              <span v-if="singlePane.searchWord" class="lvws-hit">[[ searchHitText(singlePane) ]]</span>
              <button v-if="singlePane.searchWord" class="lvws-mini" :disabled="!paneMatches(singlePane).length" @click="searchJump(singlePane, -1)">↑</button>
              <button v-if="singlePane.searchWord" class="lvws-mini" :disabled="!paneMatches(singlePane).length" @click="searchJump(singlePane, 1)">↓</button>
              <button v-if="singlePane.searchInput" class="lvws-mini" title="清空搜索" @click="clearSearch(singlePane)">✕</button>
            </div>
            <button class="lvws-btn" :class="{ warning: singlePane.paused }" v-if="singlePane" @click="togglePause(singlePane)">[[ singlePane.paused ? '▶ 恢复追踪' : '⏸ 暂停追踪' ]]</button>
            <button class="lvws-btn" v-if="singlePane && !singlePane.connected && !singlePane.connecting" @click="reconnectPane(singlePane)">重连</button>
            <button class="lvws-btn" v-if="singlePane" @click="clearPane(singlePane)">清屏</button>
          </template>
          <template v-else>
            <select class="lvws-pod-sel lvws-add-sel" :disabled="panes.length >= 4" @change="onEmptySelect($event)">
              <option value="">[[ panes.length >= 4 ? '已达 4 框上限' : '＋ 添加服务…' ]]</option>
              <option v-for="svc in services" :key="svc.name" :value="svc.name" :disabled="isSvcOpen(svc.name)">[[ svc.name ]][[ isSvcOpen(svc.name) ? '（已开）' : '' ]]</option>
            </select>
            <button class="lvws-btn" @click="toggleAllPause">[[ allPaused ? '▶ 全部恢复' : '⏸ 全部暂停' ]]</button>
            <button class="lvws-btn" @click="clearAllPanes">全部清屏</button>
          </template>
        </div>

        <div class="lvws-content">
          <!-- 单屏 / 分屏放大态 -->
          <template v-if="mode === 'single' || zoomPane">
            <div class="lvws-single-pane" v-for="pane in singleDisplayPanes" :key="pane.id">
              <div class="lvws-pane-head" v-if="mode === 'multi'">
                <span class="lvws-dot" :class="paneStatusClass(pane)"></span>
                <span class="lvws-pane-name">[[ pane.service ]]</span>
                <select v-if="pane.pods && pane.pods.length" class="lvws-pod-sel sm"
                        :value="pane.pod" @change="onPodChange(pane, $event.target.value)">
                  <option v-for="p in pane.pods" :key="p.name" :value="p.name">[[ p.name ]][[ p.phase && p.phase !== 'Running' ? ' (' + p.phase + ')' : '' ]]</option>
                </select>
                <span class="sp"></span>
                <span v-if="pane.backlogCount" class="lvws-backlog mini"
                      title="点击回到底部并恢复实时渲染（会清空搜索）"
                      @click="jumpToLive(pane)">积压 [[ pane.backlogCount ]] 行 ⇩</span>
                <span class="lvws-status mini" :class="paneStatusClass(pane)">● [[ paneStatusText(pane) ]]</span>
                <button class="lvws-pbtn" v-if="!pane.connected && !pane.connecting" title="重连" @click="reconnectPane(pane)">重连</button>
                <button class="lvws-pbtn" @click="togglePause(pane)">[[ pane.paused ? '▶' : '⏸' ]]</button>
                <button class="lvws-pbtn" @click="clearPane(pane)">清屏</button>
                <button class="lvws-pbtn" @click="toggleZoom(pane)">⤡ 还原</button>
              </div>
              <div class="lvws-term" :id="termId(pane)" @scroll="onPaneScroll(pane, $event)">
                <div v-if="pane.connecting && !pane.lines.length" class="lvws-empty">正在连接日志流…</div>
                <div v-else-if="pane.errorText && !pane.lines.length" class="lvws-empty">[[ pane.errorText ]]</div>
                <div v-else-if="!pane.lines.length" class="lvws-empty">[[ pane.pod ? '暂无日志内容' : '该服务暂无运行中 Pod' ]]</div>
                <svc-log-lines v-else :lines="pane.lines" :search-word="pane.searchWord" :current-key="paneCurrentKey(pane)"></svc-log-lines>
              </div>
            </div>
            <div class="lvws-single-pane" v-if="!singleDisplayPanes.length">
              <div class="lvws-empty">请从左侧选择一个服务</div>
            </div>
          </template>

          <!-- 多窗格：田字格（2×2） / 列展开（横向等分 n 列） -->
          <div v-else class="lvws-pane-grid" :class="{ 'lvws-cols': multiLayout === 'columns' }" :style="paneGridStyle">
            <div v-for="pane in panes" :key="pane.id"
                 class="lvws-pane" :class="{ focused: pane.id === activePaneId }"
                 @click="setActive(pane)">
              <div class="lvws-pane-head">
                <span class="lvws-dot" :class="paneStatusClass(pane)"></span>
                <span class="lvws-pane-name" :title="pane.service">[[ pane.service ]]</span>
                <select v-if="pane.pods && pane.pods.length" class="lvws-pod-sel sm"
                        :value="pane.pod" @change="onPodChange(pane, $event.target.value)" @click.stop>
                  <option v-for="p in pane.pods" :key="p.name" :value="p.name">[[ p.name ]][[ p.phase && p.phase !== 'Running' ? ' (' + p.phase + ')' : '' ]]</option>
                </select>
                <span class="sp"></span>
                <span v-if="pane.backlogCount" class="lvws-backlog mini"
                      title="点击回到底部并恢复实时渲染（会清空搜索）"
                      @click.stop="jumpToLive(pane)">积压 [[ pane.backlogCount ]] ⇩</span>
                <span class="lvws-status mini" :class="paneStatusClass(pane)">● [[ paneStatusText(pane) ]]</span>
                <button class="lvws-pbtn" v-if="!pane.connected && !pane.connecting" title="重连" @click.stop="reconnectPane(pane)">重连</button>
                <button class="lvws-pbtn" title="暂停/恢复" @click.stop="togglePause(pane)">[[ pane.paused ? '▶' : '⏸' ]]</button>
                <button class="lvws-pbtn" title="清屏" @click.stop="clearPane(pane)">清屏</button>
                <button class="lvws-pbtn" title="放大" @click.stop="toggleZoom(pane)">⤢</button>
                <button class="lvws-pbtn" title="关闭" @click.stop="closePane(pane)">✕</button>
              </div>
              <div class="lvws-term" :id="termId(pane)" @scroll="onPaneScroll(pane, $event)">
                <div v-if="pane.connecting && !pane.lines.length" class="lvws-empty">正在连接日志流…</div>
                <div v-else-if="pane.errorText && !pane.lines.length" class="lvws-empty">[[ pane.errorText ]]</div>
                <div v-else-if="!pane.lines.length" class="lvws-empty">[[ pane.pod ? '暂无日志内容' : '该服务暂无运行中 Pod' ]]</div>
                <svc-log-lines v-else :lines="pane.lines" :search-word="pane.searchWord" :current-key="paneCurrentKey(pane)"></svc-log-lines>
              </div>
            </div>
            <div v-for="n in emptySlotCount" :key="'empty-' + n" class="lvws-pane-empty">
              <span class="plus">＋</span>
              <span>添加服务窗格</span>
              <span class="sub">最多 4 框 · 从左侧点选或下方选择</span>
              <select class="lvws-empty-select" @change="onEmptySelect($event)">
                <option value="">选择服务…</option>
                <option v-for="svc in services" :key="svc.name" :value="svc.name" :disabled="isSvcOpen(svc.name)">[[ svc.name ]][[ isSvcOpen(svc.name) ? '（已开）' : '' ]]</option>
              </select>
            </div>
          </div>
        </div>
      </main>
    </div>
  </div>`,
};
