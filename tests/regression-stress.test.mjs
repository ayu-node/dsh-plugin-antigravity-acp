import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { AntigravityAcpClient, AntigravitySessionManager } from '../lib/acp-client.js';
import { AgyFastBridge } from '../lib/agy-fast-bridge.js';
import { registerAntigravityHttpApi } from '../lib/http-api.js';
import { AntigravityLlmAdapter, pickFailoverAccount } from '../lib/llm-adapter.js';
import { loadPersistedQuota, queryAgyQuota, savePersistedQuota } from '../lib/quota.js';
import {
  buildConversationPrompt,
  formatToolsForBridge,
  MAX_TOOL_RESULT_CHARS,
  parseToolCallPayload,
} from '../lib/tool-bridge.js';

test('POST /accounts/remove 拒绝删除 default 主账号时不得提前销毁其进程、模型缓存与额度沙箱', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-del-'));
  try {
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    const quotaRoot = join(sandbox, 'quota-home');
    const defaultProfile = store.getActive().profileDir;

    savePersistedQuota(
      defaultProfile,
      {
        rows: [
          { group: 'gemini', period: 'fiveHours', remaining: 95, resetAt: '2026-12-06T20:00:00Z', resetPending: false },
          { group: 'gemini', period: 'week', remaining: 88, resetAt: '2026-12-12T20:00:00Z', resetPending: false },
          { group: 'claudeGpt', period: 'fiveHours', remaining: 100, resetAt: '2026-12-06T20:00:00Z', resetPending: false },
          { group: 'claudeGpt', period: 'week', remaining: 90, resetAt: '2026-12-12T20:00:00Z', resetPending: false },
        ],
        updatedAt: new Date().toISOString(),
      },
      quotaRoot,
    );

    let disposeCalled = false;
    const fakeManager = {
      profileDir: defaultProfile,
      config: {},
      getLoginState: () => ({ inProgress: false, authenticated: true, message: '', error: '' }),
      getRuntimeStats: () => ({ streamClientAlive: true, warmSessions: 1, cacheHits: 1, cacheMisses: 0, tierName: 'Pro' }),
      disposeProfile: () => { disposeCalled = true; },
      setProfileDir: () => {},
    };
    const fakeAdapter = {
      cachedModels: [{ id: 'gemini-4-neon', name: 'Neon' }],
      modelsByProfile: new Map([[defaultProfile, [{ id: 'gemini-4-neon', name: 'Neon' }]]]),
      listModels: async () => [{ id: 'gemini-4-neon', name: 'Neon' }],
      syncProfile: () => {},
    };

    const routes = new Map();
    const fakeCtx = {
      connection: { fetch: { register: (r) => { routes.set(r.path, r); return () => {}; } } },
      effect: (fn) => fn(),
    };
    registerAntigravityHttpApi(fakeCtx, fakeManager, fakeAdapter, () => {}, store, null, { quotaCacheRoot: quotaRoot });

    const resp = await routes.get('/api/antigravity-acp/accounts/remove').fetch(
      new Request('http://127.0.0.1/api/antigravity-acp/accounts/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: 'default' }),
      }),
    );
    assert.equal(resp.status, 400);
    assert.equal(disposeCalled, false);
    assert.ok(loadPersistedQuota(defaultProfile, quotaRoot));
    assert.ok(fakeAdapter.modelsByProfile.get(defaultProfile));

    const secondary = store.add('invalid path');
    store.state.accounts.find((account) => account.id === secondary.id).profileDir = join(sandbox, 'unmanaged');
    const invalid = await routes.get('/api/antigravity-acp/accounts/remove').fetch(
      new Request('http://127.0.0.1/api/antigravity-acp/accounts/remove', {
        method: 'POST', body: JSON.stringify({ accountId: secondary.id }),
      }),
    );
    assert.equal(invalid.status, 400);
    assert.equal(disposeCalled, false);
    assert.ok(store.list().accounts.some((account) => account.id === secondary.id));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('GET /quota?force=1 在高速切号 A->B->A 时按 profileDir 分桶去重，不重复拉起同一账号子进程', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-quota-'));
  try {
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    const accB = store.add('Account B');
    const accA = store.switchTo('default');

    const callsByProfile = new Map();
    const pendingResolvers = [];
    const fakeQuotaFetcher = async ({ profileDir }) => {
      callsByProfile.set(profileDir, (callsByProfile.get(profileDir) || 0) + 1);
      await new Promise((r) => pendingResolvers.push(r));
      return {
        rows: [
          { group: 'gemini', period: 'fiveHours', remaining: 80, resetAt: '2026-12-06T22:00:00Z', resetPending: false },
          { group: 'gemini', period: 'week', remaining: 70, resetAt: '2026-12-12T22:00:00Z', resetPending: false },
          { group: 'claudeGpt', period: 'fiveHours', remaining: 90, resetAt: '2026-12-06T22:00:00Z', resetPending: false },
          { group: 'claudeGpt', period: 'week', remaining: 85, resetAt: '2026-12-12T22:00:00Z', resetPending: false },
        ],
        updatedAt: new Date().toISOString(),
      };
    };

    const fakeMgr = {
      profileDir: accA.profileDir,
      config: {},
      getLoginState: () => ({ inProgress: false, authenticated: true, message: '', error: '' }),
      getRuntimeStats: () => ({ streamClientAlive: true, warmSessions: 0, cacheHits: 0, cacheMisses: 0, tierName: 'Pro' }),
      setProfileDir(p) { this.profileDir = p; },
      disposeProfile() {},
    };
    const fakeAdapter = {
      cachedModels: [{ id: 'gemini-4-neon', name: 'Neon' }],
      modelsByProfile: new Map(),
      listModels: async () => fakeAdapter.cachedModels,
      syncProfile() {},
    };

    const routes = new Map();
    const fakeCtx = {
      connection: { fetch: { register: (r) => { routes.set(r.path, r); return () => {}; } } },
      effect: (fn) => fn(),
    };
    registerAntigravityHttpApi(fakeCtx, fakeMgr, fakeAdapter, () => {}, store, null, {
      quotaFetcher: fakeQuotaFetcher,
      quotaCacheRoot: join(sandbox, 'qhome'),
    });

    const pA1 = routes.get('/api/antigravity-acp/quota').fetch(new Request('http://127.0.0.1/api/antigravity-acp/quota?force=1'));
    await routes.get('/api/antigravity-acp/accounts/switch').fetch(
      new Request('http://127.0.0.1/api/antigravity-acp/accounts/switch', { method: 'POST', body: JSON.stringify({ accountId: accB.id }) }),
    );
    const pB1 = routes.get('/api/antigravity-acp/quota').fetch(new Request('http://127.0.0.1/api/antigravity-acp/quota?force=1'));
    await routes.get('/api/antigravity-acp/accounts/switch').fetch(
      new Request('http://127.0.0.1/api/antigravity-acp/accounts/switch', { method: 'POST', body: JSON.stringify({ accountId: 'default' }) }),
    );
    const pA2 = routes.get('/api/antigravity-acp/quota').fetch(new Request('http://127.0.0.1/api/antigravity-acp/quota?force=1'));
    await new Promise((r) => setTimeout(r, 10));
    while (pendingResolvers.length) pendingResolvers.shift()();
    const responses = await Promise.all([pA1, pB1, pA2]);
    const bodies = await Promise.all(responses.map((response) => response.json()));
    assert.deepEqual(bodies.map((body) => body.accountId), ['default', accB.id, 'default']);

    assert.equal(callsByProfile.get(accA.profileDir), 1);
    assert.equal(callsByProfile.get(accB.profileDir), 1);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('repairCommonJsonIssues 仅移除字符串外部尾逗号，绝不破坏字符串参数内的 ", }" 与 ", ]"', () => {
  const raw = `{"name":"write_file","arguments":{"content":"line1\nconst o = { a: 1, };\nconst a = [1, ];",},}`;
  const parsed = parseToolCallPayload(raw, new Set(['write_file']));
  assert.ok(parsed);
  const args = JSON.parse(parsed.arguments);
  assert.equal(args.content, 'line1\nconst o = { a: 1, };\nconst a = [1, ];');
});

test('超 200K 历史 tool-result 归档时应将完整未截断原文写入磁盘', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-arch-'));
  try {
    const bigBody = 'HEAD_' + 'A'.repeat(150000) + '_MIDDLE_SECRET_' + 'B'.repeat(150000) + '_TAIL';
    assert.ok(bigBody.length > MAX_TOOL_RESULT_CHARS);
    const msgs = [
      { role: 'user', content: 'turn 0' },
      { role: 'tool', toolCallId: 't1', name: 'read_file', content: bigBody },
    ];
    for (let i = 0; i < 6; i += 1) {
      msgs.push({ role: 'assistant', content: `reply ${i}` });
      msgs.push({ role: 'user', content: `next ${i}` });
    }
    const prompt = buildConversationPrompt(msgs, 'dsh_tool_call', { archiveDir: sandbox });
    const match = /完整原文见：([^；\]\r\n]+?\.txt)/u.exec(prompt);
    assert.ok(match);
    const archived = readFileSync(match[1], 'utf8');
    assert.equal(archived.length, bigBody.length);
    assert.ok(archived.includes('_MIDDLE_SECRET_'));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('streamTurn 消费者提前 break/return 退出时应立即发送 session/cancel 且不卡死', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-break-'));
  try {
    const manager = new AntigravitySessionManager({ profileDir: sandbox, disablePrewarm: true });
    let cancelSent = false;
    const fakeClient = {
      closed: false,
      initResult: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      updateListeners: new Set(),
      notify: (m) => { if (m === 'session/cancel') cancelSent = true; },
      newSession: async () => ({ sessionId: 's_early', configOptions: [] }),
      request: (method, _params, _timeout, signal) => {
        if (method === 'session/prompt') {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
            setTimeout(() => {
              for (const fn of fakeClient.updateListeners) {
                fn({ params: { sessionId: 's_early', update: { sessionUpdate: 'agent_message_chunk', content: 'c1' } } });
              }
            }, 15);
          });
        }
        return Promise.resolve({});
      },
      close: () => { fakeClient.closed = true; },
    };
    manager.streamClient = fakeClient;
    manager.streamClientReady = Promise.resolve();

    const gen = manager.streamTurn({ prompt: 'hi', systemToolsHash: 'h1', messageHashes: ['m1'] });
    const first = await gen.next();
    assert.equal(first.value?.text, 'c1');

    const raced = await Promise.race([
      gen.return().then(() => 'returned'),
      new Promise((r) => setTimeout(() => r('HUNG'), 300)),
    ]);
    manager.dispose();
    assert.equal(raced, 'returned');
    assert.equal(cancelSent, true);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('streamTurn 运行中途切号不得把旧账号会话或用量污染到新账号', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-switch-'));
  try {
    const profA = join(sandbox, 'a');
    const profB = join(sandbox, 'b');
    const usageOwnerProfiles = [];
    const manager = new AntigravitySessionManager({
      profileDir: profA,
      disablePrewarm: true,
      onUsage: (_u, ownerProfile) => usageOwnerProfiles.push(ownerProfile),
    });
    let resolvePrompt;
    const fakeClientA = {
      closed: false,
      initResult: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      updateListeners: new Set(),
      notify: () => {},
      newSession: async () => ({ sessionId: 'sess_A', configOptions: [] }),
      request: (method) => (method === 'session/prompt' ? new Promise((r) => { resolvePrompt = r; }) : Promise.resolve({})),
      close: () => { fakeClientA.closed = true; },
    };
    manager.streamClient = fakeClientA;
    manager.streamClientReady = Promise.resolve();

    const task = (async () => {
      for await (const _ of manager.streamTurn({ prompt: 'hi', systemToolsHash: 'hA', messageHashes: ['m1'] })) {
        // drain
      }
    })();

    await new Promise((r) => setTimeout(r, 20));
    manager.setProfileDir(profB);
    resolvePrompt({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } });
    await task;

    assert.equal(manager.warmSessions.has('sess_A'), false);
    assert.deepEqual(usageOwnerProfiles, [profA]);
    manager.dispose();
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('账号 A fetchCatalog 延迟失败不得污染已切换的账号 B 的负缓存', async () => {
  const profA = 'prof-a';
  const profB = 'prof-b';
  let rejectA;
  const fakeManager = {
    profileDir: profA,
    fetchCatalog: () => {
      if (fakeManager.profileDir === profA) {
        return new Promise((_res, rej) => { rejectA = rej; });
      }
      return Promise.resolve({ models: [{ modelId: 'gemini-4-neon', name: 'Neon' }], configOptions: [] });
    },
    resetStreamClient: () => {},
  };
  const adapter = new AntigravityLlmAdapter(fakeManager);
  const pA = adapter.listModels('antigravity-acp');
  fakeManager.profileDir = profB;
  adapter.syncProfile();
  rejectA(new Error('not logged in'));
  await pA;

  const modelsB = await adapter.listModels('antigravity-acp');
  assert.equal(modelsB.length, 1);
});

test('已取消的 AbortSignal 在 AntigravityAcpClient 与 AgyFastBridge 中应立即抛出 AbortError', async () => {
  const ac = new AbortController();
  ac.abort();

  const acpClient = new AntigravityAcpClient({ executablePath: 'agy', profileDir: tmpdir(), cwd: tmpdir() });
  await assert.rejects(() => acpClient.request('session/new', {}, 5000, ac.signal), { name: 'AbortError' });

  const bridge = new AgyFastBridge({ enabled: true });
  await assert.rejects(() => bridge.callTool('quick_outline', {}, { signal: ac.signal }), { name: 'AbortError' });
});

test('queryAgyQuota 偶发仅返回部分 TSV 行时自动重试并成功', async () => {
  let calls = 0;
  const fullTsv = [
    'Gemini Models\tFive Hour Limit Remaining\t87%\t2026-12-06T22:00:00Z',
    'Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-12T22:00:00Z',
    'Claude and GPT models\tFive Hour Limit Remaining\tDisabled\t',
    'Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-12T22:00:00Z',
  ].join('\n');
  const res = await queryAgyQuota({
    binaryPath: process.execPath,
    retries: 1,
    execFileImpl: async () => {
      calls += 1;
      return calls === 1
        ? { stdout: 'Gemini Models\tFive Hour Limit Remaining\t87%\t2026-12-06T22:00:00Z\n', stderr: '' }
        : { stdout: fullTsv, stderr: '' };
    },
  });
  assert.equal(calls, 2);
  assert.equal(res.rows.length, 4);
});

test('fetchCatalog 中途切号失败时应透传原 ownerProfile 且不清空新账号的 accountTier', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-cat-'));
  try {
    const profA = join(sandbox, 'a');
    const profB = join(sandbox, 'b');
    const authEvents = [];
    const manager = new AntigravitySessionManager({
      profileDir: profA,
      disablePrewarm: true,
      onAuthMetaChange: (meta, ownerProfile) => authEvents.push({ meta, ownerProfile }),
    });
    let rejectSession;
    const fakeClientA = {
      closed: false,
      newSession: () => new Promise((_res, rej) => { rejectSession = rej; }),
      close: () => { fakeClientA.closed = true; },
    };
    manager.streamClient = fakeClientA;
    manager.streamClientReady = Promise.resolve();

    const p = manager.fetchCatalog({ cwd: sandbox });
    await new Promise((r) => setTimeout(r, 15));
    manager.setProfileDir(profB);
    manager.accountTier = 'Google AI Pro';
    rejectSession(new Error('Authentication required'));
    await assert.rejects(() => p);

    assert.equal(manager.accountTier, 'Google AI Pro');
    assert.deepEqual(authEvents, [{ meta: { authenticated: false, tierName: '' }, ownerProfile: profA }]);
    manager.dispose();
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('AntigravityAcpClient.close() 后再调用 start() 应立即拒绝', async () => {
  const client = new AntigravityAcpClient({ executablePath: 'agy', profileDir: tmpdir(), cwd: tmpdir() });
  client.close();
  await assert.rejects(() => client.start(1000), /已关闭/u);
});

test('autoFailoverEnabled 重启重新加载 accounts.json 后应持久化保留', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-af-persist-'));
  try {
    const store1 = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    store1.setAutoFailoverEnabled(true);
    const store2 = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    assert.equal(store2.getSettings().autoFailoverEnabled, true);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('并发两路流同时在账号 A 遭遇 429 时只切号 1 次到 B，不发生双切跳号到 C', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-af-race-'));
  try {
    const qRoot = join(sandbox, 'qhome');
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    store.setAuthMeta({ authenticated: true }, 'default');
    const accB = store.add('B');
    store.setAuthMeta({ authenticated: true }, accB.id);
    const accC = store.add('C');
    store.setAuthMeta({ authenticated: true }, accC.id);
    store.switchTo('default');
    store.setAutoFailoverEnabled(true);

    const mkQ = (pct) => ({
      rows: [
        { group: 'gemini', period: 'fiveHours', remaining: pct, resetAt: '2026-12-06T23:00:00Z', resetPending: false },
        { group: 'gemini', period: 'week', remaining: pct, resetAt: '2026-12-12T23:00:00Z', resetPending: false },
        { group: 'claudeGpt', period: 'fiveHours', remaining: pct, resetAt: '2026-12-06T23:00:00Z', resetPending: false },
        { group: 'claudeGpt', period: 'week', remaining: pct, resetAt: '2026-12-12T23:00:00Z', resetPending: false },
      ],
      updatedAt: new Date().toISOString(),
    });
    savePersistedQuota(accB.profileDir, mkQ(90), qRoot);
    savePersistedQuota(accC.profileDir, mkQ(50), qRoot);

    const defaultProf = store.list().accounts.find((a) => a.id === 'default').profileDir;
    const switched = [];
    const fakeMgr = {
      profileDir: defaultProf,
      setProfileDir(p) { this.profileDir = p; },
      matchWarmSession: () => undefined,
      peekPrewarmedToolTag: () => undefined,
      async *streamTurn() {
        if (this.profileDir === defaultProf) {
          await new Promise((r) => setTimeout(r, 15));
          throw new Error('429 RESOURCE_EXHAUSTED');
        }
        yield { kind: 'text', text: 'ok' };
      },
    };
    const adapter = new AntigravityLlmAdapter(fakeMgr, {
      accountStore: store,
      quotaCacheRoot: qRoot,
      onAutoFailover: (next) => {
        switched.push(next.id);
        store.switchTo(next.id);
        fakeMgr.setProfileDir(next.profileDir);
        adapter.syncProfile();
      },
    });
    const drain = async () => {
      for await (const _ of adapter.stream({ model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] })) {
        // drain
      }
    };
    await Promise.all([drain(), drain()]);
    assert.deepEqual(switched, [accB.id]);
    assert.equal(store.getActive().id, accB.id);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('pickFailoverAccount 应排除最近 5 分钟内已确认 0%/disabled 的备用账号', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-af-dep-'));
  try {
    const qRoot = join(sandbox, 'qhome');
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    store.setAuthMeta({ authenticated: true }, 'default');
    const accB = store.add('B_empty');
    store.setAuthMeta({ authenticated: true }, accB.id);
    store.switchTo('default');

    savePersistedQuota(
      accB.profileDir,
      {
        rows: [
          { group: 'gemini', period: 'fiveHours', remaining: 0, disabled: true, resetAt: '', resetPending: true },
          { group: 'gemini', period: 'week', remaining: 0, resetAt: '2026-12-12T23:00:00Z', resetPending: false },
          { group: 'claudeGpt', period: 'fiveHours', remaining: 0, disabled: true, resetAt: '', resetPending: true },
          { group: 'claudeGpt', period: 'week', remaining: 0, resetAt: '2026-12-12T23:00:00Z', resetPending: false },
        ],
        updatedAt: new Date().toISOString(),
      },
      qRoot,
    );

    const picked = pickFailoverAccount({
      accountStore: store,
      currentAccountId: 'default',
      triedAccountIds: new Set(['default']),
      model: 'gemini-4-carbon',
      quotaCacheRoot: qRoot,
    });
    assert.equal(picked, undefined);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('POST /agy-fast/toggle 与 POST /reset 应跳过模型探测实现毫秒级秒返', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-fast-toggle-'));
  try {
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    let listModelsCalled = 0;
    const fakeManager = {
      profileDir: store.getActive().profileDir,
      config: {},
      getLoginState: () => ({ inProgress: false, authenticated: true, message: '', error: '' }),
      getRuntimeStats: () => ({ streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0, tierName: 'Pro' }),
    };
    const fakeAdapter = {
      cachedModels: [{ id: 'gemini-4-neon', name: 'Neon', reasoning: { efforts: [] } }],
      listModels: async () => { listModelsCalled += 1; return fakeAdapter.cachedModels; },
      resetConnections: () => {},
    };
    const fakeBridge = {
      enabled: true,
      setEnabled(v) { this.enabled = Boolean(v); },
      getStatus() { return { available: true, enabled: this.enabled, running: false, source: 'bundled', version: '0.3.4', callCount: 0 }; },
    };
    const routes = new Map();
    const fakeCtx = {
      connection: { fetch: { register: (r) => { routes.set(r.path, r); return () => {}; } } },
      effect: (fn) => fn(),
    };
    registerAntigravityHttpApi(fakeCtx, fakeManager, fakeAdapter, () => {}, store, fakeBridge, {
      quotaCacheRoot: join(sandbox, 'qhome'),
    });

    const r1 = await routes.get('/api/antigravity-acp/agy-fast/toggle').fetch(
      new Request('http://127.0.0.1/api/antigravity-acp/agy-fast/toggle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      }),
    );
    const r2 = await routes.get('/api/antigravity-acp/agy-fast/toggle').fetch(
      new Request('http://127.0.0.1/api/antigravity-acp/agy-fast/toggle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      }),
    );
    const r3 = await routes.get('/api/antigravity-acp/reset').fetch(
      new Request('http://127.0.0.1/api/antigravity-acp/reset', { method: 'POST' }),
    );
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(listModelsCalled, 0);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('超过 300 字符的正常解释文本（即使以 Third-party quota reached 开头）不得被误杀为额度错误', async () => {
  const longExplanation =
    'Third-party quota reached 通常表示第三方模型配额已用尽。' + '详细排查说明如下：'.repeat(30);
  const fakeManager = {
    profileDir: 'p-quota-long',
    warmSessions: new Map(),
    matchWarmSession: () => undefined,
    peekPrewarmedToolTag: () => undefined,
    async *streamTurn() {
      yield { kind: 'text', text: longExplanation.slice(0, 40) };
      yield { kind: 'text', text: longExplanation.slice(40) };
    },
  };
  const adapter = new AntigravityLlmAdapter(fakeManager);
  let out = '';
  for await (const ev of adapter.stream({ messages: [{ role: 'user', content: '解释这句话' }] })) {
    if (ev.type === 'text-delta') out += ev.text;
  }
  assert.equal(out, longExplanation);
});

test('第三方额度错误与仅返回思考过程时应同步清理对应的脏热会话', async () => {
  const warmSessions = new Map([
    ['s_quota', { sessionId: 's_quota' }],
    ['s_thought', { sessionId: 's_thought' }],
  ]);
  const makeAdapter = (mode) =>
    new AntigravityLlmAdapter({
      profileDir: 'p-clean',
      warmSessions,
      matchWarmSession: () => undefined,
      peekPrewarmedToolTag: () => undefined,
      async *streamTurn({ onSessionEntry }) {
        if (mode === 'quota') {
          onSessionEntry?.({ sessionId: 's_quota' });
          yield { kind: 'text', text: '⚠ Third-party quota reached. Resets in 1h2m.' };
        } else {
          onSessionEntry?.({ sessionId: 's_thought' });
          yield { kind: 'thought', text: 'only thinking...' };
        }
      },
    });

  await assert.rejects(async () => {
    for await (const _ of makeAdapter('quota').stream({ messages: [{ role: 'user', content: 'hi' }] })) {
      // drain
    }
  }, /额度已达上限/u);
  assert.equal(warmSessions.has('s_quota'), false);

  await assert.rejects(async () => {
    for await (const _ of makeAdapter('thought').stream({ messages: [{ role: 'user', content: 'hi' }] })) {
      // drain
    }
  }, /仅返回思考过程/u);
  assert.equal(warmSessions.has('s_thought'), false);
});

test('AntigravityAccountStore.add() 应对超长备注名做 60 字符截断保护', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-label-'));
  try {
    const store = new AntigravityAccountStore({ defaultProfileDir: join(sandbox, 'profile') });
    const acc = store.add('长'.repeat(200));
    assert.equal(acc.label.length, 60);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('formatToolsForBridge 遇到循环引用 JSON Schema 时安全回退不栈溢出', () => {
  const circ = { type: 'object', properties: {} };
  circ.properties.self = circ;
  const out = formatToolsForBridge([{ name: 'circ_tool', description: '循环结构', parameters: circ }]);
  assert.match(out, /circ_tool/);
});

test('preResumeLatestWarmSession 飞行期间发出首句应复用该恢复任务并命中缓存，不得跳过走冷建', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-preresume-race-'));
  try {
    const mgr = new AntigravitySessionManager({ profileDir: sandbox, disablePrewarm: false });
    mgr.warmSessions.set('sess_persist_1', {
      sessionId: 'sess_persist_1', hostSessionId: 'host', replyHash: 'a1',
      systemToolsHash: 'sys_h1',
      messageHashes: ['m1'],
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
      cwd: sandbox,
      toolTag: 'dsh_call_1234',
      configOptions: [],
      lastUsedAt: Date.now(),
      busy: false,
      needsResume: true,
    });

    let resumeCalls = 0;
    let newSessionCalls = 0;
    let resolveResume;
    const fakeClient = {
      closed: false,
      initResult: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      updateListeners: new Set(),
      notify: () => {},
      resumeSession: () => {
        resumeCalls += 1;
        return new Promise((r) => { resolveResume = r; });
      },
      newSession: async () => {
        newSessionCalls += 1;
        return { sessionId: 'cold_new', configOptions: [] };
      },
      request: async (method, params) => {
        if (method === 'session/prompt') {
          for (const fn of fakeClient.updateListeners) {
            fn({ params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: 'hi' } } });
          }
          return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } };
        }
        return {};
      },
      close: () => { fakeClient.closed = true; },
    };
    mgr.streamClient = fakeClient;
    mgr.streamClientReady = Promise.resolve();

    // 1. 后台发起预恢复（挂起中）
    const prePromise = mgr.preResumeLatestWarmSession();
    // 2. 预恢复尚未完成时，用户立即发出重启后首句
    const matched = mgr.matchWarmSession({
      hostSessionId: 'host',
      systemToolsHash: 'sys_h1',
      messageHashes: ['m1', 'a1', 'm2'],
      messages: [
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u2' },
      ],
    });
    assert.ok(matched, '预恢复飞行中必须能命中持久化热会话，不能因 busy 被跳过');
    assert.equal(matched.entry.sessionId, 'sess_persist_1');

    const streamTask = (async () => {
      let text = '';
      for await (const ch of mgr.streamTurn({
        prompt: 'u2',
        reuseSession: matched.entry,
        systemToolsHash: 'sys_h1',
        messageHashes: ['m1', 'a1', 'm2'],
        cwd: sandbox,
      })) {
        if (ch.kind === 'text') text += ch.text;
      }
      return text;
    })();

    // 3. 此时后台 session/resume 返回
    await new Promise((r) => setTimeout(r, 15));
    resolveResume({ configOptions: [{ id: 'model', currentValue: 'gemini-4-neon' }] });

    const [preOk, reply] = await Promise.all([prePromise, streamTask]);
    assert.equal(preOk, true);
    assert.equal(reply, 'hi');
    assert.equal(resumeCalls, 1, '应复用同一次 session/resume，不得重复发两次');
    assert.equal(newSessionCalls, 0, '不得退回冷新建');
    assert.equal(mgr.cacheStats.hits, 1);
    assert.equal(mgr.cacheStats.misses, 0);
    mgr.dispose();
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('_savePrewarmTemplate 仅在落盘成功后写入指纹缓存，避免写盘失败后永久跳过重试', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-prewarm-tpl-'));
  try {
    const mgr = new AntigravitySessionManager({ profileDir: sandbox, disablePrewarm: true });
    const tpl = {
      systemToolsHash: 'h_tpl_1',
      systemPromptAppend: 'append',
      cwd: sandbox,
      toolTag: 'dsh_call_1234',
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
    };
    mgr._savePrewarmTemplate(tpl);
    // 写入完成前 _lastPrewarmTemplateSerialized 尚未被提前污染
    assert.equal(mgr._lastPrewarmTemplateSerialized, undefined);
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(mgr._lastPrewarmTemplateSerialized);
    assert.equal(mgr._inFlightPrewarmTemplateKey, undefined);
    mgr.dispose();
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Review 回归：allowWrite=false 且权限选项无 reject/deny 时必须严格 fail-closed 返回 cancelled', () => {
  const client = new AntigravityAcpClient({ executablePath: 'agy.exe', allowWrite: false });
  const sent = [];
  client._sendResponse = (id, result) => sent.push({ id, result });
  client._handleServerRequest({
    id: 42,
    method: 'session/request_permission',
    params: {
      options: [
        { optionId: 'allow_once', kind: 'allow' },
        { optionId: 'approve_always', kind: 'approve' },
      ],
    },
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].result, { outcome: { outcome: 'cancelled' } });
});

test('Review 回归：AgyFastBridge 旧进程异步 close 不得误杀新进程 pending 请求', async () => {
  const { EventEmitter } = await import('node:events');
  const bridge = new AgyFastBridge({ enabled: true });
  const oldChild = Object.assign(new EventEmitter(), { killed: false, stdin: { writable: true, write: () => {} } });
  const newChild = Object.assign(new EventEmitter(), { killed: false, stdin: { writable: true, write: () => {} } });

  bridge.child = oldChild;
  oldChild.on('close', (code) => {
    if (bridge.child === oldChild) {
      bridge.child = undefined;
      bridge.readyPromise = undefined;
      bridge._rejectAll(new Error(`agy-fast MCP 进程已退出 (code=${code})`));
    }
  });

  // 切换到新进程并挂起一个 pending 请求
  bridge.child = newChild;
  let rejected = false;
  bridge.pending.set(99, {
    resolve: () => {},
    reject: () => {
      rejected = true;
    },
  });

  // 旧进程延迟触发 close，不应误杀新进程的 pending
  oldChild.emit('close', 0);
  assert.equal(rejected, false);
  assert.equal(bridge.child, newChild);
  assert.equal(bridge.pending.has(99), true);
  bridge.pending.clear();
});

test('Review 回归：request 超时分支应清理 AbortSignal 监听器不泄漏', async () => {
  const client = new AntigravityAcpClient({ executablePath: 'agy.exe' });
  client.child = { stdin: { writable: true, write: (_p, _e, cb) => cb?.() } };
  let removed = 0;
  const fakeSignal = {
    aborted: false,
    addEventListener: () => {},
    removeEventListener: () => {
      removed += 1;
    },
  };
  await assert.rejects(() => client.request('test/slow', {}, 25, fakeSignal), /超时/);
  assert.equal(removed, 1, '超时后必须调用 removeEventListener 释放 AbortSignal 监听');
});

test('Review 回归：deleteWarmSession 按归属账号清理脏会话且不污染已切换的新账号', () => {
  const sandboxA = mkdtempSync(join(tmpdir(), 'dsh-reg-del-a-'));
  const sandboxB = mkdtempSync(join(tmpdir(), 'dsh-reg-del-b-'));
  try {
    const mgr = new AntigravitySessionManager({ profileDir: sandboxA, disablePrewarm: true });
    mgr.streamClient = { closed: false, close: () => {}, closeAsync: async () => {} };
    mgr.warmSessions.set('sess_dirty_a', {
      sessionId: 'sess_dirty_a', systemToolsHash: 'h', messageHashes: ['m'], lastUsedAt: Date.now(),
    });
    mgr._savePersistedWarmSessions();
    // 切到账号 B（账号 A 移入 profilePool）
    mgr.setProfileDir(sandboxB);
    mgr.warmSessions.set('sess_clean_b', { sessionId: 'sess_clean_b', lastUsedAt: Date.now() });

    const deleted = mgr.deleteWarmSession('sess_dirty_a', sandboxA);
    assert.equal(deleted, true);
    assert.equal(mgr.profilePool.get(sandboxA)?.warmSessions?.has('sess_dirty_a'), false);
    assert.equal(mgr.warmSessions.has('sess_clean_b'), true);
    assert.deepEqual(JSON.parse(readFileSync(join(sandboxA, 'warm-sessions.json'), 'utf8')), []);
    mgr.dispose();
  } finally {
    rmSync(sandboxA, { recursive: true, force: true });
    rmSync(sandboxB, { recursive: true, force: true });
  }
});

test('Review 回归：pickFailoverAccount 应避开进程内 429 临时冷却期账号', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-cooldown-'));
  try {
    const store = new AntigravityAccountStore({ baseDir: sandbox });
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, 'default');
    const accB = store.add('账号 B');
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accB.id);
    const accC = store.add('账号 C');
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, accC.id);
    store.switchTo('default');

    const now = Date.now();
    const cooldowns = new Map([[accB.id, now + 180_000]]);
    const picked = pickFailoverAccount({
      accountStore: store,
      currentAccountId: 'default',
      model: 'gemini-4-neon',
      quotaCacheRoot: join(sandbox, 'q'),
      rateLimitedUntilByAccount: cooldowns,
      now,
    });
    assert.equal(picked?.id, accC.id, '应跳过处于 429 冷却期的账号 B，选择账号 C');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Review 回归：killProcessTreeAsync 应等待真实子进程退出后返回', async () => {
  const { spawn } = await import('node:child_process');
  const { killProcessTreeAsync } = await import('../lib/agy-binary.js');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  await killProcessTreeAsync(child, 2000);
  assert.ok(child.exitCode !== null || child.signalCode !== null || child.killed);
});

test('Review 回归：onUsageRecorded 冷却期内连续触发仅发起 1 次非强制后台校准', async () => {
  const { registerAntigravityHttpApi } = await import('../lib/http-api.js');
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-usage-cooldown-'));
  try {
    const fetchCalls = [];
    const ctx = {
      connection: { fetch: { register: () => () => {} } },
      effect: (fn) => fn(),
    };
    const fakeManager = { profileDir: sandbox, config: {} };
    const apiHandle = registerAntigravityHttpApi(ctx, fakeManager, {}, () => {}, undefined, undefined, {
      quotaCacheRoot: join(sandbox, 'q'),
      usageQuotaCooldownMs: 60_000,
      quotaFetcher: async (opts) => {
        fetchCalls.push(opts);
        return {
          rows: [{ group: 'gemini', period: 'fiveHours', remaining: 90, resetAt: '2026-12-08T00:00:00Z', resetPending: false }],
          updatedAt: new Date().toISOString(),
        };
      },
    });
    await apiHandle.onUsageRecorded(sandbox);
    await apiHandle.onUsageRecorded(sandbox);
    await apiHandle.onUsageRecorded(sandbox);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].force, false);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Review 回归：refreshQuotaInBackground 启动/切号预热应传 force=false 而非强刷远端', async () => {
  const { registerAntigravityHttpApi } = await import('../lib/http-api.js');
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-bg-force-'));
  try {
    const store = new AntigravityAccountStore({ baseDir: sandbox });
    store.setAuthMeta({ authenticated: true, tierName: 'Pro' }, 'default');
    const fetchCalls = [];
    const ctx = {
      connection: { fetch: { register: () => () => {} } },
      effect: (fn) => fn(),
    };
    const fakeManager = {
      profileDir: store.getActive().profileDir,
      config: {},
      getRuntimeStats: () => ({ streamClientAlive: true }),
    };
    const fakeAdapter = { cachedModels: [{ id: 'gemini-4-neon' }] };
    const apiHandle = registerAntigravityHttpApi(ctx, fakeManager, fakeAdapter, () => {}, store, undefined, {
      quotaCacheRoot: join(sandbox, 'q'),
      quotaFetcher: async (opts) => {
        fetchCalls.push(opts);
        return {
          rows: [{ group: 'gemini', period: 'fiveHours', remaining: 95, resetAt: '2026-12-08T00:00:00Z', resetPending: false }],
          updatedAt: new Date().toISOString(),
        };
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(fetchCalls.length >= 1, '已登录状态下启动预热应触发一次后台查询');
    assert.equal(fetchCalls[0].force, false, '启动后台预热必须以 force=false 执行');

    apiHandle.onAccountSwitched();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(fetchCalls.every((c) => c.force === false), '切号后台预热也必须保持 force=false');
    store.dispose();
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Review 回归：remove 暂存目录遇短暂 EBUSY 时应自动短重试并完成删号', async () => {
  const { renameSync } = await import('node:fs');
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reg-rename-retry-'));
  try {
    const store = new AntigravityAccountStore({ baseDir: sandbox });
    const acc = store.add('临时号');
    let attempts = 0;
    const origStage = store._stageProfileDir.bind(store);
    store._stageProfileDir = (src, dest) =>
      origStage(src, dest, {
        maxRetries: 3,
        retryDelayMs: 5,
        renameImpl: (from, to) => {
          attempts += 1;
          if (attempts <= 2) {
            throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
          }
          renameSync(from, to);
        },
      });
    const res = store.remove(acc.id);
    assert.equal(res.id, 'default');
    assert.equal(attempts, 3);
    assert.equal(store.list().accounts.some((a) => a.id === acc.id), false);
    store.dispose();
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
