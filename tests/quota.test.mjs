import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyQuotaError, parseAgyQuota, queryAgyQuota } from '../lib/quota.js';

const SAMPLE_TSV = [
  'Gemini Models\tWeekly Limit Remaining\t5%\t2026-12-08T06:53:21Z',
  'Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-05T15:48:04Z',
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
].join('\n');

test('parseAgyQuota 正确解析并按分组和周期排序，同时标记 epoch 0 为 resetPending', () => {
  const rows = parseAgyQuota(SAMPLE_TSV);
  assert.deepEqual(rows, [
    {
      group: 'gemini',
      period: 'fiveHours',
      remaining: 98,
      resetAt: '2026-12-05T15:48:04Z',
      resetPending: false,
    },
    {
      group: 'gemini',
      period: 'week',
      remaining: 5,
      resetAt: '2026-12-08T06:53:21Z',
      resetPending: false,
    },
    {
      group: 'claudeGpt',
      period: 'fiveHours',
      remaining: 100,
      resetAt: '1970-01-01T00:00:00Z',
      resetPending: true,
    },
    {
      group: 'claudeGpt',
      period: 'week',
      remaining: 100,
      resetAt: '1970-01-01T00:00:00Z',
      resetPending: true,
    },
  ]);
});

test('parseAgyQuota 兼容 disabled 限额行与空重置时间', () => {
  const tsv = [
    'Gemini Models\tWeekly Limit Remaining\t96%\t2026-12-13T05:20:35Z',
    'Gemini Models\tFive Hour Limit Remaining\t87%\t2026-12-06T10:20:35Z',
    'Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-12T11:51:10Z',
    'Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t',
  ].join('\n');
  const rows = parseAgyQuota(tsv);
  assert.equal(rows.length, 4);
  const claude5h = rows.find((r) => r.group === 'claudeGpt' && r.period === 'fiveHours');
  assert.deepEqual(claude5h, {
    group: 'claudeGpt',
    period: 'fiveHours',
    remaining: 0,
    resetAt: '',
    resetPending: true,
    disabled: true,
  });
});

test('parseAgyQuota 对格式异常、缺行或重复行抛出明确错误', () => {
  assert.throws(() => parseAgyQuota(''), /未返回额度数据/);
  assert.throws(
    () => parseAgyQuota('Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-05T15:48:04Z'),
    /Expected four agy quota rows/,
  );
  assert.throws(
    () => parseAgyQuota('Unknown\tFive Hour Limit Remaining\t98%\t2026-12-05T15:48:04Z'),
    /Unexpected `agy -p \/usage` TSV/,
  );
  assert.throws(
    () =>
      parseAgyQuota(
        [
          'Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-05T15:48:04Z',
          'Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-05T15:48:04Z',
          'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
          'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
        ].join('\n'),
      ),
    /Duplicate agy quota row/,
  );
});

test('classifyQuotaError 正确识别未登录与超时错误', () => {
  assert.equal(classifyQuotaError(new Error('401 authentication required')).code, 'AUTH');
  assert.equal(classifyQuotaError(new Error('Command timed out')).code, 'TIMEOUT');
  assert.equal(classifyQuotaError(new Error('some other error')).code, 'QUOTA_ERROR');
});

test('queryAgyQuota 使用 -p /usage 执行并通过沙箱 HOME 读取插件隔离账号', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'quota-test-'));
  const profileDir = join(root, 'profile');
  mkdirSync(join(profileDir, 'antigravity-acp'), { recursive: true });
  writeFileSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'), 'TOKEN-A');
  let capturedArgs;
  let capturedOpts;
  try {
    const result = await queryAgyQuota({
      binaryPath: process.execPath,
      profileDir,
      quotaHomeRoot: join(root, 'quota-home'),
      execFileImpl: async (_file, args, opts) => {
        capturedArgs = args;
        capturedOpts = opts;
        return { stdout: SAMPLE_TSV, stderr: '' };
      },
    });
    assert.deepEqual(capturedArgs, ['-p', '/usage']);
    const home = capturedOpts.env.USERPROFILE;
    assert.equal(capturedOpts.env.HOME, home);
    assert.ok(home.startsWith(join(root, 'quota-home')));
    assert.ok(capturedOpts.env.SSH_CONNECTION);
    assert.equal(
      readFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'),
      'TOKEN-A',
    );
    assert.equal(capturedOpts.cwd, join(home, 'empty-cwd'));
    assert.equal(result.rows.length, 4);
    assert.equal(typeof result.updatedAt, 'string');
    const { clearQuotaSandbox, loadPersistedQuota } = await import('../lib/quota.js');
    const persisted = loadPersistedQuota(profileDir, join(root, 'quota-home'));
    assert.equal(persisted?.rows?.length, 4);
    assert.equal(persisted?.updatedAt, result.updatedAt);
    clearQuotaSandbox(profileDir, join(root, 'quota-home'));
    assert.equal(loadPersistedQuota(profileDir, join(root, 'quota-home')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('queryAgyQuota 插件账号未登录时直接返回 AUTH，不启动 agy（避免弹出浏览器登录）', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'quota-test-'));
  let calls = 0;
  try {
    await assert.rejects(
      queryAgyQuota({
        binaryPath: process.execPath,
        profileDir: join(root, 'profile'),
        quotaHomeRoot: join(root, 'quota-home'),
        execFileImpl: async () => {
          calls += 1;
          return { stdout: SAMPLE_TSV };
        },
      }),
      (error) => error.code === 'AUTH',
    );
    assert.equal(calls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('queryAgyQuota 空输出时自动重试一次并成功', async () => {
  let calls = 0;
  const result = await queryAgyQuota({
    binaryPath: process.execPath,
    execFileImpl: async () => {
      calls += 1;
      return { stdout: calls === 1 ? '' : SAMPLE_TSV, stderr: '' };
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.rows.length, 4);
});

test('queryAgyQuota 重试后仍为空时报错携带 stderr 诊断', async () => {
  let calls = 0;
  await assert.rejects(
    queryAgyQuota({
      binaryPath: process.execPath,
      execFileImpl: async () => {
        calls += 1;
        return { stdout: '', stderr: 'boom from agy' };
      },
    }),
    (error) => {
      assert.match(error.message, /未返回额度数据/);
      assert.match(error.message, /boom from agy/);
      assert.equal(error.code, 'QUOTA_EMPTY');
      return true;
    },
  );
  assert.equal(calls, 2);
});

test('queryAgyQuota 兼容宿主执行器直接返回字符串', async () => {
  const result = await queryAgyQuota({
    binaryPath: process.execPath,
    execFileImpl: async () => SAMPLE_TSV,
  });
  assert.equal(result.rows.length, 4);
});

test('spawnCollect 真实子进程可收集 stdout 与 stderr', async () => {
  const { spawnCollect } = await import('../lib/quota.js');
  const r = await spawnCollect(process.execPath, ['-e', "process.stdout.write('OUT');process.stderr.write('ERR')"], {
    timeout: 10_000,
  });
  assert.equal(r.stdout, 'OUT');
  assert.equal(r.stderr, 'ERR');
});
