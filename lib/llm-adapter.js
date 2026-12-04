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
  sliceLatestTurnMessages,
  ToolCallStreamParser,
} from './tool-bridge.js';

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
    this.onCatalogRefreshed =
      typeof options.onCatalogRefreshed === 'function' ? options.onCatalogRefreshed : undefined;
    /** @type {Map<string, any[]>} */
    this.modelsByProfile = new Map();
    this.revalidatedProfiles = new Set();
    this.cachedModels = undefined;
    this.inflightCatalog = undefined;
    this.negativeCacheUntil = 0;
    this.thinkingConfigOptionId = undefined;
    this._hydrateFromDisk();
  }

  _profileKey() {
    return this.manager?.profileDir || 'default';
  }

  /** 从当前账号的持久化缓存 0ms 恢复模型目录（SWR 策略：先秒显，后台静默刷新） */
  _hydrateFromDisk() {
    const profileKey = this._profileKey();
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
    this.inflightCatalog = undefined;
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

  clearModels(all = false) {
    if (all) {
      this.modelsByProfile.clear();
      this.revalidatedProfiles.clear();
    } else {
      const key = this._profileKey();
      this.modelsByProfile.delete(key);
      this.revalidatedProfiles.delete(key);
      this.accountStore?.setCachedCatalog?.(undefined);
    }
    this.cachedModels = undefined;
    this.inflightCatalog = undefined;
    this.negativeCacheUntil = 0;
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
    this.cachedModels = undefined;
    this.inflightCatalog = undefined;
    this.negativeCacheUntil = 0;
    this.manager.resetStreamClient?.();
  }

  async refreshModels(signal) {
    this.modelsByProfile.delete(this._profileKey());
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
    const profileKey = this._profileKey();
    if (!forceRefresh && !this.modelsByProfile.has(profileKey)) {
      this._hydrateFromDisk();
    }
    const cachedForProfile = this.modelsByProfile.get(profileKey);
    if (cachedForProfile && !forceRefresh) {
      this.cachedModels = cachedForProfile;
      // SWR：如果是重启后首次从磁盘恢复的缓存，0ms 立刻返回的同时在后台静默向官方刷新一次最新目录
      if (!this.revalidatedProfiles.has(profileKey) && !this.inflightCatalog) {
        this.revalidatedProfiles.add(profileKey);
        const fingerprint = (list) =>
          JSON.stringify(list.map((m) => [m.id, m.name, (m.reasoning?.efforts ?? []).map((e) => e.id)]));
        const prevSig = fingerprint(cachedForProfile);
        queueMicrotask(() => {
          if (this._profileKey() !== profileKey) return;
          this._loadCatalog(true)
            .then((fresh) => {
              if (this._profileKey() !== profileKey) return;
              if (Array.isArray(fresh) && fresh.length > 0) {
                if (fingerprint(fresh) !== prevSig) {
                  this.onCatalogRefreshed?.();
                }
              } else if (this.accountStore?.getAuthMeta?.().authenticated === false) {
                // 后台刷新确认凭据已失效：清理内存残留模型并通知下拉框同步移除
                this.modelsByProfile.delete(profileKey);
                this.cachedModels = undefined;
                this.onCatalogRefreshed?.();
              }
            })
            .catch(() => {});
        });
      }
      return cachedForProfile;
    }
    if (!forceRefresh && Date.now() < this.negativeCacheUntil) return [];
    if (!forceRefresh && this.inflightCatalog) return await this.inflightCatalog;

    const run = (async () => {
      try {
        const rawCatalog = await this.manager.fetchCatalog({ cwd: this.defaultCwd, signal });
        const built = buildModelCatalog(rawCatalog);
        if (built.thinkingConfigOptionId) {
          this.thinkingConfigOptionId = built.thinkingConfigOptionId;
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
          this.negativeCacheUntil = 0;
          return built.models;
        }
      } catch {
        // 未登录或探测失败时启用 10 秒负缓存，避免频繁拉起子进程
      }

      this.negativeCacheUntil = Date.now() + NEGATIVE_CACHE_MS;
      return [];
    })();

    this.inflightCatalog = run;
    try {
      return await run;
    } finally {
      if (this.inflightCatalog === run) {
        this.inflightCatalog = undefined;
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
      (allowedToolNames.length > 0 ? createSessionToolTag() : DEFAULT_TOOL_TAG);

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
      const targetMessages = useMatched ? messages.slice(useMatched.deltaStart) : messages;
      const systemPromptAppend =
        useMatched || overridePrompt
          ? undefined
          : buildSystemPromptAppend({ systemPrompt, tools, toolTag: activeToolTag });
      const promptText = overridePrompt
        ? overridePrompt
        : useMatched
          ? buildIncrementalPrompt(targetMessages, activeToolTag)
          : buildConversationPrompt(messages, activeToolTag);
      const fallbackPrompt =
        useMatched || overridePrompt
          ? undefined
          : buildBridgePrompt({ systemPrompt, messages, tools, toolTag: activeToolTag });

      let imageBlocks = [];
      if (!overridePrompt) {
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
      const promptBlocks = [{ type: 'text', text: promptText }, ...imageBlocks];

      for await (const chunk of self.manager.streamTurn({
        prompt: promptText,
        fallbackPrompt,
        promptBlocks,
        systemPromptAppend,
        reuseSession: useMatched?.entry,
        systemToolsHash,
        messageHashes,
        toolTag: activeToolTag,
        onSessionEntry: (entry) => {
          lastSessionEntry = entry;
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
          yield* emitParsedEvents(parser.push(chunk.text));
        } else if (chunk.kind === 'usage' && chunk.usage) {
          turnUsage = chunk.usage;
        }
      }
    };

    try {
      yield* runOnce(this, matched);
    } catch (error) {
      // 若命中热会话但在首字输出前因服务端会话过期等原因失败，重置解析器并自动无感新建会话重发完整历史一次
      const isAbort = error?.name === 'AbortError' || signal?.aborted;
      if (matched && !isAbort && nextBlockIndex === 0) {
        activeToolTag = allowedToolNames.length > 0 ? createSessionToolTag() : DEFAULT_TOOL_TAG;
        parser = new ToolCallStreamParser(allowedToolNames, {
          toolTag: activeToolTag,
          deferMalformed: true,
        });
        turnUsage = undefined;
        malformedRaw = '';
        yield* runOnce(this, undefined);
      } else {
        throw error;
      }
    }

    yield* emitParsedEvents(parser.flush());

    // 若本轮尚未输出任何可见正文或工具调用且拦截到损坏的工具标签，在同一热会话静默纠错重试 1 次
    if (malformedRaw && !textBlock && !hasToolCalls && !signal?.aborted && lastSessionEntry) {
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
