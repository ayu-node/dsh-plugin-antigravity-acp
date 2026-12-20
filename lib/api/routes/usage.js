import { json } from '../router.js';

export function registerUsageRoutes(router, deps) {
  const { manager, accountStore, quotaService, failoverState } = deps;

  // 轻量只读用量接口：供底部状态栏胶囊定时刷新，不触发子进程探测
  router.register({
    path: '/api/antigravity-acp/usage',
    methods: ['GET'],
    label: 'antigravity-acp: http usage',
    handler: async () => {
      const runtime =
        typeof manager.getRuntimeStats === 'function'
          ? manager.getRuntimeStats()
          : { streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0, tierName: '' };
      const activeAccount =
        accountStore && typeof accountStore.getActive === 'function'
          ? accountStore.getActive()
          : { id: 'default', label: '主账号' };
      const usage =
        accountStore && typeof accountStore.getUsage === 'function'
          ? accountStore.getUsage()
          : undefined;
      const persistedAuth =
        accountStore && typeof accountStore.getAuthMeta === 'function'
          ? accountStore.getAuthMeta()
          : { authenticated: false, tierName: '' };
      const tierName = runtime.tierName || persistedAuth.tierName || '';
      const liveAuthenticated = Boolean(manager.getLoginState?.().authenticated);
      const authVerified = accountStore?.isAuthVerified?.() === true;
      const authenticated =
        typeof accountStore?.getAuthMeta === 'function'
          ? persistedAuth.authenticated === true && (liveAuthenticated || authVerified)
          : liveAuthenticated;
      const authVerificationPending =
        persistedAuth.authenticated === true && !authenticated && !authVerified;

      quotaService.hydrateFromDisk(manager?.profileDir);

      const listedAccounts =
        accountStore && typeof accountStore.list === 'function'
          ? accountStore.list()
          : {
              activeAccountId: activeAccount?.id || 'default',
              accounts: [
                {
                  id: activeAccount?.id || 'default',
                  label: activeAccount?.label || '主账号',
                  profileDir: manager?.profileDir,
                  authMeta: { authenticated, tierName },
                },
              ],
            };
      const accountsSummary = (listedAccounts.accounts || []).map((acc) => {
        const isActive = acc.id === (activeAccount?.id || listedAccounts.activeAccountId);
        const accQuota = quotaService.loadAccountQuota(acc.profileDir, isActive);
        return {
          id: acc.id,
          label: acc.label || acc.id,
          authenticated: isActive
            ? authenticated
            : accountStore?.isAuthVerified?.(acc.id) === true && acc?.authMeta?.authenticated === true,
          authVerificationPending: isActive
            ? authVerificationPending
            : acc?.authMeta?.authenticated === true && accountStore?.isAuthVerified?.(acc.id) !== true,
          tierName: isActive ? tierName : acc?.authMeta?.tierName || '',
          isActive,
          quota: accQuota,
        };
      });
      const autoFailoverEnabled = accountStore?.getSettings?.().autoFailoverEnabled === true;
      const activeAuthRevoked = quotaService.isAuthRevoked(manager?.profileDir);
      return json({
        ok: true,
        authenticated,
        authVerificationPending,
        accountId: activeAccount?.id || 'default',
        accountLabel: activeAccount?.label || '主账号',
        tierName,
        usage,
        recentUsage: deps.adapter?.usageJournal?.list(activeAccount?.id)?.slice(0, 8) ?? [],
        quota: activeAuthRevoked ? null : quotaService.getCachedQuota(),
        authRevoked: activeAuthRevoked,
        quotaRefreshing: quotaService.isRefreshing(manager?.profileDir),
        refreshAllProgress: quotaService.getRefreshAllProgress?.() || null,
        autoFailoverEnabled,
        lastFailover: failoverState?.last || null,
        accounts: accountsSummary,
        runtime: {
          cacheHits: runtime.cacheHits,
          cacheMisses: runtime.cacheMisses,
          warmSessions: runtime.warmSessions,
        },
      });
    },
  });

  router.register({
    path: '/api/antigravity-acp/usage/reset',
    methods: ['POST'],
    label: 'antigravity-acp: http usage reset',
    handler: async () => {
      const id = accountStore?.getActive?.()?.id;
      const usage = accountStore?.resetUsage?.();
      if (usage) deps.adapter?.usageJournal?.clear(id);
      return json({ ok: true, usage });
    },
  });
}
