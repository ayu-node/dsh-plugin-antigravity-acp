import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../lib/index.js';
import { AntigravitySessionManager } from '../lib/acp-client.js';
import { AntigravityAccountStore } from '../lib/accounts.js';
import { PLUGIN_VERSION } from '../lib/core/version.js';
import { registerAntigravityHttpApi } from '../lib/http-api.js';
import { AntigravityLlmAdapter, pickFailoverAccount } from '../lib/llm-adapter.js';
import { classifyQuotaError } from '../lib/quota.js';
import { AccountCoordinator } from '../lib/services/account-coordinator.js';
import { ToolCallStreamParser } from '../lib/services/llm/tool-bridge/stream-parser.js';
import { extractAcpImages, formatMessageForBridge, formatToolsForBridge } from '../lib/tool-bridge.js';
import { checkSourceConstraints } from '../scripts/lint-constraints.mjs';

test('plugin entry: apply(ctx) 完成核心装配且 dispose 清理不抛错', () => {
  const effects = [];
  const injected = [];
  const registeredAdapters = [];
  const fakeCtx = {
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
    },
    inject(deps, cb) {
      injected.push(deps.join(','));
      if (deps.includes('llm')) {
        cb({
          llm: {
            registerAdapter(ids, adapter) {
              registeredAdapters.push({ ids, adapter });
              return { replace() {} };
            },
          },
        });
      }
    },
  };
  const root = mkdtempSync(join(tmpdir(), 'plugin-entry-'));
  try {
    apply(fakeCtx, { profileDir: join(root, 'p1') });
    assert.ok(injected.includes('llm'));
    assert.ok(injected.includes('connection'));
    assert.equal(registeredAdapters.length, 1);
    assert.deepEqual(registeredAdapters[0].ids, ['antigravity-acp']);
  } finally {
    for (const fn of effects) fn();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ToolCallStreamParser: Markdown 围栏代码块内工具标签不误触发（含跨 chunk 拆分）', () => {
  const parser = new ToolCallStreamParser(['read_file']);
  const chunks = [
    '说明示例：\n``',
    '`xml\n<dsh_tool_call>{"name":"read_file","arguments":{"path":"a.js"}}</dsh_tool_call>\n``',
    '`\n真正调用：\n<dsh_tool_call>{"name":"read_file","arguments":{"path":"b.js"}}</dsh_tool_call>',
  ];
  const events = [];
  for (const c of chunks) events.push(...parser.push(c));
  events.push(...parser.flush());

  const toolCalls = events.filter((e) => e.type === 'tool-call');
  assert.equal(toolCalls.length, 1, '代码块内的示例标签不应触发工具调用');
  assert.equal(JSON.parse(toolCalls[0].arguments).path, 'b.js');
  const textAll = events.filter((e) => e.type === 'text').map((e) => e.text).join('');
  assert.ok(textAll.includes('a.js'), '代码块内的示例文本应完整保留');
});

test('AccountCoordinator: addAccount 失败清理脏账号、activateAfterRemoval 失败不回滚已删账号、removing 互斥', () => {
  const root = mkdtempSync(join(tmpdir(), 'coord-tx-'));
  try {
    const store = new AntigravityAccountStore({ baseDir: root, defaultProfileDir: join(root, 'default') });
    let failSync = true;
    const manager = { profileDir: store.getActive().profileDir, setProfileDir(d) { this.profileDir = d; } };
    const coord = new AccountCoordinator({
      accountStore: store,
      manager,
      adapter: {
        syncProfile() {
          if (failSync) throw new Error('sync failed');
        },
      },
      quotaService: { clearCache() {} },
    });

    assert.throws(() => coord.addAccount('TempAcc'), /sync failed/);
    assert.equal(store.list().accounts.length, 1, 'addAccount 失败回滚应清理新建脏账号');

    failSync = false;
    const second = coord.addAccount('SecondAcc');
    assert.equal(coord.beginRemoval(second.id), true);
    assert.throws(() => coord.switchAccount(second.id), /正在删除中/);
    coord.endRemoval(second.id);

    const active = store.remove(second.id);
    failSync = true;
    manager.profileDir = active.profileDir;
    assert.throws(() => coord.activateAfterRemoval(active, { removedAccount: second }), /sync failed/);
    assert.equal(manager.profileDir, active.profileDir, 'activateAfterRemoval 失败不应切回已删除账号');
    store.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GET /api/antigravity-acp/quota: 相对路径 URL 正确解析 force/follow/accountId 参数', async () => {
  const handlers = new Map();
  let seen = null;
  const fakeQuotaService = {
    async fetchQuota(force, profileDir, opts) {
      seen = { force, profileDir, follow: opts?.follow };
      return { quota: null, cached: false, stale: false, refreshing: false };
    },
    getCachedQuota: () => null,
    isRefreshing: () => false,
    hydrateFromDisk() {},
    dispose() {},
  };
  registerAntigravityHttpApi(
    {
      effect: (fn) => fn(),
      connection: { fetch: { register: (cfg) => { handlers.set(cfg.path, cfg.fetch); return () => {}; } } },
    },
    { profileDir: '/p1', config: {}, getLoginState: () => ({ authenticated: false }), getRuntimeStats: () => ({}) },
    { listModels: async () => [] },
    () => {},
    {
      getActive: () => ({ id: 'default', profileDir: '/p1' }),
      list: () => ({
        activeAccountId: 'default',
        accounts: [
          { id: 'default', profileDir: '/p1' },
          { id: 'acc-2', profileDir: '/p2' },
        ],
      }),
    },
    undefined,
    { quotaService: fakeQuotaService },
  );

  const res = await handlers.get('/api/antigravity-acp/quota')({
    url: '/api/antigravity-acp/quota?force=1&follow=1&accountId=acc-2',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, { force: true, profileDir: '/p2', follow: true });
});

test('tool-bridge & lint: tool-result 图片提取、AbortError 透传、不双重包装、additionalProperties 保留与多行 import 拦截', async () => {
  const imgs = await extractAcpImages(
    [{ role: 'user', content: [{ type: 'tool-result', content: [{ type: 'image', id: 'img1' }] }] }],
    async () => ({ data: Buffer.from('abc'), mimeType: 'image/png' }),
  );
  assert.equal(imgs.length, 1);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    extractAcpImages(
      [{ role: 'user', content: [{ type: 'image', id: 'img2' }] }],
      async () => {
        throw new DOMException('Aborted', 'AbortError');
      },
      ac.signal,
    ),
    { name: 'AbortError' },
  );

  const formatted = formatMessageForBridge({
    role: 'tool',
    toolCallId: 'c1',
    name: 'read',
    content: [{ type: 'tool-result', toolCallId: 'c1', name: 'read', content: 'hello' }],
  });
  assert.ok(formatted.includes('<dsh_tool_result'));
  assert.ok(!formatted.includes('[tool_result'), '不应双重包装 role=tool 数组');

  const closedTool = formatToolsForBridge([
    {
      name: 'strict_tool',
      description: 'desc',
      parameters: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false },
    },
  ]);
  assert.ok(closedTool.includes('closed'), '应保留 additionalProperties: false 约束');

  const multilineImport = "import {\n  foo\n} from 'lodash';\nconst x = import('axios');";
  const lintErrs = checkSourceConstraints('lib/test-multi.js', multilineImport);
  assert.equal(lintErrs.filter((e) => e.includes('[zero-deps]')).length, 2);
  assert.ok(typeof PLUGIN_VERSION === 'string' && PLUGIN_VERSION.length > 0);
});

test('EGM 复审回归: pickFailoverAccount 排除删号中账号、行首标签紧跟围栏不误吞、classifyQuotaError 保留 killed 超时归类', () => {
  const fakeStore = {
    list: () => ({
      activeAccountId: 'acc-1',
      accounts: [
        { id: 'acc-1', profileDir: '/p1', authMeta: { authenticated: true } },
        { id: 'acc-2', profileDir: '/p2', authMeta: { authenticated: true } },
        { id: 'acc-3', profileDir: '/p3', authMeta: { authenticated: true } },
      ],
    }),
  };
  const picked = pickFailoverAccount({
    accountStore: fakeStore,
    currentAccountId: 'acc-1',
    isAccountRemoving: (id) => id === 'acc-2',
  });
  assert.equal(picked?.id, 'acc-3', '应跳过正在删除中的 acc-2');

  const parser = new ToolCallStreamParser(['read_file']);
  const events = [
    ...parser.push('<dsh_tool_call>{"name":"read_file","arguments":{"path":"1.js"}}</dsh_tool_call>```js\n<dsh_tool_call>{"name":"read_file","arguments":{"path":"2.js"}}</dsh_tool_call>'),
    ...parser.flush(),
  ];
  const calls = events.filter((e) => e.type === 'tool-call');
  assert.equal(calls.length, 2, '行首工具标签同行紧跟反引号不应被误判为行首代码块围栏');

  const classified = classifyQuotaError(Object.assign(new Error('agy -p /usage: partial stderr'), { killed: true }));
  assert.equal(classified.code, 'TIMEOUT');
});

test('EGM 终审回归: beginProfileDisposal 阻断重建进程、invalidateProfileModels 清理后台在途目录、lint 忽略注释示例', async () => {
  const root = mkdtempSync(join(tmpdir(), 'disposal-guard-'));
  try {
    const profileDir = join(root, 'acc-del');
    const mgr = new AntigravitySessionManager({ profileDir });
    mgr.beginProfileDisposal(profileDir);
    await assert.rejects(() => mgr.ensureStreamClient(root), /正在删除中/);
    await assert.rejects(() => mgr.startLogin({ cwd: root }), /正在删除中/);
    mgr.endProfileDisposal(profileDir);

    const adapter = new AntigravityLlmAdapter({ profileDir: join(root, 'p1') });
    adapter.inflightCatalogByProfile.set(join(root, 'p2'), Promise.resolve([]));
    adapter.invalidateProfileModels(join(root, 'p2'));
    assert.equal(adapter.inflightCatalogByProfile.has(join(root, 'p2')), false, '应清理非当前账号在途查询');
    adapter.inflightCatalogByProfile.set(join(root, 'p3'), Promise.resolve([]));
    adapter.clearModels(true);
    assert.equal(adapter.inflightCatalogByProfile.size, 0, 'clearModels(true) 应清空全部在途查询');

    const commentOnly = "// import axios from 'axios'\n/* import('lodash') */\nexport const ok = 1;\n";
    assert.deepEqual(checkSourceConstraints('lib/comment-sample.js', commentOnly), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
