import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { AntigravitySessionManager } from '../lib/acp-client.js';
import { buildStatusSnapshot, registerAntigravityHttpApi } from '../lib/http-api.js';
import { AntigravityLlmAdapter, pickFailoverAccount } from '../lib/llm-adapter.js';

const testRoot = resolve(tmpdir());
function fixture(prefix) {
  const root = mkdtempSync(join(testRoot, prefix));
  assert.ok(resolve(root).toLowerCase().startsWith((resolve(testRoot) + sep).toLowerCase()));
  return root;
}
function clean(root) {
  assert.ok(resolve(root).toLowerCase().startsWith((resolve(testRoot) + sep).toLowerCase()));
  rmSync(root, { recursive: true, force: true });
}

test('an old instance cannot overwrite an account added by a newer instance on dispose', () => {
  const root = fixture('stale-index-');
  try {
    const options = { baseDir: root, defaultProfileDir: join(root, 'profile') };
    const old = new AntigravityAccountStore(options);
    old.recordUsage({ inputTokens: 7, outputTokens: 3 });
    const newer = new AntigravityAccountStore(options);
    const added = newer.add('newer account');
    old.dispose();
    assert.equal(new AntigravityAccountStore(options).list().accounts.some((a) => a.id === added.id), true);
    assert.match(old.getPersistenceStatus().error, /另一个插件实例/);
    assert.equal(old.getPersistenceStatus().durable, false);
  } finally { clean(root); }
});

test('an old debounced write cannot overwrite a newer disk revision', async () => {
  const root = fixture('stale-async-');
  try {
    const options = { baseDir: root, defaultProfileDir: join(root, 'profile') };
    const old = new AntigravityAccountStore(options);
    old.recordUsage({ inputTokens: 2 });
    const newer = new AntigravityAccountStore(options);
    const added = newer.add('newer account');
    // Wait for the debounced write AND its asynchronous filesystem work on busy runners.
    const deadline = performance.now() + 5000;
    while (old.getPersistenceStatus().pendingWrite && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(old.getPersistenceStatus().pendingWrite, false, 'stale write did not settle');
    assert.equal(new AntigravityAccountStore(options).list().accounts.some((a) => a.id === added.id), true);
    assert.match(old.getPersistenceStatus().error, /另一个插件实例/);
    old.dispose();
  } finally { clean(root); }
});

test('pending usage is reported until the snapshot reaches disk', () => {
  const root = fixture('pending-usage-');
  try {
    const options = { baseDir: root, defaultProfileDir: join(root, 'profile') };
    const store = new AntigravityAccountStore(options);
    store.recordUsage({ inputTokens: 5 });
    assert.deepEqual(store.getPersistenceStatus(), { durable: false, pendingWrite: true, error: '' });
    store.flush();
    assert.deepEqual(store.getPersistenceStatus(), { durable: true, pendingWrite: false, error: '' });
    assert.equal(new AntigravityAccountStore(options).getUsage().total.inputTokens, 5);
  } finally { clean(root); }
});

test('ACP authentication rejection clears manager and both HTTP authentication flags', async () => {
  const root = fixture('auth-reject-');
  try {
    const profileDir = join(root, 'profile');
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: profileDir });
    store.setAuthMeta({ authenticated: true });
    const manager = new AntigravitySessionManager({
      profileDir, disablePrewarm: true,
      onAuthMetaChange: (meta) => store.setAuthMeta(meta),
    });
    manager.loginState.authenticated = true;
    manager.ensureStreamClient = async () => ({ newSession: async () => { throw new Error('not logged in'); } });
    await assert.rejects(() => manager.fetchCatalog({ cwd: root }), /not logged in/);
    assert.equal(manager.getLoginState().authenticated, false);
    assert.equal(store.getAuthMeta().authenticated, false);
    const adapter = { cachedModels: [{ id: 'previous-model', name: 'Previous' }] };
    const status = await buildStatusSnapshot(manager, adapter, { accountStore: store, skipModelProbe: true });
    assert.equal(status.auth.authenticated, false);
    const handlers = new Map();
    registerAntigravityHttpApi({
      connection: { fetch: { register(spec) { handlers.set(spec.path, spec.fetch); return () => {}; } } },
      effect(fn) { fn(); },
    }, manager, adapter, () => {}, store, null, { quotaCacheRoot: join(root, 'quota') });
    const usage = await (await handlers.get('/api/antigravity-acp/usage')()).json();
    assert.equal(usage.authenticated, false);
    manager.dispose();
  } finally { clean(root); }
});

test('an invalid CLI file is version-unknown and does not trigger a model probe', async () => {
  const root = fixture('invalid-cli-');
  try {
    const fakeExe = join(root, 'broken-agy.exe');
    writeFileSync(fakeExe, 'not an executable');
    let modelProbes = 0;
    const manager = {
      config: { binaryPath: fakeExe }, profileDir: join(root, 'profile'),
      getLoginState: () => ({ authenticated: false, inProgress: false, error: '' }),
      getRuntimeStats: () => ({ streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0 }),
    };
    const snap = await buildStatusSnapshot(manager, { listModels: async () => { modelProbes++; return []; } });
    assert.equal(snap.cli.available, true);
    assert.equal(snap.cli.compatible, false);
    assert.equal(snap.cli.versionStatus, 'unknown');
    assert.equal(modelProbes, 0);
  } finally { clean(root); }
});

test('an unverified backup remains eligible after restart, but its ACP auth rejection advances to the next backup', async () => {
  const root = fixture('failed-backup-');
  try {
    const options = { baseDir: root, defaultProfileDir: join(root, 'profile') };
    const initial = new AntigravityAccountStore(options);
    initial.setAuthMeta({ authenticated: true }, 'default');
    const invalid = initial.add('expired backup');
    initial.setAuthMeta({ authenticated: true }, invalid.id);
    const valid = initial.add('valid backup');
    initial.setAuthMeta({ authenticated: true }, valid.id);
    initial.switchTo('default');
    initial.setAutoFailoverEnabled(true);
    initial.dispose();

    const store = new AntigravityAccountStore(options);
    assert.equal(store.isAuthVerified(invalid.id), false);
    assert.equal(pickFailoverAccount({
      accountStore: store, currentAccountId: 'default', triedAccountIds: new Set(['default']),
      model: 'gemini-4-carbon',
    })?.id, invalid.id);
    const manager = {
      profileDir: options.defaultProfileDir,
      setProfileDir(path) { this.profileDir = path; },
      matchWarmSession: () => undefined,
      peekPrewarmedToolTag: () => undefined,
      async *streamTurn() {
        if (this.profileDir === options.defaultProfileDir) throw new Error('429 RESOURCE_EXHAUSTED');
        if (this.profileDir === invalid.profileDir) throw new Error('not logged in');
        yield { kind: 'text', text: 'ok' };
      },
    };
    const switched = [];
    const adapter = new AntigravityLlmAdapter(manager, {
      accountStore: store,
      onAutoFailover: (next) => {
        switched.push(next.id);
        store.switchTo(next.id);
        manager.setProfileDir(next.profileDir);
        adapter.syncProfile();
      },
    });
    let response = '';
    for await (const event of adapter.stream({
      model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }],
    })) {
      if (event.type === 'text-delta') response += event.text;
    }
    assert.equal(response, 'ok');
    assert.deepEqual(switched, [invalid.id, valid.id]);
    assert.equal(store.getAuthMeta(invalid.id).authenticated, false);
    assert.equal(store.getActive().id, valid.id);
    adapter.dispose();
  } finally { clean(root); }
});
