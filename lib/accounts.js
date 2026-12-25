import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { defaultProfileDir } from './agy-binary.js';

function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function emptyUsageBucket() {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
}

function normalizeUsageBucket(raw) {
  const base = emptyUsageBucket();
  if (!raw || typeof raw !== 'object') return base;
  for (const key of Object.keys(base)) {
    const n = Number(raw[key]);
    base[key] = Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
  }
  return base;
}

// 仅保留当日有缓存读数的输入小计。旧版总量不包含覆盖信息，不能反推命中率。
function dailyCacheSample(raw, today) {
  const sample = { requests: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  if (!raw?.requests) return sample;
  for (const key of Object.keys(sample)) {
    if (!Number.isSafeInteger(raw[key]) || raw[key] < 0 || raw[key] > today[key]) return sample;
  }
  return { requests: raw.requests, inputTokens: raw.inputTokens,
    cacheReadTokens: raw.cacheReadTokens, cacheWriteTokens: raw.cacheWriteTokens };
}

function normalizeAccountUsage(raw, todayKey = getLocalDateKey()) {
  const sameDay = raw?.todayDate === todayKey;
  const today = sameDay ? normalizeUsageBucket(raw.today) : emptyUsageBucket();
  return {
    todayDate: todayKey,
    today,
    todayCache: dailyCacheSample(sameDay ? raw.todayCache : undefined, today),
    total: normalizeUsageBucket(raw?.total),
    lastUpdatedAt: typeof raw?.lastUpdatedAt === 'string' ? raw.lastUpdatedAt : '',
  };
}

function readAccountIndex(path) {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || !Array.isArray(parsed.accounts) || parsed.accounts.length === 0) return null;
    const ids = new Set();
    for (const account of parsed.accounts) {
      if (!account || typeof account !== 'object' || typeof account.id !== 'string' ||
          !account.id || typeof account.profileDir !== 'string' || !account.profileDir ||
          ids.has(account.id)) return null;
      ids.add(account.id);
    }
    return parsed;
  } catch { return null; }
}

const revisionOf = (value) => Number.isSafeInteger(value?.persistRevision) && value.persistRevision >= 0
  ? value.persistRevision : 0;

/**
 * 管理多个独立隔离的 Antigravity Google 账号 Profile。
 * 默认包含一个 id="default" 的主账号，直接复用原有 profile 目录，100% 向下兼容。
 */
export class AntigravityAccountStore {
  /**
   * @param {{ baseDir?: string, defaultProfileDir?: string }} [options]
   */
  constructor(options = {}) {
    const defProfile = options.defaultProfileDir?.trim() || defaultProfileDir();
    this.baseDir = options.baseDir?.trim() || dirname(defProfile);
    this.defaultProfileDir = defProfile;
    this.storePath = join(this.baseDir, 'accounts.json');
    this.recoveryPath = join(this.baseDir, 'accounts.recovery.json');
    this._saveTimer = undefined;
    this._instanceId = randomUUID();
    this._saveGen = 0;
    this._saveDirty = false;
    this._persistRevision = 0;
    this.persistenceError = null;
    this._readOnlyDueToCorruption = false;
    this._saveRetryTimer = undefined;
    this._saveRetryDelayMs = 1_000;
    this._disposed = false;
    this.verifiedAuthAccountIds = new Set();
    this._cleanupEnabled = false;
    this._cleanupTimer = undefined;
    this._cleanupRunning = false;
    this._cleanupMinDelayMs = 10_000;
    this._cleanupMaxDelayMs = 60_000;
    this._cleanupDelayMs = this._cleanupMinDelayMs;
    this._cleanupEpoch = 0;
    this.state = this._load();
  }

  _defaultState() {
    return {
      activeAccountId: 'default',
      settings: {
        agyFastEnabled: true,
        autoFailoverEnabled: false,
      },
      pendingDeletions: [],
      accounts: [
        {
          id: 'default',
          label: '主账号',
          profileDir: this.defaultProfileDir,
          createdAt: new Date().toISOString(),
        },
      ],
    };
  }

  _load() {
    const primary = readAccountIndex(this.storePath);
    const recovery = readAccountIndex(this.recoveryPath);
    const parsed = revisionOf(recovery) > revisionOf(primary) ? recovery : primary || recovery;
    if (parsed) {
      this._persistRevision = revisionOf(parsed);
      const activeExists = parsed.accounts.some((a) => a.id === parsed.activeAccountId);
      return {
        activeAccountId: activeExists ? parsed.activeAccountId : parsed.accounts[0].id,
        settings: {
          agyFastEnabled: parsed.settings?.agyFastEnabled !== false,
          autoFailoverEnabled: parsed.settings?.autoFailoverEnabled === true,
        },
        pendingDeletions: Array.isArray(parsed.pendingDeletions) ? parsed.pendingDeletions : [],
        accounts: parsed.accounts,
      };
    }
    if (existsSync(this.storePath) || existsSync(this.recoveryPath)) {
      this._readOnlyDueToCorruption = true;
      this.persistenceError = new Error('账号索引和恢复文件均无法解析；已进入只读安全状态，原文件保留供恢复。');
    }
    return this._defaultState();
  }

  _assertWritable() {
    if (this._readOnlyDueToCorruption) throw this.persistenceError;
    if (this._disposed) throw new Error('账号存储已关闭。');
  }

  _assertCurrentRevision() {
    const diskRevision = Math.max(
      revisionOf(readAccountIndex(this.storePath)),
      revisionOf(readAccountIndex(this.recoveryPath)),
    );
    if (diskRevision > this._persistRevision) {
      const error = new Error('账号索引已由另一个插件实例更新；旧实例写入已停止，以免覆盖新账号。');
      error.code = 'STALE_ACCOUNT_INDEX';
      throw error;
    }
  }

  _clearSaveRetry() {
    if (this._saveRetryTimer) clearTimeout(this._saveRetryTimer);
    this._saveRetryTimer = undefined;
    this._saveRetryDelayMs = 1_000;
  }

  _scheduleSaveRetry() {
    if (this._disposed || this._readOnlyDueToCorruption || this._saveRetryTimer) return;
    const delay = this._saveRetryDelayMs;
    this._saveRetryDelayMs = Math.min(30_000, delay * 2);
    this._saveRetryTimer = setTimeout(() => {
      this._saveRetryTimer = undefined;
      if (!this._disposed && this._saveDirty) this._saveCriticalBestEffort();
    }, delay);
    this._saveRetryTimer.unref?.();
  }

  getPersistenceStatus() {
    return {
      durable: !this.persistenceError && !this._saveDirty,
      pendingWrite: this._saveDirty && !this.persistenceError,
      error: this.persistenceError?.message || '',
    };
  }

  getSettings() {
    return {
      agyFastEnabled: this.state.settings?.agyFastEnabled !== false,
      autoFailoverEnabled: this.state.settings?.autoFailoverEnabled === true,
    };
  }

  setAgyFastEnabled(enabled) {
    const previous = this.state.settings;
    this.state.settings = {
      ...(this.state.settings ?? {}),
      agyFastEnabled: Boolean(enabled),
    };
    try {
      this._save();
    } catch (error) {
      this.state.settings = previous;
      throw error;
    }
    return this.getSettings();
  }

  setAutoFailoverEnabled(enabled) {
    const previous = this.state.settings;
    this.state.settings = {
      ...(this.state.settings ?? {}),
      autoFailoverEnabled: Boolean(enabled),
    };
    try {
      this._save();
    } catch (error) {
      this.state.settings = previous;
      throw error;
    }
    return this.getSettings();
  }

  _save() {
    this._assertWritable();
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = undefined;
    }
    const gen = ++this._saveGen;
    if (!this._dirEnsured) {
      mkdirSync(this.baseDir, { recursive: true });
      this._dirEnsured = true;
    }
    const tmp = `${this.storePath}.${process.pid}.${this._instanceId}.${gen}.tmp`;
    const revision = this._persistRevision + 1;
    try {
      this._assertCurrentRevision();
      writeFileSync(tmp, JSON.stringify({ ...this.state, persistRevision: revision }), 'utf8');
      this._assertCurrentRevision();
      renameSync(tmp, this.storePath);
      this._persistRevision = revision;
      this._saveDirty = false;
      this.persistenceError = null;
      this._clearSaveRetry();
      try { rmSync(this.recoveryPath, { force: true }); } catch {}
    } catch (error) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      throw error;
    }
  }

  /** Preserve auth/catalog changes when the primary account index cannot be replaced. */
  _saveRecovery() {
    this._assertWritable();
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = undefined;
    }
    const gen = ++this._saveGen;
    const revision = this._persistRevision + 1;
    const tmp = `${this.recoveryPath}.${process.pid}.${this._instanceId}.${gen}.tmp`;
    try {
      this._assertCurrentRevision();
      writeFileSync(tmp, JSON.stringify({ ...this.state, persistRevision: revision }), 'utf8');
      this._assertCurrentRevision();
      renameSync(tmp, this.recoveryPath);
      this._persistRevision = revision;
      this._saveDirty = false;
      this.persistenceError = null;
      this._clearSaveRetry();
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch {}
      throw error;
    }
  }

  _saveCriticalBestEffort() {
    if (this._readOnlyDueToCorruption || this._disposed) return;
    try {
      this._save();
    } catch (primaryError) {
      if (primaryError?.code === 'STALE_ACCOUNT_INDEX') {
        this._saveDirty = true;
        this.persistenceError = primaryError;
        return;
      }
      try {
        this._saveRecovery();
      } catch (recoveryError) {
        this._saveDirty = true;
        this.persistenceError = new AggregateError([primaryError, recoveryError], '账号状态未能持久化。');
        this._scheduleSaveRetry();
      }
    }
  }

  /** 高频统计写入走异步防抖原子落盘，避免每轮对话结束阻塞主事件循环 */
  _scheduleSave() {
    this._assertWritable();
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveDirty = true;
    const gen = ++this._saveGen;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = undefined;
      if (this._saveGen !== gen) return;
      const revision = this._persistRevision + 1;
      const serialized = JSON.stringify({ ...this.state, persistRevision: revision });
      const tmp = `${this.storePath}.${process.pid}.${this._instanceId}.${gen}.tmp`;
      const ensureDir = this._dirEnsured
        ? Promise.resolve()
        : mkdir(this.baseDir, { recursive: true }).then(() => {
            this._dirEnsured = true;
          });
      ensureDir
        .then(() => writeFile(tmp, serialized, 'utf8'))
        .then(() => {
          if (this._saveGen !== gen) return rm(tmp, { force: true }).catch(() => {});
          this._assertCurrentRevision();
          // The final rename is synchronous so a newer _save() cannot be
          // overtaken by an older asynchronous rename after the generation check.
          renameSync(tmp, this.storePath);
          this._persistRevision = revision;
          this._saveDirty = false;
          this.persistenceError = null;
          this._clearSaveRetry();
          try { rmSync(this.recoveryPath, { force: true }); } catch {}
        })
        .catch(() => {
          rm(tmp, { force: true }).catch(() => {});
          if (this._saveGen === gen) this._saveCriticalBestEffort();
        });
    }, 150);
    this._saveTimer.unref?.();
  }

  /** 将尚未落盘（含定时器待触发或异步飞行中）的写入立即同步刷盘（插件卸载/进程退出时兜底） */
  flush() {
    if (!this._saveTimer && !this._saveDirty) return;
    this._saveCriticalBestEffort();
  }

  dispose() {
    this.flush();
    this._disposed = true;
    this._clearSaveRetry();
  }

  list(now = new Date(), { includeCatalog = false } = {}) {
    const todayKey = getLocalDateKey(now);
    return {
      activeAccountId: this.state.activeAccountId,
      accounts: this.state.accounts.map((a) => {
        const base = includeCatalog ? { ...a } : (() => {
          const { cachedCatalog: _omit, ...rest } = a;
          return rest;
        })();
        return {
          ...base,
          authMeta: {
            authenticated: a?.authMeta?.authenticated === true,
            tierName: typeof a?.authMeta?.tierName === 'string' ? a.authMeta.tierName : '',
          },
          usage: normalizeAccountUsage(a?.usage, todayKey),
        };
      }),
    };
  }

  getActive() {
    return (
      this.state.accounts.find((a) => a.id === this.state.activeAccountId) ??
      this.state.accounts[0]
    );
  }

  /** 读取指定（或当前激活）账号的今日与累计 Token 用量快照 */
  getUsage(accountId, now = new Date()) {
    const acc = accountId
      ? this.state.accounts.find((a) => a.id === accountId)
      : this.getActive();
    const todayKey = getLocalDateKey(now);
    return normalizeAccountUsage(acc?.usage, todayKey);
  }

  /** 记录一轮真实 ACP Token 消耗到指定（或当前激活）账号 */
  recordUsage(usage, accountId, now = new Date(), cacheReadKnown) {
    if (!usage || typeof usage !== 'object') return this.getUsage(accountId, now);
    const acc = accountId
      ? this.state.accounts.find((a) => a.id === accountId)
      : this.getActive();
    if (!acc) return normalizeAccountUsage(undefined, getLocalDateKey(now));

    const todayKey = getLocalDateKey(now);
    const current = normalizeAccountUsage(acc.usage, todayKey);
    const toInt = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
    };
    const input = toInt(usage.inputTokens);
    const output = toInt(usage.outputTokens);
    const cacheRead = toInt(usage.cacheReadTokens);
    const cacheWrite = toInt(usage.cacheWriteTokens);
    const reasoning = toInt(usage.reasoningTokens);
    const total = Math.max(toInt(usage.totalTokens), input + cacheRead + cacheWrite + output);

    for (const bucket of [current.today, current.total]) {
      bucket.requests += 1;
      bucket.inputTokens += input;
      bucket.outputTokens += output;
      bucket.cacheReadTokens += cacheRead;
      bucket.cacheWriteTokens += cacheWrite;
      bucket.reasoningTokens += reasoning;
      bucket.totalTokens += total;
    }
    // ACP 传给宿主的规范化用量省略零值；显式回报的 0 仍属于有效样本。
    if (cacheReadKnown ?? (Number.isSafeInteger(usage.cacheReadTokens) && usage.cacheReadTokens >= 0)) {
      current.todayCache.requests += 1;
      current.todayCache.inputTokens += input;
      current.todayCache.cacheReadTokens += cacheRead;
      current.todayCache.cacheWriteTokens += cacheWrite;
    }
    current.lastUpdatedAt = now.toISOString();
    acc.usage = current;
    try {
      this._scheduleSave();
    } catch {
      // 持久化失败不阻断对话
    }
    return normalizeAccountUsage(acc.usage, todayKey);
  }

  /** 清零指定（或当前激活）账号的本地用量统计 */
  resetUsage(accountId, now = new Date()) {
    const acc = accountId
      ? this.state.accounts.find((a) => a.id === accountId)
      : this.getActive();
    const todayKey = getLocalDateKey(now);
    if (!acc) return normalizeAccountUsage(undefined, todayKey);
    const previous = acc.usage;
    acc.usage = {
      todayDate: todayKey,
      today: emptyUsageBucket(),
      todayCache: dailyCacheSample(),
      total: emptyUsageBucket(),
      lastUpdatedAt: now.toISOString(),
    };
    try {
      this._save();
    } catch (error) {
      acc.usage = previous;
      throw error;
    }
    return normalizeAccountUsage(acc.usage, todayKey);
  }

  /** 读取指定（或当前激活）账号持久化的认证与套餐快照（用于冷启动 0ms 展示状态栏） */
  getAuthMeta(accountId) {
    const acc = accountId
      ? this.state.accounts.find((a) => a.id === accountId)
      : this.getActive();
    return {
      authenticated: acc?.authMeta?.authenticated === true,
      tierName: typeof acc?.authMeta?.tierName === 'string' ? acc.authMeta.tierName : '',
    };
  }

  /** A disk snapshot is only a hint until the current process hears from ACP. */
  isAuthVerified(accountId) {
    const id = accountId || this.getActive()?.id;
    return Boolean(id && this.verifiedAuthAccountIds.has(id));
  }

  /** 更新指定（或当前激活）账号持久化的认证与套餐快照 */
  setAuthMeta(meta, accountId) {
    if (!meta || typeof meta !== 'object') return this.getAuthMeta(accountId);
    const acc = accountId
      ? this.state.accounts.find((a) => a.id === accountId)
      : this.getActive();
    if (!acc) return { authenticated: false, tierName: '' };
    if (meta.authenticated === true) this.verifiedAuthAccountIds.add(acc.id);
    else if (meta.authenticated === false) this.verifiedAuthAccountIds.delete(acc.id);

    const prev = this.getAuthMeta(acc.id);
    const next = {
      authenticated:
        typeof meta.authenticated === 'boolean' ? meta.authenticated : prev.authenticated,
      tierName:
        typeof meta.tierName === 'string' ? meta.tierName.trim() : prev.tierName,
    };
    if (prev.authenticated === next.authenticated && prev.tierName === next.tierName) {
      if (this._saveDirty) this._saveCriticalBestEffort();
      return next;
    }
    acc.authMeta = next;
    // 退出登录或认证失效时同步清空持久化模型目录，防止重启后误显示未登录账号的模型
    if (next.authenticated === false && acc.cachedCatalog) {
      delete acc.cachedCatalog;
    }
    this._saveCriticalBestEffort();
    return next;
  }

  /** 读取指定（或当前激活）账号持久化的模型目录（用于 DSH 重启后 0ms 秒显模型下拉框） */
  getCachedCatalog(accountId) {
    const acc = accountId
      ? this.state.accounts.find((a) => a.id === accountId)
      : this.getActive();
    if (!acc || acc.authMeta?.authenticated !== true) return undefined;
    const cat = acc.cachedCatalog;
    if (!cat || !Array.isArray(cat.models) || cat.models.length === 0) return undefined;
    return {
      models: cat.models,
      thinkingConfigOptionId:
        typeof cat.thinkingConfigOptionId === 'string' ? cat.thinkingConfigOptionId : undefined,
      updatedAt: typeof cat.updatedAt === 'string' ? cat.updatedAt : '',
    };
  }

  /** 持久化指定（或当前激活）账号的最新模型目录 */
  setCachedCatalog(catalog, accountId) {
    const acc = accountId
      ? this.state.accounts.find((a) => a.id === accountId)
      : this.getActive();
    if (!acc) return;
    if (!catalog || !Array.isArray(catalog.models) || catalog.models.length === 0) {
      if (acc.cachedCatalog) {
        delete acc.cachedCatalog;
        this._saveCriticalBestEffort();
      }
      return;
    }
    acc.cachedCatalog = {
      models: catalog.models,
      ...(catalog.thinkingConfigOptionId
        ? { thinkingConfigOptionId: catalog.thinkingConfigOptionId }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    this._saveCriticalBestEffort();
  }

  /** 新增独立账号并切换为当前账号 */
  add(rawLabel) {
    const idx = this.state.accounts.length + 1;
    const label = String(rawLabel ?? '').trim().slice(0, 60) || `账号 ${idx}`;
    const id = `acc_${randomUUID().replace(/-/gu, '').slice(0, 10)}`;
    const profileDir = join(this.baseDir, 'profiles', id);
    mkdirSync(profileDir, { recursive: true });

    const account = {
      id,
      label,
      profileDir,
      createdAt: new Date().toISOString(),
    };
    this.state.accounts.push(account);
    const previousActiveAccountId = this.state.activeAccountId;
    this.state.activeAccountId = id;
    try {
      this._save();
    } catch (error) {
      this.state.accounts.pop();
      this.state.activeAccountId = previousActiveAccountId;
      try {
        const managedParent = resolve(this.baseDir, 'profiles');
        const target = resolve(profileDir);
        const sameParent = process.platform === 'win32'
          ? dirname(target).toLowerCase() === managedParent.toLowerCase()
          : dirname(target) === managedParent;
        if (!sameParent || !/^acc_[a-f0-9]{10}$/u.test(id)) throw new Error('Unsafe new account path');
        rmSync(target, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], '账号保存失败，且新建目录清理失败。');
      }
      throw error;
    }
    return { ...account };
  }

  /** 切换当前激活账号 */
  switchTo(accountId) {
    const hit = this.state.accounts.find((a) => a.id === accountId);
    if (!hit) {
      throw new Error(`未找到指定账号：${accountId}`);
    }
    const previousActiveAccountId = this.state.activeAccountId;
    this.state.activeAccountId = hit.id;
    try {
      this._save();
    } catch (error) {
      this.state.activeAccountId = previousActiveAccountId;
      throw error;
    }
    return { ...hit };
  }

  /** Validate the exact managed directory before any process or filesystem cleanup. */
  validateRemoval(accountId) {
    if (accountId === 'default') {
      throw new Error('默认主账号不可删除，如需换号请使用「退出登录」。');
    }
    const account = this.state.accounts.find((a) => a.id === accountId);
    if (!account) {
      throw new Error(`未找到指定账号：${accountId}`);
    }
    if (!/^acc_[a-f0-9]{10}$/u.test(account.id)) {
      throw new Error('账号 ID 不属于插件托管目录，已停止删除。');
    }
    const actual = resolve(String(account.profileDir || ''));
    const expected = resolve(this.baseDir, 'profiles', account.id);
    const samePath = process.platform === 'win32'
      ? actual.toLowerCase() === expected.toLowerCase()
      : actual === expected;
    if (!samePath) throw new Error('账号目录与托管路径不一致，已停止删除。');
    return { ...account };
  }

  _removeProfileDir(profileDir) {
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  _stageProfileDir(srcDir, stagedDir, { maxRetries = 3, retryDelayMs = 50, renameImpl = renameSync } = {}) {
    const retryable = new Set(['EBUSY', 'EPERM', 'EACCES']);
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        renameImpl(srcDir, stagedDir);
        return;
      } catch (err) {
        if (!retryable.has(err?.code) || attempt >= maxRetries) {
          throw err;
        }
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs * (attempt + 1));
        } catch {
          // ignore if SharedArrayBuffer is unavailable
        }
      }
    }
  }

  _validatedPendingDeletion(entry) {
    if (!/^acc_[a-f0-9]{10}$/u.test(String(entry?.id || '')) ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(String(entry?.nonce || ''))) {
      throw new Error('待清理账号目录记录无效');
    }
    const expected = resolve(this.baseDir, 'profiles', `${entry.id}.pending-delete-${entry.nonce}`);
    const actual = resolve(String(entry.path || ''));
    const samePath = process.platform === 'win32'
      ? actual.toLowerCase() === expected.toLowerCase()
      : actual === expected;
    if (!samePath) throw new Error('待清理账号目录超出插件托管路径');
    return expected;
  }

  _removePendingDir(path) {
    return rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  /** Retry cleanup of profiles whose account records were already removed. */
  async retryPendingDeletions({ canCommit = () => true } = {}) {
    let cleaned = 0;
    let failed = 0;
    for (const entry of [...this.state.pendingDeletions]) {
      try {
        const path = this._validatedPendingDeletion(entry);
        await this._removePendingDir(path);
        if (!canCommit()) return { cleaned, failed, aborted: true };
        if (existsSync(path)) throw new Error('账号暂存目录未清理完成');
        this.state.pendingDeletions = this.state.pendingDeletions.filter((item) => item !== entry);
        this._saveCriticalBestEffort();
        cleaned++;
      } catch {
        failed++;
      }
    }
    return { cleaned, failed };
  }

  _schedulePendingCleanup(delayMs) {
    if (!this._cleanupEnabled || this._cleanupRunning || this._cleanupTimer ||
        this.state.pendingDeletions.length === 0) return;
    this._cleanupTimer = setTimeout(async () => {
      this._cleanupTimer = undefined;
      if (!this._cleanupEnabled) return;
      this._cleanupRunning = true;
      const epoch = this._cleanupEpoch;
      let failed = 0;
      try {
        ({ failed } = await this.retryPendingDeletions({
          canCommit: () => this._cleanupEnabled && this._cleanupEpoch === epoch,
        }));
      } catch {
        failed = 1;
      } finally {
        this._cleanupRunning = false;
        if (this._cleanupEnabled && this.state.pendingDeletions.length > 0) {
          this._cleanupDelayMs = failed
            ? Math.min(this._cleanupMaxDelayMs, this._cleanupDelayMs * 2)
            : this._cleanupMinDelayMs;
          this._schedulePendingCleanup(this._cleanupDelayMs);
        }
      }
    }, delayMs);
    this._cleanupTimer.unref?.();
  }

  startPendingCleanup({ minDelayMs = 10_000, maxDelayMs = 60_000 } = {}) {
    this._cleanupEpoch++;
    this._cleanupMinDelayMs = Math.max(1, Number(minDelayMs) || 10_000);
    this._cleanupMaxDelayMs = Math.max(this._cleanupMinDelayMs, Number(maxDelayMs) || 60_000);
    this._cleanupDelayMs = this._cleanupMinDelayMs;
    this._cleanupEnabled = true;
    this._schedulePendingCleanup(0);
    return () => this.stopPendingCleanup();
  }

  wakePendingCleanup() {
    if (!this._cleanupEnabled || this.state.pendingDeletions.length === 0) return;
    if (this._cleanupTimer) {
      clearTimeout(this._cleanupTimer);
      this._cleanupTimer = undefined;
    }
    this._cleanupDelayMs = this._cleanupMinDelayMs;
    this._schedulePendingCleanup(this._cleanupMinDelayMs);
  }

  stopPendingCleanup() {
    this._cleanupEpoch++;
    this._cleanupEnabled = false;
    if (this._cleanupTimer) clearTimeout(this._cleanupTimer);
    this._cleanupTimer = undefined;
  }

  /** Stage the profile until the account index is durably updated. */
  remove(accountId) {
    const removed = this.validateRemoval(accountId);
    const profileExisted = existsSync(removed.profileDir);
    const nonce = randomUUID();
    const stagedDir = `${removed.profileDir}.pending-delete-${nonce}`;
    if (profileExisted) this._stageProfileDir(removed.profileDir, stagedDir);
    const idx = this.state.accounts.findIndex((a) => a.id === accountId);
    const previousActiveAccountId = this.state.activeAccountId;
    this.state.accounts.splice(idx, 1);
    if (profileExisted) this.state.pendingDeletions.push({ id: removed.id, nonce, path: stagedDir });
    if (this.state.activeAccountId === accountId) {
      this.state.activeAccountId = this.state.accounts[0]?.id ?? 'default';
    }
    try {
      this._save();
    } catch (cause) {
      this.state.accounts.splice(idx, 0, removed);
      if (profileExisted) this.state.pendingDeletions.pop();
      this.state.activeAccountId = previousActiveAccountId;
      if (profileExisted) {
        try {
          renameSync(stagedDir, removed.profileDir);
        } catch (restoreError) {
          throw new AggregateError([cause, restoreError], '账号索引保存失败，账号目录恢复失败。');
        }
      }
      throw new Error('账号索引保存失败，账号及目录已恢复。', { cause });
    }
    let cleanupPending = false;
    if (profileExisted) {
      try {
        this._removeProfileDir(stagedDir);
        if (existsSync(stagedDir)) throw new Error('账号目录未清理完成，请重试删除。');
      } catch (cause) {
        cleanupPending = true;
        this.lastRemovalCleanupError = cause;
      }
      if (!cleanupPending) {
        this.state.pendingDeletions = this.state.pendingDeletions.filter((entry) => entry.path !== stagedDir);
        this._saveCriticalBestEffort();
      }
    }
    if (cleanupPending) this.wakePendingCleanup();
    return { ...this.getActive(), cleanupPending };
  }
}
