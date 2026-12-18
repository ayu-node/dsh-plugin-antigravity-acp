// A separate Node process per launch prevents module caches from masking an upgrade.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { Socket } from 'node:net';

import { closeStore, lacksFailover } from './upgrade-checks.mjs';
const [version, mode, profile, origin] = process.argv.slice(2);
assert(['clean', 'seed', 'read', 'append', 'reopen', 'legacy-write', 'roundtrip'].includes(mode));
assert.equal(resolve(process.cwd(), '..'), process.env.HOME);
assert.equal(dirname(profile), process.env.HOME);
assert.equal(process.env.PATH, '');
globalThis.fetch = async () => { throw Error('offline only'); };
Socket.prototype.connect = () => { throw Error('offline only'); };
const load = file => import(pathToFileURL(resolve(file)).href);
const pkg = JSON.parse(readFileSync('package.json'));
assert.equal(pkg.version, version);
assert.equal(pkg.name, 'dsh-plugin-antigravity-acp');
assert.equal((await load('lib/agy-binary.js')).locateAgyBinary(), undefined);
const { AntigravityAccountStore } = await load('lib/accounts.js');
const profileDir = join(profile, 'primary');
const store = new AntigravityAccountStore({ defaultProfileDir: profileDir });
try {
  if (mode === 'clean') {
    assert.equal(store.list().accounts.length, 1);
    assert.equal(store.getUsage().total.requests, 0);
  } else {
    const oldSettings = lacksFailover(origin);
    const after = ['reopen', 'legacy-write', 'roundtrip'].includes(mode);
    const roundtrip = mode === 'roundtrip';
    if (mode === 'seed') {
      store.setAgyFastEnabled(false);
      if (!oldSettings) store.setAutoFailoverEnabled(true);
      store.recordUsage({ inputTokens: 12, outputTokens: 4 });
      store.add('测试 B');
      store.recordUsage({ inputTokens: 3, outputTokens: 6 });
    }
    const settings = { agyFastEnabled: false };
    if (!lacksFailover(version)) settings.autoFailoverEnabled = !oldSettings || (after && !roundtrip);
    assert.deepEqual(store.getSettings(), settings);
    const { accounts, activeAccountId } = store.list();
    assert.equal(accounts.length, 2);
    const [a, b] = accounts;
    assert.equal(activeAccountId, roundtrip ? a.id : b.id);
    assert.equal(b.label, '测试 B');
    assert.equal(a.profileDir, profileDir);
    assert.equal(b.profileDir, join(profile, 'profiles', b.id));
    const first = store.getUsage(a.id).total;
    const second = store.getUsage(b.id).total;
    assert.equal(first.totalTokens, roundtrip ? 23 : 16);
    assert.equal(first.requests, roundtrip ? 2 : 1);
    assert.equal(second.totalTokens, after ? 14 : 9);
    assert.equal(second.requests, after ? 2 : 1);
    if (mode === 'append') {
      if (oldSettings) store.setAutoFailoverEnabled(true);
      store.recordUsage({ inputTokens: 4, outputTokens: 1 });
    }
    if (mode === 'legacy-write') {
      store.switchTo(a.id);
      store.recordUsage({ inputTokens: 4, outputTokens: 1, cacheReadTokens: 2 });
    }
    if (roundtrip) assert.equal(first.cacheReadTokens, 2);
  }
} finally { closeStore(store, version); }

const { apply } = await load(pkg.main);
const cleanup = [], ids = [];
try {
  apply({
    effect(start) { const stop = start(); if (typeof stop === 'function') cleanup.push(stop); },
    inject(deps, callback) {
      if (deps.includes('llm')) callback({ llm: {
        registerAdapter(names) { ids.push(...names); return { replace() {} }; },
      } });
    },
  }, { profileDir });
  assert.deepEqual(ids, ['antigravity-acp']);
  let client;
  vm.runInNewContext(readFileSync(pkg.exports['./client'], 'utf8'),
    { window: { __ModuleLoader__: { load: value => { client = value; } } } });
  assert.equal(client.id, pkg.name);
  assert.equal(typeof client.factory, 'function');
} finally { for (const stop of cleanup) stop(); }
console.log('PASS isolated host', version, mode);
