/** Offline only. No access to DSH or to a real user profile. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { digest, validateRelease, verifyTree } from './release-policy.mjs';
import { stagePrevious } from './upgrade-baselines.mjs';
import { releaseInputs, releaseNotes } from './release-inputs.mjs';
import { activateFixture, baselineVersions, checkRollback, lacksFailover, parseSums, verifyCandidate } from './upgrade-checks.mjs';

const root = resolve(import.meta.dirname, '..');
const read = file => JSON.parse(readFileSync(join(root, file)));
const pkg = read('package.json');
const lane = validateRelease(pkg, read('market-index.json'));
const dist = join(root, 'dist', pkg.version);
const base = pkg.name + '-' + pkg.version;
const sums = name => parseSums(readFileSync(join(dist, name), 'utf8'));
const files = [base + '.tgz', base + '.zip', 'payload.sha256'];
if (lane === 'stable') {
  const notes = releaseNotes(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), pkg.version);
  assert.equal(readFileSync(join(dist, 'RELEASE_NOTES.md'), 'utf8'), notes, 'release notes drift');
  files.push('RELEASE_NOTES.md');
}
verifyTree(sums('SHA256SUMS.txt'), Object.fromEntries(files.map(name =>
  [name, digest(readFileSync(join(dist, name)))])));
const expected = sums('payload.sha256');
const pinned = Object.fromEntries([...releaseInputs(root, pkg, lane)].map(([name, data]) => [name, digest(data)]));
verifyTree(pinned, expected);
const args = process.argv.slice(2);
const preflight = args[0] === '--preflight';
if (preflight) {
  assert(args.length === 1 || (args.length === 2 && args[1].startsWith('--rollback-to=')), 'expected --rollback-to=version');
  if (args.length === 2) console.log('PASS rollback preference contract:', checkRollback(args[1].slice('--rollback-to='.length)));
}
if (!preflight) assert(args.every(x => x.startsWith('--previous=') && x.length > 11), 'expected --previous=directory');

function snapshot(dir) {
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  assert(entries.every(f => f.isFile() || f.isDirectory()), 'unexpected link');
  return Object.fromEntries(entries.filter(f => f.isFile()).map(f => {
    const path = join(f.parentPath, f.name);
    return [path.slice(dir.length + 1).replaceAll('\\','/'), digest(readFileSync(path))];
  }));
}

function unpack(work, ext) {
  const archive = join(dist, base + '.' + ext);
  const folder = join(work, ext);
  const tgz = ext === 'tgz';
  const tar = tgz || process.platform === 'win32';
  const list = tar ? ['tar', ['-tf', archive]] : ['unzip', ['-Z1', archive]];
  const names = execFileSync(...list, { encoding: 'utf8' }).trimEnd().split(/\r?\n/u);
  assert.deepEqual(names.sort(), Object.keys(pinned).map(f => (tgz ? 'package/' : '') + f).sort());
  mkdirSync(folder);
  if (tar) execFileSync('tar', ['-xf', archive, '-C', folder]);
  else execFileSync('unzip', ['-q', archive, '-d', folder]);
  const payload = tgz ? join(folder, 'package') : folder;
  verifyCandidate(pinned, expected, snapshot(payload));
  return payload;
}

function boot(work, version, mode, origin, profile = 'synthetic') {
  const env = {
    HOME: work, USERPROFILE: work, LOCALAPPDATA: work, APPDATA: work, XDG_DATA_HOME: work,
    DSH_HOME: work, TMP: work, TEMP: work, TMPDIR: work, PATH: '', AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  execFileSync(process.execPath, [join(import.meta.dirname, 'upgrade-host.mjs'), version, mode, join(work, profile), origin],
    { cwd: join(work, 'plugin'), env, stdio: 'inherit', timeout: 20000, windowsHide: true });
}

function exportOld(active, version, commit) {
  const repo = process.env.ACP_TEST_REPOSITORY || root;
  const git = argv => execFileSync('git', ['-C', repo, ...argv], { encoding: 'utf8' });
  if (version !== '0.7.0') {
    assert.equal(git(['rev-parse', 'v' + version + '^{commit}']).trim(), commit, 'unexpected tag: ' + version);
  }
  // Keep the Unicode workspace. Legacy tar may lose non-ASCII paths in argv.
  // Transfer binary data, not a UTF-8 string, and let Node set the working directory.
  const archive = execFileSync('git', ['archive', '--format=tar', commit, '--',
    'package.json', 'lib', 'vendor', 'LICENSE', 'cordis.patch.yml'],
    { cwd: repo, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-'], { cwd: active, input: archive, windowsHide: true });
}

function rehearse(parent, tgz, zip, version, directory) {
  const work = mkdtempSync(join(parent, '旧版 升级-'));
  const path = name => join(work, name);
  const active = path('plugin');
  const state = path('synthetic');
  mkdirSync(active);
  if (directory) version = stagePrevious(active, directory);
  else exportOld(active, version, baselineVersions[version]);
  // Regression: never trade the Chinese + space case for a simpler ASCII path.
  assert(work.startsWith(join(parent, '旧版 升级-')));
  assert.equal(JSON.parse(readFileSync(path('plugin/package.json'))).version, version);
  assert(readFileSync(join(active, 'lib/index.js')).length > 0, 'empty historical entry');
  const oldFiles = snapshot(active);
  const old = mode => boot(work, version, mode, version);
  const next = mode => boot(work, pkg.version, mode, version);
  const check = dir => verifyCandidate(pinned, expected, snapshot(dir));
  old('seed');
  const initial = snapshot(state);
  assert(initial['accounts.json']);
  // No upgrade is considered successful until the new entry has loaded in a fresh process.
  cpSync(tgz, path('next'), { recursive: true });
  activateFixture(work, check, () => next('read'));
  verifyTree(initial, snapshot(state));
  renameSync(active, path('removed-tgz'));
  assert(!existsSync(active));
  cpSync(zip, active, { recursive: true });
  check(active);
  next('read');
  verifyTree(initial, snapshot(state));
  next('append');
  next('reopen');
  const updated = snapshot(state);
  assert.notEqual(updated['accounts.json'], initial['accounts.json']);
  // Preserve new data across a failed replacement and an older writer.
  renameSync(active, path('removed-zip'));
  renameSync(path('previous'), active);
  cpSync(zip, path('next'), { recursive: true });
  renameSync(path('next/lib/index.js'), path('missing.js'));
  assert.throws(() => activateFixture(work, check, () => assert.fail('loaded incomplete package')), /unexpected payload files/u);
  verifyTree(oldFiles, snapshot(active));
  renameSync(path('missing.js'), path('next/lib/index.js'));
  assert.throws(() => activateFixture(work, check, () => {
    next('reopen');
    throw Error('simulated post-load failure');
  }), /simulated post-load failure/u);
  verifyTree(oldFiles, snapshot(active));
  renameSync(path('rejected'), path('post-load-evidence'));
  old('reopen');
  verifyTree(updated, snapshot(state));
  old('legacy-write');
  const downgraded = snapshot(state);
  assert.notEqual(downgraded['accounts.json'], updated['accounts.json']);
  cpSync(tgz, path('next'), { recursive: true });
  activateFixture(work, check, () => next('roundtrip'));
  verifyTree(downgraded, snapshot(state));
  if (lacksFailover(version)) {
    // Deliberately exercise the unsupported downgrade only inside the synthetic fixture.
    assert.throws(() => checkRollback(version), /autoFailoverEnabled/u);
    console.log('LIMIT', version, 'legacy write drops autoFailoverEnabled; rollback preflight blocked');
    console.log('PASS forward upgrade and usage roundtrip', version, '->', pkg.version);
  } else {
    assert.equal(checkRollback(version), version);
    console.log('PASS roundtrip', version, '->', pkg.version, '->', version, '->', pkg.version);
  }
}

const work = realpathSync(mkdtempSync(join(tmpdir(), 'acp-compat-')));
try {
  const tgz = unpack(work, 'tgz');
  const zip = unpack(work, 'zip');
  console.log('PASS preflight', pkg.version, 'TGZ + ZIP', Object.keys(pinned).length, 'files each; matched checkout');
  if (!preflight) {
    cpSync(tgz, join(work, 'plugin'), { recursive: true });
    boot(work, pkg.version, 'clean', pkg.version, 'empty');
    for (const version of Object.keys(baselineVersions)) rehearse(work, tgz, zip, version);
    for (const arg of args) rehearse(work, tgz, zip, undefined, resolve(arg.slice(11)));
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
