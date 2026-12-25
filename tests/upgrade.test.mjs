import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { activateFixture, checkRollback, closeStore, parseSums, verifyCandidate, baselineVersions } from '../scripts/upgrade-checks.mjs';
import { previousVersion, stagePrevious } from '../scripts/upgrade-baselines.mjs';
import { digest } from '../scripts/release-policy.mjs';

test('upgrade: every indexed old version and the 0.8.0 tag have a pinned baseline', () => {
  const index = JSON.parse(readFileSync(new URL('../market-index.json', import.meta.url)));
  for (const v of index.plugins[0].versions) {
    if (/^0\.[78]\./u.test(v.version)) assert.match(baselineVersions[v.version], /^[a-f0-9]{40}$/u);
  }
  assert.ok(baselineVersions['0.8.0']);
  assert.equal(checkRollback('0.9.3'), '0.9.3');
  assert.equal(baselineVersions['0.9.3'], 'bcb1336296fad7bdef9ebf5c6671abfc47878ab0');
});
test('upgrade: sync, flush and dispose stores use the right persistence contract', () => {
  for (const [versions, expected] of [
    [['0.7.0', '0.7.2'], []],
    [['0.8.0', '0.8.1'], ['flush']],
    [['0.8.2', '0.9.1-beta.1', '0.9.2-beta.2', '0.9.2-beta.3', '0.9.3-beta.1', '0.9.3-beta.2', '0.9.3-beta.3', '0.9.3-beta.4', '0.9.3-beta.5', '0.9.3-beta.6', '0.9.3-beta.7', '0.9.3-beta.8', '0.9.3-beta.9', '0.9.3-beta.10', '0.9.3-beta.11', '0.9.3-beta.12', '0.9.3-beta.13', '0.9.3-beta.14', '0.9.3-beta.15', '0.9.3-rc.1', '0.9.3-rc.2', '0.9.3-rc.3', '0.9.3-rc.4', '0.9.3-rc.5', '0.9.3-rc.6', '0.9.3-rc.7', '0.9.3-rc.8', '0.9.3'], ['dispose']],
  ]) {
    for (const v of versions) {
      const calls = [];
      closeStore({ flush: () => calls.push('flush'), dispose: () => calls.push('dispose') }, v);
      assert.deepEqual(calls, expected, v);
    }
  }
  assert.throws(() => closeStore({}, '0.8.2'));
  assert.throws(() => closeStore({}, '0.8.1'));
});
test('upgrade: reject duplicate, empty and incomplete checksum records', () => {
  const h = digest('a');
  const line = h + '  lib/index.js';
  assert.deepEqual(parseSums(line + '\r\n'), { 'lib/index.js': h });
  for (const text of ['', line + '\n' + line, h + '  ', 'abcd  lib/index.js']) assert.throws(() => parseSums(text));
});
test('upgrade: reject mixed builds even if the file count and versions match', () => {
  const a = { 'lib/index.js': digest('one'), 'package.json': digest('same') };
  const b = { ...a, 'lib/index.js': digest('two') };
  verifyCandidate(a, a, a);
  assert.throws(() => verifyCandidate(a, b, b));
  assert.throws(() => verifyCandidate(a, a, b));
});
function paths(t) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-切换 测试-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of ['plugin', 'next', 'data']) {
    mkdirSync(join(dir, f));
    writeFileSync(join(dir, f, 'marker'), f);
  }
  return dir;
}
for (const phase of ['check', 'rename', 'boot']) {
  test('upgrade: rollback after ' + phase + ' failure leaves old entry and state untouched', t => {
    const root = paths(t);
    const events = [];
    const check = () => {
      events.push('check');
      if (phase === 'check') throw Error('interrupted');
      if (phase === 'rename') rmSync(join(root, 'next'), { recursive: true });
    };
    const boot = () => { events.push('boot'); throw Error('failed to load'); };
    assert.throws(() => activateFixture(root, check, boot), /interrupted|ENOENT|failed to load/u);
    assert.deepEqual(events, phase === 'boot' ? ['check', 'boot'] : ['check']);
    assert.equal(readFileSync(join(root, 'plugin/marker'), 'utf8'), 'plugin');
    assert.equal(readFileSync(join(root, 'data/marker'), 'utf8'), 'data');
    assert(!existsSync(join(root, 'previous')));
  });
}
test('upgrade: successful swap retains a complete old directory and refuses a backup collision', t => {
  const root = paths(t);
  activateFixture(root, () => {}, () => {});
  assert.equal(readFileSync(join(root, 'plugin/marker'), 'utf8'), 'next');
  assert.equal(readFileSync(join(root, 'previous/marker'), 'utf8'), 'plugin');
  assert.throws(() => activateFixture(root, () => {}, () => {}), /previous/u);
});

test('upgrade: retry after failed boot preserves the rejected build and restores normal loading', t => {
  const root = paths(t);
  const noOp = () => {};
  assert.throws(() => activateFixture(root, noOp, () => { throw Error('boot failed'); }), /boot failed/u);
  assert.throws(() => activateFixture(root, noOp, noOp), /rejected/u);
  renameSync(join(root, 'rejected'), join(root, 'post-load-evidence'));
  mkdirSync(join(root, 'next'));
  writeFileSync(join(root, 'next/marker'), 'retry');
  activateFixture(root, noOp, noOp);
  assert.equal(readFileSync(join(root, 'post-load-evidence/marker'), 'utf8'), 'next');
  assert.equal(readFileSync(join(root, 'plugin/marker'), 'utf8'), 'retry');
});

test('upgrade: old 0.7 sources are upgradeable but not lossless rollback targets', () => {
  for (const v of ['0.7.0', '0.7.2']) {
    assert.ok(baselineVersions[v]);
    assert.throws(() => checkRollback(v), /autoFailoverEnabled/u);
  }
});
test('upgrade: only known preference-compatible rollback targets are accepted', () => {
  for (const v of ['0.8.0', '0.8.1', '0.8.2', '0.9.1-beta.1', '0.9.2-beta.2', '0.9.2-beta.3', '0.9.3-beta.1', '0.9.3-beta.2', '0.9.3-beta.3', '0.9.3-beta.4', '0.9.3-beta.5', '0.9.3-beta.6', '0.9.3-beta.7', '0.9.3-beta.8', '0.9.3-beta.9', '0.9.3-beta.10', '0.9.3-beta.11', '0.9.3-beta.12', '0.9.3-beta.13', '0.9.3-beta.14', '0.9.3-beta.15', '0.9.3-rc.1', '0.9.3-rc.2', '0.9.3-rc.3', '0.9.3-rc.4', '0.9.3-rc.5', '0.9.3-rc.6', '0.9.3-rc.7', '0.9.3-rc.8']) assert.equal(checkRollback(v), v);
  for (const v of ['', 'latest', '0.7.1', '0.9.2', '0.9.4', '1.0.0', 'constructor']) {
    assert.throws(() => checkRollback(v), /Unverified/u);
  }
});

const archiveFixture = readFileSync(new URL('./fixtures/rc2-archive.json', import.meta.url), 'utf8');
test('upgrade: recognize the packaged RC.2 descriptor, not just its source tree', () => {
  assert.equal(digest(archiveFixture), '097102c03601e05e1de0ec802aa745782a78555e375abe532098d59c821ed49d');
  assert.equal(previousVersion(Buffer.from(archiveFixture)), '0.9.3-rc.2');
});
test('upgrade: historical archives with distinct descriptors are recognized', () => {
  for (const version of ['0.9.3-beta.15', '0.9.3-rc.1', '0.9.3-rc.3', '0.9.3-rc.4', '0.9.3-rc.5', '0.9.3-rc.6', '0.9.3-rc.7', '0.9.3-rc.8']) {
    const data = archiveFixture.replace('"0.9.3-rc.2"', JSON.stringify(version));
    assert.equal(previousVersion(Buffer.from(data)), version);
  }
});
test('upgrade: unreviewed metadata cannot pass on a matching version alone', () => {
  for (const data of [archiveFixture + ' ', archiveFixture.replace('"private": true', '"private": false'),
    archiveFixture.replace('"0.9.3-rc.2"', '"0.9.3-rc.99"')]) {
    assert.throws(() => previousVersion(Buffer.from(data)), /unknown local baseline descriptor/u);
  }
});
test('upgrade: approved archive descriptor still requires every pinned runtime byte', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-rc2-'));
  try {
    const active = join(dir, 'staged');
    mkdirSync(active);
    writeFileSync(join(dir, 'package.json'), archiveFixture);
    writeFileSync(join(dir, 'cordis.patch.yml'), 'synthetic mismatch');
    assert.throws(() => stagePrevious(active, dir), /cordis\.patch\.yml/u);
    assert(!existsSync(join(active, 'cordis.patch.yml')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('release engineering: previously mixed test sources have LF endings', () => {
  for (const file of ['acp-image-frame', 'acp-turn-contract', 'quota-interactions']) {
    const source = readFileSync(new URL('./' + file + '.test.mjs', import.meta.url), 'utf8');
    assert(!source.includes('\r') && /[^\n]\n$/u.test(source), file);
  }
});
test('upgrade: RC.6 keeps the Beta.9 dual archive check scoped to the supplied folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-legacy-path-'));
  try {
    const active = join(dir, 'active');
    mkdirSync(active);
    writeFileSync(join(dir, 'package.json'), archiveFixture.replace('"0.9.3-rc.2"', '"0.9.3-beta.9"'));
    // Missing variant input must fail closed at the archived manager, not the working tree.
    assert.throws(() => stagePrevious(active, dir), {
      code: 'ENOENT', path: join(dir, 'lib/acp-client.js'),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
