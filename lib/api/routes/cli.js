import { installOfficialAgyCli, invalidateAgyBinaryCache } from '../../agy-binary.js';
import { json } from '../router.js';

export function registerCliRoutes(router, deps) {
  const { manager, adapter, quotaService, snapOf } = deps;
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
      try {
        // 先阻断并等待全部在途额度查询子进程退出，再释放 ACP/登录进程，避免 Windows 替换 bin/agy.exe 报 EBUSY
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
        const installed = await installOfficialAgyCli({ signal: request.signal });
        invalidateAgyBinaryCache();
        quotaService.clearCache();
        adapter.clearModels(true);
        const snap = await snapOf(false);
        return json({ ...snap, installed });
      } finally {
        releaseGlobalBarrier();
        installInflight = false;
      }
    },
  });
}
