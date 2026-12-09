import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { invalidateAgyBinaryCache, probeAgyVersion } from '../lib/agy-binary.js';

const testRoot = resolve(dirname(fileURLToPath(import.meta.url)));
function fixture(prefix) {
  const root = mkdtempSync(join(testRoot, prefix));
  assert.equal(dirname(resolve(root)).toLowerCase(), testRoot.toLowerCase());
  return root;
}
function clean(root) {
  assert.ok(resolve(root).toLowerCase().startsWith((testRoot + sep).toLowerCase()));
  rmSync(root, { recursive: true, force: true });
}
const storeAt = (root) => new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'profile') });

test('stopped cleanup cannot overwrite accounts created by a new plugin instance', async () => {
  const root = fixture('review-cleanup-');
  let stop = () => {};
  try {
    const oldStore = storeAt(root);
    const doomed = oldStore.add('doomed');
    oldStore._removeProfileDir = () => { throw new Error('locked'); };
    assert.equal(oldStore.remove(doomed.id).cleanupPending, true);
    let entered;
    const enteredPromise = new Promise((resolve) => { entered = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    oldStore._removePendingDir = async (path) => {
      entered();
      await gate;
      rmSync(path, { recursive: true, force: true });
    };
    stop = oldStore.startPendingCleanup({ minDelayMs: 1, maxDelayMs: 1 });
    await Promise.race([enteredPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('cleanup never started')), 1000))]);
    stop();
    const newStore = storeAt(root);
    const added = newStore.add('new account');
    release();
    for (let i = 0; i < 30 && oldStore._cleanupRunning; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(storeAt(root).list().accounts.some((a) => a.id === added.id), true);
  } finally { stop(); clean(root); }
});

test('delayed usage save falls back to recovery and survives restart', async () => {
  const root = fixture('review-usage-recovery-');
  try {
    const store = storeAt(root);
    store.setAgyFastEnabled(true);
    const blocker = join(root, 'blocked-index');
    mkdirSync(blocker);
    store.storePath = blocker;
    store.recordUsage({ inputTokens: 7, outputTokens: 3 });
    for (let i = 0; i < 40 && !existsSync(store.recoveryPath); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(store.getPersistenceStatus().durable, true);
    assert.equal(storeAt(root).getUsage().today.requests, 1);
  } finally { clean(root); }
});

test('double async save failure is reported and retried after storage recovers', async () => {
  const root = fixture('review-usage-double-');
  try {
    const store = storeAt(root);
    store.setAgyFastEnabled(true);
    const realStorePath = store.storePath;
    const realRecoveryPath = store.recoveryPath;
    const blocker = join(root, 'blocked-index');
    const recoveryBlocker = join(root, 'blocked-recovery');
    mkdirSync(blocker);
    mkdirSync(recoveryBlocker);
    store.storePath = blocker;
    store.recoveryPath = recoveryBlocker;
    store._saveRetryDelayMs = 25;
    store.recordUsage({ inputTokens: 7, outputTokens: 3 });
    for (let i = 0; i < 40 && store.getPersistenceStatus().durable; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(store.getPersistenceStatus().durable, false);
    store.storePath = realStorePath;
    store.recoveryPath = realRecoveryPath;
    for (let i = 0; i < 40 && !store.getPersistenceStatus().durable; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(store.getPersistenceStatus().durable, true);
    assert.equal(storeAt(root).getUsage().today.requests, 1);
    store.dispose();
  } finally { clean(root); }
});

test('corrupt account index uses valid recovery or safe read-only state', () => {
  const root = fixture('review-corrupt-');
  try {
    const store = storeAt(root);
    store.setAuthMeta({ authenticated: true });
    const original = readFileSync(store.storePath, 'utf8');
    writeFileSync(store.recoveryPath, original);
    const corrupt = JSON.stringify({ accounts: [null], activeAccountId: 'default', persistRevision: 3 });
    writeFileSync(store.storePath, corrupt);
    assert.equal(storeAt(root).getAuthMeta().authenticated, true);
    writeFileSync(store.recoveryPath, corrupt);
    const safe = storeAt(root);
    assert.equal(safe.getPersistenceStatus().durable, false);
    safe.setAuthMeta({ authenticated: true });
    assert.match(safe.getPersistenceStatus().error, /只读安全状态/u);
    assert.equal(safe.getActive().id, 'default');
    assert.throws(() => safe.add('must not overwrite corrupt source'), /无法解析|损坏|corrupt/iu);
    safe.recordUsage({ inputTokens: 4, outputTokens: 2 });
    assert.equal(safe._saveTimer, undefined);
    assert.equal(readFileSync(store.storePath, 'utf8'), corrupt);
    assert.equal(readFileSync(store.recoveryPath, 'utf8'), corrupt);
  } finally { clean(root); }
});

test('usage signature changes when authentication verification state changes', () => {
  const source = readFileSync(join(testRoot, '..', 'lib', 'client.js'), 'utf8');
  let client;
  runInNewContext(source.replace('return { inject, apply };',
    'return { inject, apply, usageStatusSignature };'), {
    window: { __ModuleLoader__: { load: (spec) => {
      client = spec.factory((name) => name === 'react' ? { createElement: () => null } : {});
    } } },
  });
  const pending = { authenticated: false, accountId: 'default', authVerificationPending: true,
    accounts: [{ id: 'default', isActive: true, authenticated: false, authVerificationPending: true }] };
  const rejected = { ...pending, authVerificationPending: false,
    accounts: [{ ...pending.accounts[0], authVerificationPending: false }] };
  assert.notEqual(client.usageStatusSignature(pending), client.usageStatusSignature(rejected));
});

test('failed CLI version probe is negatively cached until explicit invalidation', async () => {
  const originalSpawn = childProcess.spawn;
  let starts = 0;
  childProcess.spawn = () => {
    starts++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    queueMicrotask(() => child.emit('error', new Error('synthetic launch failure')));
    return child;
  };
  syncBuiltinESMExports();
  const path = `missing-agy-${Date.now()}`;
  try {
    assert.equal(await probeAgyVersion(path), undefined);
    assert.equal(await probeAgyVersion(path), undefined);
    assert.equal(starts, 1);
    invalidateAgyBinaryCache();
    assert.equal(await probeAgyVersion(path), undefined);
    assert.equal(starts, 2);
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    invalidateAgyBinaryCache();
  }
});
