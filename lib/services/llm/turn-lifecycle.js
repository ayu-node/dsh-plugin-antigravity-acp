import { createImageTurnGuard, needsLargeImageSlot } from '../../core/acp-write-budget.js';
import { readTurnImages } from './image-input.js';

const LIMITS = { slot: 180_000, read: 120_000 };

export function captureOwner(adapter) {
  return {
    id: adapter.accountStore?.getActive?.()?.id,
    profile: adapter.manager?.profileDir,
    epoch: adapter.profileEpoch.signal,
  };
}

// 只管提交至交给 RPC 的窗口。发出后由会话管理器按原账号完成，不因手动切号中断。
export class ImageTurn {
  constructor(adapter, owner, signal) {
    this.adapter = adapter;
    this.controller = new AbortController();
    this.signal = AbortSignal.any([adapter._imageLifetime.signal, this.controller.signal, ...(signal ? [signal] : [])]);
    this.guard = createImageTurnGuard(this.signal);
    this.onSwitch = () => this.fail(Object.assign(
      new Error('图片请求所属账号已变化，本次未发送。请确认账号后重新发送。'),
      { code: 'ACP_ACCOUNT_CHANGED' },
    ));
    this.owner = owner;
  }

  bind(owner) {
    this.endAttempt();
    this.owner = owner;
    owner.epoch.addEventListener('abort', this.onSwitch, { once: true });
    this.checkOwner();
  }

  checkOwner() {
    const { id, profile, epoch } = this.owner;
    if (epoch.aborted || this.adapter.manager?.profileDir !== profile ||
        this.adapter.accountStore?.getActive?.()?.id !== id ||
        (id && this.adapter.isAccountRemoving?.(id))) this.onSwitch();
    this.signal.throwIfAborted();
  }

  fail(error) {
    if (this.signal.aborted) return;
    this.failure = error;
    this.controller.abort(error);
  }

  async timed(phase, action) {
    const ms = LIMITS[phase];
    const timer = setTimeout(() => {
      const label = phase === 'slot' ? '等待其他大图' : '读取图片附件';
      this.fail(Object.assign(new Error(label + '超时（' + ms / 1000 + ' 秒），本次未发送，请稍后重试。'),
        { code: 'ACP_IMAGE_TIMEOUT', phase }));
    }, ms);
    timer.unref?.();
    try {
      const value = await action();
      this.checkOwner();
      return value;
    } finally {
      clearTimeout(timer);
    }
  }

  async prepare(images) {
    this.bind(this.owner);
    if (needsLargeImageSlot(images)) await this.timed('slot', () => this.guard.acquire());
    this.checkOwner();
  }

  read(images, reader, signal) {
    this.checkOwner();
    return this.timed('read', () => readTurnImages(images, reader, signal, this.guard));
  }

  beforePrompt() {
    this.checkOwner();
    this.endAttempt();
  }

  endAttempt() {
    this.owner?.epoch.removeEventListener('abort', this.onSwitch);
  }

  close() {
    this.endAttempt();
    this.guard.release();
  }
}
