import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AntigravityAcpClient } from '../lib/acp-client.js';
import { collectTurnImages, readTurnImages } from '../lib/tool-bridge.js';
import {
  MAX_ACP_PAYLOAD_BYTES,
  MAX_IMAGE_TURN_BYTES,
  base64EncodedBytes,
  estimatePromptBytes,
} from '../lib/core/acp-write-budget.js';

const MiB = 1024 * 1024;

class MemoryStdin extends EventEmitter {
  writable = true;
  writes = [];
  blocked = false;

  write(payload, _encoding, callback) {
    this.writes.push(payload);
    callback?.();
    return !this.blocked;
  }

  release() {
    this.blocked = false;
    this.emit('drain');
  }
}

function clientFixture(options = {}) {
  const stdin = new MemoryStdin();
  const client = new AntigravityAcpClient({ executablePath: 'memory-only', profileDir: '.', cwd: '.', ...options });
  client.child = { stdin };
  return { client, stdin };
}

function resolveWrites(client, stdin) {
  for (const payload of stdin.writes) {
    const id = /"id":(\d+)/u.exec(payload)?.[1];
    if (id !== undefined) client._handleStdoutLine(JSON.stringify({ jsonrpc: '2.0', id: Number(id), result: { ok: true } }));
  }
}

test('7 MiB 原图越过旧 8 MiB 发送门槛仍能经 Base64 发出', async () => {
  const { client, stdin } = clientFixture();
  const blocks = [{ type: 'image', attachment: { size: 7 * MiB } }];
  const images = await readTurnImages(blocks, async () => ({ data: Buffer.alloc(7 * MiB), mimeType: 'image/png' }));
  const pending = client.request('session/prompt', { sessionId: 'local', prompt: [{ type: 'text', text: '请描述图片' }, ...images] });
  assert.equal(stdin.writes.length, 1);
  assert.ok(Buffer.byteLength(stdin.writes[0]) > 8 * MiB);
  assert.ok(Buffer.byteLength(stdin.writes[0]) < MAX_ACP_PAYLOAD_BYTES);
  resolveWrites(client, stdin);
  assert.deepEqual(await pending, { ok: true });
});

test('旧 8 MiB 写入门槛两侧的普通请求均可发送', async () => {
  for (const size of [8 * MiB - 128, 8 * MiB + 128]) {
    const { client, stdin } = clientFixture();
    const pending = client.request('session/prompt', { sessionId: 'local', prompt: [{ type: 'text', text: 't'.repeat(size) }] });
    assert.equal(stdin.writes.length, 1);
    assert.ok(Buffer.byteLength(stdin.writes[0]) < MAX_ACP_PAYLOAD_BYTES);
    resolveWrites(client, stdin);
    assert.deepEqual(await pending, { ok: true });
  }
});

test('旧边界多图合计 32 MiB 仍可发送；越界在可信大小信息阶段拒绝', async () => {
  const { client, stdin } = clientFixture();
  const blocks = Array.from({ length: 4 }, (_, id) => ({ type: 'image', attachment: { id, size: 8 * MiB } }));
  const near = blocks.map((block, id) => id === 3 ? { ...block, attachment: { ...block.attachment, size: 8 * MiB - 1 } } : block);
  assert.equal(collectTurnImages([{ content: near }], async () => {}).length, 4);
  const images = await readTurnImages(blocks, async () => ({ data: Buffer.alloc(8 * MiB), mimeType: 'image/png' }));
  assert.equal(images.reduce((sum, item) => sum + item.data.length, 0), 4 * base64EncodedBytes(8 * MiB));
  assert.ok(estimatePromptBytes('ok', blocks) < MAX_ACP_PAYLOAD_BYTES);
  const pending = client.request('session/prompt', { sessionId: 'local', prompt: [{ type: 'text', text: 'ok' }, ...images] });
  assert.equal(stdin.writes.length, 1);
  assert.ok(Buffer.byteLength(stdin.writes[0]) > 42 * MiB);
  assert.ok(Buffer.byteLength(stdin.writes[0]) < MAX_ACP_PAYLOAD_BYTES);
  resolveWrites(client, stdin);
  assert.deepEqual(await pending, { ok: true });

  let reads = 0;
  assert.throws(() => collectTurnImages([{ content: [{ type: 'image', attachment: { size: MAX_IMAGE_TURN_BYTES + 1 } }] }],
    async () => { reads += 1; }), /256 MB/u);
  assert.equal(reads, 0);
  assert.ok(estimatePromptBytes('x'.repeat(6 * MiB), blocks) > MAX_ACP_PAYLOAD_BYTES);
});

test('单条过大与队列暂忙分别报错；取消只撤回自己的待发请求', async () => {
  const { client, stdin } = clientFixture({ maxWritePayloadBytes: 1024, maxPendingWriteBytes: 2048 });
  stdin.blocked = true;
  const first = client.request('first', {});
  const controller = new AbortController();
  const cancelled = client.request('cancelled', { value: 'a'.repeat(700) }, 30000, controller.signal);
  const survivor = client.request('survivor', { value: 'b'.repeat(700) });
  assert.equal(stdin.writes.length, 1);
  assert.ok(client.queuedWriteBytes > 0);
  await assert.rejects(client.request('large', { value: 'z'.repeat(1100) }), (error) => {
    assert.equal(error.code, 'ACP_WRITE_TOO_LARGE');
    return /单条请求超过/u.test(error.message);
  });
  await assert.rejects(client.request('busy', { value: 'c'.repeat(700) }), (error) => {
    assert.equal(error.code, 'ACP_WRITE_QUEUE_BUSY');
    return /暂时繁忙/u.test(error.message);
  });
  assert.equal(client.notify('ordinary', { value: 'd'.repeat(700) }), false);
  assert.equal(client.pending.has(1), true);
  assert.equal(client.pending.has(3), true);

  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(client.notify('session/cancel', { sessionId: 'local' }), true);
  const later = client.request('later', {});
  stdin.release();
  assert.deepEqual(stdin.writes.slice(1).map((line) => JSON.parse(line).method),
    ['session/cancel', 'survivor', 'later']);
  assert.ok(!stdin.writes.some((line) => line.includes('"method":"cancelled"')));
  assert.equal(client.queuedWriteBytes, 0);
  resolveWrites(client, stdin);
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await survivor, { ok: true });
  assert.deepEqual(await later, { ok: true });
});

test('单条预算以文字、Base64、JSON 包装后的实际 UTF-8 字节数为准', async () => {
  const params = {
    sessionId: 'local',
    prompt: [
      { type: 'text', text: '描述图像与符号：\n"\\' },
      { type: 'image', data: Buffer.alloc(150).toString('base64'), mimeType: 'image/png' },
    ],
  };
  const exact = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params }) + '\n');
  const allowed = clientFixture({ maxWritePayloadBytes: exact, maxPendingWriteBytes: exact * 2 });
  const pending = allowed.client.request('session/prompt', params);
  assert.equal(Buffer.byteLength(allowed.stdin.writes[0]), exact);
  resolveWrites(allowed.client, allowed.stdin);
  assert.deepEqual(await pending, { ok: true });

  const rejected = clientFixture({ maxWritePayloadBytes: exact - 1, maxPendingWriteBytes: exact * 2 });
  await assert.rejects(rejected.client.request('session/prompt', params), { code: 'ACP_WRITE_TOO_LARGE' });
  assert.equal(rejected.stdin.writes.length, 0);
});

test('图片和文字分帧限额，排队留出控制空间；256 MB 不是 256 MiB', async () => {
  const { client } = clientFixture();
  assert.equal(MAX_IMAGE_TURN_BYTES, 256_000_000);
  assert.equal(MAX_ACP_PAYLOAD_BYTES, 48 * MiB);
  assert.equal(client.maxPendingWriteBytes, 384 * MiB);
  assert.equal(client.controlWriteReserveBytes, 65536);
  assert.equal(client.maxImageWriteBytes, 352 * MiB);
  const blocks = sizes => sizes.map(size => ({ type: 'image', attachment: { size } }));
  const select = sizes => collectTurnImages([{ content: blocks(sizes) }], async () => {});
  assert.equal(select([64_000_000, 192_000_000]).length, 2);
  for (const sizes of [[256_000_001], [128_000_000, 128_000_001], [256 * MiB], [500_000_000]]) {
    assert.throws(() => select(sizes), /256 MB/u);
  }
  const max = select([256_000_000]);
  assert.ok(estimatePromptBytes('x'.repeat(16 * MiB), max) < client.maxImageWriteBytes);
  assert.ok(estimatePromptBytes('x'.repeat(27 * MiB), max) > client.maxImageWriteBytes);
});

test('大于 48 MiB 的图片帧可排队并取消，纯文字和非 prompt 仍受 48 MiB 限制', async () => {
  const { client, stdin } = clientFixture();
  client.writeBlocked = true;
  const ctrl = new AbortController();
  const images = await readTurnImages([{ type: 'image' }], async () => ({
    data: Buffer.alloc(37 * MiB), mimeType: 'image/png',
  }));
  const task = client.request('session/prompt', { sessionId: 'only', prompt: images }, 30000, ctrl.signal);
  const cancelled = assert.rejects(task, { name: 'AbortError' });
  assert.ok(client.queuedWriteBytes > 48 * MiB);
  ctrl.abort();
  await cancelled;
  assert.equal(client.queuedWriteBytes, 0);
  const text = 'x'.repeat(48 * MiB);
  await assert.rejects(client.request('session/prompt', { prompt: [{ type: 'text', text }] }),
    { code: 'ACP_WRITE_TOO_LARGE' });
  await assert.rejects(client.request('session/new', { prompt: images }), { code: 'ACP_WRITE_TOO_LARGE' });
  assert.equal(client.pending.size + client.writeQueue.length + stdin.writes.length, 0);
});

test('受限的自定义队列不会被图片预算覆盖', async () => {
  const { client } = clientFixture({ maxPendingWriteBytes: 1024 });
  await assert.rejects(client.request('session/prompt', {
    prompt: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(1024) }],
  }), { code: 'ACP_WRITE_TOO_LARGE' });
});
