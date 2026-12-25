import { AntigravityAccountStore } from './accounts.js';
import { AntigravitySessionManager } from './acp-client.js';
import { AppContainer } from './core/container.js';
import { EVENTS } from './core/event-bus.js';
import { agyFastFeature } from './features/agy-fast/index.js';
import { loadFeatures } from './features/registry.js';
import { registerAntigravityHttpApi } from './http-api.js';
import { ANTIGRAVITY_PROVIDER_ID, AntigravityLlmAdapter } from './llm-adapter.js';
import { AccountCoordinator } from './services/account-coordinator.js';
import { QuotaService } from './services/quota/quota-service.js';

export const name = 'antigravity-acp';
export const inject = [];

/**
 * 纯图形化 DSH 插件入口（零命令）：
 * 1. 注册 Antigravity 为 DSH 原生模型下拉框供应商（支持模型、Thinking Level、多模态看图、多轮缓存与复杂编排）
 * 2. 集成 agy-fast 批量加速工具（batch_search / apply_edits / quick_outline / read_slices / run_checks）
 * 3. 注册受认证 HTTP 接口供“设置 -> Antigravity ACP”图形界面多账号管理、官方 CLI 一键安装与 agy-fast 开关
 */
export function apply(ctx, config = {}) {
  const app = new AppContainer();
  const { events } = app;
  // 尽早注册统一清理钩子，并用 try/catch 兜底初始化中途抛错，避免泄漏定时器与部分状态
  ctx.effect(() => () => {
    app.dispose();
  }, 'antigravity-acp: process cleanup');

  try {
  const accountStore = app.register(
    'accountStore',
    new AntigravityAccountStore({
      defaultProfileDir: config.profileDir,
    }),
  );
  const stopPendingCleanup = accountStore.startPendingCleanup();
  app.onDispose(() => accountStore.dispose());
  app.onDispose(stopPendingCleanup);

  const activeAccount = accountStore.getActive();
  const accountIdByProfile = (profileDir) => {
    if (!profileDir) return undefined;
    return accountStore.list().accounts.find((a) => a.profileDir === profileDir)?.id;
  };

  const manager = app.register(
    'manager',
    new AntigravitySessionManager({
      binaryPath: config.binaryPath,
      profileDir: activeAccount.profileDir,
      authMethod: config.authMethod ?? 'oauth-personal',
      defaultTimeoutMs: config.defaultTimeoutMs,
      allowWrite: false,
      onUsage: (usage, profileDir, cacheReadKnown) => {
        if (profileDir) {
          const accId = accountIdByProfile(profileDir);
          if (!accId) return; // 该账号已被删除，丢弃迟到用量，绝不回退错记到当前激活账号
          accountStore.recordUsage(usage, accId, undefined, cacheReadKnown);
          events.emit(EVENTS.USAGE_RECORDED, { usage, accountId: accId, profileDir });
          return;
        }
        accountStore.recordUsage(usage, undefined, undefined, cacheReadKnown);
        events.emit(EVENTS.USAGE_RECORDED, {
          usage,
          accountId: accountStore.getActive()?.id,
          profileDir: accountStore.getActive()?.profileDir,
        });
      },
      onAuthMetaChange: (meta, profileDir) => {
        if (profileDir) {
          const accId = accountIdByProfile(profileDir);
          if (!accId) return;
          accountStore.setAuthMeta(meta, accId);
          events.emit(EVENTS.AUTH_CHANGED, { meta, accountId: accId, profileDir });
          return;
        }
        accountStore.setAuthMeta(meta);
        events.emit(EVENTS.AUTH_CHANGED, {
          meta,
          accountId: accountStore.getActive()?.id,
          profileDir: accountStore.getActive()?.profileDir,
        });
      },
    }),
  );
  app.onDispose(() => manager.dispose());

  const quotaService = app.register(
    'quotaService',
    new QuotaService({
      manager,
      accountStore,
      isDisposed: () => app.isDisposed(),
    }),
  );
  app.onDispose(() => quotaService.dispose());
  manager.onLoginSuccess = (profileDir) => {
    quotaService.bumpQuotaGen(profileDir);
    try { quotaService.cleanupSandbox(profileDir); } catch { /* login remains valid */ }
    if (manager.profileDir === profileDir) quotaService.clearCache();
  };

  // 领域事件解耦：用量入账自动触发节流额度校准
  events.on(EVENTS.USAGE_RECORDED, ({ profileDir } = {}) => {
    quotaService.onUsageRecorded(profileDir);
  });

  let adapterHandle;
  const notifyAdapterUpdated = () => {
    try {
      adapterHandle?.replace?.([ANTIGRAVITY_PROVIDER_ID]);
    } catch {
      // ignore if disposed
    }
  };
  events.on(EVENTS.ADAPTER_UPDATED, notifyAdapterUpdated);

  const failoverState = { last: null };
  /** @type {AccountCoordinator | undefined} */
  let accountCoordinator;

  const adapter = app.register(
    'adapter',
    new AntigravityLlmAdapter(manager, {
      accountStore,
      isAccountRemoving: (accountId) => accountCoordinator?.isRemoving?.(accountId) === true,
      onCatalogRefreshed: () => events.emit(EVENTS.ADAPTER_UPDATED),
      onAuthInvalidated: ({ accountId, profileDir } = {}) => {
        events.emit(EVENTS.AUTH_CHANGED, {
          meta: { authenticated: false, tierName: '' },
          accountId,
          profileDir,
        });
      },
      onAutoFailover: (nextAccount, { fromAccount } = {}) => {
        accountCoordinator.switchAccount(nextAccount.id, {
          reason: 'auto-failover',
          fromAccount,
          failoverMeta: {
            fromId: fromAccount?.id || '',
            fromLabel: fromAccount?.label || '原账号',
            toId: nextAccount.id,
            toLabel: nextAccount.label || nextAccount.id,
            at: new Date().toISOString(),
          },
        });
      },
    }),
  );
  app.onDispose(() => adapter.dispose());

  accountCoordinator = app.register(
    'accountCoordinator',
    new AccountCoordinator({
      accountStore,
      manager,
      adapter,
      quotaService,
      failoverState,
      events,
      notifyAdapterUpdated: () => events.emit(EVENTS.ADAPTER_UPDATED),
    }),
  );

  // 领域事件解耦：认证失效时立即清除对应账号的内存模型缓存并通知宿主更新模型下拉框
  events.on(EVENTS.AUTH_CHANGED, ({ meta, profileDir } = {}) => {
    if (meta?.authenticated === false) {
      adapter.invalidateProfileModels(profileDir);
      events.emit(EVENTS.ADAPTER_UPDATED);
    }
  });

  // 装载可插拔功能模块（后续新增独立能力只需在此数组追加 Feature）
  loadFeatures([agyFastFeature], app, ctx, config);
  const agyFastBridge = app.get('agyFastBridge');

  ctx.inject(['llm'], (llmCtx) => {
    if (typeof llmCtx.llm?.registerAdapter === 'function') {
      adapterHandle = llmCtx.llm.registerAdapter([ANTIGRAVITY_PROVIDER_ID], adapter);
    }
  });

  ctx.inject(['attachments'], (attCtx) => {
    if (typeof attCtx.attachments?.readImage === 'function') {
      adapter.setImageReader(async (block, signal) => {
        if (!block?.attachment) return undefined;
        const result = await attCtx.attachments.readImage(block.attachment, signal);
        if (!result?.data) return undefined;
        return {
          data: result.data,
          mimeType: result.ref?.mediaType || 'image/png',
        };
      });
    }
  });

  ctx.inject(['connection'], (connCtx) => {
    registerAntigravityHttpApi(
      connCtx,
      manager,
      adapter,
      notifyAdapterUpdated,
      accountStore,
      agyFastBridge,
      { failoverState, quotaService, accountCoordinator, container: app },
    );
  });

  // 插件加载完成后立即在后台静默预连 agy.exe（非阻塞、零 Token 消耗），消除重启后的首轮等待
  const shouldPreconnectAgy = accountStore.getAuthMeta().authenticated;
  if (shouldPreconnectAgy) {
    app.scheduleMicrotask(() => {
      manager.startBackgroundWarmup(() => app.isDisposed())
        .catch(() => {
          // 静默忽略后台预连失败（如断网或凭据过期），不干扰 DSH 启动
        });
    });
  }

  } catch (error) {
    app.dispose();
    throw error;
  }
}
