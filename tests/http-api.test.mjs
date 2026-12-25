import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityAccountStore } from '../lib/accounts.js';
import {
  AntigravitySessionManager,
  formatFriendlyAcpError,
  normalizeAcpUsage,
  parseSessionUpdate,
} from '../lib/acp-client.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { manualCliBinaryPath } from '../lib/agy-binary.js';
import { buildStatusSnapshot, registerAntigravityHttpApi } from '../lib/http-api.js';

test('buildStatusSnapshot 正确汇总 CLI、登录与模型列表状态', async () => {
  const fakeManager = {
    config: {},
    profileDir: 'C:\\mock\\profile',
    getLoginState: () => ({
      inProgress: false,
      authenticated: true,
      authorizationUrl: undefined,
      message: '已登录',
      error: '',
    }),
  };
  const fakeAdapter = {
    async listModels() {
      return [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'Extra' }] },
        },
      ];
    },
    async refreshModels() {
      return await this.listModels();
    },
  };

  const snap = await buildStatusSnapshot(fakeManager, fakeAdapter);
  assert.equal(snap.ok, true);
  assert.equal(snap.runtime.nodeVersion, process.versions.node);
  assert.equal(snap.cli.manualBinPath, manualCliBinaryPath());
  assert.equal(snap.profileDir, 'C:\\mock\\profile');
  if (snap.cli.compatible) {
    assert.equal(snap.auth.authenticated, true);
    assert.equal(snap.models.length, 1);
    assert.equal(snap.models[0].id, 'gemini-4-neon');
  }
});

test('registerAntigravityHttpApi 注册全部 18 个设置页、多账号、CLI 安装、agy-fast、自动切号、用量与剩余额度端点', () => {
  const routes = [];
  const ctx = {
    connection: {
      fetch: {
        register: (spec) => {
          routes.push({ path: spec.path, methods: spec.methods });
          return () => {};
        },
      },
    },
    effect: (fn) => fn(),
  };

  registerAntigravityHttpApi(ctx, {}, {});
  assert.deepEqual(
    routes.map((r) => r.path),
    [
      '/api/antigravity-acp/status',
      '/api/antigravity-acp/login',
      '/api/antigravity-acp/submit-code',
      '/api/antigravity-acp/cancel-login',
      '/api/antigravity-acp/refresh',
      '/api/antigravity-acp/logout',
      '/api/antigravity-acp/reset',
      '/api/antigravity-acp/accounts/add',
      '/api/antigravity-acp/accounts/switch',
      '/api/antigravity-acp/accounts/remove',
      '/api/antigravity-acp/cli/install',
      '/api/antigravity-acp/cli/install/progress',
      '/api/antigravity-acp/agy-fast/toggle',
      '/api/antigravity-acp/failover/toggle',
      '/api/antigravity-acp/usage',
      '/api/antigravity-acp/usage/reset',
      '/api/antigravity-acp/quota',
      '/api/antigravity-acp/quota/refresh-all',
    ],
  );
});

test('POST /api/antigravity-acp/quota/refresh-all 有界并发刷新已登录账号并跳过未登录账号，GET /quota 支持按 accountId 查询', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'http-quota-all-'));
  const cacheRoot = join(sandbox, 'quota-cache');
  const store = new AntigravityAccountStore({ baseDir: sandbox });
  store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, 'default');
  const acc2 = store.add('备用号 2');
  store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, acc2.id);
  const acc3 = store.add('备用号 3');
  store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, acc3.id);
  const acc4 = store.add('未登录号 4');
  store.switchTo('default');

  const handlers = new Map();
  const ctx = {
    connection: {
      fetch: {
        register: (spec) => {
          handlers.set(spec.path, spec.fetch);
          return () => {};
        },
      },
    },
    effect: (fn) => fn(),
  };

  let inFlight = 0;
  let maxInFlight = 0;
  let warmupResolve;
  const warmupDone = new Promise((r) => {
    warmupResolve = r;
  });
  let warmupFinished = false;
  const quotaFetcher = async ({ profileDir }) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 35));
    inFlight -= 1;
    if (!warmupFinished) {
      warmupFinished = true;
      warmupResolve();
    }
    return {
      rows: [
        { group: 'gemini', period: 'fiveHours', remaining: 88, resetAt: '2026-12-08T00:00:00Z', resetPending: false },
      ],
      updatedAt: new Date().toISOString(),
      profileDir,
    };
  };

  try {
    const fakeManager = { profileDir: store.getActive().profileDir, config: {}, getLoginState: () => ({ authenticated: true }) };
    registerAntigravityHttpApi(ctx, fakeManager, {}, () => {}, store, undefined, {
      quotaFetcher,
      quotaCacheRoot: cacheRoot,
    });
    // 显式等待注册时的启动后台预热完成，再单独测量 refresh-all 的并发度（避免 CI 负载抖动）
    await warmupDone;
    maxInFlight = 0;

    const refreshAll = handlers.get('/api/antigravity-acp/quota/refresh-all');
    const res = await refreshAll(
      new Request('http://127.0.0.1/api/antigravity-acp/quota/refresh-all', {
        method: 'POST',
        body: JSON.stringify({ force: true, concurrency: 2 }),
      }),
    );
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.refreshedCount, 3);
    assert.equal(body.skippedCount, 1);
    assert.equal(body.failedCount, 0);
    assert.equal(maxInFlight, 2, '并发度应被严格限制在 concurrency=2');
    const skipped = body.results.find((r) => r.accountId === acc4.id);
    assert.equal(skipped?.skipped, true);

    const quotaHandler = handlers.get('/api/antigravity-acp/quota');
    const singleRes = await quotaHandler(
      new Request(`http://127.0.0.1/api/antigravity-acp/quota?accountId=${encodeURIComponent(acc2.id)}`),
    );
    const singleBody = await singleRes.json();
    assert.equal(singleBody.ok, true);
    assert.equal(singleBody.accountId, acc2.id);
    assert.equal(singleBody.cached, true);
    assert.equal(singleBody.quota.rows[0].remaining, 88);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('recorded usage starts one background calibration and updates the cached account snapshot', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const sandbox = mkdtempSync(join(tmpdir(), 'usage-quota-'));
  const profileDir = join(sandbox, 'profile');
  const cacheRoot = join(sandbox, 'cache');
  const handlers = new Map();
  const ctx = {
    connection: { fetch: { register: (spec) => { handlers.set(spec.path, spec.fetch); return () => {}; } } },
    effect: (fn) => fn(),
  };
  let calls = 0;
  try {
    const handle = registerAntigravityHttpApi(
      ctx, { profileDir, config: {} }, {}, () => {}, undefined, undefined,
      {
        quotaCacheRoot: cacheRoot,
        quotaFetcher: async () => {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            rows: [{ group: 'gemini', period: 'fiveHours', remaining: 75, resetAt: '', resetPending: true }],
            updatedAt: new Date().toISOString(),
          };
        },
      },
    );
    await Promise.all([handle.onUsageRecorded(profileDir), handle.onUsageRecorded(profileDir)]);
    assert.equal(calls, 1);
    const response = await handlers.get('/api/antigravity-acp/quota')({
      url: 'http://127.0.0.1/api/antigravity-acp/quota',
    });
    const body = await response.json();
    assert.equal(body.cached, true);
    assert.equal(body.quota.rows[0].remaining, 75);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('GET /api/antigravity-acp/quota 支持 60s 缓存与 ?force=1 强制刷新', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const cacheRoot = mkdtempSync(join(tmpdir(), 'http-quota-cache-'));
  const handlers = new Map();
  const ctx = {
    connection: {
      fetch: {
        register: (spec) => {
          handlers.set(spec.path, spec.fetch);
          return () => {};
        },
      },
    },
    effect: (fn) => fn(),
  };

  let calls = 0;
  const quotaFetcher = async () => {
    calls += 1;
    return {
      rows: [
        { group: 'gemini', period: 'fiveHours', remaining: 100 - calls, resetAt: '2026-12-05T15:48:04Z', resetPending: false },
      ],
      updatedAt: '2026-12-05T10:00:00.000Z',
    };
  };

  try {
    registerAntigravityHttpApi(ctx, { profileDir: 'C:\\mock\\p1', config: {} }, {}, () => {}, undefined, undefined, {
      quotaFetcher,
      quotaCacheRoot: cacheRoot,
    });

    const fetchQuota = handlers.get('/api/antigravity-acp/quota');
    const r1 = await (await fetchQuota({ url: 'http://127.0.0.1/api/antigravity-acp/quota' })).json();
    assert.equal(r1.ok, true);
    assert.equal(r1.cached, false);
    assert.equal(r1.quota.rows[0].remaining, 99);
    assert.equal(calls, 1);

    const r2 = await (await fetchQuota({ url: 'http://127.0.0.1/api/antigravity-acp/quota' })).json();
    assert.equal(r2.ok, true);
    assert.equal(r2.cached, true);
    assert.equal(calls, 1);

    const r3 = await (await fetchQuota({ url: 'http://127.0.0.1/api/antigravity-acp/quota?force=1' })).json();
    assert.equal(r3.ok, true);
    assert.equal(r3.cached, false);
    assert.equal(r3.quota.rows[0].remaining, 98);
    assert.equal(calls, 2);

    // 并发 force 请求应复用同一进行中的查询
    const [r4, r5] = await Promise.all([
      fetchQuota({ url: 'http://127.0.0.1/api/antigravity-acp/quota?force=1' }).then((r) => r.json()),
      fetchQuota({ url: 'http://127.0.0.1/api/antigravity-acp/quota?force=1' }).then((r) => r.json()),
    ]);
    assert.equal(r4.ok, true);
    assert.equal(r5.ok, true);
    assert.equal(calls, 3);
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test('GET /api/antigravity-acp/quota 支持磁盘持久化 0ms 秒返与 SWR 后台刷新', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { savePersistedQuota } = await import('../lib/quota.js');

  const root = mkdtempSync(join(tmpdir(), 'http-quota-swr-'));
  const profileDir = join(root, 'p1');
  const cacheRoot = join(root, 'quota-home');
  // 写入一份已过期（5 分钟前）的磁盘快照
  savePersistedQuota(
    profileDir,
    {
      rows: [
        { group: 'gemini', period: 'fiveHours', remaining: 50, resetAt: '2026-12-05T15:48:04Z', resetPending: false },
      ],
      updatedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    },
    cacheRoot,
  );

  try {
    const handlers = new Map();
    const ctx = {
      connection: {
        fetch: {
          register(spec) {
            handlers.set(spec.path, spec.fetch);
            return () => handlers.delete(spec.path);
          },
        },
      },
      effect(fn) {
        fn();
      },
    };
    let resolveBg;
    let calls = 0;
    const quotaFetcher = () =>
      new Promise((resolve) => {
        calls += 1;
        resolveBg = () =>
          resolve({
            rows: [
              { group: 'gemini', period: 'fiveHours', remaining: 88, resetAt: '2026-12-05T15:48:04Z', resetPending: false },
            ],
            updatedAt: new Date().toISOString(),
          });
      });

    registerAntigravityHttpApi(ctx, { profileDir, config: {} }, {}, () => {}, undefined, undefined, {
      quotaFetcher,
      quotaCacheRoot: cacheRoot,
    });

    const fetchQuota = handlers.get('/api/antigravity-acp/quota');
    // 过期缓存命中 SWR：不等待 quotaFetcher，0ms 秒返旧值并标记 stale + refreshing
    const r1 = await (await fetchQuota({ url: 'http://127.0.0.1/api/antigravity-acp/quota' })).json();
    assert.equal(r1.ok, true);
    assert.equal(r1.cached, true);
    assert.equal(r1.stale, true);
    assert.equal(r1.refreshing, true);
    assert.equal(r1.quota.rows[0].remaining, 50);
    assert.equal(calls, 1);

    // 后台刷新完成后，再次读取立即命中最新值
    resolveBg();
    await new Promise((r) => setTimeout(r, 20));
    const r2 = await (await fetchQuota({ url: 'http://127.0.0.1/api/antigravity-acp/quota' })).json();
    assert.equal(r2.ok, true);
    assert.equal(r2.cached, true);
    assert.equal(r2.stale, false);
    assert.equal(r2.quota.rows[0].remaining, 88);
    assert.equal(calls, 1);

    // 退出登录应彻底清理沙箱内磁盘缓存，避免 snapOf 重新水合旧额度
    const logoutHandler = handlers.get('/api/antigravity-acp/logout');
    assert.ok(logoutHandler);
    const fakeManager = {
      profileDir,
      config: {},
      async logout() {},
      getLoginState: () => ({ authenticated: false, inProgress: false }),
      getRuntimeStats: () => ({}),
    };
    const logoutHandlers = new Map();
    registerAntigravityHttpApi(
      {
        connection: {
          fetch: {
            register(spec) {
              logoutHandlers.set(spec.path, spec.fetch);
              return () => {};
            },
          },
        },
        effect(fn) {
          fn();
        },
      },
      fakeManager,
      { cachedModels: [], clearModels() {} },
      () => {},
      undefined,
      undefined,
      { quotaFetcher, quotaCacheRoot: cacheRoot },
    );
    const logoutRes = await (await logoutHandlers.get('/api/antigravity-acp/logout')()).json();
    assert.equal(logoutRes.ok, true);
    assert.equal(logoutRes.quota, null);
    const { loadPersistedQuota } = await import('../lib/quota.js');
    assert.equal(loadPersistedQuota(profileDir, cacheRoot), null);

    // 竞态验证：飞行中的额度查询在退出登录后才返回，不得复活磁盘或内存缓存
    let resolveInflight;
    const inflightHandlers = new Map();
    registerAntigravityHttpApi(
      {
        connection: {
          fetch: {
            register(spec) {
              inflightHandlers.set(spec.path, spec.fetch);
              return () => {};
            },
          },
        },
        effect(fn) {
          fn();
        },
      },
      fakeManager,
      { cachedModels: [], clearModels() {} },
      () => {},
      undefined,
      undefined,
      {
        quotaFetcher: () =>
          new Promise((resolve) => {
            resolveInflight = () =>
              resolve({
                rows: [
                  { group: 'gemini', period: 'fiveHours', remaining: 77, resetAt: '2026-12-05T15:48:04Z', resetPending: false },
                ],
                updatedAt: new Date().toISOString(),
              });
          }),
        quotaCacheRoot: cacheRoot,
      },
    );
    const inflightReq = inflightHandlers.get('/api/antigravity-acp/quota')({
      url: 'http://127.0.0.1/api/antigravity-acp/quota?force=1',
    });
    await new Promise((r) => setTimeout(r, 10));
    // 查询尚未返回时点击退出登录
    await inflightHandlers.get('/api/antigravity-acp/logout')();
    resolveInflight();
    await inflightReq;
    assert.equal(loadPersistedQuota(profileDir, cacheRoot), null);
    const statusAfter = await (await inflightHandlers.get('/api/antigravity-acp/status')()).json();
    assert.equal(statusAfter.quota, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AntigravityAccountStore 支持多账号新增、切换与保护默认主账号', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-accounts-'));
  try {
    const store = new AntigravityAccountStore({
      baseDir: tmp,
      defaultProfileDir: join(tmp, 'profile'),
    });
    assert.equal(store.getActive().id, 'default');

    const acc2 = store.add('工作号');
    assert.equal(store.getActive().id, acc2.id);
    assert.equal(acc2.label, '工作号');
    assert.equal(store.list().accounts.length, 2);

    store.switchTo('default');
    assert.equal(store.getActive().id, 'default');

    assert.throws(() => store.remove('default'), /不可删除/);

    store.remove(acc2.id);
    assert.equal(store.list().accounts.length, 1);
    assert.equal(store.getActive().id, 'default');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('account deletion records pending cleanup and rejects an unmanaged directory', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-remove-'));
  try {
    const store = new AntigravityAccountStore({ baseDir: tmp, defaultProfileDir: join(tmp, 'profile') });
    const account = store.add('待删除账号');
    store._removeProfileDir = () => { throw new Error('file locked'); };
    assert.equal(store.remove(account.id).cleanupPending, true);
    assert.equal(store.list().accounts.length, 1);
    assert.equal(store.state.pendingDeletions.length, 1);

    const account2 = store.add('仍未清理');
    store._removeProfileDir = () => {};
    assert.equal(store.remove(account2.id).cleanupPending, true);
    assert.equal(store.list().accounts.length, 1);
    assert.equal(store.state.pendingDeletions.length, 2);

    const account3 = store.add('非法目录');
    const stored = store.state.accounts.find((item) => item.id === account3.id);
    stored.profileDir = join(tmp, 'unmanaged');
    assert.throws(() => store.remove(account3.id), /托管路径不一致/);
    assert.equal(store.list().accounts.length, 2);

    stored.profileDir = account3.profileDir;
    delete store._removeProfileDir;
    const originalSave = store._save;
    store._save = () => { throw new Error('disk failed'); };
    assert.throws(() => store.remove(account3.id), /索引保存失败/);
    assert.equal(store.list().accounts.length, 2);
    store._save = originalSave;
    store.remove(account3.id);
    assert.equal(store.list().accounts.length, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('normalizeAcpUsage 与 parseSessionUpdate 正确映射 ACP usage 为 DSH TokenUsage', () => {
  const mapped = normalizeAcpUsage({
    inputTokens: 2156,
    outputTokens: 25,
    cachedReadTokens: 7324,
    cachedWriteTokens: 0,
    thoughtTokens: 22,
    totalTokens: 9505,
  });
  assert.deepEqual(mapped, {
    inputTokens: 2156,
    outputTokens: 25,
    cacheReadTokens: 7324,
    reasoningTokens: 22,
    totalTokens: 9505,
  });
  assert.equal(normalizeAcpUsage({ inputTokens: 0, outputTokens: 0 }), undefined);

  // 即使上游 raw.totalTokens 异常多算了 thoughtTokens，仍保证 totalTokens === 各互不重叠桶之和
  const normalizedConsistent = normalizeAcpUsage({
    inputTokens: 100,
    outputTokens: 30,
    cachedReadTokens: 200,
    thoughtTokens: 20,
    totalTokens: 350,
  });
  assert.equal(normalizedConsistent.totalTokens, 330);

  const upd = parseSessionUpdate({
    update: { sessionUpdate: 'usage_update', used: 9505, size: 1048576 },
  });
  assert.deepEqual(upd, { kind: 'usage_update', used: 9505, size: 1048576 });
});

test('AntigravityLlmAdapter.stream 在 finish 前产出标准 usage 事件点亮状态栏', async () => {
  const fakeManager = {
    async *streamTurn() {
      yield { kind: 'text', text: 'OK' };
      yield {
        kind: 'usage',
        usage: {
          inputTokens: 1000,
          outputTokens: 50,
          cacheReadTokens: 4000,
          totalTokens: 5050,
        },
      };
    },
  };
  const adapter = new AntigravityLlmAdapter(fakeManager);
  const events = [];
  for await (const evt of adapter.stream({
    model: 'gemini-4-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) {
    events.push(evt);
  }
  const usageIdx = events.findIndex((e) => e.type === 'usage');
  const finishIdx = events.findIndex((e) => e.type === 'finish');
  assert.ok(usageIdx >= 0, '应产出 usage 事件');
  assert.ok(finishIdx > usageIdx, 'usage 事件应在 finish 之前');
  assert.deepEqual(events[usageIdx].usage, {
    inputTokens: 1000,
    outputTokens: 50,
    cacheReadTokens: 4000,
    totalTokens: 5050,
  });
});

test('AntigravityAccountStore 支持按账号持久化用量、跨日自动归零与重置', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-usage-'));
  try {
    const store = new AntigravityAccountStore({
      baseDir: tmp,
      defaultProfileDir: join(tmp, 'profile'),
    });
    const day1 = new Date('2026-12-04T10:00:00');
    const day2 = new Date('2026-12-05T09:00:00');

    store.recordUsage(
      { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, totalTokens: 4200 },
      undefined,
      day1,
    );
    const snapDay1 = store.getUsage(undefined, day1);
    assert.equal(snapDay1.today.requests, 1);
    assert.equal(snapDay1.today.totalTokens, 4200);
    assert.equal(snapDay1.today.cacheReadTokens, 3000);
    assert.equal(snapDay1.total.totalTokens, 4200);

    // 次日自动清零 today，保留 total
    const snapDay2 = store.getUsage(undefined, day2);
    assert.equal(snapDay2.today.requests, 0);
    assert.equal(snapDay2.today.totalTokens, 0);
    assert.equal(snapDay2.total.totalTokens, 4200);

    // 手动清零
    const resetSnap = store.resetUsage(undefined, day2);
    assert.equal(resetSnap.total.totalTokens, 0);
    assert.equal(resetSnap.total.requests, 0);

    // 认证与套餐快照持久化（用于冷启动 0ms 展示状态栏）
    assert.deepEqual(store.getAuthMeta(), { authenticated: false, tierName: '' });
    store.setAuthMeta({ authenticated: true, tierName: 'Google AI Pro' });
    const reloaded = new AntigravityAccountStore({
      baseDir: tmp,
      defaultProfileDir: join(tmp, 'profile'),
    });
    assert.deepEqual(reloaded.getAuthMeta(), { authenticated: true, tierName: 'Google AI Pro' });
    reloaded.setAuthMeta({ authenticated: false, tierName: '' });
    assert.deepEqual(reloaded.getAuthMeta(), { authenticated: false, tierName: '' });

    // list() 附带归一化后的 usage 与 authMeta，供多账号列表直显
    const listed = reloaded.list(day2);
    assert.equal(listed.accounts[0].usage.today.totalTokens, 0);
    assert.equal(listed.accounts[0].authMeta.authenticated, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('formatFriendlyAcpError 将限流、未登录与网络异常翻译为友好中文提示', () => {
  assert.match(formatFriendlyAcpError(429, 'RESOURCE_EXHAUSTED: quota exceeded'), /额度已达上限/);
  assert.match(formatFriendlyAcpError(-32000, 'Authentication required'), /未登录或授权已过期/);
  assert.match(formatFriendlyAcpError('NET', 'ETIMEDOUT connecting to proxy'), /检查本地网络或代理/);
  assert.match(formatFriendlyAcpError(-32603, 'unexpected boom'), /ACP 错误 \[-32603\]/);
});

test('多账号切换保活常驻连接并按账号缓存模型目录，切回时 0ms 复用', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-pool-'));
  try {
    const dirA = join(tmp, 'profile-a');
    const dirB = join(tmp, 'profile-b');
    const manager = new AntigravitySessionManager({ profileDir: dirA, disablePrewarm: true });

    let closedA = false;
    const fakeClientA = {
      closed: false,
      close() {
        closedA = true;
        this.closed = true;
      },
    };
    manager.streamClient = fakeClientA;
    manager.streamClientReady = Promise.resolve();
    manager.accountTier = 'Google AI Pro';
    manager.warmSessions.set('sess-a', { sessionId: 'sess-a', systemToolsHash: 'h', messageHashes: ['m1'], lastUsedAt: Date.now(), busy: false });

    // 切到账号 B：账号 A 的常驻进程应被保活而非关闭
    manager.setProfileDir(dirB);
    assert.equal(closedA, false);
    assert.equal(manager.profileDir, dirB);
    assert.equal(manager.streamClient, undefined);

    // 切回账号 A：0ms 恢复原常驻进程、套餐与热会话
    manager.setProfileDir(dirA);
    assert.equal(manager.streamClient, fakeClientA);
    assert.equal(manager.accountTier, 'Google AI Pro');
    assert.equal(manager.warmSessions.has('sess-a'), true);

    // 按账号缓存模型目录
    let fetchCount = 0;
    manager.fetchCatalog = async () => {
      fetchCount += 1;
      return {
        models: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
        configOptions: [{ id: 'model', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }],
      };
    };
    const adapter = new AntigravityLlmAdapter(manager);
    const modelsA1 = await adapter.listModels('antigravity-acp');
    assert.equal(modelsA1.length, 1);
    assert.equal(fetchCount, 1);

    // 切到 B 再切回 A，应 0ms 复用账号 A 的模型缓存，不再重复 fetchCatalog
    manager.setProfileDir(dirB);
    adapter.syncProfile();
    assert.equal(adapter.cachedModels, undefined);

    manager.setProfileDir(dirA);
    adapter.syncProfile();
    assert.equal(adapter.cachedModels?.length, 1);
    const modelsA2 = await adapter.listModels('antigravity-acp');
    assert.equal(modelsA2.length, 1);
    assert.equal(fetchCount, 1);

    // dispose() 应彻底关闭活跃与保活池中的所有进程
    manager.setProfileDir(dirB);
    manager.dispose();
    assert.equal(closedA, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('重启后从磁盘持久化模型目录 0ms 秒显模型列表并在后台静默刷新，退出登录自动清理', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-catalog-swr-'));
  try {
    const profileDir = join(tmp, 'profile');
    const store1 = new AntigravityAccountStore({ baseDir: tmp, defaultProfileDir: profileDir });
    store1.setAuthMeta({ authenticated: true, tierName: 'Google AI Pro' });

    const fakeMgr1 = {
      profileDir,
      async fetchCatalog() {
        return {
          models: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
          configOptions: [
            { id: 'model', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
            { id: 'thought_level', options: [{ value: 'high', name: 'High' }] },
          ],
        };
      },
      resetStreamClient() {},
    };
    const adapter1 = new AntigravityLlmAdapter(fakeMgr1, { accountStore: store1 });
    const firstList = await adapter1.listModels('antigravity-acp');
    assert.equal(firstList.length, 1);

    // 模拟 DSH 重启后的全新 store2 与 adapter2：listModels 应 0ms 返回磁盘缓存，不阻塞等待慢速 fetchCatalog
    const store2 = new AntigravityAccountStore({ baseDir: tmp, defaultProfileDir: profileDir });
    let bgCalled = false;
    let refreshedNotified = false;
    const fakeMgr2 = {
      profileDir,
      async fetchCatalog() {
        bgCalled = true;
        await new Promise((r) => setTimeout(r, 80));
        return {
          models: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
          ],
          configOptions: [
            {
              id: 'model',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
              ],
            },
          ],
        };
      },
      resetStreamClient() {},
    };
    const adapter2 = new AntigravityLlmAdapter(fakeMgr2, {
      accountStore: store2,
      onCatalogRefreshed: () => {
        refreshedNotified = true;
      },
    });

    const t0 = performance.now();
    const instant = await adapter2.listModels('antigravity-acp');
    const elapsedMs = performance.now() - t0;
    assert.equal(instant.length, 1);
    assert.equal(instant[0].id, 'gemini-4-neon');
    assert.ok(elapsedMs < 30, `重启首帧应 0ms 级别返回，实际 ${elapsedMs}ms`);

    // 等待后台静默刷新完成，应更新到 2 个模型并触发回调
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(bgCalled, true);
    assert.equal(refreshedNotified, true);
    assert.equal(adapter2.cachedModels.length, 2);

    // 退出登录应自动清空磁盘缓存模型
    store2.setAuthMeta({ authenticated: false, tierName: '' });
    assert.equal(store2.getCachedCatalog(), undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('AntigravityAccountStore recordUsage 异步防抖落盘且 flush() 立即同步持久化', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-flush-'));
  try {
    const store = new AntigravityAccountStore({
      baseDir: tmp,
      defaultProfileDir: join(tmp, 'profile'),
    });
    const day = new Date('2026-12-06T12:00:00');
    store.recordUsage({ inputTokens: 500, outputTokens: 100, totalTokens: 600 }, undefined, day);
    store.recordUsage({ inputTokens: 300, outputTokens: 50, totalTokens: 350 }, undefined, day);
    // 模拟 150ms 定时器已清空但异步写盘仍在飞行中（_saveDirty=true），flush 仍应兜底同步落盘
    clearTimeout(store._saveTimer);
    store._saveTimer = undefined;
    store.flush();
    const reloaded = new AntigravityAccountStore({
      baseDir: tmp,
      defaultProfileDir: join(tmp, 'profile'),
    });
    const snap = reloaded.getUsage(undefined, day);
    assert.equal(snap.today.requests, 2);
    assert.equal(snap.today.totalTokens, 950);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('阶段 1：限流自动切号（Auto-Failover）、智能余量选号与多账号快捷切换 API', async () => {
  const { isRateLimitOrQuotaError, pickFailoverAccount } = await import('../lib/llm-adapter.js');
  const { savePersistedQuota } = await import('../lib/quota.js');

  assert.equal(isRateLimitOrQuotaError(new Error('HTTP 429 RESOURCE_EXHAUSTED')), true);
  assert.equal(isRateLimitOrQuotaError(new Error('当前额度已达上限，请稍后再试')), true);
  assert.equal(isRateLimitOrQuotaError(new Error('ECONNRESET network error')), false);

  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-failover-'));
  try {
    const qRoot = join(tmp, 'qcache');
    const store = new AntigravityAccountStore({
      baseDir: tmp,
      defaultProfileDir: join(tmp, 'p-main'),
    });
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, 'default');

    const accDepleted = store.add('耗尽号');
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accDepleted.id);
    const accRich = store.add('充裕号');
    store.setAuthMeta({ authenticated: true, tierName: 'Ultra' }, accRich.id);
    store.add('未登录号'); // 未登录，应被排除
    store.switchTo('default');

    const nowIso = new Date().toISOString();
    savePersistedQuota(
      accDepleted.profileDir,
      {
        updatedAt: nowIso,
        rows: [
          { group: 'claudeGpt', period: 'fiveHours', remaining: 0, disabled: true, resetAt: '', resetPending: true },
          { group: 'claudeGpt', period: 'week', remaining: 0, resetAt: nowIso, resetPending: false },
          { group: 'gemini', period: 'fiveHours', remaining: 50, resetAt: nowIso, resetPending: false },
          { group: 'gemini', period: 'week', remaining: 50, resetAt: nowIso, resetPending: false },
        ],
      },
      qRoot,
    );
    savePersistedQuota(
      accRich.profileDir,
      {
        updatedAt: nowIso,
        rows: [
          { group: 'claudeGpt', period: 'fiveHours', remaining: 92, resetAt: nowIso, resetPending: false },
          { group: 'claudeGpt', period: 'week', remaining: 88, resetAt: nowIso, resetPending: false },
          { group: 'gemini', period: 'fiveHours', remaining: 95, resetAt: nowIso, resetPending: false },
          { group: 'gemini', period: 'week', remaining: 90, resetAt: nowIso, resetPending: false },
        ],
      },
      qRoot,
    );

    // 1. pickFailoverAccount 应优先选中 claudeGpt 余量最充足的「充裕号」，排除未登录号与近期耗尽号
    const picked = pickFailoverAccount({
      accountStore: store,
      currentAccountId: 'default',
      triedAccountIds: new Set(['default']),
      model: 'claude-sonnet-4-6',
      quotaCacheRoot: qRoot,
    });
    assert.equal(picked?.id, accRich.id);

    // 2. HTTP /failover/toggle 与 /usage 多账号余量摘要
    const routes = new Map();
    const failoverState = { last: null };
    const fakeMgr = {
      profileDir: store.getActive().profileDir,
      config: {},
      setProfileDir(dir) { this.profileDir = dir; },
      getLoginState: () => ({ inProgress: false, authenticated: true, message: '', error: '' }),
      getRuntimeStats: () => ({ streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0, tierName: 'Pro' }),
      matchWarmSession: () => undefined,
      peekPrewarmedToolTag: () => undefined,
      async *streamTurn() {
        const activeId = store.getActive().id;
        if (activeId === 'default') {
          throw new Error('429 RESOURCE_EXHAUSTED: quota exceeded');
        }
        yield { kind: 'text', text: `由${store.getActive().label}无缝接管回复` };
      },
    };
    const adp = new AntigravityLlmAdapter(fakeMgr, {
      accountStore: store,
      quotaCacheRoot: qRoot,
      onAutoFailover: (next, { fromAccount }) => {
        store.switchTo(next.id);
        fakeMgr.setProfileDir(next.profileDir);
        adp.syncProfile();
        failoverState.last = { fromLabel: fromAccount?.label, toLabel: next.label, at: new Date().toISOString() };
      },
    });
    registerAntigravityHttpApi(
      {
        connection: { fetch: { register: (cfg) => { routes.set(cfg.path, cfg); return () => {}; } } },
        effect: (fn) => fn(),
      },
      fakeMgr,
      adp,
      () => {},
      store,
      undefined,
      { quotaCacheRoot: qRoot, failoverState },
    );

    // 默认关闭时遇到 429 直接抛错不切号
    assert.equal(store.getSettings().autoFailoverEnabled, false);
    await assert.rejects(async () => {
      for await (const _e of adp.stream({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] })) {
        // noop
      }
    }, /429/);
    assert.equal(store.getActive().id, 'default');

    // 通过 HTTP 路由开启限流自动切号
    const toggleResp = await routes.get('/api/antigravity-acp/failover/toggle').fetch({
      async text() { return JSON.stringify({ enabled: true }); },
    });
    const toggleData = await toggleResp.json();
    assert.equal(toggleData.settings.autoFailoverEnabled, true);

    // 开启后再次请求：主账号 429 -> 自动无缝切至「充裕号」成功返回
    const chunks = [];
    for await (const ev of adp.stream({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: '继续任务' }] })) {
      if (ev.type === 'text-delta') chunks.push(ev.text);
    }
    assert.equal(chunks.join(''), '由充裕号无缝接管回复');
    assert.equal(store.getActive().id, accRich.id);
    assert.equal(failoverState.last?.toLabel, '充裕号');

    // /usage 返回多账号摘要（含各账号磁盘缓存余量）与 lastFailover
    const usageResp = await routes.get('/api/antigravity-acp/usage').fetch({ url: 'http://127.0.0.1/api/antigravity-acp/usage' });
    const usageData = await usageResp.json();
    assert.equal(usageData.autoFailoverEnabled, true);
    assert.equal(usageData.lastFailover?.toLabel, '充裕号');
    assert.equal(usageData.accounts.length, 4);
    const richSummary = usageData.accounts.find((a) => a.id === accRich.id);
    assert.equal(richSummary?.isActive, true);
    assert.equal(richSummary?.quota?.rows?.[0]?.remaining, 92);

    // 手动切回主账号后，旧的自动切号提示 lastFailover 应同步清空
    await routes.get('/api/antigravity-acp/accounts/switch').fetch({
      async text() { return JSON.stringify({ accountId: 'default' }); },
    });
    const usageAfterManual = await routes.get('/api/antigravity-acp/usage').fetch({ url: 'http://127.0.0.1/api/antigravity-acp/usage' }).then((r) => r.json());
    assert.equal(usageAfterManual.lastFailover, null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('目录失败只在当前账号负缓存期间提供分类，成功、清理和切号后不误报', async () => {
  let detail;
  const manager = { profileDir: 'test-owner', async fetchCatalog() {
    if (detail) throw Error(detail);
    return {};
  }};
  const adapter = new AntigravityLlmAdapter(manager);
  try {
    for (const [message, kind] of [['HTTP 429','limited'], ['quota exhausted','quota'], ['ETIMEDOUT','connection'], ['invalid_grant','expired']]) {
      detail = message;
      assert.deepEqual(await adapter.refreshModels(), []);
      assert.equal(adapter.catalogIssue, kind);
      manager.profileDir = 'other';
      assert.equal(adapter.catalogIssue, undefined);
      manager.profileDir = 'test-owner';
      adapter.clearModels();
      assert.equal(adapter.catalogIssue, undefined);
    }
    detail = 'ETIMEDOUT'; await adapter.refreshModels();
    detail = ''; await adapter.refreshModels();
    assert.equal(adapter.catalogIssue, undefined);
  } finally { adapter.dispose(); }
});

test('设置明细按当前账号取最近八笔', async () => {
  const manager = { config: {}, profileDir: 'mock', getLoginState: () => ({ authenticated: true }) };
  const adapter = { usageJournal: { list(id) {
    assert.equal(id, 'active');
    return Array.from({ length: 12 }, (_, index) => ({ turn: 12 - index }));
  } } };
  const snap = await buildStatusSnapshot(manager, adapter, {
    skipModelProbe: true, accountStore: { list: () => ({ activeAccountId: 'active', accounts: [] }) },
  });
  assert.deepEqual(snap.recentUsage.map(row => row.turn), [12,11,10,9,8,7,6,5]);
});

test('094b1: today cache covers only known samples, survives reload, reset and rollover', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cache-day-'));
  const open = () => new AntigravityAccountStore({baseDir: tmp, defaultProfileDir: join(tmp,'profile')});
  const today = new Date(), tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  let store = open();
  try {
    const row = {inputTokens:100, outputTokens:10};
    store.recordUsage({...row, cacheReadTokens:900}, undefined, today);
    store.recordUsage(row, undefined, today, false);
    let s = store.getUsage(undefined, today);
    assert.equal(s.today.totalTokens, 1120);
    assert.deepEqual(s.todayCache, {requests:1, inputTokens:100, cacheReadTokens:900, cacheWriteTokens:0});
    store.dispose();
    store = open();
    assert.deepEqual(store.getUsage(undefined, today).todayCache, s.todayCache);
    s = store.recordUsage(row, undefined, today, true);
    assert.deepEqual(s.todayCache, {requests:2, inputTokens:200, cacheReadTokens:900, cacheWriteTokens:0});
    assert.equal(s.today.requests, 3);
    assert.equal(store.getUsage(undefined, tomorrow).todayCache.requests, 0);
    delete store.getActive().usage.todayCache;
    assert.equal(store.getUsage(undefined, today).todayCache.requests, 0);
    s = store.recordUsage({...row, cacheWriteTokens:50, cacheReadTokens:0}, undefined, today);
    assert.equal(s.today.requests, 4);
    assert.equal(s.todayCache.requests, 1);
    assert.equal(s.todayCache.cacheWriteTokens, 50);
    store.resetUsage(undefined, today);
    assert.equal(store.getUsage(undefined, today).todayCache.requests, 0);
  } finally { store.dispose(); rmSync(tmp, {recursive:true, force:true}); }
});
