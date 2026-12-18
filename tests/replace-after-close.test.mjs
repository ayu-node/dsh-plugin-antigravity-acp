import assert from 'node:assert/strict';
import test from 'node:test';
import { replaceAfterClose } from '../lib/core/replace-after-close.js';

const busy = code => Object.assign(new Error(code), { code });

test('Windows 文件短暂占用：成功即停止，其他错误不重试', async () => {
  let calls = 0;
  await replaceAfterClose(() => {
    if (++calls === 1) throw busy('EPERM');
    if (calls === 2) throw busy('EBUSY');
  });
  assert.equal(calls, 3);
  await assert.rejects(replaceAfterClose(() => {
    calls++;
    throw busy('ENOENT');
  }), { code: 'ENOENT' });
  assert.equal(calls, 4);
});

test('Windows 文件持续占用：最多四次尝试，中途取消后不再替换', async () => {
  let calls = 0;
  const replace = () => { calls++; throw busy('EPERM'); };
  await assert.rejects(replaceAfterClose(replace), { code: 'EPERM' });
  assert.equal(calls, 4);
  const ctrl = new AbortController();
  const pending = replaceAfterClose(replace, ctrl.signal);
  ctrl.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 5);
});
