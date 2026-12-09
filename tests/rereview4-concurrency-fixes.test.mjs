import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { locateAgyBinary } from '../lib/agy-binary.js';
import { EventBus, EVENTS } from '../lib/core/event-bus.js';
import { buildStatusSnapshot, registerAntigravityHttpApi } from '../lib/http-api.js';
import { savePersistedQuota } from '../lib/quota.js';
import { AccountCoordinator } from '../lib/services/account-coordinator.js';
import { QuotaService } from '../lib/services/quota/quota-service.js';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test('P1 回归: refreshModels 强制刷新后，晚到的旧 listModels 成功或失败均不得覆盖新缓存或写入脏负缓存', async () => {
  await withTempDir('agy-force-catalog-race-', async (dir) => {
    const store = new AntigravityAccountStore({
      baseDir: dir,
      defaultProfileDir: path.join(dir, 'default'),
    });
    store.setAuthMeta({ authenticated: true }, 'default');

    const pending = [];
    const manager = {
      profileDir: store.getActive().profileDir,
      fetchCatalog() {
        return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      },
      resetStreamClient() {},
    };
    const adapter = new AntigravityLlmAdapter(manager, { accountStore: store });

    try {
      const older = adapter.listModels('antigravity-acp');
      const forced = adapter.refreshModels();
      assert.equal(pending.length, 2);

      // 强刷先返回新模型
      pending[1].resolve({ models: [{ modelId: 'gemini-new', name: 'Gemini New' }], configOptions: [] });
      const freshResult = await forced;
      assert.deepEqual(freshResult.map((m) => m.id), ['gemini-new']);

      // 旧普通探测晚到返回旧模型：必须被丢弃
      pending[0].resolve({ models: [{ modelId: 'gemini-old', name: 'Gemini Old' }], configOptions: [] });
      const lateResult = await older;
      assert.deepEqual(lateResult, []);
      assert.deepEqual(adapter.cachedModels.map((m) => m.id), ['gemini-new']);
      assert.deepEqual(store.getCachedCatalog().models.map((m) => m.id), ['gemini-new']);

      // 再测并发两次 refreshModels：旧强刷失败晚到不得写入负缓存
      const forceA = adapter.refreshModels();
      const forceB = adapter.refreshModels();
      assert.equal(pending.length, 4);

      pending[3].resolve({ models: [{ modelId: 'gemini-v2', name: 'Gemini V2' }], configOptions: [] });
      const resB = await forceB;
      assert.deepEqual(resB.map((m) => m.id), ['gemini-v2']);

      pending[2].reject(new Error('stale force probe failed'));
      const resA = await forceA;
      assert.deepEqual(resA, []);
      assert.equal(adapter.negativeCacheUntil, 0);
      assert.deepEqual(adapter.cachedModels.map((m) => m.id), ['gemini-v2']);
      assert.deepEqual(store.getCachedCatalog().models.map((m) => m.id), ['gemini-v2']);
    } finally {
      adapter.dispose();
      store.dispose();
    }
  });
});

test('P2 回归: GET /status 在 CLI 版本探测 await 窗口切号，返回的账号、额度与 quotaRefreshing 均归属新账号', async () => {
  await withTempDir('agy-status-version-switch-', async (dir) => {
    const quotaCacheRoot = path.join(dir, 'quota-cache');
    const store = new AntigravityAccountStore({
      baseDir: dir,
      defaultProfileDir: path.join(dir, 'default'),
    });
    store.setAuthMeta({ authenticated: true }, 'default');
    const accB = store.add('Account B');
    store.setAuthMeta({ authenticated: true }, accB.id);
    store.switchTo('default');
    const accA = store.getActive();

    // 使用跨平台必然存在的 process.execPath 并清空版本缓存，确保在无 agy 的 CI 机器上也稳定进入 probeAgyVersion await 窗口
    const manager = {
      config: { binaryPath: process.execPath },
      profileDir: accA.profileDir,
      setProfileDir(p) {
        this.profileDir = p;
      },
      getLoginState: () => ({ authenticated: true, inProgress: false, error: '', message: '' }),
      getRuntimeStats: () => ({ streamClientAlive: true, warmSessions: 0, cacheHits: 0, cacheMisses: 0, tierName: '' }),
      resetStreamClient() {},
      ensureStreamClient: async () => {},
    };

    const adapter = new AntigravityLlmAdapter(manager, { accountStore: store });
    const events = new EventBus();
    const makeQuota = (remaining) => ({
      rows: [{ group: 'gemini', period: 'fiveHours', remaining }],
      updatedAt: new Date().toISOString(),
    });
    const quotaService = new QuotaService({
      manager,
      accountStore: store,
      quotaCacheRoot,
      quotaFetcher: async ({ profileDir }) =>
        makeQuota(profileDir === accB.profileDir ? 99 : 11),
    });

    try {
      savePersistedQuota(accA.profileDir, makeQuota(11), quotaCacheRoot);
      savePersistedQuota(accB.profileDir, makeQuota(99), quotaCacheRoot);
      quotaService.clearCache(true);

      store.setCachedCatalog({ models: [{ id: 'model-a', name: 'Model A' }] }, accA.id);
      store.setCachedCatalog({ models: [{ id: 'model-b', name: 'Model B' }] }, accB.id);
      adapter.syncProfile();

      const coordinator = new AccountCoordinator({
        accountStore: store,
        manager,
        adapter,
        quotaService,
        events,
      });

      const routes = new Map();
      const mockCtx = {
        effect: (fn) => {
          if (typeof fn === 'function') fn();
        },
        connection: {
          fetch: {
            register({ path: routePath, methods, fetch: fetchHandler }) {
              for (const m of methods) routes.set(`${m} ${routePath}`, fetchHandler);
              return () => {};
            },
          },
        },
      };

      registerAntigravityHttpApi(mockCtx, manager, adapter, () => {}, store, undefined, {
        quotaService,
        accountCoordinator: coordinator,
        quotaCacheRoot,
      });

      const getStatus = routes.get('GET /api/antigravity-acp/status');
      const switchAccount = routes.get('POST /api/antigravity-acp/accounts/switch');

      const statusPromise = getStatus(new Request('http://localhost/api/antigravity-acp/status'));
      const switchResp = await switchAccount(
        new Request('http://localhost/api/antigravity-acp/accounts/switch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accountId: accB.id }),
        }),
      );
      assert.equal(switchResp.status, 200);

      const statusBody = await (await statusPromise).json();
      assert.equal(statusBody.activeAccountId, accB.id);
      assert.equal(statusBody.quota?.rows?.[0]?.remaining, 99);

      // 同时验证未提供 getQuota 时的静态入参防护：切号后不得泄露旧账号额度与旧刷新态
      store.switchTo(accA.id);
      manager.profileDir = accA.profileDir;
      const staticPending = buildStatusSnapshot(manager, adapter, {
        accountStore: store,
        skipModelProbe: true,
        quota: makeQuota(11),
        quotaRefreshing: true,
      });
      store.switchTo(accB.id);
      manager.profileDir = accB.profileDir;
      const staticSnap = await staticPending;
      assert.equal(staticSnap.activeAccountId, accB.id);
      assert.equal(staticSnap.quota, null);
      assert.equal('quotaRefreshing' in staticSnap, false);
    } finally {
      quotaService.dispose();
      adapter.dispose();
      store.dispose();
    }
  });
});

test('P2 回归: AccountCoordinator 下游同步抛错时回滚磁盘与运行时状态，旁路监听器异常不破坏已提交切号', async () => {
  await withTempDir('agy-coordinator-rollback-', async (dir) => {
    const store = new AntigravityAccountStore({
      baseDir: dir,
      defaultProfileDir: path.join(dir, 'default'),
    });
    const accB = store.add('Account B');
    store.switchTo('default');
    const accA = store.getActive();
    const failoverState = { last: { from: 'x', to: 'y' } };

    try {
      // 场景 1：manager.setProfileDir 抛错 -> accountStore(内存+磁盘)、failoverState 全部回滚
      {
        const manager = {
          profileDir: accA.profileDir,
          setProfileDir() {
            throw new Error('manager switch failed');
          },
        };
        const coordinator = new AccountCoordinator({
          accountStore: store,
          manager,
          adapter: { syncProfile() {} },
          quotaService: { clearCache() {} },
          failoverState,
        });

        assert.throws(() => coordinator.switchAccount(accB.id), /manager switch failed/);
        assert.equal(store.getActive().id, accA.id);
        const disk = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
        assert.equal(disk.activeAccountId, accA.id);
        assert.deepEqual(failoverState.last, { from: 'x', to: 'y' });
        assert.equal(manager.profileDir, accA.profileDir);
      }

      // 场景 2：adapter.syncProfile 抛错 -> 已变更的 manager.profileDir、accountStore、failoverState 均回滚
      {
        const manager = {
          profileDir: accA.profileDir,
          setProfileDir(next) {
            this.profileDir = next;
          },
        };
        let syncCalls = 0;
        const coordinator = new AccountCoordinator({
          accountStore: store,
          manager,
          adapter: {
            syncProfile() {
              syncCalls += 1;
              if (syncCalls === 1) throw new Error('adapter sync failed');
            },
          },
          quotaService: { clearCache() {} },
          failoverState,
        });

        assert.throws(() => coordinator.switchAccount(accB.id), /adapter sync failed/);
        assert.equal(store.getActive().id, accA.id);
        assert.equal(manager.profileDir, accA.profileDir);
        const disk = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
        assert.equal(disk.activeAccountId, accA.id);
        assert.deepEqual(failoverState.last, { from: 'x', to: 'y' });
      }

      // 场景 3：addAccount 下游失败 -> 活跃账号回滚到原账号
      {
        const manager = {
          profileDir: accA.profileDir,
          setProfileDir() {
            throw new Error('add activate failed');
          },
        };
        const coordinator = new AccountCoordinator({
          accountStore: store,
          manager,
          adapter: { syncProfile() {} },
          quotaService: { clearCache() {} },
        });

        assert.throws(() => coordinator.addAccount('Account C'), /add activate failed/);
        assert.equal(store.getActive().id, accA.id);
        const disk = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
        assert.equal(disk.activeAccountId, accA.id);
      }

      // 场景 4：旁路事件监听器抛错 -> 不影响已提交的切号一致性
      {
        const events = new EventBus();
        events.on(EVENTS.ACCOUNT_SWITCHED, () => {
          throw new Error('listener boom');
        });
        const manager = {
          profileDir: accA.profileDir,
          setProfileDir(next) {
            this.profileDir = next;
          },
        };
        const coordinator = new AccountCoordinator({
          accountStore: store,
          manager,
          adapter: { syncProfile() {} },
          quotaService: { clearCache() {} },
          events,
        });

        const switched = coordinator.switchAccount(accB.id);
        assert.equal(switched.id, accB.id);
        assert.equal(store.getActive().id, accB.id);
        assert.equal(manager.profileDir, accB.profileDir);
      }
    } finally {
      store.dispose();
    }
  });
});

test('P2-4 回归: QuotaService.hydrateFromDisk 与 getCachedQuota/loadAccountQuota 严格按 profileDir 隔离，无盘缓存时不泄露旧账号额度', async () => {
  await withTempDir('agy-quota-profile-guard-', async (dir) => {
    const quotaCacheRoot = path.join(dir, 'qcache');
    const profA = path.join(dir, 'profA');
    const profB = path.join(dir, 'profB');
    const makeQuota = (remaining) => ({
      rows: [{ group: 'gemini', period: 'fiveHours', remaining }],
      updatedAt: new Date().toISOString(),
    });
    savePersistedQuota(profA, makeQuota(17), quotaCacheRoot);

    const manager = { profileDir: profA };
    const qs = new QuotaService({ manager, quotaCacheRoot, quotaFetcher: async () => makeQuota(88) });
    try {
      qs.hydrateFromDisk(profA);
      assert.equal(qs.getCachedQuota(profA)?.rows?.[0]?.remaining, 17);
      assert.equal(qs.getCachedQuota(profB), null);

      manager.profileDir = profB;
      qs.hydrateFromDisk(profB);
      assert.equal(qs.getCachedQuota(), null);
      assert.equal(qs.loadAccountQuota(profB, true), null);
    } finally {
      qs.dispose();
    }
  });
});

test('P1-1 & P1-2 回归: 删号与登出 await 窗口内阻断并发额度查询，且重复删号返回 409', async () => {
  await withTempDir('agy-barriers-', async (dir) => {
    const quotaCacheRoot = path.join(dir, 'qcache');
    const store = new AntigravityAccountStore({ baseDir: dir, defaultProfileDir: path.join(dir, 'default') });
    const accB = store.add('Account B');
    store.setAuthMeta({ authenticated: true }, accB.id);
    store.switchTo('default');
    const accA = store.getActive();
    store.setAuthMeta({ authenticated: true }, accA.id);

    let releaseDispose;
    let releaseLogout;
    const startedProfiles = [];
    const manager = {
      config: {},
      profileDir: accA.profileDir,
      setProfileDir(p) { this.profileDir = p; },
      disposeProfileAsync() {
        return new Promise((resolve) => { releaseDispose = resolve; });
      },
      logout() {
        return new Promise((resolve) => {
          releaseLogout = () => {
            store.setAuthMeta({ authenticated: false, tierName: '' }, accA.id);
            resolve();
          };
        });
      },
      getLoginState: () => ({ authenticated: true, inProgress: false, error: '', message: '' }),
      getRuntimeStats: () => ({ streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0, tierName: '' }),
      resetStreamClient() {},
    };
    const adapter = new AntigravityLlmAdapter(manager, { accountStore: store });
    const qs = new QuotaService({
      manager,
      accountStore: store,
      quotaCacheRoot,
      quotaFetcher: async ({ profileDir }) => {
        startedProfiles.push(profileDir);
        return { rows: [{ group: 'gemini', period: 'fiveHours', remaining: 55 }], updatedAt: new Date().toISOString() };
      },
    });
    const coordinator = new AccountCoordinator({ accountStore: store, manager, adapter, quotaService: qs, events: new EventBus() });
    const routes = new Map();
    const ctx = {
      effect: (fn) => typeof fn === 'function' && fn(),
      connection: {
        fetch: {
          register({ path: p, methods, fetch: h }) {
            for (const m of methods) routes.set(`${m} ${p}`, h);
            return () => {};
          },
        },
      },
    };
    registerAntigravityHttpApi(ctx, manager, adapter, () => {}, store, undefined, {
      quotaService: qs,
      accountCoordinator: coordinator,
      quotaCacheRoot,
    });

    try {
      // 1. 删号窗口阻断 + 重复删号 409
      const removeRoute = routes.get('POST /api/antigravity-acp/accounts/remove');
      const p1 = removeRoute(
        new Request('http://localhost/api/antigravity-acp/accounts/remove', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accountId: accB.id }),
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      const dupResp = await removeRoute(
        new Request('http://localhost/api/antigravity-acp/accounts/remove', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accountId: accB.id }),
        }),
      );
      assert.equal(dupResp.status, 409);

      const blockedDuringRemove = await qs.startRefresh(accB.profileDir, { force: true });
      assert.equal(blockedDuringRemove.discarded, true);
      assert.equal(startedProfiles.includes(accB.profileDir), false);
      releaseDispose();
      await p1;

      // 2. 登出窗口阻断（先清空启动预热记录，专注验证登出窗口期）
      startedProfiles.length = 0;
      const logoutRoute = routes.get('POST /api/antigravity-acp/logout');
      const pLogout = logoutRoute(new Request('http://localhost/api/antigravity-acp/logout', { method: 'POST' }));
      await new Promise((r) => setTimeout(r, 20));
      const blockedDuringLogout = await qs.startRefresh(accA.profileDir, { force: true });
      assert.equal(blockedDuringLogout.discarded, true);
      assert.equal(startedProfiles.includes(accA.profileDir), false);
      releaseLogout();
      await pLogout;
    } finally {
      qs.dispose();
      adapter.dispose();
      store.dispose();
    }
  });
});

test('P2-5 回归: POST /submit-code 清理旧沙箱磁盘快照不回显旧账号额度，切号时不误清新账号缓存', async () => {
  await withTempDir('agy-submit-code-clean-', async (dir) => {
    const quotaCacheRoot = path.join(dir, 'qcache');
    const store = new AntigravityAccountStore({ baseDir: dir, defaultProfileDir: path.join(dir, 'default') });
    const accA = store.getActive();
    const accB = store.add('Account B');
    store.switchTo(accA.id);
    const makeQuota = (remaining) => ({
      rows: [{ group: 'gemini', period: 'fiveHours', remaining }],
      updatedAt: new Date().toISOString(),
    });
    savePersistedQuota(accA.profileDir, makeQuota(11), quotaCacheRoot);
    savePersistedQuota(accB.profileDir, makeQuota(88), quotaCacheRoot);

    let sandboxCleanedFor = '';
    const manager = {
      config: {},
      profileDir: accA.profileDir,
      submitLoginCode: async () => ({ ok: true }),
      getLoginState: () => ({ authenticated: true, inProgress: false, error: '', message: '' }),
      getRuntimeStats: () => ({ streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0, tierName: '' }),
      resetStreamClient() {},
      fetchCatalog: async () => ({ models: [{ modelId: 'm1', name: 'M1' }], configOptions: [] }),
    };
    const adapter = new AntigravityLlmAdapter(manager, { accountStore: store });
    const qs = new QuotaService({
      manager,
      accountStore: store,
      quotaCacheRoot,
      quotaFetcher: async () => makeQuota(99),
    });
    const origCleanup = qs.cleanupSandbox.bind(qs);
    qs.cleanupSandbox = (prof) => {
      sandboxCleanedFor = prof;
      return origCleanup(prof);
    };
    const routes = new Map();
    const ctx = {
      effect: (fn) => typeof fn === 'function' && fn(),
      connection: {
        fetch: {
          register({ path: p, methods, fetch: h }) {
            for (const m of methods) routes.set(`${m} ${p}`, h);
            return () => {};
          },
        },
      },
    };
    registerAntigravityHttpApi(ctx, manager, adapter, () => {}, store, undefined, { quotaService: qs, quotaCacheRoot });

    try {
      const submitCode = routes.get('POST /api/antigravity-acp/submit-code');
      const resp = await submitCode(
        new Request('http://localhost/api/antigravity-acp/submit-code', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: 'new-code' }),
        }),
      );
      const body = await resp.json();
      assert.equal(sandboxCleanedFor, accA.profileDir);
      assert.equal(body.quota, null);
    } finally {
      qs.dispose();
      adapter.dispose();
      store.dispose();
    }
  });
});

test('P2-6 & P2-7 回归: force=true 强刷升级先中止旧任务避免双进程并发沙箱，全局栅栏中止并等待在途查询退出', async () => {
  await withTempDir('agy-force-abort-sandbox-', async (dir) => {
    const quotaCacheRoot = path.join(dir, 'qcache');
    const prof = path.join(dir, 'default');
    const events = [];
    let activeFetchers = 0;
    let maxConcurrentFetchers = 0;

    const manager = { profileDir: prof };
    const qs = new QuotaService({
      manager,
      quotaCacheRoot,
      quotaFetcher: ({ force, signal }) =>
        new Promise((resolve, reject) => {
          activeFetchers += 1;
          maxConcurrentFetchers = Math.max(maxConcurrentFetchers, activeFetchers);
          events.push(`start:${force ? 'force' : 'bg'}`);
          const done = (fn) => {
            activeFetchers -= 1;
            fn();
          };
          if (signal?.aborted) {
            events.push(`abort:${force ? 'force' : 'bg'}`);
            done(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError', aborted: true })));
            return;
          }
          signal?.addEventListener(
            'abort',
            () => {
              events.push(`abort:${force ? 'force' : 'bg'}`);
              done(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError', aborted: true })));
            },
            { once: true },
          );
          if (force) {
            setTimeout(() => {
              events.push('resolve:force');
              done(() =>
                resolve({
                  rows: [{ group: 'gemini', period: 'fiveHours', remaining: 95 }],
                  updatedAt: new Date().toISOString(),
                }),
              );
            }, 25);
          }
        }),
    });

    try {
      const bgPromise = qs.startRefresh(prof, { force: false });
      await new Promise((r) => setTimeout(r, 10));
      const forcePromise = qs.startRefresh(prof, { force: true });

      const [bgRes, forceRes] = await Promise.all([bgPromise, forcePromise]);
      assert.equal(maxConcurrentFetchers, 1);
      assert.deepEqual(events, ['start:bg', 'abort:bg', 'start:force', 'resolve:force']);
      assert.equal(forceRes.quota?.rows?.[0]?.remaining, 95);
      assert.equal(bgRes.quota?.rows?.[0]?.remaining, 95);

      // 测试全局栅栏（P2-6）：中止在途查询并阻断新查询，释放后恢复
      const pending = qs.startRefresh(prof, { force: false });
      await new Promise((r) => setTimeout(r, 10));
      const releaseGlobal = await qs.acquireGlobalBarrier();
      const pendingRes = await pending;
      assert.equal(pendingRes.discarded, true);
      const blockedRes = await qs.startRefresh(prof, { force: true });
      assert.equal(blockedRes.discarded, true);
      releaseGlobal();
    } finally {
      qs.dispose();
    }
  });
});

test('P1-3 回归: 客户端 quota-store 跨组件写操作序号互斥，旧写操作令牌失效', async () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'client', 'quota-store.js'), 'utf8');
  const exportsObj = {};
  const fn = new Function('__host', '__localRequire', 'exports', src);
  fn(
    { h: () => null },
    () => ({ callApi: async () => ({}), theme: {} }),
    exportsObj,
  );
  const t1 = exportsObj.beginSharedMutation();
  assert.equal(exportsObj.isCurrentSharedMutation(t1), true);
  const t2 = exportsObj.beginSharedMutation();
  assert.equal(exportsObj.isCurrentSharedMutation(t1), false);
  assert.equal(exportsObj.isCurrentSharedMutation(t2), true);
});
