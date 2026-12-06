import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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

function normalizeAccountUsage(raw, todayKey = getLocalDateKey()) {
  const sameDay = raw?.todayDate === todayKey;
  return {
    todayDate: todayKey,
    today: sameDay ? normalizeUsageBucket(raw?.today) : emptyUsageBucket(),
    total: normalizeUsageBucket(raw?.total),
    lastUpdatedAt: typeof raw?.lastUpdatedAt === 'string' ? raw.lastUpdatedAt : '',
  };
}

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
    this._saveTimer = undefined;
    this._saveGen = 0;
    this._saveDirty = false;
    this.state = this._load();
  }

  _defaultState() {
    return {
      activeAccountId: 'default',
      settings: {
        agyFastEnabled: true,
        autoFailoverEnabled: false,
      },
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
    try {
      if (existsSync(this.storePath)) {
        const parsed = JSON.parse(readFileSync(this.storePath, 'utf8'));
        if (parsed && Array.isArray(parsed.accounts) && parsed.accounts.length > 0) {
          const activeExists = parsed.accounts.some((a) => a.id === parsed.activeAccountId);
          return {
            activeAccountId: activeExists ? parsed.activeAccountId : parsed.accounts[0].id,
            settings: {
              agyFastEnabled: parsed.settings?.agyFastEnabled !== false,
              autoFailoverEnabled: parsed.settings?.autoFailoverEnabled === true,
            },
            accounts: parsed.accounts,
          };
        }
      }
    } catch {
      // 配置文件损坏时安全回退默认状态
    }
    return this._defaultState();
  }

  getSettings() {
    return {
      agyFastEnabled: this.state.settings?.agyFastEnabled !== false,
      autoFailoverEnabled: this.state.settings?.autoFailoverEnabled === true,
    };
  }

  setAgyFastEnabled(enabled) {
    this.state.settings = {
      ...(this.state.settings ?? {}),
      agyFastEnabled: Boolean(enabled),
    };
    this._save();
    return this.getSettings();
  }

  setAutoFailoverEnabled(enabled) {
    this.state.settings = {
      ...(this.state.settings ?? {}),
      autoFailoverEnabled: Boolean(enabled),
    };
    this._save();
    return this.getSettings();
  }

  _save() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = undefined;
    }
    const gen = ++this._saveGen;
    if (!this._dirEnsured) {
      mkdirSync(this.baseDir, { recursive: true });
      this._dirEnsured = true;
    }
    const tmp = `${this.storePath}.${process.pid}.${gen}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.state), 'utf8');
      renameSync(tmp, this.storePath);
      this._saveDirty = false;
    } catch (error) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      throw error;
    }
  }

  /** 高频统计写入走异步防抖原子落盘，避免每轮对话结束阻塞主事件循环 */
  _scheduleSave() {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveDirty = true;
    const gen = ++this._saveGen;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = undefined;
      if (this._saveGen !== gen) return;
      const serialized = JSON.stringify(this.state);
      const tmp = `${this.storePath}.${process.pid}.${gen}.tmp`;
      const ensureDir = this._dirEnsured
        ? Promise.resolve()
        : mkdir(this.baseDir, { recursive: true }).then(() => {
            this._dirEnsured = true;
          });
      ensureDir
        .then(() => writeFile(tmp, serialized, 'utf8'))
        .then(() => {
          if (this._saveGen !== gen) return rm(tmp, { force: true }).catch(() => {});
          return rename(tmp, this.storePath).then(() => {
            if (this._saveGen === gen) this._saveDirty = false;
          });
        })
        .catch(() => {
          rm(tmp, { force: true }).catch(() => {});
        });
    }, 150);
    this._saveTimer.unref?.();
  }

  /** 将尚未落盘（含定时器待触发或异步飞行中）的写入立即同步刷盘（插件卸载/进程退出时兜底） */
  flush() {
    if (!this._saveTimer && !this._saveDirty) return;
    try {
      this._save();
    } catch {
      // ignore
    }
  }

  list(now = new Date()) {
    const todayKey = getLocalDateKey(now);
    return {
      activeAccountId: this.state.activeAccountId,
      accounts: this.state.accounts.map((a) => ({
        ...a,
        authMeta: {
          authenticated: a?.authMeta?.authenticated === true,
          tierName: typeof a?.authMeta?.tierName === 'string' ? a.authMeta.tierName : '',
        },
        usage: normalizeAccountUsage(a?.usage, todayKey),
      })),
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
  recordUsage(usage, accountId, now = new Date()) {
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
    acc.usage = {
      todayDate: todayKey,
      today: emptyUsageBucket(),
      total: emptyUsageBucket(),
      lastUpdatedAt: now.toISOString(),
    };
    this._save();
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

  /** 更新指定（或当前激活）账号持久化的认证与套餐快照 */
  setAuthMeta(meta, accountId) {
    if (!meta || typeof meta !== 'object') return this.getAuthMeta(accountId);
    const acc = accountId
      ? this.state.accounts.find((a) => a.id === accountId)
      : this.getActive();
    if (!acc) return { authenticated: false, tierName: '' };

    const prev = this.getAuthMeta(acc.id);
    const next = {
      authenticated:
        typeof meta.authenticated === 'boolean' ? meta.authenticated : prev.authenticated,
      tierName:
        typeof meta.tierName === 'string' ? meta.tierName.trim() : prev.tierName,
    };
    if (prev.authenticated === next.authenticated && prev.tierName === next.tierName) {
      return next;
    }
    acc.authMeta = next;
    // 退出登录或认证失效时同步清空持久化模型目录，防止重启后误显示未登录账号的模型
    if (next.authenticated === false && acc.cachedCatalog) {
      delete acc.cachedCatalog;
    }
    try {
      this._save();
    } catch {
      // 持久化失败不阻断主流程
    }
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
        try {
          this._save();
        } catch {
          // ignore
        }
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
    try {
      this._save();
    } catch {
      // 持久化失败不阻断主流程
    }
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
    this.state.activeAccountId = id;
    this._save();
    return { ...account };
  }

  /** 切换当前激活账号 */
  switchTo(accountId) {
    const hit = this.state.accounts.find((a) => a.id === accountId);
    if (!hit) {
      throw new Error(`未找到指定账号：${accountId}`);
    }
    this.state.activeAccountId = hit.id;
    this._save();
    return { ...hit };
  }

  /** 移除指定账号（不允许删除默认主账号） */
  remove(accountId) {
    if (accountId === 'default') {
      throw new Error('默认主账号不可删除，如需换号请使用「退出登录」。');
    }
    const idx = this.state.accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) {
      throw new Error(`未找到指定账号：${accountId}`);
    }
    const [removed] = this.state.accounts.splice(idx, 1);
    if (this.state.activeAccountId === accountId) {
      this.state.activeAccountId = this.state.accounts[0]?.id ?? 'default';
    }
    this._save();

    try {
      if (removed.profileDir && removed.profileDir !== this.defaultProfileDir) {
        rmSync(removed.profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    } catch {
      // 忽略 Windows 文件锁导致的延迟清理错误
    }
    return this.getActive();
  }
}
