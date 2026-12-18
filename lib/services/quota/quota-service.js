import { mapWithConcurrency } from '../../core/concurrency.js';
import {
  classifyQuotaError,
  clearQuotaSandbox,
  loadPersistedQuota,
  queryAgyQuota,
  savePersistedQuota,
} from '../../quota.js';

export const DEFAULT_QUOTA_CACHE_TTL_MS = 240_000;
export const DEFAULT_USAGE_QUOTA_COOLDOWN_MS = 30_000;
export const DEFAULT_REFRESH_ALL_COOLDOWN_MS = 15_000;

/**
 * 额度领域调度服务：
 * - 独立于 HTTP 传输层，可被 HTTP 路由、事件总线、定时任务或未来 CLI/MCP 能力统一复用
 * - 负责按账号 profileDir 飞行去重、失效代数防复活、SWR 缓存、用量后节流校准与有界并发全量刷新
 */
export class QuotaService {
  /**
   * @param {{
   *   manager?: any,
   *   accountStore?: any,
   *   quotaFetcher?: Function,
   *   quotaSandboxCleaner?: Function,
   *   quotaCacheRoot?: string,
   *   cacheTtlMs?: number,
   *   usageQuotaCooldownMs?: number,
   *   isDisposed?: () => boolean,
   * }} [options]
   */
  constructor(options = {}) {
    this.manager = options.manager;
    this.accountStore = options.accountStore;
    this.quotaFetcher = options.quotaFetcher || queryAgyQuota;
    this.quotaSandboxCleaner = options.quotaSandboxCleaner || clearQuotaSandbox;
    this.quotaCacheRoot = options.quotaCacheRoot;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS;
    this.usageQuotaCooldownMs = options.usageQuotaCooldownMs ?? DEFAULT_USAGE_QUOTA_COOLDOWN_MS;
    this._isDisposed = typeof options.isDisposed === 'function' ? options.isDisposed : () => false;

    this._cachedQuota = null;
    this._cachedQuotaAt = 0;
    this._cachedQuotaProfile = null;

    /** 按账号 profileDir 分桶的飞行中额度刷新任务 */
    this._inflightByProfile = new Map();
    /** 按账号 profileDir 维护的失效代数：退出登录/删号递增，防止飞行中的旧查询返回后复活缓存 */
    this._genByProfile = new Map();
    /** 按账号 profileDir 记录对话结束后触发后台校准的时间 */
    this._usageLastAtByProfile = new Map();
    /** 按账号 profileDir 维护的操作栅栏计数（删号/登出期间阻断新查询） */
    this._blockedProfiles = new Map();
    /** 全局操作栅栏计数（如 CLI 安装期间阻断全部新额度查询） */
    this._globalBlockCount = 0;
    /** 渐进式批量刷新进度快照 */
    this._refreshAllProgress = null;
    this._refreshAllTask = null;
  }

  getRefreshAllProgress() {
    return this._refreshAllProgress ? { ...this._refreshAllProgress } : null;
  }

  getActiveProfileDir() {
    return this.manager?.profileDir;
  }

  getCachedQuota(profileDir = this.getActiveProfileDir()) {
    if (!this._cachedQuota) return null;
    if (profileDir && this._cachedQuotaProfile !== profileDir) return null;
    return this._cachedQuota;
  }

  isProfileBlocked(profileDir = this.getActiveProfileDir()) {
    if (this._globalBlockCount > 0) return true;
    const key = profileDir || '';
    return (this._blockedProfiles.get(key) ?? 0) > 0;
  }

  isRefreshing(profileDir = this.getActiveProfileDir()) {
    return this._inflightByProfile.has(profileDir || '');
  }

  getQuotaGen(profileDir) {
    return this._genByProfile.get(profileDir || '') ?? 0;
  }

  _getLiveAccounts() {
    if (!this.accountStore) return null;
    if (typeof this.accountStore.list === 'function') {
      const list = this.accountStore.list()?.accounts;
      if (Array.isArray(list)) return list;
    }
    if (Array.isArray(this.accountStore.state?.accounts)) {
      return this.accountStore.state.accounts;
    }
    return null;
  }

  _findLiveAccount({ accountId, profileDir } = {}) {
    const accounts = this._getLiveAccounts();
    if (!accounts) return { tracked: false, account: undefined };
    const hit =
      (accountId ? accounts.find((acc) => acc?.id === accountId) : undefined) ||
      (profileDir ? accounts.find((acc) => acc?.profileDir === profileDir) : undefined);
    return { tracked: true, account: hit };
  }

  isAuthRevoked(profileDir) {
    if (!profileDir) return false;
    // 优先读取原始 state.accounts，区分“显式撤销认证 (authenticated === false)”与“尚未探测 (authMeta === undefined)”
    if (Array.isArray(this.accountStore?.state?.accounts)) {
      return this.accountStore.state.accounts.some(
        (acc) => acc?.profileDir === profileDir && acc.authMeta?.authenticated === false,
      );
    }
    const { tracked, account } = this._findLiveAccount({ profileDir });
    if (!tracked) return false;
    return Boolean(account && account.authMeta?.authenticated === false);
  }

  isAccountRemoved(profileDir) {
    if (!profileDir) return false;
    const accounts = this._getLiveAccounts();
    if (!accounts || !accounts.some((acc) => Boolean(acc?.profileDir))) return false;
    return !accounts.some((acc) => acc?.profileDir === profileDir);
  }

  bumpQuotaGen(profileDir) {
    const key = profileDir || '';
    const next = this.getQuotaGen(key) + 1;
    this._genByProfile.set(key, next);
    const existing = this._inflightByProfile.get(key);
    this._inflightByProfile.delete(key);
    try {
      existing?.controller?.abort();
    } catch {
      // ignore
    }
    return next;
  }

  /**
   * 为指定 profile 申请独占操作栅栏（删号 / 登出）：
   * 1. 立即阻断该 profile 的所有新额度查询；
   * 2. 递增代数并中止在途额度子进程；
   * 3. 等待原在途子进程退出，避免 Windows 沙箱清理报 EBUSY。
   */
  async acquireProfileBarrier(profileDir, { waitTimeoutMs = 1500 } = {}) {
    const key = profileDir || '';
    this._blockedProfiles.set(key, (this._blockedProfiles.get(key) ?? 0) + 1);
    const existing = this._inflightByProfile.get(key);
    this.bumpQuotaGen(key);
    if (existing?.rawPromise) {
      let timer;
      await Promise.race([
        existing.rawPromise.catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitTimeoutMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = (this._blockedProfiles.get(key) ?? 0) - 1;
      if (cur <= 0) this._blockedProfiles.delete(key);
      else this._blockedProfiles.set(key, cur);
    };
  }

  /**
   * 申请全局操作栅栏（如 CLI 二进制替换安装）：
   * 阻断全部新额度查询，并中止等待所有在途 agy -p /usage 子进程退出。
   */
  async acquireGlobalBarrier({ waitTimeoutMs = 1500 } = {}) {
    this._globalBlockCount += 1;
    const inflightEntries = [...this._inflightByProfile.entries()];
    for (const [key] of inflightEntries) {
      this.bumpQuotaGen(key);
    }
    const rawPromises = inflightEntries.map(([, entry]) => entry?.rawPromise).filter(Boolean);
    if (rawPromises.length > 0) {
      let timer;
      await Promise.race([
        Promise.allSettled(rawPromises),
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitTimeoutMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._globalBlockCount = Math.max(0, this._globalBlockCount - 1);
    };
  }

  /** 从磁盘恢复当前账号上次额度快照（0ms 秒显） */
  hydrateFromDisk(profileDir = this.getActiveProfileDir()) {
    if (!profileDir) return;
    if (this._cachedQuota && this._cachedQuotaProfile === profileDir) return;
    const persisted = loadPersistedQuota(profileDir, this.quotaCacheRoot);
    if (persisted) {
      this._cachedQuota = persisted;
      this._cachedQuotaProfile = profileDir;
      const parsedAt = Date.parse(persisted.updatedAt);
      this._cachedQuotaAt = Number.isFinite(parsedAt) ? parsedAt : 0;
    } else if (this._cachedQuotaProfile !== profileDir) {
      // 目标账号磁盘无缓存时主动清空旧账号残留内存快照，防止跨账号串号
      this._cachedQuota = null;
      this._cachedQuotaAt = 0;
      this._cachedQuotaProfile = null;
    }
  }

  clearCache(reloadDisk = false) {
    this._cachedQuota = null;
    this._cachedQuotaAt = 0;
    this._cachedQuotaProfile = null;
    if (reloadDisk) {
      this.hydrateFromDisk(this.getActiveProfileDir());
    }
  }

  cleanupSandbox(profileDir) {
    if (!profileDir) return;
    this.quotaSandboxCleaner(profileDir, this.quotaCacheRoot);
  }

  loadAccountQuota(profileDir, isActive = false) {
    if (this.isAuthRevoked(profileDir)) return null;
    if (isActive && this._cachedQuota && this._cachedQuotaProfile === profileDir) {
      return this._cachedQuota;
    }
    return profileDir ? loadPersistedQuota(profileDir, this.quotaCacheRoot) : null;
  }

  /** 启动或复用指定账号的真实额度拉取任务（按 profileDir 严格去重） */
  startRefresh(profileAtStart = this.getActiveProfileDir(), { force = true } = {}) {
    if (this._isDisposed() || this.isAccountRemoved(profileAtStart) || this.isProfileBlocked(profileAtStart)) {
      return Promise.resolve({ quota: null, cached: false, stale: false, refreshing: false, discarded: true });
    }
    if (this.isAuthRevoked(profileAtStart)) {
      return Promise.resolve({ quota: null, authRequired: true, cached: false, stale: false, refreshing: false });
    }
    const key = profileAtStart || '';
    const genAtStart = this.getQuotaGen(key);
    const existing = this._inflightByProfile.get(key);
    // 真实强制刷新绝不复用飞行中的非强制后台刷新
    if (existing && existing.gen === genAtStart && (!force || existing.force)) {
      return existing.promise;
    }

    // 强刷需等待旧查询子进程退出，避免同一沙箱 HOME 被并发读写。
    if (existing && existing.gen === genAtStart && force && !existing.force) {
      try {
        existing.controller?.abort();
      } catch {
        // ignore
      }
    }

    const controller = new AbortController();
    const rawPromise = Promise.resolve().then(async () => {
      if (existing && existing.gen === genAtStart && force && !existing.force) {
        await existing.rawPromise.catch(() => {});
      }
      return this.quotaFetcher({
        binaryPath: this.manager?.config?.binaryPath,
        profileDir: profileAtStart,
        quotaHomeRoot: this.quotaCacheRoot,
        persist: false,
        force,
        signal: controller.signal,
      });
    });

    const task = rawPromise
      .then(
        (fetched) => {
          // 已被更新的强制刷新覆盖、或期间登出/删号/卸载，丢弃过时结果
          if (
            this._isDisposed() ||
            this.getQuotaGen(key) !== genAtStart ||
            this.isProfileBlocked(profileAtStart) ||
            this.isAccountRemoved(profileAtStart) ||
            this.isAuthRevoked(profileAtStart)
          ) {
            return { quota: null, cached: false, stale: false, refreshing: false, discarded: true };
          }
          const currentInflight = this._inflightByProfile.get(key);
          if (currentInflight?.promise !== task) {
            // 若仅是被同代数的更新强制刷新覆盖，转交最新在途任务让 follow=1 等调用方无缝拿到新结果
            if (currentInflight && currentInflight.gen === genAtStart && currentInflight.promise) {
              return currentInflight.promise;
            }
            return { quota: null, cached: false, stale: false, refreshing: false, discarded: true };
          }
          const result = fetched;
          if (profileAtStart) {
            savePersistedQuota(profileAtStart, result, this.quotaCacheRoot);
          }
          if (this.getActiveProfileDir() === profileAtStart) {
            this._cachedQuota = result;
            this._cachedQuotaAt = Date.now();
            this._cachedQuotaProfile = profileAtStart;
          }
          return { quota: result, cached: false, stale: false, refreshing: false };
        },
        (error) => {
          // 若是被同代数的强制刷新升级主动中止，无缝转交最新在途任务
          const currentInflight = this._inflightByProfile.get(key);
          if (
            currentInflight &&
            currentInflight.promise !== task &&
            currentInflight.gen === genAtStart &&
            currentInflight.promise
          ) {
            return currentInflight.promise;
          }
          if (
            error?.aborted ||
            error?.name === 'AbortError' ||
            this._isDisposed() ||
            this.getQuotaGen(key) !== genAtStart ||
            this.isProfileBlocked(profileAtStart)
          ) {
            return { quota: null, cached: false, stale: false, refreshing: false, discarded: true };
          }
          throw error;
        },
      )
      .finally(() => {
        if (this._inflightByProfile.get(key)?.promise === task) {
          this._inflightByProfile.delete(key);
        }
      });
    this._inflightByProfile.set(key, { gen: genAtStart, force, promise: task, rawPromise, controller });
    return task;
  }

  /** 后台静默预热/校准当前账号额度，绝不阻塞调用方 */
  refreshInBackground(profileDir = this.getActiveProfileDir()) {
    if (this._isDisposed() || !profileDir || this.isProfileBlocked(profileDir)) return;
    this.hydrateFromDisk(profileDir);
    if (this._inflightByProfile.has(profileDir)) return;
    this.startRefresh(profileDir, { force: false }).catch(() => {
      // 后台静默校准失败不抛异常
    });
  }

  /** 查询指定账号额度（支持 60s 内存缓存、SWR 秒返、follow 跟随在途请求与 force 强制刷新） */
  async fetchQuota(force = false, targetProfileDir = this.getActiveProfileDir(), { follow = false } = {}) {
    const profileAtStart = targetProfileDir;
    if (this.isAccountRemoved(profileAtStart) || this.isProfileBlocked(profileAtStart)) {
      return { quota: null, cached: false, stale: false, refreshing: false, discarded: true };
    }
    if (this.isAuthRevoked(profileAtStart)) {
      return { quota: null, authRequired: true, cached: false, stale: false, refreshing: false };
    }
    const isActiveProfile = !profileAtStart || profileAtStart === this.getActiveProfileDir();
    const key = profileAtStart || '';
    if (isActiveProfile) {
      this.hydrateFromDisk(profileAtStart);
    }
    const existingQuota = isActiveProfile
      ? this._cachedQuota
      : profileAtStart
        ? loadPersistedQuota(profileAtStart, this.quotaCacheRoot)
        : null;
    const existingAt = isActiveProfile
      ? this._cachedQuotaAt
      : existingQuota?.updatedAt
        ? Date.parse(existingQuota.updatedAt) || 0
        : 0;
    const now = Date.now();
    const hasCache = Boolean(
      existingQuota && (!isActiveProfile || !profileAtStart || this._cachedQuotaProfile === profileAtStart),
    );
    const isFresh = hasCache && now - existingAt < this.cacheTtlMs;

    // SWR 跟随者等待已有飞行请求，不额外发起新查询
    if (follow && !force) {
      const active = this._inflightByProfile.get(key);
      if (active && active.gen === this.getQuotaGen(key)) return active.promise;
      return { quota: existingQuota, cached: hasCache, stale: !isFresh, refreshing: false };
    }

    if (!force && isFresh) {
      return {
        quota: existingQuota,
        cached: true,
        stale: false,
        refreshing: this._inflightByProfile.has(key),
      };
    }
    // SWR：已有过期快照且非强制刷新时，0ms 秒返旧快照并在后台静默校准
    if (!force && hasCache) {
      this.startRefresh(profileAtStart, { force: false }).catch(() => {});
      return {
        quota: existingQuota,
        cached: true,
        stale: true,
        refreshing: true,
      };
    }
    return this.startRefresh(profileAtStart, { force });
  }

  /** 对话产生用量后触发自适应节流后台校准（高余量自动拉长冷却减少子进程，低余量保持高频校准） */
  onUsageRecorded(profileDir) {
    if (this._isDisposed() || !profileDir) return Promise.resolve(null);
    const now = Date.now();
    const lastAt = this._usageLastAtByProfile.get(profileDir) ?? 0;
    let effectiveCooldownMs = this.usageQuotaCooldownMs;
    if (effectiveCooldownMs >= 10_000) {
      const snap = this.getCachedQuota(profileDir);
      const rows = Array.isArray(snap?.rows) ? snap.rows : [];
      if (rows.length > 0) {
        const minRemaining = Math.min(...rows.map((r) => Number(r?.remaining ?? 100)));
        if (minRemaining >= 40) {
          effectiveCooldownMs = Math.min(this.cacheTtlMs, Math.max(effectiveCooldownMs * 3, 90_000));
        }
      }
    }
    if (effectiveCooldownMs > 0 && now - lastAt < effectiveCooldownMs) {
      return Promise.resolve(null);
    }
    this._usageLastAtByProfile.set(profileDir, now);
    return this.startRefresh(profileDir, { force: false }).catch(() => null);
  }

  /** 有界并发刷新全部已登录账号额度（支持 onItemDone 回调实现渐进式进度回显） */
  async refreshAll({ force = true, concurrency = 3, cooldownMs = DEFAULT_REFRESH_ALL_COOLDOWN_MS, onItemDone } = {}) {
    const safeConcurrency = Math.max(1, Math.min(4, Number(concurrency) || 3));
    const activeAccount = this.accountStore?.getActive?.();
    const listed =
      this.accountStore && typeof this.accountStore.list === 'function'
        ? this.accountStore.list().accounts
        : [
            {
              id: activeAccount?.id || 'default',
              label: activeAccount?.label || '主账号',
              profileDir: this.getActiveProfileDir(),
              authMeta: { authenticated: true },
            },
          ];
    const now = Date.now();
    const results = await mapWithConcurrency(listed, safeConcurrency, async (acc) => {
      const done = (item) => {
        try {
          onItemDone?.(item);
        } catch {
          // ignore
        }
        return item;
      };
      if (this._isDisposed()) {
        return done({ accountId: acc?.id || '', label: acc?.label || '', ok: false, skipped: true, reason: 'disposed' });
      }
      // 执行前实时核查最新账号状态，防止排队期间删号或撤销认证后仍返回旧额度或发起无效查询
      const liveBefore = this._findLiveAccount({ accountId: acc?.id, profileDir: acc?.profileDir });
      if (liveBefore.tracked && !liveBefore.account) {
        return done({ accountId: acc?.id || '', label: acc?.label || '', ok: false, skipped: true, reason: 'removed' });
      }
      const currentAcc = liveBefore.tracked ? liveBefore.account : acc;
      const isActive = currentAcc.id === (this.accountStore?.getActive?.()?.id || activeAccount?.id || 'default');
      const isAuth =
        typeof this.accountStore?.getAuthMeta === 'function'
          ? currentAcc?.authMeta?.authenticated === true
          : currentAcc?.authMeta?.authenticated === true ||
            (isActive && Boolean(this.manager?.getLoginState?.().authenticated));
      if (!currentAcc?.profileDir || !isAuth) {
        return done({
          accountId: currentAcc?.id || '',
          label: currentAcc?.label || '',
          ok: false,
          skipped: true,
          reason: 'unauthenticated',
        });
      }
      if (!force) {
        const persisted = loadPersistedQuota(currentAcc.profileDir, this.quotaCacheRoot);
        const updatedMs = persisted?.updatedAt ? Date.parse(persisted.updatedAt) : 0;
        if (persisted && Number.isFinite(updatedMs) && now - updatedMs < cooldownMs) {
          return done({
            accountId: currentAcc.id,
            label: currentAcc.label || currentAcc.id,
            ok: true,
            cached: true,
            quota: persisted,
          });
        }
      }
      try {
        const res = await this.fetchQuota(force, currentAcc.profileDir);
        // 写回结果前再次实时核查，防止查询在途期间删号或撤销认证
        const liveAfter = this._findLiveAccount({ accountId: currentAcc.id, profileDir: currentAcc.profileDir });
        if (liveAfter.tracked && !liveAfter.account) {
          return done({
            accountId: currentAcc.id,
            label: currentAcc.label || currentAcc.id,
            ok: false,
            skipped: true,
            reason: 'removed',
          });
        }
        const postAuthRevoked =
          liveAfter.tracked && liveAfter.account?.authMeta?.authenticated === false;
        if (res.authRequired || postAuthRevoked || (res.discarded && this.isAuthRevoked(currentAcc.profileDir))) {
          return done({
            accountId: currentAcc.id,
            label: currentAcc.label || currentAcc.id,
            ok: false,
            skipped: true,
            reason: 'unauthenticated',
          });
        }
        if (res.discarded || !res.quota?.rows?.length) {
          return done({
            accountId: currentAcc.id,
            label: currentAcc.label || currentAcc.id,
            ok: false,
            code: 'INVALIDATED',
            error: '账号状态在刷新期间发生变化，额度结果已丢弃。',
          });
        }
        return done({
          accountId: currentAcc.id,
          label: currentAcc.label || currentAcc.id,
          ok: true,
          cached: Boolean(res.cached),
          quota: res.quota,
        });
      } catch (error) {
        const classified = classifyQuotaError(error);
        return done({
          accountId: currentAcc.id,
          label: currentAcc.label || currentAcc.id,
          ok: false,
          code: classified.code,
          error: classified.message,
        });
      }
    });
    const refreshedCount = results.filter((r) => r.ok && !r.skipped).length;
    const failedCount = results.filter((r) => !r.ok && !r.skipped).length;
    const skippedCount = results.filter((r) => r.skipped).length;
    return {
      ok: failedCount === 0,
      partialOk: refreshedCount > 0 && failedCount > 0,
      refreshedCount,
      failedCount,
      skippedCount,
      results,
    };
  }

  /** 启动渐进式后台批量刷新，立即返回当前进度快照（重复触发自动复用在途任务） */
  startRefreshAllAsync({ force = true, concurrency = 3, cooldownMs = DEFAULT_REFRESH_ALL_COOLDOWN_MS } = {}) {
    if (this._isDisposed()) {
      return {
        running: false,
        total: 0,
        completed: 0,
        refreshedCount: 0,
        failedCount: 0,
        skippedCount: 0,
        startedAt: '',
        finishedAt: '',
      };
    }
    if (this._refreshAllTask && this._refreshAllProgress?.running) {
      return this.getRefreshAllProgress();
    }
    const listedCount = this._getLiveAccounts()?.length || 1;
    const progress = {
      running: true,
      total: listedCount,
      completed: 0,
      refreshedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      startedAt: new Date().toISOString(),
      finishedAt: '',
    };
    this._refreshAllProgress = progress;
    const task = this.refreshAll({
      force,
      concurrency,
      cooldownMs,
      onItemDone: (item) => {
        if (this._refreshAllProgress !== progress) return;
        progress.completed += 1;
        if (item.skipped) progress.skippedCount += 1;
        else if (item.ok) progress.refreshedCount += 1;
        else progress.failedCount += 1;
      },
    })
      .catch(() => {})
      .finally(() => {
        if (this._refreshAllProgress === progress) {
          progress.running = false;
          progress.finishedAt = new Date().toISOString();
        }
        if (this._refreshAllTask === task) {
          this._refreshAllTask = null;
        }
      });
    this._refreshAllTask = task;
    return this.getRefreshAllProgress();
  }

  dispose() {
    for (const entry of this._inflightByProfile.values()) {
      try {
        entry?.controller?.abort();
      } catch {
        // ignore
      }
    }
    this._inflightByProfile.clear();
    this._usageLastAtByProfile.clear();
    this._blockedProfiles.clear();
    this._globalBlockCount = 0;
    this._refreshAllTask = null;
    if (this._refreshAllProgress) {
      this._refreshAllProgress.running = false;
    }
  }
}
