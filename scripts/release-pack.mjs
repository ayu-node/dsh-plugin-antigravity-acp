import { zipBytes } from './deterministic-zip.mjs';
import { checkCopy, releaseInputs, releaseNotes } from './release-inputs.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { buildClientBundle } from './build-client.mjs';
import { digest, docs, runtime, validateRelease, verifyTree } from './release-policy.mjs';

const root = resolve(import.meta.dirname, '..');
const read = name => readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n');
const pkg = JSON.parse(read('package.json'));
const tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME ?? '' : undefined;
const lane = validateRelease(pkg, JSON.parse(read('market-index.json')), tag);
checkCopy(Object.fromEntries(docs.map(file => [file, read(file)])), pkg.version, lane);
const base = pkg.name + '-' + pkg.version;
const dest = join(root, 'dist', pkg.version);
assert(!existsSync(dest), 'archive directory already exists: move the previous build aside');
assert.equal(read('lib/client.js'), buildClientBundle(), 'stale client bundle');
assert(process.env.npm_execpath, 'run using npm run release:check');
const windows = process.platform === 'win32';

function tree(dir) {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true });
  assert(files.every(f => f.isFile() || f.isDirectory()), 'unexpected archive link');
  return Object.fromEntries(files.filter(f => f.isFile()).map(f => {
    const name = join(f.parentPath, f.name);
    return [relative(dir, name).split(sep).join('/'), digest(readFileSync(name))];
  }));
}
function sums(map) {
  return Object.keys(map).sort().map(name => map[name] + '  ' + name + '\n').join('');
}

const temp = mkdtempSync(join(tmpdir(), 'acp-pack-'));
const stage = join(temp, 'package');
const output = join(root, 'dist');
mkdirSync(output, { recursive: true });
const artifacts = mkdtempSync(join(output, '.building-'));
const exec = (bin, args, cwd = temp) => execFileSync(bin, args, { cwd, encoding: 'utf8', windowsHide: true });
try {
  const expected = {};
  for (const [name, data] of releaseInputs(root, pkg, lane)) {
    const target = join(stage, name);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, data, { flag: 'wx' });
    expected[name] = digest(data);
  }
  const names = Object.keys(expected).sort();
  for (const file of docs) {
    for (const [, link] of readFileSync(join(stage, file), 'utf8').matchAll(/\]\(([^)]+)\)/gu)) {
      if (!/^(?:https:|#)/u.test(link)) assert(names.includes(link.split('#')[0]), 'broken link ' + link);
    }
  }
  const tgz = join(artifacts, base + '.tgz');
  const zip = join(artifacts, base + '.zip');
  exec(process.execPath, [process.env.npm_execpath, 'pack', '--offline', '--ignore-scripts',
    '--pack-destination', artifacts, '--silent'], stage);
  assert.deepEqual(exec('tar', ['-tzf', tgz]).trim().split(/\r?\n/u).sort(), names.map(x => 'package/' + x));
  mkdirSync(join(temp, 'tgz'));
  exec('tar', ['-xzf', tgz, '-C', 'tgz']);
  verifyTree(expected, tree(join(temp, 'tgz', 'package')));
  mkdirSync(join(temp, 'zip'));
  const entries = new Map(names.map(name => [name, readFileSync(join(stage, name))]));
  writeFileSync(zip, zipBytes(entries), { flag: 'wx' });
  if (windows) exec('tar.exe', ['-xf', zip, '-C', 'zip']);
  else exec('unzip', ['-q', zip, '-d', 'zip']);
  verifyTree(expected, tree(join(temp, 'zip')));
  writeFileSync(join(artifacts, 'payload.sha256'), sums(expected));
  const hashes = {};
  const files = [base + '.tgz', base + '.zip', 'payload.sha256'];
  if (lane === 'stable') {
    const notes = releaseNotes(entries.get('CHANGELOG.md').toString('utf8'), pkg.version);
    writeFileSync(join(artifacts, 'RELEASE_NOTES.md'), notes, { flag: 'wx' });
    files.push('RELEASE_NOTES.md');
  }
  for (const file of files) {
    const path = join(artifacts, file);
    assert(statSync(path).size <= 1_000_000, 'size budget exceeded: ' + file);
    hashes[file] = digest(readFileSync(path));
  }
  writeFileSync(join(artifacts, 'SHA256SUMS.txt'), sums(hashes));
  renameSync(artifacts, dest);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'channel=' + lane + '\nversion=' + pkg.version + '\n');
  console.log('PASS', lane, base, names.length, 'files in TGZ and ZIP; runtime pinned', Object.keys(runtime).length);
} finally {
  rmSync(temp, { recursive: true, force: true });
  if (existsSync(artifacts)) rmSync(artifacts, { recursive: true, force: true });
}
