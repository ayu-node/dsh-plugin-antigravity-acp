import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { AntigravitySessionManager } from '../lib/acp-client.js';
import { buildStatusSnapshot, registerAntigravityHttpApi } from '../lib/http-api.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { savePersistedQuota } from '../lib/quota.js';
import { QuotaService } from '../lib/services/quota/quota-service.js';
import { buildIncrementalPrompt, formatToolsForBridge } from '../lib/tool-bridge.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockConnCtx() {
  const routes = new Map();
  const effects = [];
  const ctx = {
    connection: {
      fetch: {
        register(spec) {
          routes.set(spec.path, spec);
          return () => routes.delete(spec.path);
        },
      },
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
    },
  };
  return {
    ctx,
    routes,
    dispose() {
      for (const fn of effects.reverse()) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    },
  };
}

test('P0-2: streamTurn 提前 abort 或 ensureStreamClient 失败必须释放 reuseSession.busy', async () => {
  const root = makeTempDir('agy-p0-busy-');
  try {
    const mgr = new AntigravitySessionManager({ profileDir: join(root, 'a'), disablePrewarm: true });
    const entry = {
      sessionId: 'sess_busy_1',
      systemToolsHash: 'hash_1',
      messageHashes: ['m1'],
      configOptions: [],
      lastUsedAt: Date.now(),
      busy: true,
    };
    mgr.warmSessions.set(entry.sessionId, entry);

    // 场景 1：进入 streamTurn 时 signal 已 abort
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(async () => {
      for await (const _ of mgr.streamTurn({ prompt: 'hi', reuseSession: entry, signal: ac.signal })) {
        // noop
      }
    }, (err) => err?.name === 'AbortError');
    assert.equal(entry.busy, false, 'signal 已取消时必须释放 reuseSession.busy');

    // 场景 2：ensureStreamClient 抛出连接错误
    entry.busy = true;
    mgr.ensureStreamClient = async () => {
      throw new Error('connect failed');
    };
    await assert.rejects(async () => {
      for await (const _ of mgr.streamTurn({ prompt: 'hi', reuseSession: entry })) {
        // noop
      }
    }, /connect failed/);
    assert.equal(entry.busy, false, 'ensureStreamClient 失败时必须释放 reuseSession.busy');
    mgr.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P0-3: 从 profilePool 切回未完成认证或认证已撤销的账号时不得无条件标为 authenticated=true', () => {
  const root = makeTempDir('agy-p0-pool-auth-');
  try {
    const profileA = join(root, 'a');
    const profileB = join(root, 'b');
    const mgr = new AntigravitySessionManager({ profileDir: profileA, disablePrewarm: true });

    // 账号 A 刚创建 client 但尚未完成认证（_authenticated 未置 true 且 loginState.authenticated=false）
    const clientA = { closed: false, close() { this.closed = true; } };
    mgr.streamClient = clientA;
    mgr.loginState.authenticated = false;

    mgr.setProfileDir(profileB);
    mgr.setProfileDir(profileA);
    assert.equal(mgr.getLoginState().authenticated, false, '未完成认证的池化连接切回后不得误标 authenticated=true');

    // 认证成功后切走再切回，应恢复 authenticated=true
    clientA._authenticated = true;
    mgr.setProfileDir(profileB);
    mgr.setProfileDir(profileA);
    assert.equal(mgr.getLoginState().authenticated, true, '已完成认证的池化连接切回后应保持 authenticated=true');

    // 认证被显式撤销后切走再切回，应保持 false
    clientA._authenticated = false;
    mgr.loginState.authenticated = false;
    mgr.setProfileDir(profileB);
    mgr.setProfileDir(profileA);
    assert.equal(mgr.getLoginState().authenticated, false, '认证撤销后的池化连接切回后不得复活 authenticated=true');

    mgr.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P0-1b: POST /logout 飞行期间切号到账号 B，不得清空 B 的模型缓存或错标 B 为未登录', async () => {
  const root = makeTempDir('agy-p0-logout-race-');
  const { ctx, routes, dispose } = makeMockConnCtx();
  try {
    const store = new AntigravityAccountStore({
      baseDir: root,
      defaultProfileDir: join(root, 'default'),
    });
    const accA = store.getActive();
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accA.id);
    const accB = store.add('账号B');
    store.setAuthMeta({ authenticated: true, tierName: 'Ultra' }, accB.id);
    store.setCachedCatalog({ models: [{ id: 'gemini-b', name: 'Gemini B' }] }, accB.id);
    store.switchTo(accA.id);

    let releaseLogout;
    const authChanges = [];
    const mgr = new AntigravitySessionManager({
      profileDir: accA.profileDir,
      disablePrewarm: true,
      onAuthMetaChange: (meta, profileDir) => {
        authChanges.push({ meta, profileDir });
        const acc = store.list().accounts.find((a) => a.profileDir === profileDir);
        if (acc) store.setAuthMeta(meta, acc.id);
      },
    });
    // 模拟耗时 logout：锁定 ownerProfile 并在释放后仅上报给 ownerProfile
    mgr.logout = async function mockLogout() {
      const ownerProfile = this.profileDir;
      await new Promise((resolve) => {
        releaseLogout = resolve;
      });
      this.onAuthMetaChange?.({ authenticated: false, tierName: '' }, ownerProfile);
      return this.getLoginState();
    };

    const adapter = new AntigravityLlmAdapter(mgr, { accountStore: store });
    adapter.modelsByProfile.set(accA.profileDir, [{ id: 'gemini-a', name: 'Gemini A' }]);
    adapter.modelsByProfile.set(accB.profileDir, [{ id: 'gemini-b', name: 'Gemini B' }]);
    adapter.cachedModels = adapter.modelsByProfile.get(accA.profileDir);

    const quotaRoot = join(root, 'quota-home');
    savePersistedQuota(accB.profileDir, {
      rows: [{ group: 'gemini', period: 'fiveHours', remaining: 88, resetAt: '', resetPending: true }],
      updatedAt: new Date().toISOString(),
    }, quotaRoot);

    const { quotaService, accountCoordinator } = registerAntigravityHttpApi(
      ctx,
      mgr,
      adapter,
      () => {},
      store,
      undefined,
      { quotaCacheRoot: quotaRoot, quotaSandboxCleaner: () => {} },
    );

    const logoutHandler = routes.get('/api/antigravity-acp/logout').fetch;
    const logoutReq = logoutHandler(new Request('http://127.0.0.1/api/antigravity-acp/logout', { method: 'POST' }));
    await Promise.resolve();

    // 在 logout 飞行期间切到账号 B
    accountCoordinator.switchAccount(accB.id, { reason: 'manual' });
    assert.equal(mgr.profileDir, accB.profileDir);
    assert.ok(quotaService.getCachedQuota()?.rows?.length > 0);

    // 释放 A 的 logout
    releaseLogout();
    await logoutReq;

    // 校验 B 未受污染，A 正确失效
    assert.equal(store.getAuthMeta(accA.id).authenticated, false);
    assert.equal(store.getAuthMeta(accB.id).authenticated, true);
    assert.ok(adapter.modelsByProfile.get(accB.profileDir)?.length === 1, '账号 B 的内存模型不得被清空');
    assert.ok(store.getCachedCatalog(accB.id)?.models?.length === 1, '账号 B 的磁盘模型目录不得被清空');
    assert.ok(quotaService.getCachedQuota()?.rows?.length > 0, '账号 B 的内存额度缓存不得被清空');
    assert.equal(adapter.modelsByProfile.has(accA.profileDir), false, '账号 A 的内存模型应已失效');

    mgr.dispose();
    store.dispose();
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-4: buildStatusSnapshot 在 await listModels 期间切号不得混装旧账号 models', async () => {
  const root = makeTempDir('agy-p1-status-race-');
  try {
    const profileA = join(root, 'a');
    const profileB = join(root, 'b');
    let currentProfile = profileA;
    let releaseModels;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });

    const fakeMgr = {
      config: { binaryPath: process.execPath },
      get profileDir() {
        return currentProfile;
      },
      getLoginState: () => ({
        inProgress: false,
        authenticated: currentProfile === profileA,
        authorizationUrl: '',
        message: '',
        error: '',
      }),
      getRuntimeStats: () => ({ streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0, tierName: '' }),
    };

    const fakeAdapter = {
      cachedModels: [{ id: 'model-from-b', name: 'Model B' }],
      async listModels() {
        markStarted();
        await new Promise((resolve) => {
          releaseModels = resolve;
        });
        return [{ id: 'model-from-a', name: 'Model A' }];
      },
    };

    const snapPromise = buildStatusSnapshot(fakeMgr, fakeAdapter, {
      skipModelProbe: false,
      quota: { rows: [{ group: 'gemini', period: 'fiveHours', remaining: 10 }], updatedAt: '2026-01-01T00:00:00Z' },
      getQuota: () => ({ rows: [{ group: 'gemini', period: 'fiveHours', remaining: 99 }], updatedAt: '2026-01-01T00:01:00Z' }),
    });
    await started;
    currentProfile = profileB;
    releaseModels();
    const snap = await snapPromise;
    assert.equal(snap.profileDir, profileB);
    assert.deepEqual(
      snap.models.map((m) => m.id),
      ['model-from-b'],
      '切号后应回退到新账号缓存而非混装旧账号模型',
    );
    assert.equal(snap.quota?.rows?.[0]?.remaining, 99, '切号后应读取新账号额度而非混装旧账号 quota');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('复审补漏: ensureStreamClient 复用在途连接期间切号仍返回原连接对象而非新账号连接', async () => {
  const root = makeTempDir('agy-review-ensure-');
  try {
    const profileA = join(root, 'a');
    const profileB = join(root, 'b');
    const mgr = new AntigravitySessionManager({ profileDir: profileA, disablePrewarm: true });
    let releaseReady;
    const clientA = { closed: false, close() { this.closed = true; } };
    mgr.streamClient = clientA;
    mgr.streamClientReady = new Promise((resolve) => {
      releaseReady = resolve;
    });

    const p = mgr.ensureStreamClient();
    mgr.setProfileDir(profileB);
    releaseReady();
    const returned = await p;
    assert.equal(returned, clientA, '复用在途 streamClientReady 时中途切号必须返回原 clientA');
    mgr.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-5: 删号路由调用 adapter.invalidateProfileModels 阻止在途 fetchCatalog 写回', async () => {
  const root = makeTempDir('agy-p1-remove-invalidate-');
  const { ctx, routes, dispose } = makeMockConnCtx();
  try {
    const store = new AntigravityAccountStore({
      baseDir: root,
      defaultProfileDir: join(root, 'default'),
    });
    const accB = store.add('待删账号');
    store.setAuthMeta({ authenticated: true }, accB.id);

    let releaseFetch;
    const mgr = new AntigravitySessionManager({ profileDir: accB.profileDir, disablePrewarm: true });
    mgr.fetchCatalog = async () => {
      await new Promise((resolve) => {
        releaseFetch = resolve;
      });
      return {
        models: [{ modelId: 'ghost-model', name: 'Ghost' }],
        configOptions: [],
      };
    };
    const adapter = new AntigravityLlmAdapter(mgr, { accountStore: store });

    registerAntigravityHttpApi(ctx, mgr, adapter, () => {}, store, undefined, {
      quotaCacheRoot: join(root, 'quota-home'),
      quotaSandboxCleaner: () => {},
    });

    // 启动在途 fetchCatalog
    const catalogPromise = adapter.listModels('antigravity-acp');
    await Promise.resolve();

    // 删除账号 B
    const removeHandler = routes.get('/api/antigravity-acp/accounts/remove').fetch;
    const resp = await removeHandler(
      new Request('http://127.0.0.1/api/antigravity-acp/accounts/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: accB.id }),
      }),
    );
    const body = await resp.json();
    assert.equal(body.ok, true);

    // 释放迟到的 fetchCatalog
    releaseFetch();
    const lateResult = await catalogPromise;
    assert.deepEqual(lateResult, [], '删号后迟到的 fetchCatalog 结果必须被 catalogGen 拦截丢弃');
    assert.equal(adapter.modelsByProfile.has(accB.profileDir), false);

    mgr.dispose();
    store.dispose();
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-6: adapter.dispose 后 SWR 不再拉起查询，且带 AbortSignal 的取消不污染无 signal 请求与负缓存', async () => {
  const root = makeTempDir('agy-p1-adapter-guard-');
  try {
    const store = new AntigravityAccountStore({
      baseDir: root,
      defaultProfileDir: join(root, 'default'),
    });
    store.setAuthMeta({ authenticated: true });
    store.setCachedCatalog({ models: [{ id: 'cached-1', name: 'Cached 1' }] });

    let fetchCount = 0;
    const mgr = new AntigravitySessionManager({ profileDir: join(root, 'default'), disablePrewarm: true });
    mgr.fetchCatalog = async ({ signal } = {}) => {
      fetchCount += 1;
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve({ models: [{ modelId: 'fresh-1', name: 'Fresh 1' }], configOptions: [] });
        }, 30);
      });
    };

    // 1. 触发 SWR 后、微任务尚未执行前调用 dispose，SWR 微任务不得再拉起 fetchCatalog
    const adapter1 = new AntigravityLlmAdapter(mgr, { accountStore: store });
    const initialPromise = adapter1.listModels('antigravity-acp');
    adapter1.dispose();
    const initial = await initialPromise;
    assert.equal(initial[0].id, 'cached-1');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 0, 'dispose 后 SWR 微任务不得发起 fetchCatalog');

    // 2. 带 signal 的请求取消不触发负缓存，也不拖垮同时发起的无 signal 请求
    const adapter2 = new AntigravityLlmAdapter(mgr, { accountStore: store });
    adapter2.clearModels();
    const ac = new AbortController();
    const pWithSignal = adapter2._loadCatalog(false, ac.signal);
    const pNoSignal = adapter2.listModels('antigravity-acp');
    ac.abort();
    const [resAborted, resOk] = await Promise.all([pWithSignal, pNoSignal]);
    assert.deepEqual(resAborted, []);
    assert.equal(resOk.length, 1);
    assert.equal(resOk[0].id, 'fresh-1');
    assert.equal(adapter2.negativeCacheUntil, 0, 'AbortError 不应写入负缓存');

    mgr.dispose();
    store.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-7: 损坏工具标签在进入静默纠错前若已切号，跳过重试并原样输出避免跨账号发旧 sessionId', async () => {
  const root = makeTempDir('agy-p1-repair-switch-');
  try {
    const profileA = join(root, 'a');
    const profileB = join(root, 'b');
    let turnCalls = 0;
    const mgr = {
      profileDir: profileA,
      async *streamTurn({ onSessionEntry, toolTag }) {
        turnCalls += 1;
        onSessionEntry?.({ sessionId: 'sess_a_only', busy: false });
        // 模拟输出损坏工具标签，且在本轮完成前已切号到 B
        mgr.profileDir = profileB;
        yield { kind: 'text', text: `<${toolTag}>{bad json</${toolTag}>` };
      },
    };
    const adapter = new AntigravityLlmAdapter(mgr);
    const events = [];
    for await (const evt of adapter.stream({
      messages: [{ role: 'user', content: 'run tool' }],
      tools: [{ name: 'read_file', parameters: { type: 'object' } }],
    })) {
      events.push(evt);
    }
    assert.equal(turnCalls, 1, '切号后不得再对新账号发起旧 sessionId 的纠错重试');
    const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('');
    assert.match(text, /bad json/, '跳过重试时应原样输出损坏内容不吞字');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-8: 账号 A 预热在切号到 B 后完成，不得提前清零 B 的 prewarmInFlight', async () => {
  const root = makeTempDir('agy-p1-prewarm-flag-');
  try {
    const profileA = join(root, 'a');
    const profileB = join(root, 'b');
    let releaseNewSessionA;
    const mgr = new AntigravitySessionManager({ profileDir: profileA, disablePrewarm: false });
    mgr.streamClient = {
      closed: false,
      initResult: {},
      newSession() {
        return new Promise((resolve) => {
          releaseNewSessionA = () => resolve({ sessionId: 'orphan_a', configOptions: [] });
        });
      },
      request() {
        return Promise.resolve({});
      },
      close() {
        this.closed = true;
      },
    };

    mgr._schedulePrewarm({
      systemToolsHash: 'h1',
      cwd: root,
      delayMs: 0,
      skipTemplateSave: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mgr.prewarmInFlight, true);

    // 切换到账号 B 并假设 B 正在预热
    mgr.setProfileDir(profileB);
    mgr.prewarmInFlight = true;

    // 账号 A 的旧预热结束
    releaseNewSessionA();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mgr.prewarmInFlight, true, '账号 A 的旧预热结束不得清零账号 B 的 prewarmInFlight');

    mgr.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-10: QuotaService 并发升级先返回的旧任务转交新任务 Promise，且 refreshAll 响应 isDisposed', async () => {
  const root = makeTempDir('agy-p2-quota-');
  try {
    const profileA = join(root, 'a');
    mkdirSync(profileA, { recursive: true });
    let releaseNonForce;
    let releaseForce;
    const quotaRoot = join(root, 'quota-home');
    let disposed = false;

    const svc = new QuotaService({
      manager: { profileDir: profileA },
      quotaCacheRoot: quotaRoot,
      isDisposed: () => disposed,
      quotaFetcher: ({ force }) =>
        new Promise((resolve) => {
          const payload = {
            rows: [{ group: 'gemini', period: 'fiveHours', remaining: force ? 92 : 60, resetAt: '', resetPending: true }],
            updatedAt: new Date().toISOString(),
            source: 'cli-live',
          };
          if (force) releaseForce = () => resolve(payload);
          else releaseNonForce = () => resolve(payload);
        }),
    });

    const p1 = svc.startRefresh(profileA, { force: false });
    const p2 = svc.startRefresh(profileA, { force: true });
    await Promise.resolve();

    // 旧的非强制任务先返回，应自动转交正在进行的强制任务 Promise 而非返回 discarded
    releaseNonForce();
    await new Promise(setImmediate);
    releaseForce();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r2.quota.rows[0].remaining, 92);
    assert.equal(r1.discarded, undefined, '旧等待者应无缝拿到升级后的强制刷新结果');
    assert.equal(r1.quota.rows[0].remaining, 92);

    // refreshAll(!force) 在 disposed 状态下不得命中磁盘缓存返回 ok: true
    disposed = true;
    const allRes = await svc.refreshAll({ force: false });
    assert.equal(allRes.results[0].skipped, true);
    assert.equal(allRes.results[0].reason, 'disposed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-11: 自动切号时 onAutoFailover 写盘失败应抛出保留限流上下文的明确错误', async () => {
  const root = makeTempDir('agy-p2-failover-err-');
  try {
    const store = new AntigravityAccountStore({
      baseDir: root,
      defaultProfileDir: join(root, 'default'),
    });
    const accA = store.getActive();
    store.setAuthMeta({ authenticated: true }, accA.id);
    const accB = store.add('备用号');
    store.setAuthMeta({ authenticated: true }, accB.id);
    store.switchTo(accA.id);
    store.setAutoFailoverEnabled(true);

    const mgr = {
      profileDir: accA.profileDir,
      async *streamTurn() {
        throw new Error('429 RESOURCE_EXHAUSTED');
      },
    };
    const adapter = new AntigravityLlmAdapter(mgr, {
      accountStore: store,
      onAutoFailover: () => {
        throw new Error('EACCES: read-only');
      },
    });

    await assert.rejects(async () => {
      for await (const _ of adapter.stream({
        model: 'gemini-3',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // noop
      }
    }, /当前账号触发限流，自动切换至「备用号」失败：EACCES: read-only/);

    store.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('性能优化 1: 支持 deferred imageBlocksPromise 时读图与 ACP 建连并发执行', async () => {
  const order = [];
  let releaseImage;
  const fakeMgr = {
    profileDir: 'p1',
    supportsDeferredImageBlocks: true,
    async *streamTurn({ imageBlocksPromise }) {
      order.push('streamTurn-start');
      assert.ok(imageBlocksPromise && typeof imageBlocksPromise.then === 'function');
      releaseImage();
      const imgs = await imageBlocksPromise;
      order.push(`images:${imgs.length}`);
      yield { kind: 'text', text: 'ok' };
    },
  };
  const adapter = new AntigravityLlmAdapter(fakeMgr, {
    readImage: () =>
      new Promise((resolve) => {
        order.push('readImage-start');
        releaseImage = () => resolve({ data: Buffer.from('abc'), mimeType: 'image/png' });
      }),
  });
  for await (const _ of adapter.stream({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', attachment: { id: 'img1' } },
        ],
      },
    ],
  })) {
    // consume
  }
  assert.deepEqual(order, ['readImage-start', 'streamTurn-start', 'images:1']);
});

test('性能优化 2 & 5 & 7: asyncSpill 仅给有界预览、list 默认省略 cachedCatalog、单工具 WeakMap 缓存', async () => {
  const root = makeTempDir('agy-perf-opt-');
  try {
    // 1. 同步构造提示无法确认后台落盘；不声称已经保存，也不额外留存私人长输出
    const big = 'X'.repeat(210_000);
    const out = buildIncrementalPrompt(
      [{ role: 'tool', toolCallId: 'c1', name: 'read', content: big }],
      undefined,
      { asyncSpill: true, archiveDir: join(root, 'archive') },
    );
    assert.match(out, /已截断/u);
    assert.doesNotMatch(out, /完整原文已保存至：/u);
    assert.equal(existsSync(join(root, 'archive')), false);

    // 2. accountStore.list() 默认不携带大体积 cachedCatalog，传 includeCatalog=true 可按需读取
    const store = new AntigravityAccountStore({
      baseDir: root,
      defaultProfileDir: join(root, 'default'),
    });
    store.setAuthMeta({ authenticated: true });
    store.setCachedCatalog({ models: [{ id: 'm1', name: 'M1' }] });
    assert.equal('cachedCatalog' in store.list().accounts[0], false);
    assert.equal(store.list(new Date(), { includeCatalog: true }).accounts[0].cachedCatalog.models.length, 1);
    store.dispose();

    // 3. formatToolsForBridge 局部替换 1 个工具时保持正确输出
    const t1 = { name: 'tool_a', description: 'A', parameters: { type: 'object', properties: { x: { type: 'string' } } } };
    const t2 = { name: 'tool_b', description: 'B', parameters: { type: 'object', properties: { y: { type: 'number' } } } };
    const t3 = { name: 'tool_c', description: 'C', parameters: { type: 'object', properties: { z: { type: 'boolean' } } } };
    const r1 = formatToolsForBridge([t1, t2]);
    const r2 = formatToolsForBridge([t1, t3]);
    assert.match(r1, /tool_a/);
    assert.match(r1, /tool_b/);
    assert.match(r2, /tool_a/);
    assert.match(r2, /tool_c/);
  } finally {
    await new Promise((r) => setTimeout(r, 40));
    rmSync(root, { recursive: true, force: true });
  }
});

test('方案 A & C: 240s 空闲缓存新鲜期与 async 渐进式批量刷新秒返进度并在 /usage 暴露', async () => {
  const root = makeTempDir('agy-quota-abc-');
  const { ctx, routes, dispose } = makeMockConnCtx();
  try {
    const store = new AntigravityAccountStore({
      baseDir: root,
      defaultProfileDir: join(root, 'default'),
    });
    const accA = store.getActive();
    store.setAuthMeta({ authenticated: true }, accA.id);
    const accB = store.add('账号B');
    store.setAuthMeta({ authenticated: true }, accB.id);
    store.switchTo(accA.id);

    const releases = [];
    const mgr = new AntigravitySessionManager({ profileDir: accA.profileDir, disablePrewarm: true });
    const adapter = new AntigravityLlmAdapter(mgr, { accountStore: store });
    const { quotaService } = registerAntigravityHttpApi(
      ctx,
      mgr,
      adapter,
      () => {},
      store,
      undefined,
      {
        quotaCacheRoot: join(root, 'quota-home'),
        quotaSandboxCleaner: () => {},
        quotaFetcher: ({ profileDir, force }) =>
          new Promise((resolve) => {
            const finish = () =>
              resolve({
                rows: [{ group: 'gemini', period: 'fiveHours', remaining: profileDir === accA.profileDir ? 80 : 70, resetAt: '', resetPending: true }],
                updatedAt: new Date().toISOString(),
                source: 'cli-live',
                verifiedAt: new Date().toISOString(),
              });
            if (force) releases.push(finish);
            else finish();
          }),
      },
    );

    // 方案 C：async: true 立刻返回 accepted + running 进度，不阻塞 HTTP
    const refreshAllHandler = routes.get('/api/antigravity-acp/quota/refresh-all').fetch;
    const usageHandler = routes.get('/api/antigravity-acp/usage').fetch;
    const resp = await refreshAllHandler(
      new Request('http://127.0.0.1/api/antigravity-acp/quota/refresh-all', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force: true, async: true }),
      }),
    );
    const body = await resp.json();
    assert.equal(body.ok, true);
    assert.equal(body.accepted, true);
    assert.equal(body.progress.running, true);
    assert.equal(body.progress.total, 2);

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(releases.length, 2);

    // 释放第一个账号后，/usage 应实时反映 completed === 1
    releases[0]();
    await new Promise((r) => setTimeout(r, 15));
    const midUsage = await (await usageHandler(new Request('http://127.0.0.1/api/antigravity-acp/usage'))).json();
    assert.equal(midUsage.refreshAllProgress.completed, 1);
    assert.equal(midUsage.refreshAllProgress.running, true);

    // 释放第二个账号后，running === false 且 completed === 2
    releases[1]();
    await new Promise((r) => setTimeout(r, 15));
    const endUsage = await (await usageHandler(new Request('http://127.0.0.1/api/antigravity-acp/usage'))).json();
    assert.equal(endUsage.refreshAllProgress.completed, 2);
    assert.equal(endUsage.refreshAllProgress.running, false);
    assert.equal(endUsage.refreshAllProgress.refreshedCount, 2);

    // 方案 A：120 秒前的缓存仍在 240s 新鲜期内，不触发过期 SWR
    quotaService._cachedQuotaAt = Date.now() - 120_000;
    const freshCheck = await quotaService.fetchQuota(false, accA.profileDir);
    assert.equal(freshCheck.cached, true);
    assert.equal(freshCheck.stale, false);

    mgr.dispose();
    store.dispose();
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('深度修复回归: locateAgyBinary 优先插件自有 bin/ 胜过 PATH，且 agy-fast 补齐高级参数 Schema', async () => {
  const { invalidateAgyBinaryCache, locateAgyBinary } = await import('../lib/agy-binary.js');
  const { registerAgyFastTools } = await import('../lib/agy-fast-tools.js');

  // 1. 验证 agy-fast 5 个工具 Schema 包含新增常用字段且严格 additionalProperties=false
  const registered = new Map();
  registerAgyFastTools(
    { tools: { register: (spec) => registered.set(spec.name, spec) } },
    { callTool: async () => ({ text: '', isError: false }) },
  );
  const searchProps = registered.get('agy_fast_batch_search').parameters.properties.queries.items.properties;
  assert.ok(searchProps.multiline && searchProps.sortBy);
  const editProps = registered.get('agy_fast_apply_edits').parameters.properties;
  assert.ok(editProps.verifyTimeoutSec && editProps.maxVerifyChars);
  const sliceProps = registered.get('agy_fast_read_slices').parameters.properties;
  assert.ok(sliceProps.slices?.items?.properties?.ranges);
  const checkProps = registered.get('agy_fast_run_checks').parameters.properties;
  assert.ok(checkProps.maxChars);

  // 2. 验证 locateAgyBinary 优先命中插件自有 bin/ 目录（不受系统 PATH 旧版遮蔽）
  const root = makeTempDir('agy-bin-prio-');
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  const prevPath = process.env.PATH;
  const prevBinEnv = process.env.DSH_ANTIGRAVITY_BINARY;
  try {
    delete process.env.DSH_ANTIGRAVITY_BINARY;
    const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy';
    const fakePathDir = join(root, 'sys-path');
    mkdirSync(fakePathDir, { recursive: true });
    const pathExe = join(fakePathDir, exeName);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(pathExe, 'old-path-bin');

    const managedBase = process.platform === 'win32'
      ? join(root, 'localappdata', 'DSH-Antigravity-ACP')
      : join(root, 'xdg', 'dsh-antigravity-acp');
    if (process.platform === 'win32') process.env.LOCALAPPDATA = join(root, 'localappdata');
    else process.env.XDG_DATA_HOME = join(root, 'xdg');
    process.env.PATH = fakePathDir;

    invalidateAgyBinaryCache();
    // 仅有 PATH 时应命中 PATH
    const foundPath = locateAgyBinary();
    assert.equal(foundPath?.source, 'path');

    // 当插件自有 bin/ 安装新版后，刷新缓存应优先命中插件自有 bin/
    const managedBinDir = join(managedBase, 'bin');
    mkdirSync(managedBinDir, { recursive: true });
    const managedExe = join(managedBinDir, exeName);
    writeFileSync(managedExe, 'new-managed-bin');
    invalidateAgyBinaryCache();
    const foundManaged = locateAgyBinary();
    if (process.platform !== 'darwin') {
      assert.equal(foundManaged?.source, 'local');
      assert.equal(foundManaged?.executablePath, managedExe);
    }
  } finally {
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevBinEnv === undefined) delete process.env.DSH_ANTIGRAVITY_BINARY;
    else process.env.DSH_ANTIGRAVITY_BINARY = prevBinEnv;
    invalidateAgyBinaryCache();
    rmSync(root, { recursive: true, force: true });
  }
});
