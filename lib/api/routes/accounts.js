import { json, readJsonBody } from '../router.js';

export function registerAccountRoutes(router, deps) {
  const {
    manager,
    adapter,
    accountStore,
    quotaService,
    accountCoordinator,
    snapOf,
  } = deps;
  const removingAccountIds = new Set();

  router.register({
    path: '/api/antigravity-acp/accounts/add',
    methods: ['POST'],
    label: 'antigravity-acp: http accounts add',
    handler: async (request) => {
      if (!accountStore) return json({ ok: false, error: '多账号存储未初始化。' }, 500);
      const parsed = await readJsonBody(request, { optional: true });
      if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
      try {
        accountCoordinator.addAccount(parsed.body?.label);
        // 新增的空白账号天然未登录，跳过子进程登录探测实现毫秒级秒返回
        return json(await snapOf(false, { skipModelProbe: true }));
      } catch (error) {
        return json({ ok: false, error: error?.message || String(error) }, 400);
      }
    },
  });

  router.register({
    path: '/api/antigravity-acp/accounts/switch',
    methods: ['POST'],
    label: 'antigravity-acp: http accounts switch',
    handler: async (request) => {
      if (!accountStore) return json({ ok: false, error: '多账号存储未初始化。' }, 500);
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
      try {
        accountCoordinator.switchAccount(parsed.body?.accountId, { reason: 'manual' });
        const snap = await snapOf(false, { skipModelProbe: true });
        return json(snap);
      } catch (error) {
        return json({ ok: false, error: error?.message || String(error) }, 400);
      }
    },
  });

  router.register({
    path: '/api/antigravity-acp/accounts/remove',
    methods: ['POST'],
    label: 'antigravity-acp: http accounts remove',
    handler: async (request) => {
      if (!accountStore) return json({ ok: false, error: '多账号存储未初始化。' }, 500);
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
      const body = parsed.body;
      if (body?.accountId === 'default') {
        return json({ ok: false, error: '默认主账号不可删除，如需换号请使用「退出登录」。' }, 400);
      }
      const targetId = String(body?.accountId ?? '').trim();
      if (!targetId) {
        return json({ ok: false, error: '缺少要删除的账号 ID。' }, 400);
      }
      const lockedByCoordinator =
        typeof accountCoordinator?.beginRemoval === 'function'
          ? accountCoordinator.beginRemoval(targetId)
          : !removingAccountIds.has(targetId);
      if (!lockedByCoordinator || removingAccountIds.has(targetId)) {
        return json({ ok: false, error: '该账号正在删除中，请稍候。' }, 409);
      }
      removingAccountIds.add(targetId);
      let releaseQuotaBarrier = () => {};
      let disposingProfileDir = '';
      try {
        const targetAccount =
          typeof accountStore.validateRemoval === 'function'
            ? accountStore.validateRemoval(targetId)
            : accountStore.list().accounts.find((a) => a.id === targetId);
        if (!targetAccount) {
          return json({ ok: false, error: `未找到指定账号：${targetId}` }, 400);
        }
        // 先冻结该 profileDir，阻止删号 await 窗口期间并发 /status /refresh /login 重建子进程导致 Windows EBUSY 或进程泄漏
        if (targetAccount.profileDir) {
          disposingProfileDir = targetAccount.profileDir;
          manager.beginProfileDisposal?.(disposingProfileDir);
          if (typeof quotaService.acquireProfileBarrier === 'function') {
            releaseQuotaBarrier = await quotaService.acquireProfileBarrier(targetAccount.profileDir);
          } else {
            quotaService.bumpQuotaGen(targetAccount.profileDir);
          }
          if (typeof manager.disposeProfileAsync === 'function') {
            await manager.disposeProfileAsync(targetAccount.profileDir);
          } else {
            manager.disposeProfile?.(targetAccount.profileDir);
          }
          if (typeof adapter.invalidateProfileModels === 'function') {
            adapter.invalidateProfileModels(targetAccount.profileDir);
          } else {
            adapter.modelsByProfile?.delete?.(targetAccount.profileDir);
          }
        }
        // 先持久提交删号，再破坏性清理沙箱，避免删号失败时沙箱已被清空且无法回滚
        const active = accountStore.remove(targetId);
        adapter.usageJournal?.clear(targetId);
        if (targetAccount.profileDir) {
          try {
            quotaService.cleanupSandbox(targetAccount.profileDir);
          } catch {
            // 删号已持久化提交，沙箱残留不阻断主流程
          }
        }
        accountCoordinator.activateAfterRemoval(active, { removedAccount: targetAccount });
        const snap = await snapOf(false, { skipModelProbe: true });
        return json({ ...snap, cleanupPending: Boolean(active.cleanupPending) });
      } catch (error) {
        return json({ ok: false, error: error?.message || String(error) }, 400);
      } finally {
        releaseQuotaBarrier();
        if (disposingProfileDir) {
          manager.endProfileDisposal?.(disposingProfileDir);
        }
        removingAccountIds.delete(targetId);
        accountCoordinator?.endRemoval?.(targetId);
      }
    },
  });
}
