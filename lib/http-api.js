import {
  isOpenAcpVersion,
  locateAgyBinary,
  manualCliBinaryPath,
  probeAgyVersion,
} from './agy-binary.js';
import { createRouteRegistrar } from './api/router.js';
import { PLUGIN_VERSION } from './core/version.js';
import { registerAccountRoutes } from './api/routes/accounts.js';
import { registerAuthRoutes } from './api/routes/auth.js';
import { registerCliRoutes } from './api/routes/cli.js';
import { registerQuotaRoutes } from './api/routes/quota.js';
import { registerSettingsRoutes } from './api/routes/settings.js';
import { registerStatusRoutes } from './api/routes/status.js';
import { registerUsageRoutes } from './api/routes/usage.js';
import { clearQuotaSandbox, queryAgyQuota } from './quota.js';
import { AccountCoordinator } from './services/account-coordinator.js';
import { QuotaService } from './services/quota/quota-service.js';

/**
 * 构建 Antigravity ACP 完整状态快照（供设置页 UI 渲染）。
 * @param {import('./acp-client.js').AntigravitySessionManager} manager
 * @param {import('./llm-adapter.js').AntigravityLlmAdapter} adapter
 * @param {{ refreshModels?: boolean, skipModelProbe?: boolean, accountStore?: any, agyFastBridge?: any, quota?: any }} [options]
 */
export async function buildStatusSnapshot(
  manager,
  adapter,
  {
    refreshModels = false,
    skipModelProbe = false,
    accountStore,
    agyFastBridge,
    quota = null,
    getQuota,
    quotaRefreshing,
    getQuotaRefreshing,
  } = {},
) {
  // 在首个 await 之前锁定入口账号身份，确保版本探测或模型探测期间发生切号时都能被捕获
  const profileAtStart = manager.profileDir;
  let found;
  let binaryError = '';
  try {
    found = locateAgyBinary(manager.config.binaryPath);
  } catch (err) {
    found = undefined;
    binaryError = err?.message || String(err);
  }

  const version = found ? await probeAgyVersion(found.executablePath) : undefined;
  const compatible = Boolean(found && version && isOpenAcpVersion(version));
  const versionStatus = !found ? 'missing' : !version ? 'unknown' : compatible ? 'compatible' : 'unsupported';
  const profileBeforeModelProbe = manager.profileDir;
  let loginState = manager.getLoginState();
  const persistedAuth =
    accountStore && typeof accountStore.getAuthMeta === 'function'
      ? accountStore.getAuthMeta()
      : { authenticated: false, tierName: '' };

  let models = [];
  let authenticated =
    loginState.authenticated === true ||
    (accountStore?.isAuthVerified?.() === true && persistedAuth.authenticated === true);
  let probeError = loginState.error || binaryError || '';

  if (skipModelProbe) {
    const cached = Array.isArray(adapter?.cachedModels) ? adapter.cachedModels : [];
    const realModels = cached.filter((m) => m?.id && m.id !== 'default');
    if (realModels.length > 0) {
      models = realModels.map((m) => ({
        id: m.id,
        name: m.name,
        efforts: (m.reasoning?.efforts ?? []).map((e) => ({ id: e.id, name: e.name })),
      }));
      authenticated = loginState.authenticated === true || accountStore?.isAuthVerified?.() === true || !accountStore;
      probeError = '';
    }
  } else if (compatible && !loginState.inProgress) {
    try {
      const list = refreshModels
        ? await adapter.refreshModels()
        : await adapter.listModels('antigravity-acp');
      // 若在探测 await 期间切换了账号，丢弃旧账号探测结果并回退到当前新账号缓存，避免新旧账号字段混装
      if (manager.profileDir !== profileBeforeModelProbe) {
        const currentCached = Array.isArray(adapter?.cachedModels) ? adapter.cachedModels : [];
        const realCurrent = currentCached.filter((m) => m?.id && m.id !== 'default');
        models = realCurrent.map((m) => ({
          id: m.id,
          name: m.name,
          efforts: (m.reasoning?.efforts ?? []).map((e) => ({ id: e.id, name: e.name })),
        }));
        authenticated =
          manager.getLoginState().authenticated === true ||
          accountStore?.isAuthVerified?.() === true ||
          (!accountStore && realCurrent.length > 0);
        probeError = manager.getLoginState().error || '';
      } else {
        // 若不是占位 fallback 模型，说明已通过官方认证并拉取到真实模型
        const realModels = list.filter((m) => m.id !== 'default');
        if (realModels.length > 0) {
          models = realModels.map((m) => ({
            id: m.id,
            name: m.name,
            efforts: (m.reasoning?.efforts ?? []).map((e) => ({ id: e.id, name: e.name })),
          }));
          authenticated =
            manager.getLoginState().authenticated === true ||
            accountStore?.isAuthVerified?.() === true ||
            !accountStore;
          probeError = '';
        }
      }
    } catch (err) {
      if (manager.profileDir === profileBeforeModelProbe) {
        probeError = err?.message || String(err);
      } else {
        probeError = manager.getLoginState().error || '';
      }
    }
  }
  loginState = manager.getLoginState();

  const runtime =
    typeof manager.getRuntimeStats === 'function'
      ? manager.getRuntimeStats()
      : { streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0, tierName: '' };

  const accountList =
    accountStore && typeof accountStore.list === 'function'
      ? accountStore.list()
      : {
          activeAccountId: 'default',
          accounts: [{ id: 'default', label: '主账号', profileDir: manager.profileDir }],
        };

  const agyFast =
    agyFastBridge && typeof agyFastBridge.getStatus === 'function'
      ? agyFastBridge.getStatus()
      : { available: false, enabled: false, running: false, source: '', version: '', callCount: 0 };

  const usage =
    accountStore && typeof accountStore.getUsage === 'function'
      ? accountStore.getUsage()
      : undefined;

  const settings =
    accountStore && typeof accountStore.getSettings === 'function'
      ? accountStore.getSettings()
      : { agyFastEnabled: true, autoFailoverEnabled: false };
  const currentAuthMeta = accountStore?.getAuthMeta?.() || persistedAuth;
  if (typeof accountStore?.getAuthMeta === 'function') {
    authenticated =
      currentAuthMeta.authenticated === true &&
      (manager.getLoginState().authenticated === true || accountStore.isAuthVerified?.() === true);
  }
  const verificationPending =
    currentAuthMeta.authenticated === true &&
    !authenticated &&
    accountStore?.isAuthVerified?.() !== true;
  const authRevoked = accountStore?.getActive?.()?.authMeta?.authenticated === false;
  // 所有 await 结束后再按最终账号采样额度与刷新态，彻底避免版本/模型探测窗口切号导致跨账号字段混装
  const effectiveQuota =
    typeof getQuota === 'function'
      ? getQuota()
      : manager.profileDir !== profileAtStart
        ? null
        : quota;
  const effectiveQuotaRefreshing =
    typeof getQuotaRefreshing === 'function'
      ? getQuotaRefreshing()
      : manager.profileDir !== profileAtStart
        ? undefined
        : quotaRefreshing;

  return {
    ok: true,
    version: PLUGIN_VERSION,
    catalogIssue: models.length === 0 && compatible ? adapter?.catalogIssue : undefined,
    recentUsage: adapter?.usageJournal?.list(accountList.activeAccountId)?.slice(0, 8) ?? [],
    cli: {
      available: Boolean(found),
      compatible,
      versionStatus,
      executablePath: found?.executablePath || '',
      manualBinPath: manualCliBinaryPath(),
      source: found?.source || '',
      version: version || '',
    },
    profileDir: manager.profileDir,
    activeAccountId: accountList.activeAccountId,
    accounts: accountList.accounts,
    settings,
    persistence: accountStore?.getPersistenceStatus?.() || { durable: true, error: '' },
    pendingCleanupCount: accountStore?.state?.pendingDeletions?.length || 0,
    agyFast,
    usage,
    quota: authRevoked ? null : effectiveQuota,
    ...(typeof effectiveQuotaRefreshing === 'boolean' ? { quotaRefreshing: effectiveQuotaRefreshing } : {}),
    authRevoked,
    auth: {
      authenticated,
      verificationPending,
      inProgress: loginState.inProgress,
      authorizationUrl: loginState.authorizationUrl || '',
      message: loginState.message || '',
      error: probeError,
      tierName: runtime.tierName || currentAuthMeta.tierName || '',
    },
    runtime: {
      nodeVersion: process.versions.node,
      streamClientAlive: runtime.streamClientAlive,
      warmSessions: runtime.warmSessions,
      cacheHits: runtime.cacheHits,
      cacheMisses: runtime.cacheMisses,
    },
    models,
  };
}

/**
 * 注册供 DSH 设置页前端调用的受认证 HTTP 接口（薄装配门面：委托 QuotaService 与各领域路由模块）。
 * @param {any} ctx
 * @param {import('./acp-client.js').AntigravitySessionManager} manager
 * @param {import('./llm-adapter.js').AntigravityLlmAdapter} adapter
 * @param {() => void} [notifyAdapterUpdated]
 * @param {import('./accounts.js').AntigravityAccountStore} [accountStore]
 * @param {import('./agy-fast-bridge.js').AgyFastBridge} [agyFastBridge]
 */
export function registerAntigravityHttpApi(
  ctx,
  manager,
  adapter,
  notifyAdapterUpdated = () => {},
  accountStore,
  agyFastBridge,
  {
    quotaFetcher = queryAgyQuota,
    quotaSandboxCleaner = clearQuotaSandbox,
    quotaCacheRoot,
    failoverState,
    usageQuotaCooldownMs = 30_000,
    quotaService: providedQuotaService,
    accountCoordinator: providedAccountCoordinator,
    container,
  } = {},
) {
  const fetchReg = ctx.connection?.fetch;
  if (!fetchReg || typeof fetchReg.register !== 'function') return;

  let localDisposed = false;
  const isDisposed = () => localDisposed || Boolean(container?.isDisposed?.());
  const scheduleMicrotask = (fn) => {
    if (container && typeof container.scheduleMicrotask === 'function') {
      container.scheduleMicrotask(fn);
      return;
    }
    if (isDisposed()) return;
    queueMicrotask(() => {
      if (isDisposed()) return;
      fn();
    });
  };

  const ownsQuotaService = !providedQuotaService;
  const quotaService =
    providedQuotaService ||
    new QuotaService({
      manager,
      accountStore,
      quotaFetcher,
      quotaSandboxCleaner,
      quotaCacheRoot,
      usageQuotaCooldownMs,
      isDisposed,
    });

  ctx.effect(
    () => () => {
      localDisposed = true;
      if (ownsQuotaService) quotaService.dispose();
    },
    'antigravity-acp: http api cleanup',
  );

  const clearFailoverBanner = () => {
    if (failoverState) failoverState.last = null;
  };

  const snapOf = (refreshModels = false, extra = {}) =>
    buildStatusSnapshot(manager, adapter, {
      refreshModels,
      accountStore,
      agyFastBridge,
      getQuota: () => {
        quotaService.hydrateFromDisk(manager?.profileDir);
        return quotaService.getCachedQuota();
      },
      getQuotaRefreshing: () => quotaService.isRefreshing(manager?.profileDir),
      ...extra,
    });

  /** 切号后若目标账号已登录但尚未缓存模型，则在后台静默预连并拉取模型与额度，绝不阻塞 HTTP 响应 */
  const warmAccountInBackground = () => {
    if (isDisposed()) return;
    quotaService.hydrateFromDisk(manager?.profileDir);
    const authMeta = accountStore?.getAuthMeta?.();
    if (!authMeta?.authenticated) return;
    const hasModels =
      Array.isArray(adapter?.cachedModels) &&
      adapter.cachedModels.some((m) => m?.id && m.id !== 'default');
    scheduleMicrotask(() => {
      if (!hasModels) {
        adapter
          .listModels('antigravity-acp')
          .then((list) => {
            if (!isDisposed() && Array.isArray(list) && list.length > 0) notifyAdapterUpdated();
          })
          .catch(() => {});
      } else if (!manager.getRuntimeStats?.().streamClientAlive) {
        manager.ensureStreamClient?.().catch(() => {});
      }
      quotaService.refreshInBackground();
    });
  };

  // 插件注册 HTTP API 时立即恢复磁盘缓存；若已登录则在后台静默预热一次最新额度
  quotaService.hydrateFromDisk(manager?.profileDir);
  if (accountStore?.getAuthMeta?.()?.authenticated) {
    scheduleMicrotask(() => {
      quotaService.refreshInBackground();
    });
  }

  const accountCoordinator =
    providedAccountCoordinator ||
    new AccountCoordinator({
      accountStore,
      manager,
      adapter,
      quotaService,
      failoverState,
      events: container?.events,
      notifyAdapterUpdated,
      warmAccountInBackground,
    });
  accountCoordinator.setWarmHandler(warmAccountInBackground);

  const router = createRouteRegistrar(ctx, fetchReg);
  const routeDeps = {
    manager,
    adapter,
    accountStore,
    agyFastBridge,
    quotaService,
    accountCoordinator,
    failoverState,
    clearFailoverBanner,
    warmAccountInBackground,
    snapOf,
    notifyAdapterUpdated,
  };

  registerStatusRoutes(router, routeDeps);
  registerAuthRoutes(router, routeDeps);
  registerAccountRoutes(router, routeDeps);
  registerCliRoutes(router, routeDeps);
  registerSettingsRoutes(router, routeDeps);
  registerUsageRoutes(router, routeDeps);
  registerQuotaRoutes(router, routeDeps);

  return {
    quotaService,
    accountCoordinator,
    onUsageRecorded: (profileDir) => quotaService.onUsageRecorded(profileDir),
    onAccountSwitched: () => {
      quotaService.clearCache(true);
      warmAccountInBackground();
    },
  };
}
