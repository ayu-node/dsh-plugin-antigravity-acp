import {
  installOfficialAgyCli,
  isOpenAcpVersion,
  locateAgyBinary,
  probeAgyVersion,
} from './agy-binary.js';

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });

/**
 * 构建 Antigravity ACP 完整状态快照（供设置页 UI 渲染）。
 * @param {import('./acp-client.js').AntigravitySessionManager} manager
 * @param {import('./llm-adapter.js').AntigravityLlmAdapter} adapter
 * @param {{ refreshModels?: boolean }} [options]
 */
export async function buildStatusSnapshot(
  manager,
  adapter,
  { refreshModels = false, skipModelProbe = false, accountStore, agyFastBridge } = {},
) {
  let found;
  try {
    found = locateAgyBinary(manager.config.binaryPath);
  } catch {
    found = undefined;
  }

  const version = found ? await probeAgyVersion(found.executablePath) : undefined;
  const compatible = Boolean(found && (!version || isOpenAcpVersion(version)));
  const loginState = manager.getLoginState();
  const persistedAuth =
    accountStore && typeof accountStore.getAuthMeta === 'function'
      ? accountStore.getAuthMeta()
      : { authenticated: false, tierName: '' };

  let models = [];
  let authenticated = loginState.authenticated || persistedAuth.authenticated === true;
  let probeError = loginState.error || '';

  if (skipModelProbe) {
    const cached = Array.isArray(adapter?.cachedModels) ? adapter.cachedModels : [];
    const realModels = cached.filter((m) => m?.id && m.id !== 'default');
    if (realModels.length > 0) {
      models = realModels.map((m) => ({
        id: m.id,
        name: m.name,
        efforts: (m.reasoning?.efforts ?? []).map((e) => ({ id: e.id, name: e.name })),
      }));
      authenticated = true;
      probeError = '';
    }
  } else if (compatible && !loginState.inProgress) {
    try {
      const list = refreshModels
        ? await adapter.refreshModels()
        : await adapter.listModels('antigravity-acp');
      // 若不是占位 fallback 模型，说明已通过官方认证并拉取到真实模型
      const realModels = list.filter((m) => m.id !== 'default');
      if (realModels.length > 0) {
        models = realModels.map((m) => ({
          id: m.id,
          name: m.name,
          efforts: (m.reasoning?.efforts ?? []).map((e) => ({ id: e.id, name: e.name })),
        }));
        authenticated = true;
        probeError = '';
      }
    } catch (err) {
      probeError = err?.message || String(err);
    }
  }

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

  return {
    ok: true,
    version: '0.7.0',
    cli: {
      available: Boolean(found),
      compatible,
      executablePath: found?.executablePath || '',
      source: found?.source || '',
      version: version || '',
    },
    profileDir: manager.profileDir,
    activeAccountId: accountList.activeAccountId,
    accounts: accountList.accounts,
    agyFast,
    usage,
    auth: {
      authenticated,
      inProgress: loginState.inProgress,
      authorizationUrl: loginState.authorizationUrl || '',
      message: loginState.message || '',
      error: probeError,
      tierName: runtime.tierName || persistedAuth.tierName || '',
    },
    runtime: {
      streamClientAlive: runtime.streamClientAlive,
      warmSessions: runtime.warmSessions,
      cacheHits: runtime.cacheHits,
      cacheMisses: runtime.cacheMisses,
    },
    models,
  };
}

/**
 * 注册供 DSH 设置页前端调用的受认证 HTTP 接口。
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
) {
  const fetchReg = ctx.connection?.fetch;
  if (!fetchReg || typeof fetchReg.register !== 'function') return;

  const snapOf = (refreshModels = false, extra = {}) =>
    buildStatusSnapshot(manager, adapter, {
      refreshModels,
      accountStore,
      agyFastBridge,
      ...extra,
    });

  /** 切号后若目标账号已登录但尚未缓存模型，则在后台静默预连并拉取模型，绝不阻塞 HTTP 响应 */
  const warmAccountInBackground = () => {
    const authMeta = accountStore?.getAuthMeta?.();
    if (!authMeta?.authenticated) return;
    const hasModels =
      Array.isArray(adapter?.cachedModels) &&
      adapter.cachedModels.some((m) => m?.id && m.id !== 'default');
    queueMicrotask(() => {
      if (!hasModels) {
        adapter
          .listModels('antigravity-acp')
          .then((list) => {
            if (Array.isArray(list) && list.length > 0) notifyAdapterUpdated();
          })
          .catch(() => {});
      } else if (!manager.getRuntimeStats?.().streamClientAlive) {
        manager.ensureStreamClient?.().catch(() => {});
      }
    });
  };

  let lastAuthenticated = false;
  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/status',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            const snap = await snapOf(false);
            if (snap.auth.authenticated && !lastAuthenticated) {
              notifyAdapterUpdated();
            }
            lastAuthenticated = snap.auth.authenticated;
            return json(snap);
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http status',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/login',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            const loginResult = await manager.startLogin();
            const snapshot = await snapOf(loginResult.authenticated === true);
            if (snapshot.auth.authenticated) notifyAdapterUpdated();
            return json({ ...snapshot, loginResult });
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http login',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/submit-code',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            let body = {};
            try {
              body = await request.json();
            } catch {
              return json({ ok: false, error: '请求体必须是有效 JSON。' }, 400);
            }
            await manager.submitLoginCode(body?.code);
            const snap = await snapOf(true);
            notifyAdapterUpdated();
            return json(snap);
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 400);
          }
        },
      }),
    'antigravity-acp: http submit-code',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/cancel-login',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            manager.cancelLogin();
            return json(await snapOf(false));
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http cancel-login',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/refresh',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            const snap = await snapOf(true);
            notifyAdapterUpdated();
            return json(snap);
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http refresh',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/logout',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            await manager.logout();
            adapter.clearModels();
            notifyAdapterUpdated();
            return json(await snapOf(false));
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http logout',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/reset',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            adapter.resetConnections();
            return json(await snapOf(false));
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http reset',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/accounts/add',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            if (!accountStore) return json({ ok: false, error: '多账号存储未初始化。' }, 500);
            let body = {};
            try {
              body = await request.json();
            } catch {
              body = {};
            }
            const added = accountStore.add(body?.label);
            manager.setProfileDir(added.profileDir);
            adapter.syncProfile?.();
            notifyAdapterUpdated();
            // 新增的空白账号天然未登录，跳过子进程登录探测实现毫秒级秒返回
            return json(await snapOf(false, { skipModelProbe: true }));
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 400);
          }
        },
      }),
    'antigravity-acp: http accounts add',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/accounts/switch',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            if (!accountStore) return json({ ok: false, error: '多账号存储未初始化。' }, 500);
            let body = {};
            try {
              body = await request.json();
            } catch {
              return json({ ok: false, error: '请求体必须是有效 JSON。' }, 400);
            }
            const next = accountStore.switchTo(body?.accountId);
            manager.setProfileDir(next.profileDir);
            adapter.syncProfile?.();
            notifyAdapterUpdated();
            const snap = await snapOf(false, { skipModelProbe: true });
            warmAccountInBackground();
            return json(snap);
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 400);
          }
        },
      }),
    'antigravity-acp: http accounts switch',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/accounts/remove',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            if (!accountStore) return json({ ok: false, error: '多账号存储未初始化。' }, 500);
            let body = {};
            try {
              body = await request.json();
            } catch {
              return json({ ok: false, error: '请求体必须是有效 JSON。' }, 400);
            }
            const targetAccount = accountStore
              .list()
              .accounts.find((a) => a.id === body?.accountId);
            if (targetAccount?.profileDir) {
              manager.disposeProfile?.(targetAccount.profileDir);
              adapter.modelsByProfile?.delete?.(targetAccount.profileDir);
            }
            const active = accountStore.remove(body?.accountId);
            manager.setProfileDir(active.profileDir);
            adapter.syncProfile?.();
            notifyAdapterUpdated();
            const snap = await snapOf(false, { skipModelProbe: true });
            warmAccountInBackground();
            return json(snap);
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 400);
          }
        },
      }),
    'antigravity-acp: http accounts remove',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/cli/install',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            // 先释放当前与保活池中可能占用 bin/agy.exe 的全部常驻/登录进程，避免 Windows 替换文件时报 EBUSY
            manager.cancelLogin();
            manager.resetAllClients ? manager.resetAllClients() : manager.resetStreamClient();
            const installed = await installOfficialAgyCli({ signal: request.signal });
            adapter.clearModels(true);
            const snap = await snapOf(false);
            return json({ ...snap, installed });
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http cli install',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/agy-fast/toggle',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            let body = {};
            try {
              body = await request.json();
            } catch {
              body = {};
            }
            const nextEnabled =
              typeof body?.enabled === 'boolean'
                ? body.enabled
                : !(agyFastBridge?.enabled ?? true);
            accountStore?.setAgyFastEnabled?.(nextEnabled);
            agyFastBridge?.setEnabled?.(nextEnabled);
            return json(await snapOf(false));
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http agy-fast toggle',
  );

  // 轻量只读用量接口：供底部状态栏胶囊定时刷新，不触发子进程探测
  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/usage',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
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
            const cachedModels = Array.isArray(adapter?.cachedModels) ? adapter.cachedModels : [];
            const tierName = runtime.tierName || persistedAuth.tierName || '';
            const authenticated =
              Boolean(manager.getLoginState?.().authenticated) ||
              cachedModels.some((m) => m?.id && m.id !== 'default') ||
              Boolean(runtime.tierName) ||
              persistedAuth.authenticated === true;
            return json({
              ok: true,
              authenticated,
              accountId: activeAccount?.id || 'default',
              accountLabel: activeAccount?.label || '主账号',
              tierName,
              usage,
              runtime: {
                cacheHits: runtime.cacheHits,
                cacheMisses: runtime.cacheMisses,
                warmSessions: runtime.warmSessions,
              },
            });
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http usage',
  );

  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/usage/reset',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            const usage = accountStore?.resetUsage?.();
            return json({ ok: true, usage });
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http usage reset',
  );
}
