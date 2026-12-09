import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { AntigravitySessionManager, formatFriendlyAcpError } from '../lib/acp-client.js';
import { buildStatusSnapshot, registerAntigravityHttpApi } from '../lib/http-api.js';
import { loadPersistedQuota, savePersistedQuota } from '../lib/quota.js';

const testRoot = dirname(fileURLToPath(import.meta.url));
function fixture(prefix) {
  const root = mkdtempSync(join(testRoot, prefix));
  assert.ok(resolve(root).toLowerCase().startsWith((resolve(testRoot) + sep).toLowerCase()));
  return root;
}
function clean(root) {
  assert.ok(resolve(root).toLowerCase().startsWith((resolve(testRoot) + sep).toLowerCase()));
  rmSync(root, { recursive: true, force: true });
}
function routesFor(manager, store, root, quotaFetcher) {
  const handlers = new Map();
  registerAntigravityHttpApi({
    connection: { fetch: { register(spec) { handlers.set(spec.path, spec.fetch); return () => {}; } } },
    effect(fn) { fn(); },
  }, manager, { cachedModels: [] }, () => {}, store, null, {
    quotaCacheRoot: join(root, 'quota-home'), quotaFetcher,
  });
  const get = async (path) => (await handlers.get(path.split('?')[0])({ url: `http://127.0.0.1${path}` })).json();
  const post = async (path, body = {}) => (await handlers.get(path)(new Request(`http://127.0.0.1${path}`, {
    method: 'POST', body: JSON.stringify(body),
  }))).json();
  return { get, post };
}

test('generic ACP server and OAuth network failures preserve authentication', async () => {
  const root = fixture('generic-acp-error-');
  try {
    const profileDir = join(root, 'profile');
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: profileDir });
    store.setAuthMeta({ authenticated: true });
    const manager = new AntigravitySessionManager({ profileDir, disablePrewarm: true,
      onAuthMetaChange: (meta) => store.setAuthMeta(meta) });
    manager.loginState.authenticated = true;
    for (const detail of ['Internal server error', 'OAuth network timeout']) {
      const formatted = formatFriendlyAcpError(-32000, detail);
      assert.doesNotMatch(formatted, /未登录或授权已过期/);
      manager.ensureStreamClient = async () => ({ newSession: async () => { throw new Error(formatted); } });
      await assert.rejects(() => manager.fetchCatalog({ cwd: root }));
      assert.equal(store.getAuthMeta().authenticated, true);
      assert.equal(manager.getLoginState().authenticated, true);
    }
    manager.ensureStreamClient = async () => ({ newSession: async () => {
      throw new Error(formatFriendlyAcpError(-32000, 'invalid_grant'));
    } });
    await assert.rejects(() => manager.fetchCatalog({ cwd: root }));
    assert.equal(store.getAuthMeta().authenticated, false);
    assert.equal(manager.getLoginState().authenticated, false);
    manager.dispose();
  } finally { clean(root); }
});

test('refresh-all skips an explicitly signed-out active account despite stale manager login state', async () => {
  const root = fixture('refresh-all-auth-');
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    store.setAuthMeta({ authenticated: true });
    store.setAuthMeta({ authenticated: false });
    let fetches = 0;
    const manager = { profileDir: store.getActive().profileDir, config: {},
      getLoginState: () => ({ authenticated: true }) };
    const routes = routesFor(manager, store, root, async () => { fetches++; return { rows: [], updatedAt: '' }; });
    const result = await routes.post('/api/antigravity-acp/quota/refresh-all', { force: true });
    assert.equal(result.refreshedCount, 0);
    assert.equal(result.skippedCount, 1);
    assert.equal(fetches, 0);
  } finally { clean(root); }
});

test('explicit authentication rejection masks cached quota but preserves it for a later valid login', async () => {
  const root = fixture('rejected-quota-');
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    const profileDir = store.getActive().profileDir;
    const cacheRoot = join(root, 'quota-home');
    store.setAuthMeta({ authenticated: true });
    savePersistedQuota(profileDir, {
      rows: [{ group: 'gemini', period: 'fiveHours', remaining: 77 }],
      updatedAt: new Date().toISOString(), source: 'cli-live',
    }, cacheRoot);
    const manager = { profileDir, config: { binaryPath: join(root, 'missing.exe') },
      getLoginState: () => ({ authenticated: true, inProgress: false, error: '' }),
      getRuntimeStats: () => ({}) };
    let fetches = 0;
    const routes = routesFor(manager, store, root, async () => { fetches++; return { rows: [], updatedAt: '' }; });
    store.setAuthMeta({ authenticated: false });
    const status = await buildStatusSnapshot(manager, { cachedModels: [] }, {
      accountStore: store, skipModelProbe: true, quota: loadPersistedQuota(profileDir, cacheRoot),
    });
    const usage = await routes.get('/api/antigravity-acp/usage');
    const quota = await routes.get('/api/antigravity-acp/quota');
    assert.equal(status.auth.authenticated, false);
    assert.equal(status.quota, null);
    assert.equal(usage.authenticated, false);
    assert.equal(usage.quota, null);
    assert.equal(quota.authRequired, true);
    assert.equal(quota.quota, null);
    assert.equal(fetches, 0);
    assert.ok(loadPersistedQuota(profileDir, cacheRoot)?.rows?.length, 'historical cache should remain on disk');
    store.setAuthMeta({ authenticated: true });
    const restored = await routes.get('/api/antigravity-acp/quota');
    assert.equal(restored.quota?.rows?.[0]?.remaining, 77);
  } finally { clean(root); }
});

test('quota refresh result is discarded when authentication is revoked in flight', async () => {
  const root = fixture('quota-auth-race-');
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });
    store.setAuthMeta({ authenticated: true });
    let resolveQuota;
    const manager = { profileDir: store.getActive().profileDir, config: {},
      getLoginState: () => ({ authenticated: true }) };
    const routes = routesFor(manager, store, root, () => new Promise((resolve) => { resolveQuota = resolve; }));
    const inFlight = routes.get('/api/antigravity-acp/quota?force=1');
    for (let i = 0; i < 20 && !resolveQuota; i++) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(typeof resolveQuota, 'function');
    store.setAuthMeta({ authenticated: false });
    resolveQuota({ rows: [{ group: 'gemini', period: 'fiveHours', remaining: 50 }],
      updatedAt: new Date().toISOString() });
    const result = await inFlight;
    assert.equal(result.discarded, true);
    assert.equal(result.quota, null);
    assert.equal(loadPersistedQuota(store.getActive().profileDir, join(root, 'quota-home')), null);
  } finally { clean(root); }
});
