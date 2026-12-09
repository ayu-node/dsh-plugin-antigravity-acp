import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { buildStatusSnapshot, registerAntigravityHttpApi } from '../lib/http-api.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';

const testRoot = resolve(tmpdir());
function fixture(prefix) {
  const root = mkdtempSync(join(testRoot, prefix));
  assert.equal(dirname(resolve(root)).toLowerCase(), testRoot.toLowerCase());
  return root;
}
function clean(root) {
  assert.ok(resolve(root).toLowerCase().startsWith((testRoot + sep).toLowerCase()));
  rmSync(root, { recursive: true, force: true });
}

test('stale disk authentication is not presented as verified after both writes fail and restart', async () => {
  const root = fixture('auth-fail-closed-');
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' });
    const mainBlocker = join(root, 'main-blocker');
    const recoveryBlocker = join(root, 'recovery-blocker');
    mkdirSync(mainBlocker);
    mkdirSync(recoveryBlocker);
    store.storePath = mainBlocker;
    store.recoveryPath = recoveryBlocker;
    store.setAuthMeta({ authenticated: false, tierName: '' });
    assert.equal(store.getPersistenceStatus().durable, false);

    const restarted = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    assert.equal(restarted.getAuthMeta().authenticated, true); // the stale disk hint remains
    const manager = {
      config: {}, profileDir: restarted.getActive().profileDir,
      getLoginState: () => ({ authenticated: false, inProgress: false, error: '' }),
      getRuntimeStats: () => ({ streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0 }),
    };
    const adapter = { cachedModels: [{ id: 'cached-model', name: 'Cached' }],
      listModels: async () => [{ id: 'cached-model', name: 'Cached' }] };
    const snap = await buildStatusSnapshot(manager, adapter, { accountStore: restarted, skipModelProbe: true });
    assert.equal(snap.auth.authenticated, false);
    assert.equal(snap.auth.verificationPending, true);

    const handlers = new Map();
    registerAntigravityHttpApi({
      connection: { fetch: { register(spec) { handlers.set(spec.path, spec.fetch); return () => {}; } } },
      effect(fn) { fn(); },
    }, manager, adapter, () => {}, restarted, null, { quotaCacheRoot: join(root, 'quota-home') });
    const usage = await (await handlers.get('/api/antigravity-acp/usage')()).json();
    assert.equal(usage.authenticated, false);
    assert.equal(usage.authVerificationPending, true);

    restarted.setAuthMeta({ authenticated: true }); // current-process official confirmation
    const confirmed = await buildStatusSnapshot(manager, adapter, { accountStore: restarted, skipModelProbe: true });
    assert.equal(confirmed.auth.authenticated, true);
    assert.equal(confirmed.auth.verificationPending, false);
    restarted.setAuthMeta({ authenticated: false }); // a later ACP rejection overrides cached models
    const rejected = await buildStatusSnapshot(manager, adapter, { accountStore: restarted, skipModelProbe: true });
    assert.equal(rejected.auth.authenticated, false);
    assert.equal(rejected.auth.verificationPending, false);
  } finally { clean(root); }
});

test('pending profile cleanup keeps retrying while locked and completes after release', async () => {
  const root = fixture('cleanup-worker-');
  let stop = () => {};
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    stop = store.startPendingCleanup({ minDelayMs: 10, maxDelayMs: 20 });
    const account = store.add('temporary');
    store._removeProfileDir = () => { throw new Error('locked'); };
    assert.equal(store.remove(account.id).cleanupPending, true);
    const pendingPath = store.state.pendingDeletions[0].path;
    let attempts = 0;
    store._removePendingDir = async (path) => {
      attempts++;
      if (attempts < 3) throw new Error('still locked');
      rmSync(path, { recursive: true, force: true });
    };
    for (let i = 0; i < 50 && store.state.pendingDeletions.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(attempts >= 3);
    assert.equal(store.state.pendingDeletions.length, 0);
    assert.equal(existsSync(pendingPath), false);
  } finally { stop(); clean(root); }
});

test('a transient ACP catalog failure is retried after the backoff while disk auth is pending', async () => {
  let attempts = 0;
  const profileDir = 'pending-auth-profile';
  const adapter = new AntigravityLlmAdapter({
    profileDir,
    async fetchCatalog() {
      attempts++;
      if (attempts === 1) throw new Error('temporary network outage');
      return { models: [{ id: 'live-model', name: 'Live' }] };
    },
  }, {
    accountStore: {
      getCachedCatalog: () => ({ models: [{ id: 'cached-model', name: 'Cached' }] }),
      getAuthMeta: () => ({ authenticated: true }),
      setCachedCatalog: () => {},
    },
  });
  try {
    assert.equal((await adapter.listModels('antigravity-acp'))[0].id, 'cached-model');
    for (let i = 0; i < 20 && attempts < 1; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(attempts, 1);
    for (let i = 0; i < 20 && adapter.revalidatedProfiles.has(profileDir); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(adapter.revalidatedProfiles.has(profileDir), false);
    adapter.negativeCacheUntil = 0; // simulate the 10-second retry window expiring
    assert.equal((await adapter.listModels('antigravity-acp'))[0].id, 'cached-model');
    for (let i = 0; i < 20 && attempts < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(attempts, 2);
  } finally { adapter.dispose(); }
});

test('status uses the latest ACP authentication event received during model probing', async () => {
  const root = fixture('auth-race-');
  let store;
  try {
    store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    const manager = {
      config: { binaryPath: process.execPath }, profileDir: store.getActive().profileDir,
      getLoginState: () => ({ authenticated: false, inProgress: false, error: '' }),
      getRuntimeStats: () => ({ streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0 }),
    };
    const adapter = { cachedModels: [], listModels: async () => {
      store.setAuthMeta({ authenticated: true });
      return [{ id: 'live-model', name: 'Live' }];
    } };
    const confirmed = await buildStatusSnapshot(manager, adapter, { accountStore: store });
    assert.equal(confirmed.auth.authenticated, true);
    assert.equal(confirmed.auth.verificationPending, false);
    adapter.listModels = async () => {
      store.setAuthMeta({ authenticated: false });
      return [{ id: 'cached-model', name: 'Cached' }];
    };
    const rejected = await buildStatusSnapshot(manager, adapter, { accountStore: store });
    assert.equal(rejected.auth.authenticated, false);
    assert.equal(rejected.auth.verificationPending, false);
  } finally { store?.dispose?.(); clean(root); }
});
