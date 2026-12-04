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
  assert.match(prompt, /"title":\{"type":"string"/);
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
    sessionId: 'sess-1',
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
    systemToolsHash: sysHash,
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
    systemToolsHash: sysHash,
    messageHashes: [h0, ha0, h1],
    messages: [m0, a0, m1],
  });
  assert.equal(concurrentHit, undefined);
  hit.entry.busy = false;

  // 中途切到其他供应商聊了一轮（多了 a1）再切回：应返回 undefined，安全触发重建
  const miss = mgr.matchWarmSession({
    systemToolsHash: sysHash,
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
        throw new Error('ACP 错误 [-32001]: session expired');
      }
      yield { kind: 'text', text: '重建后正常回答' };
    },
  };

  const adapter = new AntigravityLlmAdapter(fakeManager);
  const emitted = [];
  for await (const evt of adapter.stream({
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
      sessionId: 'sess-persist-1',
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

    // 相同前缀长度时，优先命中当前内存活跃会话（!needsResume）而非旧磁盘会话
    m2.warmSessions.set('sess-active-new', {
      sessionId: 'sess-active-new',
      systemToolsHash: 'sys-h1',
      messageHashes: ['m1'],
      lastUsedAt: Date.now() + 1000,
      busy: false,
      needsResume: false,
    });
    const picked = m2.matchWarmSession({
      systemToolsHash: 'sys-h1',
      messageHashes: ['m1', 'm2'],
      messages: [
        { role: 'user', content: '你好' },
        { role: 'user', content: '1+1' },
      ],
    });
    assert.equal(picked?.entry?.sessionId, 'sess-active-new');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
