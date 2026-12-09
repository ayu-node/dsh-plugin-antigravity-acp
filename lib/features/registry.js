/**
 * 插件内 Feature 注册与装载器：
 * 后续新增任意功能模块（新工具集、告警、诊断、路由策略等）只需实现：
 * `{ id: string, setup(app, ctx, config) }` 并加入注册表，遵循开闭原则（OCP）。
 * 任一 Feature 初始化失败时，按逆序回滚本次已装载的全部 Feature，避免残留半初始化状态。
 */
export function loadFeatures(features, app, ctx, config = {}) {
  const loaded = [];
  /** @type {Array<{ dispose: () => void, unregister: () => void }>} */
  const rollbacks = [];
  try {
    for (const feature of features) {
      if (!feature || typeof feature.setup !== 'function') continue;
      const handle = feature.setup(app, ctx, config);
      let disposer;
      if (typeof handle === 'function') {
        disposer = handle;
      } else if (handle && typeof handle.dispose === 'function') {
        disposer = () => handle.dispose();
      }
      if (disposer) {
        const unregister = app.onDispose(disposer);
        rollbacks.push({ dispose: disposer, unregister });
      }
      loaded.push(feature.id || 'anonymous');
    }
    return loaded;
  } catch (error) {
    for (let i = rollbacks.length - 1; i >= 0; i -= 1) {
      const { dispose, unregister } = rollbacks[i];
      try {
        unregister?.();
      } catch {
        // ignore
      }
      try {
        dispose();
      } catch {
        // 单个回滚失败不得阻断其余已装载 Feature 的清理
      }
    }
    throw error;
  }
}
