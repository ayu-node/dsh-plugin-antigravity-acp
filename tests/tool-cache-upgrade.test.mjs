import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AntigravitySessionManager } from '../lib/acp-client.js';
import { installOfficialAgyCli, probeAgyVersion } from '../lib/agy-binary.js';
import { AntigravityLlmAdapter } from '../lib/llm-adapter.js';
import { computeMessageHash, computeSystemToolsHash, formatToolsForBridge, stableHash } from '../lib/tool-bridge.js';

function definition() {
  return {
    name: 'lookup', description: 'original',
    parameters: { type: 'object', properties: { field: { type: 'string', enum: ['alpha'] } } },
  };
}
const fingerprint = (tools) => computeSystemToolsHash({ systemPrompt: 'sys', tools });

test('工具原地改描述、名称或替换参数时，指纹与清单同步失效', () => {
  const tool = definition();
  const tools = [tool];
  let previous = fingerprint(tools);
  assert.match(formatToolsForBridge(tools), /original/u);
  for (const [patch, pattern] of [
    [{ description: 'revised' }, /revised/u],
    [{ name: 'lookup_next' }, /lookup_next/u],
    [{ parameters: { type: 'boolean' } }, /boolean/u],
  ]) {
    Object.assign(tool, patch);
    const current = fingerprint(tools);
    assert.notEqual(current, previous);
    assert.equal(current, stableHash({ systemPrompt: 'sys', tools }));
    assert.match(formatToolsForBridge(tools), pattern);
    previous = current;
  }
});

test('只冻结外层不能隐藏嵌套 schema 的变化，局部换组也不应命中旧格式', () => {
  for (const key of ['parameters', 'inputSchema', 'input_schema']) {
    const { name, description, parameters } = definition();
    const tool = Object.freeze({ name, description, [key]: Object.freeze(parameters) });
    const tools = Object.freeze([tool]);
    const before = fingerprint(tools);
    assert.match(formatToolsForBridge(tools), /alpha/u);
    parameters.properties.field.enum[0] = 'beta';
    assert.match(formatToolsForBridge(tools), /beta/u);
    assert.notEqual(fingerprint(tools), before);
    assert.equal(fingerprint(tools), stableHash({ systemPrompt: 'sys', tools: [{ name, description, parameters }] }));
    parameters.properties.field.enum.push('gamma');
    assert.match(formatToolsForBridge([tool, { name: 'other' }]), /gamma/u);
  }
});

test('同值替换 schema 后旧引用不影响其他系统指令的指纹', () => {
  const tool = definition();
  const tools = [tool];
  const original = tool.parameters;
  const hash = fingerprint(tools);
  tool.parameters = structuredClone(original);
  assert.equal(fingerprint(tools), hash);
  original.properties.field.enum.push('detached');
  const input = { systemPrompt: 'other', tools };
  assert.equal(computeSystemToolsHash(input), stableHash(input));
});

test('不变的深冻结定义、等值副本与动态时间戳保持旧版指纹', () => {
  const tool = definition();
  const tools = [tool];
  const hash = fingerprint(tools);
  const text = formatToolsForBridge(tools);
  tool.parameters.properties.field.enum.push('before_freeze');
  function freeze(node) {
    if (!node || typeof node !== 'object') return;
    Object.values(node).forEach(freeze);
    Object.freeze(node);
  }
  freeze(tools);
  const expected = stableHash({ systemPrompt: 'sys', tools });
  assert.notEqual(expected, hash);
  for (const list of [tools, tools, [...tools], structuredClone(tools)]) {
    assert.equal(fingerprint(list), expected);
    assert.notEqual(formatToolsForBridge(list), text);
    assert.match(formatToolsForBridge(list), /before_freeze/u);
  }
  const timed = (time) => computeSystemToolsHash({ systemPrompt: 'sys ' + time, tools });
  assert.notEqual(timed('12:00'), timed('12:01'), '未标识为时钟的业务文本必须参与指纹');
});

test('适配器只续接未变工具的热会话；重建后的原生和延迟回退提示使用同一版定义', async (t) => {
  const tools = [definition()];
  const messages = [{ role: 'user', content: 'one' }];
  const profileDir = mkdtempSync(join(tmpdir(), 'acp-warm-'));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));
  const manager = new AntigravitySessionManager({ profileDir });
  const turns = [];
  manager.streamTurn = async function* (options) {
    turns.push(options);
    yield { kind: 'text', text: 'ok' };
  };
  const adapter = new AntigravityLlmAdapter(manager);
  const step = async () => {
    for await (const _ of adapter.stream({ tools, messages, sessionId: 'host', systemPrompt: 'sys' })) { /* consume */ }
    return turns.at(-1);
  };
  const first = await step();
  const entry = { sessionId: 'warm', systemToolsHash: first.systemToolsHash,
    hostSessionId: first.hostSessionId, replyHash: computeMessageHash({ role: 'assistant', content: 'ok' }),
    messageHashes: first.messageHashes, busy: false, lastUsedAt: Date.now() };
  manager.warmSessions.set(entry.sessionId, entry);
  messages.push({ role: 'assistant', content: 'ok' }, { role: 'user', content: 'two' });
  assert.equal((await step()).reuseSession, entry);
  entry.busy = false;
  tools[0].parameters.properties.field.enum.push('updated');
  const rebuilt = await step();
  assert.equal(rebuilt.reuseSession, undefined);
  assert.notEqual(rebuilt.systemToolsHash, first.systemToolsHash);
  assert.match(rebuilt.systemPromptAppend, /updated/u);
  tools[0].description = 'next turn';
  assert.ok(rebuilt.fallbackPrompt().startsWith(rebuilt.systemPromptAppend));
  assert.match((await step()).systemPromptAppend, /next turn/u);
});

test('Windows 本地模拟升级：断流、取消或替换前失败保留已安装字节和版本，可再次升级',
  { skip: process.platform !== 'win32' }, async (t) => {
    const baseDir = mkdtempSync(join(tmpdir(), 'acp-upgrade-'));
    t.after(() => rmSync(baseDir, { recursive: true, force: true }));
    let version = '1.5.25';
    let mode = 'success';
    const controller = new AbortController();
    t.mock.method(globalThis, 'fetch', async (url) => {
      const bytes = Buffer.from('fixture-' + version);
      const asset = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/' + version + '/windows-x64/cli_windows_x64.exe';
      if (url.endsWith('.json')) return Response.json({
        version, url: asset, sha512: createHash('sha512').update(bytes).digest('hex'),
      });
      assert.equal(url, asset);
      return { ok: true, body: (async function* () {
        yield bytes.subarray(0, 3);
        if (mode === 'interrupted') throw new Error('fixture interrupted');
        yield bytes.subarray(3);
      })() };
    });
    const installed = await installOfficialAgyCli({ baseDir });
    const path = installed.executablePath;
    version = '1.5.28';
    for (mode of ['interrupted', 'cancel', 'busy']) {
      await assert.rejects(installOfficialAgyCli({
        baseDir, signal: mode === 'cancel' ? controller.signal : undefined,
        beforeReplace: async () => {
          if (mode === 'cancel') controller.abort();
          if (mode === 'busy') throw new Error('fixture busy');
        },
      }), { interrupted: /fixture interrupted/u, cancel: /取消/u, busy: /fixture busy/u }[mode]);
      assert.equal(readFileSync(path, 'utf8'), 'fixture-1.5.25');
      assert.deepEqual(readdirSync(join(baseDir, 'bin')), ['agy.exe']);
      assert.equal(await probeAgyVersion(path), installed.version);
    }
    mode = 'success';
    await installOfficialAgyCli({ baseDir });
    assert.equal(readFileSync(path, 'utf8'), 'fixture-1.5.28');
    assert.equal(await probeAgyVersion(path), version);
  });

test('主缓存：只有独立时钟行可归一化，业务时间、日期、时区和混合字段保持区分', () => {
  const key = systemPrompt => computeSystemToolsHash({ systemPrompt, tools: [definition()] });
  const stamp = '2027-04-01 08:00';
  const later = '2027-04-02 13:55';
  for (const prefix of ['Deadline: ', 'Version ', '', 'Current time: report ', '业务时限：', 'Reminder clock: ']) {
    assert.notEqual(key(prefix + stamp), key(prefix + later), prefix);
  }
  assert.notEqual(key('2027/04/01'), key('2027/04/02'));
  assert.notEqual(key('clock: 08:00 until close'), key('clock: 13:00 until close'));
  assert.notEqual(key('Current time: 2027-04-01T08:00:00Z'), key('Current time: 2027-04-01T08:00:00+09:00'));
  const mixed = (now, due) => 'Current time: ' + now + '\r\nDeadline: ' + due;
  assert.equal(key(mixed(stamp, '09:00')), key(mixed(later, '09:00')));
  assert.notEqual(key(mixed(stamp, '09:00')), key(mixed(later, '09:01')));
  assert.equal(key('clock: 12:00'), key('clock: 12:01'));
});
