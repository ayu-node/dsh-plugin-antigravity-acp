import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravitySessionManager } from '../lib/acp-client.js';
import { installOfficialAgyCli, OFFICIAL_MANIFEST_BASE, officialCliTarget, parseOfficialCliManifest } from '../lib/agy-binary.js';
import { buildConversationPrompt, extractAcpImages } from '../lib/tool-bridge.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const temp = (name) => mkdtempSync(join(tmpdir(), name));

// The transport is synthetic. Exercise real archive extraction on Unix and raw bytes on Windows.
function releaseFixture(root, bytes, platform = process.platform, entry = 'agy') {
  const target = officialCliTarget(platform);
  assert.ok(target);
  const windows = platform === 'win32';
  let payload = bytes;
  if (!windows) {
    const cwd = mkdtempSync(join(root, 'fixture-'));
    writeFileSync(join(cwd, entry), bytes);
    payload = execFileSync('tar', ['-czf', '-', entry], { cwd, windowsHide: true });
  }
  const url = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.28-test/' +
    target + (windows ? '/agy.exe' : '/agy.tar.gz');
  const manifest = { version: '1.5.28', url, sha512: createHash('sha512').update(payload).digest('hex') };
  return { manifest, payload, target };
}

test('CLI 合成发布包：Windows 原始字节，macOS/Linux 使用可解压且逐字节匹配的 tar.gz', () => {
  const root = temp('dsh-release-fixture-');
  try {
    const bytes = Buffer.from('fixture-content');
    for (const platform of ['win32', 'darwin', 'linux']) {
      const { manifest, payload } = releaseFixture(root, bytes, platform);
      const release = parseOfficialCliManifest(manifest, platform);
      assert.equal(release.executableName, platform === 'win32' ? 'agy.exe' : 'agy');
      assert.equal(release.sha512, createHash('sha512').update(payload).digest('hex'));
      if (platform === 'win32') {
        assert.equal(release.format, 'executable');
        assert.deepEqual(payload, bytes);
      } else {
        assert.equal(release.format, 'tar.gz');
        const output = execFileSync('tar', ['-xzOf', '-', 'agy'], { input: payload, windowsHide: true });
        assert.deepEqual(output, bytes);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function oldToolMessages(body) {
  const messages = [];
  for (let i = 0; i < 8; i += 1) {
    messages.push({ role: 'user', content: `step ${i}` });
    messages.push({ role: 'tool', toolCallId: `t${i}`, content: `${body}-${i}` });
    messages.push({ role: 'assistant', content: 'done' });
  }
  messages.push({ role: 'user', content: 'next' });
  return messages;
}

test('归档失败和异步模式均只给有界预览，不谎报可读取路径或私存原文', () => {
  const root = temp('dsh-review-archive-');
  try {
    const body = 'PRIVATE-' + 'x'.repeat(30_000);
    const messages = oldToolMessages(body);
    const archive = join(root, 'archive');
    const asyncPrompt = buildConversationPrompt(messages, undefined, { archiveDir: archive, asyncArchive: true });
    assert.match(asyncPrompt, /原文未保存/u);
    assert.doesNotMatch(asyncPrompt, /完整原文见：/u);
    assert.equal(existsSync(archive), false);
    const blocked = join(root, 'not-a-directory');
    writeFileSync(blocked, 'block');
    const failedPrompt = buildConversationPrompt(messages, undefined, { archiveDir: blocked });
    assert.match(failedPrompt, /原文未保存/u);
    assert.doesNotMatch(failedPrompt, /完整原文见：/u);
    assert.equal((failedPrompt.match(/原文未保存/gu) || []).length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function fakeStreamClient() {
  const client = {
    closed: false,
    initResult: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
    updateListeners: new Set(),
    prompts: 0,
    cancels: 0,
    notify(method) { if (method === 'session/cancel') this.cancels += 1; },
    async request(method) { if (method === 'session/prompt') this.prompts += 1; return {}; },
    close() { this.closed = true; },
  };
  return client;
}

function warmEntry() {
  return { sessionId: 'warm-review', configOptions: [], messageHashes: [], lastUsedAt: Date.now(), busy: false };
}

test('延迟图片失败与取消都清理通知监听器、热会话 busy，且不发 prompt', async () => {
  const root = temp('dsh-review-images-');
  try {
    for (const mode of ['failure', 'cancel']) {
      const manager = new AntigravitySessionManager({ profileDir: join(root, mode), disablePrewarm: true });
      const client = fakeStreamClient();
      manager.streamClient = client;
      manager.streamClientReady = Promise.resolve();
      const entry = warmEntry();
      const controller = new AbortController();
      const imageBlocksPromise = mode === 'failure'
        ? Promise.reject(new Error('image read failed'))
        : new Promise(() => {});
      const iterator = manager.streamTurn({ prompt: 'test', reuseSession: entry, imageBlocksPromise, signal: controller.signal });
      const next = iterator.next();
      if (mode === 'cancel') {
        for (let i = 0; i < 20 && client.updateListeners.size === 0; i += 1) await sleep(1);
        controller.abort();
      }
      await assert.rejects(next, mode === 'failure' ? /image read failed/u : /取消/u);
      await sleep(0);
      assert.equal(client.updateListeners.size, 0, mode);
      assert.equal(entry.busy, false, mode);
      assert.equal(client.prompts, 0, mode);
      manager.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('流式输出积压触顶会取消当前会话，后续会话仍可正常输出', async () => {
  const root = temp('dsh-review-queue-');
  try {
    const manager = new AntigravitySessionManager({ profileDir: root, disablePrewarm: true });
    const client = fakeStreamClient();
    let serial = 0;
    client.newSession = async () => ({ sessionId: `session-${++serial}`, configOptions: [] });
    client.request = async (method, params) => {
      if (method === 'session/prompt') {
        const count = params.sessionId === 'session-1' ? 1100 : 1;
        for (let i = 0; i < count; i += 1) {
          for (const listener of client.updateListeners) {
            listener({ params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: 'x' } } });
          }
        }
      }
      return {};
    };
    manager.streamClient = client;
    manager.streamClientReady = Promise.resolve();
    await assert.rejects(async () => {
      for await (const _ of manager.streamTurn({ prompt: 'burst' })) { /* consume */ }
    }, /积压超过有界队列上限/u);
    assert.ok(client.cancels >= 1);
    let text = '';
    for await (const item of manager.streamTurn({ prompt: 'next' })) text += item.text || '';
    assert.equal(text, 'x');
    assert.equal(client.updateListeners.size, 0);
    manager.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('多图读取并发有上限且保序，整轮超限明确失败', async () => {
  let active = 0;
  let peak = 0;
  const blocks = Array.from({ length: 13 }, (_, id) => ({ type: 'image', id, attachment: { size: 2 } }));
  const loaded = await extractAcpImages([{ content: blocks }], async (block) => {
    active += 1;
    peak = Math.max(peak, active);
    await sleep((block.id % 3) + 1);
    active -= 1;
    return { data: Buffer.from(String(block.id)), mimeType: 'image/png' };
  });
  assert.ok(peak > 1 && peak <= 4, `peak=${peak}`);
  assert.deepEqual(loaded.map((item) => Buffer.from(item.data, 'base64').toString()), blocks.map((b) => String(b.id)));
  await assert.rejects(extractAcpImages([{ content: [{ type: 'image' }] }], async () => ({
    data: { byteLength: 256_000_001 }, mimeType: 'image/png',
  })), /图片总大小超过 256 MB/u);
  const controller = new AbortController();
  const pending = extractAcpImages([{ content: [{ type: 'image' }] }], () => new Promise(() => {}), controller.signal);
  controller.abort();
  await assert.rejects(Promise.race([pending, sleep(200).then(() => { throw new Error('取消读取超时'); })]), /图片读取已取消/u);
});

test('CLI 流式下载增量校验后替换，失败或取消保留旧文件并清理临时内容', async () => {
  const root = temp('dsh-review-cli-');
  const oldFetch = globalThis.fetch;
  try {
    const bin = join(root, 'bin');
    const windows = process.platform === 'win32';
    const exe = windows ? 'agy.exe' : 'agy';
    const target = join(bin, exe);
    mkdirSync(bin);
    const old = Buffer.from('old-cli');
    const fresh = Buffer.from('new-cli-stream');
    const fixture = releaseFixture(root, fresh);
    writeFileSync(target, old);
    let payload = fixture.payload;
    let controller;
    const assertClean = () => assert.deepEqual(readdirSync(bin), [exe]);
    globalThis.fetch = async (url) => {
      if (url === OFFICIAL_MANIFEST_BASE + '/' + fixture.target + '.json') {
        return { ok: true, json: async () => fixture.manifest };
      }
      assert.equal(url, fixture.manifest.url);
      return { ok: true, headers: { get: () => String(payload.length) }, body: (async function* () {
        yield payload.subarray(0, 3);
        if (controller) controller.abort();
        yield payload.subarray(3);
      })() };
    };

    let replacements = 0;
    const result = await installOfficialAgyCli({ baseDir: root, beforeReplace: async () => {
      replacements++;
      assert.deepEqual(readFileSync(target), old);
    } });
    assert.equal(replacements, 1);
    assert.equal(result.executablePath, target);
    assert.deepEqual(readFileSync(target), fresh);
    if (!windows) assert.equal(statSync(target).mode & 0o777, 0o755);
    assertClean();

    writeFileSync(target, old);
    payload = Buffer.from('bad-hash');
    await assert.rejects(installOfficialAgyCli({ baseDir: root }), /SHA-512/u);
    assert.deepEqual(readFileSync(target), old);
    assertClean();

    payload = fixture.payload;
    await assert.rejects(installOfficialAgyCli({
      baseDir: root, beforeReplace: async () => { throw new Error('synthetic replace failure'); },
    }), /synthetic replace failure/u);
    assert.deepEqual(readFileSync(target), old);
    assertClean();

    controller = new AbortController();
    await assert.rejects(installOfficialAgyCli({ baseDir: root, signal: controller.signal }), /取消|aborted/u);
    assert.deepEqual(readFileSync(target), old);
    assertClean();
  } finally {
    globalThis.fetch = oldFetch;
    rmSync(root, { recursive: true, force: true });
  }
});
