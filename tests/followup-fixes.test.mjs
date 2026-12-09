import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { registerAntigravityHttpApi } from '../lib/http-api.js';
import { queryAgyQuota } from '../lib/quota.js';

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

test('auth metadata and catalog survive an account-index write failure and restart', () => {
  const root = fixture('auth-recovery-');
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' });
    store.setCachedCatalog({ models: [{ id: 'old' }] });
    const blocker = join(root, 'blocked-index');
    mkdirSync(blocker);
    store.storePath = blocker;
    store.setCachedCatalog({ models: [{ id: 'new' }] });
    store.setAuthMeta({ authenticated: false, tierName: '' });
    const reloaded = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    assert.equal(reloaded.getAuthMeta().authenticated, false);
    assert.equal(reloaded.getCachedCatalog(), undefined);
    assert.equal(reloaded.getPersistenceStatus().durable, true);
    reloaded.setAuthMeta({ authenticated: true, tierName: 'Pro' });
    assert.equal(new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') })
      .getAuthMeta().authenticated, true);
  } finally { clean(root); }
});

test('double persistence failure is observable and an unchanged auth update retries it', () => {
  const root = fixture('auth-double-fail-');
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    store.setAuthMeta({ authenticated: true });
    const mainPath = store.storePath;
    const recoveryPath = store.recoveryPath;
    const mainBlocker = join(root, 'main-blocker');
    const recoveryBlocker = join(root, 'recovery-blocker');
    mkdirSync(mainBlocker);
    mkdirSync(recoveryBlocker);
    store.storePath = mainBlocker;
    store.recoveryPath = recoveryBlocker;
    store.setAuthMeta({ authenticated: false });
    assert.equal(store.getPersistenceStatus().durable, false);
    store.storePath = mainPath;
    store.recoveryPath = recoveryPath;
    store.setAuthMeta({ authenticated: false });
    assert.equal(store.getPersistenceStatus().durable, true);
    assert.equal(new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') })
      .getAuthMeta().authenticated, false);
  } finally { clean(root); }
});

test('partially deleted profile remains a pending cleanup and is retried after restart', async () => {
  const root = fixture('partial-delete-');
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    const account = store.add('temporary');
    writeFileSync(join(account.profileDir, 'first.txt'), 'first');
    writeFileSync(join(account.profileDir, 'second.txt'), 'second');
    store._removeProfileDir = (dir) => {
      rmSync(join(dir, 'first.txt'));
      throw new Error('locked second file');
    };
    const removal = store.remove(account.id);
    assert.equal(removal.cleanupPending, true);
    assert.equal(store.list().accounts.some((a) => a.id === account.id), false);
    assert.equal(existsSync(account.profileDir), false);
    assert.equal(store.state.pendingDeletions.length, 1);
    const pending = store.state.pendingDeletions[0].path;
    assert.deepEqual(readdirSync(pending), ['second.txt']);
    const reloaded = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    assert.equal(reloaded.state.pendingDeletions.length, 1);
    await reloaded.retryPendingDeletions();
    assert.equal(existsSync(pending), false);
    assert.equal(reloaded.state.pendingDeletions.length, 0);
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'keep');
    reloaded.state.pendingDeletions.push({ id: account.id, nonce: '00000000-0000-0000-0000-000000000000', path: outside });
    assert.deepEqual(await reloaded.retryPendingDeletions(), { cleaned: 0, failed: 1 });
    assert.equal(existsSync(outside), true);
  } finally { clean(root); }
});

test('account removal with pending cleanup still switches the running manager to the surviving account', async () => {
  const root = fixture('pending-removal-route-');
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'default') });
    const removed = store.add('temporary');
    store._removeProfileDir = () => { throw new Error('locked'); };
    const manager = {
      profileDir: removed.profileDir, config: {},
      getLoginState: () => ({ authenticated: false, inProgress: false }),
      getRuntimeStats: () => ({ streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0 }),
      setProfileDir(path) { this.profileDir = path; }, disposeProfile() {},
    };
    const adapter = { cachedModels: [], syncProfile() {}, modelsByProfile: new Map() };
    const routes = new Map();
    registerAntigravityHttpApi({
      connection: { fetch: { register(spec) { routes.set(spec.path, spec.fetch); return () => {}; } } },
      effect(fn) { fn(); },
    }, manager, adapter, () => {}, store, null,
    { quotaCacheRoot: join(root, 'quota-home'), quotaSandboxCleaner: () => {} });
    const response = await routes.get('/api/antigravity-acp/accounts/remove')(
      new Request('http://127.0.0.1/api/antigravity-acp/accounts/remove',
        { method: 'POST', body: JSON.stringify({ accountId: removed.id }) }));
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.cleanupPending, true);
    assert.equal(body.pendingCleanupCount, 1);
    assert.equal(store.getActive().id, 'default');
    assert.equal(manager.profileDir, store.getActive().profileDir);
  } finally { clean(root); }
});

test('CLI retry uses the remaining total timeout instead of restarting the full timeout', async () => {
  const timeouts = [];
  await assert.rejects(() => queryAgyQuota({
    binaryPath: process.execPath, timeoutMs: 500, retries: 1,
    execFileImpl: async (_file, _args, options) => {
      timeouts.push(options.timeout);
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { stdout: '', stderr: '' };
    },
  }), /未返回额度数据/);
  assert.equal(timeouts.length, 2);
  assert.ok(timeouts[1] < timeouts[0]);
});
