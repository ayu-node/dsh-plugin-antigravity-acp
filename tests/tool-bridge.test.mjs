import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBridgePrompt,
  buildConversationPrompt,
  buildIncrementalPrompt,
  buildSystemPromptAppend,
  computeMessageHash,
  computeSystemToolsHash,
  extractAcpImages,
  MAX_TOOL_RESULT_CHARS,
  parseToolCallPayload,
  sliceLatestTurnMessages,
  ToolCallStreamParser,
} from '../lib/tool-bridge.js';
import { AntigravitySessionManager } from '../lib/acp-client.js';
import { AntigravityLlmAdapter, ANTIGRAVITY_PROVIDER_ID, buildModelCatalog } from '../lib/llm-adapter.js';

test('buildBridgePrompt 正确编码系统提示、工具清单与多轮工具结果历史', () => {
  const prompt = buildBridgePrompt({
    systemPrompt: '你是一个严谨的工程编排助手。',
    tools: [
      {
        name: 'agent_teams_create',
        description: '创建一个编排团队',
        parameters: { type: 'object', properties: { name: { type: 'string' } } },
      },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '帮我规划一个多代理任务' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'c1', name: 'agent_teams_create', arguments: '{"name":"alpha"}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'c1',
        name: 'agent_teams_create',
        content: [{ type: 'text', text: '团队 alpha 创建成功' }],
      },
    ],
  });

  assert.match(prompt, /DSH 系统指令/);
  assert.match(prompt, /agent_teams_create/);
  assert.match(prompt, /<dsh_tool_call>/);
  assert.match(prompt, /团队 alpha 创建成功/);
});

test('ToolCallStreamParser 正确处理跨 chunk 截断与并行多工具调用', () => {
  const parser = new ToolCallStreamParser(['read_file', 'run_command']);
  const chunks = [
    '我先检查',
    '一下文件。<dsh_',
    'tool_call>{"name":"read_file","arguments":{"path":"a.js"}}</dsh_tool_call>',
    '同时运行测试<dsh_tool_call>{"name":"run_command",',
    '"arguments":{"cmd":"npm test"}}</dsh_tool_call>完毕。',
  ];

  const events = [];
  for (const c of chunks) {
    events.push(...parser.push(c));
  }
  events.push(...parser.flush());

  const texts = events.filter((e) => e.type === 'text').map((e) => e.text).join('');
  const toolCalls = events.filter((e) => e.type === 'tool-call');

  assert.equal(texts, '我先检查一下文件。同时运行测试完毕。');
  assert.equal(toolCalls.length, 2);
  assert.equal(toolCalls[0].name, 'read_file');
  assert.equal(toolCalls[0].arguments, '{"path":"a.js"}');
  assert.equal(toolCalls[1].name, 'run_command');
  assert.equal(toolCalls[1].arguments, '{"cmd":"npm test"}');
});

test('parseToolCallPayload 拒绝白名单外工具并容错剥离代码围栏', () => {
  const allowed = new Set(['read_file']);
  assert.equal(
    parseToolCallPayload('{"name":"evil_tool","arguments":{}}', allowed),
    undefined,
  );
  const ok = parseToolCallPayload('```json\n{"name":"read_file","arguments":{"p":1}}\n```', allowed);
  assert.ok(ok);
  assert.equal(ok.name, 'read_file');
  assert.equal(ok.arguments, '{"p":1}');
});

test('AntigravityLlmAdapter 产出标准 DSH reasoning + text + tool-call + finish 事件流', async () => {
  const fakeManager = {
    async fetchCatalog() {
      return {
        models: [
          { modelId: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { modelId: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
        configOptions: [
          {
            id: 'thinking_level',
            name: 'Thinking Level',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      };
    },
    async *streamTurn({ toolTag }) {
      yield { kind: 'thought', text: '先分析编排步骤。' };
      yield { kind: 'text', text: '准备创建团队：' };
      yield {
        kind: 'text',
        text: `<${toolTag}>{"name":"agent_teams_create","arguments":{"name":"demo"}}</${toolTag}>`,
      };
    },
  };

  const adapter = new AntigravityLlmAdapter(fakeManager);
  assert.equal(adapter.providerInfo().id, ANTIGRAVITY_PROVIDER_ID);

  const models = await adapter.listModels(ANTIGRAVITY_PROVIDER_ID);
  assert.equal(models.length, 2);
  assert.equal(models[0].id, 'gemini-4-neon');
  assert.equal(models[0].reasoning.efforts.length, 3);

  const emitted = [];
  for await (const evt of adapter.stream({
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    tools: [{ name: 'agent_teams_create', description: 'create team', parameters: {} }],
    messages: [{ role: 'user', content: [{ type: 'text', text: '建个团队' }] }],
  })) {
    emitted.push(evt);
  }

  assert.ok(emitted.some((e) => e.type === 'reasoning-delta' && e.text === '先分析编排步骤。'));
  assert.ok(emitted.some((e) => e.type === 'text-delta' && e.text === '准备创建团队：'));
  const tc = emitted.find((e) => e.type === 'tool-call-delta');
  assert.ok(tc);
  assert.equal(tc.name, 'agent_teams_create');
  assert.equal(tc.argumentsDelta, '{"name":"demo"}');
  const finish = emitted[emitted.length - 1];
  assert.deepEqual(finish, { type: 'finish', reason: { kind: 'tool-calls' } });
});

test('buildModelCatalog 按 configOptions 精确分组主模型并区分每模型支持的 thought_level', () => {
  const built = buildModelCatalog({
    models: [
      { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
      { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
      { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
      { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
      { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    ],
    configOptions: [
      {
        id: 'model',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
      {
        id: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
    ],
  });

  assert.equal(built.thinkingConfigOptionId, 'thought_level');
  assert.equal(built.models.length, 3);
  assert.deepEqual(
    built.models[0].reasoning.efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'xhigh'],
  );
  assert.deepEqual(
    built.models[1].reasoning.efforts.map((e) => e.id),
    ['low', 'medium', 'high'],
  );
  assert.equal(built.models[2].reasoning, undefined);
});

test('AntigravityLlmAdapter 空响应时抛出明确错误而非静默结束', async () => {
  const emptyManager = {
    async *streamTurn() {},
  };
  const adapter = new AntigravityLlmAdapter(emptyManager);
  await assert.rejects(async () => {
    for await (const _ of adapter.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
      // consume
    }
  }, /空响应/);
});

test('AntigravityLlmAdapter 仅有思考内容时不标记为成功', async () => {
  const adapter = new AntigravityLlmAdapter({
    async *streamTurn() {
      yield { kind: 'thought', text: '没有找到请求的工具。' };
    },
  });
  const events = [];
  await assert.rejects(async () => {
    for await (const event of adapter.stream({ messages: [{ role: 'user', content: '调用工具' }] })) {
      events.push(event);
    }
  }, /未返回可见答复/);
  assert.ok(events.some((event) => event.type === 'reasoning-delta'));
  assert.ok(!events.some((event) => event.type === 'finish'));
});

test('AntigravityLlmAdapter 将分块返回的第三方额度提示作为错误处理', async () => {
  const adapter = new AntigravityLlmAdapter({
    async *streamTurn() {
      yield { kind: 'text', text: '⚠ Third-party quota ' };
      yield { kind: 'text', text: 'reached. Please switch to Gemini models. Resets in 143h30m22s.' };
    },
  });
  const events = [];
  await assert.rejects(async () => {
    for await (const event of adapter.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(event);
    }
  }, /额度已达上限.*143小时30分22秒/);
  assert.ok(!events.some((event) => event.type === 'text-delta' || event.type === 'finish'));
});

test('超长单条 tool-result 自动截断保护并保留首尾', () => {
  const huge = 'A'.repeat(MAX_TOOL_RESULT_CHARS + 5000) + 'TAIL_MARKER';
  const prompt = buildBridgePrompt({
    messages: [
      {
        role: 'tool',
        toolCallId: 'c_huge',
        name: 'bash',
        content: [{ type: 'text', text: huge }],
      },
    ],
  });
  assert.match(prompt, /已截断 \d+ 字符/);
  assert.match(prompt, /TAIL_MARKER/);
  assert.ok(prompt.length < huge.length);
});

test('工具 Schema 精简不会误删名为 title 的真实参数', () => {
  const prompt = buildBridgePrompt({
    tools: [
      {
        name: 'create_doc',
        description: '创建文档',
        parameters: {
          type: 'object',
          title: 'CreateDocInput',
          additionalProperties: false,
          properties: {
            title: { type: 'string', description: '文档标题' },
            body: { type: 'string' },
          },
          required: ['title'],
        },
      },
    ],
    messages: [{ role: 'user', content: '新建一篇文档' }],
  });
  assert.match(prompt, /create_doc\(\{ title: string/);
  assert.doesNotMatch(prompt, /CreateDocInput/);
  assert.doesNotMatch(prompt, /additionalProperties/);
});

test('多轮 ACP Session 前缀指纹匹配：续接命中增量缓存，中途切其他供应商自动回退重建', () => {
  const mgr = new AntigravitySessionManager({});
  const sysHash = computeSystemToolsHash({ systemPrompt: 'sys', tools: [] });
  const m0 = { role: 'user', content: [{ type: 'text', text: '第一轮问题' }] };
  const a0 = { role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }] };
  const m1 = { role: 'user', content: [{ type: 'text', text: '第二轮追问' }] };
  const a1 = { role: 'assistant', content: [{ type: 'text', text: 'DeepSeek 的回答' }] };
  const m2 = { role: 'user', content: [{ type: 'text', text: '第三轮切回' }] };

  const h0 = computeMessageHash(m0);
  const ha0 = computeMessageHash(a0);
  const h1 = computeMessageHash(m1);
  const ha1 = computeMessageHash(a1);
  const h2 = computeMessageHash(m2);

  // 模拟第一轮已缓存的热会话
  mgr.warmSessions.set('sess-1', {
    sessionId: 'sess-1', hostSessionId: 'host', replyHash: ha0,
    systemToolsHash: sysHash,
    messageHashes: [h0],
    model: 'gemini-4-neon',
    reasoningEffort: 'medium',
    configOptions: [],
    lastUsedAt: Date.now(),
    busy: false,
  });

  // 正常第二轮续接：应命中 sess-1，立即原子加锁 busy=true，避免并发重复分配
  const hit = mgr.matchWarmSession({
    hostSessionId: 'host', systemToolsHash: sysHash,
    messageHashes: [h0, ha0, h1],
    messages: [m0, a0, m1],
  });
  assert.ok(hit);
  assert.equal(hit.entry.sessionId, 'sess-1');
  assert.equal(hit.entry.busy, true);
  assert.equal(hit.deltaStart, 2);
  assert.match(buildIncrementalPrompt([m0, a0, m1].slice(hit.deltaStart)), /第二轮追问/);

  // 锁定期间并发再次匹配同一会话应返回 undefined
  const concurrentHit = mgr.matchWarmSession({
    hostSessionId: 'host', systemToolsHash: sysHash,
    messageHashes: [h0, ha0, h1],
    messages: [m0, a0, m1],
  });
  assert.equal(concurrentHit, undefined);
  hit.entry.busy = false;

  // 中途切到其他供应商聊了一轮（多了 a1）再切回：应返回 undefined，安全触发重建
  const miss = mgr.matchWarmSession({
    hostSessionId: 'host', systemToolsHash: sysHash,
    messageHashes: [h0, ha0, h1, ha1, h2],
    messages: [m0, a0, m1, a1, m2],
  });
  assert.equal(miss, undefined);
});

test('extractAcpImages 正确将 DSH 图片附件转为 ACP base64 image 块', async () => {
  const bytes = Buffer.from('fake-png-bytes');
  const images = await extractAcpImages(
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: '看看这张图' },
          { type: 'image', attachment: { id: 'att-1' } },
        ],
      },
    ],
    async () => ({ data: bytes, mimeType: 'image/png' }),
  );
  assert.equal(images.length, 1);
  assert.equal(images[0].type, 'image');
  assert.equal(images[0].mimeType, 'image/png');
  assert.equal(images[0].data, bytes.toString('base64'));
});

test('未登录状态 10 秒负缓存防抖：避免频繁重复调用 fetchCatalog', async () => {
  let calls = 0;
  const fakeManager = {
    async fetchCatalog() {
      calls += 1;
      throw new Error('not logged in');
    },
    resetStreamClient() {},
  };
  const adapter = new AntigravityLlmAdapter(fakeManager);
  assert.deepEqual(await adapter.listModels(ANTIGRAVITY_PROVIDER_ID), []);
  assert.deepEqual(await adapter.listModels(ANTIGRAVITY_PROVIDER_ID), []);
  assert.equal(calls, 1, '10 秒内第二次调用应命中负缓存');

  // 显式 refreshModels 应绕过负缓存重新探测
  assert.deepEqual(await adapter.refreshModels(), []);
  assert.equal(calls, 2);
});

test('不同图片附件的纯图片消息应产生不同哈希', () => {
  const imgA = { role: 'user', content: [{ type: 'image', attachment: { id: 'img-a' } }] };
  const imgB = { role: 'user', content: [{ type: 'image', attachment: { id: 'img-b' } }] };
  assert.notEqual(computeMessageHash(imgA), computeMessageHash(imgB));
});

test('热会话在首字输出前过期失败时，自动无感新建会话并重发完整历史成功', async () => {
  const calls = [];
  const fakeManager = {
    matchWarmSession() {
      return { entry: { sessionId: 'stale-sess', busy: true }, deltaStart: 2 };
    },
    async *streamTurn(opts) {
      calls.push({ reuseSessionId: opts.reuseSession?.sessionId, prompt: opts.prompt });
      if (opts.reuseSession) {
        throw Object.assign(new Error('ACP 错误 [-32001]: session expired'), { code: 'ACP_SESSION_EXPIRED' });
      }
      yield { kind: 'text', text: '重建后正常回答' };
    },
  };

  const adapter = new AntigravityLlmAdapter(fakeManager);
  const emitted = [];
  for await (const evt of adapter.stream({
    sessionId: 'host',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '第一轮' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第一轮回复' }] },
      { role: 'user', content: [{ type: 'text', text: '第二轮' }] },
    ],
  })) {
    emitted.push(evt);
  }

  assert.equal(calls.length, 2);
  assert.equal(calls[0].reuseSessionId, 'stale-sess');
  assert.equal(calls[1].reuseSessionId, undefined);
  assert.match(calls[1].prompt, /第一轮/);
  assert.match(calls[1].prompt, /第二轮/);
  assert.ok(emitted.some((e) => e.type === 'text-delta' && e.text === '重建后正常回答'));
  assert.deepEqual(emitted[emitted.length - 1], { type: 'finish', reason: { kind: 'stop' } });
});

test('并发调用 listModels 时通过 singleflight 合并为 1 次 fetchCatalog', async () => {
  let calls = 0;
  const fakeManager = {
    async fetchCatalog() {
      calls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return {
        models: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
        configOptions: [{ id: 'model', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }],
      };
    },
    resetStreamClient() {},
  };

  const adapter = new AntigravityLlmAdapter(fakeManager);
  const [r1, r2, r3] = await Promise.all([
    adapter.listModels(ANTIGRAVITY_PROVIDER_ID),
    adapter.listModels(ANTIGRAVITY_PROVIDER_ID),
    adapter.listModels(ANTIGRAVITY_PROVIDER_ID),
  ]);
  assert.equal(calls, 1);
  assert.equal(r1.length, 1);
  assert.equal(r2.length, 1);
  assert.equal(r3.length, 1);
});

test('sliceLatestTurnMessages 与 buildConversationPrompt 避免历史旧截图与旧任务干扰最新输入', async () => {
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: '帮我修这个界面报错' },
        { type: 'image', attachment: { id: 'old-img' } },
      ],
    },
    { role: 'assistant', content: [{ type: 'text', text: '已经修好了。' }] },
    { role: 'user', content: [{ type: 'text', text: '你好呀' }] },
  ];

  // 重建会话时不应再把上一轮的旧截图抽出来附在“你好呀”后面
  const latestOnly = sliceLatestTurnMessages(messages);
  assert.equal(latestOnly.length, 1);
  let readCalls = 0;
  const imgs = await extractAcpImages(latestOnly, async () => {
    readCalls += 1;
    return { data: Buffer.from('fake'), mimeType: 'image/png' };
  });
  assert.equal(readCalls, 0);
  assert.equal(imgs.length, 0);

  // 对话文本明确区分已完成历史与当前最新输入
  const convPrompt = buildConversationPrompt(messages);
  assert.match(convPrompt, /历史对话（已完成，仅供参考）/);
  assert.match(convPrompt, /当前最新输入（请优先直接回应此条）/);
  assert.match(convPrompt, /你好呀/);

  // systemPromptAppend 采用中性宿主协议，不包含对抗性身份覆写措辞
  const sysAppend = buildSystemPromptAppend({
    systemPrompt: '保持简洁',
    tools: [{ name: 'read_file', description: '读文件', parameters: {} }],
  });
  assert.match(sysAppend, /DSH 系统指令/);
  assert.match(sysAppend, /<dsh_tool_call>/);
  assert.doesNotMatch(sysAppend, /不要尝试使用你自己内置/);
});

test('computeSystemToolsHash 对动态时间戳做归一化，分钟跳变不破坏热会话缓存', () => {
  const h1 = computeSystemToolsHash({
    systemPrompt: '系统指令\nCurrent time: 2026-12-04T13:50:11+09:00\nclock: 13:50:11',
    tools: [{ name: 'read_file', description: 'read', parameters: {} }],
  });
  const h2 = computeSystemToolsHash({
    systemPrompt: '系统指令\nCurrent time: 2026-12-04T13:55:48+09:00\nclock: 13:55:48',
    tools: [{ name: 'read_file', description: 'read', parameters: {} }],
  });
  const h3 = computeSystemToolsHash({
    systemPrompt: '另一套系统指令\nCurrent time: 2026-12-04T13:55:48+09:00',
    tools: [{ name: 'read_file', description: 'read', parameters: {} }],
  });
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});

test('动态防碰撞标签屏蔽固定示例碰撞，同时保留尾逗号与裸换行 0ms 容错', () => {
  const parser = new ToolCallStreamParser(['read_file'], { toolTag: 'dsh_call_a7f2' });
  const sample = [
    '文档里的旧示例：',
    '<dsh_tool_call>{"name":"read_file","arguments":{"path":"example.txt"}}</dsh_tool_call>',
    '现在执行真实调用：',
    '<dsh_call_a7f2>{"name":"read_file","arguments":{"path":"real.txt",\n"note":"第一行\n第二行",}}</dsh_call_a7f2>',
  ].join('\n');

  const events = [...parser.push(sample), ...parser.flush()];
  const toolCalls = events.filter((e) => e.type === 'tool-call');
  const texts = events.filter((e) => e.type === 'text').map((e) => e.text).join('');

  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].name, 'read_file');
  const args = JSON.parse(toolCalls[0].arguments);
  assert.equal(args.path, 'real.txt');
  assert.equal(args.note, '第一行\n第二行');
  assert.match(texts, /example\.txt/);
  assert.equal(MAX_TOOL_RESULT_CHARS, 200000);
});

test('AntigravityLlmAdapter 遇到无法修复的损坏工具标签时在同一热会话静默纠错重试 1 次', async () => {
  let attempt = 0;
  const fakeEntry = { sessionId: 'sess-heal-1', busy: false };
  const fakeManager = {
    async *streamTurn({ toolTag, onSessionEntry, prompt }) {
      attempt += 1;
      onSessionEntry?.(fakeEntry);
      if (attempt === 1) {
        yield { kind: 'thought', text: '先思考怎么读这个文件。' };
        yield { kind: 'text', text: `<${toolTag}>{"name":"read_file", BROKEN_JSON</${toolTag}>` };
        return;
      }
      assert.match(prompt, /JSON 格式无效/);
      yield {
        kind: 'text',
        text: `<${toolTag}>{"name":"read_file","arguments":{"path":"fixed.txt"}}</${toolTag}>`,
      };
    },
  };

  const adapter = new AntigravityLlmAdapter(fakeManager);
  const events = [];
  for await (const evt of adapter.stream({
    tools: [{ name: 'read_file', description: 'read', parameters: {} }],
    messages: [{ role: 'user', content: [{ type: 'text', text: '读 fixed.txt' }] }],
  })) {
    events.push(evt);
  }

  assert.equal(attempt, 2);
  const tc = events.find((e) => e.type === 'tool-call-delta');
  assert.ok(tc);
  assert.equal(tc.name, 'read_file');
  assert.equal(tc.argumentsDelta, '{"path":"fixed.txt"}');
  assert.equal(events.some((e) => e.type === 'text-delta' && e.text.includes('BROKEN_JSON')), false);
});

test('损坏工具标签后紧跟正文时原样冲刷不吞字且不误触发静默重试', async () => {
  let attempt = 0;
  const fakeManager = {
    async *streamTurn({ toolTag }) {
      attempt += 1;
      yield { kind: 'text', text: `<${toolTag}>{BROKEN}</${toolTag}>后续说明` };
    },
  };
  const adapter = new AntigravityLlmAdapter(fakeManager);
  const texts = [];
  for await (const evt of adapter.stream({
    tools: [{ name: 'read_file', description: 'read', parameters: {} }],
    messages: [{ role: 'user', content: [{ type: 'text', text: '测试' }] }],
  })) {
    if (evt.type === 'text-delta') texts.push(evt.text);
  }
  assert.equal(attempt, 1);
  assert.match(texts.join(''), /\{BROKEN\}/);
  assert.match(texts.join(''), /后续说明/);
});

test('AntigravitySessionManager 支持热会话磁盘持久化跨重启恢复与预热会话精准消费', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-warm-'));
  try {
    const m1 = new AntigravitySessionManager({ profileDir: tmp, disablePrewarm: true });
    m1.warmSessions.set('sess-persist-1', {
      sessionId: 'sess-persist-1', hostSessionId: 'host', replyHash: 'previous',
      systemToolsHash: 'sys-h1',
      messageHashes: ['m1'],
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      cwd: tmp,
      configOptions: [],
      lastUsedAt: Date.now(),
      busy: false,
      needsResume: false,
    });
    m1._savePersistedWarmSessions();

    // 模拟 DSH 重启后的新实例：自动从磁盘恢复并标记 needsResume = true
    const m2 = new AntigravitySessionManager({ profileDir: tmp, disablePrewarm: true });
    const restored = m2.warmSessions.get('sess-persist-1');
    assert.ok(restored);
    assert.equal(restored.needsResume, true);
    assert.deepEqual(restored.messageHashes, ['m1']);

    // 预热会话仅在 systemToolsHash 与 cwd 完全一致时消费一次
    m2.prewarmedSession = {
      sessionId: 'prewarm-1',
      systemToolsHash: 'sys-h1',
      cwd: tmp,
      usedSystemPromptAppend: true,
      configOptions: [],
      createdAt: Date.now(),
    };
    assert.equal(m2._takePrewarmedSession({ systemToolsHash: 'other', cwd: tmp }), undefined);
    const taken = m2._takePrewarmedSession({ systemToolsHash: 'sys-h1', cwd: tmp });
    assert.equal(taken?.sessionId, 'prewarm-1');
    assert.equal(m2._takePrewarmedSession({ systemToolsHash: 'sys-h1', cwd: tmp }), undefined);

    // 相同前缀长度时，只有上条回复一致的内存条目可命中；不能靠新旧时间猜测。
    m2.warmSessions.set('sess-active-new', {
      sessionId: 'sess-active-new', hostSessionId: 'host', replyHash: 'current',
      systemToolsHash: 'sys-h1',
      messageHashes: ['m1'],
      lastUsedAt: Date.now() + 1000,
      busy: false,
      needsResume: false,
    });
    const picked = m2.matchWarmSession({
      hostSessionId: 'host',
      systemToolsHash: 'sys-h1',
      messageHashes: ['m1', 'current', 'm2'],
      messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: 'current' },
        { role: 'user', content: '1+1' },
      ],
    });
    assert.equal(picked?.entry?.sessionId, 'sess-active-new');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('第 ⑤ 版无损省 Token 优化：长日志去噪、短 ANSI 保留、完全一致去重、超 150K 5 轮前 >8K 归档指针与 KV Cache 归一化', async () => {
  const { readFileSync } = await import('node:fs');
  const { stripTerminalNoise, formatToolsForBridge, computeSystemToolsHash } = await import('../lib/tool-bridge.js');

  // 1. 短输出保留原始 ANSI（不影响调试颜色码本身），长日志自动去 ANSI 与 \r 进度条
  const shortAnsi = '\x1b[32mPASS\x1b[0m';
  assert.equal(stripTerminalNoise(shortAnsi), shortAnsi);
  const longLog = 'Building 10%\rBuilding 50%\r\x1b[32mDone 100%\x1b[0m\n'.repeat(80);
  const cleaned = stripTerminalNoise(longLog);
  assert.ok(cleaned.length < longLog.length * 0.5);
  assert.doesNotMatch(cleaned, /\x1b\[/);
  assert.match(cleaned, /Done 100%/);

  // 2. 重建会话时：完全一致的重复读取仅留最后一份，改前/改后不同版本均完整保留
  const sameBody = 'const a = 1;\n'.repeat(60);
  const editedBody = 'const a = 2;\n'.repeat(60);
  const dedupPrompt = buildConversationPrompt([
    { role: 'user', content: '第一次读' },
    { role: 'tool', toolCallId: 'c1', name: 'read_file', content: sameBody },
    { role: 'assistant', content: '收到' },
    { role: 'user', content: '第二次读' },
    { role: 'tool', toolCallId: 'c2', name: 'read_file', content: sameBody },
    { role: 'assistant', content: '还是旧版' },
    { role: 'user', content: '改完再读' },
    { role: 'tool', toolCallId: 'c3', name: 'read_file', content: editedBody },
    { role: 'assistant', content: '已更新' },
    { role: 'user', content: '继续' },
  ]);
  assert.match(dedupPrompt, /与后续结果完全一致，已省略/);
  assert.equal(dedupPrompt.split(sameBody).length - 1, 1);
  assert.equal(dedupPrompt.split(editedBody).length - 1, 1);

  // 3. 超长（>150K）重建：5 轮前 >8K 旧输出落盘为归档指针且文件 100% 完整可读，最近 5 轮原文保留
  const archiveTmp = mkdtempSync(join(tmpdir(), 'dsh-agy-archive-'));
  try {
    const longMessages = [];
    const oldMarker = 'UNIQUE_OLD_TURN_1_MARKER';
    const fifthRecentMarker = 'UNIQUE_RECENT_TURN_14_MARKER';
    const recentMarker = 'UNIQUE_RECENT_TURN_18_MARKER';
    for (let i = 1; i <= 18; i += 1) {
      longMessages.push({ role: 'user', content: `步骤 ${i}` });
      const marker = i === 1 ? oldMarker : i === 14 ? fifthRecentMarker : i === 18 ? recentMarker : '';
      const body = `// turn ${i} ${marker}\n` + `export const v${i} = ${i};\n`.repeat(450);
      longMessages.push({ role: 'tool', toolCallId: `t${i}`, name: 'read_file', content: body });
      longMessages.push({ role: 'assistant', content: `完成步骤 ${i}` });
    }
    longMessages.push({ role: 'user', content: '切换模型继续' });

    const archivedPrompt = buildConversationPrompt(longMessages, undefined, { archiveDir: archiveTmp });
    assert.match(archivedPrompt, /历史工具输出已归档/);
    assert.ok(!archivedPrompt.includes(oldMarker), '5 轮前超 8K 旧输出应转为归档指针');
    assert.ok(archivedPrompt.includes(fifthRecentMarker), '倒数第 5 轮（turn 14）原文必须完整保留');
    assert.ok(archivedPrompt.includes(recentMarker), '最近轮次（turn 18）原文必须完整保留');
    const pathMatch = archivedPrompt.match(/完整原文见：([^；\]\r\n]+?\.txt)/);
    assert.ok(pathMatch?.[1]);
    const restoredContent = readFileSync(pathMatch[1], 'utf8');
    assert.ok(restoredContent.includes(oldMarker), '归档文件应完整保存原始文本');

    // 验证单次归档超过 50 个文件（例如 60 个）时绝不互相误删
    const { existsSync } = await import('node:fs');
    const hugeMessages = [];
    for (let i = 1; i <= 66; i += 1) {
      hugeMessages.push({ role: 'user', content: `big ${i}` });
      hugeMessages.push({ role: 'tool', toolCallId: `h${i}`, name: 'read_file', content: `// file_${i}\n` + 'x'.repeat(8500) });
      hugeMessages.push({ role: 'assistant', content: `done ${i}` });
    }
    hugeMessages.push({ role: 'user', content: 'next' });
    const hugePrompt = buildConversationPrompt(hugeMessages, undefined, { archiveDir: archiveTmp });
    const allPaths = [...hugePrompt.matchAll(/完整原文见：([^；\]\r\n]+?\.txt)/g)].map((m) => m[1]);
    assert.ok(allPaths.length >= 60);
    assert.ok(allPaths.every((p) => existsSync(p)), '本轮归档的全部文件均应完整存在不被误删');
  } finally {
    rmSync(archiveTmp, { recursive: true, force: true });
  }

  // 4. Schema 安全精简：移除 examples/空 properties，不截断参数 description
  const longDesc = '这是一段完整保留的参数说明，包含所有关键调用边界与注意事项。'.repeat(3);
  const formattedTools = formatToolsForBridge([
    {
      name: 'demo_tool',
      description: 'demo',
      parameters: {
        type: 'object',
        examples: [{ path: '/a' }],
        properties: {
          path: { type: 'string', description: longDesc, examples: ['/foo'] },
          emptyObj: { type: 'object', properties: {} },
        },
      },
    },
  ]);
  assert.doesNotMatch(formattedTools, /examples/);
  assert.ok(formattedTools.includes(longDesc));

  // 5. 斜杠日期与 HH:MM 归一化保住 KV Cache 指纹
  const h1 = computeSystemToolsHash({ systemPrompt: '当前时间 2026/12/6 18:01', tools: [] });
  const h2 = computeSystemToolsHash({ systemPrompt: '当前时间 2026/12/6 18:10', tools: [] });
  assert.equal(h1, h2);
});

test('工具清单签名压缩保留必填、嵌套、枚举与参数说明', async () => {
  const { formatToolsForBridge } = await import('../lib/tool-bridge.js');
  const result = formatToolsForBridge([{
    name: 'read_file',
    description: '读取文件',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: '绝对路径' },
        options: { type: 'object', properties: {
          mode: { type: 'string', enum: ['text', 'binary'] },
          lines: { type: 'array', items: { type: 'integer' } },
        }, required: ['mode'] },
      },
      required: ['path'],
    },
  }]);
  assert.match(result, /read_file\(\{/);
  assert.match(result, /path: string/);
  assert.match(result, /options\?: \{/);
  assert.match(result, /mode: "text" \| "binary"/);
  assert.match(result, /lines\?: number \/\* integer \*\/\[\]/);
  assert.match(result, /绝对路径/);
  assert.doesNotMatch(result, /"properties"|"required"/);

  // 支持带 - / . / : 的第三方 MCP 工具名压缩，以及无参对象输出干净 {}
  const mcpOut = formatToolsForBridge([
    {
      name: 'chrome-devtools:navigate-page',
      description: '导航到指定 URL',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '目标地址，支持 http | https' },
          tags: { type: 'array', items: { type: 'string', description: '格式: a | b' } },
        },
        required: ['url'],
      },
    },
    {
      name: 'fs.ping',
      description: '无参探测',
      parameters: { type: 'object', properties: {} },
    },
  ]);
  assert.match(mcpOut, /chrome-devtools:navigate-page\(\{/);
  assert.doesNotMatch(mcpOut, /"properties"/);
  assert.doesNotMatch(mcpOut, /\(string \/\* 格式: a \| b \*\/\)\[\]/);
  assert.match(mcpOut, /fs\.ping\(\{\}\): 无参探测/);
});

test('工具清单遇到无法安全转换的 JSON Schema 约束时保留原文', async () => {
  const { formatToolsForBridge } = await import('../lib/tool-bridge.js');
  const schemas = [
    { type: 'object', properties: {
      count: { type: 'integer', minimum: 1 },
      value: { oneOf: [{ type: 'string' }, { type: 'number' }] },
    }, required: ['count'] },
    { type: 'object', properties: { name: { type: 'string', pattern: '^[A-Z]+$' } } },
    { type: 'object', properties: {}, additionalProperties: { type: 'string' } },
    { type: 'array', items: { type: 'string' }, enum: ['invalid-array-enum'] },
  ];
  for (const schema of schemas) {
    const result = formatToolsForBridge([{ name: 'complex', description: '复杂参数', parameters: schema }]);
    assert.match(result, /params: /);
    assert.ok(result.includes(JSON.stringify(schema)));
  }
});

test('性能优化回归：computeSystemToolsHash 缓存失效、extractAcpImages 并行保序、partialSuffixMatch 多 < 跨块截断与预热预设模型', async () => {
  const { computeSystemToolsHash } = await import('../lib/tool-bridge.js');

  // 1. computeSystemToolsHash 命中缓存一致、与旧版结构比特级一致，且原地 push 工具后立即失效重算
  const { stableHash, normalizeVolatileSystemPrompt } = await import('../lib/tool-bridge.js');
  const tools = [{ name: 't1', description: 'd1', parameters: { type: 'object' } }];
  const hashA1 = computeSystemToolsHash({ systemPrompt: 'Current time: 2026-12-06 18:00', tools });
  const hashA2 = computeSystemToolsHash({ systemPrompt: 'Current time: 2026-12-06 18:01', tools });
  const expectedLegacyHash = stableHash({
    systemPrompt: normalizeVolatileSystemPrompt('Current time: 2026-12-06 18:00'),
    tools: [{ name: 't1', description: 'd1', parameters: { type: 'object' } }],
  });
  assert.equal(hashA1, expectedLegacyHash, '输出哈希必须与旧版结构 100% 比特级一致');
  assert.equal(hashA1, hashA2);
  tools.push({ name: 't2', description: 'd2', parameters: { type: 'object' } });
  const hashB = computeSystemToolsHash({ systemPrompt: 'Current time: 2026-12-06 18:01', tools });
  assert.notEqual(hashA1, hashB);

  // 2. extractAcpImages 多图并行读取且严格保持原顺序
  const readOrder = [];
  const t0 = performance.now();
  const images = await extractAcpImages(
    [
      {
        role: 'user',
        content: [
          { type: 'image', attachment: { id: 'img-1', size: 5 } },
          { type: 'image', attachment: { id: 'img-2', size: 5 } },
          { type: 'image', attachment: { id: 'img-3', size: 5 } },
        ],
      },
    ],
    async (block) => {
      const id = block.attachment.id;
      const delay = id === 'img-1' ? 40 : id === 'img-2' ? 20 : 10;
      await new Promise((r) => setTimeout(r, delay));
      readOrder.push(id);
      return { data: Buffer.from(id), mimeType: 'image/png' };
    },
  );
  const elapsed = performance.now() - t0;
  assert.equal(images.length, 3);
  assert.deepEqual(
    images.map((i) => Buffer.from(i.data, 'base64').toString('utf8')),
    ['img-1', 'img-2', 'img-3'],
  );
  assert.equal(readOrder[0], 'img-3', '最快的图片应先完成，证明并发读取');
  assert.ok(elapsed < 65, `3 张图并发读取不应串行累加 (实际 ${elapsed.toFixed(1)}ms)`);

  // 3. ToolCallStreamParser 在尾部含多个 '<' 且跨 chunk 截断时仍准确匹配最长前缀
  const parser = new ToolCallStreamParser(['demo']);
  const ev1 = parser.push('a < b <dsh_tool_');
  const ev2 = parser.push('call>{"name":"demo","arguments":{"x":1}}</dsh_tool_call>尾');
  const ev3 = parser.flush();
  const all = [...ev1, ...ev2, ...ev3];
  const texts = all.filter((e) => e.type === 'text').map((e) => e.text).join('');
  const calls = all.filter((e) => e.type === 'tool-call');
  assert.equal(texts, 'a < b 尾');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'demo');

  // 4. _schedulePrewarm 后台同步预设 model 与 reasoningEffort
  const { AntigravitySessionManager } = await import('../lib/acp-client.js');
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-prewarm-'));
  try {
    const mgr = new AntigravitySessionManager({ profileDir: tmp });
    const rpcCalls = [];
    mgr.streamClient = {
      closed: false,
      initResult: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      async newSession() {
        return {
          sessionId: 'prewarm-styled-1',
          configOptions: [
            { id: 'model', currentValue: 'default-model' },
            { id: 'thought_level', currentValue: 'low' },
          ],
        };
      },
      async request(method, params) {
        rpcCalls.push({ method, params });
        return {};
      },
      close() {
        this.closed = true;
      },
    };
    mgr._schedulePrewarm({
      systemToolsHash: 'h-style',
      systemPromptAppend: 'append',
      cwd: tmp,
      toolTag: 'dsh_tool_call_abc',
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high',
      thinkingConfigOptionId: 'thought_level',
    });
    await new Promise((r) => setTimeout(r, 380));
    assert.equal(mgr.prewarmedSession?.sessionId, 'prewarm-styled-1');
    assert.equal(mgr.prewarmedSession?.model, 'claude-sonnet-4-6');
    assert.equal(mgr.prewarmedSession?.reasoningEffort, 'high');
    assert.equal(rpcCalls.length, 2);

    // 5. 预热中途切号时，未入库的孤儿会话应主动发送 session/close 避免泄漏
    const closedOrphans = [];
    const oldClient = {
      closed: false,
      initResult: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      async newSession() {
        await new Promise((r) => setTimeout(r, 60));
        return { sessionId: 'orphan-prewarm-1', configOptions: [] };
      },
      async request(method, params) {
        if (method === 'session/close') closedOrphans.push(params.sessionId);
        return {};
      },
      close() {
        this.closed = true;
      },
    };
    mgr.streamClient = oldClient;
    mgr.prewarmedSession = undefined;
    mgr._schedulePrewarm({ systemToolsHash: 'h-orphan', systemPromptAppend: 'a', cwd: tmp, toolTag: 't1' });
    await new Promise((r) => setTimeout(r, 320));
    // 模拟 newSession 飞行中切号（oldClient 仍在保活池未关闭）
    mgr.setProfileDir(join(tmp, 'profile-b'));
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(closedOrphans, ['orphan-prewarm-1']);
    mgr.dispose();

    // 6. 字符串形态的 role='tool' 消息必须经过去噪、200K 截断保护与 Spill 归档，且循环引用不崩溃
    const spillTmp = mkdtempSync(join(tmpdir(), 'dsh-agy-spill-str-'));
    try {
      const inc = buildIncrementalPrompt(
        [{ role: 'tool', toolCallId: 'big-str', name: 'run_command', content: 'Z'.repeat(210_000) }],
        undefined,
        { archiveDir: spillTmp },
      );
      assert.match(inc, /\[tool_result id="big-str" name="run_command"\]/);
      assert.match(inc, /完整原文已保存至：/);
      assert.ok(inc.length < 205_000);
    } finally {
      rmSync(spillTmp, { recursive: true, force: true });
    }
    const circular = { a: 1 };
    circular.self = circular;
    const safeOut = buildConversationPrompt([
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'demo', arguments: circular }] },
      { role: 'user', content: 'ok' },
    ]);
    assert.ok(safeOut.includes('ok'));

    // 7. Third-party quota reached 边界：超长正常解释文本不误杀；真实短报错剔除脏热会话
    const warmMap = new Map([['sess-dirty', { sessionId: 'sess-dirty', busy: false }]]);
    const adpLong = new AntigravityLlmAdapter({
      warmSessions: warmMap,
      matchWarmSession: () => undefined,
      peekPrewarmedToolTag: () => undefined,
      async *streamTurn() {
        yield {
          kind: 'text',
          text: 'Third-party quota reached 是官方 CLI 在第三方模型额度耗尽时返回的提示语。'.repeat(10),
        };
      },
    });
    let longOut = '';
    for await (const ev of adpLong.stream({ messages: [{ role: 'user', content: '解释这个报错' }] })) {
      if (ev.type === 'text-delta') longOut += ev.text;
    }
    assert.ok(longOut.includes('Third-party quota reached') && longOut.length > 350);

    const adpDirty = new AntigravityLlmAdapter({
      warmSessions: warmMap,
      matchWarmSession: () => undefined,
      peekPrewarmedToolTag: () => undefined,
      async *streamTurn({ onSessionEntry }) {
        onSessionEntry?.(warmMap.get('sess-dirty'));
        yield { kind: 'text', text: '⚠ Third-party quota reached. Resets in 2h5m.' };
      },
    });
    await assert.rejects(async () => {
      for await (const _e of adpDirty.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        // noop
      }
    }, /预计 2小时5分后重置/);
    assert.equal(warmMap.has('sess-dirty'), false, '触发额度报错的脏轮次应从 warmSessions 剔除');

    // 8. asyncArchive 不在落盘前承诺路径，也不保存私人长输出；preResumeLatestWarmSession 后台预恢复
    const asyncTmp = mkdtempSync(join(tmpdir(), 'dsh-agy-async-arch-'));
    try {
      const msgs = [];
      for (let i = 1; i <= 15; i += 1) {
        msgs.push({ role: 'user', content: `step ${i}` });
        msgs.push({ role: 'tool', toolCallId: `at_${i}`, name: 'read_file', content: `// async_${i}\n` + 'Y'.repeat(12000) });
        msgs.push({ role: 'assistant', content: `done ${i}` });
      }
      msgs.push({ role: 'user', content: 'next' });
      const promptAsync = buildConversationPrompt(msgs, undefined, { archiveDir: asyncTmp, asyncArchive: true });
      const paths = [...promptAsync.matchAll(/完整原文见：([^\r\n；]+?\.txt)/g)].map((m) => m[1]);
      assert.equal(paths.length, 0);
      assert.match(promptAsync, /原文未保存/u);
      const { readdirSync } = await import('node:fs');
      assert.deepEqual(readdirSync(asyncTmp), []);
    } finally {
      rmSync(asyncTmp, { recursive: true, force: true });
    }

    const preResumeMgr = new AntigravitySessionManager({ profileDir: join(tmp, 'preresume') });
    preResumeMgr.warmSessions.set('sess-recent', {
      sessionId: 'sess-recent', hostSessionId: 'host', replyHash: 'a1',
      systemToolsHash: 'h1',
      messageHashes: ['m1'],
      lastUsedAt: Date.now() - 60_000,
      busy: false,
      needsResume: true,
      configOptions: [],
    });
    let resumedSid = '';
    preResumeMgr.streamClient = {
      closed: false,
      async resumeSession({ sessionId }) {
        resumedSid = sessionId;
        return { configOptions: [{ id: 'model', currentValue: 'gemini-4-neon' }] };
      },
      close() { this.closed = true; },
    };
    const okResumed = await preResumeMgr.preResumeLatestWarmSession();
    assert.equal(okResumed, true);
    assert.equal(resumedSid, 'sess-recent');
    assert.equal(preResumeMgr.warmSessions.get('sess-recent')?.needsResume, false);
    assert.equal(preResumeMgr.warmSessions.get('sess-recent')?.busy, false);
    preResumeMgr.dispose();

    // 9. 重启启动即按持久化模板预热首个全新空白会话（消除重启首轮 4~5s newSession 等待）
    const tplDir = join(tmp, 'prewarm-tpl');
    const mgrBeforeRestart = new AntigravitySessionManager({ profileDir: tplDir });
    mgrBeforeRestart._savePrewarmTemplate({
      systemToolsHash: 'tpl-hash-1',
      systemPromptAppend: '=== DSH ===',
      cwd: tmp,
      toolTag: 'dsh_tool_call_tpl',
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
      thinkingConfigOptionId: 'thought_level',
    });
    await new Promise((r) => setTimeout(r, 80));
    mgrBeforeRestart.dispose();

    const mgrAfterRestart = new AntigravitySessionManager({ profileDir: tplDir });
    const prewarmRpcs = [];
    mgrAfterRestart.streamClient = {
      closed: false,
      initResult: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      async newSession({ systemPromptAppend }) {
        prewarmRpcs.push({ op: 'newSession', systemPromptAppend });
        return {
          sessionId: 'boot-prewarm-1',
          configOptions: [
            { id: 'model', currentValue: 'gemini-4-neon' },
            { id: 'thought_level', currentValue: 'high' },
          ],
        };
      },
      async request(method, params) {
        prewarmRpcs.push({ op: method, params });
        return {};
      },
      close() { this.closed = true; },
    };
    assert.equal(mgrAfterRestart.prewarmFromPersistedTemplate(), true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mgrAfterRestart.prewarmedSession?.sessionId, 'boot-prewarm-1');
    assert.equal(mgrAfterRestart.prewarmedSession?.reasoningEffort, 'medium');
    const takenBoot = mgrAfterRestart._takePrewarmedSession({
      systemToolsHash: 'tpl-hash-1',
      cwd: tmp,
      toolTag: 'dsh_tool_call_tpl',
    });
    assert.equal(takenBoot?.sessionId, 'boot-prewarm-1');
    mgrAfterRestart._clearPrewarmTemplate();
    assert.equal(mgrAfterRestart.prewarmFromPersistedTemplate(), false);
    mgrAfterRestart.dispose();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function catalogFixture(entries) {
  const rows = entries.map(e => '- `' + e.name + '`: ' + e.description.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'));
  return { role: 'user', source: { kind: 'skill-catalog', form: 'catalog', entries },
    content: [{ type: 'text', text: ['<system-reminder>', 'header', '<available_skills>', ...rows,
      '</available_skills>', 'call skill by name', '</system-reminder>'].join('\n') }] };
}

test('目录瘦身：精确保留长描述、转义、顺序及边界，仅合并完全相同的重复项和相邻快照', () => {
  const a = { name: 'skill-a', description: '中文'.repeat(210) + '仅当 A&B < C > D' };
  const b = { name: 'skill-b', description: a.description };
  const cat = catalogFixture([a,b,a]);
  const original = JSON.stringify(cat);
  const items = [cat,structuredClone(cat),{ role:'user',content:'request' }];
  const expected = '[user]\n<system-reminder>\nheader\n<available_skills>\n' +
    ['skill-a','skill-b'].map(n => n + ': ' + '中文'.repeat(210) + '仅当 A&amp;B &lt; C &gt; D').join('\n') +
    '\n</available_skills>\ncall skill by name\n</system-reminder>\n\n[user]\nrequest';
  assert.equal(buildConversationPrompt(items), expected);
  assert.equal(buildIncrementalPrompt(items), expected);
  assert.ok(buildConversationPrompt([{ role:'assistant',content:'past' },...items]).endsWith(expected));
  assert.equal(JSON.stringify(cat),original);
  assert.notEqual(computeMessageHash(cat),computeMessageHash({...cat,source:undefined}));
  assert.notEqual(computeMessageHash(cat),computeMessageHash({...cat,source:{...cat.source,update:true}}));
  assert.notEqual(computeMessageHash(cat), computeMessageHash(catalogFixture([a,{...b,description:'changed'}])));
});

test('目录瘦身：普通文字、含附件、更新、不完整、同名冲突和内容不符均原样保留', () => {
  const a = {name:'test',description:'desc'};
  const cat = catalogFixture([a]);
  for (const msg of [{...cat,source:undefined}, {...cat,role:'assistant'}, {...cat,content:[...cat.content,{type:'image'}]},
    {...cat,source:{...cat.source,incomplete:true}}, {...cat,source:{...cat.source,update:true}},
    {...cat,source:{...cat.source,entries:[{...a,description:'other'}]}},catalogFixture([a,{...a,description:'different'}])]) {
    assert.equal(buildIncrementalPrompt([msg,msg]).split(msg.content[0].text).length,3);
  }
  assert.equal(buildIncrementalPrompt([cat,{role:'user',content:'other'},cat]).split('header').length,3);
});
