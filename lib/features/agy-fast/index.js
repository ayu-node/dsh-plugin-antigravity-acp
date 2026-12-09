import { AgyFastBridge } from '../../agy-fast-bridge.js';
import { AGY_FAST_ROUTING_PROMPT, registerAgyFastTools } from '../../agy-fast-tools.js';

/**
 * 标准 Feature 模块示例：agy-fast 批量加速工具集。
 * 统一封装桥接实例创建、DSH tools 注册、systemPrompt 路由提示注入、后台静默预热与生命周期清理。
 */
export const agyFastFeature = {
  id: 'agy-fast',
  setup(app, ctx, config = {}) {
    const accountStore = app.get('accountStore');
    const bridge = app.register(
      'agyFastBridge',
      new AgyFastBridge({
        serverPath: config.agyFastServerPath,
        enabled: accountStore?.getSettings?.().agyFastEnabled ?? true,
      }),
    );

    ctx.inject(['tools'], (toolsCtx) => {
      registerAgyFastTools(toolsCtx, bridge);
    });

    ctx.inject(['systemPrompt'], (promptCtx) => {
      promptCtx.systemPrompt.section({
        name: 'antigravity-acp:agy-fast',
        order: 119,
        text: () => (bridge.enabled && bridge.getStatus().available ? AGY_FAST_ROUTING_PROMPT : ''),
      });
    });

    if (bridge.enabled && bridge.getStatus().available) {
      app.scheduleMicrotask(() => {
        bridge.ensureStarted().catch(() => {
          // 静默忽略 agy-fast 预热失败
        });
      });
    }

    return () => bridge.dispose();
  },
};
