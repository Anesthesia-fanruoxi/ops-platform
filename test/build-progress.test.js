const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function setup() {
  const dialogs = [];
  const ctx = vm.createContext({
    localStorage: { getItem: () => '' },
    EventSource: class { close() {} },
    setInterval: () => 1, clearInterval() {},
    ElementPlus: { ElMessageBox: { confirm(message, title, options) {
      return new Promise(resolve => dialogs.push({ message, title, options, resolve }));
    } } },
  });
  for (const file of ['BuildProgressMixin.js', 'serviceinfo/mixin-buildprogress.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/js/modules/deploy', file), 'utf8'), ctx);
  }
  const [shared, svc] = vm.runInContext('[BuildProgressMixin, SvcMixinBuildProgress]', ctx);
  const page = { ...svc.data(), ...shared.methods, ...svc.methods, loadEnvs() {} };
  shared.created.call(page);
  return { page, dialogs, ctx };
}
const failure = { build_status: 'failed', steps: [{ step_no: 1, key: 'clone', status: 'failed' }], done: true };

test('closed drawer still reports failure and reopens on failed step', async () => {
  const { page, dialogs, ctx } = setup();
  page.openProgressDrawer({ id: 42, status: 'pending' });
  page.closeProgressDrawer();
  ctx.ajax = (method, url, body, cb) => {
    assert.equal(url, '/api/cicd/builds/42/steps');
    cb({ code: 200, data: failure });
  };
  page.checkTrackedBuilds();
  page.checkTrackedBuilds();
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].options.confirmButtonText, '去查看');
  dialogs[0].resolve();
  await Promise.resolve();
  page.bpStepES.onmessage({ data: JSON.stringify(failure) });
  assert.equal(page.bpDrawerVisible, true);
  assert.equal(page.bpBuild.id, 42);
  assert.equal(page.bpLogMode, 'git');
  assert.equal(dialogs.length, 1);
});

test('batch and drawer report once, rerun can fail again', async () => {
  const { page, dialogs } = setup();
  page.openProgressDrawer({ id: 2, status: 'running' });
  page.applyBuildSteps(failure);
  page.finishTrackedBuild(2, 'failed');
  assert.equal(dialogs.length, 1);
  dialogs[0].resolve();
  await Promise.resolve();
  assert.equal(page.bpLogMode, 'git');
  page.trackBuild({ id: 2, status: 'pending' });
  page.applyBuildSteps(failure);
  assert.equal(dialogs.length, 2);
});

test('history, cancellation and success stay silent', () => {
  const { page, dialogs } = setup();
  page.openProgressDrawer({ id: 1, status: 'failed' });
  page.applyBuildSteps(failure);
  for (const status of ['success', 'cancelled']) {
    page.trackBuild({ id: 2, status: 'running' });
    page.finishTrackedBuild(2, status);
  }
  assert.equal(dialogs.length, 0);
  assert.equal(page.trackedBuilds.size, 0);
});

test('batch failure opens the correct repository and falls back to all logs without steps', async () => {
  const { page, dialogs, ctx } = setup();
  const repos = [11, 12].map(build_id => ({ build_id, status: 'running', repo_name: 'repo-' + build_id }));
  ctx.ajax = (method, url, body, cb) => cb({ code: 200, data: { id: 8, repos } });
  page.openBatchDrawer(8);
  repos[0].status = 'success';
  repos[1].status = 'failed';
  page.loadBatchDetail(8);
  page.loadBatchDetail(8);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].message, /repo-12/);
  dialogs[0].resolve();
  await Promise.resolve();
  assert.equal(page.bpBuild.id, 12);
  page.bpStepES.onmessage({ data: JSON.stringify({ ...failure, steps: [] }) });
  assert.equal(page.bpLogMode, 'all');
});
