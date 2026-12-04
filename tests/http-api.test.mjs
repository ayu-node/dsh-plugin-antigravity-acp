import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityAccountStore } from '../lib/accounts.js';
import {
  AntigravitySessionManager,
  formatFriendlyAcpError,
  normalizeAcpUsage,
  parseSessionUpdate,
} from '../lib/acp-client.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { buildStatusSnapshot, registerAntigravityHttpApi } from '../lib/http-api.js';

test('buildStatusSnapshot 正确汇总 CLI、登录与模型列表状态', async () => {
  const fakeManager = {
    config: {},
    profileDir: 'C:\\mock\\profile',
    getLoginState: () => ({
      inProgress: false,
      authenticated: true,
      authorizationUrl: undefined,
      message: '已登录',
      error: '',
    }),
  };
  const fakeAdapter = {
    async listModels() {
      return [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'Extra' }] },
        },
      ];
    },
    async refreshModels() {
      return await this.listModels();
    },
  };

  const snap = await buildStatusSnapshot(fakeManager, fakeAdapter);
  assert.equal(snap.ok, true);
  assert.equal(snap.profileDir, 'C:\\mock\\profile');
  if (snap.cli.compatible) {
    assert.equal(snap.auth.authenticated, true);
    assert.equal(snap.models.length, 1);
    assert.equal(snap.models[0].id, 'gemini-4-neon');
  }
});

test('registerAntigravityHttpApi 注册全部 14 个设置页、多账号、CLI 安装、agy-fast 与用量端点', () => {
  const routes = [];
  const ctx = {
    connection: {
      fetch: {
        register: (spec) => {
          routes.push({ path: spec.path, methods: spec.methods });
          return () => {};
        },
      },
    },
    effect: (fn) => fn(),
  };

  registerAntigravityHttpApi(ctx, {}, {});
  assert.deepEqual(
    routes.map((r) => r.path),
    [
      '/api/antigravity-acp/status',
      '/api/antigravity-acp/login',
      '/api/antigravity-acp/submit-code',
      '/api/antigravity-acp/cancel-login',
      '/api/antigravity-acp/refresh',
      '/api/antigravity-acp/logout',
      '/api/antigravity-acp/reset',
      '/api/antigravity-acp/accounts/add',
      '/api/antigravity-acp/accounts/switch',
      '/api/antigravity-acp/accounts/remove',
      '/api/antigravity-acp/cli/install',
      '/api/antigravity-acp/agy-fast/toggle',
      '/api/antigravity-acp/usage',
      '/api/antigravity-acp/usage/reset',
    ],
  );
});

test('AntigravityAccountStore 支持多账号新增、切换与保护默认主账号', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-accounts-'));
  try {
    const store = new AntigravityAccountStore({
      baseDir: tmp,
      defaultProfileDir: join(tmp, 'profile'),
    });
    assert.equal(store.getActive().id, 'default');

    const acc2 = store.add('工作号');
    assert.equal(store.getActive().id, acc2.id);
    assert.equal(acc2.label, '工作号');
    assert.equal(store.list().accounts.length, 2);

    store.switchTo('default');
    assert.equal(store.getActive().id, 'default');

    assert.throws(() => store.remove('default'), /不可删除/);

    store.remove(acc2.id);
    assert.equal(store.list().accounts.length, 1);
    assert.equal(store.getActive().id, 'default');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('normalizeAcpUsage 与 parseSessionUpdate 正确映射 ACP usage 为 DSH TokenUsage', () => {
  const mapped = normalizeAcpUsage({
    inputTokens: 2156,
    outputTokens: 25,
    cachedReadTokens: 7324,
    cachedWriteTokens: 0,
    thoughtTokens: 22,
    totalTokens: 9505,
  });
  assert.deepEqual(mapped, {
    inputTokens: 2156,
    outputTokens: 25,
    cacheReadTokens: 7324,
    reasoningTokens: 22,
    totalTokens: 9505,
  });
  assert.equal(normalizeAcpUsage({ inputTokens: 0, outputTokens: 0 }), undefined);

  // 即使上游 raw.totalTokens 异常多算了 thoughtTokens，仍保证 totalTokens === 各互不重叠桶之和
  const normalizedConsistent = normalizeAcpUsage({
    inputTokens: 100,
    outputTokens: 30,
    cachedReadTokens: 200,
    thoughtTokens: 20,
    totalTokens: 350,
  });
  assert.equal(normalizedConsistent.totalTokens, 330);

  const upd = parseSessionUpdate({
    update: { sessionUpdate: 'usage_update', used: 9505, size: 1048576 },
  });
  assert.deepEqual(upd, { kind: 'usage_update', used: 9505, size: 1048576 });
});

test('AntigravityLlmAdapter.stream 在 finish 前产出标准 usage 事件点亮状态栏', async () => {
  const fakeManager = {
    async *streamTurn() {
      yield { kind: 'text', text: 'OK' };
      yield {
        kind: 'usage',
        usage: {
          inputTokens: 1000,
          outputTokens: 50,
          cacheReadTokens: 4000,
          totalTokens: 5050,
        },
      };
    },
  };
  const adapter = new AntigravityLlmAdapter(fakeManager);
  const events = [];
  for await (const evt of adapter.stream({
    model: 'gemini-4-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) {
    events.push(evt);
  }
  const usageIdx = events.findIndex((e) => e.type === 'usage');
  const finishIdx = events.findIndex((e) => e.type === 'finish');
  assert.ok(usageIdx >= 0, '应产出 usage 事件');
  assert.ok(finishIdx > usageIdx, 'usage 事件应在 finish 之前');
  assert.deepEqual(events[usageIdx].usage, {
    inputTokens: 1000,
    outputTokens: 50,
    cacheReadTokens: 4000,
    totalTokens: 5050,
  });
});

test('AntigravityAccountStore 支持按账号持久化用量、跨日自动归零与重置', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-usage-'));
  try {
    const store = new AntigravityAccountStore({
      baseDir: tmp,
      defaultProfileDir: join(tmp, 'profile'),
    });
    const day1 = new Date('2026-12-04T10:00:00');
    const day2 = new Date('2026-12-05T09:00:00');

    store.recordUsage(
      { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, totalTokens: 4200 },
      undefined,
      day1,
    );
    const snapDay1 = store.getUsage(undefined, day1);
    assert.equal(snapDay1.today.requests, 1);
    assert.equal(snapDay1.today.totalTokens, 4200);
    assert.equal(snapDay1.today.cacheReadTokens, 3000);
    assert.equal(snapDay1.total.totalTokens, 4200);

    // 次日自动清零 today，保留 total
    const snapDay2 = store.getUsage(undefined, day2);
    assert.equal(snapDay2.today.requests, 0);
    assert.equal(snapDay2.today.totalTokens, 0);
    assert.equal(snapDay2.total.totalTokens, 4200);

    // 手动清零
    const resetSnap = store.resetUsage(undefined, day2);
    assert.equal(resetSnap.total.totalTokens, 0);
    assert.equal(resetSnap.total.requests, 0);

    // 认证与套餐快照持久化（用于冷启动 0ms 展示状态栏）
    assert.deepEqual(store.getAuthMeta(), { authenticated: false, tierName: '' });
    store.setAuthMeta({ authenticated: true, tierName: 'Google AI Pro' });
    const reloaded = new AntigravityAccountStore({
      baseDir: tmp,
      defaultProfileDir: join(tmp, 'profile'),
    });
    assert.deepEqual(reloaded.getAuthMeta(), { authenticated: true, tierName: 'Google AI Pro' });
    reloaded.setAuthMeta({ authenticated: false, tierName: '' });
    assert.deepEqual(reloaded.getAuthMeta(), { authenticated: false, tierName: '' });

    // list() 附带归一化后的 usage 与 authMeta，供多账号列表直显
    const listed = reloaded.list(day2);
    assert.equal(listed.accounts[0].usage.today.totalTokens, 0);
    assert.equal(listed.accounts[0].authMeta.authenticated, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('formatFriendlyAcpError 将限流、未登录与网络异常翻译为友好中文提示', () => {
  assert.match(formatFriendlyAcpError(429, 'RESOURCE_EXHAUSTED: quota exceeded'), /额度已达上限/);
  assert.match(formatFriendlyAcpError(-32000, 'Authentication required'), /未登录或授权已过期/);
  assert.match(formatFriendlyAcpError('NET', 'ETIMEDOUT connecting to proxy'), /检查本地网络或代理/);
  assert.match(formatFriendlyAcpError(-32603, 'unexpected boom'), /ACP 错误 \[-32603\]/);
});

test('多账号切换保活常驻连接并按账号缓存模型目录，切回时 0ms 复用', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-pool-'));
  try {
    const dirA = join(tmp, 'profile-a');
    const dirB = join(tmp, 'profile-b');
    const manager = new AntigravitySessionManager({ profileDir: dirA, disablePrewarm: true });

    let closedA = false;
    const fakeClientA = {
      closed: false,
      close() {
        closedA = true;
        this.closed = true;
      },
    };
    manager.streamClient = fakeClientA;
    manager.streamClientReady = Promise.resolve();
    manager.accountTier = 'Google AI Pro';
    manager.warmSessions.set('sess-a', { sessionId: 'sess-a', systemToolsHash: 'h', messageHashes: ['m1'], lastUsedAt: Date.now(), busy: false });

    // 切到账号 B：账号 A 的常驻进程应被保活而非关闭
    manager.setProfileDir(dirB);
    assert.equal(closedA, false);
    assert.equal(manager.profileDir, dirB);
    assert.equal(manager.streamClient, undefined);

    // 切回账号 A：0ms 恢复原常驻进程、套餐与热会话
    manager.setProfileDir(dirA);
    assert.equal(manager.streamClient, fakeClientA);
    assert.equal(manager.accountTier, 'Google AI Pro');
    assert.equal(manager.warmSessions.has('sess-a'), true);

    // 按账号缓存模型目录
    let fetchCount = 0;
    manager.fetchCatalog = async () => {
      fetchCount += 1;
      return {
        models: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
        configOptions: [{ id: 'model', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }],
      };
    };
    const adapter = new AntigravityLlmAdapter(manager);
    const modelsA1 = await adapter.listModels('antigravity-acp');
    assert.equal(modelsA1.length, 1);
    assert.equal(fetchCount, 1);

    // 切到 B 再切回 A，应 0ms 复用账号 A 的模型缓存，不再重复 fetchCatalog
    manager.setProfileDir(dirB);
    adapter.syncProfile();
    assert.equal(adapter.cachedModels, undefined);

    manager.setProfileDir(dirA);
    adapter.syncProfile();
    assert.equal(adapter.cachedModels?.length, 1);
    const modelsA2 = await adapter.listModels('antigravity-acp');
    assert.equal(modelsA2.length, 1);
    assert.equal(fetchCount, 1);

    // dispose() 应彻底关闭活跃与保活池中的所有进程
    manager.setProfileDir(dirB);
    manager.dispose();
    assert.equal(closedA, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('重启后从磁盘持久化模型目录 0ms 秒显模型列表并在后台静默刷新，退出登录自动清理', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-catalog-swr-'));
  try {
    const profileDir = join(tmp, 'profile');
    const store1 = new AntigravityAccountStore({ baseDir: tmp, defaultProfileDir: profileDir });
    store1.setAuthMeta({ authenticated: true, tierName: 'Google AI Pro' });

    const fakeMgr1 = {
      profileDir,
      async fetchCatalog() {
        return {
          models: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
          configOptions: [
            { id: 'model', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
            { id: 'thought_level', options: [{ value: 'high', name: 'High' }] },
          ],
        };
      },
      resetStreamClient() {},
    };
    const adapter1 = new AntigravityLlmAdapter(fakeMgr1, { accountStore: store1 });
    const firstList = await adapter1.listModels('antigravity-acp');
    assert.equal(firstList.length, 1);

    // 模拟 DSH 重启后的全新 store2 与 adapter2：listModels 应 0ms 返回磁盘缓存，不阻塞等待慢速 fetchCatalog
    const store2 = new AntigravityAccountStore({ baseDir: tmp, defaultProfileDir: profileDir });
    let bgCalled = false;
    let refreshedNotified = false;
    const fakeMgr2 = {
      profileDir,
      async fetchCatalog() {
        bgCalled = true;
        await new Promise((r) => setTimeout(r, 80));
        return {
          models: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
          ],
          configOptions: [
            {
              id: 'model',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
              ],
            },
          ],
        };
      },
      resetStreamClient() {},
    };
    const adapter2 = new AntigravityLlmAdapter(fakeMgr2, {
      accountStore: store2,
      onCatalogRefreshed: () => {
        refreshedNotified = true;
      },
    });

    const t0 = performance.now();
    const instant = await adapter2.listModels('antigravity-acp');
    const elapsedMs = performance.now() - t0;
    assert.equal(instant.length, 1);
    assert.equal(instant[0].id, 'gemini-4-neon');
    assert.ok(elapsedMs < 30, `重启首帧应 0ms 级别返回，实际 ${elapsedMs}ms`);

    // 等待后台静默刷新完成，应更新到 2 个模型并触发回调
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(bgCalled, true);
    assert.equal(refreshedNotified, true);
    assert.equal(adapter2.cachedModels.length, 2);

    // 退出登录应自动清空磁盘缓存模型
    store2.setAuthMeta({ authenticated: false, tierName: '' });
    assert.equal(store2.getCachedCatalog(), undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
