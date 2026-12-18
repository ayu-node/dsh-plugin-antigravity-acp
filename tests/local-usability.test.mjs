import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { AntigravityAcpClient } from '../lib/acp-client.js';

const clientSource = (name) => readFileSync(join(import.meta.dirname, '..', 'src', 'client', name), 'utf8');

test('刷新模型目录不重置正在服务回答的常驻 ACP 客户端', async () => {
  let resets = 0;
  let resolveCatalog;
  const manager = {
    profileDir: 'local-profile',
    resetStreamClient() { resets += 1; },
    fetchCatalog: () => new Promise((resolve) => { resolveCatalog = resolve; }),
  };
  const adapter = new AntigravityLlmAdapter(manager);
  const activeAnswer = { streaming: true };
  const refreshed = adapter.refreshModels();
  assert.equal(resets, 0);
  assert.equal(activeAnswer.streaming, true);
  resolveCatalog({ models: [{ modelId: 'local-new', name: 'Local New' }], configOptions: [] });
  assert.deepEqual((await refreshed).map((m) => m.id), ['local-new']);
  assert.equal(resets, 0);
});

test('ACP 假 Writable 背压下按序等待 drain、限制待写字节并丢弃已取消请求', async () => {
  const writes = [];
  const callbacks = [];
  const stdin = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      writes.push(String(chunk));
      callbacks.push(callback);
    },
  });
  const client = new AntigravityAcpClient({
    executablePath: 'synthetic', profileDir: 'synthetic', cwd: '.', maxPendingWriteBytes: 200,
  });
  client.child = { stdin };
  const first = client.request('first', {});
  const cancelled = new AbortController();
  const second = client.request('second', {}, 30000, cancelled.signal);
  assert.equal(writes.length, 1);
  assert.ok(client.queuedWriteBytes > 0);
  cancelled.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.equal(client.queuedWriteBytes, 0);
  const tooLarge = client.request('large', { value: 'x'.repeat(300) });
  await assert.rejects(tooLarge, /单条请求超过/u);
  client.notify('after', {});
  client.notify('after-two', {});
  assert.equal(writes.length, 1);
  callbacks.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes.length, 2);
  assert.match(writes[1], /"method":"after"/u);
  assert.ok(!writes.some((line) => line.includes('"method":"second"')));
  callbacks.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes.length, 3);
  assert.match(writes[2], /"method":"after-two"/u);
  client._handleStdoutLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
  assert.deepEqual(await first, { ok: true });
  callbacks.shift()();
});

test('共享额度查询可单独取消等待；最后一个等待者取消时终止底层请求', async () => {
  const pending = [];
  const api = (path, method, body, options) => new Promise((resolve, reject) => {
    const item = { path, resolve, signal: options.signal };
    pending.push(item);
    options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  const store = {};
  new Function('__host', '__localRequire', 'exports', clientSource('quota-store.js'))(
    { h: () => null }, () => ({ callApi: api, theme: {} }), store,
  );
  const a = new AbortController();
  const b = new AbortController();
  const one = store.loadSharedQuota(true, false, a.signal);
  const two = store.loadSharedQuota(true, false, b.signal);
  assert.equal(pending.length, 1);
  a.abort();
  await assert.rejects(one, { name: 'AbortError' });
  assert.equal(pending[0].signal.aborted, false);
  pending[0].resolve({ accountId: 'A', quota: { rows: [{ remaining: 42 }], updatedAt: new Date().toISOString() } });
  assert.equal((await two).quota.rows[0].remaining, 42);

  const lone = new AbortController();
  const abandoned = store.loadSharedQuota(true, false, lone.signal);
  assert.equal(pending.length, 2);
  lone.abort();
  await assert.rejects(abandoned, { name: 'AbortError' });
  assert.equal(pending[1].signal.aborted, true);
});

test('设置页 API 读取的超时与关闭信号中止本地模拟 fetch', async () => {
  const api = {};
  let observedSignal;
  const fetch = (_path, options) => new Promise((_resolve, reject) => {
    observedSignal = options.signal;
    options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  new Function('exports', 'fetch', clientSource('api-and-theme.js'))(api, fetch);
  await assert.rejects(api.callApi('/synthetic', 'GET', undefined, { timeoutMs: 10 }), /请求超时/u);
  assert.equal(observedSignal.aborted, true);
  const closed = new AbortController();
  const waiting = api.callApi('/synthetic', 'GET', undefined, { signal: closed.signal, timeoutMs: 1000 });
  closed.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(observedSignal.aborted, true);
});

test('文件链接修正仅触及明确标记的插件消息，不监听普通键盘事件', () => {
  const listeners = new Map();
  const makeButton = (provider) => {
    const attrs = { title: '/api/example' };
    const message = { getAttribute: (key) => key === 'data-provider' ? provider : key === 'data-message-id' ? 'm1' : null };
    return {
      nodeType: 1, tagName: 'BUTTON', className: '_fileMention_', dataset: {}, textContent: '/api/example',
      getAttribute: (key) => attrs[key] ?? null,
      setAttribute: (key, value) => { attrs[key] = value; },
      removeAttribute: (key) => { delete attrs[key]; },
      closest: (selector) => selector.includes('data-message-id') ? message : null,
    };
  };
  const own = makeButton('antigravity-acp');
  const foreign = makeButton('another-provider');
  const body = { nodeType: 1, tagName: 'DIV', isConnected: true, getElementsByTagName: () => [own, foreign] };
  const document = {
    body, head: { appendChild: (node) => { node.parentNode = { removeChild() {} }; } },
    getElementById: () => null,
    createElement: () => ({}),
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: (name) => listeners.delete(name),
  };
  const fix = {};
  new Function('exports', 'document', clientSource('non-file-mention-fix.js'))(fix, document);
  const cleanup = fix.installNonFileMentionFix();
  assert.equal(own.dataset.dshNonfileCode, '1');
  assert.equal(foreign.dataset.dshNonfileCode, undefined);
  assert.equal(own.getAttribute('tabindex'), null);
  assert.equal(listeners.has('keydown'), false);
  let stopped = false;
  listeners.get('click')({ target: { closest: () => foreign }, preventDefault: () => { stopped = true; } });
  assert.equal(stopped, false);
  cleanup();
});
