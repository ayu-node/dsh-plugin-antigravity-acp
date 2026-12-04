import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compareVersions,
  isOpenAcpVersion,
  locateAgyBinary,
  parseAgyVersion,
  probeAgyVersion,
} from '../lib/agy-binary.js';
import {
  AntigravityAcpClient,
  extractGoogleAuthUrl,
  parseSessionUpdate,
} from '../lib/acp-client.js';

test('版本号解析与 1.5.1 开放 ACP 门槛校验', () => {
  assert.deepEqual(parseAgyVersion('1.5.20'), [1, 5, 20]);
  assert.deepEqual(parseAgyVersion('agy_acp_server_1.5.1'), [1, 5, 1]);
  assert.equal(parseAgyVersion('invalid'), undefined);

  assert.equal(compareVersions([1, 5, 20], [1, 5, 1]) > 0, true);
  assert.equal(isOpenAcpVersion('1.5.1'), true);
  assert.equal(isOpenAcpVersion('1.5.20'), true);
  assert.equal(isOpenAcpVersion('1.5.0'), false);
  assert.equal(isOpenAcpVersion('1.4.9'), false);
});

test('Google OAuth 登录链接提取仅接受官方 accounts.google.com 授权地址', () => {
  const valid =
    'Please open https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&response_type=code&state=xyz';
  assert.equal(
    extractGoogleAuthUrl(valid),
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&response_type=code&state=xyz',
  );

  // 非官方域名或缺少 response_type=code 必须拒绝
  assert.equal(
    extractGoogleAuthUrl('https://evil.example.com/o/oauth2/v2/auth?response_type=code'),
    undefined,
  );
  assert.equal(
    extractGoogleAuthUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=abc'),
    undefined,
  );
});

test('ACP session/update 文本与思考块解析', () => {
  assert.deepEqual(
    parseSessionUpdate({
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } },
    }),
    { kind: 'text', text: '你好' },
  );
  assert.deepEqual(
    parseSessionUpdate({
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考中' } },
    }),
    { kind: 'thought', text: '思考中' },
  );
  assert.deepEqual(
    parseSessionUpdate({
      update: { sessionUpdate: 'tool_call', title: 'Read file', status: 'completed' },
    }),
    { kind: 'tool', title: 'Read file', status: 'completed' },
  );
});

test('真实本机 agy.exe 探测与 ACP initialize 握手验证', async (t) => {
  const found = locateAgyBinary();
  if (!found) {
    t.skip('本机未发现 agy.exe，跳过真实握手测试');
    return;
  }

  const version = await probeAgyVersion(found.executablePath);
  assert.ok(version, '应能读取 agy.exe --version');
  assert.equal(isOpenAcpVersion(version), true, `本机 agy 版本应 >= 1.5.1，实际为 ${version}`);

  const tempProfile = mkdtempSync(join(tmpdir(), 'dsh-agy-acp-test-'));
  const client = new AntigravityAcpClient({
    executablePath: found.executablePath,
    profileDir: tempProfile,
    cwd: process.cwd(),
  });

  try {
    const init = await client.start(15000);
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentInfo?.name, 'Antigravity ACP Server');
    assert.ok(
      Array.isArray(init.authMethods) && init.authMethods.some((m) => m.id === 'oauth-personal'),
      '应支持 oauth-personal Google 账号登录',
    );
  } finally {
    client.close();
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      rmSync(tempProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      // Windows 下子进程退出释放句柄偶发延迟，忽略临时目录清理错误
    }
  }
});
