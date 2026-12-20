import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateRawSync, crc32 } from 'node:zlib';
import { checkFiles, checkIndex } from '../scripts/check-source.mjs';
import { zipBytes } from '../scripts/deterministic-zip.mjs';
import { releaseInputs, checkCopy } from '../scripts/release-inputs.mjs';

const root = resolve(import.meta.dirname, '..');
const read = file => readFileSync(resolve(root, file), 'utf8').replaceAll('\r\n', '\n');
const paths = JSON.parse(read('scripts/release-source.json'));
const tracked = [...paths, '.agents/rules/project-context.md'];

test('stable release notes contain only the exact current changelog section', async () => {
  const { releaseNotes } = await import('../scripts/release-inputs.mjs');
  const v = '1.2.3';
  const section = '## 1.2.3 · Stable\n\n### 升级\n\n保留数据。';
  const text = '# Changes\n\n' + section + '\n\n## 1.2.3-rc.8 · Older\n\nNot for release.';
  assert.equal(releaseNotes(text.replaceAll('\n', '\r\n'), v), section + '\n');
  for (const invalid of [text.replace(v, v + '-rc.1'), '## 1.2.3 · Empty\n\n## Old\nbody',
    text + '\n' + section, '## 1.2.30 · Other\nbody', '## Newer\nbody\n' + section]) {
    assert.throws(() => releaseNotes(invalid, v));
  }
});

test('stable publishing uses scoped OIDC and the reviewed release notes, never generated notes', () => {
  const workflow = read('.github/workflows/release.yml');
  const [checks, publish] = workflow.split('\n  publish:\n');
  assert.doesNotMatch(checks + read('.github/workflows/test.yml'), /id-token: write|contents: write|npm publish/u);
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN|--generate-notes/u);
  for (const required of ["github.event_name == 'workflow_dispatch'", "github.ref_type == 'tag'",
    "needs.check.outputs.channel == 'stable'", 'inputs.confirm == github.ref_name',
    'environment: production', 'id-token: write', '--notes-file RELEASE_NOTES.md', '--verify-tag']) {
    assert(publish.includes(required), required);
  }
  const order = ['sha256sum --check --strict', 'test -s RELEASE_NOTES.md', 'npm publish ', 'gh release create '];
  for (const [i, value] of order.entries()) {
    assert(publish.indexOf(value) > (i ? publish.indexOf(order[i - 1]) : -1), value);
  }
});

test('public descriptions distinguish the local CLI from remote processing', () => {
  const zh = read('README.md');
  assert.doesNotMatch(zh, /推理均由|高缓存命中|所有 DSH 模型均可调用/u);
  assert.match(zh, /远程模型服务/u);
  assert.match(read('README.en.md'), /remote model service/u);
});

test('portable sources and clean checkout have distinct evidence requirements', () => {
  checkFiles(root, paths);
  checkIndex(paths, tracked, false);
  assert.throws(() => checkIndex(paths, tracked.slice(1), false));
  assert.throws(() => checkIndex(paths, [...tracked, 'local.log'], false));
  assert.throws(() => checkIndex(paths, tracked, true));
  assert.throws(() => checkFiles(root, ['../file', ...paths].sort()));
  assert.throws(() => checkFiles(root, [...paths, paths[0]].sort()));
});
test('ZIP bytes disregard insertion order, carry fixed DOS date and valid CRC', () => {
  const files = [['z', 'last'], ['a/c', '合成测试']];
  const zip = zipBytes(new Map(files));
  assert.deepEqual(zip, zipBytes(new Map(files.reverse())));
  assert.equal(zip.readUInt16LE(10), 0);
  assert.equal(zip.readUInt16LE(12), 33);
  assert.equal(zip.readUInt16LE(28), 0);
  assert.equal(zip.toString('utf8', 30, 33), 'a/c');
  const payload = inflateRawSync(zip.subarray(33, 33 + zip.readUInt32LE(18)));
  assert.equal(payload.toString(), '合成测试');
  assert.equal(crc32(payload), zip.readUInt32LE(14));
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
});
test('ZIP refuses ambiguous names and empty input', () => {
  for (const name of ['../a', '.', '/a', 'dir/../a', 'a\\b', 'A']) {
    assert.throws(() => zipBytes(new Map([['a', 'x'], [name, 'y']])));
  }
  assert.throws(() => zipBytes(new Map()));
});
test('stable previews are reviewed even while candidate archives omit them', () => {
  const pkg = JSON.parse(read('package.json'));
  const stable = releaseInputs(root, pkg, 'stable');
  const rc = releaseInputs(root, pkg, 'rc');
  for (const name of JSON.parse(read('screenshots.json'))) {
    assert(stable.get(name).subarray(1, 4).toString() === 'PNG');
    assert(!rc.has(name));
  }
  assert(!rc.get('README.md').includes('](assets/'));
  assert(!JSON.parse(rc.get('package.json')).scripts);
});
test('stable copy cannot use candidate headings or private notices', () => {
  const sample = { 'README.md': '# ACP (v1.0.0)', 'README.en.md': '# ACP (v1.0.0)', 'CHANGELOG.md': '## 1.0.0 · release' };
  checkCopy(sample, '1.0.0', 'stable');
  for (const note of ['本地候选版', 'Private release candidate', '未发布']) {
    assert.throws(() => checkCopy({ ...sample, 'README.md': sample['README.md'] + '\n' + note }, '1.0.0', 'stable'));
  }
  assert.throws(() => checkCopy(sample, '1.0.1', 'stable'));
});
test('both workflows enforce checkout and install gates; approval binds exact checksums', () => {
  for (const name of ['release', 'test']) {
    const yaml = read('.github/workflows/' + name + '.yml');
    assert(yaml.indexOf('npm run release:source') >= 0);
    assert(yaml.indexOf('npm run release:source') < yaml.indexOf('npm run release:check'));
    assert.match(yaml, /npm run release:acceptance/u);
  }
  const yaml = read('.github/workflows/release.yml');
  assert.match(yaml, /inputs\.checksums == needs\.check\.outputs\.checksums/u);
  assert.match(yaml, /github\.ref_protected == true/u);
  assert.match(yaml, /test "\$EXPECTED" = "\$REVIEWED"/u);
  assert.match(yaml, /test "\$GITHUB_REF_NAME" = "v\$VERSION"/u);
});

test('stable distribution includes both reviewed previews, licenses and no development scripts', () => {
  const pkg = JSON.parse(read('package.json'));
  const version = pkg.version.split('-')[0];
  const stable = releaseInputs(root, { ...pkg, version, private: false }, 'stable');
  const descriptor = JSON.parse(stable.get('package.json'));
  assert.equal(descriptor.private, false);
  assert.equal(descriptor.version, version);
  assert(!Object.hasOwn(descriptor, 'scripts'));
  assert.deepEqual([...stable.keys()].sort(), [...descriptor.files, 'package.json'].sort());
  const previews = JSON.parse(stable.get('screenshots.json'));
  assert.deepEqual(previews, ['assets/screenshot-settings.png', 'assets/screenshot-status-bar.png']);
  for (const path of previews) {
    assert(stable.get('README.md').includes('](' + path + ')'));
    assert(stable.has(path));
  }
  for (const path of ['LICENSE', 'vendor/agy-fast/LICENSE']) {
    assert.match(stable.get(path), /MIT License/u);
    assert(stable.get('NOTICE.md').includes('](' + path + ')'));
  }
  assert(!descriptor.files.some(name => /^(?:scripts|tests|src|\.github)\//u.test(name)));
});
