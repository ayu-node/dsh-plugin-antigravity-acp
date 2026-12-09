/**
 * 轻量级领域事件总线：解耦账号、认证、用量、额度、故障转移与 UI/HTTP 层之间的交叉依赖。
 */
export const EVENTS = Object.freeze({
  ACCOUNT_SWITCHED: 'account:switched',
  AUTH_CHANGED: 'auth:changed',
  USAGE_RECORDED: 'usage:recorded',
  ADAPTER_UPDATED: 'adapter:updated',
});

export class EventBus {
  /**
   * @param {{ onError?: (event: string, error: unknown) => void }} [options]
   */
  constructor(options = {}) {
    /** @type {Map<string, Set<(payload: any) => void>>} */
    this._listeners = new Map();
    this._onError = typeof options.onError === 'function' ? options.onError : undefined;
  }

  /**
   * 订阅指定事件，返回取消订阅函数。
   * @param {string} event
   * @param {(payload: any) => void} handler
   * @returns {() => void}
   */
  on(event, handler) {
    if (!event || typeof handler !== 'function') return () => {};
    let bucket = this._listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      this._listeners.set(event, bucket);
    }
    bucket.add(handler);
    return () => this.off(event, handler);
  }

  /**
   * 仅订阅一次指定事件。
   * @param {string} event
   * @param {(payload: any) => void} handler
   * @returns {() => void}
   */
  once(event, handler) {
    if (!event || typeof handler !== 'function') return () => {};
    const wrapped = (payload) => {
      this.off(event, wrapped);
      handler(payload);
    };
    return this.on(event, wrapped);
  }

  /**
   * 取消订阅指定事件。
   * @param {string} event
   * @param {(payload: any) => void} handler
   */
  off(event, handler) {
    const bucket = this._listeners.get(event);
    if (!bucket) return;
    bucket.delete(handler);
    if (bucket.size === 0) {
      this._listeners.delete(event);
    }
  }

  /**
   * 同步派发事件；单个监听器的异常被隔离，不影响其他订阅者。
   * @param {string} event
   * @param {any} [payload]
   */
  emit(event, payload) {
    const bucket = this._listeners.get(event);
    if (!bucket || bucket.size === 0) return;
    for (const handler of Array.from(bucket)) {
      try {
        handler(payload);
      } catch (error) {
        if (this._onError) {
          try {
            this._onError(event, error);
          } catch {
            // ignore error handler failure
          }
        }
      }
    }
  }

  /**
   * 查询指定事件的订阅者数量（便于测试与诊断）。
   * @param {string} [event]
   */
  listenerCount(event) {
    if (event) return this._listeners.get(event)?.size ?? 0;
    let total = 0;
    for (const bucket of this._listeners.values()) total += bucket.size;
    return total;
  }

  clear() {
    this._listeners.clear();
  }
}
