import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { AntigravityAcpClient, AntigravitySessionManager } from '../lib/acp-client.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { readTurnImages } from '../lib/tool-bridge.js';

const raw = new Uint8Array(1024 * 1024 + 9).fill(0x41).subarray(3, -2).fill(0xfb);
const readImage = async () => ({ data: raw, mimeType: 'image/png' });
const text = '中文🖼️\n"data":"" \\ \u0000 \ud800';
const frame = (id, params) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/prompt', params }) + '\n');

function fixture(options = {}) {
  const rpc = new AntigravityAcpClient(options);
  const stdin = new EventEmitter();
  stdin.writable = true;
  const writes = [];
  stdin.write = (payload, enc, cb) => {
    writes.push(payload);
    cb();
    return true;
  };
  rpc.child = { stdin };
  const reply = (id) => rpc._handleStdoutLine(JSON.stringify({ id, result: {} }));
  return { rpc, writes, reply };
}

test('多图帧只写一次，按视图范围编码并与完整 JSON 的 UTF-8 逐字节相等', async () => {
  const second = Buffer.alloc(raw.length - 1, 0x19);
  const [a, b] = await readTurnImages([{}, { second: true }], block =>
    block.second ? { data: second, mimeType: 'image/jpeg' } : readImage());
  assert.equal(a.data, Buffer.from(raw).toString('base64'));
  assert.equal(b.data, second.toString('base64'));
  const params = { sessionId: text, prompt: [{ type: 'text', text }, a, b] };
  const expected = frame(1, params);
  const { rpc, writes, reply } = fixture({ maxWritePayloadBytes: expected.length });
  rpc.writeBlocked = true;
  const result = rpc.request('session/prompt', params);
  assert.equal(rpc.queuedWriteBytes, expected.length);
  const item = rpc.writeQueue[0];
  rpc.writeBlocked = false;
  rpc._flushWriteQueue();
  assert.equal(writes.length, 1);
  assert.ok(Buffer.isBuffer(writes[0]));
  assert.ok(expected.equals(writes[0]));
  assert.equal(item.payload === undefined, true, '已交给 stdin 的帧不应被待答请求持有');
  reply(1);
  await result;
  const small = fixture({ maxWritePayloadBytes: expected.length - 1 });
  const signal = new AbortController().signal;
  await assert.rejects(small.rpc.request('session/prompt', params, 30000, signal), { code: 'ACP_WRITE_TOO_LARGE' });
  assert.equal(small.writes.length, 0);
  assert.equal(small.rpc.pending.size, 0);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('修改过的 data、普通空字段及扩展块均按原 JSON 转义，排队撤销仅移除自己的帧', async () => {
  const [a, b] = await readTurnImages([{}, {}], readImage);
  b.data = text;
  const params = { sessionId: 'test', prompt: [a, b, { type: 'other', data: '' }] };
  const { rpc, writes, reply } = fixture();
  rpc.writeBlocked = true;
  const controller = new AbortController();
  const dropped = rpc.request('session/prompt', { prompt: [a] }, 30000, controller.signal);
  const kept = rpc.request('session/prompt', params);
  controller.abort();
  await assert.rejects(dropped, { name: 'AbortError' });
  const expected = frame(2, params);
  assert.equal(rpc.queuedWriteBytes, expected.length);
  rpc.writeBlocked = false;
  rpc._flushWriteQueue();
  assert.equal(writes.length, 1);
  assert.ok(expected.equals(Buffer.from(writes[0])));
  reply(2);
  await kept;
  assert.equal(rpc.queuedWriteBytes, 0);
});

for (const append of [false, true]) {
  test('prepareCall 发图保留系统提示和正文，append=' + append, async () => {
    const { rpc, writes, reply } = fixture();
    rpc.initResult = { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append } } } } };
    rpc.initialized = true;
    const manager = new AntigravitySessionManager({ profileDir: import.meta.dirname, disablePrewarm: true });
    manager.streamClient = rpc;
    manager.streamClientReady = Promise.resolve();
    const adapter = new AntigravityLlmAdapter(manager, { readImage });
    adapter._loadCatalog = async () => [{ id: 'default' }];
    const write = rpc.child.stdin.write;
    rpc.child.stdin.write = (...args) => {
      const msg = JSON.parse(args[0]);
      queueMicrotask(() => {
        if (msg.method === 'session/new') {
          rpc._handleStdoutLine(JSON.stringify({ id: msg.id, result: { sessionId: 'local' } }));
          return;
        }
        if (msg.method === 'session/prompt') {
          for (const notify of rpc.updateListeners) {
            notify({ params: { sessionId: 'local', update: { sessionUpdate: 'agent_message_chunk', content: 'ok' } } });
          }
        }
        reply(msg.id);
      });
      return write(...args);
    };
    const call = await adapter.prepareCall('antigravity-acp', 'default');
    const events = await Array.fromAsync(call.stream({ systemPrompt: '系统标记', messages: [{ role: 'user', content: [
      { type: 'text', text: '正文标记' }, { type: 'image', attachment: { size: raw.length } },
    ] }] }));
    assert.equal(events.at(-1)?.type, 'finish');
    const [created, sent] = writes.map(x => JSON.parse(x));
    assert.equal(Boolean(created.params._meta?.antigravity?.systemPrompt?.append?.includes('系统标记')), append);
    assert.equal(sent.params.prompt[0].text.includes('系统标记'), !append);
    assert.match(sent.params.prompt[0].text, /正文标记/u);
    assert.equal(sent.params.prompt[1].data, Buffer.from(raw).toString('base64'));
    assert.ok(Buffer.isBuffer(writes[1]));
    assert.ok(frame(sent.id, sent.params).equals(writes[1]));
  });
}

test('背压中关闭客户端时释放自身 drain 监听器、队列、pending 和取消监听器', async () => {
  const { rpc } = fixture();
  const { stdin } = rpc.child;
  rpc.child.killed = true;
  stdin.write = () => false;
  const other = () => {};
  stdin.on('drain', other);
  const signal = new AbortController().signal;
  const turns = ['first', 'next'].map(sessionId => rpc.request('session/prompt', {
    sessionId, prompt: [{ type: 'text', text: 'hello' }],
  }, 30000, signal));
  assert.equal(stdin.listenerCount('drain'), 2);
  assert.equal(rpc.writeQueue.length, 1);
  rpc.close();
  for (const turn of turns) await assert.rejects(turn, /已关闭/u);
  assert.equal(rpc.pending.size, 0);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(rpc.queuedWriteBytes, 0);
  assert.equal(rpc.writeQueue.length, 0);
  assert.deepEqual(stdin.listeners('drain'), [other]);
  assert.equal(rpc.writeBlocked, false);
});

// 经过真实 streamTurn、RPC 帧和通知解析；只替换子进程管道和时钟。
const nextTick = () => new Promise(resolve => setImmediate(resolve));
const smallImage = { type: 'image', mimeType: 'image/png', data: 'AQID' };
function timedTurns(t, config = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { rpc, writes } = fixture();
  const usages = [];
  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-image-turn-'));
  const manager = new AntigravitySessionManager({
    profileDir, disablePrewarm: true, onUsage: usage => usages.push(usage), ...config,
  });
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));
  manager.ensureStreamClient = async () => rpc;
  const messages = () => writes.map(x => JSON.parse(x));
  const send = msg => rpc._handleStdoutLine(JSON.stringify(msg));
  const advance = async ms => { t.mock.timers.tick(ms); await nextTick(); };
  const update = (sessionId, content = 'go', sessionUpdate = 'agent_message_chunk') =>
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, content } } });
  const reply = (id, tokens = 5) => send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: tokens, outputTokens: 2 } } });
  async function start(sessionId, { image = true, deferred = false, ...options } = {}) {
    const pending = Array.fromAsync(manager.streamTurn({
      prompt: 'test', reuseSession: { sessionId },
      promptBlocks: image && !deferred ? [smallImage] : [],
      imageBlocksPromise: deferred ? Promise.resolve([smallImage]) : undefined, ...options,
    })).then(chunks => ({ chunks }), error => ({ error }));
    await nextTick();
    return { pending };
  }
  return { manager, rpc, start, advance, update, reply, usages, messages };
}

test('图片首段慢：延迟读取的图片在第 200 秒完成，不重发且只计一次', async t => {
  const f = timedTurns(t);
  const turn = await f.start('slow', { deferred: true });
  await f.advance(200000);
  f.update('slow', 'answer');
  f.reply(1);
  const result = await turn.pending;
  assert.ifError(result.error);
  assert.equal(result.chunks[0].text, 'answer');
  assert.equal(f.usages.length, 1);
  assert.equal(f.messages().filter(m => m.method === 'session/prompt').length, 1);
  assert.equal(f.rpc.updateListeners.size, 0);
});

test('图片持续推理和文字输出可跨过 180 秒；其他并发会话不续期', async t => {
  const f = timedTurns(t);
  const live = await f.start('live');
  const quiet = await f.start('quiet');
  await f.advance(160000);
  f.update('live', 'thinking', 'agent_thought_chunk');
  f.update('quiet', '', 'agent_message_chunk');
  f.update('quiet', 'status', 'usage_update');
  await f.advance(85000);
  f.update('live', 'answer');
  f.reply(1);
  assert.ifError((await live.pending).error);
  assert.equal((await quiet.pending).error?.phase, 'first');
  assert.deepEqual(f.messages().filter(x => x.method === 'session/cancel').map(x => x.params.sessionId), ['quiet']);
  assert.equal(f.usages.length, 1);
});

for (const phase of ['first', 'idle', 'total']) {
  test('图片超时 ' + phase + '：仅取消自己的请求一次，迟到回包不记用量，不自动重试', async t => {
    const f = timedTurns(t);
    const turn = await f.start('late');
    if (phase !== 'first') {
      await f.advance(100000);
      f.update('late');
    }
    if (phase === 'total') {
      await f.advance(130000);
      f.update('late');
      await f.advance(110000);
      f.update('late');
    }
    await f.advance(({ first: 240000, idle: 180000, total: 20000 })[phase]);
    const { error } = await turn.pending;
    assert.equal(error?.code, 'ACP_IMAGE_TIMEOUT');
    assert.equal(error.phase, phase);
    assert.match(error.message, /session\/prompt.*超时/u);
    f.reply(1);
    await f.advance(400000);
    assert.equal(f.usages.length, 0);
    assert.deepEqual(f.messages().map(m => m.method), ['session/prompt', 'session/cancel', 'session/close']);
    assert.equal(f.rpc.pending.size + f.rpc.updateListeners.size, 0);
  });
}

test('背压排队超时不发送图片或误发取消，释放队列和监听器', async t => {
  const f = timedTurns(t);
  f.rpc.writeBlocked = true;
  const turn = await f.start('queued');
  await f.advance(180000);
  assert.equal((await turn.pending).error?.phase, 'queue');
  f.rpc.writeBlocked = false;
  f.rpc._flushWriteQueue();
  assert.deepEqual(f.messages().map(m => m.method), ['session/close']);
  await f.advance(5000);
  assert.equal(f.rpc.queuedWriteBytes + f.rpc.pending.size + f.rpc.updateListeners.size, 0);
});

test('图片排队后才写入，首段预算从实际写入开始计算', async t => {
  const f = timedTurns(t);
  f.rpc.writeBlocked = true;
  const turn = await f.start('queue');
  await f.advance(120000);
  f.rpc.writeBlocked = false;
  f.rpc._flushWriteQueue();
  await f.advance(150000);
  f.reply(1);
  assert.ifError((await turn.pending).error);
  assert.equal(f.usages.length, 1);
});

test('图片用户取消优先，后续超时不得再次取消或计费', async t => {
  const f = timedTurns(t);
  const ctrl = new AbortController();
  const turn = await f.start('abort', { signal: ctrl.signal });
  await f.advance(179000);
  ctrl.abort();
  assert.equal((await turn.pending).error.name, 'AbortError');
  await f.advance(400000);
  f.reply(1);
  assert.equal(f.messages().filter(m => m.method === 'session/cancel').length, 1);
  assert.equal(f.rpc.pending.size + f.rpc.updateListeners.size + f.usages.length, 0);
});

for (const mode of ['text', 'turn', 'config']) {
  test('保留纯文字或显式请求时限：' + mode, async t => {
    const f = timedTurns(t, mode === 'config' ? { defaultTimeoutMs: 180000 } : {});
    const turn = await f.start('fixed', { image: mode !== 'text', timeoutMs: mode === 'turn' ? 12000 : undefined });
    f.update('fixed');
    await f.advance(mode === 'turn' ? 12000 : 180000);
    f.reply(1);
    assert.match((await turn.pending).error?.message || '', /超时/u);
    assert.equal(f.usages.length, 0);
  });
}

test('账号用量对账：三次成功、超时迟到、主动取消、重复回包和独立请求分别记账', async t => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-image-usage-'));
  const opts = { baseDir, defaultProfileDir: join(baseDir, 'profile') };
  const store = new AntigravityAccountStore(opts);
  t.after(() => {
    store.dispose();
    rmSync(baseDir, { recursive: true, force: true });
  });
  const f = timedTurns(t, { onUsage: usage => store.recordUsage(usage) });
  const check = (requests, tokens) => {
    const { total } = store.getUsage();
    assert.equal(total.requests, requests);
    assert.equal(total.totalTokens, tokens);
  };
  const id = () => f.messages().filter(m => m.method === 'session/prompt').at(-1).id;
  const success = async (name, tokens, image) => {
    const turn = await f.start(name, { image });
    const prompt = id();
    f.update(name, 'OK');
    f.reply(prompt, tokens - 2);
    f.reply(prompt, tokens - 2);
    const result = await turn.pending;
    assert.ifError(result.error);
    assert.deepEqual(result.chunks.filter(c => c.kind === 'usage').map(c => c.usage.totalTokens), [tokens]);
  };
  await success('plain', 27256, false);
  check(1, 27256);
  const expired = await f.start('image-timeout');
  const expiredId = id();
  await f.advance(240001);
  assert.match((await expired.pending).error.message, /超时/u);
  f.reply(expiredId, 999);
  check(1, 27256);
  await success('image-retry', 29882, true);
  check(2, 57138);
  const c = new AbortController();
  const stopped = await f.start('stopped', { image: false, signal: c.signal });
  const stoppedId = id();
  c.abort();
  assert.equal((await stopped.pending).error.name, 'AbortError');
  f.reply(stoppedId, 999);
  check(2, 57138);
  await success('plain-retry', 27580, false);
  check(3, 84718);
  // 仅是额外成功调用的正对照，不代表实机差额的来源已经确定。
  await success('independent', 9742, false);
  check(4, 94460);
  store.flush();
  const disk = new AntigravityAccountStore(opts);
  try {
    assert.equal(disk.getUsage().total.totalTokens, 94460);
    assert.equal(disk.getUsage().total.requests, 4);
  } finally {
    disk.dispose();
  }
});

test('图片写入后连接关闭，不再触发定时取消', async t => {
  const f = timedTurns(t);
  const first = await f.start('written');
  f.rpc.child.killed = true;
  f.rpc.close();
  assert.match((await first.pending).error.message, /关闭/u);
  await f.advance(400000);
  assert.equal(f.rpc.pending.size + f.rpc.updateListeners.size, 0);
  assert.deepEqual(f.messages().map(x => x.method), ['session/prompt']);
});

test('prepareCall 新会话首条发图：独立请求先完成，图片过 180 秒只返回自己的用量', async t => {
  const f = timedTurns(t);
  f.rpc.initialized = true;
  const adapter = new AntigravityLlmAdapter(f.manager, { readImage });
  adapter._loadCatalog = async () => [{ id: 'default' }];
  const call = await adapter.prepareCall('antigravity-acp', 'default');
  const pending = Array.fromAsync(call.stream({ messages: [{ role: 'user', content: [
    { type: 'text', text: 'read digits' }, { type: 'image', attachment: { size: raw.length } },
  ] }] })).then(events => ({ events }), error => ({ error }));
  await nextTick();
  const [created] = f.messages();
  assert.equal(created.method, 'session/new');
  f.rpc._handleStdoutLine(JSON.stringify({ id: created.id, result: { sessionId: 'new-image' } }));
  await nextTick();
  const [, image] = f.messages();
  assert.equal(image.method, 'session/prompt');
  assert.deepEqual(image.params.prompt.map(b => b.type), ['text', 'image']);
  // 模拟另一项独立的成功调用，不推断宿主实际用途。
  const other = await f.start('other', { image: false });
  const second = f.messages().at(-1);
  assert.equal(second.params.sessionId, 'other');
  f.update('other', 'ok');
  f.reply(second.id, 9736);
  assert.ifError((await other.pending).error);
  assert.deepEqual(f.usages.map(u => u.totalTokens), [9738]);
  await f.advance(200000);
  f.update('new-image', '862493');
  f.reply(image.id, 28430);
  const { events, error } = await pending;
  assert.ifError(error);
  assert.equal(events.at(-1)?.type, 'finish');
  assert.deepEqual(events.filter(e => e.type === 'usage').map(e => e.usage.totalTokens), [28432]);
  assert.deepEqual(f.usages.map(u => u.totalTokens), [9738, 28432]);
  assert.equal(f.messages().filter(m => m.method === 'session/prompt').length, 2);
  for (const close of f.messages().filter(m => m.method === 'session/close')) f.reply(close.id);
  assert.equal(f.rpc.pending.size + f.rpc.updateListeners.size, 0);
});

test('Beta10: write and matching update diagnostics preserve the image deadline', async t => {
  const f = timedTurns(t);
  let timing;
  const turn = await f.start('target', { onReportedUsage: (_, value) => { timing = value; } });
  f.update('other', 'ignore');
  await f.advance(200000);
  f.update('target', 'ok');
  f.reply(1);
  assert.ifError((await turn.pending).error);
  assert.ok(Number.isSafeInteger(timing.writeMs));
  assert.ok(timing.writeMs <= timing.firstUpdateMs && timing.firstUpdateMs <= timing.firstTextMs);
  assert.equal(f.messages().filter(m => m.method === 'session/prompt').length, 1);
});


test('Beta12: pipe completion waits for stdin callback; neither submission nor ack substitutes',async()=>{
  const {rpc,reply}=fixture();const seen=[];let finish;
  rpc.child.stdin.write=(_p,_e,cb)=>{finish=cb;return true};
  const req=rpc.request('session/prompt',{prompt:[]},30000,undefined,{
    onWrite:()=>seen.push('start'),onWriteDone:()=>{seen.push('done');throw Error('diagnostic only')}
  });
  assert.deepEqual(seen,['start']);
  finish();reply(1);await req;assert.deepEqual(seen,['start','done']);
});
test('Beta12: write error cannot report pipe completion',async()=>{
  const {rpc}=fixture();let n=0;
  rpc.child.stdin.write=(_p,_e,cb)=>{cb(Error('failed pipe'));return true};
  await assert.rejects(rpc.request('session/prompt',{prompt:[]},30000,undefined,{onWriteDone:()=>n++}),/failed pipe/);
  assert.equal(n,0);
});
