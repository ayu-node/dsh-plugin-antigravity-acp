import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { AppContainer } from '../lib/core/container.js';
import { EVENTS, EventBus } from '../lib/core/event-bus.js';
import { loadFeatures } from '../lib/features/registry.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { savePersistedQuota } from '../lib/quota.js';
import { AccountCoordinator } from '../lib/services/account-coordinator.js';
import { QuotaService } from '../lib/services/quota/quota-service.js';
import { CLIENT_MODULES, buildClientBundle } from '../scripts/build-client.mjs';

test('EventBus 支持 on/once/off 且单个监听器抛错不阻断其他订阅者', () => {
  const errors = [];
  const bus = new EventBus({ onError: (ev, err) => errors.push([ev, err.message]) });
  const received = [];

  const off = bus.on(EVENTS.ACCOUNT_SWITCHED, (p) => received.push(`a:${p.id}`));
  bus.on(EVENTS.ACCOUNT_SWITCHED, () => {
    throw new Error('boom');
  });
  bus.once(EVENTS.ACCOUNT_SWITCHED, (p) => received.push(`once:${p.id}`));

  bus.emit(EVENTS.ACCOUNT_SWITCHED, { id: 'acc-1' });
  assert.deepEqual(received, ['a:acc-1', 'once:acc-1']);
  assert.deepEqual(errors, [[EVENTS.ACCOUNT_SWITCHED, 'boom']]);

  off();
  bus.emit(EVENTS.ACCOUNT_SWITCHED, { id: 'acc-2' });
  assert.deepEqual(received, ['a:acc-1', 'once:acc-1']);
  assert.equal(bus.listenerCount(EVENTS.ACCOUNT_SWITCHED), 1);
});

test('AppContainer 按 LIFO 顺序销毁并在 disposed 后跳过微任务', async () => {
  const app = new AppContainer();
  const order = [];
  let microtaskRan = false;

  app.register('foo', { value: 42 });
  assert.equal(app.get('foo').value, 42);

  app.onDispose(() => order.push('first'));
  app.onDispose(() => {
    order.push('second');
    throw new Error('ignore me');
  });
  app.onDispose(() => order.push('third'));

  app.scheduleMicrotask(() => {
    microtaskRan = true;
  });

  app.dispose();
  assert.equal(app.isDisposed(), true);
  assert.deepEqual(order, ['third', 'second', 'first']);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(microtaskRan, false);
});

test('QuotaService 在 disposed 状态下不发起底层查询并正确隔离失效代数', async () => {
  let calls = 0;
  let disposed = false;
  const svc = new QuotaService({
    manager: { profileDir: '/tmp/fake-profile', config: {} },
    quotaFetcher: async () => {
      calls += 1;
      return { rows: [{ model: 'Gemini 3', remaining: 100 }], updatedAt: new Date().toISOString() };
    },
    isDisposed: () => disposed,
  });

  disposed = true;
  const res = await svc.startRefresh('/tmp/fake-profile', { force: true });
  assert.equal(res.discarded, true);
  assert.equal(calls, 0);
});

test('复审回归 1：QuotaService.refreshAll 排队期间撤销认证（含缓存命中）或删除账号，不得返回旧额度或发起查询', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-arch-rereview-q-'));
  try {
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    const accB = store.add('Revoked In Queue');
    const accC = store.add('Removed In Queue');
    const accA = store.switchTo('default');

    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accA.id);
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accB.id);
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accC.id);

    const quotaCacheRoot = join(sandbox, 'qcache');
    const staleSnapshot = {
      rows: [{ group: 'gemini', period: 'fiveHours', remaining: 88, resetAt: '2026-12-09T00:00:00Z', resetPending: false }],
      updatedAt: new Date().toISOString(),
    };
    // 给 accB 写入在冷却期内的磁盘缓存，测试 force: false 时撤销认证不会误走缓存返回
    savePersistedQuota(accB.profileDir, staleSnapshot, quotaCacheRoot);

    const queriedProfiles = [];
    const svc = new QuotaService({
      manager: { profileDir: accA.profileDir, config: {} },
      accountStore: store,
      quotaCacheRoot,
      quotaFetcher: async ({ profileDir }) => {
        queriedProfiles.push(profileDir);
        if (profileDir === accA.profileDir) {
          // 模拟并发=1 排队期间：accB 认证被撤销，accC 被彻底删除
          store.setAuthMeta({ authenticated: false, tierName: '' }, accB.id);
          store.remove(accC.id);
        }
        return {
          rows: [{ group: 'gemini', period: 'fiveHours', remaining: 95, resetAt: '2026-12-09T00:00:00Z', resetPending: false }],
          updatedAt: new Date().toISOString(),
        };
      },
    });

    const summary = await svc.refreshAll({ force: false, concurrency: 1 });
    assert.deepEqual(queriedProfiles, [accA.profileDir]);
    assert.equal(summary.refreshedCount, 1);
    assert.equal(summary.failedCount, 0);
    assert.equal(summary.skippedCount, 2);

    const resB = summary.results.find((r) => r.accountId === accB.id);
    const resC = summary.results.find((r) => r.accountId === accC.id);
    assert.equal(resB?.ok, false);
    assert.equal(resB?.skipped, true);
    assert.equal(resB?.reason, 'unauthenticated');
    assert.equal(resB?.quota, undefined);

    assert.equal(resC?.ok, false);
    assert.equal(resC?.skipped, true);
    assert.equal(resC?.reason, 'removed');
    assert.equal(resC?.quota, undefined);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('复审回归 2：认证失效后 LlmAdapter 不再返回内存旧模型，invalidateProfileModels 与 _loadCatalog 双重防护', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-arch-rereview-auth-'));
  try {
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    const acc = store.getActive();
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, acc.id);

    let loginAuth = true;
    let catalogShouldFail = false;
    const fakeManager = {
      profileDir: acc.profileDir,
      config: {},
      getLoginState: () => ({ inProgress: false, authenticated: loginAuth, message: '', error: '' }),
      fetchCatalog: async () => {
        if (catalogShouldFail) throw new Error('Authentication required');
        return {
          models: [{ modelId: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
          configOptions: [],
        };
      },
      resetStreamClient() {},
    };

    const adapter = new AntigravityLlmAdapter(fakeManager, { accountStore: store });
    const initial = await adapter.listModels('antigravity-acp');
    assert.ok(initial.some((m) => m.id === 'gemini-3-pro'));

    // 场景 A：直接撤销 store 认证且底层登录态失效，即使未手动调用 clearModels，listModels 也不得返回内存旧模型
    loginAuth = false;
    catalogShouldFail = true;
    store.setAuthMeta({ authenticated: false, tierName: '' }, acc.id);
    const afterRevoke = await adapter.listModels('antigravity-acp');
    assert.deepEqual(afterRevoke, []);

    // 场景 B：通过 invalidateProfileModels 显式清除指定账号内存目录
    adapter.modelsByProfile.set(acc.profileDir, initial);
    adapter.cachedModels = initial;
    adapter.invalidateProfileModels(acc.profileDir);
    assert.equal(adapter.modelsByProfile.has(acc.profileDir), false);
    assert.equal(adapter.cachedModels, undefined);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('复审回归 3：loadFeatures 中途初始化失败按逆序回滚已装载 Feature，不残留部分状态', () => {
  const app = new AppContainer();
  const events = [];

  const featureA = {
    id: 'feature-a',
    setup() {
      events.push('setup:a');
      return () => events.push('dispose:a');
    },
  };
  const featureB = {
    id: 'feature-b',
    setup() {
      events.push('setup:b');
      return { dispose: () => events.push('dispose:b') };
    },
  };
  const featureBroken = {
    id: 'feature-broken',
    setup() {
      events.push('setup:broken');
      throw new Error('feature init boom');
    },
  };

  assert.throws(
    () => loadFeatures([featureA, featureB, featureBroken], app, {}),
    /feature init boom/u,
  );
  // 已装载的 B、A 必须按逆序立即回滚
  assert.deepEqual(events, ['setup:a', 'setup:b', 'setup:broken', 'dispose:b', 'dispose:a']);

  // 后续 app.dispose() 不得重复执行已回滚的 disposer
  app.dispose();
  assert.deepEqual(events, ['setup:a', 'setup:b', 'setup:broken', 'dispose:b', 'dispose:a']);
});

test('复审回归 4：目录查询在认证失效前启动、失效后才完成时，迟到结果不得写回内存与账号索引', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-arch-rereview-inflight-'));
  try {
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    const acc = store.getActive();
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, acc.id);

    let resolveFetch;
    const fakeManager = {
      profileDir: acc.profileDir,
      config: {},
      getLoginState: () => ({ inProgress: false, authenticated: true, message: '', error: '' }),
      fetchCatalog: () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
      resetStreamClient() {},
    };

    const adapter = new AntigravityLlmAdapter(fakeManager, { accountStore: store });
    const pendingList = adapter.listModels('antigravity-acp');
    // 查询飞行途中撤销认证并失效目录
    store.setAuthMeta({ authenticated: false, tierName: '' }, acc.id);
    adapter.invalidateProfileModels(acc.profileDir);

    // 迟到的 fetchCatalog 返回旧模型
    resolveFetch({
      models: [{ modelId: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
      configOptions: [],
    });
    const result = await pendingList;
    assert.deepEqual(result, []);
    assert.equal(adapter.modelsByProfile.has(acc.profileDir), false);
    assert.equal(adapter.cachedModels, undefined);
    assert.equal(store.getCachedCatalog(acc.id), undefined);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('复审回归 5：账号存储标记失效但 manager 仍残留 authenticated=true 时不得返回旧模型；自动切号备用账号失效触发 onAuthInvalidated', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-arch-rereview-stale-mgr-'));
  try {
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    const accBackup = store.add('Backup');
    const accMain = store.switchTo('default');
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accMain.id);
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accBackup.id);
    store.setAutoFailoverEnabled(true);

    // 场景 A：store 已标记主账号失效，但 manager.getLoginState().authenticated 仍残留 true
    const staleMgr = {
      profileDir: accMain.profileDir,
      config: {},
      getLoginState: () => ({ inProgress: false, authenticated: true, message: '', error: '' }),
      fetchCatalog: async () => ({
        models: [{ modelId: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
        configOptions: [],
      }),
      resetStreamClient() {},
    };
    const adapter = new AntigravityLlmAdapter(staleMgr, { accountStore: store });
    const loaded = await adapter.listModels('antigravity-acp');
    assert.ok(loaded.some((m) => m.id === 'gemini-3-pro'));

    store.setAuthMeta({ authenticated: false, tierName: '' }, accMain.id);
    // 即使 manager.getLoginState().authenticated 仍是 true，listModels 也不得返回内存旧模型
    const afterStoreRevoke = await adapter.listModels('antigravity-acp');
    assert.deepEqual(afterStoreRevoke, []);
    assert.equal(adapter.modelsByProfile.has(accMain.profileDir), false);

    // 场景 B：自动切号过程中备用账号报认证错误，应清理其内存模型并触发 onAuthInvalidated
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accMain.id);
    const invalidatedEvents = [];
    const failoverMgr = {
      profileDir: accMain.profileDir,
      config: {},
      getLoginState: () => ({ inProgress: false, authenticated: true, message: '', error: '' }),
      setProfileDir(dir) {
        this.profileDir = dir;
      },
      async *streamTurn() {
        if (this.profileDir === accMain.profileDir) {
          throw new Error('429 RESOURCE_EXHAUSTED');
        }
        throw new Error('Authentication required: token expired');
      },
      resetStreamClient() {},
    };
    const adapter2 = new AntigravityLlmAdapter(failoverMgr, {
      accountStore: store,
      onAuthInvalidated: (payload) => invalidatedEvents.push(payload),
    });
    // 预先在内存中给备用账号塞入旧模型目录
    adapter2.modelsByProfile.set(accBackup.profileDir, [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }]);

    await assert.rejects(async () => {
      for await (const _chunk of adapter2.stream({
        model: 'gemini-3-pro',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // consume
      }
    });

    assert.equal(adapter2.modelsByProfile.has(accBackup.profileDir), false);
    assert.equal(invalidatedEvents.length, 1);
    assert.equal(invalidatedEvents[0].accountId, accBackup.id);
    assert.equal(invalidatedEvents[0].profileDir, accBackup.profileDir);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('架构回归 6：AccountCoordinator 统一手动切号、新增、删号与自动切号并完整发射 ACCOUNT_SWITCHED 事件', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-arch-coordinator-'));
  try {
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    const bus = new EventBus();
    const switchedEvents = [];
    bus.on(EVENTS.ACCOUNT_SWITCHED, (payload) => switchedEvents.push(payload));

    const calls = [];
    const failoverState = { last: { fromId: 'old', toId: 'x' } };
    const coordinator = new AccountCoordinator({
      accountStore: store,
      manager: { setProfileDir: (p) => calls.push(`profile:${p}`) },
      adapter: { syncProfile: () => calls.push('syncProfile') },
      quotaService: { clearCache: (reload) => calls.push(`clearQuota:${reload}`) },
      failoverState,
      events: bus,
      notifyAdapterUpdated: () => calls.push('notifyAdapter'),
      warmAccountInBackground: () => calls.push('warmBg'),
    });

    const added = coordinator.addAccount('Work');
    assert.equal(failoverState.last, null);
    assert.equal(switchedEvents.at(-1)?.reason, 'add');
    assert.equal(switchedEvents.at(-1)?.toAccount?.id, added.id);
    assert.ok(!calls.includes('warmBg'));

    coordinator.switchAccount('default', { reason: 'manual' });
    assert.equal(switchedEvents.at(-1)?.reason, 'manual');
    assert.equal(switchedEvents.at(-1)?.toAccount?.id, 'default');
    assert.ok(calls.includes('warmBg'));

    const failoverMeta = { fromId: 'default', toId: added.id, at: new Date().toISOString() };
    coordinator.switchAccount(added.id, { reason: 'auto-failover', failoverMeta });
    assert.equal(switchedEvents.at(-1)?.reason, 'auto-failover');
    assert.deepEqual(failoverState.last, failoverMeta);

    const activeAfterRemove = store.remove(added.id);
    coordinator.activateAfterRemoval(activeAfterRemove, { removedAccount: added });
    assert.equal(switchedEvents.at(-1)?.reason, 'remove');
    assert.equal(switchedEvents.at(-1)?.toAccount?.id, 'default');
    assert.equal(failoverState.last, null);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('架构回归 7：前端打包器隔离模块，发布包仅包含运行文件与截图清单', () => {
  const bundle = buildClientBundle();
  for (const modName of CLIENT_MODULES) {
    assert.ok(
      bundle.includes(`__modules[${JSON.stringify(modName)}] = (exports, __localRequire, __host) => {`),
      `模块 ${modName} 必须封装在独立函数作用域中`,
    );
  }
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.includes('screenshots.json'));
  assert.ok(!pkg.files.includes('src'));
  assert.ok(!pkg.files.includes('scripts'));
});
