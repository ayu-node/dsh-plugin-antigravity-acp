import {
  installOfficialAgyCli,
  invalidateAgyBinaryCache,
  isOpenAcpVersion,
  locateAgyBinary,
  probeAgyVersion,
} from './agy-binary.js';
import {
  classifyQuotaError,
  clearQuotaSandbox,
  loadPersistedQuota,
  queryAgyQuota,
  savePersistedQuota,
} from './quota.js';

const QUOTA_CACHE_TTL_MS = 60_000;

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
  { refreshModels = false, skipModelProbe = false, accountStore, agyFastBridge, quota = null } = {},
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

  const settings =
    accountStore && typeof accountStore.getSettings === 'function'
      ? accountStore.getSettings()
      : { agyFastEnabled: true, autoFailoverEnabled: false };

  return {
    ok: true,
    version: '0.8.1',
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
    settings,
    agyFast,
    usage,
    quota,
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
  { quotaFetcher = queryAgyQuota, quotaCacheRoot, failoverState } = {},
) {
  const fetchReg = ctx.connection?.fetch;
  if (!fetchReg || typeof fetchReg.register !== 'function') return;

  let cachedQuota = null;
  let cachedQuotaAt = 0;
  let cachedQuotaProfile = null;
  /** 按账号 profileDir 分桶的飞行中额度刷新任务，避免高速切号时同一账号被重复并发拉起多个 agy -p /usage 子进程 */
  const quotaInflightByProfile = new Map();
  /** 按账号 profileDir 维护的失效代数：退出登录/删号递增，防止飞行中的旧查询返回后复活缓存 */
  const quotaGenByProfile = new Map();
  const getQuotaGen = (profileDir) => quotaGenByProfile.get(profileDir || '') ?? 0;
  const bumpQuotaGen = (profileDir) => {
    const key = profileDir || '';
    const next = getQuotaGen(key) + 1;
    quotaGenByProfile.set(key, next);
    quotaInflightByProfile.delete(key);
    return next;
  };

  /** 从磁盘恢复当前账号上次额度快照（0ms 秒显） */
  const hydrateQuotaFromDisk = (profileDir = manager?.profileDir) => {
    if (!profileDir) return;
    if (cachedQuota && cachedQuotaProfile === profileDir) return;
    const persisted = loadPersistedQuota(profileDir, quotaCacheRoot);
    if (persisted) {
      cachedQuota = persisted;
      cachedQuotaProfile = profileDir;
      const parsedAt = Date.parse(persisted.updatedAt);
      cachedQuotaAt = Number.isFinite(parsedAt) ? parsedAt : 0;
    }
  };

  const clearQuotaCache = (reloadDisk = false) => {
    cachedQuota = null;
    cachedQuotaAt = 0;
    cachedQuotaProfile = null;
    if (reloadDisk) {
      hydrateQuotaFromDisk(manager?.profileDir);
    }
  };

  const clearFailoverBanner = () => {
    if (failoverState) failoverState.last = null;
  };

  /** 启动或复用当前账号的真实额度拉取任务（按 profileDir 严格去重） */
  const startQuotaRefresh = (profileAtStart = manager?.profileDir) => {
    const key = profileAtStart || '';
    const genAtStart = getQuotaGen(key);
    const existing = quotaInflightByProfile.get(key);
    if (existing && existing.gen === genAtStart) {
      return existing.promise;
    }
    const task = Promise.resolve()
      .then(() =>
        quotaFetcher({
          binaryPath: manager?.config?.binaryPath,
          profileDir: profileAtStart,
          quotaHomeRoot: quotaCacheRoot,
          persist: false,
        }),
      )
      .then((result) => {
        // 若期间该账号已退出登录或被删除，直接丢弃过期结果，既不落盘也不写内存
        if (getQuotaGen(key) !== genAtStart) {
          return { quota: null, cached: false, stale: false, refreshing: false, discarded: true };
        }
        if (profileAtStart) {
          savePersistedQuota(profileAtStart, result, quotaCacheRoot);
        }
        if (manager?.profileDir === profileAtStart) {
          cachedQuota = result;
          cachedQuotaAt = Date.now();
          cachedQuotaProfile = profileAtStart;
        }
        return { quota: result, cached: false, stale: false, refreshing: false };
      })
      .finally(() => {
        if (quotaInflightByProfile.get(key)?.promise === task) {
          quotaInflightByProfile.delete(key);
        }
      });
    quotaInflightByProfile.set(key, { gen: genAtStart, promise: task });
    return task;
  };

  /** 后台静默预热/校准当前账号额度，绝不阻塞调用方 */
  const refreshQuotaInBackground = () => {
    const profileDir = manager?.profileDir;
    if (!profileDir) return;
    hydrateQuotaFromDisk(profileDir);
    if (quotaInflightByProfile.has(profileDir)) return;
    startQuotaRefresh(profileDir).catch(() => {
      // 后台静默校准失败不抛异常
    });
  };

  const fetchQuota = async (force = false) => {
    const profileAtStart = manager?.profileDir;
    const key = profileAtStart || '';
    hydrateQuotaFromDisk(profileAtStart);
    const now = Date.now();
    const hasCache = Boolean(cachedQuota && (!profileAtStart || cachedQuotaProfile === profileAtStart));
    const isFresh = hasCache && now - cachedQuotaAt < QUOTA_CACHE_TTL_MS;

    if (!force && isFresh) {
      return {
        quota: cachedQuota,
        cached: true,
        stale: false,
        refreshing: quotaInflightByProfile.has(key),
      };
    }
    // SWR：已有过期快照且非强制刷新时，0ms 秒返旧快照并在后台静默校准
    if (!force && hasCache) {
      startQuotaRefresh(profileAtStart).catch(() => {});
      return {
        quota: cachedQuota,
        cached: true,
        stale: true,
        refreshing: true,
      };
    }
    return startQuotaRefresh(profileAtStart);
  };

  const snapOf = (refreshModels = false, extra = {}) => {
    hydrateQuotaFromDisk(manager?.profileDir);
    return buildStatusSnapshot(manager, adapter, {
      refreshModels,
      accountStore,
      agyFastBridge,
      quota: cachedQuota,
      ...extra,
    });
  };

  /** 切号后若目标账号已登录但尚未缓存模型，则在后台静默预连并拉取模型与额度，绝不阻塞 HTTP 响应 */
  const warmAccountInBackground = () => {
    hydrateQuotaFromDisk(manager?.profileDir);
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
      refreshQuotaInBackground();
    });
  };

  // 插件注册 HTTP API 时立即恢复磁盘缓存；若已登录则在后台静默预热一次最新额度
  hydrateQuotaFromDisk(manager?.profileDir);
  if (accountStore?.getAuthMeta?.()?.authenticated) {
    queueMicrotask(() => {
      refreshQuotaInBackground();
    });
  }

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
            clearQuotaCache();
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
            invalidateAgyBinaryCache();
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
            const logoutProfile = manager.profileDir;
            bumpQuotaGen(logoutProfile);
            clearFailoverBanner();
            await manager.logout();
            clearQuotaSandbox(logoutProfile, quotaCacheRoot);
            clearQuotaCache();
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
            return json(await snapOf(false, { skipModelProbe: true }));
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
            clearFailoverBanner();
            clearQuotaCache();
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
            clearFailoverBanner();
            manager.setProfileDir(next.profileDir);
            clearQuotaCache(true);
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
            if (body?.accountId === 'default') {
              return json({ ok: false, error: '默认主账号不可删除，如需换号请使用「退出登录」。' }, 400);
            }
            const targetAccount = accountStore
              .list()
              .accounts.find((a) => a.id === body?.accountId);
            if (!targetAccount) {
              return json({ ok: false, error: `未找到指定账号：${body?.accountId}` }, 400);
            }
            // 先释放该账号的常驻进程与文件句柄，避免 Windows 上后续 rmSync 因文件锁残留目录
            if (targetAccount.profileDir) {
              bumpQuotaGen(targetAccount.profileDir);
              manager.disposeProfile?.(targetAccount.profileDir);
              adapter.modelsByProfile?.delete?.(targetAccount.profileDir);
              clearQuotaSandbox(targetAccount.profileDir, quotaCacheRoot);
            }
            const active = accountStore.remove(body?.accountId);
            clearFailoverBanner();
            manager.setProfileDir(active.profileDir);
            clearQuotaCache(true);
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
            invalidateAgyBinaryCache();
            clearQuotaCache();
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
            return json(await snapOf(false, { skipModelProbe: true }));
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http agy-fast toggle',
  );

  // 限流自动切号（防断流）开关
  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/failover/toggle',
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
            const current = accountStore?.getSettings?.().autoFailoverEnabled === true;
            const nextEnabled = typeof body?.enabled === 'boolean' ? body.enabled : !current;
            accountStore?.setAutoFailoverEnabled?.(nextEnabled);
            return json(await snapOf(false, { skipModelProbe: true }));
          } catch (error) {
            return json({ ok: false, error: error?.message || String(error) }, 500);
          }
        },
      }),
    'antigravity-acp: http failover toggle',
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
            hydrateQuotaFromDisk(manager?.profileDir);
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
              const accQuota = isActive
                ? cachedQuota
                : acc.profileDir
                  ? loadPersistedQuota(acc.profileDir, quotaCacheRoot)
                  : null;
              return {
                id: acc.id,
                label: acc.label || acc.id,
                authenticated: isActive ? authenticated : acc?.authMeta?.authenticated === true,
                tierName: isActive ? tierName : acc?.authMeta?.tierName || '',
                isActive,
                quota: accQuota,
              };
            });
            const autoFailoverEnabled =
              accountStore?.getSettings?.().autoFailoverEnabled === true;
            return json({
              ok: true,
              authenticated,
              accountId: activeAccount?.id || 'default',
              accountLabel: activeAccount?.label || '主账号',
              tierName,
              usage,
              quota: cachedQuota,
              quotaRefreshing: quotaInflightByProfile.has(manager?.profileDir || ''),
              autoFailoverEnabled,
              lastFailover: failoverState?.last || null,
              accounts: accountsSummary,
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

  // 通过官方 `agy -p /usage` 查询 5 小时与每周剩余额度（支持 ?force=1 强制刷新，默认 60s 内存缓存与并发去重）
  ctx.effect(
    () =>
      fetchReg.register({
        path: '/api/antigravity-acp/quota',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            let force = false;
            try {
              const url = new URL(request?.url || 'http://127.0.0.1/api/antigravity-acp/quota');
              force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
            } catch {
              force = false;
            }
            const { quota, cached, stale, refreshing } = await fetchQuota(force);
            return json({ ok: true, quota, cached, stale: Boolean(stale), refreshing: Boolean(refreshing) });
          } catch (error) {
            const classified = classifyQuotaError(error);
            return json({ ok: false, code: classified.code, error: classified.message }, 500);
          }
        },
      }),
    'antigravity-acp: http quota',
  );

  return {
    onAccountSwitched: () => {
      clearQuotaCache(true);
      warmAccountInBackground();
    },
  };
}
