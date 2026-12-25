import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { classifyQuotaError, parseAgyQuota, queryAgyQuota } from '../lib/quota.js';

// CLI 1.6.4 的真实 /usage 格式：有效百分比也可能暂未回报重置时间。
const CLI_164_LINES = [
  'Gemini Models\tWeekly Limit Remaining\t49%\t2026-12-27T05:20:35Z',
  'Gemini Models\tFive Hour Limit Remaining\t1%\t2026-12-25T10:34:56Z',
  'Claude and GPT models\tWeekly Limit Remaining\t50%\t2026-12-26T14:27:27Z',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
];
const CLI_164_TSV = CLI_164_LINES.join('\n');
const TSV_ERROR = /Unexpected `agy -p \/usage` TSV/;

function replaceColumn(index, column, value) {
  const lines = [...CLI_164_LINES];
  const columns = lines[index].split('\t');
  columns[column] = value;
  lines[index] = columns.join('\t');
  return lines.join('\n');
}

test('CLI 1.6.4 四行额度保留百分比，空 resetAt 标为待回报而非猜造时间', () => {
  assert.deepEqual(parseAgyQuota(CLI_164_TSV), [
    { group: 'gemini', period: 'fiveHours', remaining: 1, resetAt: '2026-12-25T10:34:56Z', resetPending: false },
    { group: 'gemini', period: 'week', remaining: 49, resetAt: '2026-12-27T05:20:35Z', resetPending: false },
    { group: 'claudeGpt', period: 'fiveHours', remaining: 100, resetAt: '', resetPending: true },
    { group: 'claudeGpt', period: 'week', remaining: 50, resetAt: '2026-12-26T14:27:27Z', resetPending: false },
  ]);
});

test('空重置时间在界面显示待回报，epoch 与 disabled 保留既有语义', () => {
  const exports = {};
  const source = readFileSync(new URL('../src/client/quota-store.js', import.meta.url), 'utf8');
  runInNewContext(source, { exports, __host: { h() { throw new Error('不渲染页面'); } }, __localRequire: () => ({}) });
  const rows = parseAgyQuota(CLI_164_TSV);
  const pending = rows.find(row => row.resetAt === '');
  assert.equal(exports.formatQuotaReset(pending), '重置时间待回报');
  assert.equal(pending.remaining, 100);
  assert.equal(exports.formatQuotaReset({ resetAt: '1970-01-01T00:00:00Z', resetPending: true }), '未开始计时');
  assert.match(exports.formatQuotaReset({ disabled: true }), /暂不可用/u);
});

for (const newline of ['\n', '\r\n']) {
  test(`CLI 1.6.4 保留末尾空列，兼容 ${JSON.stringify(newline)} 与首尾换行`, () => {
    const expected = parseAgyQuota(CLI_164_TSV);
    for (const suffix of ['', newline, newline + newline]) {
      assert.deepEqual(parseAgyQuota(newline + CLI_164_LINES.join(newline) + suffix), expected);
    }
  });
}

test('四种 group/period 组合均接受空白重置时间并保留合法边界百分比', () => {
  for (const percent of ['0%', '1%', '49.5%', '100%']) {
    for (const resetAt of ['', '   ']) {
      const tsv = CLI_164_LINES.map((line) => {
        const [name, metric] = line.split('\t');
        return [name, metric, percent, resetAt].join('\t');
      }).join('\n');
      const rows = parseAgyQuota(tsv);
      assert.equal(rows.length, 4);
      for (const row of rows) {
        assert.equal(row.remaining, Number(percent.slice(0, -1)));
        assert.equal(row.resetAt, '');
        assert.equal(row.resetPending, true);
        assert.equal(Object.hasOwn(row, 'disabled'), false);
      }
    }
  }
});

test('非空重置时间仍校验，合法时间仅去除列内首尾空白', () => {
  const row = parseAgyQuota(replaceColumn(3, 3, ' 2026-12-25T10:34:56Z '))[2];
  assert.equal(row.resetAt, '2026-12-25T10:34:56Z');
  assert.equal(row.resetPending, false);
  for (const value of ['not-a-date', '2026-99-99T99:99:99Z']) {
    assert.throws(() => parseAgyQuota(replaceColumn(3, 3, value)), TSV_ERROR);
  }
});

test('disabled 仍支持空值、有效时间和 epoch，且拒绝无效非空时间', () => {
  for (const resetAt of ['', '2026-12-25T10:34:56Z', '1970-01-01T00:00:00Z']) {
    const lines = [...CLI_164_LINES];
    lines[3] = `Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t${resetAt}`;
    assert.deepEqual(parseAgyQuota(lines.join('\n'))[2], {
      group: 'claudeGpt', period: 'fiveHours', remaining: 0, resetAt,
      resetPending: !resetAt || Date.parse(resetAt) <= 0, disabled: true,
    });
  }
  assert.throws(
    () => parseAgyQuota(CLI_164_TSV.replace('100%\t', 'disabled\tnot-a-date')),
    TSV_ERROR,
  );
});

test('空重置时间不放松百分比格式和 0..100 范围校验', () => {
  for (const percent of ['-1%', '100.1%', '101%', 'NaN%', 'Infinity%', '50', '', ' 50%', '50% ']) {
    assert.throws(() => parseAgyQuota(replaceColumn(3, 2, percent)), TSV_ERROR, percent);
  }
});

test('空重置时间不放松未知分组、周期、缺行和重复组合校验', () => {
  for (const group of ['', 'Unknown', '__proto__', ' Gemini Models']) {
    assert.throws(() => parseAgyQuota(replaceColumn(0, 0, group)), TSV_ERROR, group);
  }
  for (const metric of ['', 'Daily Limit Remaining', '__proto__']) {
    assert.throws(() => parseAgyQuota(replaceColumn(0, 1, metric)), TSV_ERROR, metric);
  }
  assert.throws(() => parseAgyQuota(CLI_164_LINES.slice(1).join('\n')), /Expected four agy quota rows/);
  const duplicate = [...CLI_164_LINES];
  duplicate[0] = duplicate[1];
  assert.throws(() => parseAgyQuota(duplicate.join('\n')), /Duplicate agy quota row/);
  assert.throws(() => parseAgyQuota(`${CLI_164_TSV}\n${CLI_164_LINES[0]}`), /Duplicate agy quota row/);
});

test('严格保留首尾空列边界，额外空列、非空列和缺失第四列均报错', () => {
  for (const index of [0, 3]) {
    for (const extra of ['\t', '\textra', '\t ']) {
      const lines = [...CLI_164_LINES];
      lines[index] += extra;
      assert.throws(() => parseAgyQuota(lines.join('\n')), TSV_ERROR);
    }
  }
  assert.throws(() => parseAgyQuota(`\t${CLI_164_TSV}`), TSV_ERROR);
  assert.throws(() => parseAgyQuota(CLI_164_TSV.slice(0, -1)), TSV_ERROR);
  assert.throws(() => parseAgyQuota(CLI_164_TSV.replace('\n', '\n\n')), TSV_ERROR);
  assert.throws(() => parseAgyQuota(' \t\r\n '), /未返回额度数据/);
});

test('queryAgyQuota 对 CLI 1.6.4 空重置时间直接成功，不重试、不调用真实 CLI', async () => {
  let calls = 0;
  const snapshot = await queryAgyQuota({
    binaryPath: process.execPath,
    execFileImpl: async (_file, args) => {
      calls += 1;
      assert.deepEqual(args, ['-p', '/usage']);
      return { stdout: CLI_164_TSV, stderr: '' };
    },
  });
  assert.equal(calls, 1);
  assert.equal(snapshot.source, 'cli-live');
  assert.deepEqual(snapshot.rows, parseAgyQuota(CLI_164_TSV));
  assert.equal(snapshot.rows[2].resetAt, '');
  assert.equal(snapshot.rows[2].resetPending, true);
});

test('额度格式错误保留 QUOTA_PARSE 分类，提示兼容性而非一律要求更新 CLI', () => {
  for (const message of [
    'Unexpected `agy -p /usage` TSV',
    'Expected four agy quota rows',
    'Duplicate agy quota row: gemini/week',
    'Invalid agy quota row',
  ]) {
    const result = classifyQuotaError(new Error(message));
    assert.equal(result.code, 'QUOTA_PARSE');
    assert.match(result.message, /兼容/);
    assert.doesNotMatch(result.message, /更新官方 CLI 后重试/);
  }
});
