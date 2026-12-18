import { invalidateAgyBinaryCache } from '../../agy-binary.js';
import { json, readJsonBody } from '../router.js';

export function registerAuthRoutes(router, deps) {
  const { manager, adapter, quotaService, clearFailoverBanner, snapOf, notifyAdapterUpdated } = deps;

  router.register({
    path: '/api/antigravity-acp/login',
    methods: ['POST'],
    label: 'antigravity-acp: http login',
    handler: async () => {
      const loginProfile = manager.profileDir;
      const loginResult = await manager.startLogin();
      if (loginResult.authenticated === true) {
        quotaService.bumpQuotaGen?.(loginProfile);
        try { quotaService.cleanupSandbox?.(loginProfile); } catch { /* login remains valid */ }
        if (manager.profileDir === loginProfile) quotaService.clearCache?.();
      }
      const snapshot = await snapOf(loginResult.authenticated === true);
      if (snapshot.auth.authenticated) notifyAdapterUpdated();
      return json({ ...snapshot, loginResult });
    },
  });

  router.register({
    path: '/api/antigravity-acp/submit-code',
    methods: ['POST'],
    label: 'antigravity-acp: http submit-code',
    handler: async (request) => {
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
      const loginProfile = manager.profileDir;
      try {
        await manager.submitLoginCode(parsed.body?.code);
        // 重新登录可能换绑新 Google 账号：递增代数并清理旧沙箱磁盘快照，防止回显旧账号额度；且仅在未切号时清当前内存缓存
        quotaService.bumpQuotaGen?.(loginProfile);
        try {
          quotaService.cleanupSandbox?.(loginProfile);
        } catch {
          // 沙箱清理失败不阻断登录成功流程
        }
        if (manager.profileDir === loginProfile) {
          quotaService.clearCache();
        }
        const snap = await snapOf(true);
        notifyAdapterUpdated();
        return json(snap);
      } catch (error) {
        return json({ ok: false, error: error?.message || String(error) }, 400);
      }
    },
  });

  router.register({
    path: '/api/antigravity-acp/cancel-login',
    methods: ['POST'],
    label: 'antigravity-acp: http cancel-login',
    handler: async () => {
      manager.cancelLogin();
      return json(await snapOf(false));
    },
  });

  router.register({
    path: '/api/antigravity-acp/refresh',
    methods: ['POST'],
    label: 'antigravity-acp: http refresh',
    handler: async (request) => {
      const parsed = await readJsonBody(request, { optional: true });
      if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
      invalidateAgyBinaryCache();
      const cliOnly = parsed.body?.cliOnly === true;
      const snap = await snapOf(!cliOnly, cliOnly ? { skipModelProbe: true } : {});
      if (!cliOnly) notifyAdapterUpdated();
      return json(snap);
    },
  });

  router.register({
    path: '/api/antigravity-acp/logout',
    methods: ['POST'],
    label: 'antigravity-acp: http logout',
    handler: async () => {
      const logoutProfile = manager.profileDir;
      const logoutId = deps.accountStore?.getActive?.()?.id;
      adapter.invalidatePendingImages?.();
      let releaseQuotaBarrier = () => {};
      if (typeof quotaService.acquireProfileBarrier === 'function') {
        releaseQuotaBarrier = await quotaService.acquireProfileBarrier(logoutProfile);
      } else {
        quotaService.bumpQuotaGen(logoutProfile);
      }
      let cleanupError;
      try {
        clearFailoverBanner();
        await manager.logout();
        adapter.usageJournal?.clear(logoutId);
        if (manager.profileDir === logoutProfile) adapter.invalidatePendingImages?.();
        // 二次递增代数，确保登出完成前任何边沿任务均无法写回
        quotaService.bumpQuotaGen(logoutProfile);
        try {
          quotaService.cleanupSandbox(logoutProfile);
        } catch (error) {
          cleanupError = error;
        }
        if (manager.profileDir === logoutProfile) {
          quotaService.clearCache();
          adapter.clearModels();
        } else {
          adapter.invalidateProfileModels?.(logoutProfile);
        }
        notifyAdapterUpdated();
      } finally {
        releaseQuotaBarrier();
      }
      if (cleanupError) throw cleanupError;
      return json(await snapOf(false));
    },
  });

  router.register({
    path: '/api/antigravity-acp/reset',
    methods: ['POST'],
    label: 'antigravity-acp: http reset',
    handler: async () => {
      adapter.resetConnections();
      return json(await snapOf(false, { skipModelProbe: true }));
    },
  });
}
