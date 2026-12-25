import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AntigravityAcpClient, AntigravitySessionManager } from '../lib/acp-client.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { computeSystemToolsHash } from '../lib/tool-bridge.js';
import { apply } from '../lib/index.js';

const user = (content) => ({ role: 'user', content });
const answer = (content) => ({ role: 'assistant', content });
const first = [user('one')];
const next = [...first, answer('ok'), user('two')];
const images = (n, size) => [...next.slice(0, 2), user(Array.from({ length: n },
  (_, i) => ({ type: 'image', attachment: { id: String(i), size } })))];
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, registered, defaultEffort) {
  const dir = mkdtempSync(join(tmpdir(), 'turn-contract-'));
  const cleanup = [];
  let adapter;
  if (registered) {
    apply({
      effect(fn) { cleanup.push(fn()); },
      inject([name], cb) {
        if (name === 'llm') cb({ llm: { registerAdapter(ids, value) {
          assert.deepEqual(ids, ['antigravity-acp']);
          adapter = value;
          return { replace() {} };
        } } });
        if (name === 'attachments') cb({ attachments: { readImage: registered } });
      },
    }, { profileDir: join(dir, 'empty') });
  } else {
    adapter = new AntigravityLlmAdapter(new AntigravitySessionManager({ profileDir: dir, disablePrewarm: true }));
    cleanup.push(() => adapter.manager.dispose());
  }
  const manager = adapter.manager;
  const prompts = [], created = [], closed = [], cancelled = [], resumes = [], prewarm = [];
  const configOptions = [{ id: 'model', currentValue: 'mock' }];
  if (defaultEffort) configOptions.push({ id: 'thought_level', currentValue: defaultEffort });
  const client = {
    updateListeners: new Set(),
    initResult: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
    async newSession(opts) {
      created.push(opts.systemPromptAppend);
      return { sessionId: 'local-' + created.length, configOptions };
    },
    async resumeSession({ sessionId }) { resumes.push(sessionId); return { configOptions }; },
    notify(method, { sessionId }) { if (method === 'session/cancel') cancelled.push(sessionId); },
    async request(method, params) {
      const { sessionId } = params;
      if (method === 'session/close') return closed.push(sessionId);
      if (method !== 'session/prompt') return client.configure?.(method) ?? {};
      prompts.push(params);
      function emit(content, sessionUpdate = 'agent_message_chunk') {
        for (const fn of client.updateListeners) fn({ params: { sessionId, update: { sessionUpdate, content } } });
      }
      return client.respond(emit);
    },
    respond(emit) { emit('ok'); return {}; },
    close() { this.closed = true; },
  };
  manager.streamClient = client;
  manager.streamClientReady = Promise.resolve();
  manager._schedulePrewarm = (opts) => prewarm.push(opts);
  adapter._loadCatalog = async () => [{ id: 'mock' }];
  const stream = async (messages, { model = 'mock', ...rest } = {}) => {
    const call = await adapter.prepareCall('antigravity-acp', model);
    return call.stream({ messages, sessionId: 'local-host', ...rest });
  };
  const run = async (...args) => {
    const events = await Array.fromAsync(await stream(...args));
    assert.equal(events.at(-1)?.type, 'finish');
    return events;
  };
  t.after(() => {
    for (const fn of cleanup) fn?.();
    rmSync(dir, { recursive: true, force: true });
  });
  return { unmount: () => { for (const fn of cleanup.splice(0)) fn?.(); }, client, manager, adapter, run, stream, prompts, closed, created, cancelled, resumes, prewarm, dir };
}

test('01: host identity and delivered reply are required; ambiguous candidates stay idle', async (t) => {
  const { run, manager, prompts } = fixture(t);
  await run(first);
  const [entry] = manager.warmSessions.values();
  const query = { systemToolsHash: entry.systemToolsHash, messages: next,
    messageHashes: [...entry.messageHashes, entry.replyHash, 'new'], hostSessionId: entry.hostSessionId };
  assert.equal(manager.matchWarmSession({ ...query, hostSessionId: 'unrelated' }), undefined);
  assert.equal(manager.matchWarmSession({ ...query, hostSessionId: undefined }), undefined);
  assert.equal(manager.matchWarmSession({ ...query, messageHashes: [...entry.messageHashes, 'other', 'new'] }), undefined);
  manager.warmSessions.set('duplicate', { ...entry, sessionId: 'duplicate' });
  assert.equal(manager.matchWarmSession(query), undefined);
  assert.equal(entry.busy, false);
  manager.warmSessions.delete('duplicate');
  await run(next);
  assert.equal(manager.cacheStats.hits, 1);
  assert.equal(prompts[1].prompt[0].text, '[user]\ntwo');
  await run(first, { sessionId: ' ' });
  assert.equal(manager.warmSessions.size, 1);
});

test('01: restart preserves binding, ignores legacy entries, resumes only a verified continuation', async (t) => {
  const { manager, run, dir, resumes } = fixture(t);
  await run(first);
  manager._savePersistedWarmSessions();
  const path = join(dir, 'warm-sessions.json');
  const [entry] = JSON.parse(readFileSync(path));
  assert.ok(entry.hostSessionId && entry.replyHash);
  writeFileSync(path, JSON.stringify([entry, { ...entry, sessionId: 'legacy', replyHash: undefined }]));
  manager.warmSessions.clear();
  manager._loadPersistedWarmSessions();
  assert.equal(manager.warmSessions.size, 1);
  await run(next);
  assert.deepEqual(resumes, [entry.sessionId]);
});

test('01: regeneration selects the delivered branch and detects an edited assistant object', async (t) => {
  const { run, client, prompts, manager } = fixture(t);
  await run(first);
  client.respond = emit => { emit('alt'); return {}; };
  await run(first);
  const branch = structuredClone(next);
  await run(branch);
  assert.equal(prompts.at(-1).sessionId, 'local-1');
  branch[1].content = 'edited';
  await run([...branch, answer('alt'), user('three')]);
  assert.equal(manager.cacheStats.misses, 3);
});

test('02: both explicit model RPCs fail closed; default and supported fallback still dispatch', async (t) => {
  const { run, client, prompts, closed, manager } = fixture(t);
  const methods = [];
  client.configure = method => { methods.push(method); throw new Error('denied ' + method); };
  await assert.rejects(run(first, { model: 'explicit' }), /denied.*set_model/u);
  assert.deepEqual(methods, ['session/set_config_option', 'session/set_model']);
  assert.equal(prompts.length, 0);
  assert.equal(manager.warmSessions.size, 0);
  assert.equal(closed.length, 1);
  await run(first, { model: 'default' });
  client.configure = method => { if (method !== 'session/set_model') throw new Error('unsupported'); };
  await run(next, { model: 'explicit' });
  assert.equal(prompts.length, 2);
  assert.equal([...manager.warmSessions.values()][0].model, 'explicit');
});

for (const mode of ['items', 'chars', 'transport']) {
  test('03: no implicit retry on warm ' + mode, async (t) => {
    const { run, client, prompts, created, cancelled, manager } = fixture(t);
    await run(first);
    client.respond = emit => {
      if (mode === 'transport') throw new Error('transport unavailable');
      if (mode === 'chars') emit('x'.repeat(1024 * 1024 + 1));
      else for (let i = 0; i <= 1024; i++) emit('x');
      return {};
    };
    await assert.rejects(run(next), /积压|transport/u);
    assert.equal(prompts.length, 2);
    assert.equal(created.length, 1);
    assert.equal(cancelled.length, mode === 'transport' ? 0 : 1);
    assert.equal(manager.warmSessions.size, 0);
  });
}

test('04: rejected final usage cannot commit or prewarm', async (t) => {
  const { stream, client, manager, prewarm, closed, cancelled } = fixture(t);
  const gate = Promise.withResolvers();
  client.respond = async emit => {
    emit('start');
    await gate.promise;
    for (let i = 0; i < 1024; i++) emit('x');
    return { usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const it = await stream(first);
  assert.equal((await it.next()).value.type, 'block-start');
  gate.resolve();
  await tick();
  await assert.rejects(Array.fromAsync(it), /积压/u);
  assert.deepEqual([manager.warmSessions.size, prewarm.length, closed.length, cancelled.length], [0, 0, 1, 1]);
});

test('05: explicit session expiry rebuild uses request-time tool name, schema, description and hash', async (t) => {
  const { client, manager, run, created, prompts } = fixture(t);
  const tools = [{ name: 'local', description: 'before', parameters: { type: 'string', enum: ['old'] } }];
  const hash = computeSystemToolsHash({ tools });
  await run(first, { tools });
  client.respond = () => {
    tools[0].name = 'changed';
    tools[0].description = 'after';
    tools[0].parameters.enum.push('new');
    client.respond = emit => { emit('done'); return {}; };
    throw new Error('ACP 错误 [-32001]: session expired');
  };
  await run(next, { tools });
  assert.equal(prompts.length, 3);
  assert.match(created[1], /local.*before/u);
  assert.doesNotMatch(created[1], /changed|after|"new"/u);
  assert.equal([...manager.warmSessions.values()][0].systemToolsHash, hash);
  await run([...next, answer('done'), user('three')], { tools });
  assert.match(created[2], /changed.*after/u);
});

test('06: abort releases only the cancelled waiter before shared readiness', async (t) => {
  const { manager, run, prompts } = fixture(t);
  await run(first);
  const [entry] = manager.warmSessions.values();
  const gate = Promise.withResolvers(), ac = new AbortController();
  manager.streamClientReady = gate.promise;
  const other = manager.ensureStreamClient();
  const pending = run(next, { signal: ac.signal });
  await tick();
  assert.equal(entry.busy, true);
  ac.abort();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; gate.resolve(); }, 500);
  try {
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(entry.busy, false);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
    assert.equal(prompts.length, 1);
    assert.equal(timedOut, false);
  } finally {
    clearTimeout(timer);
    gate.resolve();
    assert.equal(await other, manager.streamClient);
  }
});

for (const thought of [false, true]) {
  test('07: empty/thought-only turn closes once, including persisted continuation: ' + thought, async (t) => {
    const { client, run, manager, dir, closed, prewarm } = fixture(t);
    await run(first);
    manager._savePersistedWarmSessions();
    client.respond = emit => { if (thought) emit('...', 'agent_thought_chunk'); return {}; };
    await assert.rejects(run(next), thought ? /思考/u : /空响应/u);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'warm-sessions.json'))), []);
    assert.equal(client.updateListeners.size, 0);
    assert.deepEqual([manager.warmSessions.size, closed.length, prewarm.length], [0, 1, 1]);
  });
}

for (const size of [undefined, 512]) test('08: registered attachment reader stops pending work on session creation failure: ' + size, async (t) => {
  const reads = [];
  const { client, run, prompts } = fixture(t, async (_ref, signal) => {
    reads.push(signal);
    await tick();
    return { data: Buffer.alloc(0) };
  });
  client.newSession = async () => { throw new Error('not ready'); };
  await assert.rejects(run(images(9, size)), /not ready/u);
  await tick();
  assert.equal(reads.length, size ? 4 : 1);
  assert.ok(reads.every(signal => signal.aborted));
  assert.equal(prompts.length, 0);
});

for (const declared of [true, false]) {
  test('09: oversized image does not rebuild or reread, declared=' + declared, async (t) => {
    const { adapter, run, created, prompts } = fixture(t);
    await run(first);
    let reads = 0;
    const size = 256_000_001;
    adapter.setImageReader(async () => {
      reads++;
      return { data: { byteLength: size }, mimeType: 'image/png' };
    });
    await assert.rejects(run(images(1, declared ? size : undefined)), /256 MB/u);
    assert.equal(reads, declared ? 0 : 1);
    assert.deepEqual([created.length, prompts.length], [1, 1]);
  });
}

test('01: registered adapter retains tool-call continuations, including one repaired tool reply', async (t) => {
  const { client, run, manager, prompts, created } = fixture(t, async () => undefined);
  const tools = [{ name: 'local', parameters: {} }];
  client.respond = emit => {
    const tag = created[0].match(/<([^<>]+)>\{"name":/u)[1];
    const body = prompts.length === 1 ? '{BAD}' : '{"name":"local","arguments":{}}';
    emit('<' + tag + '>' + body + '</' + tag + '>');
    return { usage: { inputTokens: 5, outputTokens: prompts.length } };
  };
  const events = await run(first, { tools });
  assert.deepEqual(events.filter(e => e.type === 'usage').map(e => e.usage.totalTokens), [13]);
  const call = events.find(e => e.type === 'block-end' && e.block.type === 'tool-call')?.block;
  assert.equal(call?.name, 'local');
  assert.equal(prompts.length, 2);
  assert.equal(manager.warmSessions.size, 1);
  client.respond = emit => { emit('done'); return {}; };
  const result = { role: 'tool', name: call.name, toolCallId: call.id, content: 'ok' };
  await run([...first, answer([call]), result], { tools });
  assert.equal(created.length, 1);
  assert.equal(prompts.length, 3);
  assert.match(prompts[2].prompt[0].text, /tool_result/u);
});

test('02: contradictory model confirmation on a warm turn is terminal even with quota wording', async (t) => {
  const { run, client, prompts, manager, created } = fixture(t);
  await run(first);
  client.configure = method => {
    if (method === 'session/set_model') throw new Error('quota');
    return { configOptions: [{ id: 'model', currentValue: 'mock' }] };
  };
  await assert.rejects(run(next, { model: 'explicit' }), { code: 'ACP_MODEL_SELECTION_FAILED' });
  assert.deepEqual([prompts.length, created.length, manager.warmSessions.size], [1, 1, 0]);
});

test('02: direct client prompt cannot bypass a rejected selection', async () => {
  const calls = [];
  const stub = {
    start: async () => {},
    request: async method => { calls.push(method); throw new Error('not available'); },
  };
  await assert.rejects(AntigravityAcpClient.prototype.prompt.call(stub, {
    sessionId: 'local', model: 'chosen', text: '',
  }), { code: 'ACP_MODEL_SELECTION_FAILED' });
  assert.deepEqual(calls, ['session/set_model']);
});

test('03: a buffered partial response is not a rejected session', async (t) => {
  const { run, client, prompts, created } = fixture(t);
  await run(first);
  client.respond = emit => { emit('T'); throw new Error('session expired'); };
  await assert.rejects(run(next), /expired/u);
  assert.equal(prompts.length, 2);
  assert.equal(created.length, 1);
});

test('03/05: expired resume rebuilds once with the original history', async (t) => {
  const { run, manager, client, prompts, created } = fixture(t);
  await run(first);
  const [entry] = manager.warmSessions.values();
  entry.needsResume = true;
  client.resumeSession = async () => { throw new Error('session not found'); };
  await run(next);
  assert.equal(prompts.length, 2);
  assert.equal(created.length, 2);
  assert.match(prompts[1].prompt[0].text, /one/u);
});

test('04/07: successful RPC followed by consumer return never publishes a partial turn', async (t) => {
  const { stream, manager, closed, prewarm } = fixture(t);
  const it = await stream(first);
  let event;
  do { event = await it.next(); } while (!event.done && event.value.type !== 'block-end');
  assert.equal(event.value.type, 'block-end');
  assert.equal(manager.warmSessions.size, 0);
  await it.return();
  assert.deepEqual([manager.warmSessions.size, prewarm.length, closed.length], [0, 0, 1]);
});

test('07: late cleanup does not delete or close a replacement entry', async (t) => {
  const { run, manager, client, closed } = fixture(t);
  await run(first);
  const [entry] = manager.warmSessions.values();
  const replacement = { ...entry, busy: true };
  client.respond = () => { manager.warmSessions.set(entry.sessionId, replacement); return {}; };
  await assert.rejects(run(next), /空响应/u);
  assert.equal(manager.warmSessions.get(entry.sessionId), replacement);
  assert.equal(replacement.busy, true);
  assert.equal(closed.length, 0);
});

test('07: server cancellation is an abort, not success or retry', async (t) => {
  const { run, manager, client, closed, prompts } = fixture(t);
  await run(first);
  client.respond = emit => { emit('partial'); return { stopReason: 'cancelled' }; };
  await assert.rejects(run(next), { name: 'AbortError' });
  assert.deepEqual([manager.warmSessions.size, closed.length, prompts.length], [0, 1, 2]);
});

test('08/09: deferred image reads stay ordered, successful results survive an allowed rebuild', async (t) => {
  const reads = [];
  const { client, run, prompts } = fixture(t, async ({ id }) => {
    reads.push(id);
    if (id === '0') await tick();
    return { data: Buffer.from(id) };
  });
  await run(first);
  client.respond = () => {
    client.respond = emit => { emit('ok'); return {}; };
    throw new Error('session expired');
  };
  await run(images(2));
  assert.deepEqual(reads, ['0', '1']);
  assert.equal(prompts.length, 3);
  for (const { prompt } of prompts.slice(1)) {
    assert.deepEqual(prompt.slice(1).map(b => Buffer.from(b.data, 'base64').toString()), ['0', '1']);
  }
});

test('02: legacy model metadata is sufficient when it already matches', async (t) => {
  const { client, run, prompts } = fixture(t);
  client.newSession = async () => ({ sessionId: 'legacy-local', models: { currentModelId: 'mock' } });
  client.configure = () => { throw new Error('configuration not supported'); };
  await run(first);
  assert.equal(prompts.length, 1);
});

test('09: cumulative declared image size is checked before any session or read', async (t) => {
  const { run, adapter, prompts, created } = fixture(t);
  let reads = 0;
  adapter.setImageReader(async () => { reads++; });
  await assert.rejects(run(images(2, 128_000_001)), /256 MB/u);
  assert.deepEqual([reads, prompts.length, created.length], [0, 0, 0]);
});

const largeSize = 64 * 1024 * 1024 + 1;
function gatedImageAdapter() {
  const reads = [];
  let unlock;
  const gate = new Promise(resolve => { unlock = resolve; });
  const adapter = new AntigravityLlmAdapter({
    async *streamTurn({ promptBlocks, signal }) {
      const id = promptBlocks[1]?.data;
      if (id && Buffer.from(id, 'base64').toString() === 'hold') await gate;
      signal?.throwIfAborted();
      yield { kind: 'text', text: 'ok' };
    },
  }, { readImage: async block => {
    const { id } = block.attachment;
    reads.push(id);
    if (id === 'fail') throw new Error('fixture');
    return { data: Buffer.from(id), mimeType: 'image/png' };
  } });
  const stream = (id, sizes, signal) => adapter.stream({ signal, messages: [user([
    { type: 'text', text: 'check' },
    ...sizes.map(size => ({ type: 'image', attachment: { id, size } })),
  ])] });
  const run = (...args) => Array.fromAsync(stream(...args));
  return { reads, unlock, run, stream, adapter };
}

test('大图按轮排队，恰好 64 MiB 与纯文字不等待；排队取消不读图', async () => {
  const { reads, unlock, run } = gatedImageAdapter();
  const first = run('hold', [largeSize]);
  await tick();
  const ctrl = new AbortController();
  const wait = run('cancel', [largeSize], ctrl.signal);
  const cancelled = assert.rejects(wait, { name: 'AbortError' });
  const more = run('sum', [largeSize - 1, 1]);
  const unknown = run('unknown', [undefined]);
  try {
    await tick();
    ctrl.abort();
    await cancelled;
    await run('small', [largeSize - 1]);
    assert.equal((await run('plain', [])).at(-1).type, 'finish');
    assert.deepEqual(reads, ['hold', 'small']);
    assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0);
  } finally { unlock(); await Promise.all([first, more, unknown]); }
  assert.deepEqual(reads, ['hold', 'small', 'sum', 'sum', 'unknown']);
});

test('读取失败、消费方提前退出后释放大图名额；不泄漏取消监听', async () => {
  const { run, stream, reads } = gatedImageAdapter();
  await assert.rejects(run('fail', [largeSize]), /图片读取失败/u);
  const ctrl = new AbortController();
  const active = stream('early', [largeSize], ctrl.signal);
  await active.next();
  const other = run('next', [largeSize]);
  await tick();
  const before = reads.slice();
  await active.return();
  await other;
  assert.deepEqual(before, ['fail', 'early']);
  assert.deepEqual(reads, ['fail', 'early', 'next']);
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0);
});

test('等待大图名额时卸载适配器，不得继续读取或发送', async () => {
  const owner = gatedImageAdapter();
  const next = gatedImageAdapter();
  const first = owner.run('hold', [largeSize]);
  await tick();
  const queued = next.run('queued', [undefined]);
  await tick();
  next.adapter.dispose();
  owner.unlock();
  await Promise.all([first, assert.rejects(queued, { name: 'AbortError' })]);
  assert.deepEqual(next.reads, []);
});

test('已开始读取的大图取消后立即让出名额，未知大小轮次只读取一次', async () => {
  const ctrl = new AbortController();
  const { adapter, run, reads } = gatedImageAdapter();
  adapter.setImageReader(async block => {
    reads.push(block.attachment.id);
    if (block.attachment.id === 'blocked') return new Promise(() => {});
    return { data: Buffer.from('a'), mimeType: 'image/png' };
  });
  const active = run('blocked', [largeSize], ctrl.signal);
  await tick();
  const waiting = run('waiting', [0]);
  await tick();
  const before = reads.slice();
  ctrl.abort();
  await assert.rejects(active, { name: 'AbortError' });
  await waiting;
  assert.deepEqual(before, ['blocked']);
  assert.deepEqual(reads, ['blocked', 'waiting']);
});

test('申报偏小但实读大于 64 MiB，在编码前补排队并支持取消', async () => {
  const owner = gatedImageAdapter();
  const next = gatedImageAdapter();
  const active = owner.run('hold', [largeSize]);
  await tick();
  const controller = new AbortController();
  let reads = 0;
  next.adapter.setImageReader(async () => {
    reads++;
    return { data: Buffer.alloc(largeSize), mimeType: 'image/png' };
  });
  const checked = assert.rejects(next.run('unknown', [1], controller.signal), { name: 'AbortError' });
  await tick();
  controller.abort();
  owner.unlock();
  await Promise.all([checked, active]);
  assert.equal(reads, 1);
  await owner.run('free', [largeSize]);
});

test('主缓存：业务日期改变必须重建且送达，时钟跳动仍续接', async t => {
  const {run, prompts, created} = fixture(t);
  const today = 'Deadline: 2027-04-01 08:00';
  const tomorrow = 'Deadline: 2027-04-02 13:55';
  await run(first, {systemPrompt: today + '\nclock: 10:20'});
  await run(next, {systemPrompt: tomorrow + '\nclock: 10:21'});
  assert.notEqual(prompts[0].sessionId, prompts[1].sessionId);
  assert.ok(created[1].includes(tomorrow));
  await run([...next, answer('ok'), user('three')], {systemPrompt: tomorrow + '\nclock: 10:22'});
  assert.equal(prompts[1].sessionId, prompts[2].sessionId);
  assert.equal(created.length, 2);
});

test('主缓存：标题与主对话同指纹也不借用、替换或重排主预热，普通无工具请求仍受益', async t => {
  const {run, manager, prewarm, prompts, created} = fixture(t);
  await run([user('session-title')], {sessionId:'main'});
  assert.equal(prewarm.length, 1);
  const pending = manager.prewarmedSession = {
    ...prewarm[0], sessionId:'main-ready', createdAt:Date.now(),
    configOptions:[{id:'model',currentValue:'mock'}],
  };
  await run(first, {sessionId:'aux', purpose:'session-title'});
  assert.equal(manager.prewarmedSession, pending);
  assert.equal(created.length, 2);
  assert.equal(prewarm.length, 1);
  await run(first, {sessionId:'chat2'});
  assert.equal(prompts.at(-1).sessionId, 'main-ready');
  assert.equal(prewarm.length, 2);
});

test('主缓存：标题完成不改定时器及持久模板，其他辅助用途不被误判', async t => {
  const {run, manager, prompts} = fixture(t);
  manager.config.disablePrewarm = false;
  delete manager._schedulePrewarm;
  const saved = [];
  manager._savePrewarmTemplate = args => saved.push(args.systemToolsHash);
  const original = manager._schedulePrewarm.bind(manager);
  manager._schedulePrewarm = opts => original({...opts, delayMs:60000});
  await run(first, {sessionId:'main',systemPrompt:'main'});
  const timer = manager.prewarmTimer;
  assert.ok(timer);
  await run(first, {sessionId:'title',purpose:'session-title',systemPrompt:'title'});
  assert.equal(saved.length, 1);
  assert.equal(manager.prewarmTimer === timer, true);
  await run(first, {sessionId:'other',purpose:'other',systemPrompt:'other'});
  assert.equal(saved.length, 2);
  assert.equal(prompts.length, 3);
});

test('主缓存：旧预热模板用途不明时不启动或删除它', t => {
  const {manager} = fixture(t);
  manager.config.disablePrewarm = false;
  const path = manager._prewarmTemplatePath();
  const legacy = JSON.stringify({systemToolsHash:'old',cwd:tmpdir(),savedAt:Date.now()});
  writeFileSync(path,legacy);
  assert.equal(manager.prewarmFromPersistedTemplate(),false);
  assert.equal(readFileSync(path,'utf8'),legacy);
});

const background = async (t, mode='finishing') => {
  const f = fixture(t);
  const {client,manager,dir,created} = f;
  manager.config.disablePrewarm = false;
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const query = {systemToolsHash:'same',cwd:dir,toolTag:'tag',model:'mock',reasoningEffort:'medium'};
  const options = [{id:'model',currentValue:'mock'},{id:'thought_level',currentValue:'low'}];
  client.newSession = async () => {
    const n = created.push('new');
    if(n===1 && mode==='early'){started.resolve();await gate.promise;}
    return {sessionId:'test-'+n,configOptions:options};
  };
  client.configure = async () => {
    if(!client.waiting && mode!=='early'){client.waiting=true;started.resolve();await gate.promise;}
    return {};
  };
  AntigravitySessionManager.prototype._schedulePrewarm.call(manager,
    {...query,systemPromptAppend:'test',skipTemplateSave:true,delayMs:0});
  await new Promise(ok=>setTimeout(ok,10));
  await started.promise;
  const send=async (extra={})=>{
    let meta;
    await Array.fromAsync(manager.streamTurn({...query,prompt:'x',beforePrompt:v=>{meta=v},...extra}));
    return meta;
  };
  t.after(()=>gate.resolve());
  return {...f,gate,send,query};
};

test('预热接管：仅一个前台取得正在配置的会话，另一个独立发送',async t=>{
  const {send,gate,prompts,created,manager,query}=await background(t);
  assert.equal(manager.peekPrewarmedToolTag(query),'tag');
  const a=send();await tick();
  const b=await send();
  gate.resolve();
  const first=await a;
  assert.equal(first.sessionSource,'prewarm');
  assert.equal(first.prewarmState,'joined');
  assert.equal(b.sessionSource,'new');
  assert.equal(created.length,2);
  assert.deepEqual(prompts.map(x=>x.sessionId),['test-2','test-1']);
  assert.equal(manager.prewarmedSession,undefined);
});
test('预热接管：早期新建没有估时不等待；标题不能抢占',async t=>{
  const {send,gate,manager}=await background(t,'early');
  assert.equal((await send()).prewarmState,'building');
  assert.equal((await send({isSessionTitle:true})).prewarmState,'title');
  gate.resolve();await tick();assert.equal(manager.prewarmedSession.sessionId,'test-1');
});
test('预热接管：目录、模型、思考、工具指纹、标签不同不等待',async t=>{
  const {send,gate,manager}=await background(t);
  for(const k of ['cwd','model','reasoningEffort','systemToolsHash','toolTag']){
    assert.equal((await send({[k]:'different'})).prewarmState,'mismatch',k);
  }
  gate.resolve();await tick();assert.equal(manager.prewarmedSession.sessionId,'test-1');
});
test('预热接管：取消等待不取消共用连接、不发消息且后续能命中',async t=>{
  const {send,gate,prompts,cancelled}=await background(t);
  const ac=new AbortController();
  const a=send({signal:ac.signal});await tick();ac.abort();
  await assert.rejects(a,{name:'AbortError'});
  gate.resolve();await tick();
  assert.equal(prompts.length,0);assert.deepEqual(cancelled,[]);
  assert.equal((await send()).sessionSource,'prewarm');
  assert.deepEqual(prompts.map(x=>x.sessionId),['test-1']);
});
test('预热接管：短等待到期退回前台新建，迟到的空白会话可供下次使用',async t=>{
  const {send,gate,prompts,manager}=await background(t);
  const a=await send();
  assert.equal(a.prewarmState,'timeout');
  assert.ok(a.joinMs>=80);
  gate.resolve();await tick();
  assert.equal(manager.prewarmedSession.sessionId,'test-1');
  assert.deepEqual(prompts.map(x=>x.sessionId),['test-2']);
});
test('预热接管：同一目录重新登录后拒绝旧代次，旧会话被释放',async t=>{
  const {gate,manager,closed}=await background(t);
  manager._bumpAuthGen(manager.profileDir);gate.resolve();await tick();
  assert.equal(manager.prewarmedSession,undefined);assert.deepEqual(closed,['test-1']);
});
test('启动调度：预恢复期间前台已开始，不再加载旧模板抢位',async t=>{
  const {manager}=fixture(t);let count=0;
  const wait=Promise.withResolvers();
  manager.preResumeLatestWarmSession=()=>wait.promise;
  manager.prewarmFromPersistedTemplate=()=>{count++};
  const task=manager.startBackgroundWarmup(()=>false);await tick();
  await Array.fromAsync(manager.streamTurn({prompt:'hello'}));
  wait.resolve();await task;assert.equal(count,0);
});
test('启动调度：没有前台请求时仍依次预恢复、预热，销毁时不再调度',async t=>{
  const {manager}=fixture(t);const order=[];
  manager.preResumeLatestWarmSession=async()=>{order.push(1)};
  manager.prewarmFromPersistedTemplate=()=>order.push(2);
  await manager.startBackgroundWarmup(()=>false);
  assert.deepEqual(order,[1,2]);
  await manager.startBackgroundWarmup(()=>true);
  assert.deepEqual(order,[1,2]);
});

test('预热接管：切换再切回也不能将先前的前台等待改为重发', async t=>{
  const {manager,send,gate,prompts,closed,dir}=await background(t);
  const task=send();await tick();
  manager.setProfileDir(join(dir,'empty'));
  manager.setProfileDir(dir);
  gate.resolve();
  await assert.rejects(task,{name:'AbortError'});
  await tick();
  assert.equal(prompts.length,0);
  assert.equal(manager.prewarmedSession,undefined);
  assert.deepEqual(closed,['test-1']);
});
test('预热接管：同一连接预计即将建好时直接取得结果，无额外新建',async t=>{
  const {manager,send,gate,prompts,created}=await background(t,'early');
  // 模拟上次同连接建会话用时 5s，当前已等待 5s。
  manager._warmFlight.expectedMs=5000;
  manager._warmFlight.started=performance.now()-5000;
  const task=send();await tick();gate.resolve();
  assert.equal((await task).prewarmState,'joined');
  assert.equal(created.length,1);
  assert.deepEqual(prompts.map(x=>x.sessionId),['test-1']);
});
test('预热接管：后台创建失败自动回退且不误发重试',async t=>{
  const {manager,send,gate,prompts}=await background(t,'early');
  manager._warmFlight.expectedMs=5000;
  manager._warmFlight.started=performance.now()-5000;
  const task=send();await tick();gate.reject(Error('offline'));
  assert.equal((await task).prewarmState,'fallback');
  assert.deepEqual(prompts.map(x=>x.sessionId),['test-2']);
  assert.equal(manager.prewarmInFlight,false);
});

// Beta.2：通过适配器/宿主清理入口验证，而不是只测序列化函数。
for (const prior of [false, true]) {
  test('Beta2 正常退出保存待写索引，已有历史=' + prior, async t => {
    const {manager, run, unmount} = fixture(t, async () => {});
    if (prior) {
      await run(first, {sessionId:'old'});
      manager._savePersistedWarmSessions();
    }
    await run(first, {sessionId:'new'});
    const before = [...manager.warmSessions.keys()];
    assert.equal(before.length, prior ? 2 : 1);
    assert.ok(manager._warmSaveDirty);
    unmount();
    const loaded = new AntigravitySessionManager({profileDir:manager.profileDir});
    try {
      assert.deepEqual([...loaded.warmSessions.keys()],before);
      assert.ok([...loaded.warmSessions.values()].every(x=>x.needsResume));
    } finally { loaded.dispose(); }
  });
}

for (const mode of ['same','own','missing']) {
  test('Beta2 标题不占四个续聊槽位或进入恢复索引：'+mode, async t => {
    const {manager, run, prompts, closed, client} = fixture(t);
    client.respond = emit => { emit('ok'); return {usage:{inputTokens:4,outputTokens:1}}; };
    const main = [], titles = [];
    for (let j=0; j<4; j++) {
      const sessionId = 'm'+j;
      await run(first, {sessionId});
      main.push(prompts.at(-1).sessionId);
      const events = await run(first, {purpose:'session-title', systemPrompt:'title',
        sessionId:mode==='same'?sessionId:mode==='own'?'title'+j:undefined});
      assert.equal(events.filter(x=>x.type==='usage').length,1);
      titles.push(prompts.at(-1).sessionId);
    }
    assert.deepEqual([...manager.warmSessions.keys()], main);
    assert.deepEqual(closed,titles);
    manager._savePersistedWarmSessions();
    assert.deepEqual(JSON.parse(readFileSync(manager._warmSessionsPath(),'utf8')).map(x=>x.sessionId),main);
    await run(next,{sessionId:'m0'});
    assert.equal(prompts.at(-1).sessionId,main[0]);
  });
}

test('Beta2 标题即使与主对话有相同历史也不借用主对话', async t => {
  const {run,prompts} = fixture(t);
  await run(first);
  await run(next,{purpose:'session-title'});
  await run(next);
  assert.notEqual(prompts[0].sessionId,prompts[1].sessionId);
  assert.equal(prompts[0].sessionId,prompts[2].sessionId);
});

for (const when of ['before','after','disposed','changed','sibling']) {
  test('Beta2 启动时取消新请求，补位仅限原连接空闲状态：'+when,async t=>{
    const {manager, client, run, stream} = fixture(t);
    manager.config.disablePrewarm=false;
    const resume=Promise.withResolvers(), start=Promise.withResolvers();
    let disposed=false,restored=0;
    manager.preResumeLatestWarmSession=()=>resume.promise;
    manager.prewarmFromPersistedTemplate=()=>{restored++};
    const boot=manager.startBackgroundWarmup(()=>disposed);
    await tick();
    const ctrl=new AbortController();
    const original=client.request.bind(client);
    client.request=async (method,params,ms,signal)=>{
      if(method!=='session/prompt'||params.sessionId!=='local-1')return original(method,params,ms,signal);
      start.resolve();
      return new Promise((_,reject)=>signal.addEventListener('abort',
        ()=>reject(new DOMException('cancel','AbortError')),{once:true}));
    };
    const task=Array.fromAsync(await stream(first,{signal:ctrl.signal}));
    await start.promise;
    if(when==='sibling')await run(first,{sessionId:'other'});
    if(when!=='before'){ resume.resolve();await boot;assert.equal(restored,0); }
    if(when==='disposed')disposed=true;
    if(when==='changed')manager._bumpAuthGen(manager.profileDir);
    ctrl.abort();
    await assert.rejects(task,{name:'AbortError'});
    resume.resolve();await boot;await tick();
    assert.equal(restored,when==='after'||when==='before'?1:0);
  });
}

const waitUntil = async condition => {
  for(let i=0;i<200;i++){ if(condition())return;await new Promise(resolve=>setTimeout(resolve,5)); }
  assert.fail('预热未按时完成');
};
for (const mode of ['timer','inflight','latest','switch','failed']) {
  test('Beta2 预热只保留最新需求且不并发创建：'+mode,async t=>{
    const {manager, client, dir, closed} = fixture(t);
    manager.config.disablePrewarm=false;
    delete manager._schedulePrewarm;
    const gate=Promise.withResolvers(), seen=[];
    let running=0,peak=0;
    client.newSession=async ({systemPromptAppend:key})=>{
      peak=Math.max(peak,++running);seen.push(key);
      try {
        if(key==='A'){await gate.promise;if(mode==='failed')throw Error('fixture');}
        return {sessionId:key,configOptions:[]};
      } finally { running--; }
    };
    const schedule=(key,delayMs=0)=>manager._schedulePrewarm({systemToolsHash:key,
      systemPromptAppend:key,cwd:dir,delayMs,skipTemplateSave:true});
    schedule('A');await waitUntil(()=>running===1);
    schedule('B',mode==='timer'?55:0);
    if(mode!=='timer')await waitUntil(()=>!manager.prewarmTimer);
    if(mode==='latest'){schedule('C');await waitUntil(()=>!manager.prewarmTimer)}
    if(mode==='switch')manager.setProfileDir(join(dir,'other'));
    gate.resolve();await tick();
    if(mode==='switch'){
      await new Promise(ok=>setTimeout(ok,25));
      assert.deepEqual(seen,['A']);assert.equal(manager.prewarmedSession,undefined);return;
    }
    const expected=mode==='latest'?'C':'B';
    await waitUntil(()=>!manager.prewarmTimer&&!manager.prewarmInFlight);
    assert.deepEqual(seen,['A',expected]);assert.equal(peak,1);
    assert.equal(manager.prewarmedSession?.sessionId,expected);
    if(mode!=='failed')assert.deepEqual(closed,['A']);
  });
}

for (const stop of ['cancel','read-error']) {
  test('Beta3 已就绪续聊读图前中止，不丢弃干净绑定：'+stop, async t => {
    const {adapter,manager,client,run,prompts,closed,cancelled}=fixture(t);
    await run(first);
    const ctrl=new AbortController();
    let rejectRead;
    adapter.setImageReader(()=>new Promise((_,reject)=>{rejectRead=reject;}));
    const pending=run(images(1,128),{signal:ctrl.signal});
    await tick();
    assert.equal(client.updateListeners.size,1);
    const check=assert.rejects(pending,stop==='cancel'?{name:'AbortError'}:/图片/u);
    if(stop==='cancel')ctrl.abort();else rejectRead(new Error('missing fixture'));
    await check;
    assert.deepEqual([prompts.length,cancelled.length,closed.length,client.updateListeners.size],[1,0,0,0]);
    assert.equal(manager.warmSessions.get('local-1')?.busy,false);
    await run(next);
    assert.equal(prompts[1].sessionId,'local-1');
    assert.deepEqual(prompts[1].prompt,[{type:'text',text:'[user]\ntwo'}]);
  });
}

test('Beta3 已送出才取消：废弃本轮绑定，不复用不确定历史',async t=>{
  const {client,run,manager,prompts,cancelled}=fixture(t);
  await run(first);
  const ac=new AbortController();
  let done;
  client.respond=()=>new Promise(resolve=>{done=resolve;});
  const pending=run(next,{signal:ac.signal});
  await tick();
  const check=assert.rejects(pending,{name:'AbortError'});
  ac.abort();
  await check;
  done({usage:{inputTokens:15}});
  await tick();
  assert.equal(manager.warmSessions.size,0);
  assert.deepEqual(cancelled,['local-1']);
  client.respond=emit=>{emit('ok');return {};};
  await run(next);
  assert.notEqual(prompts[2].sessionId,prompts[1].sessionId);
});

test('Beta3 官方主动取消并回报用量：只记一次，不伪造成功或重试',async t=>{
  const {manager,adapter,client,run,prompts}=fixture(t);
  adapter.accountStore={getActive:()=>({id:'A'})};
  const counts=[];
  manager.onUsage=u=>counts.push(u.totalTokens);
  for(const usage of [{inputTokens:11,cachedReadTokens:7,outputTokens:2},undefined]){
    client.respond=()=>({stopReason:'cancelled',usage});
    await assert.rejects(run(first),{name:'AbortError'});
  }
  assert.deepEqual(counts,[20]);
  assert.deepEqual(adapter.usageJournal.list('A').map(x=>[x.status,x.tokens]),[['cancelled',20]]);
  assert.equal(prompts.length,2);
  assert.equal(manager.warmSessions.size,0);
});

test('Beta3 预恢复首轮、普通续用与未回报/显式零/正数缓存分开记录',async t=>{
  const {manager,adapter,client,run,resumes}=fixture(t);
  adapter.accountStore={getActive:()=>({id:'A'})};
  await run(first);
  manager.config.disablePrewarm=false;
  manager._savePersistedWarmSessions();
  manager.warmSessions.clear();
  manager._loadPersistedWarmSessions();
  assert.equal(await manager.preResumeLatestWarmSession(),true);
  let history=first;
  for(const field of [{},{cachedReadTokens:0},{cacheReadTokens:31}]){
    client.respond=emit=>{emit('ok');return {usage:{inputTokens:7,outputTokens:2,...field}};};
    history=[...history,answer('ok'),user('more')];
    await run(history);
  }
  assert.deepEqual(resumes,['local-1']);
  assert.deepEqual(adapter.usageJournal.list('A').reverse().map(x=>[x.context.sessionSource,x.context.cacheReadMissing===true,x.cacheReadTokens??0]),
    [['restored',true,0],['reuse',false,0],['reuse',false,31]]);
});

test('Beta3 读图期间更改模型后中止，不保留配置可能变化的会话',async t=>{
  const {adapter,client,run,manager,closed}=fixture(t);
  await run(first);
  const ac=new AbortController();
  adapter.setImageReader(()=>new Promise(()=>{}));
  let changed=0;
  client.configure=async()=>{changed++;return {};};
  const pending=run(images(1,128),{signal:ac.signal,model:'other'});
  const check=assert.rejects(pending,{name:'AbortError'});
  await tick();
  assert.ok(changed>0);
  ac.abort();
  await check;
  assert.equal(manager.warmSessions.size,0);
  assert.deepEqual(closed,['local-1']);
});

test('Beta3 迟到的已取消回报不重复记账，不产生成功事件',async t=>{
  const {manager,client,run,adapter}=fixture(t);
  adapter.accountStore={getActive:()=>({id:'A'})};
  const ac=new AbortController();
  let done,reported=0;
  manager.onUsage=()=>reported++;
  client.respond=()=>new Promise(resolve=>{done=resolve;});
  const check=assert.rejects(run(first,{signal:ac.signal}),{name:'AbortError'});
  await tick();
  ac.abort();
  await check;
  done({stopReason:'cancelled',usage:{inputTokens:99}});
  await tick();
  assert.equal(reported,0);
  assert.deepEqual(adapter.usageJournal.list('A'),[]);
});


for (const [name, options] of [
  ['标题', { purpose: 'session-title' }],
  ['无会话号', { sessionId: undefined }],
  ['空白会话号', { sessionId: '  ' }],
]) {
  test('一次性请求不计算续聊指纹，仍然收尾且主会话可继续：' + name, async t => {
    const { run, manager, prompts, closed } = fixture(t);
    const calls = [];
    const original = manager.streamTurn.bind(manager);
    manager.streamTurn = opts => {
      const record = { hashes: opts.messageHashes };
      calls.push(record);
      return original({ ...opts, onSessionEntry(entry, settle) {
        opts.onSessionEntry(entry, hash => {
          record.settled = true;
          record.reply = hash;
          settle(hash);
        });
      } });
    };
    await run(first);
    await run(next, options);
    await run(next);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1], { hashes: [], settled: true, reply: undefined });
    assert.equal(calls[0].hashes.length, 1);
    assert.ok(calls[0].reply);
    assert.equal(calls[2].hashes.length, next.length);
    assert.equal(calls[2].hashes[1], calls[0].reply);
    assert.deepEqual(closed, [prompts[1].sessionId]);
    assert.equal(prompts[2].sessionId, prompts[0].sessionId);
    assert.notEqual(prompts[1].sessionId, prompts[0].sessionId);
    assert.ok(prompts[1].prompt[0].text.includes('one'));
  });
}

test('发图延迟合并旧版提示时沿用本轮快照，保留转义、换行和图片', async t => {
  const tools = [{ name: 'lookup', description: '原说明', inputSchema: { type: 'object' } }];
  const text = '中文🙂\n"反斜线\\\n下一行';
  const adapter = new AntigravityLlmAdapter({
    async *streamTurn({ prompt, systemPromptAppend, fallbackPrompt, promptBlocks, imageBlocksPromise }) {
      tools[0].description = '变更后的说明';
      const images = imageBlocksPromise ? await imageBlocksPromise : promptBlocks.slice(1);
      assert.equal(images.length, 1);
      assert.equal(images[0].data, 'YWJj');
      assert.ok(systemPromptAppend.includes('原说明'));
      assert.ok(prompt.includes(text));
      const expected = systemPromptAppend + '\n\n' + prompt;
      assert.equal(fallbackPrompt(), expected);
      assert.equal(fallbackPrompt(), expected);
      yield { kind: 'text', text: 'ok' };
    },
  }, { readImage: async () => ({ data: Buffer.from('abc'), mimeType: 'image/png' }) });
  t.after(() => adapter.dispose());
  const events = await Array.fromAsync(adapter.stream({ systemPrompt: '规则\n🙂', tools, messages: [user([
    { type: 'text', text }, { type: 'image', attachment: { id: 'test', size: 3 } },
  ])] }));
  assert.equal(events.at(-1).reason.kind, 'stop');
});

test('旧版合并提示恰好达到图片预算时不因重复计算帧余量而拒绝', async t => {
  const { estimatePromptBytes, MAX_ACP_IMAGE_PAYLOAD_BYTES } = await import('../lib/core/acp-write-budget.js');
  const image = { type: 'image', attachment: { id: 'limit', size: 256_000_000 } };
  let reads = 0;
  let bytes;
  const adapter = new AntigravityLlmAdapter({
    async supportsSystemPromptAppend() { return false; },
    async *streamTurn({ fallbackPrompt }) {
      bytes = estimatePromptBytes(fallbackPrompt(), [image]);
      yield { kind: 'text', text: 'ok' };
    },
  }, { readImage: async () => {
    reads++;
    return { data: Buffer.from('x'), mimeType: 'image/png' };
  } });
  t.after(() => adapter.dispose());
  const run = systemPrompt => Array.fromAsync(adapter.stream({ systemPrompt, messages: [user([image])] }));
  await run('s');
  const exact = 's'.repeat(1 + MAX_ACP_IMAGE_PAYLOAD_BYTES - bytes);
  assert.equal((await run(exact)).at(-1).reason.kind, 'stop');
  assert.equal(bytes, MAX_ACP_IMAGE_PAYLOAD_BYTES);
  await assert.rejects(run(exact + 's'), { code: 'ACP_WRITE_TOO_LARGE' });
  assert.equal(reads, 2);
});

for (const mode of ['resume', 'restored', 'pending']) {
  test('恢复提示：无工具历史，沿用原标签且仅首个增量携带清单：' + mode, async t => {
    const { manager, adapter, client, run, created, prompts, resumes } = fixture(t);
    adapter.accountStore = { getActive: () => ({ id: 'A' }) };
    const tools = [{ name: 'glob', parameters: {} }, { name: 'fixture_only', description: 'private description' }];
    await run(first, { tools });
    const tag = created[0].match(/<([^<>]+)>\{"name":/u)[1];
    const text = () => prompts.at(-1).prompt[0].text;
    assert.ok(!text().includes('fixture_only'));
    // Existing Beta.4 sessions have no proof; preserve all previous fallback checks.
    for (const row of manager.warmSessions.values()) delete row.appendProof;
    manager._savePersistedWarmSessions();
    manager.warmSessions.clear();
    manager._loadPersistedWarmSessions();
    manager.config.disablePrewarm = false;
    let ready;
    if (mode === 'pending') {
      const gate = Promise.withResolvers();
      const resume = client.resumeSession;
      client.resumeSession = async opts => { await gate.promise; return resume(opts); };
      ready = manager.preResumeLatestWarmSession();
      t.after(() => gate.resolve());
      setImmediate(gate.resolve);
    } else if (mode === 'restored') {
      assert.equal(await manager.preResumeLatestWarmSession(), true);
    }
    await run(next, { tools });
    if (ready) assert.equal(await ready, true);
    assert.deepEqual(resumes, ['local-1']);
    assert.ok(text().includes('<' + tag + '>') && text().includes('</' + tag + '>'));
    assert.equal(text().split('fixture_only').length, 2);
    assert.doesNotMatch(text(), /private description|path=|pattern=/);
    client.respond = emit => {
      emit('<' + tag + '>{"name":"glob","arguments":{"pattern":"note-*.txt"}}</' + tag + '>');
      return {};
    };
    const events = await run([...next, answer('ok'), user('find notes')], { tools });
    assert.deepEqual(events.filter(e => e.type === 'block-end' && e.block.type === 'tool-call').map(e => e.block.name), ['glob']);
    assert.ok(!text().includes('fixture_only'));
    assert.equal(prompts.length, 3);
    assert.equal(created.length, 1);
  });
}

test('恢复提示：标题不消费，预恢复后读图取消也不消费提示', async t => {
  const { manager, adapter, run, prompts, resumes } = fixture(t);
  adapter.accountStore = { getActive: () => ({ id: 'A' }) };
  const tools = [{ name: 'fixture_only', parameters: {} }];
  await run(first, { tools });
  manager._savePersistedWarmSessions();
  manager.warmSessions.clear();
  manager._loadPersistedWarmSessions();
  manager.config.disablePrewarm = false;
  assert.equal(await manager.preResumeLatestWarmSession(), true);
  await run(first, { tools, purpose: 'session-title' });
  assert.ok(!prompts.at(-1).prompt[0].text.includes('fixture_only'));
  const controller = new AbortController();
  adapter.setImageReader(() => new Promise(() => {}));
  const cancelled = assert.rejects(run(images(1, 128), { tools, signal: controller.signal }), { name: 'AbortError' });
  await tick();
  controller.abort();
  await cancelled;
  await run(next, { tools });
  assert.deepEqual(resumes, ['local-1']);
  assert.equal(prompts.length, 3);
  assert.equal(prompts.at(-1).sessionId, 'local-1');
  assert.ok(prompts.at(-1).prompt[0].text.includes('fixture_only'));
});

test('恢复提示：恢复失败完整重建，不把增量提示拼入用户历史', async t => {
  const { manager, adapter, client, run, prompts, created } = fixture(t);
  adapter.accountStore = { getActive: () => ({ id: 'A' }) };
  const tools = [{ name: 'fixture_only', parameters: {} }];
  await run(first, { tools });
  manager._savePersistedWarmSessions();
  manager.warmSessions.clear();
  manager._loadPersistedWarmSessions();
  client.resumeSession = async () => { throw new Error('session not found'); };
  await run(next, { tools });
  assert.equal(prompts.length, 2);
  assert.equal(created.length, 2);
  assert.ok(created[1].includes('fixture_only'));
  assert.ok(!prompts.at(-1).prompt[0].text.includes('fixture_only'));
});

// DSH 0.14.1：无工具历史，恢复后先续算，再第一次查子目录。
// 断言模型真正收到的增量；合成模型输出只用于验证参数交付，不推断真实选参。
for (const optOut of [false, true]) for (const [pre, exact] of [[true, false], [false, false], [true, true], [false, true]]) {
  test('恢复提示：续算后首次查子目录：' + (exact ? '精确恢复' : '旧版轻量') + '：' + (pre ? '预恢复' : '按需') + (optOut ? '：本轮禁用工具' : ''), async t => {
    const { manager, adapter, client, run, created, prompts, resumes, prewarm } = fixture(t);
    adapter.accountStore = { getActive: () => ({ id: 'A' }) };
    const catalog = JSON.parse(readFileSync(new URL('./dsh-0141-briefs.json', import.meta.url), 'utf8'));
    const tools = [catalog.find(tool => tool.name === 'glob')];
    const history = [user('星河计划：第一天17份，第二天24份。共多少份？不调用工具。')];
    client.respond = emit => { emit('星河计划：41份'); return {}; };
    await run(history, { tools });
    const tag = created[0].match(/<([^<>]+)>\{"name":/u)[1];
    assert.ok(!prompts[0].prompt[0].text.includes('**/sub/'));
    const records = recordResume({client});
    if (exact) templateFor({manager, prewarm});
    else for (const row of manager.warmSessions.values()) delete row.appendProof;
    manager._savePersistedWarmSessions();
    manager.warmSessions.clear();
    manager._loadPersistedWarmSessions();
    if (pre) {
      manager.config.disablePrewarm = false;
      assert.equal(await manager.preResumeLatestWarmSession(), true);
    }
    history.push(answer('星河计划：41份'), user('第三天增加5份，三天合计？' + (optOut ? '不调用工具。' : '')));
    client.respond = emit => { emit('星河计划：46份'); return {}; };
    const neutral = await run(history, { tools });
    assert.ok(!neutral.some(e => e.block?.type === 'tool-call'));
    const delta = prompts[1].prompt[0].text;
    assert.equal(records[0].systemPromptAppend, exact ? created[0] : undefined);
    if (exact) assert.ok(created[0].includes('**/sub/*.txt'));
    if (!exact) assert.ok(delta.includes('DSH 宿主工具'));
    assert.equal(delta.split('**/sub/*.txt').length, exact || optOut ? 1 : 2);
    assert.equal(delta.split('**/sub/**/*.txt').length, exact || optOut ? 1 : 2);
    if (exact) assert.ok(records[0].systemPromptAppend.includes('**/sub/**/*.txt'));
    assert.ok(delta.includes('第三天增加5份'));
    assert.doesNotMatch(delta, /File glob including|星河计划：41份/);
    const args = { path: 'D:/lab/', pattern: '**/single/card-*.txt' };
    history.push(answer('星河计划：46份'), user('以 D:/lab/ 为起点，只找 single 目录第一层的 card-*.txt。'));
    client.respond = emit => {
      emit('<' + tag + '>' + JSON.stringify({ name: 'glob', arguments: args }) + '</' + tag + '>');
      return {};
    };
    const events = await run(history, { tools });
    const calls = events.filter(e => e.type === 'block-end' && e.block.type === 'tool-call');
    assert.deepEqual(calls.map(e => e.block.name), ['glob']);
    assert.deepEqual(JSON.parse(calls[0].block.arguments), args);
    assert.equal(prompts[2].prompt[0].text.split('**/sub/*.txt').length, 2);
    assert.deepEqual(resumes, ['local-1']);
    assert.equal(created.length, 1);
    assert.deepEqual(prompts.map(p => p.sessionId), ['local-1', 'local-1', 'local-1']);
  });
}

// Beta.5: the CLI sees append only at new/resume; subsequent prompt bodies stay incremental.
function reloadBinding(f, mutate) {
  f.manager._savePersistedWarmSessions();
  const file = join(f.dir, 'warm-sessions.json');
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes('SAMPLE_PALETTE'));
  if (mutate) { mutate(rows[0]); writeFileSync(file, JSON.stringify(rows)); }
  f.manager.warmSessions.clear();
  f.manager._loadPersistedWarmSessions();
  return rows[0];
}

const palette = { systemPrompt: 'SAMPLE_PALETTE', tools: [{ name: 'sample_color', parameters: {} }] };
function recordResume(f) {
  const calls = [], original = f.client.resumeSession;
  f.client.resumeSession = async opts => { calls.push(opts); return original(opts); };
  return calls;
}
function templateFor(f, overrides = {}) {
  f.manager.config.disablePrewarm = false;
  writeFileSync(f.manager._prewarmTemplatePath(), JSON.stringify({
    ...f.prewarm[0], savedAt: Date.now(), prewarmPolicy: 'exclude-title-v1', ...overrides,
  }));
}

for (const mode of ['foreground', 'background', 'pending']) {
  test('Beta5: exact append once across five restarts: ' + mode, async t => {
    const f = fixture(t), calls = recordResume(f);
    f.adapter.accountStore = { getActive: () => ({ id: 'A' }) };
    f.client.respond = emit => { emit('ok'); return { usage: {inputTokens: 10, outputTokens: 2} }; };
    let history = first;
    await f.run(history, palette);
    const original = f.created[0];
    assert.ok(original.includes('SAMPLE_PALETTE'));
    templateFor(f);
    for (let i = 1; i <= 5; i++) {
      const entry = reloadBinding(f);
      assert.match(entry.appendProof, /^[a-f0-9]{64}$/);
      let pending;
      if (mode !== 'foreground') {
        pending = f.manager.preResumeLatestWarmSession();
        if (mode === 'background') assert.equal(await pending, true);
      }
      history = [...history, answer('ok'), user('again')];
      await f.run(history, palette);
      if (pending) assert.equal(await pending, true);
      assert.equal(calls.length, i);
      assert.equal(calls.at(-1).systemPromptAppend, original);
      assert.equal(f.prompts.at(-1).prompt[0].text, '[user]\nagain');
      const ctx = f.adapter.usageJournal.list('A')[0].context;
      assert.equal(ctx.resumeAppendBytes, Buffer.byteLength(original));
      assert.equal(ctx.textBytes, Buffer.byteLength('[user]\nagain'));
      history = [...history, answer('ok'), user('normal')];
      await f.run(history, palette);
      assert.equal(calls.length, i);
      assert.equal(f.prompts.at(-1).prompt[0].text, '[user]\nnormal');
      assert.equal(f.adapter.usageJournal.list('A')[0].context.resumeAppendBytes, undefined);
    }
    assert.equal(f.created.length, 1);
    assert.equal(f.prompts.length, 11);
  });
}

for (const reason of ['legacy', 'digest', 'tag', 'directory', 'model', 'effort', 'unsupported', 'expired', 'same-length']) {
  test('Beta5: lightweight fallback: ' + reason, async t => {
    const f = fixture(t), calls = recordResume(f);
    await f.run(first, palette);
    reloadBinding(f, row => {
      if (reason === 'legacy') delete row.appendProof;
      if (reason === 'digest') row.appendProof = '0'.repeat(64);
      if (reason === 'tag') row.toolTag = 'other_test_tag';
      if (reason === 'directory') row.cwd = f.dir + '-other';
      if (reason === 'model') row.model = 'different';
      if (reason === 'effort') row.reasoningEffort = 'high';
    });
    if (reason === 'unsupported') f.client.initResult = {};
    if (reason === 'expired' || reason === 'same-length') {
      templateFor(f, reason === 'expired' ? { savedAt: 1 } :
        { systemPromptAppend: f.created[0].replace('SAMPLE', 'CHANGE') });
      assert.equal(await f.manager.preResumeLatestWarmSession(), true);
    }
    await f.run(next, palette);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].systemPromptAppend, undefined);
    assert.match(f.prompts.at(-1).prompt[0].text, /sample_color/);
    assert.doesNotMatch(f.prompts.at(-1).prompt[0].text, /SAMPLE_PALETTE/);
  });
}

test('Beta5: RPC resume transmits append only when advertised', async () => {
  const calls = [];
  const client = {
    start: async () => {},
    request: async (method, params) => {
      calls.push([method, params]);

      return {};
    },
  };
  const send = () => AntigravityAcpClient.prototype.resumeSession.call(client,
    { sessionId:'test', cwd:'lab', systemPromptAppend:'fixed' });
  await send();
  assert.equal(calls[0][1]._meta, undefined);
  client.initResult = { agentCapabilities:{ _meta:{antigravity:{systemPrompt:{append:true}}} } };
  await send();
  assert.equal(calls[1][0], 'session/resume');
  assert.equal(calls[1][1]._meta.antigravity.systemPrompt.append, 'fixed');
});

test('Beta5: explicit parameter rejection downgrades once before prompting', async t => {
  const f = fixture(t);
  await f.run(first, palette);
  reloadBinding(f);
  const attempts = [];
  f.client.resumeSession = async opts => {
    attempts.push(opts.systemPromptAppend);
    if (opts.systemPromptAppend) throw Object.assign(new Error('invalid params'), { rpcCode: -32602 });
    return {};
  };
  await f.run(next, palette);
  assert.deepEqual(attempts, [f.created[0], undefined]);
  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts.at(-1).prompt[0].text, /sample_color/);
});

test('Beta5: ambiguous resume error never retries RPC or sends the new prompt', async t => {
  const f = fixture(t);
  await f.run(first, palette);
  reloadBinding(f);
  let count = 0;
  f.client.resumeSession = async () => { count++; throw new Error('connection timed out'); };
  await assert.rejects(f.run(next, palette), /timed out/);
  assert.equal(count, 1);
  assert.equal(f.prompts.length, 1);
});

test('Beta5: a prewarmed session records its actual append, not the new caller’s text', async t => {
  const f = fixture(t), calls = recordResume(f);
  f.manager.config.disablePrewarm = false;
  AntigravitySessionManager.prototype._schedulePrewarm.call(f.manager, {
    ...palette, systemPromptAppend: 'different original', systemToolsHash: computeSystemToolsHash(palette),
    cwd: f.adapter.defaultCwd, toolTag: 'palette_test', model:'mock', delayMs:0, skipTemplateSave:true,
  });
  for (let i=0; i<60 && !f.manager.prewarmedSession; i++) await new Promise(r=>setTimeout(r,5));
  assert.ok(f.manager.prewarmedSession);
  await f.run(first, palette);
  assert.deepEqual(f.created, ['different original']);
  assert.ok(reloadBinding(f).appendProof);
  await f.run(next, palette);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].systemPromptAppend, undefined);
  assert.match(f.prompts.at(-1).prompt[0].text, /sample_color/);
});

const nativeGlob = JSON.parse(readFileSync(new URL('./dsh-0141-briefs.json', import.meta.url), 'utf8'))
  .find(tool => tool.name === 'glob');
const direct = '只在 D:/lab/ 下的 single 子目录第一层匹配 card-*.txt，不包含更深的目录。仅调用一次只读文件名匹配工具。';
for (const [name, content, expected, opts] of [
  ['direct', direct, true],
  ['same-name', [{type:'text',text:'只找根下 single 目录第一层的 tag-*.txt，排除同名目录'}], true],
  ['neutral', '继续计算第三天合计，不调用工具。', false],
  ['recursive', '递归查找所有子目录下的 *.txt', false],
  ['title', direct, false, {purpose:'session-title'}],
  ['custom', direct, false, {tools:[{name:'glob',parameters:{}}]}],
  ['no tools', direct, false, {tools:[]}],
  ['no tool instruction', '解释子目录第一层的 *.txt，不调用任何工具。', false],
]) {
  test('Beta6: scoped glob guidance: '+name, async t => {
    const f = fixture(t);
    await f.run([user(content)], {tools:[nativeGlob], ...opts});
    const text = f.prompts[0].prompt[0].text;
    assert.equal(text.includes('**/sub/*.txt'), expected);
    if (expected) {
      assert.match(text,/核对父路径/);
      assert.equal(text.split('**/sub/*.txt').length, 2);
      assert.ok(Buffer.byteLength(text.split('[user]')[0]) < 180);
    }
  });
}

// RC.4 desktop: single/**/card-*.txt missed both files; **/single/**/card-*.txt found both.
// Assert the prompt that crosses ACP, not a simulated model's choice of pattern.
const recursiveGlob = '只允许在 D:/lab 调用一次只读 glob。查找根目录下 single 目录及它的全部子目录中以 card- 开头的 .txt 文件。不要读内容，不调用其它工具。仅输出相对该根目录的匹配路径。';
for (const [name, content, expected, opts] of [
  ['original', recursiveGlob, true],
  ['nested', [{type:'text',text:'用 glob 搜索 single 下各级子目录的 card-*.txt'}], true],
  ['English', 'Use glob to find card-*.txt recursively under single', true],
  ['direct', direct, false],
  ['nonrecursive', '只找 single 下的 *.txt，不递归', false],
  ['title', recursiveGlob, false, {purpose:'session-title'}],
  ['custom', recursiveGlob, false, {tools:[{name:'glob',parameters:{}}]}],
  ['disabled', recursiveGlob, false, {tools:[]}],
  ['no tools', '不要调用任何工具，解释 glob 递归搜索 *.txt', false],
  ['neutral', '请解释递归函数。', false],
]) {
  test('RC.5: targeted recursive glob: ' + name, async t => {
    const f = fixture(t);
    await f.run([user(content)], {tools:[nativeGlob], ...opts});
    const prompt = f.prompts[0].prompt[0].text;
    const example = name === 'original' ? '**/single/**/card-*.txt' : '**/sub/**/*.txt';
    assert.equal(prompt.split(example).length, expected ? 2 : 1);
    if (expected) {
      assert.ok(Buffer.byteLength(prompt.split('[user]')[0]) <= 112);
      assert.ok(!prompt.includes('**/sub/*.txt'));
    }
  });
}

test('RC.5: recursive guidance after arithmetic, once per request and absent on follow-up', async t => {
  const f = fixture(t);
  const opts = {tools:[nativeGlob]};
  await f.run(first, opts);
  const h = [...first, answer('ok'), user(recursiveGlob)];
  await f.run(h, opts);
  await f.run([...h, answer('ok'), user('只计算 184+7，不调用工具。')], opts);
  assert.deepEqual(f.prompts.map(p=>p.prompt[0].text.split('**/single/**/card-*.txt').length), [1,2,1]);
  assert.equal(f.created.length, 1);
});

async function pairFixture(t) {
  const f = fixture(t);
  f.adapter.accountStore = { getActive: () => ({ id: 'A' }) };
  for (const sessionId of ['A','B','C']) await f.run(first, {...palette, sessionId});
  templateFor(f);
  const m = f.manager;
  let age = 0;
  for (const row of m.warmSessions.values()) row.lastUsedAt = Date.now() - (++age)*1000;
  m._savePersistedWarmSessions();
  m.warmSessions.clear();
  m._loadPersistedWarmSessions();
  assert.equal(await m.preResumeLatestWarmSession(), true);
  assert.deepEqual(f.resumes, ['local-1']);
  return f;
}

test('Beta6: second recent binding resumes once, never a third, no synthetic prompt', async t => {
  const f = await pairFixture(t);
  await f.run(next,{...palette, sessionId:'A'});
  await tick();
  assert.deepEqual(f.resumes,['local-1','local-2']);
  assert.equal(f.prompts.length,4);
  assert.equal(f.manager.warmSessions.get('local-2').resumeAppendBytes,Buffer.byteLength(f.created[1]));
  await f.run(next,{...palette, sessionId:'B'});
  await tick();
  assert.equal(f.prompts.at(-1).sessionId,'local-2');
  assert.deepEqual(f.resumes,['local-1','local-2']);
  assert.ok(f.manager.warmSessions.get('local-3').needsResume);
});

for (const reason of ['disabled','expired','unverified','busy','prewarming','template','same-host']) {
  test('Beta6: skip speculative resume: '+reason, async t => {
    const f = await pairFixture(t), m = f.manager;
    m.warmSessions.delete('local-3');
    const b = m.warmSessions.get('local-2');
    if (reason==='disabled') m.config.disablePrewarm=true;
    if (reason==='expired') b.lastUsedAt -= 601000;
    if (reason==='unverified') delete b.appendProof;
    if (reason==='busy') b.busy=true;
    if (reason==='prewarming') m.prewarmInFlight=true;
    if (reason==='template') templateFor(f,{systemPromptAppend:'different'});
    if (reason==='same-host') b.hostSessionId=m.warmSessions.get('local-1').hostSessionId;
    await f.run(next,{...palette,sessionId:'A'});
    await tick();
    assert.deepEqual(f.resumes,['local-1']);
    assert.equal(b.needsResume,true);
  });
}

test('Beta6: wait until tool results are delivered before warming the partner', async t => {
  const f = await pairFixture(t);
  const tag = f.created[0].match(/<([^<>]+)>\{"name":/u)[1];
  f.client.respond = emit => {
    emit('<'+tag+'>{"name":"sample_color","arguments":{}}</'+tag+'>');
    return {};
  };
  const opts = {...palette,sessionId:'A'};
  const events = await f.run(next,opts);
  const call = events.find(e => e.type === 'block-end' && e.block.type === 'tool-call').block;
  await tick();
  assert.deepEqual(f.resumes,['local-1']);
  f.client.respond = emit => { emit('done'); return {}; };
  await f.run([...next, answer([call]), {role:'tool',name:call.name,toolCallId:call.id,content:direct}],opts);
  await tick();
  assert.deepEqual(f.resumes,['local-1','local-2']);
  assert.equal(f.prompts.length,5);
});

test('Beta6: foreground joins partner, a rejected speculative resume stays recoverable', async t => {
  const f = await pairFixture(t), resume = f.client.resumeSession;
  let release;
  const hold = new Promise(resolve => {release=resolve;});
  f.client.resumeSession = async opts => {await resume(opts); await hold; throw Error('offline');};
  await f.run(next,{...palette,sessionId:'A'});
  await tick();
  assert.ok(f.manager.warmSessions.get('local-2').preResumePromise);
  f.client.resumeSession = resume;
  const pending = f.run(next,{...palette,sessionId:'B'});
  await tick();
  assert.equal(f.prompts.length,4);
  release();
  await pending;
  assert.deepEqual(f.resumes,['local-1','local-2','local-2']);
  assert.equal(f.prompts.length,5);
  assert.equal(f.prompts.at(-1).sessionId,'local-2');
});

for (const mode of ['idle', 'busy', 'disabled', 'changed', 'failed', 'switched', 'superseded',
  'visited', 'replaced', 'expired', 'new-auth', 'listener', 'claimed', 'foreground', 'next-warmup']) {
  test('Beta7: short restored answer overlaps startup warmup: ' + mode, async t => {
    const f = await pairFixture(t), m = f.manager;
    const gate = Promise.withResolvers();
    let creations = 0;
    f.client.newSession = async () => {
      creations++;
      await gate.promise;
      if (mode === 'failed') throw Error('warmup failed');
      return { sessionId:'fresh-' + creations, configOptions:[{id:'model', currentValue:'mock'}] };
    };
    delete m._schedulePrewarm;
    const setup = { ...f.prewarm[0], delayMs:0, skipTemplateSave:true };
    m._schedulePrewarm(setup);
    await waitUntil(() => m.prewarmInFlight);
    await f.run(next, { ...palette, sessionId:'A' });
    await tick();
    assert.deepEqual(f.resumes, ['local-1']);
    assert.equal(f.prompts.length, 4);
    const b = m.warmSessions.get('local-2');
    if (mode === 'busy') f.client.pending = new Map([[1, {}]]);
    if (mode === 'disabled') m.config.disablePrewarm = true;
    if (mode === 'changed') templateFor(f, {systemPromptAppend:'different'});
    if (mode === 'switched') m.setProfileDir(join(f.dir, 'other'));
    if (mode === 'superseded') m.warmSessions.delete('local-1');
    if (mode === 'visited') await f.run(next, { ...palette, sessionId:'B' });
    if (mode === 'replaced') m.warmSessions.set('local-2', { ...b });
    if (mode === 'expired') b.lastUsedAt -= 601000;
    if (mode === 'new-auth') m._bumpAuthGen(m.profileDir);
    if (mode === 'listener') f.client.updateListeners.add(() => {});
    if (mode === 'claimed') m._warmFlight.offer = () => true;
    if (mode === 'next-warmup') {
      m._schedulePrewarm({ ...setup, cwd:join(f.dir, 'elsewhere') });
      await waitUntil(() => !!m._warmFlight.next);
    }
    const resumeGate = Promise.withResolvers();
    if (mode === 'foreground') {
      const original = f.client.resumeSession;
      f.client.resumeSession = async opts => {
        const res = await original(opts);
        await resumeGate.promise;
        return res;
      };
    }
    gate.resolve();
    await waitUntil(() => !m.prewarmInFlight && !m.prewarmTimer);
    await tick();
    if (mode === 'foreground') {
      assert.ok(b.preResumePromise);
      const pending = f.run(next, { ...palette, sessionId:'B' });
      await tick();
      assert.equal(f.prompts.length, 4);
      resumeGate.resolve();
      await pending;
      assert.equal(f.prompts.at(-1).sessionId, 'local-2');
    }
    await tick();
    assert.deepEqual(f.resumes, ['idle', 'visited', 'foreground'].includes(mode)
      ? ['local-1', 'local-2'] : ['local-1']);
    assert.equal(f.prompts.length, ['visited', 'foreground'].includes(mode) ? 5 : 4);
    assert.equal(creations, mode === 'next-warmup' ? 2 : 1);
    if (mode === 'idle') {
      assert.equal(m.prewarmedSession.sessionId, 'fresh-1');
      assert.equal(b.resumeAppendBytes, Buffer.byteLength(f.created[1]));
    }
  });
}

for (const [minutes, startup] of [[2, true], [14, true], [18, true], [18, false], [59, true], [61, true]]) {
  test('恢复计时：闲置 ' + minutes + ' 分钟，启动预恢复=' + startup, async t => {
    const { manager: m, run, resumes, closed, created, prompts } = fixture(t);
    await run(first);
    const [original] = m.warmSessions.values();
    const used = Date.now() - minutes * 60000;
    original.lastUsedAt = used;
    m._savePersistedWarmSessions();
    m.warmSessions.clear();
    m._loadPersistedWarmSessions();
    assert.equal(m.warmSessions.size, 1);
    m.config.disablePrewarm = false;
    const serialized = m._serializeWarmSessions();
    if (startup) assert.equal(await m.preResumeLatestWarmSession(), minutes < 60);
    assert.equal(m._serializeWarmSessions(), serialized);
    assert.equal(m.getRuntimeStats().warmSessions, 1);
    await run(next);
    assert.deepEqual(resumes, ['local-1']);
    assert.deepEqual(closed, []);
    assert.equal(created.length, 1);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].sessionId, 'local-1');
  });
}

test('恢复计时：已预恢复但无人使用，15 分钟后仍释放，不滑动续期', async t => {
  const { manager: m, run, closed } = fixture(t);
  t.mock.timers.enable({ apis: ['Date','setTimeout'], now: Date.now() });
  await run(first);
  const [entry] = m.warmSessions.values();
  entry.lastUsedAt -= 18 * 60000;
  entry.needsResume = true;
  m.config.disablePrewarm = false;
  assert.equal(await m.preResumeLatestWarmSession(), true);
  t.mock.timers.tick(14 * 60000);
  assert.equal(m.getRuntimeStats().warmSessions, 1);
  t.mock.timers.tick(60001);
  assert.equal(m.getRuntimeStats().warmSessions, 0);
  assert.deepEqual(closed, ['local-1']);
});

for (const order of ['AB', 'BA']) {
  test('恢复计时：两条长闲置会话按原绑定续用，不错过第二条或多发问题：' + order, async t => {
    const f = fixture(t), m = f.manager, calls = recordResume(f);
    for (const sessionId of ['A', 'B']) await f.run(first, { ...palette, sessionId });
    templateFor(f);
    let minutes = 18;
    for (const e of m.warmSessions.values()) e.lastUsedAt = Date.now() - minutes++ * 60000;
    m._savePersistedWarmSessions();
    m.warmSessions.clear();
    m._loadPersistedWarmSessions();
    assert.equal(await m.preResumeLatestWarmSession(), true);
    for (const sessionId of order) {
      await f.run(next, { ...palette, sessionId });
      await tick();
      assert.equal(f.prompts.at(-1).sessionId, sessionId === 'A' ? 'local-1' : 'local-2');
      assert.equal(f.prompts.at(-1).prompt[0].text, '[user]\ntwo');
      if (sessionId === 'A' && order === 'AB') assert.equal(calls.length, 1);
    }
    assert.deepEqual(calls.map(c => c.systemPromptAppend), f.created);
    assert.deepEqual(f.resumes, ['local-1', 'local-2']);
    assert.equal(f.prompts.length, 4);
    assert.deepEqual(f.closed, []);
  });
}

test('恢复计时：旧模板仍走轻量工具提醒，不延长正常续用和磁盘有效期', async t => {
  const f = fixture(t), m = f.manager, calls = recordResume(f);
  await f.run(first, palette);
  templateFor(f, { savedAt: 1 });
  const [e] = m.warmSessions.values();
  e.lastUsedAt -= 18 * 60000;
  m.warmSessions.set('expired', { ...e, sessionId: 'expired', lastUsedAt: Date.now() - 25 * 3600000 });
  m._savePersistedWarmSessions();
  m.warmSessions.clear();
  m._loadPersistedWarmSessions();
  assert.equal(m.warmSessions.size, 1);
  assert.equal(await m.preResumeLatestWarmSession(), true);
  await f.run(next, palette);
  assert.equal(calls[0].systemPromptAppend, undefined);
  assert.equal(f.prompts.at(-1).sessionId, 'local-1');
  assert.match(f.prompts.at(-1).prompt[0].text, /sample_color/);
  m.warmSessions.get('local-1').lastUsedAt -= 16 * 60000;
  m._evictExpiredSessions();
  assert.equal(m.getRuntimeStats().warmSessions, 0);
});


for (const route of ['direct', 'joined', 'retry', 'ready']) {
  test('Beta9: foreground wait provenance, no extra prompts: ' + route, async t => {
    const f = fixture(t), m = f.manager;
    f.adapter.accountStore = { getActive: () => ({ id: 'A' }) };
    f.client.respond = emit => { emit('ok'); return { usage: { inputTokens: 10, outputTokens: 2 } }; };
    await f.run(first, palette);
    templateFor(f);
    reloadBinding(f, row => { row.lastUsedAt -= 18 * 60000; });
    const gated = route === 'joined' || route === 'retry';
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve());
    const resume = f.client.resumeSession;
    if (gated) f.client.resumeSession = async opts => {
      await gate.promise;
      if (route === 'retry') throw Error('synthetic background failure');
      return resume(opts);
    };
    const startup = route === 'direct' ? null : m.preResumeLatestWarmSession();
    if (route === 'ready') assert.equal(await startup, true);
    f.client.resumeSession = resume;
    const answerPending = f.run(next, palette);
    if (gated) {
      await tick();
      assert.equal(f.prompts.length, 1);
      gate.resolve();
      assert.equal(await startup, route === 'joined');
    }
    await answerPending;
    const ctx = f.adapter.usageJournal.list('A')[0].context;
    assert.equal(ctx.sessionSource, route === 'ready' ? 'restored' : 'resume');
    assert.equal(Number.isSafeInteger(ctx.resumeJoinMs), gated);
    assert.equal(Number.isSafeInteger(ctx.resumeDirectMs), route === 'direct' || route === 'retry');
    assert.equal(ctx.resumeMs ?? 0, (ctx.resumeJoinMs ?? 0) + (ctx.resumeDirectMs ?? 0));
    assert.deepEqual(f.resumes, ['local-1']);
    assert.equal(f.created.length, 1);
    assert.equal(f.prompts.length, 2);
    assert.equal(f.prompts.at(-1).prompt[0].text, '[user]\ntwo');
    await f.run([...next, answer('ok'), user('more')], palette);
    const reused = f.adapter.usageJournal.list('A')[0].context;
    assert.equal(reused.sessionSource, 'reuse');
    assert.equal(reused.resumeJoinMs, undefined);
    assert.equal(reused.resumeDirectMs, undefined);
  });
}

for (const mode of ['recent-pair', 'on-demand', 'wait-for-idle', 'stale-on-release',
  'too-far', 'over-limit', 'one-turn', 'no-proof', 'different-template', 'foreground-busy', 'other-newer']) {
  test('Beta9: narrow idle handoff for close multi-turn histories: ' + mode, async t => {
    const f = fixture(t), m = f.manager;
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    for (const sessionId of ['A', 'B']) {
      const opts = { ...palette, sessionId };
      await f.run(first, opts);
      if (mode !== 'one-turn' || sessionId === 'A') await f.run(next, opts);
    }
    const [a, b] = m.warmSessions.values();
    a.lastUsedAt = now - (mode === 'over-limit' ? 31 : 18) * 60000;
    b.lastUsedAt = a.lastUsedAt - (mode === 'too-far' ? 121000 : mode === 'other-newer' ? -1000 : 60000);
    if (mode === 'no-proof') delete b.appendProof;
    m._savePersistedWarmSessions();
    m.warmSessions.clear();
    m._loadPersistedWarmSessions();
    templateFor(f);
    if (!['on-demand', 'other-newer'].includes(mode)) assert.equal(await m.preResumeLatestWarmSession(), true);
    if (mode === 'different-template') templateFor(f, { systemPromptAppend: 'changed' });
    if (mode === 'foreground-busy') f.client.pending = new Map([[1, {}]]);
    const defer = ['wait-for-idle', 'stale-on-release'].includes(mode);
    if (defer) {
      m.prewarmInFlight = true;
      m._warmFlight = { valid: () => true };
    }
    const follow = [...next, answer('ok'), user('more')];
    await f.run(follow, { ...palette, sessionId: 'A' });
    await tick();
    if (defer) {
      const release = m._warmFlight.afterWarmup;
      m.prewarmInFlight = false;
      m._warmFlight = undefined;
      assert.deepEqual(f.resumes, ['local-1']);
      assert.equal(typeof release, 'function');
      if (mode === 'stale-on-release') t.mock.timers.tick(12 * 60000);
      release();
      await tick();
    }
    const warm = ['recent-pair', 'on-demand', 'wait-for-idle'].includes(mode);
    assert.deepEqual(f.resumes, warm ? ['local-1', 'local-2'] : ['local-1']);
    assert.equal(f.prompts.length, mode === 'one-turn' ? 4 : 5);
    assert.deepEqual(f.closed, []);
    if (warm) {
      await f.run(follow, { ...palette, sessionId: 'B' });
      assert.equal(f.prompts.at(-1).sessionId, 'local-2');
      assert.equal(f.prompts.at(-1).prompt[0].text, '[user]\nmore');
      assert.equal(f.resumes.length, 2);
      assert.equal(f.created.length, 2);
    }
  });
}


for (const overlap of [false, true]) {
  test('Beta9: one referenced idle check runs without waiting for external IO: ' + overlap, async t => {
    const f = await pairFixture(t), m = f.manager;
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve());
    if (overlap) {
      f.client.newSession = async () => { await gate.promise; return { sessionId: 'spare' }; };
      delete m._schedulePrewarm;
      m._schedulePrewarm({ ...f.prewarm[0], delayMs: 0, skipTemplateSave: true });
      await waitUntil(() => m.prewarmInFlight);
    }
    const immediate = globalThis.setImmediate, refs = [];
    const spy = t.mock.method(globalThis, 'setImmediate', (fn, ...args) => {
      const handle = immediate(fn, ...args);
      queueMicrotask(() => refs.push(handle.hasRef()));
      return handle;
    });
    await f.run(next, { ...palette, sessionId: 'A' });
    gate.resolve();
    await new Promise(resolve => immediate(resolve));
    await new Promise(resolve => immediate(resolve));
    spy.mock.restore();
    assert.deepEqual(refs, [true]);
    assert.deepEqual(f.resumes, ['local-1', 'local-2']);
    assert.equal(f.prompts.length, 4);
  });
}


async function readUsageOnly(manager) {
  const { registerUsageRoutes } = await import('../lib/api/routes/usage.js');
  let read;
  registerUsageRoutes({ register(route) {
    if (route.path === '/api/antigravity-acp/usage') read = route.handler;
  } }, { manager, quotaService: {
    hydrateFromDisk() {}, loadAccountQuota() {}, isAuthRevoked: () => false,
    getCachedQuota: () => null, isRefreshing: () => false,
  } });
  return (await (await read()).json()).runtime;
}

for (const withTool of [false, true]) for (const poll of [false, true]) {
  test('Idle index: two histories after restart, tool=' + withTool + ' poll=' + poll, async t => {
    const f = fixture(t), m = f.manager, histories = [];
    for (const sessionId of ['A', 'B']) {
      const opts = { ...palette, sessionId };
      f.client.respond = emit => { emit('ok'); return {}; };
      await f.run(first, opts);
      let history = next;
      if (withTool) {
        const tag = f.created.at(-1).match(/<([^<>]+)>\{"name":/u)[1];
        f.client.respond = emit => {
          emit('<'+tag+'>{"name":"sample_color","arguments":{}}</'+tag+'>');
          return {};
        };
        const events = await f.run(next, opts);
        const call = events.find(e => e.type === 'block-end' && e.block.type === 'tool-call').block;
        history = [...next, answer([call]), { role: 'tool', name: call.name, toolCallId: call.id, content: direct }];
      }
      f.client.respond = emit => { emit('done'); return {}; };
      await f.run(history, opts);
      histories.push(structuredClone([...history, answer('done'), user('more')]));
    }
    templateFor(f);
    let age = 18;
    for (const e of m.warmSessions.values()) e.lastUsedAt = Date.now() - age++ * 60000;
    m._savePersistedWarmSessions();
    if (poll) {
      assert.equal((await readUsageOnly(m)).warmSessions, 2);
      assert.deepEqual(f.closed, []);
      m._evictExpiredSessions();
      assert.equal((await readUsageOnly(m)).warmSessions, 0);
      assert.equal((await readUsageOnly(m)).warmSessions, 0);
      assert.deepEqual(f.closed, ['local-1','local-2']);
    }
    m._savePersistedWarmSessions();
    m.warmSessions.clear();
    m._loadPersistedWarmSessions();
    const loaded = m.warmSessions.size;
    await m.preResumeLatestWarmSession();
    for (const [i, sessionId] of ['A','B'].entries()) {
      await f.run(histories[i], { ...palette, sessionId });
      await tick();
    }
    t.diagnostic(JSON.stringify({ loaded, creates:f.created.length, resumes:f.resumes.length }));
    assert.equal(loaded, 2);
    assert.equal(f.created.length, 2);
    assert.deepEqual(f.resumes, ['local-1','local-2']);
    assert.equal(f.prompts.at(-1).prompt[0].text, '[user]\nmore');
  });
}


test('Idle index: foreground waits for one close before resuming; repeated polls are idempotent', async t => {
  const f = fixture(t), m = f.manager, gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  await f.run(first, palette);
  const [entry] = m.warmSessions.values();
  entry.lastUsedAt -= 18 * 60000;
  const before = m._serializeWarmSessions();
  const request = f.client.request;
  f.client.request = async (method, params) => {
    const answer = await request(method, params);
    if (method === 'session/close') await gate.promise;
    return answer;
  };
  m._evictExpiredSessions();
  await readUsageOnly(m);
  await readUsageOnly(m);
  assert.equal(m._serializeWarmSessions(), before);
  const pending = f.run(next, palette);
  await tick();
  assert.deepEqual(f.closed, ['local-1']);
  assert.deepEqual(f.resumes, []);
  assert.equal(f.prompts.length, 1);
  gate.resolve();
  await pending;
  assert.deepEqual(f.resumes, ['local-1']);
  assert.equal(f.created.length, 1);
  assert.equal(f.prompts.length, 2);
  assert.equal((await readUsageOnly(m)).warmSessions, 1);
});

test('Idle index: a cold binding still expires from original use, never from a poll', async t => {
  const f = fixture(t), m = f.manager;
  t.mock.timers.enable({ apis: ['Date','setTimeout'], now: Date.now() });
  await f.run(first, palette);
  t.mock.timers.tick(16 * 60000);
  await readUsageOnly(m);
  assert.equal(JSON.parse(m._serializeWarmSessions()).length, 1);
  t.mock.timers.tick(24 * 3600000 - 16 * 60000 + 1);
  await readUsageOnly(m);
  assert.equal(m.warmSessions.size, 0);
  assert.deepEqual(f.closed, ['local-1']);
  assert.deepEqual(JSON.parse(m._serializeWarmSessions()), []);
});

test('Idle index: do not revive a different delivered answer, or restore deleted entries', async t => {
  const f = fixture(t), m = f.manager;
  await f.run(first, palette);
  const [e] = m.warmSessions.values();
  e.lastUsedAt -= 18 * 60000;
  m._evictExpiredSessions();
  await readUsageOnly(m);
  assert.equal(m.deleteWarmSession(e.sessionId), true);
  await tick();
  assert.equal(m.warmSessions.size, 0);
  await f.run([...first, answer('not the same answer'), user('again')], palette);
  assert.deepEqual(f.resumes, []);
  assert.equal(f.created.length, 2);
});


test('Beta10: joined startup does not create a spare during the foreground prompt', async t => {
  const f = fixture(t), m = f.manager;
  f.adapter.accountStore = { getActive: () => ({ id: 'A' }) };
  await f.run(first, palette);
  templateFor(f);
  reloadBinding(f, () => {});
  delete m._schedulePrewarm;
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const resume = f.client.resumeSession;
  f.client.resumeSession = async opts => { entered.resolve(); await gate.promise; return resume(opts); };
  let during;
  f.client.respond = async emit => {
    await new Promise(resolve => setTimeout(resolve, 35));
    during = f.created.length;
    emit('ok');
    return { usage: { inputTokens: 10, outputTokens: 2 } };
  };
  const startup = m.startBackgroundWarmup(() => false);
  await entered.promise;
  const reply = f.run(next, palette);
  await tick();
  gate.resolve();
  await Promise.all([startup, reply]);
  assert.equal(during, 1);
  const ctx = f.adapter.usageJournal.list('A')[0].context;
  assert.equal(ctx.warmDeferred, 1);
  assert.equal(ctx.warmAtPrompt, 0);
  assert.ok(Number.isSafeInteger(ctx.backgroundResumeMs));
  assert.ok(ctx.firstUpdateMs <= ctx.firstTextMs);
  await waitUntil(() => !!m.prewarmedSession);
  assert.deepEqual([f.created.length, f.resumes.length, f.prompts.length], [2,1,2]);
});

for (const end of ['complete', 'disable', 'switch', 'cancel']) {
  test('Beta10: pending timer yields to concurrent turns including title: ' + end, async t => {
    const f = fixture(t), m = f.manager;
    await f.run(first, palette);
    templateFor(f);
    delete m._schedulePrewarm;
    const schedule = tag => m._schedulePrewarm({ ...f.prewarm[0], toolTag: tag, delayMs: 10, skipTemplateSave: true });
    const holds = [Promise.withResolvers(), Promise.withResolvers()];
    let started = 0;
    f.client.respond = async emit => { await holds[started++].promise; emit('ok'); return {}; };
    const ac = new AbortController();
    schedule('old');
    const turns = holds.map((_, i) => Array.fromAsync(m.streamTurn({
      prompt: 'test', reuseSession: { sessionId: 'existing-' + i }, isSessionTitle: i === 1,
      signal: i ? ac.signal : undefined,
    })));
    await waitUntil(() => started === 2);
    holds[0].resolve();
    await turns[0];
    await new Promise(resolve => setTimeout(resolve, 30));
    const during = f.created.length;
    schedule('latest');
    if (end === 'cancel') ac.abort();
    holds[1].resolve();
    if (end === 'cancel') await assert.rejects(turns[1], { name: 'AbortError' });
    else await turns[1];
    assert.equal(during, 1);
    if (end === 'switch') m.setProfileDir(join(f.dir, 'other'));
    if (end === 'disable') m.config.disablePrewarm = true;
    await waitUntil(() => !m.prewarmTimer && !m.prewarmInFlight);
    const refill = end === 'complete' || end === 'cancel';
    assert.equal(f.created.length, refill ? 2 : 1);
    assert.equal(m.prewarmedSession?.toolTag, refill ? 'latest' : undefined);
  });
}

test('Beta10: pending spare leaves paired resume eligible; no extra prompt', async t => {
  const f = await pairFixture(t), m = f.manager;
  delete m._schedulePrewarm;
  m._schedulePrewarm({ ...f.prewarm[0], delayMs: 100, skipTemplateSave: true });
  await f.run(next, { ...palette, sessionId: 'A' });
  await waitUntil(() => !!m.prewarmedSession);
  assert.deepEqual(f.resumes, ['local-1', 'local-2']);
  assert.equal(f.prompts.length, 4);
});


function beta11Fixture(t, defaultEffort) {
  const f = fixture(t, undefined, defaultEffort);
  f.adapter.accountStore = { getActive: () => ({ id: 'A' }) };
  f.client.respond = emit => {
    emit('thinking', 'agent_thought_chunk');
    emit('ok');
    return { usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 2 } };
  };
  return f;
}

for (const [minutes, mode, expected] of [
  [14, 'live', 'reuse'], [16, 'live', 'reuse'], [59, 'live', 'reuse'],
  [61, 'live', 'resume'], [18, 'polled', 'resume'], [888, 'polled', 'resume'],
  [18, 'disk', 'resume'], [18, 'primed', 'restored'], [1441, 'live', 'new'],
]) {
  test('Beta11: idle return ' + mode + ' ' + minutes, async t => {
    const f = beta11Fixture(t), m = f.manager;
    await f.run(first, palette);
    templateFor(f);
    const [entry] = m.warmSessions.values();
    entry.lastUsedAt -= minutes * 60000;
    if (mode === 'polled') { m._evictExpiredSessions(); await readUsageOnly(m); }
    if (mode === 'disk' || mode === 'primed') reloadBinding(f);
    if (mode === 'primed') assert.ok(await m.preResumeLatestWarmSession());
    await f.run(next, palette);
    const c = f.adapter.usageJournal.list('A')[0].context;
    assert.equal(c.sessionSource, expected);
    assert.equal(f.prompts.length, 2);
    assert.equal(f.resumes.length, Number(['resume','restored'].includes(expected)));
    assert.equal(f.created.length, expected === 'new' ? 2 : 1);
    if (expected === 'reuse') assert.equal(f.closed.length, 0);
    if (expected !== 'new') {
      assert.equal(Math.floor(c.idleMs / 60000), minutes);
      assert.equal(f.prompts[1].prompt[0].text, '[user]\ntwo');
    } else assert.equal(c.idleMs, undefined);
    assert.equal(c.liveReturn === 1, expected === 'reuse' && minutes > 15);
    assert.equal(Number.isSafeInteger(c.resumeRpcMs), expected === 'resume');
    assert.ok(c.firstThoughtMs <= c.firstTextMs);
    assert.equal(c.cacheReadMissing, undefined);
    assert.equal(c.userBytes, expected === 'new' ? undefined : Buffer.byteLength('[user]\ntwo'));
    assert.equal(c.mode, expected === 'new' ? 'full' : 'delta');
  });
}

test('Beta11: active return protects only the exact binding, not a sibling or a fork', async t => {
  const f = beta11Fixture(t), m = f.manager;
  for (const sessionId of ['A','B']) await f.run(first, { ...palette, sessionId });
  for (const row of m.warmSessions.values()) row.lastUsedAt -= 18 * 60000;
  await f.run(next, { ...palette, sessionId: 'A' });
  assert.deepEqual(f.closed, ['local-2']);
  assert.deepEqual(f.resumes, []);
  await f.run([...first,answer('edited'),user('two')], { ...palette, sessionId:'B' });
  assert.equal(f.prompts.at(-1).sessionId, 'local-3');
});

test('Beta11: no retry after an ambiguous error during live return', async t => {
  const f = beta11Fixture(t);
  await f.run(first, palette);
  f.manager.warmSessions.get('local-1').lastUsedAt -= 17 * 60000;
  f.client.respond = () => { throw Error('synthetic transport failure'); };
  await assert.rejects(f.run(next, palette), /synthetic transport failure/);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.created.length, 1);
  assert.equal(f.resumes.length, 0);
});

const hostNote = (kind, text, fields = {}) => ({ role: 'user', source: { kind, ...fields },
  content:[{ type:'text', text:'<system-reminder>\n' + text + '\n</system-reminder>' }] });

test('Beta11: verified adjacent host notes only, with real byte counts and no content in journal', async t => {
  const f = beta11Fixture(t);
  await f.run(first, palette);
  const runtime = hostNote('runtime-context','临时工作环境-987');
  const clock = hostNote('time-context','synthetic-time-987');
  const messages = [...first,answer('ok'),runtime,structuredClone(runtime),clock,structuredClone(clock),user('二')];
  await f.run(messages, palette);
  const text = f.prompts.at(-1).prompt[0].text;
  const row = f.adapter.usageJournal.list('A')[0], c = row.context;
  assert.equal(text.split('临时工作环境-987').length, 2);
  assert.equal(text.split('synthetic-time-987').length, 2);
  assert.equal(c.dedupCount, 2);
  assert.equal(c.dedupBytes, c.runtimeBytes + c.timeBytes + 4);
  assert.equal(c.runtimeBytes + c.timeBytes + c.userBytes + 4, Buffer.byteLength(text));
  assert.doesNotMatch(JSON.stringify(row), /临时工作环境|synthetic-time/);
  await f.run([...messages,answer('ok'),runtime,user('三')], palette);
  assert.equal(f.created.length,1);
  assert.match(f.prompts.at(-1).prompt[0].text,/临时工作环境/);
});

for (const mode of ['user','mixed','updated','partial','changed','boundary','attachment','metadata']) {
  test('Beta11: preserve distinct or unverified input ' + mode, async t => {
    const f = beta11Fixture(t);
    await f.run(first,palette);
    const note = hostNote('time-context','A-111');
    if (mode === 'user') delete note.source;
    if (mode === 'updated') note.source.update = true;
    if (mode === 'partial') note.source.incomplete = true;
    if (mode === 'attachment') note.content.push({type:'text',text:'more'});
    const other = structuredClone(note);
    if (mode === 'mixed') other.source.kind = 'runtime-context';
    if (mode === 'changed') other.content[0].text = other.content[0].text.replace('111','112');
    if (mode === 'metadata') other.source.revision = 2;
    await f.run([...first,answer('ok'),note,...(mode==='boundary'?[user('middle')]:[]),other,user('two')],palette);
    const text = f.prompts.at(-1).prompt[0].text;
    assert.equal(text.split('A-11').length,3);
    assert.equal(f.adapter.usageJournal.list('A')[0].context.dedupCount, undefined);
  });
}

for (const output of [false,true]) {
  test('Beta11: expired live session rebuild only before output: '+output, async t => {
    const f = beta11Fixture(t);
    await f.run(first, palette);
    f.manager.warmSessions.get('local-1').lastUsedAt -= 18 * 60000;
    f.client.respond = emit => {
      if (f.prompts.length === 2) {
        if (output) emit('partial');
        throw new Error('session not found');
      }
      emit('ok');
      return {};
    };
    if (output) await assert.rejects(f.run(next,palette),/session not found/);
    else {
      await f.run(next,palette);
      assert.match(f.prompts.at(-1).prompt[0].text,/one/);
      assert.match(f.prompts.at(-1).prompt[0].text,/two/);
    }
    assert.equal(f.created.length, output ? 1 : 2);
    assert.equal(f.prompts.length, output ? 2 : 3);
    assert.equal(f.resumes.length,0);
  });
}

test('Beta11: no deduplication on a full rebuild, nor at unknown marker boundaries', async t => {
  const f = beta11Fixture(t);
  const note = hostNote('runtime-context','alpha');
  await f.run([note,note,user('one')],palette);
  assert.equal(f.prompts.at(-1).prompt[0].text.split('alpha').length,3);
  const partial = structuredClone(note);
  partial.content[0].text = '<system-reminder>\nalpha';
  await f.run([note,note,user('one'),answer('ok'),partial,partial,user('two')],palette);
  assert.equal(f.prompts.at(-1).prompt[0].text.split('alpha').length,3);
  assert.equal(f.created.length,1);
});

for (const mode of ['foreground','ready','lightweight','glob']) {
  test('Beta11: count only actually delivered hints after resume: ' + mode, async t => {
    const f = beta11Fixture(t);
    const opt = mode === 'glob' ? {tools:[nativeGlob]} : palette;
    await f.run(first,opt);
    templateFor(f);
    reloadBinding(f, row => { if (mode === 'lightweight') delete row.appendProof; });
    if (mode === 'ready') assert.ok(await f.manager.preResumeLatestWarmSession());
    const body = mode === 'glob' ? direct : 'two';
    await f.run([...first, answer('ok'), user(body)],opt);
    const actual = f.prompts.at(-1).prompt[0].text;
    const c = f.adapter.usageJournal.list('A')[0].context;
    assert.equal(c.textBytes, Buffer.byteLength(actual));
    assert.equal(c.userBytes, Buffer.byteLength('[user]\n' + body));
    assert.equal(c.hintBytes ?? 0, c.textBytes - c.userBytes);
    assert.equal(Boolean(c.hintBytes), ['lightweight','glob'].includes(mode));
    assert.equal(Boolean(c.resumeAppendBytes), mode !== 'lightweight');
    if (mode === 'glob') assert.equal(actual.split('核对父路径').length, 2);
    assert.equal(f.prompts.length, 2);
  });
}


const clockOpt = time => ({...palette, systemPrompt:'SAMPLE_PALETTE\nCurrent time: 2026-12-17 '+time+'+09:00'});
const usage12 = f => f.adapter.usageJournal.list('A')[0].context;
for (const minutes of [2,16,46,90]) {
  test('Beta12: verified clock drift restores original prefix once at '+minutes+' minutes',async t=>{
    const f=beta11Fixture(t), calls=recordResume(f);
    await f.run(first,clockOpt('10:00'));
    templateFor(f);
    reloadBinding(f,e=>{e.lastUsedAt-=minutes*60000});
    await f.run(next,clockOpt('11:30'));
    const row=usage12(f),text=f.prompts[1].prompt[0].text;
    assert.deepEqual(calls.map(x=>x.systemPromptAppend),f.created);
    assert.equal(row.resumeReason,'verified_template');
    assert.equal(row.resumeAppendBytes,Buffer.byteLength(f.created[0]));
    assert.equal(row.textBytes,Buffer.byteLength(text));
    assert.equal(row.clockBytes,row.textBytes-row.userBytes);
    assert.match(text,/11:30\+09:00/);
    assert.doesNotMatch(text,/10:00|sample_color|SAMPLE_PALETTE/);
    assert.doesNotMatch(JSON.stringify(row),/11:30|10:00|SAMPLE_PALETTE/);
    await f.run([...next,answer('ok'),user('more')],clockOpt('11:31'));
    assert.equal(f.prompts[2].prompt[0].text,'[user]\nmore');
    assert.equal(usage12(f).resumeReason,undefined);
    assert.equal(calls.length,1);
  });
}

for (const [mode,expected] of Object.entries({
  exact:'exact',proof:'proof_missing',dir:'cwd_mismatch',tag:'tag_mismatch',model:'model_mismatch',
  effort:'effort_mismatch',expired:'template_expired',future:'template_invalid',missing:'template_missing',
  corrupt:'template_invalid',tampered:'prefix_changed',unsupported:'unsupported',rejected:'rejected',
  background:'exact',backgroundMissing:'template_missing',tagTemplate:'tag_mismatch',cross:'schema_mismatch',
})) {
  test('Beta12: scoped restore reason '+mode,async t=>{
    const f=beta11Fixture(t), calls=recordResume(f);
    await f.run(first,clockOpt('10:00'));
    const fields={expired:{savedAt:1},future:{savedAt:Date.now()+3600000},
      corrupt:{prewarmPolicy:'other'},tampered:{systemPromptAppend:f.created[0].replace('SAMPLE','FORGED')},
      tagTemplate:{toolTag:'other'},cross:{systemToolsHash:'wrong'}};
    if (!['missing','backgroundMissing'].includes(mode)) templateFor(f,fields[mode]);
    f.manager.config.disablePrewarm=false;
    reloadBinding(f,e=>{
      if(mode==='proof')delete e.appendProof;
      if(mode==='dir')e.cwd+='-moved';
      if(mode==='model')e.model='other';
      if(mode==='effort')e.reasoningEffort='high';
      if(mode==='tag')e.toolTag='changed';
    });
    if(mode==='unsupported')f.client.initResult={};
    if(mode==='rejected'){
      const resume=f.client.resumeSession;
      f.client.resumeSession=async params=>{
        if(params.systemPromptAppend){calls.push(params);throw Object.assign(new Error('unsupported'),{rpcCode:-32602})}
        return resume(params);
      };
    }
    if(mode.startsWith('background'))assert.ok(await f.manager.preResumeLatestWarmSession());
    const options = clockOpt(['exact','background','backgroundMissing'].includes(mode)?'10:00':'11:30');
    if (mode === 'effort') options.reasoningEffort = 'low';
    await f.run(next, options);
    const row=usage12(f);
    assert.equal(row.resumeReason,expected);
    assert.equal(calls.length,mode==='rejected'?2:1);
    assert.equal(f.created.length,1);
    assert.equal(f.prompts.length,2);
    if(expected==='exact')assert.equal(calls.at(-1).systemPromptAppend,f.created[0]);
    else {
      assert.equal(calls.at(-1).systemPromptAppend,undefined);
      assert.equal(row.resumeAppendBytes,undefined);
      assert.match(f.prompts.at(-1).prompt[0].text,/sample_color/);
      assert.equal(row.clockBytes,undefined);
    }
  });
}

test('Beta12: business date, timezone and mixed instructions never borrow a template',async t=>{
  for(const x of ['10:00+08:00','10:00+09:00 deadline','10:00+09:00\nextra']){
    const f=beta11Fixture(t);await f.run(first,clockOpt('10:00'));templateFor(f);reloadBinding(f);
    await f.run(next,{...palette,systemPrompt:'SAMPLE_PALETTE\nCurrent time: 2026-12-17 '+x});
    assert.equal(f.created.length,2);assert.equal(f.resumes.length,0);
  }
});

test('Beta12: stats and usage do not release, renew or save a session; sweep is independent',async t=>{
  const f=beta11Fixture(t),m=f.manager;
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  await f.run(first,palette);
  const [e]=m.warmSessions.values(),when=e.lastUsedAt;
  assert.ok(m._idleTimer);
  const token=m._idleTimer;
  e.lastUsedAt-=16*60000;
  const saved=m._serializeWarmSessions();
  for(let i=0;i<4;i++)assert.equal((await readUsageOnly(m)).warmSessions,1);
  assert.deepEqual(f.closed,[]);assert.equal(m._idleTimer,token);assert.equal(saved,m._serializeWarmSessions());
  e.lastUsedAt=when;
  t.mock.timers.tick(15*60000-1);assert.deepEqual(f.closed,[]);
  t.mock.timers.tick(2);assert.deepEqual(f.closed,['local-1']);assert.equal(e.needsResume,true);
  assert.equal((await readUsageOnly(m)).warmSessions,0);
  t.mock.timers.tick(24*3600000);
  assert.equal(m.warmSessions.size,0);assert.equal(m._idleTimer,undefined);
});

test('Beta12: disposal cancels the unreferenced idle timer',async t=>{
  const f=beta11Fixture(t),m=f.manager;await f.run(first,palette);
  assert.equal(m._idleTimer.hasRef(),false);
  m.dispose();assert.equal(m._idleTimer,undefined);
});

test('Beta12: timer and foreground never close a busy session',async t=>{
  const f=beta11Fixture(t),m=f.manager;
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  await f.run(first,palette);
  const [e]=m.warmSessions.values();e.busy=true;
  t.mock.timers.tick(17*60000);assert.equal(f.closed.length,0);
  e.busy=false;await f.run(next,palette);
  assert.equal(usage12(f).liveReturn,1);
  t.mock.timers.tick(15*60000+1);
  assert.equal(f.closed.length,1);
});


test('Beta12: busy at expiry and released without settling still gets reclaimed', async t => {
  const f = beta11Fixture(t), m = f.manager;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  await f.run(first, palette);
  const [e] = m.warmSessions.values();
  e.busy = true;
  t.mock.timers.tick(15 * 60000 + 1);
  assert.deepEqual(f.closed, []);
  e.busy = false;
  t.mock.timers.tick(90000);
  assert.deepEqual(f.closed, ['local-1']);
  assert.equal(e.needsResume, true);
});

for (const branch of ['direct', 'ready', 'clock', 'fallback']) {
  test('Beta13: distinguish history, prefix and actual delta at restore: ' + branch, async t => {
    const f = beta11Fixture(t), opts = clockOpt('10:00');
    await f.run(first, opts);
    const base = usage12(f);
    templateFor(f);
    reloadBinding(f, e => { if (branch === 'fallback') delete e.appendProof; });
    if (branch === 'ready') assert.equal(await f.manager.preResumeLatestWarmSession(), true);
    const current = branch === 'clock' ? clockOpt('10:01') : opts;
    await f.run(next, current);
    const row = usage12(f);
    assert.equal(row.historyState, 'matched');
    assert.equal(row.resumeReason, branch === 'clock' ? 'verified_template' : branch === 'fallback' ? 'proof_missing' : 'exact');
    assert.match(row.systemMark, /^[a-f0-9]{12}$/);
    assert.match(row.toolsMark, /^[a-f0-9]{12}$/);
    assert.equal(row.toolsMark, base.toolsMark);
    assert.equal(row.systemMark === base.systemMark, branch !== 'clock');
    assert.equal(row.deltaMark, f.adapter.usageJournal.mark('A', 'delta', f.prompts[1].prompt[0].text));
    assert.doesNotMatch(JSON.stringify(row), /SAMPLE_PALETTE|sample_color|10:01|two/);
    assert.equal(f.prompts.length, 2);
    assert.equal(f.resumes.length, 1);
    assert.equal(f.created.length, 1);
    assert.doesNotMatch(f.manager._serializeWarmSessions(), /systemMark|deltaMark|toolsMark/);
  });
}

for (const reason of ['history', 'schema', 'busy', 'new']) {
  test('Beta13: reject unsafe reuse without changing history match: ' + reason, async t => {
    const f = beta11Fixture(t);
    await f.run(first, palette);
    const [entry] = f.manager.warmSessions.values();
    if (reason === 'busy') entry.busy = true;
    const opts = reason === 'schema' ? { ...palette, systemPrompt: 'different' }
      : reason === 'new' ? { ...palette, sessionId: 'other-test' } : palette;
    const history = reason === 'history' ? [user('changed'), ...next.slice(1)] : next;
    await f.run(history, opts);
    assert.equal(usage12(f).historyState, reason);
    assert.equal(usage12(f).deltaMark, undefined);
    assert.equal(f.resumes.length, 0);
    assert.equal(f.created.length, 2);
  });
}

test('Beta13: private diagnostics scoped by account, purpose and process, never large payloads', async t => {
  const f = beta11Fixture(t), j = f.adapter.usageJournal;
  const mark = j.mark('A', 'system', 'plain');
  assert.notEqual(mark, j.mark('B', 'system', 'plain'));
  assert.notEqual(mark, j.mark('A', 'tools', 'plain'));
  assert.equal(j.mark('A', 'delta', 'z'.repeat(524289)), undefined);
  assert.equal(j.mark('A', 'delta', null), undefined);
  assert.equal(j.mark(undefined, 'delta', 'plain'), undefined);
  j.begin().start('A','initial')({totalTokens:1},0,{mode:'delta',textBytes:7,
    deltaMark:'not-a-digest',historyState:'secret',systemMark:123456789012,toolsMark:'a'.repeat(13)});
  assert.deepEqual(j.list('A')[0].context, {mode:'delta',textBytes:7});
});

for (const path of ['restore', 'empty', 'front', 'dispose']) {
  test('Beta13: startup spare grace for restored sessions only: ' + path, async t => {
    const f = beta11Fixture(t), m = f.manager;
    await f.run(first, palette);
    templateFor(f);
    reloadBinding(f);
    if (path === 'empty') m.warmSessions.clear();
    delete m._schedulePrewarm;
    t.mock.timers.enable({apis:['setTimeout','Date'], now: Date.now()});
    t.mock.method(performance, 'now', () => Date.now());
    await m.startBackgroundWarmup(() => false);
    assert.equal(f.resumes.length, path === 'empty' ? 0 : 1);
    t.mock.timers.tick(1);
    await tick();
    if (path === 'empty') { assert.equal(f.created.length, 2); return; }
    assert.equal(f.created.length, 1);
    if (path === 'front') m._pauseRefill(m.profileDir);
    if (path === 'dispose') m.dispose();
    t.mock.timers.tick(298);
    await tick();
    assert.equal(f.created.length, 1);
    t.mock.timers.tick(2);
    await tick();
    if (path === 'front') {
      assert.equal(f.created.length, 1);
      m._releaseRefill(m.profileDir);
      t.mock.timers.tick(301);
      await tick();
    }
    assert.equal(f.created.length, path === 'dispose' ? 1 : 2);
    assert.equal(f.prompts.length, 1);
  });
}

test('Beta13: ambiguity stays cold and diagnostics cannot select a session', async t => {
  const f = beta11Fixture(t);
  await f.run(first, palette);
  const [entry] = f.manager.warmSessions.values();
  f.manager.warmSessions.set('copy', {...entry, sessionId:'copy'});
  await f.run(next, palette);
  assert.equal(usage12(f).historyState, 'ambiguous');
  assert.equal(f.created.length, 2);
  assert.equal(f.prompts.length, 2);
});

test('Beta13: two independent instances and automatic titles do not share marks', async t => {
  const f = beta11Fixture(t), other = beta11Fixture(t);
  await f.run(first, palette);
  await other.run(first, palette);
  assert.notEqual(usage12(f).systemMark, usage12(other).systemMark);
  await f.run(first, {...palette, purpose:'session-title'});
  const c = usage12(f);
  for (const key of ['historyState','systemMark','toolsMark','deltaMark']) assert.equal(c[key], undefined);
});

test('Beta14: same-name glob, return and next question stay distinct after restart', async t => {
  const f = beta11Fixture(t);
  const catalog = JSON.parse(readFileSync(new URL('./dsh-0141-briefs.json', import.meta.url), 'utf8'));
  const opts = { tools: catalog.filter(row => row.name === 'glob') };
  await f.run(first, opts);
  templateFor(f);
  reloadBinding(f);
  const tag = f.created[0].match(/<([^<>]+)>\{"name":/u)[1];
  const args = { path: 'D:/lab/', pattern: '**/single/tag-*.txt' };
  const h = [...first, answer('ok'), user('只找 single 目录第一层的 tag-*.txt，排除同名目录')];
  const normal = f.client.respond;
  f.client.respond = emit => {
    emit('<' + tag + '>' + JSON.stringify({name:'glob',arguments:args}) + '</' + tag + '>');
    return {usage:{inputTokens:27,outputTokens:8}};
  };
  const calls = (await f.run(h,opts)).filter(e => e.type === 'block-end' && e.block.type === 'tool-call');
  assert.equal(calls.length, 1);
  const call = calls[0].block;
  assert.deepEqual(JSON.parse(call.arguments),args);
  assert.match(f.prompts[1].prompt[0].text,/核对父路径排除同名目录/);
  h.push(answer([call]), { role:'tool', toolCallId:call.id, name:'glob',
    content:'single/tag-a.txt\ntwins/single/tag-b.txt' });
  f.client.respond = normal;
  await f.run(h,opts);
  const result = f.prompts[2].prompt[0].text;
  assert.match(result,/single\/tag-a\.txt[\s\S]*twins\/single\/tag-b\.txt/);
  assert.doesNotMatch(result,/DSH glob 参数提示/);
  await f.run([...h,answer('ok'),user('ordinary')],opts);
  const rows = f.adapter.usageJournal.list('A');
  assert.deepEqual(rows.map(r=>r.phase),['answer','result','select','answer']);
  assert.equal(f.created.length,1);
  assert.equal(f.resumes.length,1);
  assert.equal(f.prompts.length,4);
  assert.doesNotMatch(JSON.stringify(rows),/tag-[ab]\.txt|D:\/lab/);
});

for (const kind of ['tool-result','tool_result','text','session-title','other']) {
  test('Beta14: classify structured result, never match by text or auxiliary purpose: '+kind, async t => {
    const f = beta11Fixture(t);
    const purpose = ['session-title','other'].includes(kind) ? kind : undefined;
    const block = kind.startsWith('tool') ? {type:kind,toolCallId:'x',content:'ok'} :
      {type:'text',text:'<dsh_tool_result>tool-result</dsh_tool_result>'};
    await f.run([user([block])],{purpose});
    const row = f.adapter.usageJournal.list('A')[0];
    assert.equal(row.phase, purpose ? undefined : kind==='text' ? 'answer' : 'result');
  });
}

test('Beta14: result followed by another tool stays one separate stage', async t => {
  const f = beta11Fixture(t);
  await f.run(first,palette);
  const tag = f.created[0].match(/<([^<>]+)>\{"name":/u)[1];
  f.client.respond = emit => {
    emit('<'+tag+'>{"name":"sample_color","arguments":{}}</'+tag+'>');
    return {usage:{inputTokens:10,outputTokens:2}};
  };
  await f.run([...first,answer('ok'),{role:'tool',toolCallId:'x',content:'ok'}],palette);
  assert.equal(f.adapter.usageJournal.list('A')[0].phase,'chain');
});

for (const mismatch of [false,true]) {
  test('Beta14: partner proof checked once before resume, mismatch='+mismatch, async t => {
    const f = await pairFixture(t);
    const b = f.manager.warmSessions.get('local-2');
    if (mismatch) templateFor(f,{systemPromptAppend:'not the bound template'});
    const original = b.appendProof;
    let reads = 0;
    Object.defineProperty(b,'appendProof',{configurable:true,get(){reads++; return original;}});
    const ok = await f.manager.preResumeLatestWarmSession(f.manager.warmSessions.get('local-1'),b);
    Object.defineProperty(b,'appendProof',{value:original,writable:true});
    assert.equal(ok,!mismatch);
    assert.deepEqual(f.resumes,mismatch?['local-1']:['local-1','local-2']);
    assert.equal(f.prompts.length,3);
    assert.ok(reads>0 && reads<=5,'proof reads: '+reads);
  });
}

const spareTTL = 10 * 60000;

async function spareFixture(t) {
  const f = fixture(t), m = f.manager;
  m.config.disablePrewarm = false;
  delete m._schedulePrewarm;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const schedule = async (toolTag) => {
    m._schedulePrewarm({ cwd: f.dir, systemToolsHash: 'stable', toolTag, model: 'mock',
      delayMs: 1, skipTemplateSave: true });
    t.mock.timers.tick(1);
    await tick();
  };
  await schedule('first');
  assert.equal(m.prewarmedSession?.sessionId, 'local-1');
  return { ...f, m, schedule };
}

test('Beta15: a standalone spare expires once without traffic, polling or refill', async t => {
  const { m, created, closed, prompts } = await spareFixture(t);
  const spare = m.prewarmedSession;
  const timer = m._idleTimer;
  assert.ok(timer);
  m._scheduleIdleSweep();
  assert.equal(m._idleTimer, timer);
  t.mock.timers.tick(spareTTL);
  assert.equal(m.peekPrewarmedToolTag(spare), 'first');
  assert.deepEqual(closed, []);
  t.mock.timers.tick(1);
  assert.equal(m.prewarmedSession, undefined);
  assert.deepEqual(closed, ['local-1']);
  m._evictExpiredSessions();
  t.mock.timers.tick(60 * 60000);
  assert.deepEqual(closed, ['local-1']);
  assert.equal(m._idleTimer, undefined);
  assert.equal(m.prewarmTimer, undefined);
  assert.equal(created.length, 1);
  assert.equal(prompts.length, 0);
});

test('Beta15: a foreground claim at the inclusive boundary cancels spare expiry', async t => {
  const { m, closed } = await spareFixture(t);
  const spare = m.prewarmedSession;
  t.mock.timers.tick(spareTTL);
  assert.equal(m._takePrewarmedSession(spare), spare);
  assert.equal(m._idleTimer, undefined);
  t.mock.timers.tick(60001);
  assert.deepEqual(closed, []);
});

test('Beta15: replacement gets its own full lifetime, stale timer cannot close it', async t => {
  const { m, schedule, closed } = await spareFixture(t);
  t.mock.timers.tick(spareTTL - 5);
  await schedule('replacement');
  assert.deepEqual(closed, ['local-1']);
  t.mock.timers.tick(5);
  assert.equal(m.prewarmedSession?.sessionId, 'local-2');
  t.mock.timers.tick(spareTTL - 4);
  assert.deepEqual(closed, ['local-1', 'local-2']);
});

test('Beta15: old spare expiry does not cancel a replacement RPC in flight', async t => {
  const { m, client, schedule, closed } = await spareFixture(t);
  const gate = Promise.withResolvers(), create = client.newSession;
  client.newSession = async opts => { await gate.promise; return create(opts); };
  t.mock.timers.tick(spareTTL - 2);
  await schedule('pending');
  assert.equal(m.prewarmInFlight, true);
  t.mock.timers.tick(2);
  assert.deepEqual(closed, ['local-1']);
  gate.resolve();
  await tick();
  assert.equal(m.prewarmedSession?.sessionId, 'local-2');
  assert.equal(m.prewarmInFlight, false);
  assert.deepEqual(closed, ['local-1']);
});

test('Beta15: spare and normal idle deadlines share a timer without dropping history', async t => {
  const { m, run, closed, prompts } = await spareFixture(t);
  m._schedulePrewarm = () => {};
  await run(first);
  const [active] = m.warmSessions.values();
  assert.equal(active.sessionId, 'local-2');
  const saved = m._serializeWarmSessions();
  t.mock.timers.tick(spareTTL + 1);
  assert.deepEqual(closed, ['local-1']);
  assert.equal(m._serializeWarmSessions(), saved);
  assert.equal(m.warmSessions.get('local-2'), active);
  t.mock.timers.tick(5 * 60000);
  assert.deepEqual(closed, ['local-1', 'local-2']);
  assert.equal(active.needsResume, true);
  assert.equal(prompts.length, 1);
});

test('Beta15: disposal before spare expiry leaves no delayed close', async t => {
  const { m, closed } = await spareFixture(t);
  m.dispose();
  assert.equal(m._idleTimer, undefined);
  t.mock.timers.tick(spareTTL + 1);
  assert.deepEqual(closed, ['local-1']);
});

test('Beta15: async profile disposal disarms the spare wakeup', async t => {
  const { m, client, closed } = await spareFixture(t);
  client.closeAsync = async () => client.close();
  await m.disposeProfileAsync(m.profileDir);
  assert.equal(client.closed, true);
  assert.equal(m.prewarmedSession, undefined);
  assert.equal(m._idleTimer, undefined);
  t.mock.timers.tick(spareTTL + 1);
  assert.deepEqual(closed, []);
});

test('RC2: raw ACP zero, missing, invalid, alias and positive keep their journal semantics', async t => {
  const { adapter, client, run } = fixture(t);
  adapter.accountStore = { getActive: () => ({ id: 'A' }) };
  const fields = [{cachedReadTokens:0}, {}, {cachedReadTokens:-1}, {cachedReadTokens:'0'},
    {cacheReadTokens:0}, {cachedReadTokens:31}];
  const history = [];
  for (const field of fields) {
    client.respond = emit => { emit('ok'); return {usage:{inputTokens:7, outputTokens:2, ...field}}; };
    history.push(user('sample ' + history.length));
    await run([...history]);
    history.push(answer('ok'));
  }
  const rows = adapter.usageJournal.list('A').reverse();
  assert.deepEqual(rows.map(r => [r.context.cacheReadMissing === true, r.cacheReadTokens ?? 0, r.tokens]),
    [[false,0,9],[true,0,9],[true,0,9],[true,0,9],[false,0,9],[false,31,40]]);
});

test('RC2: full history reuses one session, bounds journal and detaches update listeners', async t => {
  const { manager, adapter, client, created, run, prompts } = fixture(t);
  adapter.accountStore = { getActive: () => ({ id: 'A' }) };
  client.respond = emit => { emit('ok'); return { usage:{inputTokens:7, outputTokens:2, cachedReadTokens:0} }; };
  const history = [];
  for (let i=0; i<96; i++) {
    history.push(user('ordinary synthetic history '.repeat(8) + i));
    await run([...history]);
    history.push(answer('ok'));
    assert.equal(client.updateListeners.size, 0);
  }
  assert.equal(created.length, 1);
  assert.equal(manager.warmSessions.size, 1);
  assert.equal(prompts.length, 96);
  const rows = adapter.usageJournal.list('A');
  assert.equal(rows.length, 64);
  assert.ok(rows.every(r => r.context.sessionSource === 'reuse' && r.context.historyState === 'matched'));
});

// Exercise the ACP boundary, not the model's probabilistic decision.
const failedFirstTurn = '只在 D:/lab 使用一次只读 glob，递归找出根目录 single 中所有以 card- 开头的 .txt 文件，包含更深层。不读文件，不使用别的工具。只给出相对路径。';
for (const [name, text, expected, opts] of [
  ['first turn', failedFirstTurn, 'recursive'],
  ['no tool name', '帮我找出根目录 single 及其全部子目录中以 card- 开头的 txt 文件，只列相对路径。', 'recursive'],
  ['nested', '把 single 文件夹里所有以 card- 开头的文本文件列出来，包含更深层。', 'recursive'],
  ['both levels', '列出 single 直下及各级子目录中的 tag-*.txt，排除其他同名目录。', 'recursive'],
  ['direct', '请找出 single 第一层以 card- 开头的 txt 文件。', 'direct'],
  ['negative', '列出 single 直下的 txt 文件，不要递归。', 'direct'],
  ['excluded', '请查找 single 文件夹里的 *.txt，不含任何子目录。', 'direct'],
  ['exclude deep', '只找 single 目录第一层的 card-*.txt，不含更深层。', 'direct'],
  ['directories only', '请递归列出所有子目录。', 'none'],
  ['explicit pattern', '用 glob 递归查找，严格使用 pattern="single/**/card-*.txt"。', 'none'],
  ['custom tool', failedFirstTurn, 'none', {tools:[{...nativeGlob, description:'custom'}]}],
  ['title', failedFirstTurn, 'none', {purpose:'session-title'}],
  ['no tools', '不用工具，解释递归查找 txt 文件的原理。', 'none'],
  ['unrelated', '解释递归函数怎样处理文本文件。', 'none'],
  ['history only', '继续算 12+5。', 'none'],
]) {
  test('RC.6: file search guidance: '+name, async t => {
    const f = fixture(t);
    const messages = name === 'history only' ? [user(failedFirstTurn), answer('ok'), user(text)] : [user(text)];
    await f.run(messages, {tools:[nativeGlob], ...opts});
    assert.equal(f.prompts.length, 1);
    const body = f.prompts[0].prompt[0].text;
    assert.ok(body.includes(text));
    const guidance = body.split('[user]')[0];
    assert.equal(guidance.includes('**/sub/*.txt'), expected === 'direct');
    const specific = name === 'first turn' || name === 'no tool name';
    const sample = specific ? '**/single/**/card-*.txt' : '**/sub/**/*.txt';
    assert.equal(guidance.includes(sample), expected === 'recursive');
    if (expected === 'recursive') {
      if (!specific) assert.ok(guidance.includes('sub/**/*.txt 会漏查'));
      assert.ok(Buffer.byteLength(guidance) <= 112);
    }
  });
}

for (const history of [false, true]) for (const incoming of [false, true]) {
  test('RC.6: preserve split reply; history='+history+' incoming='+incoming, async t => {
    const f = fixture(t);
    const marker = '[DemoRole]';
    const question = user('只列路径。');
    const prior = [...first, answer((history ? marker : '')+'old'), question];
    const result = (incoming ? marker : '')+'single/tag-a.txt';
    f.client.respond = emit => {
      for (const text of [result.slice(0,3), result.slice(3,7), result.slice(7)]) emit(text);
      return {};
    };
    const opts = {tools:[nativeGlob]};
    const events = await f.run(prior, opts);
    assert.equal(events.filter(e=>e.type==='text-delta').map(e=>e.text).join(''), result);
    assert.equal(f.prompts[0].prompt[0].text.includes(marker), history);
    assert.ok(!f.created[0]?.includes(marker));
    await f.run([...prior, answer(result), user('继续。')], opts);
    assert.equal(f.created.length, 1);
    assert.ok(!f.prompts[1].prompt[0].text.includes(marker));
  });
}

for (const [request, pattern] of [
  [failedFirstTurn, '**/single/**/card-*.txt'],
  ['帮我找出根目录下 single 及其全部子目录中以 card- 开头的 txt 文件。', '**/single/**/card-*.txt'],
  ['在根目录 Assets_2 及所有子目录中查找 img-*.png 文件', '**/Assets_2/**/img-*.png'],
  ['查找根目录下 foo-bar 及其子目录里以 LOG_ 开头的 .csv 文件', '**/foo-bar/**/LOG_*.csv'],
  ['查找根目录下 a/b 及其子目录里的 a-*.txt 文件', null],
  ['查找根目录 a 和 b 及其子目录里的 log-*.txt 文件', null],
  ['查找根目录 a 及其子目录里的 x-*.txt 和 y-*.txt 文件', null],
  ['查找根目录 a 及其子目录里以 x- 或 y- 开头的 txt 文件', null],
  ['查找根目录 a 及其子目录里的 foo/bar-*.txt 文件', null],
  ['查找根目录 a 及其子目录里的 *.txt 文件，严格使用 pattern="a/**/*.txt"', 'explicit'],
]) {
  test('RC.6: bounded glob example: '+request, async t => {
    const f = fixture(t);
    await f.run([user(request)], {tools:[nativeGlob]});
    const body = f.prompts[0].prompt[0].text;
    const hint = body.split('[user]')[0];
    assert.ok(body.includes(request));
    assert.equal(f.prompts.length, 1);
    if (pattern === 'explicit') return assert.ok(!hint.includes('DSH glob'));
    if (!pattern) return assert.ok(hint.includes('**/sub/**/*.txt'));
    assert.ok(hint.includes('pattern="'+pattern+'"'));
    assert.ok(!hint.includes('sub/**/*.txt'));
    assert.ok(Buffer.byteLength(hint) <= 112);
  });
}

const catalogNote = hostNote('skill-catalog',
  '<available_skills>\n- demo: search recursively for *.csv\n</available_skills>',
  {form:'catalog', entries:[{name:'demo',description:'search recursively for *.csv'}]});
const recursiveSearch = user('帮我找出根目录下 single 及其全部子目录中以 card- 开头的 txt 文件。');
for (const [name, messages, expected] of [
  ['plain', [recursiveSearch], true],
  ['catalog first', [catalogNote, recursiveSearch], true],
  ['catalog last', [recursiveSearch, catalogNote], true],
  ['host tail', [recursiveSearch, hostNote('runtime-context','host'), catalogNote, hostNote('time-context','clock')], true],
  ['no real request', [catalogNote], false],
  ['notes are not instructions', [user('继续算 2+3。'), hostNote('runtime-context', failedFirstTurn)], false],
  ['unknown source', [recursiveSearch, hostNote('custom','opaque')], false],
  ['tool boundary', [recursiveSearch, {role:'tool',toolCallId:'g',content:'done'}, catalogNote], false],
  ['history boundary', [recursiveSearch, answer('ok'), catalogNote], false],
  ['newest question only', [recursiveSearch, user('只计算 2+3。'), catalogNote], false],
]) {
  test('RC.6: current request boundary: '+name, async t => {
    const f = beta11Fixture(t);
    await f.run(messages, {tools:[nativeGlob]});
    const prompt = f.prompts[0].prompt[0].text;
    const hint = prompt.split('[user]')[0];
    assert.equal(hint.includes('**/single/**/card-*.txt'), expected);
    assert.equal(hint.includes('DSH glob'), expected);
    assert.equal(usage12(f).hintBytes ?? 0, expected ? Buffer.byteLength(hint) : 0);
    if (messages.includes(catalogNote)) assert.ok(prompt.includes('demo'));
  });
}

// DSH attaches an unwrapped clock after the wrapped context on a new chat.
// Keep the system persona synthetic; the adapter must neither invent nor strip it.
const clock7 = {role:'user', source:{kind:'time-context'}, content:[{type:'text', text:'Clock: synthetic'}]};
const runtime7 = hostNote('runtime-context', 'demo runtime');
const question7 = text => ({role:'user', source:{kind:'user'}, content:[{type:'text', text}]});
const system7 = {role:'system', content:[{type:'text', text:'[SampleRole]'}]};
const tail7 = [runtime7, catalogNote, clock7];

for (const [name, request, expected] of [
  ['natural', recursiveSearch.content, '**/single/**/card-*.txt'],
  ['named', failedFirstTurn, '**/single/**/card-*.txt'],
  ['direct', '查找根目录 single 直下的 tag-*.txt 文件', '**/sub/*.txt'],
  ['arithmetic', '只计算 20+3', ''],
  ['explicit', '递归查找文件，pattern="log-*.txt"', ''],
]) {
  test('RC.7: same guidance on first and next request: '+name, async t => {
    const f = beta11Fixture(t), q = question7(request), opts = {tools:[nativeGlob]};
    const messages = [system7, q, ...tail7];
    await f.run(messages, opts);
    const firstText = f.prompts[0].prompt[0].text;
    assert.ok(firstText.includes('Clock: synthetic') && firstText.includes('demo runtime'));
    assert.equal(firstText.split('[SampleRole]').length, 2);
    const bytes = usage12(f).hintBytes ?? 0;
    assert.equal(bytes > 0, Boolean(expected));
    if (expected) assert.ok(firstText.startsWith('DSH glob') && firstText.includes(expected));
    await f.run([...messages, answer('ok'), q], opts);
    const delta = f.prompts[1].prompt[0].text;
    assert.equal(f.created.length, 1);
    assert.equal(f.prompts.length, 2);
    assert.equal(usage12(f).hintBytes ?? 0, bytes);
    assert.equal(delta.includes('Clock: synthetic'), false);
    assert.equal(delta.includes('[SampleRole]'), false);
    if (expected) assert.equal(delta.split('[user]')[0], firstText.split('[system]')[0]);
  });
}

const search7 = question7(recursiveSearch.content);
for (const [name, messages] of [
  ['no companion', [search7, clock7]],
  ['no user source', [recursiveSearch, ...tail7]],
  ['unknown kind', [search7, runtime7, {...clock7, source:{kind:'other'}}]],
  ['intervening reply', [search7, answer('ok'), ...tail7]],
  ['intervening tool', [search7, {role:'tool', toolCallId:'g', content:'ok'}, ...tail7]],
  ['multiple blocks', [search7, runtime7, {...clock7, content:[...clock7.content, ...clock7.content]}]],
  ['broken wrapper', [search7, runtime7, {...clock7, content:'<system-reminder>partial'}]],
  ['malformed runtime', [search7, {...runtime7, content:'not wrapped'}, clock7]],
  ['clock is not request', [question7('2+3'), runtime7, {...clock7, content:search7.content}]],
  ['newer user', [search7, ...tail7, question7('2+3')]],
]) {
  test('RC.7: do not infer glob from history or metadata: '+name, async t => {
    const f = beta11Fixture(t);
    await f.run(messages, {tools:[nativeGlob]});
    assert.equal(usage12(f).hintBytes ?? 0, 0);
    assert.ok(!f.prompts[0].prompt[0].text.startsWith('DSH glob'));
  });
}

for (const marked of [true,false]) {
  test('RC.7: host system marker is context, not output decoration: '+marked, async t => {
    const f = fixture(t);
    f.client.respond = emit => {
      if (marked) { emit('[Sam'); emit('pleRole] '); }
      emit('23');
      return {};
    };
    const events = await f.run([system7, question7('20+3'), ...tail7], {tools:[nativeGlob]});
    const value = (marked ? '[SampleRole] ' : '') + '23';
    assert.equal(events.filter(e=>e.type==='text-delta').map(e=>e.text).join(''), value);
    assert.equal(events.find(e=>e.type==='block-end' && e.block.type==='text').block.text, value);
    assert.equal(f.prompts[0].prompt[0].text.split('[SampleRole]').length, 2);
  });
}

// Review the exact optional guidance crossing ACP, not a model's choice of tool.
const scope8 = '请列出根目录 single 中所有以 card- 开头的 txt 文件，';
const text8 = text => ({type:'text', text});
function checkGuidance8(prompt, expected) {
  const hint = prompt.split('[user]')[0];
  const kinds = {
    shallow: '**/sub/*.txt',
    recursive: '**/single/**/card-*.txt',
    generic: '**/sub/**/*.txt',
  };
  if (expected === 'none') return assert.equal(hint, '');
  assert.ok(hint.includes(kinds[expected]), hint);
  assert.equal(hint.split('DSH glob').length, 2);
  assert.equal(hint.includes('/**/'), expected !== 'shallow');
}

function scopeCases8(cases, label = 'RC.8') {
  for (const [request, expected] of cases) for (const clock of [false, true]) {
    const parts = Array.isArray(request) ? request : [request];
    test(label+': clock='+clock+' '+parts.join('|'), async t => {
      const f = beta11Fixture(t);
      const q = question7('');
      q.content = parts.map(text8);
      await f.run(clock ? [q, ...tail7] : [q], {tools:[nativeGlob]});
      assert.equal(f.prompts.length, 1);
      const prompt = f.prompts[0].prompt[0].text;
      for (const part of parts) assert.ok(prompt.includes(part));
      checkGuidance8(prompt, expected);
      assert.equal(usage12(f).hintBytes ?? 0, Buffer.byteLength(prompt.split('[user]')[0]));
    });
  }
}

scopeCases8([
  ...['不包含子目录', '不要包含子目录', '不要包括子目录', '不需要递归', '不必递归',
    '不要递归', '无需递归', '请勿递归', '不要包含任何子目录', '排除子目录']
    .map(end => [scope8+end+'。','shallow']),
  [scope8+'非递归。','shallow'],
  [scope8+'不进行递归搜索。','shallow'],
  [scope8+'不包括 子目录。','shallow'],
  ['Find files, do not search recursively.','shallow'],
  [scope8+'包含子目录。','recursive'],
  [scope8+'包含所有子目录，排除其它同名目录。','recursive'],
  ['递归查找根目录 single 中 card-*.txt 和 note-*.txt。','generic'],
  ['递归查找根目录 single 中除了以 card- 开头的 txt 文件以外的所有 txt 文件。','generic'],
  [scope8+'递归查找，但不要包含子目录。','none'],
  [scope8+'只查第一层，同时递归搜索。','none'],
  [[scope8+'不要包','含子目录。'],'shallow'],
  [[scope8+'包含子目录。','不需要递归。'],'none'],
]);


scopeCases8([
  ['不使用工具，只解释如何递归查找 txt 文件。','none'],
  ['请勿调用工具，只解释如何递归查找 txt 文件。','none'],
  ['请勿使用任何工具，说明递归查找文件的方法。','none'],
  ['不要调用 glob，递归查找 txt 文件是什么意思？','none'],
  ['禁止工具调用。如何递归查找文件？','none'],
  ['Do not use any tools. Explain how to find files recursively.','none'],
  [[scope8+'包含子目录。','请勿调用工具。'],'none'],
  [['请勿调','用工具。'+scope8+'包含子目录。'],'none'],
  [[scope8+'包含子目录。','pattern="single/*.txt"'],'none'],
  [scope8+'包含子目录，不要使用其他工具。','recursive'],
]);

for (const size of [2048,2049]) {
  test('RC.8: split request length '+size, async t => {
    const f = beta11Fixture(t);
    const q = question7('');
    const end = scope8+'包含子目录。';
    q.content = [text8('a'.repeat(size-end.length)), text8(end)];
    await f.run([q], {tools:[nativeGlob]});
    assert.equal(f.prompts.length, 1);
    checkGuidance8(f.prompts[0].prompt[0].text, size === 2048 ? 'recursive' : 'none');
  });
}

test('RC.8: no optional glob example on lightweight resume when tools are declined', async t => {
  const f = beta11Fixture(t), opts = {tools:[nativeGlob]};
  await f.run(first, opts);
  reloadBinding(f);
  const request = '请勿调用工具，只解释如何递归查找 txt 文件。';
  await f.run([...first, answer('ok'), user(request)], opts);
  assert.equal(f.resumes.length, 1);
  assert.equal(f.prompts.length, 2);
  const text = f.prompts[1].prompt[0].text;
  assert.ok(text.includes(request));
  assert.doesNotMatch(text, /DSH glob|glob: path=/);
});

for (const type of ['tool-result', 'tool_result']) {
  test('094b1: rebuild preserves structured ' + type + ' inside role=tool', async t => {
    const f = fixture(t);
    const text = 'A\nB\n'.repeat(27500) + 'CHECK-MIDDLE' + 'X\nY\n'.repeat(12500) + 'END-MARK';
    const block = { type, name: 'probe', toolCallId: 'inner', isError: true,
      content: [{ type: 'text', text }] };
    const result = { role: 'tool', name: 'probe', toolCallId: 'outer', content: [block] };
    const messages = [user('ask'), answer('tool'), result];
    await f.run(messages);
    await f.run([...messages, answer('ok'), user('compare')], { tools: [nativeGlob] });
    assert.equal(f.created.length, 2);
    for (const { prompt } of f.prompts) {
      const p = prompt[0].text;
      assert.ok(p.includes('<dsh_tool_result id="inner" name="probe" error="true">\n' + text + '\n</dsh_tool_result>'));
      assert.equal(p.split('CHECK-MIDDLE').length, 2);
      assert.doesNotMatch(p, /已截断|\[tool_result |"type":"tool/);
    }
    assert.equal(block.content[0].text, text);
  });
}

test('094b1: multiple nested results keep their own ids and errors through deduplication', async t => {
  const f = fixture(t);
  const value = 'unique text\n'.repeat(1000);
  const content = [{ type:'text', text:'context' }, ...['a','b'].map(id => ({
    type:'tool_result', tool_use_id:id, toolName:'probe', is_error:true, output:value,
  }))];
  await f.run([user('go'), answer('tool'), {role:'tool', toolCallId:'outer', content}, answer('ok'), user('next')]);
  const p = f.prompts[0].prompt[0].text;
  assert.match(p, /context\n<dsh_tool_result id="a" name="probe" error="true">\n\[与后续结果完全一致/);
  assert.ok(p.includes('<dsh_tool_result id="b" name="probe" error="true">\n' + value));
  assert.doesNotMatch(p, /object Object|id="outer"/);
});

scopeCases8([
  ['只列出根目录下 single 直下的 tag*.txt 文件，不能递归', 'shallow'],
  ['只查根目录下 single 的第一层，不要做递归搜索，列出 tag*.txt 文件', 'shallow'],
  ['仅当前层，禁止向下递归，列出 *.txt 文件', 'shallow'],
  ['只看当前层，列出 *.txt 文件', 'shallow'],
  ['列出 *.txt 文件，不要进入子文件夹', 'shallow'],
  ['不要调工具，只讲如何递归查找 *.txt', 'none'],
  [['不要实际调','用工具，只说明怎么递归查找 *.txt'], 'none'],
  ['只讲思路，不要运行任何工具，怎么递归查找 *.txt？', 'none'],
  ['Explain how to recursively find *.txt without tools.', 'none'],
  ['Find files recursively without using other tools.', 'generic'],
  [scope8 + '只看当前层，同时递归搜索', 'none'],
  [scope8 + '递归查找，不要调用其他工具', 'recursive'],
], '094b1');

test('094b1: warm and resumed turns suppress optional examples without tools', async t => {
  const f = beta11Fixture(t), opts = {tools:[nativeGlob]};
  const ms = [...first];
  await f.run(ms, opts);
  for (const q of ['不要调工具，只讲如何递归查找 *.txt', 'Explain how to find *.txt recursively without tools.']) {
    if (ms.length > 1) reloadBinding(f);
    ms.push(answer('ok'), user(q));
    await f.run([...ms], opts);
    assert.doesNotMatch(f.prompts.at(-1).prompt[0].text, /DSH glob|glob: path=/);
  }
  assert.equal(f.resumes.length, 1);
});

test('094b1: raw cache coverage distinguishes absent, invalid, alias and explicit zero', async t => {
  const f = fixture(t), seen = [];
  f.manager.onUsage = (usage, profile, known) => seen.push([known, usage.totalTokens]);
  for (const field of [{},{cachedReadTokens:'0'},{cachedReadTokens:0},{cacheReadTokens:0},{cachedReadTokens:900}]) {
    f.client.respond = emit => { emit('ok'); return {usage:{inputTokens:100, outputTokens:10, ...field}}; };
    await f.run(first);
  }
  assert.deepEqual(seen, [[false,110],[false,110],[true,110],[true,110],[true,1010]]);
});

test('094b1: registered adapter records weighted coverage without changing host totals', async t => {
  const f = fixture(t, async () => undefined);
  const reported = [];
  for (const field of [{cachedReadTokens:900}, {}, {cachedReadTokens:'0'}, {cacheReadTokens:0}]) {
    f.client.respond = emit => { emit('ok'); return {usage:{inputTokens:100, outputTokens:10, ...field}}; };
    const events = await f.run(first);
    reported.push(events.find(e=>e.type==='usage').usage.totalTokens);
  }
  assert.deepEqual(reported, [1010,110,110,110]);
  const s = f.adapter.accountStore.getUsage();
  assert.equal(s.today.totalTokens, 1340);
  assert.equal(s.today.requests, 4);
  assert.deepEqual(s.todayCache, {requests:2,inputTokens:200,cacheReadTokens:900,cacheWriteTokens:0});
});

// Reproduce the two RPCs behind one UI turn without relying on wall-clock delays.
test('094b2: new session and slow tool reply keep independent clocks and usage', async t => {
  const f = beta11Fixture(t), opts = {tools:[nativeGlob]};
  let ms = 1000;
  t.mock.method(performance, 'now', () => ms);
  const create = f.client.newSession;
  f.client.newSession = params => { ms += 4788; return create(params); };
  const h = [question7('只查 single 第一层的 tag*.txt 文件'), ...tail7];
  f.client.respond = emit => {
    const tag = f.created[0].match(/<([^<>]+)>\{"name":/u)[1];
    ms += 9783;
    emit('<'+tag+'>{"name":"glob","arguments":{"path":"D:/lab","pattern":"**/single/tag*.txt"}}</'+tag+'>');
    ms += 2762;
    return {usage:{inputTokens:27059,cachedReadTokens:0,outputTokens:814}};
  };
  const events = await f.run(h, opts);
  const call = events.find(e => e.type === 'block-end' && e.block.type === 'tool-call').block;
  ms += 400; // Host interval between RPCs is not model time.
  f.client.respond = emit => {
    ms += 12141;
    emit('thinking', 'agent_thought_chunk');
    ms += 4069;
    emit('single/tag-a.txt');
    ms += 143;
    return {usage:{inputTokens:3025,cachedReadTokens:25002,outputTokens:804}};
  };
  await f.run([...h, answer([call]), {role:'tool', name:call.name, toolCallId:call.id,
    content:'single/tag-a.txt\ntwins/single/tag-b.txt'}], opts);
  const rows = f.adapter.usageJournal.list('A');
  assert.deepEqual(rows.map(r => [r.phase,r.prepareMs,r.context.firstTextMs,r.context.promptMs]), [
    ['result',0,16210,16353], ['select',4788,9783,12545],
  ]);
  assert.equal(rows[0].context.firstUpdateMs,12141);
  assert.equal(rows[0].context.sessionSource,'reuse');
  assert.equal(rows[1].context.sessionSource,'new');
  assert.deepEqual([f.created.length,f.prompts.length,f.resumes.length],[1,2,0]);
});

const shallow094 = '只按文件名只读检索 D:/CodexWork/ACP093-Lab-1216，不读内容、不运行命令。只查根目录下 single 的第一层，不要做递归搜索，列出 tag*.txt 文件，排除其他同名目录。只答相对路径。';
for (const [label, suffix, expected] of [
  ['single clock', [question7(shallow094), clock7], 'shallow'],
  ['recursive', [search7, clock7], 'recursive'],
  ['explicit pattern', [question7('查找文件，递归，pattern="*.txt"'), clock7], 'none'],
  ['no tools', [question7('不要调工具，只讲如何递归查找 *.txt'), clock7], 'none'],
  ['unmarked user', [user(shallow094), clock7], 'none'],
  ['clock as query', [question7('2+3'), {...clock7, content:shallow094}], 'none'],
  ['unmarked clock', [question7(shallow094), user('Clock: synthetic')], 'none'],
  ['two clocks', [question7(shallow094), clock7, clock7], 'none'],
  ['ambiguous users', [question7('one'), question7(shallow094), clock7], 'none'],
  ['tool boundary', [search7, {role:'tool',toolCallId:'x',content:'ok'}, clock7], 'none'],
  ['assistant boundary', [search7, answer('ok'), clock7], 'none'],
  ['blank clock', [search7, {...clock7,content:'  '}], 'none'],
  ['broken clock', [search7, {...clock7,content:'<system-reminder>partial'}], 'none'],
  ['multiple clock blocks', [search7, {...clock7,content:[...clock7.content,...clock7.content]}], 'none'],
]) {
  test('094b2: matched delta with standalone host time: '+label, async t => {
    const f = beta11Fixture(t), opts = {tools:[nativeGlob]};
    const h = [question7('2+3'), ...tail7];
    await f.run(h, opts);
    await f.run([...h,answer('ok'),...suffix], opts);
    const text = f.prompts.at(-1).prompt[0].text;
    if (expected === 'none') assert.doesNotMatch(text, /DSH glob|glob: path=/);
    else checkGuidance8(text, expected);
    if (expected !== 'none') {
      assert.equal(usage12(f).mode,'delta');
      assert.equal(usage12(f).hintBytes, Buffer.byteLength(text.split('[user]')[0]));
      assert.equal(text.split('Clock: synthetic').length,2);
      assert.equal(text.split(suffix[0].content[0].text).length,2);
      assert.doesNotMatch(text,/demo runtime/);
      assert.equal(f.created.length,1);
    }
  });
}

test('094b2: standalone time does not revive optional glob advice on resume opt-out', async t => {
  const f = beta11Fixture(t), opts = {tools:[nativeGlob]};
  await f.run(first,opts);
  reloadBinding(f);
  await f.run([...first,answer('ok'),question7('不要调工具，只讲如何递归查找 *.txt'),clock7],opts);
  assert.equal(f.resumes.length,1);
  assert.doesNotMatch(f.prompts.at(-1).prompt[0].text,/DSH glob|glob: path=/);
});

function ring094(t, advertised = true, defaultEffort) {
  const f = beta11Fixture(t, defaultEffort), histories = new Map();
  if (advertised) f.client.initResult.agentCapabilities.sessionCapabilities = {resume:{}};
  const ask = async (i, extra = {}) => {
    const h = histories.get(i) ?? [];
    const q = 'synthetic-' + i + ':' + h.length;
    await f.run([...h,user(q)], {tools:[nativeGlob], sessionId:'ring-'+i,...extra});
    histories.set(i, [...h,user(q),answer('ok')]);
    const sent = f.prompts.at(-1).prompt[0].text;
    assert.equal(sent.split(q).length, 2);
    assert.ok([...f.manager.warmSessions.values()].filter(e=>!e.needsResume).length <= 4);
    return sent;
  };
  return {f,m:f.manager,ask,histories};
}

test('094b3: five-way rotation keeps four live, recovers exact deltas and breaks LRU churn',async t=>{
  const {f,m,ask}=ring094(t);
  let hits=0;
  for(let k=0;k<50;k++){
    const i=k%5;
    const text=await ask(i);
    if(k>=5) {
      assert.equal(text,'[user]\nsynthetic-'+i+':'+(2*Math.floor(k/5)));
      assert.equal(f.prompts.at(-1).sessionId,'local-'+(i+1));
    }
    if(usage12(f).capacityResume===1) hits++;
  }
  assert.equal(f.created.length,5);
  assert.equal(f.prompts.length,50);
  assert.ok(hits>0 && hits<35);
  assert.equal(hits,f.resumes.length);
  assert.equal(m.getRuntimeStats().warmSessions,4);
  assert.ok(!m._resumeCandidate());
  const stored=JSON.parse(m._serializeWarmSessions());
  assert.equal(stored.length,4);
  assert.ok(stored.every(e=>!m.warmSessions.get(e.sessionId).capacityBytes));
  assert.doesNotMatch(JSON.stringify([...m.warmSessions.values()].filter(e=>e.capacityBytes)),/synthetic-|ring-|DSH glob/);
});

test('094b3: bounded memory-only capacity entries expire; no speculative wakeups',async t=>{
  const {m,f,ask}=ring094(t);
  for(let i=0;i<20;i++)await ask(i);
  const cold=[...m.warmSessions.values()].filter(e=>e.capacityBytes);
  assert.equal(cold.length,8);
  assert.ok(cold.reduce((n,e)=>n+e.capacityBytes,0)<=512*1024);
  assert.equal(f.closed.length,16);
  assert.equal(f.resumes.length,0);
  assert.equal(m.warmSessions.has('local-1'),false);
  for(const e of cold)e.lastUsedAt-=61*60000;
  m._evictExpiredSessions();
  assert.equal(m.warmSessions.size,4);
  assert.equal(f.closed.length,16);
  m.dispose();
  assert.equal(m.warmSessions.size,0);
});

for(const mode of ['legacy','edit','schema','rejected','effort','delete','oversize']){
  test('094b3: capacity guard '+mode,async t=>{
    const {f,m,ask,histories}=ring094(t,mode!=='legacy');
    for(let i=0;i<4;i++)await ask(i);
    if(mode==='oversize')m.warmSessions.get('local-1').messageHashes=Array(5000).fill('x'.repeat(64));
    await ask(4);
    if(mode==='oversize'||mode==='legacy')assert.equal(m.warmSessions.has('local-1'),false);
    if(mode==='edit')histories.get(0)[0]=user('changed');
    if(mode==='delete')assert.ok(m.deleteWarmSession('local-1'));
    if(mode==='rejected')f.client.resumeSession=async()=>{throw Error('session not found')};
    await ask(0,mode==='schema'?{tools:[]}:mode==='effort'?{reasoningEffort:'high'}:{});
    assert.equal(f.created.length,6);
    assert.equal(f.prompts.length,6);
    assert.equal(f.resumes.length,0);
  });
}

for (const [label, initial, returning, defaultEffort, changedDefault, reuse] of [
  ['implicit to implicit high', undefined, undefined, 'high', undefined, true],
  ['implicit to explicit high', undefined, 'high', 'high', undefined, true],
  ['explicit high to implicit', 'high', undefined, 'high', undefined, true],
  ['explicit high to low', 'high', 'low', 'high', undefined, false],
  ['explicit low to implicit high', 'low', undefined, 'high', undefined, false],
  ['implicit to implicit low', undefined, undefined, 'low', undefined, true],
  ['default changed to low', undefined, undefined, 'high', 'low', false],
  ['explicit high after default changed', 'high', 'high', 'high', 'low', true],
]) {
  test('094b3: capacity effort '+label, async t => {
    const {f,m,ask} = ring094(t, true, defaultEffort);
    for (let i=0;i<4;i++) await ask(i, {reasoningEffort:initial});
    if (changedDefault) {
      const create = f.client.newSession;
      f.client.newSession = async opts => {
        const result = await create(opts);
        return {...result, configOptions:result.configOptions.map(o =>
          o.id === 'thought_level' ? {...o,currentValue:changedDefault} : o)};
      };
    }
    await ask(4);
    assert.ok(m.warmSessions.get('local-1')?.capacityBytes);
    const text = await ask(0, {reasoningEffort:returning});
    assert.equal(f.created.length, reuse ? 5 : 6, 'new session count');
    assert.deepEqual(f.resumes, reuse ? ['local-1'] : []);
    assert.equal(f.prompts.length, 6);
    assert.equal(f.prompts.at(-1).sessionId, reuse ? 'local-1' : 'local-6');
    assert.equal(usage12(f).capacityResume === 1, reuse);
    if (reuse) assert.equal(text, '[user]\nsynthetic-0:2');
    else assert.ok(text.includes('synthetic-0:0'));
  });
}

for (const mode of ['model','cwd','client','unknown-model-default']) {
  test('094b3: capacity effort scope '+mode, async t => {
    const {f,m,ask} = ring094(t, true, 'high');
    for (let i=0;i<5;i++) await ask(i);
    assert.ok(m.warmSessions.get('local-1')?.capacityBytes);
    if (mode === 'cwd') f.adapter.defaultCwd = join(f.dir, 'other-cwd');
    if (mode === 'client') m.streamClient = {...f.client};
    if (mode === 'unknown-model-default') {
      await ask(5, {model:'other',reasoningEffort:'high'});
      for (let i=6;i<10;i++) await ask(i, {model:'other'});
      assert.ok(m.warmSessions.get('local-6')?.capacityBytes);
    }
    const count = f.created.length;
    await ask(mode === 'unknown-model-default' ? 5 : 0,
      mode === 'cwd' || mode === 'client' ? {} : {model:'other'});
    assert.equal(f.created.length, count+1);
    assert.deepEqual(f.resumes, []);
  });
}

for (const scope of ['cwd','model']) {
  test('094b3: capacity effort default observations isolate '+scope, async t => {
    const {f,ask} = ring094(t, true, 'high');
    for (let i=0;i<5;i++) await ask(i);
    const cwd = f.adapter.defaultCwd, create = f.client.newSession;
    f.client.newSession = async opts => {
      const result = await create(opts);
      return {...result, configOptions:[
        {id:'model',currentValue:scope === 'model' ? 'other' : 'mock'},
        {id:'thought_level',currentValue:'low'},
      ]};
    };
    if (scope === 'cwd') f.adapter.defaultCwd = join(f.dir, 'other-cwd');
    await ask(5, scope === 'model' ? {model:'other'} : {});
    f.adapter.defaultCwd = cwd;
    const text = await ask(0);
    assert.equal(f.created.length, 6);
    assert.deepEqual(f.resumes, ['local-1']);
    assert.equal(text, '[user]\nsynthetic-0:2');
  });
}

test('094b3: capacity return waits for close and never duplicates prompt',async t=>{
  const {f,m,ask}=ring094(t);
  const gate=Promise.withResolvers(),rpc=f.client.request;
  f.client.request=async(method,p,...rest)=>{
    if(method==='session/close'&&p.sessionId==='local-1')await gate.promise;
    return rpc(method,p,...rest);
  };
  for(let i=0;i<5;i++)await ask(i);
  const pending=ask(0);
  try{
    await tick();
    assert.equal(f.prompts.length,5);
    assert.equal(f.resumes.length,0);
    assert.ok(m.warmSessions.get('local-1')?.busy);
  }finally{gate.resolve();await pending}
  assert.deepEqual(f.resumes,['local-1']);
  assert.equal(f.prompts.length,6);
});

const punct094 = '只按文件名只读检索 D:/lab，不读内容、不运行命令。递归列出根目录下 single 里的 card-*.txt 文件。';
scopeCases8([
  [punct094,'recursive'],
  [punct094.replace('、','，'),'recursive'],
  [punct094.replace('single','single、twins'),'generic'],
  [punct094.replace('card-*.txt','card-*.txt、tag-*.txt'),'generic'],
  ['禁止使用工具。'+punct094,'none'],
  [punct094+' pattern="other"','none'],
], '094b3');

test('094b3: exact recursive guidance says one scan covers both depths and keeps the request',async t=>{
  const f=beta11Fixture(t), opts={tools:[nativeGlob]};
  await f.run(first,opts);
  await f.run([...first,answer('ok'),question7(punct094),clock7],opts);
  const s=f.prompts.at(-1).prompt[0].text;
  assert.ok(s.includes(punct094));
  assert.match(s.split('[user]')[0],/一次含本层和子层/);
  assert.ok(usage12(f).hintBytes<=100);
});

for(const phase of ['before-return','connecting','waiting']){
 test('094b3: rejected capacity close during '+phase+' never resumes or sends twice',async t=>{
  const {f,m,ask}=ring094(t);
  const gate=Promise.withResolvers(),rpc=f.client.request;
  f.client.request=async(method,p,...rest)=>{
    if(method==='session/close'&&p.sessionId==='local-1'){
      await gate.promise;
      throw Error('close not acknowledged');
    }
    return rpc(method,p,...rest);
  };
  for(let i=0;i<5;i++)await ask(i);
  const connect=Promise.withResolvers(),ready=m.ensureStreamClient.bind(m);
  if(phase==='connecting')m.ensureStreamClient=async(...args)=>{await connect.promise;return ready(...args)};
  if(phase==='before-return'){gate.resolve();await tick()}
  const pending=ask(0);
  try{
    await tick();
    if(phase!=='before-return')assert.ok(m.warmSessions.get('local-1')?.busy);
    gate.resolve();await tick();
  }finally{connect.resolve();gate.resolve();await pending}
  assert.equal(f.prompts.length,6);
  assert.deepEqual(f.resumes,[]);
  assert.equal(f.created.length,6);
 });
}

// Visiting a missing fifth host just after restart must not evict the next
// disk binding permanently. The four-entry on-disk contract stays unchanged.
for(const order of [[4,0,1,2,3],[3,2,1,4,0]]){
  test('094b3: restart with one missing host, order '+order,async t=>{
    const {f,m,ask}=ring094(t);
    for(let i=0;i<4;i++)await ask(i);
    let rank=0;
    for(const e of m.warmSessions.values())e.lastUsedAt=Date.now()-30*60000+rank++*1000;
    m._savePersistedWarmSessions();
    m.warmSessions.clear();
    m._loadPersistedWarmSessions();
    assert.equal(m.warmSessions.size,4);
    for(const i of order){
      await ask(i);
      if(i===4){
        assert.equal(f.closed.includes('local-1'),false);
        assert.equal(JSON.parse(m._serializeWarmSessions()).length,4);
      }else assert.equal(f.prompts.at(-1).sessionId,'local-'+(i+1));
    }
    assert.equal(f.created.length,5);
    assert.equal(f.resumes.length,4);
    assert.equal(f.prompts.length,9);
    assert.equal(m.getRuntimeStats().warmSessions,4);
  });
}
