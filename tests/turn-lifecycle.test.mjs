import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { AntigravitySessionManager } from '../lib/acp-client.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { AccountCoordinator } from '../lib/services/account-coordinator.js';
import { readTurnImages } from '../lib/tool-bridge.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const large = 64 * 1024 * 1024 + 1;

// 使用真实适配器、会话管理器和账号协调器，替换所有外部 I/O。
function setup(t, mode = 'text') {
  const dir = mkdtempSync(join(tmpdir(), 'local-turn-'));
  const accounts = ['A', 'B'].map(id => ({ id, profileDir: join(dir, id) }));
  for (const acc of accounts) mkdirSync(acc.profileDir);
  let active = accounts[0];
  let seq = 0;
  const store = {
    list: () => ({ accounts }),
    getActive: () => active,
    switchTo(id) { active = accounts.find(x => x.id === id); return active; },
    getSettings: () => ({ autoFailoverEnabled: false }),
  };
  const sent = [], reads = [], prompts = [], billed = [], gate = Promise.withResolvers();
  const manager = new AntigravitySessionManager({
    profileDir: active.profileDir,
    disablePrewarm: true,
    onUsage: (usage, profile) => billed.push([basename(profile), usage.totalTokens]),
  });
  const client = id => ({
    updateListeners: new Set(),
    initResult: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
    async newSession() {
      return { sessionId: 'local-' + (++seq), configOptions: [{ id: 'model', currentValue: 'mock' }] };
    },
    notify() { return true; },
    close() { this.closed = true; },
    async request(method, params) {
      if (method !== 'session/prompt') return {};
      sent.push([params.sessionId, params.prompt[0].text]);
      const image = params.prompt.find(x => x.type === 'image');
      prompts.push([image ? Buffer.from(image.data, 'base64').toString() : 'text', id]);
      if (image && prompts.at(-1)[0] === 'sent') await gate.promise;
      if (mode !== 'empty') {
        const sessionUpdate = mode === 'thought' ? 'agent_thought_chunk' : 'agent_message_chunk';
        for (const fn of this.updateListeners) {
          fn({ params: { sessionId: params.sessionId, update: { sessionUpdate, content: 'ok' } } });
        }
      }
      return { stopReason: 'end_turn', usage: { inputTokens: 123, outputTokens: 4 } };
    },
  });
  manager.ensureStreamClient = async () => manager.streamClient ??= client(basename(manager.profileDir));
  manager._schedulePrewarm = () => {};
  const adapter = new AntigravityLlmAdapter(manager, {
    accountStore: store,
    async readImage(block, signal) {
      const id = block.attachment.id;
      reads.push(id);
      if (id.startsWith('stall')) {
        return new Promise((_, reject) => signal.addEventListener('abort',
          () => reject(new DOMException('cancel', 'AbortError')), { once: true }));
      }
      return { data: Buffer.from(id), mimeType: 'image/png' };
    },
  });
  adapter._loadCatalog = async () => [{ id: 'mock' }];
  const coordinator = new AccountCoordinator({ accountStore: store, manager, adapter });
  async function run(ids = [], size, signal) {
    const events = [];
    try {
      const call = await adapter.prepareCall('antigravity-acp', 'mock', signal);
      const content = [{ type: 'text', text: 'check' }, ...ids.map(id => ({ type: 'image', attachment: { id, size } }))];
      for await (const event of call.stream({ signal, sessionId: 'host-' + (++seq), messages: [{ role: 'user', content }] })) {
        events.push(event.type === 'usage' ? event.usage.totalTokens : event.type);
      }
      return { events };
    } catch (e) {
      return { events, error: e.name, code: e.code, phase: e.phase, reason: e.message };
    }
  }
  t.after(() => {
    adapter.dispose();
    manager.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  return { run, gate, adapter, manager, coordinator, reads, prompts, billed, store, sent };
}

test('附件一直未返回：读取限时后释放排队名额，迟到回包不发送', async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {run,adapter,reads,prompts}=setup(t);
  const late=Promise.withResolvers();
  const read=adapter.readImage;
  let readerSignal;
  adapter.setImageReader((block,signal)=>{
    if(block.attachment.id!=='slow')return read(block,signal);
    readerSignal=signal;
    return late.promise;
  });
  const ctrl=new AbortController();
  const head=run(['slow'],large,ctrl.signal);
  await tick();
  const queued=run(['queued'],large);
  const small=await run(['small'],1024);
  assert.equal(small.events.at(-1),'finish');
  t.mock.timers.tick(120001);
  await tick();
  const stopped=readerSignal.aborted;
  ctrl.abort();
  late.resolve({data:Buffer.from('late'),mimeType:'image/png'});
  const result=await head;
  assert.equal((await queued).events.at(-1),'finish');
  assert.equal(result.code,'ACP_IMAGE_TIMEOUT');
  assert.equal(result.phase,'read');
  assert.ok(stopped);
  assert.deepEqual(reads,['small','queued']);
  assert.deepEqual(prompts,[['small','A'],['queued','A']]);
});

test('等待大图名额超时只移除自己的请求，已发送请求不受影响',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {run,gate,prompts,reads}=setup(t);
  const sent=run(['sent'],large);
  await tick();
  const wait=run(['waiting']);
  await tick();
  t.mock.timers.tick(180001);
  await tick();
  gate.resolve();
  assert.equal((await sent).events.at(-1),'finish');
  const result=await wait;
  assert.equal(result.code,'ACP_IMAGE_TIMEOUT');
  assert.equal(result.phase,'slot');
  assert.deepEqual(reads,['sent']);
  assert.deepEqual(prompts,[['sent','A']]);
  assert.equal((await run(['more'])).events.at(-1),'finish');
});

for (const back of [false,true]) test('已发请求留在 A，排队中切号作废：'+(back?'A→B→A':'A→B'),async t=>{
  const {run,gate,coordinator,reads,prompts,billed}=setup(t);
  const head=run(['sent'],large);
  await tick();
  const wait=run(['queued'],large);
  await tick();
  coordinator.switchAccount('B');
  if(back)coordinator.switchAccount('A');
  gate.resolve();
  assert.equal((await head).events.at(-1),'finish');
  const result=await wait;
  assert.equal(result.code,'ACP_ACCOUNT_CHANGED');
  assert.match(result.reason,/重新发送/u);
  assert.deepEqual(prompts,[['sent','A']]);
  assert.deepEqual(billed,[['A',127]]);
  assert.deepEqual(reads,['sent']);
  assert.equal((await run(['next'])).events.at(-1),'finish');
  assert.equal(prompts.at(-1)[1],back?'A':'B');
});

test('附件仍在读取时切号，旧请求不能继续投递',async t=>{
  const {run,coordinator,prompts}=setup(t);
  const ctrl=new AbortController();
  const head=run(['stall'],large,ctrl.signal);
  await tick();
  coordinator.switchAccount('B');
  await tick();
  ctrl.abort();
  assert.equal((await head).code,'ACP_ACCOUNT_CHANGED');
  assert.deepEqual(prompts,[]);
});

for(const mode of ['text','empty','thought']) test('用量只报一次，错误不转成功：'+mode,async t=>{
  const {run,billed,adapter}=setup(t,mode);
  const result=await run();
  assert.deepEqual(result.events.filter(x=>typeof x==='number'),[127]);
  assert.equal(result.events.includes('finish'),mode==='text');
  if(mode!=='text')assert.ok(result.error);
  assert.deepEqual(billed,[['A',127]]);
  const [entry]=adapter.usageJournal.list('A');
  assert.equal(entry.tokens,127);
  assert.equal(entry.status,mode==='text'?'success':'failed');
  assert.deepEqual(adapter.usageJournal.list('B'),[]);
  adapter.usageJournal.clear('A');
  assert.deepEqual(adapter.usageJournal.list('A'),[]);
});

test('按原图与编码大小分批：未知图独占，大图独占，已知小图并发且保序',async()=>{
  const order=[], active=new Set();
  const sizes=[1024,2048,undefined,0,20*1024**2,20*1024**2,large];
  const blocks=sizes.map((size,id)=>({attachment:{size,id}}));
  const images=await readTurnImages(blocks,async block=>{
    const id=block.attachment.id;
    active.add(id);
    order.push([...active]);
    await tick();
    active.delete(id);
    return {data:Buffer.from(String(id)),mimeType:'image/png'};
  });
  assert.deepEqual(order,[[0],[0,1],[2],[3],[4],[5],[6]]);
  assert.deepEqual(images.map(x=>Number(Buffer.from(x.data,'base64').toString())),sizes.map((_,i)=>i));
});

test('流缓冲反复绕回时有序交付；超限只通知一次，并释放积压内容', async () => {
  const { StreamBuffer } = await import('../lib/services/llm/stream-buffer.js');
  const failures = [];
  const q = new StreamBuffer(error => failures.push(error.code));
  const wake = q.wait();
  q.push({ text: '0' });
  await wake;
  for (let i = 1; i <= 5000; i++) {
    assert.ok(q.push({ text: String(i) }));
    assert.equal(q.shift().text, String(i - 1));
    assert.equal(q.size, 1);
  }
  assert.equal(q.shift().text, '5000');
  assert.ok(q.push({ text: 'x'.repeat(1024 * 1024) }));
  assert.equal(q.push({ text: '!' }), false);
  assert.equal(q.push({ text: 'again' }), false);
  assert.equal(q.size, 0);
  assert.deepEqual(failures, ['ACP_BACKPRESSURE']);
});

test('账号移除期间拒绝发图；提交后尚未拉取的迭代器不会随切号改投', async t => {
  const { adapter, coordinator, prompts, reads, run } = setup(t);
  const it = adapter.stream({ messages: [{role:'user', content:[{type:'image',attachment:{id:'wait'}}]}] });
  coordinator.switchAccount('B');
  await assert.rejects(Array.fromAsync(it), {code:'ACP_ACCOUNT_CHANGED'});
  coordinator.beginRemoval('B');
  adapter.isAccountRemoving = id => coordinator.isRemoving(id);
  assert.equal((await run(['during'])).code, 'ACP_ACCOUNT_CHANGED');
  assert.deepEqual([reads, prompts], [[], []]);
});

test('用量上下文按尝试去重、整轮求和、记录有界、清理不跨账号', async () => {
  const { UsageJournal } = await import('../lib/services/llm/usage-journal.js');
  const journal = new UsageJournal();
  const turn = journal.begin();
  const first = turn.start('A','initial');
  first({totalTokens:10, inputTokens:10});
  first({totalTokens:10, inputTokens:10});
  turn.start('B','failover')({totalTokens:22, inputTokens:20,outputTokens:2});
  turn.complete('success');
  assert.deepEqual(turn.take().usage,{totalTokens:32,inputTokens:30,outputTokens:2});
  assert.equal(turn.take(),undefined);
  assert.equal(journal.list('A')[0].status,'retried');
  assert.equal(journal.list('B')[0].attempt,2);
  journal.clear('A');
  assert.equal(journal.list('B').length,1);
  for(let i=0;i<70;i++)journal.begin().start('B','initial')({totalTokens:i+1});
  assert.equal(journal.list('B').length,64);
});

test('图片触发显式限流容灾时复用已读附件，成功切换不当作手动改投', async t => {
  const { adapter, manager, store, coordinator, reads, run } = setup(t);
  store.getSettings = () => ({ autoFailoverEnabled:true });
  for(const a of store.list().accounts)a.authMeta={authenticated:true};
  const owners=[];
  manager.streamTurn = async function*({imageBlocksPromise,promptBlocks,beforePrompt}) {
    const images=imageBlocksPromise ? await imageBlocksPromise : promptBlocks.slice(1);
    assert.equal(images.length,1);
    beforePrompt();
    owners.push(store.getActive().id);
    if(owners.length===1)throw new Error('rate limit');
    yield {kind:'text',text:'ok'};
  };
  adapter.onAutoFailover = next => coordinator.switchAccount(next.id,{reason:'auto-failover'});
  const result=await run(['once'],large);
  assert.equal(result.events.at(-1),'finish',result.reason);
  assert.deepEqual([owners,reads],[['A','B'],['once']]);
});

test('读图先失败时不再等待共享建连，其他轮可继续', async t => {
  const { run, manager, adapter, prompts } = setup(t);
  const connect = manager.ensureStreamClient;
  const gate = Promise.withResolvers();
  manager.ensureStreamClient = () => gate.promise;
  adapter.setImageReader(async () => { throw new Error('missing'); });
  const ctrl = new AbortController();
  let settled = false;
  const send = run(['absent'], large, ctrl.signal).then(result => { settled = true; return result; });
  await tick();
  const endedEarly = settled;
  ctrl.abort();
  manager.ensureStreamClient = connect;
  gate.resolve(await connect());
  const result = await send;
  assert.equal(endedEarly, true);
  assert.equal(result.code, 'ACP_IMAGE_UNAVAILABLE');
  assert.deepEqual(prompts, []);
  assert.equal((await run()).events.at(-1), 'finish');
});

test('同会话首轮、自动标题和续聊分开记账：看宿主用途而非提示词，标题不算重试', async t => {
  const { adapter, billed, prompts } = setup(t);
  const call = await adapter.prepareCall('antigravity-acp', 'mock');
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'session-title' }] }];
  for (const purpose of [undefined, 'session-title', undefined]) {
    const events = await Array.fromAsync(call.stream({ sessionId: 'test-private-id', messages, purpose }));
    assert.deepEqual(events.filter(e => e.type === 'usage').map(e => e.usage.totalTokens), [127]);
  }
  assert.equal(prompts.length, 3);
  assert.deepEqual(billed, [['A',127], ['A',127], ['A',127]]);
  const rows = adapter.usageJournal.list('A').reverse();
  assert.deepEqual(rows.map(r => [r.turn,r.attempt,r.kind,r.purpose,r.tokens]), [
    [1,1,'initial','conversation',127], [2,1,'initial','session-title',127], [3,1,'initial','conversation',127],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /test-private-id/);
});

test('并发标题重试不串用途，未知用途只保留分类，不回显原始内容', async () => {
  const { UsageJournal } = await import('../lib/services/llm/usage-journal.js');
  const journal = new UsageJournal();
  const title = journal.begin('session-title');
  const report = title.start('A','initial');
  const other = journal.begin('private-unknown-value');
  other.start('A','initial')({ totalTokens: 9 });
  report({ totalTokens: 10 });
  report({ totalTokens: 10 });
  title.start('A','rebuild')({ totalTokens: 11 });
  title.complete('success');
  assert.equal(title.take().usage.totalTokens, 21);
  const rows = journal.list('A');
  assert.deepEqual(rows.map(r => [r.purpose, r.attempt]), [['session-title',2],['session-title',1],['other',1]]);
  assert.doesNotMatch(JSON.stringify(rows), /private-unknown-value/);
});

test('分桶与准备：重复上报只记一次，思考不重复加总，明细只存合法数字', async () => {
  const { UsageJournal } = await import('../lib/services/llm/usage-journal.js');
  const journal = new UsageJournal();
  const turn = journal.begin('session-title');
  const report = turn.start('A','initial');
  report({inputTokens:10,cacheReadTokens:70,cacheWriteTokens:20,outputTokens:11,reasoningTokens:2,totalTokens:111,unknown:'secret'},0);
  report({totalTokens:1},3);
  turn.complete('success');
  assert.equal(turn.take().usage.totalTokens,111);
  const row = journal.list('A')[0];
  assert.deepEqual([row.tokens,row.inputTokens,row.cacheReadTokens,row.cacheWriteTokens,row.outputTokens,row.reasoningTokens,row.prepareMs],
    [111,10,70,20,11,2,0]);
  assert.doesNotMatch(JSON.stringify(row),/secret/);
  journal.begin().start('A','repair')({totalTokens:5,inputTokens:-1,cacheReadTokens:'secret',outputTokens:NaN},Infinity);
  const invalid = journal.list('A')[0];
  assert.deepEqual([invalid.inputTokens,invalid.outputTokens,invalid.cacheReadTokens,invalid.prepareMs],Array(4).fill(undefined));
});

test('续聊仅发增量，不重复发送技能；切换宿主会话需完整上下文，准备耗时与缓存独立',async t=>{
  const {adapter,sent} = setup(t);
  const call = await adapter.prepareCall('antigravity-acp','mock');
  const catalog = {role:'user',source:{kind:'skill-catalog',form:'catalog',entries:[{name:'abc',description:'demo'}]},
    content:[{type:'text',text:'<system-reminder>\n<available_skills>\n- `abc`: demo\n</available_skills>\n</system-reminder>'}]};
  const first = [catalog,{role:'user',content:'one'}];
  const second = [...first,{role:'assistant',content:'ok'},{role:'user',content:'two'}];
  for(const [sessionId,messages] of [['A',first],['A',second],['B',second]]) {
    await Array.fromAsync(call.stream({sessionId,messages}));
  }
  assert.equal(sent[0][0],sent[1][0]);
  assert.notEqual(sent[1][0],sent[2][0]);
  assert.equal(sent[1][1],'[user]\ntwo');
  for(const i of [0,2]) assert.equal(sent[i][1].split('abc: demo').length,2);
  assert.ok(adapter.usageJournal.list('A').every(row=>Number.isSafeInteger(row.prepareMs) && row.prepareMs>=0 && row.inputTokens===123));
});

test('上下文轻量：真实适配器只统计这一轮的文本，不将热续聊算成再次注入',async t=>{
  const {adapter,sent}=setup(t);
  const call=await adapter.prepareCall('antigravity-acp','mock');
  const first=[{role:'user',content:'问'}];
  for(const messages of [first,[...first,{role:'assistant',content:'ok'},{role:'user',content:'再问'}]]) {
    await Array.fromAsync(call.stream({sessionId:'same',messages,systemPrompt:'系统',tools:[{name:'read',description:'读',parameters:{type:'object',properties:{}}}]}));
  }
  const [delta,full]=adapter.usageJournal.list('A');
  assert.equal(full.context.mode,'full');
  assert.equal(full.context.sessionSource,'new');
  assert.ok(Number.isSafeInteger(full.context.newSessionMs));
  assert.equal(delta.context.sessionSource,'reuse');
  assert.equal(delta.context.newSessionMs,undefined);
  assert.equal(full.context.systemBytes,6);
  assert.equal(full.context.toolCount,1);
  assert.equal(delta.context.mode,'delta');
  assert.equal(delta.context.textBytes,Buffer.byteLength(sent[1][1]));
  assert.equal(delta.context.toolCount,0);
  assert.equal(sent.length,2);
});

test('性能分段：真实适配器保留首事件和完成耗时，纯推理不伪造首文本',async t=>{
  for(const mode of ['text','thought']){
    const {adapter}=setup(t,mode);
    const call=await adapter.prepareCall('antigravity-acp','mock');
    const result=Array.fromAsync(call.stream({sessionId:'timing',messages:[{role:'user',content:'not-stored-987'}]}));
    if(mode==='thought') await assert.rejects(result,/仅返回思考/);
    else await result;
    const [row]=adapter.usageJournal.list('A');
    for(const key of ['toolPrepMs','connectMs','configMs','firstEventMs','promptMs']){
      assert.ok(Number.isSafeInteger(row.context[key])&&row.context[key]>=0,key);
    }
    assert.equal(row.context.firstTextMs!==undefined,mode==='text');
    assert.ok(row.context.firstEventMs<=row.context.promptMs);
    assert.equal(row.context.prewarmState,'disabled');
    assert.ok(!JSON.stringify(row).includes('not-stored-987'));
  }
});

test('性能分段：多轮并发和交错标题不泄漏监听器、预热等待或诊断记录',async t=>{
  const {manager,adapter,run,sent,billed}=setup(t);
  for(let i=0;i<40;i++){
    const jobs=[run([]),run([]),run([])];
    const call=await adapter.prepareCall('antigravity-acp','mock');
    await Array.fromAsync(call.stream({purpose:'session-title',messages:[{role:'user',content:'test'}]}));
    for(const res of await Promise.all(jobs)) assert.equal(res.error,undefined);
    assert.equal(manager.streamClient.updateListeners.size,0);
    assert.ok(manager.warmSessions.size<=4);
  }
  assert.equal(sent.length,160);
  assert.equal(billed.length,160);
  assert.equal(adapter.usageJournal.list('A').length,64);
  assert.equal(adapter.usageJournal.list('B').length,0);
  assert.equal(manager._warmFlight,undefined);
});
