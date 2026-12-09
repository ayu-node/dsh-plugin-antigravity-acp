import {
  buildBridgePrompt,
  buildConversationPrompt,
  buildIncrementalPrompt,
  buildSystemPromptAppend,
  computeMessageHash,
  computeSystemToolsHash,
  createSessionToolTag,
  DEFAULT_TOOL_TAG,
  extractAcpImages,
  getProcessToolTag,
  rotateProcessToolTag,
  sliceLatestTurnMessages,
  ToolCallStreamParser,
} from './tool-bridge.js';
import { loadPersistedQuota } from './quota.js';
import { isAcpAuthFailure } from './acp-client.js';

/** 判断是否为限流或云端额度耗尽错误（仅此类错误触发自动切号，避免普通网络/参数错误误切） */
export function isRateLimitOrQuotaError(error) {
  const msg = String(error?.message ?? error ?? '');
  return /\b429\b|resource[ _-]?exhausted|rate[ _-]?limit|too many requests|quota(?:[ _-]?(?:exceeded|exhausted|limit))?|额度已达上限|请求过于频繁/iu.test(
    msg,
  );
}

function isAuthenticationError(error) {
  const msg = String(error?.message ?? error ?? '');
  return isAcpAuthFailure(msg);
}

const THIRD_PARTY_QUOTA_PREFIX = 'Third-party quota reached';
const THIRD_PARTY_QUOTA_MAX_CHARS = 300;

function quotaReplyBody(text) {
  return String(text ?? '').trimStart().replace(/^⚠\s*/u, '');
}

function formatThirdPartyQuotaError(text) {
  const reset = /Resets in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/iu.exec(text);
  const duration = reset
    ? [
        reset[1] ? `${reset[1]}小时` : '',
        reset[2] ? `${reset[2]}分` : '',
        reset[3] ? `${reset[3]}秒` : '',
      ].join('')
    : '';
  return `当前 Google 账号额度已达上限，请切换可用模型或账号后重试。${duration ? `预计 ${duration}后重置。` : ''}`;
}

/** 根据模型 ID 归类对应的云端额度分组 */
export function resolveQuotaGroupForModelId(modelId) {
  const raw = String(modelId || '');
  if (/claude|gpt|opus|sonnet/iu.test(raw)) return 'claudeGpt';
  return 'gemini';
}

const RATE_LIMIT_COOLDOWN_MS = 3 * 60 * 1000;

/**
 * 从多账号中按磁盘缓存余量与进程内 429 冷却表智能挑选下一个可用备用账号（优先有余量，排除最近确认耗尽或冷却中的账号）。
 * @param {{ accountStore: any, currentAccountId?: string, triedAccountIds?: Set<string>, model?: string, quotaCacheRoot?: string, rateLimitedUntilByAccount?: Map<string, number>, now?: number }} params
 */
export function pickFailoverAccount({
  accountStore,
  currentAccountId,
  triedAccountIds = new Set(),
  model,
  quotaCacheRoot,
  rateLimitedUntilByAccount,
  isAccountRemoving,
  now = Date.now(),
} = {}) {
  if (!accountStore || typeof accountStore.list !== 'function') return undefined;
  const listed = accountStore.list();
  const candidates = (listed?.accounts ?? []).filter(
    (acc) =>
      acc?.id &&
      acc.id !== currentAccountId &&
      !triedAccountIds.has(acc.id) &&
      !(typeof isAccountRemoving === 'function' && isAccountRemoving(acc.id)) &&
      acc.authMeta?.authenticated === true,
  );
  if (candidates.length === 0) return undefined;

  const group = resolveQuotaGroupForModelId(model);
  const FRESH_DEPLETED_MS = 5 * 60 * 1000;

  const scored = candidates.map((acc) => {
    const cooldownUntil = rateLimitedUntilByAccount?.get?.(acc.id) ?? 0;
    if (cooldownUntil > now) {
      return { acc, tier: 0, primary: 0, secondary: 0 };
    }
    const persisted = loadPersistedQuota(acc.profileDir, quotaCacheRoot);
    const rows = Array.isArray(persisted?.rows) ? persisted.rows.filter((r) => r.group === group) : [];
    const r5h = rows.find((r) => r.period === 'fiveHours');
    const rWeek = rows.find((r) => r.period === 'week');
    const updatedAtMs = persisted?.updatedAt ? Date.parse(persisted.updatedAt) : 0;
    const isFreshSnapshot = Number.isFinite(updatedAtMs) && now - updatedAtMs < FRESH_DEPLETED_MS;

    if (!r5h && !rWeek) {
      return { acc, tier: 1, primary: 0, secondary: 0 };
    }
    const depleted =
      Boolean(r5h?.disabled) ||
      Boolean(rWeek?.disabled) ||
      (r5h && r5h.remaining <= 0) ||
      (rWeek && rWeek.remaining <= 0);
    if (depleted) {
      return { acc, tier: isFreshSnapshot ? 0 : 1, primary: 0, secondary: 0 };
    }
    return {
      acc,
      tier: 2,
      primary: Number(r5h?.remaining ?? 0),
      secondary: Number(rWeek?.remaining ?? 0),
    };
  });

  // 排除最近 5 分钟内已确认额度耗尽/disabled 的账号（tier=0），避免无效切号再撞 429
  const viable = scored.filter((item) => item.tier > 0);
  if (viable.length === 0) return undefined;
  viable.sort((a, b) => b.tier - a.tier ||
    Number(accountStore.isAuthVerified?.(b.acc.id) === true) - Number(accountStore.isAuthVerified?.(a.acc.id) === true) ||
    b.primary - a.primary || b.secondary - a.secondary);
  return viable[0]?.acc;
}

export const ANTIGRAVITY_PROVIDER_ID = 'antigravity-acp';
const NEGATIVE_CACHE_MS = 10000;

const DEFAULT_EFFORTS = [
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
  { id: 'xhigh', name: 'Extra' },
];

/**
 * 将 agy.exe acp 返回的 configOptions + availableModels 整理为与 T3 Code 一致的干净模型目录：
 * - 优先使用 configOptions[id=model].options（如 8 个主模型）
 * - 根据 availableModels 精确推断每个模型实际支持的 thought_level 档位（如 Neon 4 档、Carbon 3 档、Orchestrator 无档位）
 *
 * @param {{ models?: any[], configOptions?: any[] }} catalog
 * @returns {{ models: any[], thinkingConfigOptionId?: string }}
 */
export function buildModelCatalog(catalog) {
  const configOptions = Array.isArray(catalog?.configOptions) ? catalog.configOptions : [];
  const rawAvailable = Array.isArray(catalog?.models) ? catalog.models : [];

  const modelOpt = configOptions.find(
    (opt) => opt?.id === 'model' || opt?.category === 'model',
  );
  const thoughtOpt = configOptions.find(
    (opt) =>
      opt?.id === 'thought_level' ||
      opt?.category === 'thought_level' ||
      /thought|think|reason|effort/iu.test(String(opt?.id ?? opt?.name ?? '')),
  );

  const globalEfforts =
    Array.isArray(thoughtOpt?.options) && thoughtOpt.options.length > 0
      ? thoughtOpt.options
          .map((opt) => ({
            id: String(opt?.value ?? opt?.id ?? '').trim(),
            name: String(opt?.name ?? opt?.label ?? opt?.value ?? '').trim(),
          }))
          .filter((opt) => opt.id)
      : DEFAULT_EFFORTS;

  const availableIds = new Set(
    rawAvailable.map((m) => String(m?.modelId ?? m?.id ?? '').trim()).filter(Boolean),
  );

  // 1. 优先走 configOptions.model（与 T3 Code 截图完全一致的分组主模型）
  if (Array.isArray(modelOpt?.options) && modelOpt.options.length > 0) {
    const grouped = [];
    for (const opt of modelOpt.options) {
      const id = String(opt?.value ?? opt?.id ?? '').trim();
      if (!id) continue;
      const name = String(opt?.name ?? opt?.label ?? id).trim();

      // 检查该主模型在 availableModels 中有哪些 `<id>-<effort>` 变体
      const matchedEfforts =
        availableIds.size > 0
          ? globalEfforts.filter((e) => availableIds.has(`${id}-${e.id}`))
          : globalEfforts;

      const defaultEffort =
        matchedEfforts.find((e) => e.id === 'medium')?.id ??
        matchedEfforts.find((e) => e.id === thoughtOpt?.currentValue)?.id ??
        matchedEfforts[0]?.id;

      grouped.push({
        provider: ANTIGRAVITY_PROVIDER_ID,
        id,
        name,
        context: { contextWindow: 1048576 },
        ...(matchedEfforts.length > 0
          ? {
              reasoning: {
                efforts: matchedEfforts,
                ...(defaultEffort ? { defaultEffort } : {}),
              },
              ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
            }
          : {}),
        inputModalities: ['text', 'image'],
        imageInput: true,
      });
    }
    return {
      models: grouped,
      thinkingConfigOptionId: thoughtOpt?.id ? String(thoughtOpt.id) : undefined,
    };
  }

  // 2. 兼容未返回 configOptions.model 的旧版输出
  const flat = rawAvailable
    .map((raw) => {
      const id = String(raw?.modelId ?? raw?.id ?? '').trim();
      if (!id) return undefined;
      const name = String(raw?.name ?? raw?.displayName ?? id).trim();
      const defaultEffort =
        globalEfforts.find((e) => e.id === 'medium')?.id ?? globalEfforts[0]?.id;
      return {
        provider: ANTIGRAVITY_PROVIDER_ID,
        id,
        name,
        context: { contextWindow: 1048576 },
        reasoning: {
          efforts: globalEfforts,
          ...(defaultEffort ? { defaultEffort } : {}),
        },
        ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
        inputModalities: ['text', 'image'],
        imageInput: true,
      };
    })
    .filter(Boolean);

  return {
    models: flat,
    thinkingConfigOptionId: thoughtOpt?.id ? String(thoughtOpt.id) : undefined,
  };
}

/**
 * 将官方 Antigravity CLI (agy acp) 注册为 DSH 原生 LlmAdapter：
 * - 出现在 DSH 原生模型下拉框（支持模型切换与 Thinking Level）
 * - 流式输出思考过程（reasoning-delta）与正文（text-delta）
 * - 通过 ToolCallStreamParser 桥接 DSH 工具调用，支持复杂编排（AgentTeams / 文件 / 终端 / MCP）
 */
export class AntigravityLlmAdapter {
  /**
   * @param {import('./acp-client.js').AntigravitySessionManager} manager
   * @param {{ cwd?: string }} [options]
   */
  constructor(manager, options = {}) {
    this.manager = manager;
    this.defaultCwd = options.cwd || process.cwd();
    this.readImage = options.readImage;
    this.accountStore = options.accountStore;
    this.quotaCacheRoot = options.quotaCacheRoot;
    this.onAutoFailover =
      typeof options.onAutoFailover === 'function' ? options.onAutoFailover : undefined;
    this.onCatalogRefreshed =
      typeof options.onCatalogRefreshed === 'function' ? options.onCatalogRefreshed : undefined;
    this.onAuthInvalidated =
      typeof options.onAuthInvalidated === 'function' ? options.onAuthInvalidated : undefined;
    this.isAccountRemoving =
      typeof options.isAccountRemoving === 'function' ? options.isAccountRemoving : undefined;
    /** @type {Map<string, any[]>} */
    this.modelsByProfile = new Map();
    this.revalidatedProfiles = new Set();
    /** 按 profileDir 维护的目录失效代数：认证撤销/清空目录递增，阻止迟到的 fetchCatalog 写回旧模型 */
    this.catalogGenByProfile = new Map();
    this.catalogAllGen = 0;
    this.cachedModels = undefined;
    /** 按 profileKey 分桶的在途目录查询，避免切号往返丢失 singleflight 复用 */
    this.inflightCatalogByProfile = new Map();
    /** 按 profileDir 分隔的负缓存截止时间，避免账号 A 延迟失败污染已切换的账号 B */
    this.negativeCacheUntilByProfile = new Map();
    /** 进程内 429 临时冷却表：刚触发限流的账号短时内不再被自动切回 */
    this.rateLimitedUntilByAccount = new Map();
    /** 按 profileKey 分桶的思考档位 configOptionId，防止跨账号串用 */
    this.thinkingConfigOptionIdByProfile = new Map();
    this._disposed = false;
    this._hydrateFromDisk();
  }

  get inflightCatalog() {
    return this.inflightCatalogByProfile.get(this._profileKey());
  }

  set inflightCatalog(value) {
    const key = this._profileKey();
    if (!value) this.inflightCatalogByProfile.delete(key);
    else this.inflightCatalogByProfile.set(key, value);
  }

  get thinkingConfigOptionId() {
    return this.thinkingConfigOptionIdByProfile.get(this._profileKey());
  }

  set thinkingConfigOptionId(value) {
    const key = this._profileKey();
    if (!value) this.thinkingConfigOptionIdByProfile.delete(key);
    else this.thinkingConfigOptionIdByProfile.set(key, value);
  }

  get negativeCacheUntil() {
    return this.negativeCacheUntilByProfile.get(this._profileKey()) ?? 0;
  }

  set negativeCacheUntil(value) {
    const key = this._profileKey();
    if (!value || value <= 0) {
      this.negativeCacheUntilByProfile.delete(key);
    } else {
      this.negativeCacheUntilByProfile.set(key, value);
    }
  }

  _profileKey() {
    return this.manager?.profileDir || 'default';
  }

  _getCatalogGen(profileKey) {
    return this.catalogGenByProfile.get(profileKey) ?? 0;
  }

  _bumpCatalogGen(profileKey) {
    const next = this._getCatalogGen(profileKey) + 1;
    this.catalogGenByProfile.set(profileKey, next);
    return next;
  }

  _isProfileAuthRevoked(profileKey = this._profileKey()) {
    if (!this.accountStore) return false;
    if (Array.isArray(this.accountStore.state?.accounts)) {
      const acc =
        this.accountStore.state.accounts.find((a) => a?.profileDir === profileKey) ||
        (profileKey === this._profileKey() ? this.accountStore.getActive?.() : undefined);
      return Boolean(acc && acc.authMeta?.authenticated === false);
    }
    if (profileKey === this._profileKey()) {
      return this.accountStore.getAuthMeta?.()?.authenticated === false;
    }
    return false;
  }

  /** 从当前账号的持久化缓存 0ms 恢复模型目录（SWR 策略：先秒显，后台静默刷新） */
  _hydrateFromDisk() {
    const profileKey = this._profileKey();
    if (this._isProfileAuthRevoked(profileKey)) {
      this.modelsByProfile.delete(profileKey);
      this.revalidatedProfiles.delete(profileKey);
      this.cachedModels = undefined;
      return;
    }
    if (this.modelsByProfile.has(profileKey)) {
      this.cachedModels = this.modelsByProfile.get(profileKey);
      return;
    }
    const persisted = this.accountStore?.getCachedCatalog?.();
    if (persisted?.models?.length > 0) {
      this.modelsByProfile.set(profileKey, persisted.models);
      this.cachedModels = persisted.models;
      if (persisted.thinkingConfigOptionId) {
        this.thinkingConfigOptionId = persisted.thinkingConfigOptionId;
      }
    }
  }

  /** 多账号切换时调用：0ms 恢复目标账号已缓存的模型目录，不再清空已有账号缓存 */
  syncProfile() {
    this.negativeCacheUntil = 0;
    this.cachedModels = this.modelsByProfile.get(this._profileKey());
    if (!this.cachedModels) {
      this._hydrateFromDisk();
    }
  }

  setImageReader(readImage) {
    this.readImage = readImage;
  }

  providerInfo(provider = ANTIGRAVITY_PROVIDER_ID) {
    return {
      id: provider,
      name: 'Antigravity',
      description: 'Google Antigravity（官方 agy acp 账号登录）',
    };
  }

  providerRetryPolicy(_provider) {
    return undefined;
  }

  imageRequestPricing(_provider, _model) {
    return undefined;
  }

  imageRequestTarget(_provider, _model) {
    return undefined;
  }

  invalidateProfileModels(profileDir = this._profileKey()) {
    const key = profileDir || 'default';
    this._bumpCatalogGen(key);
    this.modelsByProfile.delete(key);
    this.revalidatedProfiles.delete(key);
    this.inflightCatalogByProfile.delete(key);
    if (key === this._profileKey()) {
      this.cachedModels = undefined;
    }
  }

  clearModels(all = false) {
    if (all) {
      this.catalogAllGen += 1;
      this.modelsByProfile.clear();
      this.revalidatedProfiles.clear();
      this.negativeCacheUntilByProfile.clear();
      this.inflightCatalogByProfile.clear();
    } else {
      const key = this._profileKey();
      this._bumpCatalogGen(key);
      this.modelsByProfile.delete(key);
      this.revalidatedProfiles.delete(key);
      this.negativeCacheUntilByProfile.delete(key);
      this.inflightCatalogByProfile.delete(key);
      this.accountStore?.setCachedCatalog?.(undefined);
    }
    this.cachedModels = undefined;
  }

  resetConnections() {
    this.inflightCatalog = undefined;
    this.negativeCacheUntil = 0;
    this.manager.resetStreamClient?.();
  }

  notifyNetworkChange() {
    this.inflightCatalog = undefined;
    this.negativeCacheUntil = 0;
    this.manager.resetStreamClient?.();
  }

  dispose() {
    this._disposed = true;
    this.cachedModels = undefined;
    this.inflightCatalog = undefined;
    this.negativeCacheUntil = 0;
    this.manager.resetStreamClient?.();
  }

  async refreshModels(signal) {
    const profileKey = this._profileKey();
    this.modelsByProfile.delete(profileKey);
    this.revalidatedProfiles.delete(profileKey);
    this.cachedModels = undefined;
    this.inflightCatalog = undefined;
    this.negativeCacheUntil = 0;
    this.manager.resetStreamClient?.();
    return await this._loadCatalog(true, signal);
  }

  async listModels(_provider) {
    return await this._loadCatalog(false);
  }

  async resolveModel(provider, modelId, signal) {
    const models = await this._loadCatalog(false, signal);
    const hit = models.find((m) => m.id === modelId);
    if (hit) return { ...hit, provider };
    return {
      provider,
      id: modelId,
      name: modelId,
      context: { contextWindow: 1048576 },
      inputModalities: ['text', 'image'],
      imageInput: true,
    };
  }

  async prepareCall(provider, modelId, signal) {
    const model = await this.resolveModel(provider, modelId, signal);
    return {
      model,
      stream: (options) => this.stream({ ...options, model: modelId }),
    };
  }

  async _loadCatalog(forceRefresh = false, signal) {
    if (this._disposed) return [];
    const profileKey = this._profileKey();
    if (this._isProfileAuthRevoked(profileKey)) {
      this.modelsByProfile.delete(profileKey);
      this.revalidatedProfiles.delete(profileKey);
      this.cachedModels = undefined;
      if (!forceRefresh) {
        return [];
      }
    }
    if (!forceRefresh && !this.modelsByProfile.has(profileKey)) {
      this._hydrateFromDisk();
    }
    const cachedForProfile = this.modelsByProfile.get(profileKey);
    if (cachedForProfile && !forceRefresh) {
      this.cachedModels = cachedForProfile;
      // SWR：如果是重启后首次从磁盘恢复的缓存，0ms 立刻返回的同时在后台静默向官方刷新一次最新目录
      if (!this.revalidatedProfiles.has(profileKey) && !this.inflightCatalogByProfile.get(profileKey) &&
          Date.now() >= (this.negativeCacheUntilByProfile.get(profileKey) ?? 0)) {
        this.revalidatedProfiles.add(profileKey);
        const fingerprint = (list) =>
          JSON.stringify(list.map((m) => [m.id, m.name, (m.reasoning?.efforts ?? []).map((e) => e.id)]));
        const prevSig = fingerprint(cachedForProfile);
        queueMicrotask(() => {
          if (this._disposed || this._profileKey() !== profileKey) return;
          this._loadCatalog(true)
            .then((fresh) => {
              if (this._disposed || this._profileKey() !== profileKey) return;
              if (Array.isArray(fresh) && fresh.length > 0) {
                if (fingerprint(fresh) !== prevSig) {
                  this.onCatalogRefreshed?.();
                }
              } else if (this.accountStore?.getAuthMeta?.().authenticated === false) {
                // 后台刷新确认凭据已失效：清理内存残留模型并通知下拉框同步移除
                this.modelsByProfile.delete(profileKey);
                this.cachedModels = undefined;
                this.onCatalogRefreshed?.();
              } else {
                // A transient probe failure leaves disk auth unverified; retry after the negative-cache delay.
                this.revalidatedProfiles.delete(profileKey);
              }
            })
            .catch(() => { this.revalidatedProfiles.delete(profileKey); });
        });
      }
      return cachedForProfile;
    }
    if (!forceRefresh && Date.now() < (this.negativeCacheUntilByProfile.get(profileKey) ?? 0)) return [];
    const existingInflight = this.inflightCatalogByProfile.get(profileKey);
    if (!forceRefresh && !signal && existingInflight) return await existingInflight;

    if (forceRefresh) {
      // 强制刷新开始时递增目录代数，使同 profile 早先在途的普通探测与旧强刷全部失效，防止晚到结果覆盖新缓存或写入脏负缓存
      this._bumpCatalogGen(profileKey);
      this.negativeCacheUntilByProfile.delete(profileKey);
    }
    const genAtStart = this._getCatalogGen(profileKey);
    const allGenAtStart = this.catalogAllGen;
    let wasAborted = false;
    const run = (async () => {
      try {
        const rawCatalog = await this.manager.fetchCatalog({ cwd: this.defaultCwd, signal });
        // 查询在途期间若插件已卸载、该账号被撤销认证或清空目录，直接丢弃迟到结果，绝不写回内存与账号索引
        if (
          this._disposed ||
          this._getCatalogGen(profileKey) !== genAtStart ||
          this.catalogAllGen !== allGenAtStart ||
          this._isProfileAuthRevoked(profileKey)
        ) {
          return [];
        }
        const built = buildModelCatalog(rawCatalog);
        if (built.thinkingConfigOptionId) {
          this.thinkingConfigOptionIdByProfile.set(profileKey, built.thinkingConfigOptionId);
        }
        if (built.models.length > 0) {
          this.modelsByProfile.set(profileKey, built.models);
          this.revalidatedProfiles.add(profileKey);
          if (this._profileKey() === profileKey) {
            this.cachedModels = built.models;
            this.accountStore?.setCachedCatalog?.({
              models: built.models,
              thinkingConfigOptionId: built.thinkingConfigOptionId,
            });
          }
          this.negativeCacheUntilByProfile.delete(profileKey);
          return built.models;
        }
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          wasAborted = true;
        }
        // 未登录或探测失败时启用 10 秒负缓存，避免频繁拉起子进程
      }

      if (
        this._disposed ||
        wasAborted ||
        this._getCatalogGen(profileKey) !== genAtStart ||
        this.catalogAllGen !== allGenAtStart ||
        this._isProfileAuthRevoked(profileKey)
      ) {
        return [];
      }
      this.negativeCacheUntilByProfile.set(profileKey, Date.now() + NEGATIVE_CACHE_MS);
      return [];
    })();

    // 带调用方独立 AbortSignal 的请求不挂入共享 inflightCatalogByProfile，避免单方取消连带拖垮无 signal 的并发调用
    if (!signal) {
      this.inflightCatalogByProfile.set(profileKey, run);
    }
    try {
      return await run;
    } finally {
      if (this.inflightCatalogByProfile.get(profileKey) === run) {
        this.inflightCatalogByProfile.delete(profileKey);
      }
    }
  }

  /**
   * DSH 原生流式调用入口。
   * @param {any} options
   */
  async *stream(options) {
    const signal = options?.signal;
    const tools = Array.isArray(options?.tools) ? options.tools : [];
    const messages = Array.isArray(options?.messages) ? options.messages : [];
    const systemPrompt = options?.systemPrompt ?? options?.system;
    const allowedToolNames = tools.map((t) => t?.name).filter(Boolean);

    const systemToolsHash = computeSystemToolsHash({ systemPrompt, tools });
    const messageHashes = messages.map(computeMessageHash);
    const matched =
      typeof this.manager.matchWarmSession === 'function'
        ? this.manager.matchWarmSession({ systemToolsHash, messageHashes, messages })
        : undefined;

    const selectedModel =
      typeof options?.model === 'string' && options.model && options.model !== 'default'
        ? options.model
        : undefined;
    const reasoningEffort =
      options?.reasoningEffort ?? options?.reasoning?.effort ?? undefined;

    let activeToolTag =
      matched?.entry?.toolTag ||
      (typeof this.manager.peekPrewarmedToolTag === 'function'
        ? this.manager.peekPrewarmedToolTag({ systemToolsHash, cwd: this.defaultCwd })
        : undefined) ||
      (allowedToolNames.length > 0 ? getProcessToolTag() : DEFAULT_TOOL_TAG);

    let parser = new ToolCallStreamParser(allowedToolNames, {
      toolTag: activeToolTag,
      deferMalformed: true,
    });

    let nextBlockIndex = 0;
    let reasoningBlock = undefined;
    let textBlock = undefined;
    let hasToolCalls = false;
    let turnUsage = undefined;
    let malformedRaw = '';
    let lastSessionEntry = undefined;
    let lastSessionProfileDir = undefined;

    const closeReasoning = function* () {
      if (reasoningBlock && !reasoningBlock.closed) {
        reasoningBlock.closed = true;
        yield {
          type: 'block-end',
          index: reasoningBlock.index,
          block: { type: 'reasoning', text: reasoningBlock.text },
        };
      }
    };

    const closeText = function* () {
      if (textBlock && !textBlock.closed) {
        textBlock.closed = true;
        yield {
          type: 'block-end',
          index: textBlock.index,
          block: { type: 'text', text: textBlock.text },
        };
      }
    };

    const flushMalformedAsText = function* () {
      if (!malformedRaw) return;
      const pending = malformedRaw;
      malformedRaw = '';
      yield* closeReasoning();
      if (!textBlock || textBlock.closed) {
        textBlock = { index: nextBlockIndex++, text: '', closed: false };
        yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
      }
      textBlock.text += pending;
      yield { type: 'text-delta', index: textBlock.index, text: pending };
    };

    const emitParsedEvents = function* (events) {
      for (const evt of events) {
        if (evt.type === 'text') {
          if (!evt.text) continue;
          // 若此前暂存了损坏标签而后续又出现可见正文，先把暂存内容原样冲刷，防止丢字
          if (malformedRaw) yield* flushMalformedAsText();
          yield* closeReasoning();
          if (!textBlock || textBlock.closed) {
            textBlock = { index: nextBlockIndex++, text: '', closed: false };
            yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
          }
          textBlock.text += evt.text;
          yield { type: 'text-delta', index: textBlock.index, text: evt.text };
        } else if (evt.type === 'tool-call') {
          if (malformedRaw) yield* flushMalformedAsText();
          yield* closeReasoning();
          yield* closeText();
          hasToolCalls = true;
          const idx = nextBlockIndex++;
          yield { type: 'block-start', index: idx, blockType: 'tool-call' };
          yield {
            type: 'tool-call-delta',
            index: idx,
            id: evt.id,
            name: evt.name,
            argumentsDelta: evt.arguments,
          };
          yield {
            type: 'block-end',
            index: idx,
            block: {
              type: 'tool-call',
              id: evt.id,
              name: evt.name,
              arguments: evt.arguments,
            },
          };
        } else if (evt.type === 'malformed-tool-call') {
          // 尚未输出任何可见正文或工具调用时暂存坏标签，待本轮结束后尝试静默纠错 1 次；已有可见输出则原样回退显示
          if (!textBlock && !hasToolCalls && !malformedRaw) {
            malformedRaw = evt.raw;
          } else {
            yield* closeReasoning();
            if (!textBlock || textBlock.closed) {
              textBlock = { index: nextBlockIndex++, text: '', closed: false };
              yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
            }
            textBlock.text += evt.raw;
            yield { type: 'text-delta', index: textBlock.index, text: evt.raw };
          }
        }
      }
    };

    const runOnce = async function* (self, useMatched, overridePrompt) {
      let quotaProbe = '';
      let checkingQuota = true;
      const targetMessages = useMatched ? messages.slice(useMatched.deltaStart) : messages;
      const systemPromptAppend =
        useMatched || overridePrompt
          ? undefined
          : buildSystemPromptAppend({ systemPrompt, tools, toolTag: activeToolTag });
      const promptText = overridePrompt
        ? overridePrompt
        : useMatched
          ? buildIncrementalPrompt(targetMessages, activeToolTag, { asyncSpill: true })
          : buildConversationPrompt(messages, activeToolTag, { asyncArchive: true, asyncSpill: true });
      // 惰性构建 fallbackPrompt：仅在旧版 agy 不支持原生 systemPrompt.append 时才序列化完整历史与工具
      const fallbackPrompt =
        useMatched || overridePrompt
          ? undefined
          : () => buildBridgePrompt({ systemPrompt, messages, tools, toolTag: activeToolTag });

      const canDeferImages = Boolean(!overridePrompt && self.manager?.supportsDeferredImageBlocks === true);
      let imageBlocks = [];
      let imageBlocksPromise;
      if (!overridePrompt) {
        if (canDeferImages) {
          // 读图与 ACP 建连/建会话并行，消除多图首轮的串行等待
          imageBlocksPromise = extractAcpImages(
            sliceLatestTurnMessages(targetMessages),
            self.readImage,
            signal,
          );
          imageBlocksPromise.catch(() => {});
        } else {
          try {
            imageBlocks = await extractAcpImages(
              sliceLatestTurnMessages(targetMessages),
              self.readImage,
              signal,
            );
          } catch (error) {
            if (useMatched?.entry) useMatched.entry.busy = false;
            throw error;
          }
        }
      }
      const promptBlocks = [{ type: 'text', text: promptText }, ...imageBlocks];

      const attemptProfileDir = self.manager?.profileDir;
      if (attemptProfileDir && self.accountStore?.list) {
        const realAcc = self.accountStore.list().accounts.find((a) => a.profileDir === attemptProfileDir);
        if (realAcc?.id) {
          attemptAccountId = realAcc.id;
        }
      }
      for await (const chunk of self.manager.streamTurn({
        prompt: promptText,
        fallbackPrompt,
        promptBlocks,
        imageBlocksPromise,
        systemPromptAppend,
        reuseSession: useMatched?.entry,
        systemToolsHash,
        messageHashes,
        toolTag: activeToolTag,
        onSessionEntry: (entry) => {
          lastSessionEntry = entry;
          lastSessionProfileDir = attemptProfileDir;
        },
        model: selectedModel,
        reasoningEffort,
        thinkingConfigOptionId: self.thinkingConfigOptionId,
        cwd: self.defaultCwd,
        signal,
      })) {
        if (chunk.kind === 'thought' && chunk.text) {
          if (!reasoningBlock || reasoningBlock.closed) {
            yield* closeText();
            reasoningBlock = { index: nextBlockIndex++, text: '', closed: false };
            yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' };
          }
          reasoningBlock.text += chunk.text;
          yield { type: 'reasoning-delta', index: reasoningBlock.index, text: chunk.text };
        } else if (chunk.kind === 'text' && chunk.text) {
          if (checkingQuota) {
            quotaProbe += chunk.text;
            const body = quotaReplyBody(quotaProbe);
            if (
              !reasoningBlock &&
              quotaProbe.length <= THIRD_PARTY_QUOTA_MAX_CHARS &&
              (!body ||
                THIRD_PARTY_QUOTA_PREFIX.startsWith(body) ||
                body.startsWith(THIRD_PARTY_QUOTA_PREFIX))
            ) {
              continue;
            }
            checkingQuota = false;
            yield* emitParsedEvents(parser.push(quotaProbe));
            quotaProbe = '';
          } else {
            yield* emitParsedEvents(parser.push(chunk.text));
          }
        } else if (chunk.kind === 'usage' && chunk.usage) {
          turnUsage = chunk.usage;
        }
      }
      if (
        !reasoningBlock &&
        quotaProbe.length <= THIRD_PARTY_QUOTA_MAX_CHARS &&
        quotaReplyBody(quotaProbe).startsWith(THIRD_PARTY_QUOTA_PREFIX)
      ) {
        if (lastSessionEntry?.sessionId) {
          if (typeof self.manager.deleteWarmSession === 'function') {
            self.manager.deleteWarmSession(lastSessionEntry.sessionId, lastSessionProfileDir);
          } else {
            self.manager.warmSessions?.delete?.(lastSessionEntry.sessionId);
            self.manager._scheduleSavePersistedWarmSessions?.();
          }
        }
        throw new Error(formatThirdPartyQuotaError(quotaProbe));
      }
      if (quotaProbe) yield* emitParsedEvents(parser.push(quotaProbe));
    };

    const triedAccountIds = new Set();
    let attemptAccountId = this.accountStore?.getActive?.()?.id;
    if (attemptAccountId) triedAccountIds.add(attemptAccountId);

    let currentMatched = matched;
    let sameAccountRebuilt = false;
    let failoverCount = 0;

    while (true) {
      try {
        yield* runOnce(this, currentMatched);
        break;
      } catch (error) {
        const isAbort = error?.name === 'AbortError' || signal?.aborted;
        if (isAbort || nextBlockIndex !== 0) {
          throw error;
        }

        const isRateLimit = isRateLimitOrQuotaError(error);
        const isFailedBackupAuth = failoverCount > 0 && isAuthenticationError(error);
        if (isRateLimit && attemptAccountId) {
          this.rateLimitedUntilByAccount.set(attemptAccountId, Date.now() + RATE_LIMIT_COOLDOWN_MS);
        }
        if (isFailedBackupAuth && attemptAccountId) {
          const failedAcc = this.accountStore?.list?.()?.accounts?.find((a) => a.id === attemptAccountId);
          const failedProfileDir = failedAcc?.profileDir;
          this.accountStore?.setAuthMeta?.({ authenticated: false, tierName: '' }, attemptAccountId);
          if (failedProfileDir) {
            this.invalidateProfileModels(failedProfileDir);
          }
          this.onAuthInvalidated?.({ accountId: attemptAccountId, profileDir: failedProfileDir });
        }
        const autoFailoverOn = this.accountStore?.getSettings?.().autoFailoverEnabled === true;

        // 限流时切号；备用账号被 ACP 拒绝认证时跳过该账号并继续尝试。
        if ((isRateLimit || isFailedBackupAuth) && autoFailoverOn && this.accountStore) {
          const currentActive = this.accountStore.getActive?.();
          if (attemptAccountId) triedAccountIds.add(attemptAccountId);

          // 并发防双切：若另一路并发流已将全局激活账号切至一个本流尚未尝试过的已登录账号，直接复用该账号重试，不再跳号
          if (
            currentActive?.id &&
            currentActive.id !== attemptAccountId &&
            !triedAccountIds.has(currentActive.id) &&
            currentActive.authMeta?.authenticated === true
          ) {
            attemptAccountId = currentActive.id;
            triedAccountIds.add(currentActive.id);
            failoverCount += 1;
            activeToolTag = allowedToolNames.length > 0 ? rotateProcessToolTag() : DEFAULT_TOOL_TAG;
            parser = new ToolCallStreamParser(allowedToolNames, {
              toolTag: activeToolTag,
              deferMalformed: true,
            });
            turnUsage = undefined;
            malformedRaw = '';
            lastSessionEntry = undefined;
            currentMatched = undefined;
            sameAccountRebuilt = true;
            continue;
          }

          const fromAccount = currentActive;
          if (fromAccount?.id) triedAccountIds.add(fromAccount.id);
          const nextAccount = pickFailoverAccount({
            accountStore: this.accountStore,
            currentAccountId: fromAccount?.id,
            triedAccountIds,
            model: selectedModel,
            quotaCacheRoot: this.quotaCacheRoot,
            rateLimitedUntilByAccount: this.rateLimitedUntilByAccount,
            isAccountRemoving: this.isAccountRemoving,
          });
          if (nextAccount) {
            attemptAccountId = nextAccount.id;
            triedAccountIds.add(nextAccount.id);
            failoverCount += 1;
            try {
              if (this.onAutoFailover) {
                await this.onAutoFailover(nextAccount, { fromAccount, error, model: selectedModel });
              } else {
                this.accountStore.switchTo(nextAccount.id);
                this.manager.setProfileDir?.(nextAccount.profileDir);
                this.syncProfile();
              }
            } catch (switchErr) {
              throw new Error(
                `当前账号触发限流，自动切换至「${nextAccount.label || nextAccount.id}」失败：${switchErr?.message || String(switchErr)}`,
                { cause: error },
              );
            }
            activeToolTag = allowedToolNames.length > 0 ? rotateProcessToolTag() : DEFAULT_TOOL_TAG;
            parser = new ToolCallStreamParser(allowedToolNames, {
              toolTag: activeToolTag,
              deferMalformed: true,
            });
            turnUsage = undefined;
            malformedRaw = '';
            lastSessionEntry = undefined;
            currentMatched = undefined;
            sameAccountRebuilt = true;
            continue;
          }
          if (failoverCount > 0) {
            throw new Error(
              `已自动尝试 ${triedAccountIds.size} 个 Antigravity 账号，备用账号均不可用：${error?.message || String(error)}`,
              { cause: error },
            );
          }
        }

        // 2. 非限流场景：若命中热会话但在首字输出前因服务端会话过期等原因失败，重置解析器并无感新建会话重发 1 次
        if (currentMatched && !sameAccountRebuilt && !isRateLimit) {
          sameAccountRebuilt = true;
          currentMatched = undefined;
          activeToolTag = allowedToolNames.length > 0 ? createSessionToolTag() : DEFAULT_TOOL_TAG;
          parser = new ToolCallStreamParser(allowedToolNames, {
            toolTag: activeToolTag,
            deferMalformed: true,
          });
          turnUsage = undefined;
          malformedRaw = '';
          lastSessionEntry = undefined;
          continue;
        }

        throw error;
      }
    }

    yield* emitParsedEvents(parser.flush());

    // 若本轮尚未输出任何可见正文或工具调用且拦截到损坏的工具标签，在同一热会话静默纠错重试 1 次
    const canRepairSameAccount =
      !lastSessionProfileDir || this.manager?.profileDir === lastSessionProfileDir;
    if (
      malformedRaw &&
      !textBlock &&
      !hasToolCalls &&
      !signal?.aborted &&
      lastSessionEntry &&
      canRepairSameAccount
    ) {
      const repairPrompt = `上一条 <${activeToolTag}> 工具调用 JSON 格式无效或工具名不在清单中。请仅重新输出一个合法的 <${activeToolTag}>{"name":"工具名","arguments":{...}}</${activeToolTag}>，不要输出多余说明。`;
      const savedRaw = malformedRaw;
      malformedRaw = '';
      parser = new ToolCallStreamParser(allowedToolNames, {
        toolTag: activeToolTag,
        deferMalformed: false,
      });
      yield* closeReasoning();
      try {
        lastSessionEntry.busy = true;
        yield* runOnce(this, { entry: lastSessionEntry, deltaStart: messages.length }, repairPrompt);
        yield* emitParsedEvents(parser.flush());
      } catch {
        // 纠错重试失败则回退原样输出，绝不丢失内容
      } finally {
        lastSessionEntry.busy = false;
      }
      if (!textBlock && !hasToolCalls) {
        yield* closeReasoning();
        textBlock = { index: nextBlockIndex++, text: savedRaw, closed: false };
        yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
        yield { type: 'text-delta', index: textBlock.index, text: savedRaw };
      }
    } else if (malformedRaw && !textBlock && !hasToolCalls) {
      yield* closeReasoning();
      textBlock = { index: nextBlockIndex++, text: malformedRaw, closed: false };
      yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
      yield { type: 'text-delta', index: textBlock.index, text: malformedRaw };
    }

    yield* closeReasoning();
    yield* closeText();

    if (!textBlock && !hasToolCalls && nextBlockIndex > 0) {
      if (lastSessionEntry?.sessionId) {
        if (typeof this.manager.deleteWarmSession === 'function') {
          this.manager.deleteWarmSession(lastSessionEntry.sessionId, lastSessionProfileDir);
        } else {
          this.manager.warmSessions?.delete?.(lastSessionEntry.sessionId);
          this.manager._scheduleSavePersistedWarmSessions?.();
        }
      }
      throw new Error('Antigravity ACP 仅返回思考过程，未返回可见答复或工具调用；请重试并检查工具的完整注册名。');
    }
    if (nextBlockIndex === 0) {
      throw new Error('Antigravity ACP 返回了空响应，请重试或在「设置 -> Antigravity ACP」中检查账号状态。');
    }

    if (turnUsage) {
      yield {
        type: 'usage',
        usage: turnUsage,
      };
    }

    yield {
      type: 'finish',
      reason: { kind: hasToolCalls ? 'tool-calls' : 'stop' },
    };
  }
}
