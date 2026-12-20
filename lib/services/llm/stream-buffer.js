// 单个 ACP 请求的单消费者环形队列。连续生产、消费交错时也只保留固定数量槽位。
const MAX_ITEMS = 1024;
const MAX_CHARS = 1024 * 1024;

export class StreamBuffer {
  #items = [];
  #head = 0;
  #chars = 0;
  #waiter;
  size = 0;
  done = false;
  error;

  constructor(onPressure) {
    this.onPressure = onPressure;
  }

  #wake() {
    const wake = this.#waiter;
    this.#waiter = undefined;
    wake?.();
  }

  wait() {
    if (this.done || this.size) return Promise.resolve();
    return new Promise(resolve => { this.#waiter = resolve; });
  }

  push(item) {
    if (this.done) return false;
    const chars = item.text?.length ?? 0;
    if (this.size >= MAX_ITEMS || this.#chars + chars > MAX_CHARS) {
      const error = Object.assign(new Error('Antigravity ACP 流式输出积压超过有界队列上限，已取消本轮请求。'),
        { code: 'ACP_BACKPRESSURE' });
      this.cancel(error);
      this.onPressure(error);
      return false;
    }
    this.#items[(this.#head + this.size) % MAX_ITEMS] = item;
    this.size++;
    this.#chars += chars;
    this.#wake();
    return true;
  }

  shift() {
    if (!this.size) return undefined;
    const next = this.#items[this.#head];
    this.#items[this.#head] = undefined;
    this.#head = (this.#head + 1) % MAX_ITEMS;
    this.size--;
    this.#chars -= next.text?.length ?? 0;
    return next;
  }

  finish(error) {
    this.error ??= error;
    this.done = true;
    this.#wake();
  }

  cancel(error) {
    this.#items.length = 0;
    this.size = this.#chars = 0;
    this.finish(error);
  }
}
