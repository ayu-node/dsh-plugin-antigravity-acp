// Local npm only. Neither a DSH installer nor a test of the user's profile.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { digest, verifyTree } from './release-policy.mjs';
import { parseSums } from './upgrade-checks.mjs';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
const dist = join(root, 'dist', pkg.version);
const cli = process.env.npm_execpath;
assert(cli && process.argv.length === 2, 'use npm run release:acceptance without arguments');
execFileSync(process.execPath, [join(root, 'scripts/check-upgrade.mjs'), '--preflight'],
  { cwd: root, windowsHide: true, stdio: 'inherit' });
const expected = parseSums(readFileSync(join(dist, 'payload.sha256'), 'utf8'));
const home = realpathSync(mkdtempSync(join(tmpdir(), 'ACP 安装 ')));
const manifest = join(home, 'package.json');
const active = join(home, 'node_modules', pkg.name);
const profile = join(home, 'synthetic');
const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
  TMP: home, TEMP: home, TMPDIR: home, DSH_HOME: home, GEMINI_HOME: home, PATH: '',
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true', SystemRoot: process.env.SystemRoot };
function run(args, cwd, extra = {}) {
  execFileSync(process.execPath, args, { cwd, env: { ...env, ...extra },
    windowsHide: true, stdio: 'inherit', timeout: 60000 });
}
function snapshot(folder) {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true });
  assert(files.every(f => f.isFile() || f.isDirectory()), 'unexpected link');
  return Object.fromEntries(files.filter(f => f.isFile()).map(f => {
    const path = join(f.parentPath, f.name);
    return [relative(folder, path).split(sep).join('/'), digest(readFileSync(path))];
  }));
}
function npm(command, arg) {
  run([cli, command, '--prefix', home, '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--no-save', '--no-package-lock', '--no-update-notifier', arg], home, {
    npm_config_cache: join(home, 'cache'), npm_config_userconfig: join(home, 'user.npmrc'),
    npm_config_globalconfig: join(home, 'global.npmrc'),
  });
}
function install() {
  npm('install', join(dist, pkg.name + '-' + pkg.version + '.tgz'));
  verifyTree(expected, snapshot(active));
  const req = createRequire(manifest);
  for (const [key, path] of Object.entries(pkg.exports)) {
    assert.equal(req.resolve(pkg.name + key.slice(1)), join(active, path));
  }
  const installed = JSON.parse(readFileSync(join(active, 'package.json')));
  assert.equal(installed.version, pkg.version);
  assert.equal(installed.private, pkg.private);
  assert(!installed.scripts);
  console.log('PASS installed package', pkg.version, Object.keys(expected).length, 'files, 4 exports');
}
function boot(mode) {
  const copy = mkdtempSync(join(home, 'host-'));
  cpSync(active, copy, { recursive: true });
  run([join(root, 'scripts/upgrade-host.mjs'), pkg.version, mode, profile, pkg.version], copy);
}
try {
  writeFileSync(manifest, '{"name":"acp-test","version":"1.0.0","private":true}', { flag: 'wx' });
  install();
  for (const mode of ['clean', 'seed', 'read', 'append', 'reopen']) boot(mode);
  const before = snapshot(profile);
  assert(Object.keys(before).length);
  npm('uninstall', pkg.name);
  assert(!existsSync(active));
  verifyTree(before, snapshot(profile));
  install();
  verifyTree(before, snapshot(profile));
  boot('reopen');
  console.log('PASS offline uninstall, retained profile, reinstall and reopen');
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
