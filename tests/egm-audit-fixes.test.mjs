import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import {
  installOfficialAgyCli, manualCliBinaryPath, MAX_CLI_DOWNLOAD_BYTES,
  OFFICIAL_MANIFEST_BASE, parseOfficialCliManifest,
} from '../lib/agy-binary.js';
import { AntigravityAcpClient, AntigravitySessionManager } from '../lib/acp-client.js';
import { AgyFastBridge } from '../lib/agy-fast-bridge.js';
import { readJsonBody } from '../lib/api/router.js';
import { registerSettingsRoutes } from '../lib/api/routes/settings.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { prepareQuotaHome } from '../lib/quota.js';
import { isMainModule as buildIsMain } from '../scripts/build-client.mjs';
import { isMainModule as lintIsMain } from '../scripts/lint-constraints.mjs';
import { checkOfficialManifests, OFFICIAL_MANIFEST_TARGETS } from '../scripts/check-official-manifests.mjs';

const officialUrl =
  'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.28-5974023193100288/windows-x64/cli_windows_x64.exe';
const manifest = (url = officialUrl, version = '1.5.28') => ({
  version, url, sha512: 'a'.repeat(128),
});

test('release metadata and publication whitelist match Node 24', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const market = JSON.parse(readFileSync(new URL('../market-index.json', import.meta.url), 'utf8'));
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  if (/-(?:beta|rc)\.\d+$/u.test(pkg.version)) {
    assert.equal(pkg.private, true);
    assert.equal(pkg.baseRelease, market.plugins[0].versions[0].version);
    assert.ok(!market.plugins[0].versions.some(v => v.version === pkg.version));
  } else {
    assert.equal(pkg.private, false);
    assert.ok([pkg.baseRelease, pkg.version].includes(market.plugins[0].versions[0].version));
  }
  assert.match(readme.split('\n')[0], new RegExp(`\\(v${pkg.version.replaceAll('.', '\\.')}\\)`));
  assert.equal(pkg.engines.node, market.plugins[0].versions[0].engines.node);
  assert.match(readme, /\*\*Node\.js\*\*：`>= 24`/u);
  const pinned = JSON.parse(readFileSync(new URL('../scripts/runtime.sha256.json', import.meta.url), 'utf8'));
  const previews = JSON.parse(readFileSync(new URL('../screenshots.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.files, [...Object.keys(pinned), 'README.md', 'README.en.md', 'NOTICE.md',
    'CHANGELOG.md', 'SUPPORT.md', 'screenshots.json', ...previews]);
  for (const file of pkg.files) assert.ok(existsSync(new URL('../' + file, import.meta.url)), file);
  for (const name of JSON.parse(readFileSync(new URL('../screenshots.json', import.meta.url), 'utf8'))) {
    assert.ok(existsSync(new URL(`../${name}`, import.meta.url)));
  }
});

test('official manifest accepts official multi-segment GCS paths and rejects downgrade, traversal, encoding, query, fragment, and alternate origin', () => {
  assert.ok(parseOfficialCliManifest(manifest()));
  assert.ok(
    parseOfficialCliManifest(
      manifest('https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-agy.exe', '1.5.20'),
    ),
  );
  assert.ok(parseOfficialCliManifest(manifest('https://storage.googleapis.com/antigravity-public/antigravity-cli/releases/2027/v2.0.0/windows/x64/agy.exe', '2.0.0')));
  assert.ok(parseOfficialCliManifest(manifest('https://storage.googleapis.com/antigravity-public/antigravity-cli/latest/agy.exe')));
  assert.ok(parseOfficialCliManifest(manifest('https://dl.google.com/antigravity/releases/2027/windows/x64/agy.exe')));
  for (const bad of [
    manifest(officialUrl, '1.5.0'),
    manifest('https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-123/../../../evil-bucket/agy.exe'),
    manifest('https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-123/%2e%2e/%2e%2e/evil/agy.exe'),
    manifest('https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-123//windows-x64/agy.exe'),
    manifest(`${officialUrl}?download=1`),
    manifest(`${officialUrl}#fragment`),
    manifest(officialUrl.replace('https:', 'http:')),
    manifest(officialUrl.replace('storage.googleapis.com', 'storage.googleapis.com.evil.test')),
    manifest(officialUrl.replace('cli_windows_x64.exe', 'agy\\.exe')),
    manifest(officialUrl.replace('cli_windows_x64.exe', 'agy\n.exe')),
    manifest('https://storage.googleapis.com/antigravity-public/antigravity-cli/' + 'x/'.repeat(16) + 'agy.exe'),
    manifest('https://storage.googleapis.com/antigravity-public/antigravity-cli/agy.exe/'),
    manifest('https://dl.google.com/antigravity/'),
    manifest(officialUrl + 'a'.repeat(513)),
  ]) assert.equal(parseOfficialCliManifest(bad), undefined);
});

test('CLI install failure points to the local binary path and environment override', async () => {
  const originalFetch = globalThis.fetch;
  const baseDir = join(tmpdir(), `agy-fallback-${randomUUID()}`);
  try {
    for (const response of [
      { ok: false, status: 500 },
      { ok: true, json: async () => manifest('https://third-party.example/agy.exe') },
    ]) {
      globalThis.fetch = async () => response;
      await assert.rejects(installOfficialAgyCli({ baseDir }), (err) => {
        assert.ok(err.message.includes(manualCliBinaryPath(baseDir)));
        assert.match(err.message, /DSH_ANTIGRAVITY_BINARY/u);
        return true;
      });
    }
    globalThis.fetch = async () => { throw new Error('offline'); };
    await assert.rejects(installOfficialAgyCli({ baseDir }), /DSH_ANTIGRAVITY_BINARY/u);
    let calls = 0;
    globalThis.fetch = async () => (++calls === 1
      ? { ok: true, json: async () => manifest() }
      : { ok: false, status: 503 });
    await assert.rejects(installOfficialAgyCli({ baseDir }), (err) => {
      assert.match(err.message, /HTTP 503/u);
      assert.ok(err.message.includes(manualCliBinaryPath(baseDir)));
      return true;
    });
  } finally { globalThis.fetch = originalFetch; }
});

test('official manifest watcher reports six healthy targets with injected fetch', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, method: options?.method || 'GET' });
    if (url.startsWith(OFFICIAL_MANIFEST_BASE)) {
      return { ok: true, json: async () => manifest() };
    }
    return { ok: true, status: 200, headers: { get: () => '1024' } };
  };
  const result = await checkOfficialManifests({ fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.checked.length, OFFICIAL_MANIFEST_TARGETS.length);
  assert.deepEqual(result.failures, []);
  assert.equal(requests.length, 12);
  assert.equal(requests.filter((request) => request.method === 'HEAD').length, 6);
});

test('official manifest watcher identifies third-party source and HEAD 404 by target', async () => {
  const fetchImpl = async (url, options) => {
    if (url.startsWith(OFFICIAL_MANIFEST_BASE)) {
      const badSource = url.endsWith('/windows_amd64.json');
      return { ok: true, json: async () => manifest(badSource ? 'https://third-party.example/agy.exe' : officialUrl) };
    }
    return { ok: false, status: 404, headers: { get: () => null } };
  };
  const result = await checkOfficialManifests({ fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.checked.length, 6);
  assert.equal(result.failures.length, 6);
  assert.deepEqual(result.failures[0].target, 'windows_amd64');
  assert.equal(result.failures[0].stage, 'parse');
  assert.ok(result.failures.slice(1).every((failure) => failure.stage === 'download' && /404/u.test(failure.message)));
});

test('official manifest watcher falls back from HEAD 405 and rejects oversized downloads', async () => {
  let rangeRequests = 0;
  const fetchImpl = async (url, options) => {
    if (url.startsWith(OFFICIAL_MANIFEST_BASE)) {
      return { ok: true, json: async () => manifest() };
    }
    if (options.method === 'HEAD') return { ok: false, status: 405 };
    assert.equal(options.headers.Range, 'bytes=0-0');
    rangeRequests += 1;
    return { ok: true, status: 206, headers: { get: () => String(MAX_CLI_DOWNLOAD_BYTES + 1) } };
  };
  const result = await checkOfficialManifests({ fetchImpl });
  assert.equal(rangeRequests, 6);
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 6);
  assert.ok(result.failures.every((failure) => /512 MiB/u.test(failure.message)));
});

test('CLI download rejects oversized content-length before replacement', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let replaced = false;
  globalThis.fetch = async () => (++calls === 1
    ? { ok: true, json: async () => manifest() }
    : { ok: true, headers: { get: () => String(MAX_CLI_DOWNLOAD_BYTES + 1) } });
  try {
    await assert.rejects(installOfficialAgyCli({
      baseDir: join(tmpdir(), `agy-download-${randomUUID()}`),
      beforeReplace: async () => { replaced = true; },
    }), /512 MiB/u);
    assert.equal(replaced, false);
  } finally { globalThis.fetch = originalFetch; }
});

test('CLI download rejects SHA mismatch before replacement', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let replaced = false;
  const payload = Buffer.from('not the signed CLI');
  assert.notEqual(createHash('sha512').update(payload).digest('hex'), manifest().sha512);
  globalThis.fetch = async () => (++calls === 1
    ? { ok: true, json: async () => manifest() }
    : { ok: true, headers: { get: () => String(payload.length) }, body: [payload] });
  try {
    await assert.rejects(installOfficialAgyCli({
      baseDir: join(tmpdir(), `agy-download-${randomUUID()}`),
      beforeReplace: async () => { replaced = true; },
    }), /SHA-512/u);
    assert.equal(replaced, false);
  } finally { globalThis.fetch = originalFetch; }
});

test('CLI stream rejects oversized body even without content-length', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1
    ? { ok: true, json: async () => manifest() }
    : { ok: true, headers: { get: () => null }, body: [ { length: MAX_CLI_DOWNLOAD_BYTES + 1, byteLength: MAX_CLI_DOWNLOAD_BYTES + 1 } ] });
  try {
    await assert.rejects(installOfficialAgyCli({
      baseDir: join(tmpdir(), `agy-download-${randomUUID()}`),
    }), /512 MiB/u);
  } finally { globalThis.fetch = originalFetch; }
});

test('readJsonBody accepts only object JSON and optional blank bodies', async () => {
  const request = (raw) => ({ text: async () => raw });
  assert.deepEqual(await readJsonBody(request(' \n '), { optional: true }), { ok: true, body: {} });
  assert.equal((await readJsonBody(request(' \n '))).ok, false);
  assert.deepEqual(await readJsonBody(request('{"a":1}')), { ok: true, body: { a: 1 } });
  for (const raw of ['{', 'null', '[]', '12', '"text"']) {
    assert.deepEqual(await readJsonBody(request(raw), { optional: true }),
      { ok: false, error: 'Invalid JSON request body.' });
  }
});

test('optional settings route returns HTTP 400 for malformed nonempty JSON', async () => {
  const routes = new Map();
  registerSettingsRoutes({ register: (route) => routes.set(route.path, route) }, {
    snapOf: async () => ({ ok: true }),
  });
  const result = await routes.get('/api/antigravity-acp/failover/toggle').handler({ text: async () => '{' });
  assert.equal(result.status, 400);
  assert.deepEqual(await result.json(), { ok: false, error: 'Invalid JSON request body.' });
});

test('client API can return HTTP-success business errors only when explicitly allowed', async () => {
  const source = readFileSync(new URL('../src/client/api-and-theme.js', import.meta.url), 'utf8');
  const context = {
    exports: {},
    fetch: async () => new Response(JSON.stringify({ ok: false, failedCount: 1 }), { status: 200 }),
    setTimeout, clearTimeout, AbortController,
  };
  runInNewContext(source, context);
  await assert.rejects(context.exports.callApi('/quota/refresh-all'), /请求失败/u);
  const data = await context.exports.callApi('/quota/refresh-all', 'POST', {}, { allowBusinessError: true });
  assert.equal(data.failedCount, 1);
});

test('both CLI scripts recognize their own path as main module', () => {
  const buildPath = new URL('../scripts/build-client.mjs', import.meta.url);
  const lintPath = new URL('../scripts/lint-constraints.mjs', import.meta.url);
  assert.equal(buildIsMain(buildPath.href, fileURLToPath(buildPath)), true);
  assert.equal(lintIsMain(lintPath.href, fileURLToPath(lintPath)), true);
  assert.equal(buildIsMain(buildPath.href, fileURLToPath(lintPath)), false);
});

test('disposing profile cannot schedule or synchronously recreate warm files', () => {
  const profileDir = join(tmpdir(), `agy-disposing-${randomUUID()}`);
  const manager = new AntigravitySessionManager({ profileDir, disablePrewarm: true });
  manager.beginProfileDisposal(profileDir);
  manager._scheduleSavePersistedWarmSessions();
  manager._savePersistedWarmSessions();
  manager._savePrewarmTemplate({ systemToolsHash: 'hash', cwd: process.cwd() });
  assert.equal(manager._warmSaveTimer, undefined);
  assert.equal(manager._warmSaveDirty, false);
  assert.equal(existsSync(profileDir), false);
});

test('quota sandbox keeps a newer refreshed token and copies mtime when source advances', () => {
  const rootDir = join(tmpdir(), `agy-quota-${randomUUID()}`);
  const profile = join(rootDir, 'profile');
  const sourceDir = join(profile, 'antigravity-acp');
  const quotaRoot = join(rootDir, 'quota-home');
  mkdirSync(sourceDir, { recursive: true });
  const source = join(sourceDir, 'antigravity-oauth-token');
  try {
    writeFileSync(source, 'old');
    const oldAt = new Date(Date.now() - 60_000);
    utimesSync(source, oldAt, oldAt);
    const sandbox = prepareQuotaHome(profile, quotaRoot);
    const dest = join(sandbox, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    writeFileSync(dest, 'newer');
    const newerAt = new Date(Date.now() - 30_000);
    utimesSync(dest, newerAt, newerAt);
    prepareQuotaHome(profile, quotaRoot);
    assert.equal(readFileSync(dest, 'utf8'), 'newer');
    writeFileSync(source, 'latest');
    const latestAt = new Date(Date.now() + 30_000);
    utimesSync(source, latestAt, latestAt);
    prepareQuotaHome(profile, quotaRoot);
    assert.equal(readFileSync(dest, 'utf8'), 'latest');
    assert.ok(Math.abs(statSync(dest).mtimeMs - statSync(source).mtimeMs) < 1);
  } finally { rmSync(rootDir, { recursive: true, force: true }); }
});

test('external AgyFastBridge.stop clears shared startup promise', () => {
  const bridge = new AgyFastBridge();
  bridge.startupPromise = Promise.resolve();
  bridge.stop();
  assert.equal(bridge.startupPromise, undefined);
});

test('failed ACP initialize handshake releases the spawned child reference', async () => {
  const profileDir = join(tmpdir(), `agy-handshake-${randomUUID()}`);
  const client = new AntigravityAcpClient({
    executablePath: process.execPath, profileDir, cwd: process.cwd(),
  });
  try {
    await assert.rejects(client.start(2000));
    assert.equal(client.child, undefined);
  } finally { rmSync(profileDir, { recursive: true, force: true }); }
});

test('duplicate authorization code submission cannot clear the active login process', async () => {
  const manager = new AntigravitySessionManager({ profileDir: join(tmpdir(), `agy-code-${randomUUID()}`) });
  let complete;
  const child = {
    killed: false, exitCode: null, signalCode: null,
    stdin: { writable: true, write() {}, end() { this.writable = false; } },
    kill() { this.killed = true; },
  };
  manager.loginProcess = child;
  manager.loginPromise = new Promise((resolve) => { complete = resolve; });
  const first = manager.submitLoginCode('code-one');
  await assert.rejects(manager.submitLoginCode('code-two'), /正在验证授权码/u);
  assert.equal(manager.loginProcess, child);
  complete({ ok: false, error: 'invalid_grant' });
  await assert.rejects(first, /invalid_grant/u);
});

test('authenticate success immediately updates login state and account metadata', async () => {
  const oldStart = AntigravityAcpClient.prototype.start;
  const oldAuth = AntigravityAcpClient.prototype.authenticate;
  const oldClose = AntigravityAcpClient.prototype.close;
  AntigravityAcpClient.prototype.start = async () => ({});
  AntigravityAcpClient.prototype.authenticate = async () => ({ _meta: { antigravity: { tier: { name: ' Pro ' } } } });
  AntigravityAcpClient.prototype.close = function () { this.closed = true; };
  const events = [];
  const manager = new AntigravitySessionManager({
    profileDir: join(tmpdir(), `agy-auth-${randomUUID()}`),
    onAuthMetaChange: (meta, profile) => events.push({ meta, profile }),
  });
  manager.resolveBinary = () => ({ executablePath: 'fake-agy' });
  manager.loginState = { inProgress: true, authenticated: false, authorizationUrl: 'old', error: 'old' };
  try {
    await manager.ensureStreamClient();
    assert.equal(manager.loginState.authenticated, true);
    assert.equal(manager.loginState.inProgress, false);
    assert.equal(manager.loginState.authorizationUrl, undefined);
    assert.equal(manager.loginState.error, '');
    assert.deepEqual(events[0], { meta: { authenticated: true, tierName: 'Pro' }, profile: manager.profileDir });
  } finally {
    manager.resetStreamClient();
    AntigravityAcpClient.prototype.start = oldStart;
    AntigravityAcpClient.prototype.authenticate = oldAuth;
    AntigravityAcpClient.prototype.close = oldClose;
  }
});

test('network authenticate failure preserves auth while explicit failure revokes it', async () => {
  const oldStart = AntigravityAcpClient.prototype.start;
  const oldAuth = AntigravityAcpClient.prototype.authenticate;
  const oldClose = AntigravityAcpClient.prototype.close;
  AntigravityAcpClient.prototype.start = async () => ({});
  AntigravityAcpClient.prototype.close = function () { this.closed = true; };
  const events = [];
  const manager = new AntigravitySessionManager({
    profileDir: join(tmpdir(), `agy-auth-${randomUUID()}`),
    onAuthMetaChange: (meta) => events.push(meta),
  });
  manager.resolveBinary = () => ({ executablePath: 'fake-agy' });
  manager.loginState.authenticated = true;
  try {
    AntigravityAcpClient.prototype.authenticate = async () => { throw new Error('network timeout'); };
    await assert.rejects(manager.ensureStreamClient(), /network timeout/u);
    assert.equal(manager.loginState.authenticated, true);
    assert.deepEqual(events, []);
    AntigravityAcpClient.prototype.authenticate = async () => { throw new Error('HTTP 401'); };
    await assert.rejects(manager.ensureStreamClient(), /401/u);
    assert.equal(manager.loginState.authenticated, false);
    assert.deepEqual(events, [{ authenticated: false, tierName: '' }]);
  } finally {
    manager.resetStreamClient();
    AntigravityAcpClient.prototype.start = oldStart;
    AntigravityAcpClient.prototype.authenticate = oldAuth;
    AntigravityAcpClient.prototype.close = oldClose;
  }
});

test('binary install barrier delays new client startup and blocks login', async () => {
  const oldStart = AntigravityAcpClient.prototype.start;
  const oldAuth = AntigravityAcpClient.prototype.authenticate;
  const oldClose = AntigravityAcpClient.prototype.close;
  let starts = 0;
  AntigravityAcpClient.prototype.start = async () => { starts += 1; };
  AntigravityAcpClient.prototype.authenticate = async () => ({});
  AntigravityAcpClient.prototype.close = function () { this.closed = true; };
  const manager = new AntigravitySessionManager({ profileDir: join(tmpdir(), `agy-install-${randomUUID()}`) });
  manager.resolveBinary = () => ({ executablePath: 'fake-agy' });
  const release = manager.beginBinaryInstall();
  try {
    const pending = manager.ensureStreamClient();
    await assert.rejects(manager.startLogin(), /正在安装/u);
    await new Promise(setImmediate);
    assert.equal(starts, 0);
    release();
    await pending;
    assert.equal(starts, 1);
  } finally {
    release();
    manager.resetStreamClient();
    AntigravityAcpClient.prototype.start = oldStart;
    AntigravityAcpClient.prototype.authenticate = oldAuth;
    AntigravityAcpClient.prototype.close = oldClose;
  }
});

test('logout generation discards late authenticate success', async () => {
  const oldStart = AntigravityAcpClient.prototype.start;
  const oldAuth = AntigravityAcpClient.prototype.authenticate;
  const oldClose = AntigravityAcpClient.prototype.close;
  let completeAuth;
  let completeLogout;
  AntigravityAcpClient.prototype.start = async () => ({});
  AntigravityAcpClient.prototype.authenticate = () => new Promise((resolve) => { completeAuth = resolve; });
  AntigravityAcpClient.prototype.close = function () { this.closed = true; };
  const events = [];
  const manager = new AntigravitySessionManager({
    profileDir: join(tmpdir(), `agy-logout-${randomUUID()}`),
    onAuthMetaChange: (meta) => events.push(meta),
  });
  manager.resolveBinary = () => ({ executablePath: 'fake-agy' });
  manager._logoutProfile = () => new Promise((resolve) => { completeLogout = resolve; });
  try {
    const authentication = manager.ensureStreamClient();
    await new Promise(setImmediate);
    const logout = manager.logout();
    await new Promise(setImmediate);
    completeAuth({});
    await assert.rejects(authentication, /登出或删除/u);
    completeLogout({ authenticated: false });
    await logout;
    assert.equal(events.some((meta) => meta.authenticated === true), false);
  } finally {
    manager.resetStreamClient();
    AntigravityAcpClient.prototype.start = oldStart;
    AntigravityAcpClient.prototype.authenticate = oldAuth;
    AntigravityAcpClient.prototype.close = oldClose;
  }
});

test('main account stream 401 invalidates auth metadata and cached models', async () => {
  const profileDir = join(tmpdir(), `agy-main-auth-${randomUUID()}`);
  const changes = [];
  const invalidations = [];
  const accountStore = {
    getActive: () => ({ id: 'default', profileDir }),
    list: () => ({ accounts: [{ id: 'default', profileDir }] }),
    getSettings: () => ({ autoFailoverEnabled: false }),
    setAuthMeta: (meta, accountId) => changes.push({ meta, accountId }),
  };
  const manager = {
    profileDir, config: {},
    getLoginState: () => ({ authenticated: true, inProgress: false }),
    async *streamTurn() { throw new Error('HTTP 401 authentication required'); },
    resetStreamClient() {},
  };
  const adapter = new AntigravityLlmAdapter(manager, {
    accountStore,
    onAuthInvalidated: (event) => invalidations.push(event),
  });
  adapter.modelsByProfile.set(profileDir, [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }]);
  await assert.rejects(async () => {
    for await (const _event of adapter.stream({
      model: 'gemini-3-pro', messages: [{ role: 'user', content: 'hello' }],
    })) { /* consume */ }
  }, /401/u);
  assert.deepEqual(changes, [{ meta: { authenticated: false, tierName: '' }, accountId: 'default' }]);
  assert.deepEqual(invalidations, [{ accountId: 'default', profileDir }]);
  assert.equal(adapter.modelsByProfile.has(profileDir), false);
});
