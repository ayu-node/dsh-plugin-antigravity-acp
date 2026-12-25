import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { installOfficialAgyCli, CLI_DOWNLOAD_TIMEOUT_MS, locateAgyBinary, killProcessTreeAsync } from '../lib/agy-binary.js';
import { registerCliRoutes } from '../lib/api/routes/cli.js';

const payload = Buffer.from('official-cli-test-payload');
const manifest = () => ({ version: '1.6.4', url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4/windows-x64/cli.exe', sha512: createHash('sha512').update(payload).digest('hex') });
const windows = { skip: process.platform !== 'win32' };
function root(t) {
  const path = mkdtempSync(join(tmpdir(), 'agy-cli-update-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
function fixtureFetch(t, { failDownload = false, requests = [] } = {}) {
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url.endsWith('.json')) return Response.json(manifest());
    return failDownload ? { ok: false, status: 503 } : {
      ok: true, headers: new Headers({ 'content-length': String(payload.length) }), body: [payload],
    };
  });
  return requests;
}

// Windows 发布物本身就是 EXE，以下测试不需要执行合成二进制。
test('unchanged official executable is SHA-512 verified without downloading or replacing', windows, async t => {
  const baseDir = root(t);
  mkdirSync(join(baseDir, 'bin'));
  writeFileSync(join(baseDir, 'bin', 'agy.exe'), payload);
  const requests = fixtureFetch(t);
  const result = await installOfficialAgyCli({ baseDir, beforeReplace: async () => assert.fail('unchanged executable should not be replaced') });
  assert.equal(result.version, '1.6.4');
  assert.equal(requests.length, 1);
  assert.deepEqual(readFileSync(result.executablePath), payload);
  assert.deepEqual(readdirSync(join(baseDir, 'bin')), ['agy.exe']);
});

test('update replaces the selected executable in its existing directory and keeps its filename', windows, async t => {
  const baseDir = root(t);
  const executablePath = join(baseDir, 'custom-cli', 'chosen-agy.exe');
  mkdirSync(dirname(executablePath));
  writeFileSync(executablePath, 'old-cli');
  fixtureFetch(t);
  let closed = false;
  const result = await installOfficialAgyCli({ baseDir, executablePath, beforeReplace: async () => {
    assert.equal(readFileSync(executablePath, 'utf8'), 'old-cli');
    closed = true;
  } });
  assert.equal(closed, true);
  assert.equal(result.executablePath, executablePath);
  assert.deepEqual(readFileSync(executablePath), payload);
  assert.deepEqual(readdirSync(dirname(executablePath)), ['chosen-agy.exe']);
  assert.equal(existsSync(join(baseDir, 'bin')), false);
});

test('slow download survives the former 120 second limit', windows, async t => {
  const baseDir = root(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let releaseBody, bodyStarted;
  const gate = new Promise(resolve => { releaseBody = resolve; });
  const started = new Promise(resolve => { bodyStarted = resolve; });
  let downloadSignal;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('.json')) return Response.json(manifest());
    downloadSignal = options.signal;
    return { ok: true, headers: new Headers(), body: (async function* () {
      bodyStarted();
      await gate;
      if (downloadSignal.aborted) throw downloadSignal.reason;
      yield payload;
    })() };
  });
  const installing = installOfficialAgyCli({ baseDir });
  await started;
  t.mock.timers.tick(180_000);
  assert.equal(downloadSignal.aborted, false);
  releaseBody();
  assert.deepEqual(readFileSync((await installing).executablePath), payload);
});

test('new total deadline still cancels and preserves the installed file', windows, async t => {
  const baseDir = root(t);
  mkdirSync(join(baseDir, 'bin'));
  writeFileSync(join(baseDir, 'bin', 'agy.exe'), 'old-cli');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let bodyStarted;
  const started = new Promise(resolve => { bodyStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('.json')) return Response.json(manifest());
    return { ok: true, headers: new Headers(), body: (async function* () {
      bodyStarted();
      await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
    })() };
  });
  const installing = installOfficialAgyCli({ baseDir });
  const rejected = assert.rejects(installing, /600s/);
  await started;
  t.mock.timers.tick(CLI_DOWNLOAD_TIMEOUT_MS + 1);
  await rejected;
  assert.equal(readFileSync(join(baseDir, 'bin', 'agy.exe'), 'utf8'), 'old-cli');
  assert.deepEqual(readdirSync(join(baseDir, 'bin')), ['agy.exe']);
});

function cliRoute(deps) {
  let handler;
  registerCliRoutes({ register: route => {
    if (route.path === '/api/antigravity-acp/cli/install') handler = route.handler;
  } }, deps);
  return handler;
}
function routeDeps(executablePath, events) {
  let resets = 0;
  let blocked = false;
  const manager = {
    config: { binaryPath: executablePath },
    beginBinaryInstall() {
      blocked = true;
      events.push('block');
      return () => {
        assert.equal(manager.config.binaryPath, executablePath);
        assert.deepEqual(readFileSync(executablePath), payload);
        events.push('unblock');
        blocked = false;
      };
    },
    cancelLogin() { assert.fail('async reset must retain the login process handle until awaited'); },
    async resetAllClientsAsync() { assert.equal(blocked, true); resets++; events.push('reset'); },
  };
  return {
    manager,
    quotaService: {
      async acquireGlobalBarrier() { events.push('quota-block'); return () => events.push('quota-unblock'); },
      clearCache() { assert.equal(blocked, true); events.push('quota-clear'); },
    },
    adapter: { clearModels(all) { assert.equal(all, true); assert.equal(blocked, true); events.push('model-clear'); } },
    notifyAdapterUpdated() { assert.equal(blocked, false); events.push('notify'); },
    async snapOf(refreshModels, options) {
      assert.equal(refreshModels, false);
      assert.equal(options?.skipModelProbe, true);
      assert.equal(blocked, false);
      events.push('snapshot');
      return { ok: true, cli: locateAgyBinary(manager.config.binaryPath), resets };
    },
  };
}

for (const unchanged of [false, true]) {
  test(`install route switches connections to the selected CLI after ${unchanged ? 'same-hash verification' : 'in-place replacement'}`, windows, async t => {
    const baseDir = root(t);
    const executablePath = join(baseDir, 'cli', 'agy.exe');
    mkdirSync(dirname(executablePath));
    writeFileSync(executablePath, unchanged ? payload : 'old-cli');
    const requests = fixtureFetch(t);
    const events = [];
    const deps = routeDeps(executablePath, events);
    const response = await cliRoute(deps)({ signal: new AbortController().signal });
    const body = await response.json();
    assert.equal(body.installed.executablePath, executablePath);
    assert.equal(body.cli.executablePath, executablePath);
    assert.equal(body.installed.version, '1.6.4');
    assert.equal(body.resets, 1);
    assert.equal(requests.length, unchanged ? 1 : 2);
    assert.deepEqual(readFileSync(executablePath), payload);
    assert.deepEqual(events, ['block', 'quota-block', 'reset', 'quota-clear', 'model-clear', 'quota-unblock', 'unblock', 'notify', 'snapshot']);
  });
}

test('failed download leaves the selected CLI and existing connections intact', windows, async t => {
  const baseDir = root(t);
  const executablePath = join(baseDir, 'agy.exe');
  writeFileSync(executablePath, 'old-cli');
  fixtureFetch(t, { failDownload: true });
  const events = [];
  const deps = routeDeps(executablePath, events);
  await assert.rejects(cliRoute(deps)({ signal: new AbortController().signal }), /HTTP 503/);
  assert.equal(readFileSync(executablePath, 'utf8'), 'old-cli');
  assert.deepEqual(events, []);
  assert.deepEqual(readdirSync(baseDir), ['agy.exe']);
});

test('process close deadline terminates the still-live child before releasing the waiter', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  const child = Object.assign(new EventEmitter(), {
    killed: true, exitCode: null, signalCode: null,
    kill(signal) { events.push(signal); },
  });
  const closing = killProcessTreeAsync(child, 50).then(() => events.push('released'));
  t.mock.timers.tick(51);
  await closing;
  assert.deepEqual(events, ['SIGKILL', 'released']);
  assert.equal(child.listenerCount('close'), 0);
  assert.equal(child.listenerCount('exit'), 0);
});

test('browser install timeout leaves time for manifest and connection switching', () => {
  const source = readFileSync(new URL('../src/client/api-and-theme.js', import.meta.url), 'utf8');
  const timeout = Number(source.match(/includes\("\/cli\/install"\)\s*\?\s*(\d+)/)[1]);
  assert.ok(timeout >= CLI_DOWNLOAD_TIMEOUT_MS + 60_000);
});
