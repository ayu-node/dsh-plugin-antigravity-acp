import { installOfficialAgyCli, invalidateAgyBinaryCache } from '../../agy-binary.js';
import { json } from '../router.js';

export function registerCliRoutes(router, deps) {
  const { manager, adapter, quotaService, snapOf, notifyAdapterUpdated } = deps;
  let installInflight = false;

  router.register({
    path: '/api/antigravity-acp/cli/install',
    methods: ['POST'],
    label: 'antigravity-acp: http cli install',
    handler: async (request) => {
      if (installInflight) {
        return json({ ok: false, error: 'Antigravity CLI 正在安装中，请勿重复操作。' }, 409);
      }
      installInflight = true;
      let releaseGlobalBarrier = () => {};
      let releaseBinaryInstall = () => {};
      try {
        const installed = await installOfficialAgyCli({
          signal: request.signal,
          beforeReplace: async () => {
            releaseBinaryInstall = manager.beginBinaryInstall?.() || (() => {});
            if (typeof quotaService.acquireGlobalBarrier === 'function') {
              releaseGlobalBarrier = await quotaService.acquireGlobalBarrier();
            }
            manager.cancelLogin();
            if (typeof manager.resetAllClientsAsync === 'function') {
              await manager.resetAllClientsAsync();
            } else if (manager.resetAllClients) {
              manager.resetAllClients();
            } else {
              manager.resetStreamClient();
            }
          },
        });
        releaseGlobalBarrier();
        releaseGlobalBarrier = () => {};
        releaseBinaryInstall();
        releaseBinaryInstall = () => {};
        invalidateAgyBinaryCache();
        quotaService.clearCache();
        adapter.clearModels(true);
        notifyAdapterUpdated?.();
        const snap = await snapOf(false);
        return json({ ...snap, installed });
      } finally {
        releaseGlobalBarrier();
        releaseBinaryInstall();
        installInflight = false;
      }
    },
  });
}
