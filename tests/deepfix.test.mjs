import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { registerAntigravityHttpApi } from '../lib/http-api.js';
import { clearQuotaSandbox, loadPersistedQuota, quotaSandboxDir, savePersistedQuota } from '../lib/quota.js';

const fixtureBase = resolve(tmpdir());
function fixture(prefix) {
  const root = mkdtempSync(join(fixtureBase, prefix));
  assert.equal(dirname(resolve(root)).toLowerCase(), fixtureBase.toLowerCase());
  return root;
}
function clean(root) {
  assert.ok(resolve(root).toLowerCase().startsWith((fixtureBase + sep).toLowerCase()));
  rmSync(root, { recursive: true, force: true });
}
const rows = (remaining) => [
  ['gemini', 'fiveHours'], ['gemini', 'week'],
  ['claudeGpt', 'fiveHours'], ['claudeGpt', 'week'],
].map(([group, period]) => ({ group, period, remaining, resetAt: '', resetPending: true }));

function quotaHarness(root, quotaFetcher, initialQuota = {
  rows: rows(50), updatedAt: new Date(Date.now() - 300000).toISOString(),
}) {
  const profileDir = join(root, 'profile');
  const quotaCacheRoot = join(root, 'quota-home');
  savePersistedQuota(profileDir, initialQuota, quotaCacheRoot);
  assert.ok(loadPersistedQuota(profileDir, quotaCacheRoot));
  const handlers = new Map();
  registerAntigravityHttpApi({
    connection: { fetch: { register(spec) { handlers.set(spec.path, spec.fetch); return () => {}; } } },
    effect(fn) { fn(); },
  }, { profileDir, config: {}, getLoginState: () => ({ authenticated: false }) },
  {}, () => {}, undefined, undefined, { quotaFetcher, quotaCacheRoot });
  return handlers.get('/api/antigravity-acp/quota');
}
async function getQuota(handler, query = '') {
  return (await handler({ url: `http://127.0.0.1/api/antigravity-acp/quota${query}` })).json();
}

test('force request upgrades a concurrent non-forced refresh and older result cannot overwrite it', async () => {
  const root = fixture('force-race-');
  try {
    const calls = [];
    const releases = new Map();
    const handler = quotaHarness(root, ({ force }) => new Promise((resolve) => {
      calls.push(force);
      releases.set(force, () => resolve({ rows: rows(force ? 90 : 50), updatedAt: new Date().toISOString() }));
    }));
    const stale = await getQuota(handler);
    assert.equal(stale.stale, true);
    assert.deepEqual(calls, [false]);
    const forcedPromise = getQuota(handler, '?force=1');
    await Promise.resolve();
    assert.deepEqual(calls, [false]);
    releases.get(false)();
    await new Promise(setImmediate);
    assert.deepEqual(calls, [false, true]);
    releases.get(true)();
    const forced = await forcedPromise;
    assert.equal(forced.quota.rows[0].remaining, 90);
    await new Promise(setImmediate);
    const current = await getQuota(handler);
    assert.equal(current.quota.rows[0].remaining, 90);
  } finally { clean(root); }
});

test('SWR follow request awaits its background result without starting a forced query', async () => {
  const root = fixture('swr-follow-');
  try {
    const calls = [];
    let release;
    const handler = quotaHarness(root, ({ force }) => new Promise((resolve) => {
      calls.push(force);
      release = () => resolve({ rows: rows(70), updatedAt: new Date().toISOString() });
    }));
    const stale = await getQuota(handler);
    assert.equal(stale.refreshing, true);
    const followPromise = getQuota(handler, '?follow=1');
    await Promise.resolve();
    release();
    const follow = await followPromise;
    assert.equal(follow.quota.rows[0].remaining, 70);
    assert.equal(follow.refreshing, false);
    assert.deepEqual(calls, [false]);
  } finally { clean(root); }
});

test('SWR front end follows background work without upgrading to force=1', async () => {
  const original = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  const source = original.replace('return { inject, apply };',
    'return { inject, apply, reviewPanel: AntigravitySettingsPanel, formatQuotaFreshness };');
  const effects = [];
  const timers = [];
  const requests = [];
  const quota = { rows: rows(50), updatedAt: new Date().toISOString() };
  const react = { Fragment: 'fragment', createElement: () => null,
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useRef: (value) => ({ current: value }), useCallback: (fn) => fn,
    useEffect: (fn) => effects.push(fn), useMemo: (fn) => fn() };
  let client;
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: (spec) => { client = spec.factory((name) => name === 'react' ? react : {}); } } },
    fetch: async (path) => {
      requests.push(path);
      const body = path.includes('/status')
        ? { ok: true, activeAccountId: 'default', auth: { authenticated: true }, quota }
        : { ok: true, accountId: 'default', quota, stale: !path.includes('follow=1'),
            refreshing: !path.includes('follow=1') };
      return { ok: true, status: 200, json: async () => body };
    },
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
  });
  client.reviewPanel();
  for (const effect of effects) effect();
  await new Promise(setImmediate);
  const followTimer = timers.find((item) => item.delay === 0);
  assert.ok(followTimer);
  followTimer.fn();
  await new Promise(setImmediate);
  assert.ok(requests.some((path) => path.includes('follow=1')));
  assert.ok(!requests.some((path) => path.includes('force=1')));
  assert.match(client.formatQuotaFreshness({ ...quota, source: 'cli-live', verifiedAt: quota.updatedAt }), /云端校准/);
  assert.match(client.formatQuotaFreshness({ ...quota, source: 'legacy', verifiedAt: null }), /云端校准时间未知/);
});

test('account add and switch roll back in-memory state when the account index cannot be saved', () => {
  const root = fixture('store-rollback-');
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'default') });
    const b = store.add('B');
    const blocker = join(root, 'unwritable-target');
    mkdirSync(blocker);
    store.storePath = blocker;
    assert.throws(() => store.switchTo('default'));
    assert.equal(store.getActive().id, b.id);
    const before = store.list().accounts.length;
    const profilesBefore = readdirSync(join(root, 'profiles')).sort();
    assert.throws(() => store.add('C'));
    assert.equal(store.list().accounts.length, before);
    assert.deepEqual(readdirSync(join(root, 'profiles')).sort(), profilesBefore);
    assert.throws(() => store.remove(b.id), /账号索引保存失败/);
    assert.equal(store.getActive().id, b.id);
    assert.equal(store.list().accounts.length, before);
    assert.equal(existsSync(b.profileDir), true);
    assert.deepEqual(readdirSync(join(root, 'profiles')).sort(), profilesBefore);
    store.state.accounts.push({ id: '../outside', profileDir: join(root, 'outside') });
    assert.throws(() => store.remove('../outside'), /账号 ID 不属于插件托管目录/);
  } finally { clean(root); }
});

test('quota cache retains cli-live provenance and cloud verification timestamp', async () => {
  const root = fixture('quota-provenance-');
  try {
    const profileDir = join(root, 'profile');
    const quotaCacheRoot = join(root, 'quota-home');
    const verifiedAt = new Date(Date.now() - 300000).toISOString();
    savePersistedQuota(profileDir, { rows: rows(40), updatedAt: verifiedAt,
      source: 'cli-live', verifiedAt }, quotaCacheRoot);
    assert.equal(JSON.parse(readFileSync(join(quotaSandboxDir(profileDir, quotaCacheRoot), 'quota-cache.json'), 'utf8')).verifiedAt, verifiedAt);
    const newerAt = new Date().toISOString();
    const handler = quotaHarness(root, async () => ({ rows: rows(60),
      updatedAt: newerAt, source: 'cli-live', verifiedAt: newerAt }),
    { rows: rows(40), updatedAt: verifiedAt, source: 'cli-live', verifiedAt });
    const result = await getQuota(handler);
    assert.equal(result.quota.verifiedAt, verifiedAt);
    const follow = await getQuota(handler, '?follow=1');
    assert.equal(follow.quota.source, 'cli-live');
    assert.equal(follow.quota.verifiedAt, newerAt);
    assert.equal(loadPersistedQuota(profileDir, quotaCacheRoot).verifiedAt, newerAt);
  } finally { clean(root); }
});

test('quota sandbox deletion failure is reported and logout still clears live UI state', async () => {
  const root = fixture('quota-cleanup-');
  try {
    const profileDir = join(root, 'profile');
    const quotaCacheRoot = join(root, 'quota-home');
    savePersistedQuota(profileDir, { rows: rows(30), updatedAt: new Date().toISOString() }, quotaCacheRoot);
    assert.throws(() => clearQuotaSandbox(profileDir, quotaCacheRoot,
      { removeDir: () => { throw new Error('locked token file'); } }), /locked token file/);
    assert.throws(() => clearQuotaSandbox(profileDir, quotaCacheRoot,
      { removeDir: () => {} }), /cleanup incomplete/);
    const handlers = new Map();
    let cleared = 0;
    let notified = 0;
    registerAntigravityHttpApi({
      connection: { fetch: { register(spec) { handlers.set(spec.path, spec.fetch); return () => {}; } } },
      effect(fn) { fn(); },
    }, { profileDir, config: {}, logout: async () => {} },
    { clearModels() { cleared++; } }, () => { notified++; }, undefined, undefined,
    { quotaCacheRoot, quotaSandboxCleaner: () => { throw new Error('locked token file'); } });
    const response = await handlers.get('/api/antigravity-acp/logout')();
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /locked token file/);
    assert.equal(cleared, 1);
    assert.equal(notified, 1);
  } finally { clean(root); }
});

test('refresh-all does not count an invalidated quota result as a successful refresh', async () => {
  const root = fixture('refresh-all-invalidated-');
  try {
    const profileDir = join(root, 'profile');
    const account = { id: 'default', label: '主账号', profileDir, authMeta: { authenticated: true } };
    const accountStore = {
      getActive: () => account, getAuthMeta: () => ({ authenticated: false }),
      list: () => ({ activeAccountId: 'default', accounts: [account] }),
    };
    const handlers = new Map();
    let release;
    registerAntigravityHttpApi({
      connection: { fetch: { register(spec) { handlers.set(spec.path, spec.fetch); return () => {}; } } },
      effect(fn) { fn(); },
    }, { profileDir, config: {}, getLoginState: () => ({ authenticated: false }), logout: async () => {} },
    { clearModels() {} }, () => {}, accountStore, null,
    { quotaCacheRoot: join(root, 'quota-home'), quotaFetcher: () => new Promise((resolve) => { release = resolve; }) });
    const pending = handlers.get('/api/antigravity-acp/quota/refresh-all')(
      new Request('http://127.0.0.1/api/antigravity-acp/quota/refresh-all',
        { method: 'POST', body: JSON.stringify({ force: true }) }));
    for (let i = 0; i < 10 && !release; i++) await new Promise(setImmediate);
    assert.equal(typeof release, 'function');
    await handlers.get('/api/antigravity-acp/logout')();
    release({ rows: rows(50), updatedAt: new Date().toISOString() });
    const body = await (await pending).json();
    assert.equal(body.ok, false);
    assert.equal(body.refreshedCount, 0);
    assert.equal(body.failedCount, 1);
    assert.equal(body.results[0].quota, undefined);
  } finally { clean(root); }
});
