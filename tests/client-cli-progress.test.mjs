import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/client/settings-panel.js', import.meta.url), 'utf8');
const apiSource = readFileSync(new URL('../src/client/api-and-theme.js', import.meta.url), 'utf8');
const moduleExports = {};
runInNewContext(source, {
  exports: moduleExports, __host: { React: {}, h() { throw Error('这些测试不构造或渲染页面'); } },
  __localRequire: () => ({}), AbortController, setTimeout, clearTimeout,
});
const { normalizeCliInstallProgress: normalize, restoreCliInstallReminder, cliInstallProgressView: view, createCliInstallTracker } = moduleExports;
const START = Date.parse('2026-12-25T07:00:00.000Z');
const stamp = offset => new Date(START + offset).toISOString();
const progress = (phase = 'downloading', extra = {}) => ({
  operationId: 'new', phase, running: !['completed', 'failed', 'cancelled'].includes(phase),
  downloadedBytes: 1024, totalBytes: 4096, percent: 25,
  startedAt: stamp(1), updatedAt: stamp(2), restartRequired: phase === 'completed', error: '', ...extra,
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

function trackerHarness(previousRestartRequired = false) {
  const timers = new Map(), delays = new Map(), states = [], connections = [], calls = [], pending = [];
  let serial = 0;
  const tracker = createCliInstallTracker({
    now: () => START, previousOperationId: 'old', previousRestartRequired,
    schedule(fn, delay) { timers.set(++serial, fn); delays.set(serial, delay); return serial; },
    unschedule(id) { timers.delete(id); delays.delete(id); },
    onProgress: p => states.push(p), onConnection: text => connections.push(text),
    api(...args) { calls.push(args); const d = deferred(); pending.push(d); return d.promise; },
  });
  return { tracker, timers, states, connections, calls, pending,
    tick(delay = 650) {
      const entry = [...timers].find(([id]) => delays.get(id) === delay);
      assert.ok(entry, `missing ${delay}ms timer`);
      const [id, fn] = entry; timers.delete(id); delays.delete(id); fn();
    },
  };
}

test('默认 idle；只有下载有实际百分比，只有安装完成是 100%', () => {
  assert.equal(normalize().phase, 'idle');
  assert.equal(normalize().percent, null);
  for (const phase of ['idle', 'manifest', 'checking', 'verifying', 'extracting', 'stopping', 'replacing', 'finalizing', 'failed', 'cancelled']) {
    const p = normalize(progress(phase, { percent: 100, restartRequired: true }));
    assert.equal(p.percent, null, phase);
    assert.equal(p.restartRequired, true, phase);
    assert.ok(view(p).label.length > 3, phase);
  }
  assert.equal(normalize(progress()).percent, 25);
  assert.equal(normalize(progress('downloading', { percent: 100 })).percent, 99.9);
  assert.equal(normalize(progress('downloading', { percent: -3 })).percent, 0);
  assert.equal(normalize(progress('downloading', { totalBytes: null })).percent, null);
  assert.equal(normalize(progress('downloading', { totalBytes: 0 })).percent, null);
  assert.equal(normalize(progress('downloading', { percent: NaN })).percent, null);
  assert.equal(normalize(progress('completed')).percent, 100);
  assert.equal(normalize(progress('completed')).restartRequired, true);
  assert.equal(normalize(progress('completed', { running: true })).percent, null);
  assert.equal(normalize(progress('downloading', { downloadedBytes: -5 })).downloadedBytes, 0);
});

test('中文阶段与真实字节、下载百分比；未知长度与校验不伪造百分比', () => {
  assert.equal(view(progress()).detail, '1,024 B / 4,096 B · 下载 25%');
  assert.match(view(progress('downloading', { totalBytes: null })).detail, /1,024 B \/ 总大小未知.*待确认/u);
  assert.equal(view(progress('verifying')).label, '正在校验下载文件…');
  assert.equal(view(progress('verifying')).detail, '');
  assert.equal(view(progress('completed')).detail, '100%');
});

test('点击同步出现 manifest；650ms 单飞，轮询错误仅提示连接并继续', async () => {
  const h = trackerHarness();
  assert.equal(h.states[0].phase, 'manifest');
  assert.equal(h.states[0].running, true);
  h.tick();
  assert.equal(h.calls.length, 1);
  assert.equal(h.timers.size, 0, '请求在途期间无计时器，杜绝叠加');
  assert.equal(h.calls[0][0], '/api/antigravity-acp/cli/install/progress');
  assert.equal(h.calls[0][1], 'GET');
  assert.equal(h.calls[0][3].timeoutMs, 5000);
  assert.ok(h.calls[0][3].signal);
  h.pending[0].reject(Error('网络中断'));
  await flush();
  assert.match(h.connections.at(-1), /网络中断.*安装请求仍在等待/u);
  assert.equal(h.states.at(-1).phase, 'manifest');
  h.tick();
  h.pending[1].resolve({ ok: true, progress: progress() });
  await flush();
  assert.equal(h.connections.at(-1), '');
  assert.equal(h.states.at(-1).percent, 25);
  h.tracker.stop();
  assert.equal(h.timers.size, 0);
});

test('旧 operationId、旧时间、同操作乱序响应以及完成后的回退全部忽略', async () => {
  const h = trackerHarness();
  for (const p of [progress('completed', { operationId: 'old' }), progress('completed', { operationId: 'unknown-old', startedAt: stamp(-1000) }), progress('idle', { operationId: '' })]) {
    h.tick(); h.pending.at(-1).resolve({ progress: p }); await flush();
    assert.equal(h.states.at(-1).phase, 'manifest');
  }
  h.tick(); h.pending.at(-1).resolve({ progress: progress('verifying', { updatedAt: stamp(50) }) }); await flush();
  for (const p of [progress('downloading', { operationId: 'other', updatedAt: stamp(60) }), progress('downloading', { updatedAt: stamp(20) })]) {
    h.tick(); h.pending.at(-1).resolve({ progress: p }); await flush();
    assert.equal(h.states.at(-1).phase, 'verifying');
  }
  assert.equal(h.tracker.acceptPost({ progress: progress('completed', { operationId: 'old' }) }), false);
  assert.equal(h.tracker.acceptPost({ progress: progress('completed', { updatedAt: stamp(100) }) }), true);
  h.tick(); h.pending.at(-1).resolve({ progress: progress('downloading', { updatedAt: stamp(200) }) }); await flush();
  assert.equal(h.states.at(-1).phase, 'completed');
  h.tracker.stop();
});

test('GET 已确认完成后 POST 响应丢失仍保持 100% 和重启提醒', async () => {
  const h = trackerHarness();
  h.tick();
  h.pending[0].resolve({ progress: progress('completed') });
  await flush();
  assert.equal(h.tracker.fail(Error('POST response lost')), true);
  assert.equal(h.states.at(-1).phase, 'completed');
  assert.equal(h.states.at(-1).percent, 100);
  assert.equal(h.states.at(-1).restartRequired, true);
  h.tracker.stop();
});

test('重开面板恢复服务端完成提醒，迟到初始 GET 不覆盖新安装状态', () => {
  const completed = { progress: progress('completed') };
  assert.equal(restoreCliInstallReminder(null, completed).restartRequired, true);
  const running = progress('downloading');
  assert.deepEqual({ ...restoreCliInstallReminder(running, completed) }, { ...running, restartRequired: true });
  assert.equal(restoreCliInstallReminder(null, { progress: progress('failed') }), null);
  assert.equal(restoreCliInstallReminder(null, {}), null);
  assert.match(source, /setCliInstallProgress\(\(current\) => restoreCliInstallReminder\(current, data\)\)/u);
  assert.match(source, /progressSignal\?\.aborted/u);
});

test('无先前成功时，真实失败与取消无重启提醒；重试为独立状态', () => {
  for (const phase of ['failed', 'cancelled']) {
    const h = trackerHarness();
    assert.throws(() => h.tracker.acceptPost({ progress: progress(phase, { error: '真实安装错误', restartRequired: false }) }), /真实安装错误/u);
    h.tracker.fail(Error('外层错误'));
    assert.equal(h.states.at(-1).phase, phase);
    assert.equal(h.states.at(-1).error, '真实安装错误');
    assert.equal(h.states.at(-1).percent, null);
    assert.equal(h.states.at(-1).restartRequired, false);
    h.tracker.stop();
    const retry = trackerHarness();
    assert.equal(retry.states[0].error, '');
    assert.equal(retry.states[0].restartRequired, false);
    retry.tracker.stop();
  }
  const h = trackerHarness();
  assert.throws(() => h.tracker.acceptPost({ installed: {} }), /未返回进度/u);
  const aborted = Object.assign(Error('用户取消'), { name: 'AbortError' });
  assert.equal(h.tracker.fail(aborted), false);
  assert.equal(h.states.at(-1).error, '用户取消');
  assert.equal(h.states.at(-1).phase, 'cancelled');
  assert.equal(h.states.at(-1).restartRequired, false);
  h.tracker.stop();
});

test('stop 清计时器并 abort 在途轮询；忽略迟到响应和错误，不再安排轮询', async () => {
  for (const rejects of [false, true]) {
    const h = trackerHarness(); h.tick();
    const signal = h.calls[0][3].signal;
    const stateCount = h.states.length, connectionCount = h.connections.length;
    h.tracker.stop(); h.tracker.stop();
    assert.equal(signal.aborted, true);
    if (rejects) h.pending[0].reject(Error('迟到失败'));
    else h.pending[0].resolve({ progress: progress('completed') });
    await flush();
    assert.equal(h.states.length, stateCount);
    assert.equal(h.connections.length, connectionCount);
    assert.equal(h.timers.size, 0);
    assert.equal(h.tracker.acceptPost({ progress: progress('completed') }), false);
  }
});

test('POST 传输丢失后仍按已识别 operationId 确认 completed，不误报失败', async () => {
  const h = trackerHarness();
  h.tick(); h.pending[0].resolve({ progress: progress('finalizing') }); await flush();
  const outcome = h.tracker.fail(Error('POST response lost'));
  assert.equal(h.states.at(-1).phase, 'finalizing');
  assert.match(h.connections.at(-1), /安装结果.*确认/u);
  h.tick(); h.pending.at(-1).resolve({ progress: progress('completed', { operationId: 'other' }) }); await flush();
  assert.equal(h.states.at(-1).phase, 'finalizing');
  h.tick(); h.pending.at(-1).resolve({ progress: progress('completed', { updatedAt: stamp(100) }) }); await flush();
  assert.equal(await outcome, true);
  assert.equal(h.states.at(-1).restartRequired, true);
  assert.equal(h.timers.size, 0);
  h.tracker.stop();
});

for (const phase of ['failed', 'cancelled']) {
  test(`POST 丢失后服务端真正 ${phase} 保留真实错误及此前重启提醒`, async () => {
    const h = trackerHarness(true);
    assert.equal(h.states[0].restartRequired, true);
    h.tick(); h.pending[0].resolve({ progress: progress('finalizing', { restartRequired: true }) }); await flush();
    const outcome = h.tracker.fail(Error('POST lost'));
    assert.equal(h.states.at(-1).phase, 'finalizing');
    h.tick(); h.pending.at(-1).resolve({ progress: progress(phase, { error: 'server terminal', restartRequired: true }) }); await flush();
    assert.equal(await outcome, false);
    assert.equal(h.states.at(-1).phase, phase);
    assert.equal(h.states.at(-1).error, 'server terminal');
    assert.equal(h.states.at(-1).restartRequired, true);
    assert.equal(h.timers.size, 0);
    h.tracker.stop();
  });
}

test('通信结果未知有界结束，停止在途 GET 且不谎报安装失败', async () => {
  const h = trackerHarness();
  const outcome = h.tracker.fail(Error('POST lost before operation identified'));
  assert.notEqual(h.states.at(-1).phase, 'failed');
  h.tick(); const signal = h.calls[0][3].signal;
  h.tick(30000);
  assert.equal(await outcome, false);
  assert.equal(h.states.at(-1).phase, 'unknown');
  assert.equal(h.states.at(-1).running, false);
  assert.match(h.states.at(-1).error, /结果尚未确认/u);
  assert.match(h.states.at(-1).error, /关闭并重开设置页查看完成提醒/u);
  assert.doesNotMatch(h.states.at(-1).error, /刷新状态确认/u);
  assert.equal(signal.aborted, true);
  h.pending[0].resolve({ progress: progress('completed') }); await flush();
  assert.equal(h.states.at(-1).phase, 'unknown');
  assert.equal(h.timers.size, 0);
});

test('恢复确认期间 stop/卸载解除等待，忽略迟到成功', async () => {
  const h = trackerHarness();
  const outcome = h.tracker.fail(Error('POST lost'));
  assert.notEqual(h.states.at(-1).phase, 'failed');
  h.tick(); const signal = h.calls[0][3].signal;
  const count = h.states.length;
  h.tracker.stop();
  assert.equal(await outcome, false);
  assert.equal(signal.aborted, true);
  h.pending[0].resolve({ progress: progress('completed') }); await flush();
  assert.equal(h.states.length, count);
  assert.equal(h.timers.size, 0);
});

test('重开界面恢复 running/failed/cancelled 的进程级提醒，迟到恢复只合并提醒', () => {
  for (const phase of ['manifest', 'failed', 'cancelled']) {
    const data = { progress: progress(phase, { restartRequired: true }) };
    assert.equal(restoreCliInstallReminder(null, data)?.restartRequired, true, phase);
    const current = progress('downloading');
    const restored = restoreCliInstallReminder(current, data);
    assert.equal(restored.phase, current.phase);
    assert.equal(restored.restartRequired, true);
  }
});

// 只执行真实 runAction 函数体与状态 setter；不调用组件、不构造元素或页面。
function actionHarness() {
  const request = deferred(), states = { busy: '', notice: '', error: '', progress: null }, timers = new Map();
  const polls = [], delays = new Map();
  const quotaStore = { sharedQuotaAccountSerial: 1, sharedQuotaAccountId: 'A' };
  const refs = { current: null };
  const context = {
    createCliInstallTracker: options => createCliInstallTracker({ ...options, now: () => START,
      schedule(fn, delay) { const id = {}; timers.set(id, fn); delays.set(id, delay); return id; }, unschedule: id => { timers.delete(id); delays.delete(id); } }),
    cliInstallTrackerRef: refs, cliInstallProgress: null, panelMountedRef: { current: true }, panelAbortRef: { current: new AbortController() },
    usageRevisionRef: { current: 0 }, panelSwrTimerRef: { current: null }, quotaStore,
    beginSharedMutation: () => { quotaStore.sharedQuotaAccountSerial++; return 1; }, isCurrentSharedMutation: () => context.currentMutation,
    isCurrentQuotaResponse: (serial, owner, id) => serial === quotaStore.sharedQuotaAccountSerial ||
      !owner && quotaStore.sharedQuotaAccountSerial === serial + 1 && Boolean(id) && id === quotaStore.sharedQuotaAccountId,
    callApi: (_path, method) => { if (method === 'POST') return request.promise; const d = deferred(); polls.push(d); return d.promise; },
    setBusy: value => { states.busy = typeof value === 'function' ? value(states.busy) : value; },
    setNotice: value => { states.notice = value; }, setError: value => { states.error = value; },
    setCliInstallProgress: value => { states.progress = typeof value === 'function' ? value(states.progress) : value; }, setCliInstallConnection() {},
    applySnapshot() { context.applied++; }, setQuotaSyncing() {}, setQuotaError() {}, setQuotaData() {},
    syncQuotaAccount() { context.synced++; }, clearSharedQuotaCache() {}, updateSharedQuotaCache() {},
    loadQuota() { context.loaded++; }, clearTimeout, currentMutation: true, applied: 0, synced: 0, loaded: 0,
  };
  const body = source.slice(source.indexOf('  const runAction = async'), source.indexOf('\n  const cli = snapshot'));
  const run = runInNewContext(`${body}\nrunAction;`, context);
  return { context, request, states, timers, refs, run, polls,
    tick(delay = 650) { const [id, fn] = [...timers].find(([id]) => delays.get(id) === delay) || []; assert.ok(fn); timers.delete(id); delays.delete(id); fn(); },
  };
}

test('真实 runAction 长 POST 与进度并行，finally 停轮询；其他操作清 notice 不影响重启提醒', async () => {
  const h = actionHarness();
  const pending = h.run('installCli', '/api/antigravity-acp/cli/install', '安装完成');
  assert.equal(h.states.busy, 'installCli');
  assert.equal(h.states.progress.phase, 'manifest');
  assert.equal(h.timers.size, 1);
  h.request.resolve({ activeAccountId: 'A', installed: true, restartRequired: true, progress: progress('completed'), auth: { authenticated: true } });
  await pending;
  assert.equal(h.timers.size, 0);
  assert.equal(h.refs.current, null);
  assert.equal(h.states.busy, '');
  assert.equal(h.context.applied, 1);
  assert.equal(h.context.loaded, 1);
  h.context.setNotice('');
  assert.equal(h.states.progress.restartRequired, true);
  assert.equal(h.states.progress.percent, 100);
});

for (const invalidation of ['账号序列变更', '写操作序列变更']) {
  test(`安装迟到成功保留独立提醒，但不覆盖账号额度：${invalidation}`, async () => {
    const h = actionHarness();
    const pending = h.run('installCli', '/api/antigravity-acp/cli/install', '安装完成');
    if (invalidation === '账号序列变更') h.context.quotaStore.sharedQuotaAccountSerial++;
    else h.context.currentMutation = false;
    h.request.resolve({ activeAccountId: 'A', progress: progress('completed') });
    await pending;
    assert.equal(h.states.progress.restartRequired, true);
    assert.equal(h.context.applied, 0);
    assert.equal(h.context.synced, 0);
    assert.equal(h.timers.size, 0);
  });
}

test('真实 runAction 失败解除忙碌可重试；POST finally 清轮询；旧请求不清新忙碌', async () => {
  const h = actionHarness();
  const pending = h.run('installCli', '/api/antigravity-acp/cli/install', '安装完成');
  h.tick(); h.polls[0].resolve({ progress: progress('failed', { error: '校验失败：真实错误' }) }); await flush();
  h.request.reject(Error('POST lost'));
  await pending;
  assert.equal(h.states.error, '校验失败：真实错误');
  assert.equal(h.states.progress.phase, 'failed');
  assert.equal(h.states.progress.restartRequired, false);
  assert.equal(h.states.busy, '');
  assert.equal(h.timers.size, 0);
  const old = actionHarness();
  const late = old.run('installCli', '/api/antigravity-acp/cli/install', '安装完成');
  old.refs.current.stop();
  old.refs.current = { stop() {} };
  old.request.resolve({ progress: progress('completed') });
  await late;
  assert.equal(old.states.busy, 'installCli');
  assert.equal(old.context.applied, 0);
});

test('真实 runAction 初始提醒恢复晚于新安装开始，后续进度仍保留进程级提醒', async () => {
  const h = actionHarness();
  const pending = h.run('installCli', '/api/antigravity-acp/cli/install', '安装完成');
  h.context.setCliInstallProgress(restoreCliInstallReminder(h.states.progress, { progress: progress('completed') }));
  h.tick(); h.polls[0].resolve({ progress: progress('manifest') }); await flush();
  const retained = h.states.progress.restartRequired;
  h.refs.current.stop();
  h.request.reject(Object.assign(Error('unmount'), { name: 'AbortError' }));
  await pending;
  assert.equal(retained, true);
});

test('真实 runAction 对 GET 确认完成但 POST 丢响应只显示说明，不误报安装失败', async () => {
  const h = actionHarness();
  const pending = h.run('installCli', '/api/antigravity-acp/cli/install', '安装完成');
  h.refs.current.acceptPost({ progress: progress('completed') });
  h.request.reject(Error('POST response lost'));
  await pending;
  assert.equal(h.states.progress.restartRequired, true);
  assert.equal(h.states.progress.phase, 'completed');
  assert.equal(h.states.error, '');
  assert.match(h.states.notice, /已安装完成.*请重启 DSH/u);
  assert.equal(h.states.busy, '');
  assert.equal(h.timers.size, 0);
});

for (const invalidated of [false, true]) {
  test(`真实 runAction 等待断线后的后台终态并释放 busy；账号隔离=${invalidated}`, async () => {
    const h = actionHarness();
    const pending = h.run('installCli', '/api/antigravity-acp/cli/install', '安装完成');
    h.tick(); h.polls[0].resolve({ progress: progress('finalizing') }); await flush();
    if (invalidated) { h.context.currentMutation = false; h.context.quotaStore.sharedQuotaAccountSerial++; }
    h.request.reject(Error('POST lost'));
    await flush();
    assert.equal(h.states.busy, 'installCli');
    assert.equal(h.states.progress.phase, 'finalizing');
    h.tick(); h.polls.at(-1).resolve({ progress: progress('completed', { updatedAt: stamp(100) }) });
    await pending;
    assert.equal(h.states.progress.restartRequired, true);
    assert.match(h.states.notice, /已安装完成.*请重启 DSH/u);
    assert.equal(h.states.error, '');
    assert.equal(h.context.applied, 0);
    assert.equal(h.context.synced, 0);
    assert.equal(h.states.busy, '');
    assert.equal(h.timers.size, 0);
  });
}

test('真实 runAction 结果未知超时与卸载均解除等待，不留 busy 或定时器', async () => {
  for (const unmount of [false, true]) {
    const h = actionHarness();
    const pending = h.run('installCli', '/api/antigravity-acp/cli/install', '安装完成');
    h.request.reject(Error('POST lost')); await flush();
    assert.equal(h.states.busy, 'installCli');
    if (unmount) { h.context.panelMountedRef.current = false; h.refs.current.stop(); }
    else h.tick(30000);
    await pending;
    assert.equal(h.timers.size, 0);
    if (!unmount) {
      assert.equal(h.states.busy, '');
      assert.equal(h.states.progress.phase, 'unknown');
      assert.match(h.states.error, /结果尚未确认/u);
    }
  }
});

test('callApi 原有 same-origin auth 保留，POST 660s，轮询独立短超时和 abort', async () => {
  const calls = [], delays = [], cleared = [], exports = {};
  runInNewContext(apiSource, { exports, AbortController,
    setTimeout(_fn, delay) { delays.push(delay); return delays.length; }, clearTimeout: id => cleared.push(id),
    fetch: async (path, options) => { calls.push({ path, options }); return { ok: true, json: async () => ({ ok: true }) }; },
  });
  await exports.callApi('/api/antigravity-acp/cli/install', 'POST');
  const controller = new AbortController();
  await exports.callApi('/api/antigravity-acp/cli/install/progress', 'GET', undefined, { timeoutMs: 5000, signal: controller.signal });
  assert.deepEqual(delays, [660000, 5000]);
  assert.deepEqual(cleared, [1, 2]);
  assert.ok(calls.every(c => c.options.credentials === 'same-origin'));
  assert.equal(calls[1].options.method, 'GET');
  assert.ok(calls[1].options.signal);
});

test('静态接线：原生无障碍 progress、独立重启提醒、卸载清理，无重启接口', () => {
  assert.match(source, /h\("progress", \{ max: 100,.*installView\.percent === null \? \{\} : \{ value: installView\.percent, "aria-valuenow": installView\.percent \}/u);
  assert.match(source, /"aria-valuemin": 0, "aria-valuemax": 100/u);
  assert.match(source, /installView\.restartRequired && h\("strong"/u);
  assert.match(source, /请重启 DSH 后继续使用。刷新浏览器页面不会重启 DSH。/u);
  assert.match(source, /panelMountedRef\.current = false;\s+cliInstallTrackerRef\.current\?\.stop\(\);/u);
  assert.doesNotMatch(source, /callApi\([^\n]*(?:restart|reboot)|location\.reload|window\.location\s*=/u);
  assert.match(source, /accentColor: theme\.brandText/u);
});
