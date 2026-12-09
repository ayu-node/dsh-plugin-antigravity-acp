import { EventBus } from './event-bus.js';

/**
 * 插件级应用容器：
 * - 统一管理领域事件总线、服务注册表与 LIFO 资源销毁栈
 * - 提供受 disposed 守卫保护的微任务调度，彻底杜绝卸载后幽灵后台任务
 */
export class AppContainer {
  constructor(options = {}) {
    this.events = options.events instanceof EventBus ? options.events : new EventBus();
    this._services = new Map();
    /** @type {Array<() => void>} */
    this._disposers = [];
    this._disposed = false;
  }

  get disposed() {
    return this._disposed;
  }

  isDisposed() {
    return this._disposed;
  }

  /**
   * 注册服务实例（支持链式调用）。
   * @template T
   * @param {string} name
   * @param {T} service
   * @returns {T}
   */
  register(name, service) {
    this._services.set(name, service);
    return service;
  }

  /**
   * 获取已注册的服务实例。
   * @param {string} name
   */
  get(name) {
    return this._services.get(name);
  }

  /**
   * 登记销毁钩子（按后进先出 LIFO 顺序执行）。
   * @param {() => void} fn
   */
  onDispose(fn) {
    if (typeof fn !== 'function') return () => {};
    if (this._disposed) {
      try {
        fn();
      } catch {
        // ignore
      }
      return () => {};
    }
    this._disposers.push(fn);
    return () => {
      const idx = this._disposers.indexOf(fn);
      if (idx >= 0) this._disposers.splice(idx, 1);
    };
  }

  /**
   * 受生命周期保护的微任务调度：容器已销毁时静默跳过。
   * @param {() => void} fn
   */
  scheduleMicrotask(fn) {
    if (this._disposed || typeof fn !== 'function') return;
    queueMicrotask(() => {
      if (this._disposed) return;
      fn();
    });
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const stack = this._disposers.splice(0, this._disposers.length).reverse();
    for (const fn of stack) {
      try {
        fn();
      } catch {
        // 单个服务销毁失败不得阻断后续资源清理
      }
    }
    this.events.clear();
    this._services.clear();
  }
}
