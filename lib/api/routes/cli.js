import { randomUUID } from 'node:crypto';
import { installOfficialAgyCli, invalidateAgyBinaryCache, locateAgyBinary } from '../../agy-binary.js';
import { json } from '../router.js';

export function registerCliRoutes(router, deps) {
  const { manager, adapter, quotaService, snapOf, notifyAdapterUpdated } = deps;
  let installInflight = false;
  let restartRequired = false;
  const initialProgress = () => ({
    operationId: '', running: false, phase: 'idle',
    downloadedBytes: 0, totalBytes: null, percent: null,
    version: '', executablePath: '', restartRequired, error: '',
    startedAt: '', updatedAt: '',
  });
  let progress = initialProgress();
  const report = (patch) => {
    progress = { ...progress, ...patch, restartRequired, updatedAt: new Date().toISOString() };
  };

  router.register({
    path: '/api/antigravity-acp/cli/install',
    methods: ['POST'],
    label: 'antigravity-acp: http cli install',
    handler: async (request) => {
      if (installInflight) {
        return json({ ok: false, error: 'Antigravity CLI 正在安装中，请勿重复操作。', progress }, 409);
      }
      installInflight = true;
      progress = { ...initialProgress(), operationId: randomUUID(), running: true, phase: 'manifest', startedAt: new Date().toISOString() };
      report({});
      let releaseGlobalBarrier = () => {};
      let releaseBinaryInstall = () => {};
      try {
        // 更新当前实际使用的 CLI，保持显式配置、环境变量和原安装目录一致。
        // 尚未安装时，安装器才使用默认托管 bin/。
        const executablePath = manager.config?.binaryPath?.trim()
          || process.env.DSH_ANTIGRAVITY_BINARY?.trim()
          || locateAgyBinary()?.executablePath;
        let switchPrepared = false;
        const prepareCliSwitch = async () => {
          if (switchPrepared) return;
          report({ phase: 'stopping', percent: null });
          releaseBinaryInstall = manager.beginBinaryInstall?.() || (() => {});
          if (typeof quotaService.acquireGlobalBarrier === 'function') {
            releaseGlobalBarrier = await quotaService.acquireGlobalBarrier();
          }
          if (typeof manager.resetAllClientsAsync === 'function') {
            // 由异步 reset 捕获并等待登录进程退出，不能先 cancelLogin 丢失句柄。
            await manager.resetAllClientsAsync();
          } else {
            manager.cancelLogin?.();
            if (manager.resetAllClients) manager.resetAllClients();
            else manager.resetStreamClient();
          }
          switchPrepared = true;
        };
        const installed = await installOfficialAgyCli({
          executablePath,
          signal: request.signal,
          beforeReplace: prepareCliSwitch,
          onProgress: report,
        });
        // 同 SHA-512 的文件无需替换，但旧连接仍可能运行之前加载的进程。
        await prepareCliSwitch();
        report({ phase: 'finalizing', percent: null });
        manager.config ??= {};
        manager.config.binaryPath = installed.executablePath;
        invalidateAgyBinaryCache();
        quotaService.clearCache();
        adapter.clearModels(true);
        // 先更新路径和清理缓存，再放行新连接，避免并发请求抢先重建旧版本。
        releaseGlobalBarrier();
        releaseGlobalBarrier = () => {};
        releaseBinaryInstall();
        releaseBinaryInstall = () => {};
        notifyAdapterUpdated?.();
        // 安装结果不等待模型联网探测，避免文件已更新却因认证/模型请求耗时显示超时。
        const snap = await snapOf(false, { skipModelProbe: true });
        restartRequired = true;
        report({ phase: 'completed', running: false, percent: 100, error: '' });
        return json({ ...snap, installed, restartRequired: true, progress });
      } catch (error) {
        report({
          phase: request.signal?.aborted ? 'cancelled' : 'failed',
          running: false, percent: null,
          error: error?.message || String(error),
        });
        throw error;
      } finally {
        releaseGlobalBarrier();
        releaseBinaryInstall();
        installInflight = false;
      }
    },
  });

  router.register({
    path: '/api/antigravity-acp/cli/install/progress',
    methods: ['GET'],
    label: 'antigravity-acp: http cli install progress',
    handler: async () => json({ ok: true, progress }),
  });
}
