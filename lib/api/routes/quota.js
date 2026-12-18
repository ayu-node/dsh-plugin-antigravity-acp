import { classifyQuotaError } from '../../quota.js';
import { json, readJsonBody } from '../router.js';

export function registerQuotaRoutes(router, deps) {
  const { manager, accountStore, quotaService } = deps;

  // 查询 5 小时与每周剩余额度（支持 ?force=1 强制刷新、?follow=1 跟随在途任务与 ?accountId= 指定账号）
  router.register({
    path: '/api/antigravity-acp/quota',
    methods: ['GET'],
    label: 'antigravity-acp: http quota',
    handler: async (request) => {
      try {
        let force = false;
        let accountId = '';
        let follow = false;
        try {
          const url = new URL(request?.url || '/api/antigravity-acp/quota', 'http://127.0.0.1');
          force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
          follow = url.searchParams.get('follow') === '1';
          accountId = String(url.searchParams.get('accountId') || '').trim();
        } catch {
          force = false;
          accountId = '';
          follow = false;
        }
        let targetProfileDir = manager?.profileDir;
        const responseAccountId = accountId || accountStore?.getActive?.()?.id || 'default';
        if (accountId && accountStore && typeof accountStore.list === 'function') {
          const hit = accountStore.list().accounts.find((a) => a.id === accountId);
          if (!hit) {
            return json({ ok: false, error: `未找到指定账号：${accountId}` }, 404);
          }
          targetProfileDir = hit.profileDir;
        }
        const { quota, cached, stale, refreshing, discarded, authRequired } =
          await quotaService.fetchQuota(force, targetProfileDir, { follow });
        return json({
          ok: true,
          accountId: responseAccountId,
          quota,
          cached,
          stale: Boolean(stale),
          refreshing: Boolean(refreshing),
          ...(discarded ? { discarded: true } : {}),
          ...(authRequired ? { authRequired: true } : {}),
        });
      } catch (error) {
        const classified = classifyQuotaError(error);
        return json({ ok: false, code: classified.code, error: classified.message }, 500);
      }
    },
  });

  // 有界并发刷新全部已登录账号额度（默认并发 3）
  router.register({
    path: '/api/antigravity-acp/quota/refresh-all',
    methods: ['POST'],
    label: 'antigravity-acp: http quota refresh-all',
    handler: async (request) => {
      const parsed = await readJsonBody(request, { optional: true });
      if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
      const body = parsed.body || {};
      if (body.async === true && typeof quotaService.startRefreshAllAsync === 'function') {
        const progress = quotaService.startRefreshAllAsync({
          force: body.force !== false,
          concurrency: body.concurrency,
        });
        return json({ ok: true, accepted: true, progress });
      }
      const result = await quotaService.refreshAll({
        force: body.force !== false,
        concurrency: body.concurrency,
      });
      return json(result);
    },
  });
}
