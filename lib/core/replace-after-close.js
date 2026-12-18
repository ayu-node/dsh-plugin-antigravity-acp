import { setTimeout as wait } from 'node:timers/promises';

// Windows 文件刚关闭时可能暂未解除占用。只重试已校验文件的原子替换，不删除旧文件、不重复下载。
const delays = [40, 100, 200];
export async function replaceAfterClose(replace, signal) {
  for (let i = 0; ; i++) {
    signal?.throwIfAborted();
    try {
      return replace();
    } catch (error) {
      if (i >= delays.length || !['EPERM', 'EBUSY'].includes(error?.code)) throw error;
      await wait(delays[i], undefined, { signal });
    }
  }
}
