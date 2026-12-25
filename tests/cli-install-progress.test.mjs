import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installOfficialAgyCli } from '../lib/agy-binary.js';
import { registerCliRoutes } from '../lib/api/routes/cli.js';

const windows = { skip: process.platform !== 'win32' };
const payload = Buffer.from('new-official-cli-bytes');
const manifest = {
  version: '1.6.4',
  url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4/windows-x64/cli.exe',
  sha512: createHash('sha512').update(payload).digest('hex'),
};
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
function setup(t, old = 'old-cli') {
  const root = mkdtempSync(join(tmpdir(), 'agy-progress-'));
  const executablePath = join(root, 'selected.exe');
  writeFileSync(executablePath, old);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, executablePath };
}
function mockFetch(t, download) {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (...args) => {
    count++;
    return args[0].endsWith('.json') ? Response.json(manifest) : download(...args);
  });
  return () => count;
}
function bodyResponse(body = [payload], length = payload.length) {
  return { ok: true, headers: new Headers(length == null ? {} : { 'content-length': String(length) }), body };
}
function routes(executablePath, overrides = {}) {
  const events = [];
  const handlers = new Map();
  const deps = {
    manager: {
      config: { binaryPath: executablePath },
      beginBinaryInstall: () => { events.push('binary-block'); return () => events.push('binary-release'); },
      resetAllClientsAsync: async () => events.push('reset'),
    },
    quotaService: {
      acquireGlobalBarrier: async () => { events.push('quota-block'); return () => events.push('quota-release'); },
      clearCache: () => events.push('quota-clear'),
    },
    adapter: { clearModels: () => events.push('models-clear') },
    snapOf: async () => ({ ok: true }),
    ...overrides,
  };
  registerCliRoutes({ register: route => handlers.set(route.path, route.handler) }, deps);
  return {
    install: signal => handlers.get('/api/antigravity-acp/cli/install')({ signal }),
    progress: async () => (await (await handlers.get('/api/antigravity-acp/cli/install/progress')()).json()).progress,
    events, deps,
  };
}

test('stream reports actual written bytes and never reports installation complete before replacement', windows, async t => {
  const { executablePath } = setup(t);
  mockFetch(t, async () => bodyResponse([payload.subarray(0, 5), payload.subarray(5)]));
  const progress = [];
  await installOfficialAgyCli({ executablePath, onProgress: step => progress.push(step) });
  assert.equal(progress[0].phase, 'manifest');
  assert.equal(progress[1].phase, 'checking');
  const chunks = progress.filter(p => p.phase === 'downloading' && p.downloadedBytes > 0);
  assert.deepEqual(chunks.map(p => p.downloadedBytes), [5, payload.length]);
  assert.ok(chunks.every(p => p.totalBytes === payload.length && p.percent < 100));
  assert.ok(progress.some(p => p.phase === 'verifying'));
  assert.equal(progress.at(-1).phase, 'replacing');
  assert.deepEqual(readFileSync(executablePath), payload);
});

test('unknown content length stays indeterminate while exposing actual bytes', windows, async t => {
  const { executablePath } = setup(t);
  mockFetch(t, async () => bodyResponse([payload], null));
  const progress = [];
  await installOfficialAgyCli({ executablePath, onProgress: step => progress.push(step) });
  const download = progress.filter(p => p.phase === 'downloading');
  assert.ok(download.length >= 2);
  assert.ok(download.every(p => p.totalBytes === null && p.percent === null));
  assert.equal(download.at(-1).downloadedBytes, payload.length);
});

test('progress observer errors do not bypass integrity checking or abort a valid install', windows, async t => {
  const { executablePath } = setup(t);
  mockFetch(t, async () => bodyResponse());
  const installed = await installOfficialAgyCli({ executablePath, onProgress() { throw new Error('observer failed'); } });
  assert.equal(installed.executablePath, executablePath);
  assert.deepEqual(readFileSync(executablePath), payload);
});

test('read-only progress tracks the same operation through download, finalization and restart reminder', windows, async t => {
  const { executablePath } = setup(t);
  const bodyPaused = deferred(), releaseBody = deferred(), snapshotStarted = deferred(), releaseSnapshot = deferred();
  t.after(() => { releaseBody.resolve(); releaseSnapshot.resolve(); });
  const requests = mockFetch(t, async () => bodyResponse((async function* () {
    yield payload.subarray(0, 5);
    bodyPaused.resolve();
    await releaseBody.promise;
    yield payload.subarray(5);
  })()));
  const api = routes(executablePath, {
    snapOf: async (refresh, options) => {
      assert.equal(refresh, false);
      assert.equal(options.skipModelProbe, true);
      snapshotStarted.resolve();
      await releaseSnapshot.promise;
      return { ok: true };
    },
  });
  assert.equal((await api.progress()).phase, 'idle');
  assert.equal(requests(), 0);
  const installing = api.install(new AbortController().signal);
  await bodyPaused.promise;
  const during = await api.progress();
  assert.equal(during.phase, 'downloading');
  assert.equal(during.running, true);
  assert.equal(during.downloadedBytes, 5);
  assert.equal(during.totalBytes, payload.length);
  assert.equal(during.restartRequired, false);
  assert.ok(during.operationId);
  assert.equal(requests(), 2);
  const duplicate = await api.install(new AbortController().signal);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).progress.operationId, during.operationId);
  releaseBody.resolve();
  await snapshotStarted.promise;
  const finalizing = await api.progress();
  assert.equal(finalizing.phase, 'finalizing');
  assert.equal(finalizing.percent, null);
  assert.equal(finalizing.restartRequired, false);
  assert.deepEqual(readFileSync(executablePath), payload);
  releaseSnapshot.resolve();
  const result = await (await installing).json();
  assert.equal(result.restartRequired, true);
  assert.equal(result.progress.operationId, during.operationId);
  assert.equal(result.progress.phase, 'completed');
  assert.equal(result.progress.percent, 100);
  assert.equal(result.progress.running, false);
  assert.equal(result.progress.restartRequired, true);
  assert.equal((await api.progress()).phase, 'completed');
  assert.equal(requests(), 2);
});

test('unchanged official bytes complete verification without redownload and still request DSH restart', windows, async t => {
  const { executablePath } = setup(t, payload);
  const requests = mockFetch(t, async () => { assert.fail('same hash must not download'); });
  const api = routes(executablePath);
  const result = await (await api.install(new AbortController().signal)).json();
  assert.equal(result.progress.phase, 'completed');
  assert.equal(result.progress.percent, 100);
  assert.equal(result.progress.downloadedBytes, 0);
  assert.equal(result.restartRequired, true);
  assert.equal(requests(), 1);
  assert.ok(api.events.includes('reset'));
});

test('failed download remains retryable and never reports completion or restart required', windows, async t => {
  const { executablePath, root } = setup(t);
  let fail = true;
  mockFetch(t, async () => fail ? { ok: false, status: 503 } : bodyResponse());
  const api = routes(executablePath);
  await assert.rejects(api.install(new AbortController().signal), /503/);
  const failed = await api.progress();
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.running, false);
  assert.equal(failed.percent, null);
  assert.equal(failed.restartRequired, false);
  assert.match(failed.error, /503/);
  assert.equal(readFileSync(executablePath, 'utf8'), 'old-cli');
  assert.deepEqual(readdirSync(root), ['selected.exe']);
  fail = false;
  const retry = await (await api.install(new AbortController().signal)).json();
  assert.equal(retry.progress.phase, 'completed');
  assert.notEqual(retry.progress.operationId, failed.operationId);
});

test('abort marks cancelled, preserves installed bytes and releases the single-flight guard', windows, async t => {
  const { executablePath, root } = setup(t);
  const paused = deferred(), release = deferred();
  t.after(() => release.resolve());
  mockFetch(t, async () => bodyResponse((async function* () {
    paused.resolve();
    await release.promise;
    yield payload;
  })()));
  const api = routes(executablePath);
  const controller = new AbortController();
  const installing = api.install(controller.signal);
  const rejected = assert.rejects(installing, /取消|abort/i);
  await paused.promise;
  controller.abort();
  release.resolve();
  await rejected;
  const state = await api.progress();
  assert.equal(state.phase, 'cancelled');
  assert.equal(state.running, false);
  assert.equal(state.restartRequired, false);
  assert.equal(state.percent, null);
  assert.equal(readFileSync(executablePath, 'utf8'), 'old-cli');
  assert.deepEqual(readdirSync(root), ['selected.exe']);
});

for (const cancelled of [false, true]) {
  test(`successful install keeps process restart reminder through later ${cancelled ? 'cancelled' : 'failed'} retry`, windows, async t => {
    const { executablePath } = setup(t);
    mockFetch(t, async () => bodyResponse());
    const api = routes(executablePath);
    const first = await (await api.install(new AbortController().signal)).json();
    assert.equal(first.progress.restartRequired, true);
    const paused = deferred(), release = deferred();
    t.after(() => release.resolve());
    t.mock.method(globalThis, 'fetch', async () => {
      paused.resolve();
      await release.promise;
      return { ok: false, status: 503 };
    });
    const controller = new AbortController();
    const installing = api.install(controller.signal);
    const rejected = assert.rejects(installing);
    await paused.promise;
    const running = await api.progress();
    assert.equal(running.running, true);
    assert.equal(running.restartRequired, true, 'a new operation must retain the process restart latch');
    assert.notEqual(running.operationId, first.progress.operationId);
    if (cancelled) controller.abort();
    release.resolve();
    await rejected;
    const terminal = await api.progress();
    assert.equal(terminal.phase, cancelled ? 'cancelled' : 'failed');
    assert.equal(terminal.restartRequired, true);
    assert.deepEqual(readFileSync(executablePath), payload);
    assert.equal((await routes(executablePath).progress()).restartRequired, false, 'new process state starts without a reminder');
  });
}

test('reset failure releases both barriers and retains the old file before a successful retry', windows, async t => {
  const { executablePath, root } = setup(t);
  mockFetch(t, async () => bodyResponse());
  const api = routes(executablePath);
  api.deps.manager.resetAllClientsAsync = async () => { throw new Error('reset failed'); };
  await assert.rejects(api.install(new AbortController().signal), /reset failed/);
  assert.equal((await api.progress()).phase, 'failed');
  assert.deepEqual(api.events, ['binary-block', 'quota-block', 'quota-release', 'binary-release']);
  assert.equal(readFileSync(executablePath, 'utf8'), 'old-cli');
  assert.deepEqual(readdirSync(root), ['selected.exe']);
  api.deps.manager.resetAllClientsAsync = async () => {};
  const retried = await (await api.install(new AbortController().signal)).json();
  assert.equal(retried.progress.phase, 'completed');
});
