import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateRelease, verifyTree, digest, channel, runtime } from '../scripts/release-policy.mjs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const current = JSON.parse(read('package.json'));
const market = JSON.parse(read('market-index.json'));
const version = '0.9.2';
const base = structuredClone(market);
base.plugins[0].versions = base.plugins[0].versions.filter(x => /^0\.[0-8]\./u.test(x.version));
const candidate = (suffix = '-beta.2') => ({
  ...current, baseRelease: '0.8.2', private: !!suffix, version: version + suffix,
});

test('release: local beta/RC and stable use separate channels and exact tags', () => {
  for (const [suffix, lane] of [['-beta.2', 'beta'], ['-rc.1', 'rc'], ['', 'stable']]) {
    const pkg = candidate(suffix);
    assert.equal(validateRelease(pkg, base, 'v' + pkg.version), lane);
    assert.throws(() => validateRelease(pkg, base, 'v0.9.1'));
    assert.throws(() => validateRelease({ ...pkg, private: !pkg.private }, base));
  }
});
test('release: invalid or ambiguous versions never fall through to stable', () => {
  for (const v of ['v0.9.2','0.9','0.09.2','0.9.2-rc','0.9.2-beta.01','0.9.2-preview.1','0.9.2+ci','0.9.2-rc.1.1']) {
    assert.throws(() => channel(v), v);
  }
});
test('release: a prerelease cannot advance or contaminate the public index', () => {
  for (const mutate of [
    p => p.versions.push({ ...p.versions[0], version: '0.9.2-beta.1' }),
    p => p.versions.push(p.versions[0]), p => p.versions.reverse(),
    p => { p.versions[0].source.type = 'file'; }, p => { p.name = 'wrong'; },
    p => { p.versions[0].engines.node = '>1'; },
  ]) {
    const index = structuredClone(base);
    mutate(index.plugins[0]);
    assert.throws(() => validateRelease(candidate(), index));
  }
  assert.throws(() => validateRelease({ ...candidate(), version: '0.8.2-beta.1' }, base));
  assert.throws(() => validateRelease({ ...candidate(), baseRelease: '0.8.1' }, base));
});
test('release: stable may be verified before or after a matching index entry', () => {
  const pkg = candidate('');
  const index = structuredClone(base);
  index.plugins[0].versions.unshift({ ...index.plugins[0].versions[0], version, publishTimestamp: 1800000000 });
  assert.equal(validateRelease(pkg, index), 'stable');
  assert.throws(() => validateRelease(candidate('-rc.1'), index));
});
test('release: runtime, identity, approved paths and compatibility are mandatory', () => {
  for (const patch of [
    { name: 'renamed' }, { main: './lib/other.js' }, { repository: {} }, { exports: {} },
    { engines: { ...current.engines, dsh: '>=999' } }, { files: current.files.concat('lib/state.json') },
    { files: current.files.concat('vendor') }, { files: current.files.filter(x => x !== 'vendor/agy-fast/LICENSE') },
    { files: current.files.filter(x => x !== 'lib/acp-client.js') },
  ]) assert.throws(() => validateRelease({ ...candidate(), ...patch }, base));
});
test('release: missing, extra, changed files must fail even with same file count', () => {
  const expected = { a: digest('a'), b: digest('b') };
  verifyTree(expected, { ...expected });
  for (const invalid of [{ a: expected.a }, { ...expected, c: 'new' }, { ...expected, a: digest('x') }, { a: expected.a, c: expected.b }]) {
    assert.throws(() => verifyTree(expected, invalid));
  }
});
test('release: no tag push can invoke the manual stable publishing path', () => {
  const workflow = read('.github/workflows/release.yml');
  const [build, publish] = workflow.split('\n  publish:');
  assert.doesNotMatch(build, /npm publish|contents: write|NPM_TOKEN|deleteReleaseAsset/u);
  assert.match(publish, /github.event_name == 'workflow_dispatch'/u);
  assert.match(publish, /github.ref_type == 'tag'/u);
  assert.match(publish, /needs.check.outputs.channel == 'stable'/u);
  assert.match(publish, /inputs.confirm == github.ref_name/u);
  assert.match(publish, /environment: production/u);
  assert.doesNotMatch(publish, /deleteReleaseAsset|--clobber/u);
});

test('release: every frozen runtime file is unchanged and previews are separately accounted for', () => {
  const pinned = Object.keys(runtime);
  assert.equal(pinned.length, 42);
  for (const name of pinned) {
    assert.match(name, /^(?:lib\/[\w/-]+\.js|cordis\.patch\.yml|LICENSE|vendor\/agy-fast\/(?:mcp-server\.mjs|LICENSE))$/u);
    assert.equal(digest(read(name).replaceAll('\r\n', '\n')), runtime[name], name);
  }
});
test('release: manifest gate catches a host binding drift before staging', () => {
  const pkg = structuredClone(candidate());
  pkg.dsh.client.inject.pop();
  assert.throws(() => validateRelease(pkg, base));
  assert.throws(() => validateRelease(candidate(), { ...base, format: 2 }));
});
test('release: manual publishing is opt-in, isolated and bound to exact artifacts', () => {
  const workflow = read('.github/workflows/release.yml');
  assert.match(workflow, /vars.ENABLE_STABLE_RELEASE == 'true'/u);
  assert.match(workflow, /needs: \[check, platforms\]/u);
  assert.match(workflow, /sha256sum --check --strict SHA256SUMS.txt/u);
  assert.match(workflow, /npm publish "[^"]+\.tgz" --ignore-scripts/u);
  assert.doesNotMatch(workflow, /git push|npm version|--clobber/u);
  assert.match(read('.github/workflows/test.yml'), /npm run release:upgrade/u);
});
