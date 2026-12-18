import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { collectTurnImages, readTurnImages } from '../lib/tool-bridge.js';
import { defaultBaseDir, invalidateAgyBinaryCache, locateAgyBinary } from '../lib/agy-binary.js';
import { registerAuthRoutes } from '../lib/api/routes/auth.js';

const source = (name) => readFileSync(join(import.meta.dirname, '..', 'src', 'client', name), 'utf8');
const imageMessage = (size = 3) => [{ role: 'user', content: [
  { type: 'text', text: '请描述附件' }, { type: 'image', attachment: { size } },
] }];

async function consume(adapter, options = {}) {
  const events = [];
  for await (const event of adapter.stream({ messages: imageMessage(), ...options })) events.push(event);
  return events;
}

test('附图不可读、无图片类型或无读取器时明确失败；合法图片和纯文本照常发送', async () => {
  const blocks = collectTurnImages(imageMessage(), async () => {});
  await assert.rejects(readTurnImages(blocks, async () => { throw new Error('ENOENT'); }),
    (error) => error.code === 'ACP_IMAGE_UNAVAILABLE' && /图片读取失败.*本轮未发送/u.test(error.message));
  await assert.rejects(readTurnImages(blocks, async () => ({ data: Buffer.from('img') })),
    { code: 'ACP_IMAGE_UNAVAILABLE' });

  let sent = 0;
  const manager = { async *streamTurn({ promptBlocks }) {
    sent += 1;
    assert.equal(promptBlocks.filter((b) => b.type === 'image').length, 1);
    yield { kind: 'text', text: '收到图片' };
  } };
  const adapter = new AntigravityLlmAdapter(manager);
  adapter.setImageReader(async () => { throw new Error('ENOENT'); });
  await assert.rejects(consume(adapter), { code: 'ACP_IMAGE_UNAVAILABLE' });
  assert.equal(sent, 0, '不得只发送文字');
  adapter.setImageReader(async () => ({ data: Buffer.from('img') }));
  await assert.rejects(consume(adapter), { code: 'ACP_IMAGE_UNAVAILABLE' });
  assert.equal(sent, 0);
  adapter.setImageReader(undefined);
  await assert.rejects(consume(adapter), { code: 'ACP_IMAGE_UNAVAILABLE' });
  assert.equal(sent, 0);
  adapter.setImageReader(async () => ({ data: Buffer.from('img'), mimeType: 'image/png' }));
  assert.ok((await consume(adapter)).some((event) => event.type === 'finish'));
  assert.equal(sent, 1);

  const textManager = { async *streamTurn({ promptBlocks }) {
    assert.equal(promptBlocks.length, 1);
    yield { kind: 'text', text: '普通文本正常' };
  } };
  const textAdapter = new AntigravityLlmAdapter(textManager);
  assert.ok((await consume(textAdapter, { messages: [{ role: 'user', content: '你好' }] }))
    .some((event) => event.type === 'finish'));
});

test('延迟读图失败不会降级为纯文本成功', async () => {
  let sent = 0;
  const manager = { supportsDeferredImageBlocks: true, async *streamTurn({ imageBlocksPromise }) {
    await imageBlocksPromise;
    sent += 1;
    yield { kind: 'text', text: '不应出现' };
  } };
  const adapter = new AntigravityLlmAdapter(manager);
  adapter.setImageReader(async () => ({ data: Buffer.from('img'), mimeType: '' }));
  await assert.rejects(consume(adapter), { code: 'ACP_IMAGE_UNAVAILABLE' });
  assert.equal(sent, 0);
});

test('手动刷新状态走原刷新路由的轻量模式，并使 CLI 路径缓存失效', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-status-refresh-'));
  const old = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    LOCALAPPDATA: process.env.LOCALAPPDATA, PATH: process.env.PATH,
    DSH_ANTIGRAVITY_BINARY: process.env.DSH_ANTIGRAVITY_BINARY };
  const routes = new Map();
  let modelRefreshes = 0;
  let notifications = 0;
  try {
    delete process.env.DSH_ANTIGRAVITY_BINARY;
    process.env.HOME = join(root, 'home');
    process.env.XDG_DATA_HOME = join(root, 'xdg');
    process.env.LOCALAPPDATA = join(root, 'localappdata');
    const managedBase = process.platform === 'win32'
      ? join(root, 'localappdata', 'DSH-Antigravity-ACP')
      : process.platform === 'darwin'
        ? join(root, 'home', 'Library', 'Application Support', 'DSH-Antigravity-ACP')
        : join(root, 'xdg', 'dsh-antigravity-acp');
    assert.equal(defaultBaseDir(), managedBase);
    const pathDir = join(root, 'path');
    mkdirSync(pathDir);
    process.env.PATH = pathDir;
    const exe = process.platform === 'win32' ? 'agy.exe' : 'agy';
    writeFileSync(join(pathDir, exe), 'old');
    invalidateAgyBinaryCache();
    const snapOf = async (refreshModels, options) => {
      if (refreshModels) modelRefreshes++;
      return { ok: true, cli: locateAgyBinary(), skipModelProbe: options?.skipModelProbe === true };
    };
    registerAuthRoutes({ register: (route) => routes.set(route.path, route) }, {
      manager: {}, adapter: {}, quotaService: {}, clearFailoverBanner() {}, snapOf,
      notifyAdapterUpdated() { notifications++; },
    });
    assert.equal(locateAgyBinary()?.source, 'path');
    assert.equal(locateAgyBinary()?.executablePath, join(pathDir, exe));
    const managedDir = join(managedBase, 'bin');
    mkdirSync(managedDir, { recursive: true });
    writeFileSync(join(managedDir, exe), 'new');
    assert.equal(locateAgyBinary()?.source, 'path', '旧缓存复现');
    const route = routes.get('/api/antigravity-acp/refresh');
    const response = await route.handler(new Request('http://localhost/api/antigravity-acp/refresh', {
      method: 'POST', body: JSON.stringify({ cliOnly: true }),
    }));
    const data = await response.json();
    assert.equal(data.cli.source, 'local');
    assert.equal(data.cli.executablePath, join(managedDir, exe));
    assert.equal(locateAgyBinary()?.executablePath, join(managedDir, exe));
    assert.equal(data.skipModelProbe, true);
    assert.equal(modelRefreshes, 0);
    assert.equal(notifications, 0);
    await route.handler(new Request('http://localhost/api/antigravity-acp/refresh', { method: 'POST' }));
    assert.equal(modelRefreshes, 1, '原模型刷新行为保持');
    assert.equal(notifications, 1);

    const panel = {};
    const calls = [];
    const React = {
      Fragment: 'fragment', useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
      useRef: (value) => ({ current: value }), useEffect() {}, useCallback: (fn) => fn,
    };
    const h = (type, props, ...children) => ({ type, props, children });
    const quotaStore = new Proxy({ sharedQuotaCache: null, sharedQuotaAccountSerial: 0,
      sharedQuotaAccountId: undefined, sharedQuotaListeners: new Set() },
    { get: (obj, key) => key in obj ? obj[key] : () => false });
    new Function('__host', '__localRequire', 'exports', source('settings-panel.js'))(
      { React, h }, (name) => name === 'quota-store.js' ? quotaStore : {
        callApi: async (...args) => { calls.push(args); return { ok: true, cli: {} }; },
        theme: new Proxy({}, { get: () => '' }), styles: new Proxy({}, { get: () => () => ({}) }),
        formatCompactTokens: () => '',
      }, panel,
    );
    const tree = panel.AntigravitySettingsPanel();
    const findButton = (node) => {
      if (!node || typeof node !== 'object') return null;
      if (node.type === 'button' && node.children.includes('刷新状态')) return node;
      for (const child of node.children || []) { const found = findButton(child); if (found) return found; }
      return null;
    };
    const button = findButton(tree);
    assert.ok(button, '设置页确有手动刷新按钮');
    await button.props.onClick();
    assert.equal(calls[0][0], '/api/antigravity-acp/refresh');
    assert.equal(calls[0][1], 'POST');
    assert.deepEqual(calls[0][2], { cliOnly: true });
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    invalidateAgyBinaryCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test('发布入口 lib/client.js 中的设置页刷新按钮发送轻量 CLI 刷新请求', async () => {
  let bundle;
  const requests = [];
  const React = {
    Fragment: 'fragment', createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useRef: (value) => ({ current: value }), useEffect() {}, useCallback: (fn) => fn,
  };
  const fakeFetch = async (path, options) => {
    requests.push({ path, method: options.method, body: JSON.parse(options.body || '{}') });
    return { ok: true, status: 200, async json() { return { ok: true, cli: {}, auth: {}, activeAccountId: 'default' }; } };
  };
  new Function('window', 'fetch', readFileSync(join(import.meta.dirname, '..', 'lib', 'client.js'), 'utf8'))(
    { __ModuleLoader__: { load(spec) { bundle = spec; } } }, fakeFetch,
  );
  assert.equal(bundle.id, 'dsh-plugin-antigravity-acp');
  const entry = bundle.factory((name) => {
    if (name === 'react') return React;
    if (name === 'react-dom') throw new Error('not needed');
    throw new Error(`unexpected dependency: ${name}`);
  });
  let panel;
  entry.apply({ effect() {}, slots: {
    inject(_slot, register) { register(); },
    register(spec, component) { if (spec.name === 'settings.section') panel = component; },
  } });
  assert.equal(typeof panel, 'function');
  const findButton = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'button' && node.children.includes('刷新状态')) return node;
    for (const child of node.children || []) { const found = findButton(child); if (found) return found; }
    return null;
  };
  const button = findButton(panel());
  assert.ok(button);
  await button.props.onClick();
  assert.deepEqual(requests, [{ path: '/api/antigravity-acp/refresh', method: 'POST', body: { cliOnly: true } }]);
});

test('旧 ACP 合并提示超限在读图前拒绝；支持 append 时独立预算允许同样输入', async () => {
  const MiB = 1024 * 1024;
  const options = { systemPrompt: 's'.repeat(24 * MiB), messages: [{ role: 'user', content: [
    { type: 'text', text: 't'.repeat(4 * MiB) }, { type: 'image', attachment: { size: 256_000_000 } },
  ] }] };
  for (const supports of [false, true]) {
    let probes = 0;
    let reads = 0;
    let turns = 0;
    const manager = {
      async supportsSystemPromptAppend() { probes++; return supports; },
      async *streamTurn({ fallbackPrompt, promptBlocks, systemPromptAppend }) {
        turns++;
        assert.ok(fallbackPrompt().length > promptBlocks[0].text.length);
        assert.ok(systemPromptAppend.length >= 24 * MiB);
        yield { kind: 'text', text: '发送成功' };
      },
    };
    const adapter = new AntigravityLlmAdapter(manager);
    adapter.setImageReader(async () => { reads++; return { data: Buffer.from('x'), mimeType: 'image/png' }; });
    if (!supports) {
      await assert.rejects(consume(adapter, options), { code: 'ACP_WRITE_TOO_LARGE' });
      assert.equal(reads, 0);
      assert.equal(turns, 0);
    } else {
      assert.ok((await consume(adapter, options)).some((event) => event.type === 'finish'));
      assert.equal(reads, 1);
      assert.equal(turns, 1);
    }
    assert.equal(probes, 1);
  }
});

test('斜杠命令恢复为真实路径时 aria-label 恢复原值或原本不存在状态', () => {
  const buttons = [null, '', '原始标签'].map((label) => {
    const attrs = { title: '/foo' };
    if (label !== null) attrs['aria-label'] = label;
    const message = { getAttribute: (key) => key === 'data-provider' ? 'antigravity-acp' : null };
    return { nodeType: 1, tagName: 'BUTTON', className: '_fileMention_', isConnected: true,
      dataset: {}, textContent: '/foo',
      getAttribute: (key) => Object.hasOwn(attrs, key) ? attrs[key] : null,
      setAttribute: (key, value) => { attrs[key] = value; },
      removeAttribute: (key) => { delete attrs[key]; },
      closest: () => message,
    };
  });
  let observe;
  class MutationObserver {
    constructor(callback) { observe = callback; }
    observe() {}
    disconnect() {}
  }
  const body = { nodeType: 1, tagName: 'DIV', isConnected: true, getElementsByTagName: () => buttons };
  const document = { body, head: { appendChild(node) { node.parentNode = { removeChild() {} }; } },
    getElementById: () => null, createElement: () => ({}),
    addEventListener() {}, removeEventListener() {},
  };
  const fix = {};
  new Function('exports', 'document', 'MutationObserver', 'requestAnimationFrame',
    source('non-file-mention-fix.js'))(fix, document, MutationObserver, (callback) => { callback(); return 1; });
  const cleanup = fix.installNonFileMentionFix();
  for (const button of buttons) {
    assert.equal(button.dataset.dshNonfileCode, '1');
    assert.equal(button.getAttribute('aria-label'), '/foo');
    button.setAttribute('title', '/usr/local/bin/agy');
  }
  observe([{ type: 'childList', addedNodes: buttons }]);
  for (const [index, button] of buttons.entries()) {
    assert.equal(button.dataset.dshNonfileCode, undefined);
    assert.equal(button.getAttribute('aria-label'), [null, '', '原始标签'][index]);
  }
  cleanup();
});
