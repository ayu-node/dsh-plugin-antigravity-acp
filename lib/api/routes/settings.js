import { json, readJsonBody } from '../router.js';

export function registerSettingsRoutes(router, deps) {
  const { accountStore, agyFastBridge, snapOf } = deps;

  router.register({
    path: '/api/antigravity-acp/agy-fast/toggle',
    methods: ['POST'],
    label: 'antigravity-acp: http agy-fast toggle',
    handler: async (request) => {
      const parsed = await readJsonBody(request, { optional: true });
      if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
      const body = parsed.body || {};
      const nextEnabled =
        typeof body?.enabled === 'boolean' ? body.enabled : !(agyFastBridge?.enabled ?? true);
      accountStore?.setAgyFastEnabled?.(nextEnabled);
      agyFastBridge?.setEnabled?.(nextEnabled);
      return json(await snapOf(false, { skipModelProbe: true }));
    },
  });

  // 限流自动切号（防断流）开关
  router.register({
    path: '/api/antigravity-acp/failover/toggle',
    methods: ['POST'],
    label: 'antigravity-acp: http failover toggle',
    handler: async (request) => {
      const parsed = await readJsonBody(request, { optional: true });
      if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
      const body = parsed.body || {};
      const current = accountStore?.getSettings?.().autoFailoverEnabled === true;
      const nextEnabled = typeof body?.enabled === 'boolean' ? body.enabled : !current;
      accountStore?.setAutoFailoverEnabled?.(nextEnabled);
      return json(await snapOf(false, { skipModelProbe: true }));
    },
  });
}
