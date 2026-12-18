import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const digest = data => createHash('sha256').update(data).digest('hex');
export const runtime = JSON.parse(readFileSync(new URL('./runtime.sha256.json', import.meta.url), 'utf8'));
export const docs = ['README.md', 'README.en.md', 'NOTICE.md', 'CHANGELOG.md', 'SUPPORT.md'];
export const previews = ['screenshots.json', 'assets/screenshot-settings.png', 'assets/screenshot-status-bar.png'];
const id = 'dsh-plugin-antigravity-acp';
const repo = 'https://github.com/ayu-node/' + id;
const number = '(0|[1-9][0-9]*)';
const pattern = new RegExp('^' + [number, number, number].join('\\.') + '(?:-(beta|rc)\\.' + number + ')?$');

export function channel(version) {
  const m = typeof version === 'string' && pattern.exec(version);
  assert(m && m[0] === version, 'expected x.y.z, x.y.z-beta.n or x.y.z-rc.n');
  return m[4] ?? 'stable';
}
function newer(left, right) {
  const a = left.split('-')[0].split('.').map(BigInt);
  const b = right.split('.').map(BigInt);
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i] > b[i];
}

export function validateRelease(pkg, market, tag) {
  const lane = channel(pkg.version);
  if (tag !== undefined) assert.equal(tag, 'v' + pkg.version, 'tag/version mismatch');
  assert.equal(pkg.private, lane !== 'stable', 'only stable may be public');
  assert.equal(pkg.name, id);
  assert.equal(pkg.main, './lib/index.js');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.repository.url, 'git+' + repo + '.git');
  assert.equal(pkg.homepage, repo + '#readme');
  assert.equal(pkg.bugs.url, repo + '/issues');
  assert.deepEqual(pkg.exports, {
    '.': pkg.main, './client': './lib/client.js', './cordis.patch.yml': './cordis.patch.yml',
    './package.json': './package.json',
  });
  assert.deepEqual(pkg.dsh, {
    bundle: { patch: './cordis.patch.yml' },
    client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-settings-general', '@deepseek-ai/dsh-client-ui-slots'] },
  });
  assert.equal(market.format, 1);
  assert.deepEqual([...pkg.files].sort(), [...Object.keys(runtime), ...docs, ...previews].sort());
  const entries = market.plugins.filter(x => x.name === id);
  assert.equal(entries.length, 1);
  const [plugin] = entries;
  assert.equal(plugin.repository.url, repo);
  assert.equal(plugin.homepage, pkg.homepage);
  const versions = plugin.versions;
  for (const [i, v] of versions.entries()) {
    assert.equal(channel(v.version), 'stable', 'market must not contain beta/rc');
    assert.equal(v.source.type, 'npm');
    assert(Number.isSafeInteger(v.publishTimestamp) && v.publishTimestamp > 0);
    if (i) assert(newer(versions[i - 1].version, v.version), 'market versions must descend');
  }
  const latest = versions[0];
  assert.deepEqual(latest.engines, pkg.engines);
  assert.equal(channel(pkg.baseRelease), 'stable');
  assert(newer(pkg.version, pkg.baseRelease), 'version must advance past baseline');
  // Stable publication comes BEFORE indexing. Never advertise an unpublished version.
  if (lane === 'stable' && latest.version === pkg.version) {
    assert.equal(versions[1]?.version, pkg.baseRelease);
  } else {
    assert.equal(latest.version, pkg.baseRelease, 'index must stay on last public release');
  }
  return lane;
}

export function verifyTree(expected, actual) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), 'unexpected payload files');
  for (const file of Object.keys(expected)) assert.equal(actual[file], expected[file], 'hash mismatch: ' + file);
}
