import { json } from '../router.js';

export function registerStatusRoutes(router, deps) {
  const { snapOf, notifyAdapterUpdated } = deps;
  let lastAuthenticated = false;

  router.register({
    path: '/api/antigravity-acp/status',
    methods: ['GET'],
    label: 'antigravity-acp: http status',
    handler: async () => {
      const snap = await snapOf(false);
      if (snap.auth.authenticated && !lastAuthenticated) {
        notifyAdapterUpdated();
      }
      lastAuthenticated = snap.auth.authenticated;
      return json(snap);
    },
  });
}
