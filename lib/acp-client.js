import { claimFlight, matchesFlight } from './services/llm/prewarm-handoff.js';
import { verifiedClockUpdate } from './tool-bridge.js';
import { StreamBuffer } from './services/llm/stream-buffer.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isOpenAcpVersion, killProcessTree, killProcessTreeAsync, locateAgyBinary, defaultProfileDir } from './agy-binary.js';
import {
  AntigravityAcpClient,
  extractGoogleAuthUrl,
  formatFriendlyAcpError,
  isAcpAuthFailure,
  normalizeAcpUsage,
  openExternalUrl,
  parseSessionUpdate,
  selectModel,
} from './transport/acp-rpc.js';

export {
  AntigravityAcpClient,
  extractGoogleAuthUrl,
  formatFriendlyAcpError,
  isAcpAuthFailure,
  normalizeAcpUsage,
  parseSessionUpdate,
};

const MAX_WARM_SESSIONS = 4;
const CAPACITY_COUNT = 8;
const CAPACITY_BYTES = 512 * 1024;
const LIVE_IDLE_MS = 15 * 60000;
const SPARE_TTL_MS = 10 * 60000;
const INDEX_IDLE_MS = 24 * 3600000;
const POOL_IDLE_MS = 90000;
const RECENT_SESSION_MS = 60 * 60000;
const MAX_POOLED_PROFILES = 3;
const defaultEfforts = new WeakMap();
const effortScope = (cwd, model) => JSON.stringify([cwd, model]);

// Observe session/new before explicit settings; never infer a model's default from an override.
function rememberDefaultEffort(client, cwd, model, effort) {
  if (!model) return;
  let defaults = defaultEfforts.get(client);
  if (!defaults) defaultEfforts.set(client, defaults = new Map());
  const key = effortScope(cwd, model);
  defaults.delete(key);
  defaults.set(key, effort);
  if (defaults.size > MAX_WARM_SESSIONS + CAPACITY_COUNT) defaults.delete(defaults.keys().next().value);
}

function hasBinding(entry) {
  return typeof entry?.hostSessionId === 'string' && entry.hostSessionId.trim() &&
    typeof entry.replyHash === 'string' && entry.replyHash.length > 0;
}

// 取消一个等待者，不取消共享初始化或其他等待者。
function waitForTurn(pending, signal) {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('Antigravity ACP 流式请求已取消', 'AbortError'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(pending).then(
      value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

// Bind the exact text used by session/new, including its original tag. Persist only
// the digest of the binding, never one more copy of the prompt per conversation.
function appendDigest(text) {
  if (typeof text !== 'string' || !text || text.length > 512_000) return undefined;
  return createHash('sha256').update(text).digest('hex');
}

function bindAppend(profile, entry, digest) {
  if (!digest || !entry.cwd || !entry.sessionId || !entry.systemToolsHash || !entry.toolTag) return undefined;
  return createHash('sha256').update(JSON.stringify([profile, entry.sessionId, entry.cwd,
    entry.systemToolsHash, entry.toolTag, entry.model, entry.reasoningEffort, digest])).digest('hex');
}

function appendMismatch(profile, entry, candidate) {
  if (!entry.appendProof) return 'proof_missing';
  if (!candidate) return 'template_missing';
  if (entry.cwd !== candidate.cwd) return 'cwd_mismatch';
  if (entry.toolTag !== candidate.toolTag) return 'tag_mismatch';
  if (entry.systemToolsHash !== candidate.systemToolsHash) return 'schema_mismatch';
  if (candidate.model && candidate.model !== entry.model) return 'model_mismatch';
  if (candidate.reasoningEffort && candidate.reasoningEffort !== entry.reasoningEffort) return 'effort_mismatch';
  if (bindAppend(profile, entry, appendDigest(candidate.systemPromptAppend)) !== entry.appendProof) return 'prefix_changed';
}

function readRestoreTemplate(profile) {
  try {
    const saved = JSON.parse(readFileSync(join(profile, 'prewarm-template.json'), 'utf8'));
    if (saved?.prewarmPolicy !== 'exclude-title-v1' || typeof saved.systemPromptAppend !== 'string' ||
        !Number.isSafeInteger(saved.savedAt) || saved.savedAt > Date.now()) return { reason: 'template_invalid' };
    if (Date.now() - saved.savedAt > 7 * 86400000) return { reason: 'template_expired' };
    return { saved };
  } catch (error) {
    return { reason: error?.code === 'ENOENT' ? 'template_missing' : 'template_invalid' };
  }
}

// 前台先验证当前完整前缀。仅在内容不符时检查同账号已有的模板，绝不以“最近”代替原始绑定。
function resolveAppend(profile, entry, candidate, background) {
  if (!entry.appendProof) return { reason: 'proof_missing' };
  if (background?.reason) return { reason: background.reason };
  const reason = appendMismatch(profile, entry, candidate);
  if (!reason) return { text: candidate.systemPromptAppend, reason: 'exact' };
  if (background || reason !== 'prefix_changed') return { reason };
  const fallback = readRestoreTemplate(profile);
  if (fallback.reason) return fallback;
  const mismatch = appendMismatch(profile, entry, fallback.saved);
  if (mismatch) return { reason: mismatch };
  const text = fallback.saved.systemPromptAppend;
  const clock = verifiedClockUpdate(text, candidate.systemPromptAppend);
  return clock ? { text, clock, reason: 'verified_template' } : { reason };
}

async function resumeBound(client, entry, profile, candidate, options, backgroundPlan) {
  const params = { ...options, sessionId: entry.sessionId, cwd: entry.cwd || options.cwd };
  const plan = client.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true
    ? (backgroundPlan ?? resolveAppend(profile, entry, candidate)) : { reason: 'unsupported' };
  if (plan.text) {
    try {
      const result = await client.resumeSession({ ...params, systemPromptAppend: plan.text });
      entry.resumeAppendBytes = Buffer.byteLength(plan.text);
      entry.resumeReason = plan.reason;
      return { result, clock: plan.clock };
    } catch (error) {
      // 只有明确拒绝参数才允许不带元数据重试；绝不重发用户问题。
      if (error?.rpcCode !== -32602 || options.signal?.aborted || client.closed) throw error;
      plan.reason = 'rejected';
    }
  }
  const result = await client.resumeSession(params);
  entry.resumeReason = plan.reason;
  entry.resumeAppendBytes = undefined;
  return { result };
}

// 只在 resume/prompt 明确拒绝该会话、且未收到任何输出时允许冷重建。
function sessionRejection(error) {
  if (error?.name === 'AbortError' ||
      !/^(?:ACP 错误 \[[^\]]+\]:\s*)?(?:session (?:has )?expired|session not found|unknown session|session (?:is )?no longer available)[.!]?$/iu
        .test(String(error?.message ?? '').trim())) return error;
  return Object.assign(new Error(error.message, { cause: error }), { code: 'ACP_SESSION_EXPIRED' });
}

/**
 * 管理多个 Antigravity ACP 会话与登录状态。
 */
export class AntigravitySessionManager {
  /**
   * @param {{
   *   binaryPath?: string,
   *   profileDir?: string,
   *   authMethod?: string,
   *   defaultTimeoutMs?: number,
   *   allowWrite?: boolean,
   * }} config
   */
  constructor(config = {}) {
    this.config = config;
    this.profileDir = config.profileDir?.trim() || defaultProfileDir();
    this.authMethod = config.authMethod || 'oauth-personal';
    this.defaultTimeoutMs = Math.max(10000, Number(config.defaultTimeoutMs) || 180000);
    this.hasConfiguredTimeout = config.defaultTimeoutMs != null;
    this.allowWrite = config.allowWrite === true;
    this.onUsage = typeof config.onUsage === 'function' ? config.onUsage : undefined;
    this.onAuthMetaChange =
      typeof config.onAuthMetaChange === 'function' ? config.onAuthMetaChange : undefined;

    /** @type {import('node:child_process').ChildProcess | undefined} */
    this.loginProcess = undefined;
    this.loginPromise = undefined;
    this.loginExpiryTimer = undefined;
    /** @type {AntigravityAcpClient | undefined} */
    this.streamClient = undefined;
    this.streamClientReady = undefined;
    this.lastAuthUrl = undefined;
    this.accountTier = '';
    /** @type {Map<string, { sessionId: string, hostSessionId: string, replyHash: string, systemToolsHash: string, messageHashes: string[], model?: string, reasoningEffort?: string, configOptions: any[], lastUsedAt: number, busy: boolean }>} */
    this.warmSessions = new Map();
    /** @type {Map<string, { streamClient: any, streamClientReady: any, warmSessions: Map<string, any>, prewarmedSession: any, prewarmTimer: any, prewarmInFlight: boolean, accountTier: string, lastUsedAt: number }>} */
    this.profilePool = new Map();
    /** @type {{ sessionId: string, systemToolsHash: string, cwd: string, model?: string, reasoningEffort?: string, configOptions: any[], createdAt: number } | undefined} */
    this.prewarmedSession = undefined;
    this.prewarmTimer = undefined;
    this.prewarmInFlight = false;
    this._warmFlight = undefined;
    this._prewarmState = 'empty';
    this._startupWarmup = undefined;
    this._creationTimes = new WeakMap();
    this._foreground = new Map();
    this._startupTimes = new WeakMap();
    this._resumeTimes = new WeakMap();
    this._warmSaveTimer = undefined;
    this._warmSaveGen = 0;
    this._warmSaveDirty = false;
    this._lastPrewarmTemplateSerialized = undefined;
    this._inFlightPrewarmTemplateKey = undefined;
    this._partnerAttempts = new WeakSet();
    this._prewarmTemplateGen = 0;
    this.cacheStats = { hits: 0, misses: 0 };
    /** 正在异步删号/销毁中的 profileDir 集合，阻止并发请求重建进程或回填入 profilePool */
    this.disposingProfiles = new Set();
    this.loggingOutProfiles = new Map();
    this.profileAuthGen = new Map();
    this.isInstallingBinary = false;
    this._binaryInstallPromise = undefined;
    this.loginState = {
      inProgress: false,
      authenticated: false,
      authorizationUrl: undefined,
      message: '',
      error: '',
    };
    this.supportsDeferredImageBlocks = true;
    this._loadPersistedWarmSessions();
  }

  _warmSessionsPath() {
    return join(this.profileDir, 'warm-sessions.json');
  }

  _prewarmTemplatePath() {
    return join(this.profileDir, 'prewarm-template.json');
  }

  _getAuthGen(profileDir) { return this.profileAuthGen.get(profileDir) ?? 0; }

  _bumpAuthGen(profileDir) {
    const next = this._getAuthGen(profileDir) + 1;
    this.profileAuthGen.set(profileDir, next);
    return next;
  }

  _canPublishAuth(profileDir, gen) {
    return this._getAuthGen(profileDir) === gen &&
      !this.loggingOutProfiles.has(profileDir) && !this.disposingProfiles.has(profileDir);
  }

  beginBinaryInstall() {
    if (this.isInstallingBinary) throw new Error('Antigravity CLI 正在安装中。');
    this.isInstallingBinary = true;
    let resolveBarrier;
    this._binaryInstallPromise = new Promise((resolve) => { resolveBarrier = resolve; });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.isInstallingBinary = false;
      this._binaryInstallPromise = undefined;
      resolveBarrier();
    };
  }

  _clearReloginState(ownerProfile) {
    if (this.profileDir !== ownerProfile || this.disposingProfiles.has(ownerProfile)) return;
    this.resetStreamClient();
    this._clearPersistedWarmSessions();
    this._clearPrewarmTemplate();
    this.onLoginSuccess?.(ownerProfile);
  }

  /** 异步持久化最近一次预热模板（仅含工具协议与偏好模型，不含任何聊天内容），供 DSH 重启后 0ms 预热首个新对话 */
  _savePrewarmTemplate({
    systemToolsHash,
    systemPromptAppend,
    cwd,
    toolTag,
    model,
    reasoningEffort,
    thinkingConfigOptionId,
  }) {
    if (!systemToolsHash || !cwd || this.disposingProfiles.has(this.profileDir)) return;
    if (typeof systemPromptAppend === 'string' && systemPromptAppend.length > 512_000) return;
    const ownerProfile = this.profileDir;
    const payload = {
      systemToolsHash,
      systemPromptAppend: typeof systemPromptAppend === 'string' ? systemPromptAppend : undefined,
      cwd,
      toolTag,
      model,
      reasoningEffort,
      thinkingConfigOptionId,
      savedAt: Date.now(),
      prewarmPolicy: 'exclude-title-v1',
    };
    const fingerprint = JSON.stringify({
      systemToolsHash: payload.systemToolsHash,
      cwd: payload.cwd,
      toolTag: payload.toolTag,
      model: payload.model,
      reasoningEffort: payload.reasoningEffort,
      thinkingConfigOptionId: payload.thinkingConfigOptionId,
      appendDigest: appendDigest(payload.systemPromptAppend),
    });
    const cacheKey = `${ownerProfile}\0${fingerprint}`;
    if (
      this._lastPrewarmTemplateSerialized === cacheKey ||
      this._inFlightPrewarmTemplateKey === cacheKey
    ) {
      return;
    }
    this._inFlightPrewarmTemplateKey = cacheKey;

    const serialized = JSON.stringify(payload);
    const target = join(ownerProfile, 'prewarm-template.json');
    const gen = ++this._prewarmTemplateGen;
    const tmp = `${target}.${process.pid}.${gen}.tmp`;
    if (this.disposingProfiles.has(ownerProfile)) return;
    mkdir(ownerProfile, { recursive: true })
      .then(() => this.disposingProfiles.has(ownerProfile) ? undefined : writeFile(tmp, serialized, 'utf8'))
      .then(() => {
        if (this.disposingProfiles.has(ownerProfile) || this.profileDir !== ownerProfile || this._prewarmTemplateGen !== gen) {
          return rm(tmp, { force: true }).catch(() => {});
        }
        return rename(tmp, target).then(() => {
          if (!this.disposingProfiles.has(ownerProfile) && this.profileDir === ownerProfile && this._prewarmTemplateGen === gen) {
            this._lastPrewarmTemplateSerialized = cacheKey;
          }
        });
      })
      .catch(() => {
        rm(tmp, { force: true }).catch(() => {});
      })
      .finally(() => {
        if (this._inFlightPrewarmTemplateKey === cacheKey) {
          this._inFlightPrewarmTemplateKey = undefined;
        }
      });
  }

  _clearPrewarmTemplate() {
    this._prewarmTemplateGen += 1;
    this._lastPrewarmTemplateSerialized = undefined;
    this._inFlightPrewarmTemplateKey = undefined;
    try {
      rmSync(this._prewarmTemplatePath(), { force: true });
    } catch {
      // ignore
    }
  }

  /** 只在启动时仍空闲、账号和连接均未变化时按模板预热。 */
  async startBackgroundWarmup(disposed) {
    const owner = this.profileDir, auth = this._getAuthGen(owner);
    if (disposed()) return;
    const connecting = this.ensureStreamClient();
    const startup = this._startupWarmup = { pending: 0, ready: false, disposed, owner, auth };
    try {
      startup.client = await connecting;
      if (this._startupWarmup !== startup) return;
      if (!startup.pending && !disposed() && owner === this.profileDir && this._canPublishAuth(owner, auth) &&
          startup.client === this.streamClient && !startup.client.closed && !this._refill && !this.prewarmTimer) {
        startup.restored = await this.preResumeLatestWarmSession().catch(() => false);
      }
    } finally {
      startup.ready = true;
      this._finishStartupWarmup(startup);
    }
  }

  // 恢复与前台请求谁先结束都可以。任一新对话成功即由它补位；全部中断才回到启动模板。
  _finishStartupWarmup(startup) {
    if (this._startupWarmup !== startup || !startup.ready || startup.pending) return;
    this._startupWarmup = undefined;
    const { client, owner, auth, disposed } = startup;
    if (!client || client.closed || client !== this.streamClient || owner !== this.profileDir ||
        disposed() || !this._canPublishAuth(owner, auth) || this._refill || this.prewarmTimer) return;
    // 恢复本身不延迟。仅给恢复后的首问留出短窗口，沿用现有可让行的补位定时器。
    this.prewarmFromPersistedTemplate(startup.restored ? 300 : 0);
  }

  prewarmFromPersistedTemplate(delayMs = 0) {
    if (this.loggingOutProfiles.has(this.profileDir) || this.disposingProfiles.has(this.profileDir) || this.isInstallingBinary) return false;
    if (this.config.disablePrewarm === true) return false;
    if (this.prewarmedSession || this.prewarmInFlight || this._refill || this.prewarmTimer) return false;
    if (!this.streamClient || this.streamClient.closed) return false;
    try {
      const p = this._prewarmTemplatePath();
      if (!existsSync(p)) { this._prewarmState = 'noTemplate'; return false; }
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
      if (
        // 旧模板未区分主对话和自动标题；只跳过，不删除用户文件。
        parsed?.prewarmPolicy !== 'exclude-title-v1' ||
        !parsed.systemToolsHash ||
        !parsed?.cwd ||
        Date.now() - (Number(parsed.savedAt) || 0) > maxAgeMs
      ) {
        this._prewarmState = parsed?.prewarmPolicy !== 'exclude-title-v1' ? 'legacy'
          : !parsed.systemToolsHash || !parsed.cwd ? 'invalid' : 'expired';
        return false;
      }
      this._schedulePrewarm({
        systemToolsHash: String(parsed.systemToolsHash),
        systemPromptAppend: typeof parsed.systemPromptAppend === 'string' ? parsed.systemPromptAppend : undefined,
        cwd: String(parsed.cwd),
        toolTag: typeof parsed.toolTag === 'string' ? parsed.toolTag : undefined,
        model: typeof parsed.model === 'string' ? parsed.model : undefined,
        reasoningEffort: typeof parsed.reasoningEffort === 'string' ? parsed.reasoningEffort : undefined,
        thinkingConfigOptionId:
          typeof parsed.thinkingConfigOptionId === 'string' ? parsed.thinkingConfigOptionId : undefined,
        delayMs,
        skipTemplateSave: true,
      });
      return true;
    } catch {
      this._prewarmState = 'invalid';
      return false;
    }
  }

  /** 从当前账号目录加载可跨重启恢复的热会话索引（24 小时内有效） */
  _loadPersistedWarmSessions() {
    try {
      const p = this._warmSessionsPath();
      if (!existsSync(p)) return;
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      const maxPersistMs = 24 * 60 * 60 * 1000;
      for (const item of parsed.slice(0, MAX_WARM_SESSIONS)) {
        if (
          !hasBinding(item) ||
          !item?.sessionId ||
          !item?.systemToolsHash ||
          !Array.isArray(item?.messageHashes) ||
          item.messageHashes.length === 0
        ) {
          continue;
        }
        const lastUsedAt = Number(item.lastUsedAt) || 0;
        if (now - lastUsedAt > maxPersistMs) continue;
        this.warmSessions.set(item.sessionId, {
          sessionId: String(item.sessionId),
          hostSessionId: item.hostSessionId,
          replyHash: item.replyHash,
          systemToolsHash: String(item.systemToolsHash),
          appendProof: typeof item.appendProof === 'string' && /^[a-f0-9]{64}$/u.test(item.appendProof) ? item.appendProof : undefined,
          messageHashes: item.messageHashes.map(String),
          model: typeof item.model === 'string' ? item.model : undefined,
          reasoningEffort: typeof item.reasoningEffort === 'string' ? item.reasoningEffort : undefined,
          cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
          toolTag: typeof item.toolTag === 'string' ? item.toolTag : undefined,
          configOptions: [],
          lastUsedAt,
          busy: false,
          needsResume: true,
        });
      }
    } catch {
      // 索引损坏时忽略，安全退回冷建会话
    }
  }

  /** 序列化当前热会话索引（纯内存计算） */
  _serializeWarmSessions(sessions = this.warmSessions) {
    const items = [];
    for (const entry of sessions.values()) {
      if (entry.capacityBytes || entry.busy || !hasBinding(entry) || !entry?.sessionId || !entry?.systemToolsHash || !entry?.messageHashes?.length) continue;
      items.push({
        sessionId: entry.sessionId,
        hostSessionId: entry.hostSessionId,
        replyHash: entry.replyHash,
        systemToolsHash: entry.systemToolsHash,
        appendProof: entry.appendProof,
        messageHashes: entry.messageHashes,
        model: entry.model,
        reasoningEffort: entry.reasoningEffort,
        cwd: entry.cwd,
        toolTag: entry.toolTag,
        lastUsedAt: entry.lastUsedAt,
      });
    }
    return JSON.stringify(items.slice(0, MAX_WARM_SESSIONS));
  }

  /** 持久化热会话索引以便 DSH 重启后通过 session/resume 恢复（同步原子写盘，用于切号/退出兜底） */
  _savePersistedWarmSessions() {
    if (this._warmSaveTimer) {
      clearTimeout(this._warmSaveTimer);
      this._warmSaveTimer = undefined;
    }
    const gen = ++this._warmSaveGen;
    if (this.disposingProfiles.has(this.profileDir)) { this._warmSaveDirty = false; return; }
    try {
      const serialized = this._serializeWarmSessions();
      if (this._lastWarmSessionsSerialized === serialized) {
        this._warmSaveDirty = false;
        return;
      }
      mkdirSync(this.profileDir, { recursive: true });
      const target = this._warmSessionsPath();
      const tmp = `${target}.${process.pid}.${gen}.tmp`;
      writeFileSync(tmp, serialized, 'utf8');
      renameSync(tmp, target);
      this._lastWarmSessionsSerialized = serialized;
      this._warmSaveDirty = false;
    } catch {
      // 写入失败不影响对话流
    }
  }

  /** 异步防抖持久化热会话索引，避免每轮对话结束阻塞主事件循环 */
  _scheduleSavePersistedWarmSessions() {
    if (this.disposingProfiles.has(this.profileDir)) return;
    if (this._warmSaveTimer) clearTimeout(this._warmSaveTimer);
    this._warmSaveDirty = true;
    const ownerProfile = this.profileDir;
    const gen = ++this._warmSaveGen;
    this._warmSaveTimer = setTimeout(() => {
      this._warmSaveTimer = undefined;
      if (this.disposingProfiles.has(ownerProfile) || this.profileDir !== ownerProfile || this._warmSaveGen !== gen) return;
      const serialized = this._serializeWarmSessions();
      if (this._lastWarmSessionsSerialized === serialized) {
        this._warmSaveDirty = false;
        return;
      }
      const target = join(ownerProfile, 'warm-sessions.json');
      const tmp = `${target}.${process.pid}.${gen}.tmp`;
      if (this.disposingProfiles.has(ownerProfile)) return;
      mkdir(ownerProfile, { recursive: true })
        .then(() => this.disposingProfiles.has(ownerProfile) ? undefined : writeFile(tmp, serialized, 'utf8'))
        .then(() => {
          if (this.disposingProfiles.has(ownerProfile) || this.profileDir !== ownerProfile || this._warmSaveGen !== gen) {
            return rm(tmp, { force: true }).catch(() => {});
          }
          return rename(tmp, target).then(() => {
            if (!this.disposingProfiles.has(ownerProfile) && this.profileDir === ownerProfile && this._warmSaveGen === gen) {
              this._lastWarmSessionsSerialized = serialized;
              this._warmSaveDirty = false;
            }
          });
        })
        .catch(() => {
          rm(tmp, { force: true }).catch(() => {});
        });
    }, 150);
    this._warmSaveTimer.unref?.();
  }

  _clearPersistedWarmSessions() {
    if (this._warmSaveTimer) {
      clearTimeout(this._warmSaveTimer);
      this._warmSaveTimer = undefined;
    }
    this._warmSaveGen += 1;
    this._warmSaveDirty = false;
    this._lastWarmSessionsSerialized = undefined;
    try {
      rmSync(this._warmSessionsPath(), { force: true });
    } catch {
      // ignore
    }
  }

  /** 清理后台预热的空白备用会话 */
  _clearPrewarmedSession() {
    this._refill = undefined;
    if (this.prewarmTimer) {
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = undefined;
    }
    this._releasePrewarmedSession();
  }

  // 发布或过期只释放现有空会话，不能清除较新的预热定时器。
  _releasePrewarmedSession() {
    const stale = this.prewarmedSession;
    this.prewarmedSession = undefined;
    if (stale?.sessionId && this.streamClient && !this.streamClient.closed) {
      this.streamClient.request('session/close', { sessionId: stale.sessionId }, 5000).catch(() => {});
    }
  }

  /** 查看当前是否有可复用的预热会话（只读，用于对齐其专属防碰撞 toolTag） */
  peekPrewarmedToolTag(query) {
    const {systemToolsHash, cwd} = query;
    const entry = this.prewarmedSession;
    if (!entry) return matchesFlight(this._warmFlight, query) ? this._warmFlight.toolTag : undefined;
    // 预热与主对话共用标签格式；实际取用时再次核对。
    const expired = Date.now() - entry.createdAt > SPARE_TTL_MS;
    if (expired || entry.systemToolsHash !== systemToolsHash || entry.cwd !== cwd) return undefined;
    return entry.toolTag;
  }

  /** 在空闲期后台预热 1 个零 Token 消耗的空白会话（并同步预设上次使用的模型与思考档位），新对话首轮可直接 0 RPC 接管 */
  _schedulePrewarm({
    systemToolsHash,
    systemPromptAppend,
    cwd,
    toolTag,
    model,
    reasoningEffort,
    thinkingConfigOptionId,
    delayMs = 300,
    skipTemplateSave = false,
  }) {
    if (this.config.disablePrewarm === true || this.loggingOutProfiles.has(this.profileDir) || this.disposingProfiles.has(this.profileDir) || this.isInstallingBinary) return;
    if (!systemToolsHash || !this.streamClient || this.streamClient.closed) return;
    if (!skipTemplateSave) {
      this._savePrewarmTemplate({
        systemToolsHash,
        systemPromptAppend,
        cwd,
        toolTag,
        model,
        reasoningEffort,
        thinkingConfigOptionId,
      });
    }
    // 后来的需求替代等待中的旧需求；仍然最多一个在途任务。
    if (this.prewarmTimer) clearTimeout(this.prewarmTimer);
    this.prewarmTimer = undefined;
    this._refill = undefined;
    if (this._warmFlight) this._warmFlight.next = undefined;
    const now = Date.now();
    if (
      !this.prewarmInFlight && this.prewarmedSession &&
      (!toolTag || this.prewarmedSession.toolTag === toolTag) &&
      this.prewarmedSession.systemToolsHash === systemToolsHash &&
      this.prewarmedSession.cwd === cwd &&
      (!model || this.prewarmedSession.model === model) &&
      (!reasoningEffort || this.prewarmedSession.reasoningEffort === reasoningEffort) &&
      now - this.prewarmedSession.createdAt < 8 * 60 * 1000
    ) {
      return;
    }
    const ownerProfile = this.profileDir;
    const generation = this._getAuthGen(ownerProfile);
    const scheduledClient = this.streamClient;
    this._refillDelay = Math.max(0, Number(delayMs) || 0);
    this._idleAfter = 0;
    this._refill = () => {
      if (this.config.disablePrewarm === true ||
        this.profileDir !== ownerProfile || this.streamClient !== scheduledClient ||
        this._getAuthGen(ownerProfile) !== generation ||
        this.loggingOutProfiles.has(ownerProfile) ||
        this.disposingProfiles.has(ownerProfile) ||
        this.isInstallingBinary ||
        !this.streamClient ||
        this.streamClient.closed
      ) {
        return;
      }
      if (this.prewarmInFlight) {
        if (this._warmFlight?.valid()) {
          this._warmFlight.next = {
            systemToolsHash, systemPromptAppend, cwd, toolTag, model, reasoningEffort, thinkingConfigOptionId,
            delayMs: 0, skipTemplateSave: true,
          };
        }
        return;
      }
      this.prewarmInFlight = true;
      const client = this.streamClient;
      const flight = this._warmFlight = {
        systemToolsHash, cwd, toolTag, model, reasoningEffort, thinkingConfigOptionId,
        started: performance.now(), expectedMs: this._creationTimes.get(client),
        valid: () => this._warmFlight === flight && this.profileDir === ownerProfile &&
          this.streamClient === client && !client.closed && !this.isInstallingBinary &&
          this._canPublishAuth(ownerProfile, generation),
      };
      const supportsAppend =
        client.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
      (async () => {
        const created = await client.newSession({
          cwd,
          systemPromptAppend: supportsAppend ? systemPromptAppend : undefined,
          timeoutMs: 25000,
        });
        if (!created?.sessionId || !flight.valid()) {
          // 中途切号或客户端已被替换时主动关闭孤儿会话（旧 client 可能仍在保活池中）
          if (created?.sessionId && !client.closed) {
            client.request('session/close', { sessionId: created.sessionId }, 5000).catch(() => {});
          }
          return;
        }
        flight.configuring = true;
        this._creationTimes.set(client, performance.now() - flight.started);
        const configOptions = Array.isArray(created.configOptions) ? created.configOptions : [];
        const modelConfigOpt = configOptions.find(
          (o) => o?.id === 'model' || o?.category === 'model',
        );
        const thoughtConfigOpt = configOptions.find(
          (o) =>
            o?.id === thinkingConfigOptionId ||
            o?.id === 'thought_level' ||
            o?.category === 'thought_level' ||
            /thought|think|reason|effort/iu.test(String(o?.id ?? o?.name ?? '')),
        );
        let currentModel = modelConfigOpt?.currentValue ?? created?.models?.currentModelId;
        let currentThought = thoughtConfigOpt?.currentValue;
        rememberDefaultEffort(client, cwd, currentModel, currentThought);

        // 后台提前配好上次使用的模型与思考档位，新对话首轮免去 1~2 次串行配置 RPC
        if (model && currentModel !== model) {
          try {
            await selectModel(client, created.sessionId, modelConfigOpt?.id, model);
            currentModel = model;
          } catch {
            if (!client.closed) client.request('session/close', { sessionId: created.sessionId }, 5000).catch(() => {});
            return;
          }
        }
        if (
          reasoningEffort &&
          thoughtConfigOpt?.id &&
          currentThought !== reasoningEffort &&
          !client.closed &&
          flight.valid()
        ) {
          try {
            await client.request(
              'session/set_config_option',
              { sessionId: created.sessionId, configId: thoughtConfigOpt.id, value: reasoningEffort },
              15000,
            );
            currentThought = reasoningEffort;
          } catch {
            // ignore
          }
        }
        if (!flight.valid()) {
          if (!client.closed) {
            client.request('session/close', { sessionId: created.sessionId }, 5000).catch(() => {});
          }
          return;
        }
        const entry = {
          sessionId: created.sessionId,
          systemToolsHash,
          cwd,
          toolTag,
          appendDigest: supportsAppend ? appendDigest(systemPromptAppend) : undefined,
          usedSystemPromptAppend: Boolean(supportsAppend && systemPromptAppend),
          model: currentModel,
          reasoningEffort: currentThought,
          configOptions,
          createdAt: Date.now(),
        };
        flight.finished = true;
        this._prewarmState = 'empty';
        if (!flight.offer?.(entry)) {
          this._releasePrewarmedSession();
          this.prewarmedSession = entry;
          this._scheduleIdleSweep();
          if (flight.afterWarmup) {
            setImmediate(() => {
              if (this.prewarmedSession === entry) flight.afterWarmup();
            });
          }
        }
      })()
        .catch(() => {}) // 预热失败不阻断前台
        .finally(() => {
          flight.offer?.();
          if (this._warmFlight === flight) {
            if (!flight.finished) this._prewarmState = 'failed';
            const next = flight.valid() && flight.next;
            this._warmFlight = undefined;
            this.prewarmInFlight = false;
            if (next) this._schedulePrewarm(next);
          }
        });
    };
    this._armRefill(this._refillDelay);
  }

  // 一个账号最多保留最后一个补位需求。不轮询，不抢占已经发出的 RPC。
  _armRefill(delayMs) {
    const launch = this._refill;
    if (!launch || this.prewarmTimer || this._foreground.has(this.profileDir)) return;
    const timer = this.prewarmTimer = setTimeout(() => {
      if (this.prewarmTimer !== timer) return;
      this.prewarmTimer = undefined;
      if (this._refill !== launch || this._foreground.has(this.profileDir)) return;
      const remaining = this._idleAfter - performance.now();
      if (remaining > 0) return this._armRefill(Math.ceil(remaining));
      this._refill = undefined;
      launch();
    }, Math.max(0, Number(delayMs) || 0));
    timer.unref?.();
  }

  /** 尝试消费与当前工作区、系统指令指纹及工具标签完全匹配的预热空白会话 */
  _takePrewarmedSession({ systemToolsHash, cwd, toolTag }) {
    const entry = this.prewarmedSession;
    if (!entry) return undefined;
    const expired = Date.now() - entry.createdAt > SPARE_TTL_MS;
    const tagMismatch = Boolean(entry.toolTag && toolTag && entry.toolTag !== toolTag);
    if (expired || entry.systemToolsHash !== systemToolsHash || entry.cwd !== cwd || tagMismatch) {
      this._prewarmState = expired ? 'expired' : 'mismatch';
      if (expired) {
        this._releasePrewarmedSession();
        this._scheduleIdleSweep();
      }
      return undefined;
    }
    this._prewarmState = 'empty';
    this.prewarmedSession = undefined;
    this._scheduleIdleSweep();
    return entry;
  }

  /** 获取运行态与缓存统计信息（供设置页展示） */
  getRuntimeStats() {
    return {
      streamClientAlive: Boolean(this.streamClient && !this.streamClient.closed),
      warmSessions: [...this.warmSessions.values()].filter(entry => !entry.idleReleased).length,
      cacheHits: this.cacheStats.hits,
      cacheMisses: this.cacheStats.misses,
      tierName: this.accountTier || '',
    };
  }

  // 对同一 CLI 最多安排一次。只持有会话绑定，不让后台预热引用整轮消息或附件。
  _schedulePartnerResume(client, source, owner, generation, previousUse) {
    if (this._partnerAttempts.has(client) || this.config.disablePrewarm === true) return;
    this._partnerAttempts.add(client);
    const target = this._resumeCandidate(source, previousUse);
    if (!target) return;
    const pendingSpare = this._refill;
    const whenIdle = () => {
      if (client !== this.streamClient || client.closed || client.pending?.size ||
          client.updateListeners.size || this.prewarmInFlight || this._foreground.has(owner) ||
          (this._refill && this._refill !== pendingSpare) || (this.prewarmTimer && !this._refill) ||
          owner !== this.profileDir || !this._canPublishAuth(owner, generation) ||
          this.warmSessions.get(source.sessionId) !== source) return;
      // 先完成双会话交接，再补空白会话；前台仍可直接加入预恢复。
      this._pauseRefill(owner);
      this.preResumeLatestWarmSession(source, target, previousUse).catch(() => {})
        .finally(() => this._releaseRefill(owner));
    };
    // 短答复先完成：仅在原预热成功、未被前台接管且没有新预热需求时交接。
    const flight = this._warmFlight;
    // 只保留到下一轮检查：unref 后空闲循环可能等到下一次 I/O 才开始恢复。
    if (!this.prewarmInFlight) setImmediate(whenIdle);
    else if (flight?.valid() && !flight.offer && !flight.next) flight.afterWarmup = whenIdle;
  }

  _resumeCandidate(partnerOf, previousUse) {
    const now = Date.now();
    const minute = 60000;
    const maxPreResumeAgeMs = partnerOf ? 30 * minute : RECENT_SESSION_MS;
    let latest;
    for (const entry of this.warmSessions.values()) {
      if (partnerOf && (entry.busy || entry.preResumePromise)) return;
      if (entry.capacityBytes || !hasBinding(entry) || !entry.needsResume || entry.busy || entry.preResumePromise || entry.idleClose) continue;
      if (now - (entry.lastUsedAt || 0) > maxPreResumeAgeMs) continue;
      if (!latest || (entry.lastUsedAt || 0) > (latest.lastUsedAt || 0)) {
        latest = entry;
      }
    }
    if (!latest) return;
    // 超出常规 10 分钟，只在两条已有多轮历史的会话此前紧邻使用时交接。
    // 先选最近一条再核验，不跳过不合格的目标去唤醒更早的第三条。
    if (partnerOf && now - latest.lastUsedAt > 10 * minute &&
        !(latest.messageHashes?.length >= 3 && previousUse <= now &&
          previousUse >= latest.lastUsedAt && previousUse - latest.lastUsedAt <= 2 * minute)) return;
    if (partnerOf && (!latest.appendProof || latest.hostSessionId === partnerOf.hostSessionId ||
        latest.systemToolsHash !== partnerOf.systemToolsHash || latest.cwd !== partnerOf.cwd ||
        latest.model !== partnerOf.model || latest.reasoningEffort !== partnerOf.reasoningEffort ||
        latest.lastUsedAt > now || latest.toolTag !== partnerOf.toolTag)) return;
    return latest;
  }

  /**
   * 重启后台静默预恢复最近 1 条 1 小时内活跃的持久化热会话（零 Token 消耗），
   * 让 DSH 重启后续聊首句直接省去 session/resume 往返延迟。
   */
  async preResumeLatestWarmSession(partnerOf, expected, previousUse) {
    if (this.loggingOutProfiles.has(this.profileDir) || this.disposingProfiles.has(this.profileDir) || this.isInstallingBinary) return false;
    if (this.config.disablePrewarm === true) return false;
    const client = this.streamClient;
    if (!client || client.closed) return false;
    const ownerProfile = this.profileDir;
    const authGenAtStart = this._getAuthGen(ownerProfile);
    const latest = this._resumeCandidate(partnerOf, previousUse);
    // 等待期间若用户已回到目标会话、绑定被替换或过期，不得顺延到第三个会话。
    if (!latest || (expected && latest !== expected)) return false;

    // 不设 latest.busy = true，避免用户重启后立即发首句时被 matchWarmSession 跳过而退回冷建；
    // 改为挂在 latest.preResumePromise 上，供首句 streamTurn 直接复用等待。
    const task = (async () => {
      try {
        const template = latest.appendProof ? readRestoreTemplate(ownerProfile) : {};
        // 同一快照只算一次绑定摘要。相邻会话必须精确匹配；不跨请求缓存校验结果。
        const plan = resolveAppend(ownerProfile, latest, template.saved, template);
        if (partnerOf && !plan.text) return false;
        const backgroundAt = performance.now();
        const { result: resumed } = await resumeBound(client, latest, ownerProfile, template.saved,
          { cwd: process.cwd(), timeoutMs: 15000 }, plan);
        if (client.closed || this.streamClient !== client || this.profileDir !== ownerProfile) {
          return false;
        }
        const configOptions = Array.isArray(resumed?.configOptions) ? resumed.configOptions : [];
        latest.needsResume = false;
        latest.idleReleased = false;
        latest.preResumed = true;
        this._resumeTimes.set(latest, Math.round(performance.now() - backgroundAt));
        latest.preResumedAt = Date.now();
        latest.configOptions = configOptions;
        latest.model =
          configOptions.find((o) => o?.id === 'model' || o?.category === 'model')?.currentValue ??
          resumed?.models?.currentModelId;
        latest.reasoningEffort =
          configOptions.find((o) => o?.id === 'thought_level' || o?.category === 'thought_level')
            ?.currentValue ?? latest.reasoningEffort;
        const resumedTier = resumed?._meta?.antigravity?.tier?.name;
        if (typeof resumedTier === 'string' && resumedTier.trim() && this._canPublishAuth(ownerProfile, authGenAtStart)) {
          this.accountTier = resumedTier.trim();
          this.onAuthMetaChange?.({ authenticated: true, tierName: this.accountTier }, ownerProfile);
        }
        return true;
      } catch {
        // 预恢复失败静默保留原状态，首句时再按既有逻辑无感重建
        return false;
      }
    })();
    latest.preResumePromise = task;
    try { return await task; } finally {
      if (latest.preResumePromise === task) latest.preResumePromise = undefined;
      if (this.warmSessions.get(latest.sessionId) === latest) this._scheduleIdleSweep();
    }
  }

  _cancelIdleSweep() {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = undefined;
  }

  // 只保留一个最近到期的闹钟，不依赖用量面板是否可见，不周期轮询。
  _scheduleIdleSweep() {
    let next = Infinity;
    const now = Date.now();
    // 附件等待或取消可能解锁而没有 settle；只对已到期且占用中的条目延后复查。
    const consider = (entry, due) => {
      if (!Number.isFinite(due)) return;
      if (due <= now && (entry.busy || entry.preResumePromise)) due = now + POOL_IDLE_MS;
      next = Math.min(next, due);
    };
    // 空白预热沿用严格大于 10 分钟的过期边界，共用最近一次闲置唤醒。
    const spare = this.prewarmedSession;
    if (spare) consider(spare, spare.createdAt + SPARE_TTL_MS + 1);
    for (const e of this.warmSessions.values()) {
      const since = !e.needsResume && e.preResumed ? e.preResumedAt ?? e.lastUsedAt : e.lastUsedAt;
      consider(e, since + (e.capacityBytes ? RECENT_SESSION_MS : e.needsResume ? INDEX_IDLE_MS : LIVE_IDLE_MS) + 1);
    }
    for (const slot of this.profilePool.values()) {
      if (!slot || !Number.isFinite(slot.lastUsedAt)) continue;
      const due = slot.lastUsedAt + POOL_IDLE_MS;
      if (slot.prewarmedSession?.sessionId) next = Math.min(next, due);
      for (const e of slot.warmSessions?.values() ?? []) {
        if (!e.needsResume) {
          consider(e, Math.max(due, e.lastUsedAt + POOL_IDLE_MS + 1));
        }
      }
    }
    if (this._idleTimer && this._idleDue === next) return;
    this._cancelIdleSweep();
    if (!Number.isFinite(next)) return;
    this._idleDue = next;
    const timer = this._idleTimer = setTimeout(() => {
      if (this._idleTimer !== timer) return;
      this._idleTimer = undefined;
      this._evictExpiredSessions();
    }, Math.min(INDEX_IDLE_MS, Math.max(1, next - Date.now())));
    timer.unref?.();
  }

  // A capacity return must use the existing exact match, close barrier and resume path.
  // Keep a small, RAM-only descriptor; never keep the tool schema or an extra client.
  _parkForCapacity(entry) {
    const owner = this.warmSessions;
    const client = this.streamClient;
    const { sessionId, hostSessionId, replyHash, systemToolsHash, messageHashes, appendProof,
      cwd, toolTag, model, reasoningEffort, lastUsedAt } = entry;
    owner.delete(sessionId);
    if (!client || client.closed || entry.idleClose) return;
    // A restored index may be displaced before its first use. It has no
    // active session to close; keep its exact binding in the same RAM budget.
    const closing = entry.needsResume ? undefined :
      client.request('session/close', { sessionId }, 5000).then(() => true, () => false);
    if (!client.initResult?.agentCapabilities?.sessionCapabilities?.resume ||
        !hasBinding(entry) || !appendProof || !messageHashes?.length ||
        messageHashes.length > 4096 || Date.now() - lastUsedAt > RECENT_SESSION_MS) return;
    const cold = { sessionId, hostSessionId, replyHash, systemToolsHash, messageHashes,
      appendProof, cwd, toolTag, model, reasoningEffort, lastUsedAt,
      busy: false, needsResume: true, idleReleased: true, configOptions: [] };
    const size = Buffer.byteLength(JSON.stringify(cold));
    if (size > CAPACITY_BYTES) return;
    let count = 1, bytes = size;
    for (const item of owner.values()) {
      if (item.capacityBytes) { count++; bytes += item.capacityBytes; }
    }
    // Entries are inserted in parking order. Never discard a foreground reservation.
    for (const [id,item] of owner) {
      if (count <= CAPACITY_COUNT && bytes <= CAPACITY_BYTES) break;
      if (!item.capacityBytes || item.busy || item.preResumePromise) continue;
      owner.delete(id);
      count--;
      bytes -= item.capacityBytes;
    }
    if (count > CAPACITY_COUNT || bytes > CAPACITY_BYTES) return;
    cold.capacityBytes = size;
    owner.set(sessionId, cold);
    if (!closing) return;
    cold.idleClose = closing.then(ok => {
      // A reserved turn may still be connecting. Keep the failed barrier until it checks the result.
      if (ok) cold.idleClose = undefined;
      if (!ok && !cold.busy && owner.get(sessionId) === cold) owner.delete(sessionId);
      return ok;
    });
  }

  _limitCapacity(returned) {
    if (this.warmSessions.size <= MAX_WARM_SESSIONS) return false;
    let active = 0;
    for (const e of this.warmSessions.values()) if (!e.capacityBytes) active++;
    if (active <= MAX_WARM_SESSIONS) return false;
    const free = [...this.warmSessions.values()].filter(e => !e.capacityBytes && !e.busy && !e.preResumePromise)
      .sort((a,b) => a.lastUsedAt - b.lastUsedAt);
    // On an actual capacity hit in a tight rotation, spare the oldest for one
    // turn. Plain LRU at N+1 would otherwise pay session/resume on every turn.
    if (returned && free.length >= MAX_WARM_SESSIONS && !free[0].needsResume &&
        !free[1].needsResume && free[1] !== returned && !free[1].partnerPending &&
        Date.now() - free[0].lastUsedAt < 10 * 60000) {
      [free[0], free[1]] = [free[1], free[0]];
    }
    const drop = Math.min(active - MAX_WARM_SESSIONS, free.length);
    for (let i = 0; i < drop; i++) this._parkForCapacity(free[i]);
    return drop > 0;
  }

  /** 清理超过闲置上限的热 ACP 会话、超出 LRU 上限的旧会话，以及后台池中超时休眠的进程资源 */
  _evictExpiredSessions(returning, capacityReturn) {
    const now = Date.now();
    const spare = this.prewarmedSession;
    if (spare && now - spare.createdAt > SPARE_TTL_MS) this._releasePrewarmedSession();
    const maxIdleMs = LIVE_IDLE_MS;
    const maxPersistMs = INDEX_IDLE_MS;
    const backgroundGraceMs = POOL_IDLE_MS;
    let changed = false;
    for (const [id, entry] of this.warmSessions) {
      if (entry === returning) continue;
      const limit = entry.capacityBytes ? RECENT_SESSION_MS : entry.needsResume ? maxPersistMs : maxIdleMs;
      // 活连接从恢复成功起计闲置；历史时间仍用于持久化、LRU 和恢复候选排序。
      const idleSince = !entry.needsResume && entry.preResumed ? entry.preResumedAt ?? entry.lastUsedAt : entry.lastUsedAt;
      if (!entry.busy && !entry.preResumePromise && now - idleSince > limit) {
        // 定时回收闲置连接时保留仍在有效期内的精确恢复绑定。
        const live = !entry.needsResume;
        const retain = live && hasBinding(entry) && entry.sessionId === id &&
          entry.systemToolsHash && entry.messageHashes?.length && now - entry.lastUsedAt <= maxPersistMs;
        if (retain) {
          Object.assign(entry, { needsResume: true, idleReleased: true, configOptions: [], preResumed: false,
            preResumedAt: undefined, resumeAppendBytes: undefined, resumeReason: undefined, partnerPending: false });
        } else {
          this.warmSessions.delete(id);
          changed = true;
        }
        if (live && this.streamClient && !this.streamClient.closed) {
          const closing = this.streamClient.request('session/close', { sessionId: id }, 5000).catch(() => {});
          if (retain) entry.idleClose = closing.finally(() => { entry.idleClose = undefined; });
        }
      }
    }
    if (this._limitCapacity(capacityReturn)) changed = true;

    // 同步巡检后台 profilePool：休眠超过宽限期时释放后台 prewarmedSession 并将热会话降级为 needsResume，控制全局进程数
    for (const [, slot] of this.profilePool) {
      if (!slot || now - (slot.lastUsedAt ?? 0) < backgroundGraceMs) continue;
      if (slot.prewarmedSession?.sessionId) {
        const preId = slot.prewarmedSession.sessionId;
        slot.prewarmedSession = undefined;
        if (slot.streamClient && !slot.streamClient.closed) {
          slot.streamClient.request('session/close', { sessionId: preId }, 5000).catch(() => {});
        }
      }
      if (slot.warmSessions instanceof Map) {
        for (const [id, entry] of slot.warmSessions) {
          if (!entry.busy && !entry.preResumePromise && !entry.needsResume && now - entry.lastUsedAt > backgroundGraceMs) {
            entry.needsResume = true;
            if (slot.streamClient && !slot.streamClient.closed) {
              slot.streamClient.request('session/close', { sessionId: id }, 5000).catch(() => {});
            }
          }
        }
      }
    }
    if (changed) this._scheduleSavePersistedWarmSessions();
    this._scheduleIdleSweep();
  }

  /**
   * 查找可原地复用的热 ACP Session（用于多轮增量发送、命中服务端 KV Cache）。
   * 宿主会话、历史、上一条实际交付的回复都必须匹配。不按时间猜测重生成分支。
   */
  matchWarmSession({ hostSessionId, systemToolsHash, messageHashes = [], messages = [], diagnostics, model, reasoningEffort, cwd }) {
    if (!hostSessionId || !systemToolsHash || messageHashes.length !== messages.length) return undefined;
    const k = messages.findLastIndex(message => message?.role === 'assistant');
    let conflict;
    const findExact = () => {
      conflict = undefined;
      if (k <= 0 || k + 1 >= messages.length) return undefined;
      let match;
      for (const entry of this.warmSessions.values()) {
        if (!hasBinding(entry) || entry.hostSessionId !== hostSessionId ||
            entry.systemToolsHash !== systemToolsHash || entry.replyHash !== messageHashes[k] ||
            entry.messageHashes.length !== k) continue;
        const effectiveEffort = reasoningEffort ?? defaultEfforts.get(this.streamClient)?.get(effortScope(cwd, entry.model));
        if (entry.capacityBytes && (entry.cwd !== cwd || (model && entry.model !== model) ||
            entry.reasoningEffort !== effectiveEffort)) continue;
        if (!entry.messageHashes.every((hash, i) => hash === messageHashes[i])) continue;
        if (match || entry.busy) {
          conflict = entry.busy ? 'busy' : 'ambiguous';
          return undefined;
        }
        match = entry;
      }
      return match;
    };
    // 若是续问本身触发清理，不要先关掉唯一匹配的活会话再恢复。轮询和后台回收不豁免。
    const now = Date.now();
    const eligible = e => !e.needsResume && !e.idleReleased && !e.idleClose && !e.preResumed && !e.preResumePromise &&
      now - e.lastUsedAt > LIVE_IDLE_MS && now - e.lastUsedAt <= RECENT_SESSION_MS;
    let returning;
    if (this.streamClientReady && this.streamClient && !this.streamClient.closed && !this.isInstallingBinary &&
        this._canPublishAuth(this.profileDir, this._getAuthGen(this.profileDir))) {
      for (const entry of this.warmSessions.values()) {
        if (entry.hostSessionId !== hostSessionId || !eligible(entry)) continue;
        const exact = findExact();
        if (exact && eligible(exact) && this.warmSessions.get(exact.sessionId) === exact) returning = exact;
        break;
      }
    }
    this._evictExpiredSessions(returning);
    const match = returning && this.warmSessions.get(returning.sessionId) === returning ? returning : findExact();
    if (!match) {
      // 只描述未命中的候选，不改变选择和冲突处理，避免再次遍历整段历史。
      if (diagnostics) {
        let state = 'new';
        for (const entry of this.warmSessions.values()) {
          if (entry.hostSessionId !== hostSessionId || !hasBinding(entry)) continue;
          if (entry.systemToolsHash === systemToolsHash) { state = 'history'; break; }
          state = 'schema';
        }
        diagnostics.historyState = conflict ?? state;
      }
      return undefined;
    }
    match.busy = true;
    return { entry: match, deltaStart: k + 1, ...(returning === match ? { liveReturn: 1 } : {}) };
  }

  /** 获取当前登录状态快照 */
  getLoginState() {
    return { ...this.loginState };
  }

  /** 关闭并清理单个指定账号的后台保活状态（删除账号或池淘汰时调用） */
  _disposePooledSlot(slot) {
    if (!slot) return;
    if (slot.prewarmTimer) {
      clearTimeout(slot.prewarmTimer);
      slot.prewarmTimer = undefined;
    }
    slot.prewarmedSession = undefined;
    slot.warmSessions?.clear?.();
    if (slot.streamClient) {
      try {
        slot.streamClient.close();
      } catch {
        // ignore
      }
      slot.streamClient = undefined;
    }
    slot.streamClientReady = undefined;
  }

  /** 按归属 profileDir 精准删除指定热会话（防止中途切号后脏会话残留或误触新账号落盘） */
  deleteWarmSession(sessionId, ownerProfile = this.profileDir) {
    if (!sessionId) return false;
    const targetProfile = String(ownerProfile || '').trim();
    if (this.disposingProfiles.has(targetProfile)) return false;
    if (!targetProfile || targetProfile === this.profileDir) {
      const deleted = this.warmSessions.delete(sessionId);
      if (deleted) { this._scheduleSavePersistedWarmSessions(); this._scheduleIdleSweep(); }
      return deleted;
    }
    const slot = this.profilePool.get(targetProfile);
    if (slot?.warmSessions?.delete?.(sessionId)) {
      return this._savePooledSessions(targetProfile, slot.warmSessions);
    }
    return false;
  }

  _savePooledSessions(profile, sessions) {
    const target = join(profile, 'warm-sessions.json');
    const tmp = target + '.' + randomUUID() + '.tmp';
    try {
      mkdirSync(profile, { recursive: true });
      writeFileSync(tmp, this._serializeWarmSessions(sessions), 'utf8');
      renameSync(tmp, target);
      return true;
    } catch {
      // 不允许下次启动恢复已失效的条目。
      try { rmSync(tmp, { force: true }); } catch {}
      try { rmSync(target, { force: true }); return true; } catch { return false; }
    }
  }

  beginProfileDisposal(targetProfileDir) {
    const trimmed = String(targetProfileDir ?? '').trim();
    if (trimmed) this.disposingProfiles.add(trimmed);
  }

  endProfileDisposal(targetProfileDir) {
    const trimmed = String(targetProfileDir ?? '').trim();
    if (trimmed) this.disposingProfiles.delete(trimmed);
  }

  /** 彻底关闭指定 profileDir 的常驻连接并等待进程树退出 */
  async disposeProfileAsync(targetProfileDir, timeoutMs = 1500) {
    const trimmed = String(targetProfileDir ?? '').trim();
    if (!trimmed) return;
    const waitTasks = [];
    if (trimmed === this.profileDir) {
      if (this._warmSaveTimer) {
        clearTimeout(this._warmSaveTimer);
        this._warmSaveTimer = undefined;
      }
      this._warmSaveDirty = false;
      this._warmSaveGen = (this._warmSaveGen ?? 0) + 1;
      if (this.loginExpiryTimer) {
        clearTimeout(this.loginExpiryTimer);
        this.loginExpiryTimer = undefined;
      }
      if (this.loginProcess) {
        waitTasks.push(killProcessTreeAsync(this.loginProcess, timeoutMs));
        this.loginProcess = undefined;
        this.loginPromise = undefined;
        this.loginProfileDir = undefined;
        this.loginState = {
          inProgress: false,
          authenticated: false,
          authorizationUrl: undefined,
          message: '登录已取消。',
          error: '',
        };
      }
      if (this.streamClient) {
        const cli = this.streamClient;
        this.streamClient = undefined;
        this.streamClientReady = undefined;
        this._clearPrewarmedSession();
        this.warmSessions.clear();
        waitTasks.push(cli.closeAsync(timeoutMs));
      } else {
        this.resetStreamClient();
      }
      this.profilePool.delete(trimmed);
    } else {
      const slot = this.profilePool.get(trimmed);
      if (slot) {
        this.profilePool.delete(trimmed);
        if (slot.prewarmTimer) {
          clearTimeout(slot.prewarmTimer);
          slot.prewarmTimer = undefined;
        }
        slot.prewarmedSession = undefined;
        slot.warmSessions?.clear?.();
        if (slot.streamClient) {
          const cli = slot.streamClient;
          slot.streamClient = undefined;
          waitTasks.push(cli.closeAsync(timeoutMs));
        }
        slot.streamClientReady = undefined;
      }
    }
    this._scheduleIdleSweep();
    await Promise.allSettled(waitTasks);
  }

  /** 关闭当前账号及保活池中的全部常驻进程并等待退出（供更新 CLI 二进制防 Windows 文件占用） */
  async resetAllClientsAsync(timeoutMs = 1500) {
    const waitTasks = [];
    if (this.loginExpiryTimer) {
      clearTimeout(this.loginExpiryTimer);
      this.loginExpiryTimer = undefined;
    }
    if (this.loginProcess) {
      waitTasks.push(killProcessTreeAsync(this.loginProcess, timeoutMs));
      this.loginProcess = undefined;
      this.loginPromise = undefined;
      this.loginProfileDir = undefined;
      this.loginState = {
        inProgress: false,
        authenticated: false,
        authorizationUrl: undefined,
        message: '登录已取消。',
        error: '',
      };
    }
    if (this.streamClient) {
      const cli = this.streamClient;
      this.streamClient = undefined;
      this.streamClientReady = undefined;
      this._clearPrewarmedSession();
      this.warmSessions.clear();
      waitTasks.push(cli.closeAsync(timeoutMs));
    } else {
      this.resetStreamClient();
    }
    for (const [, slot] of this.profilePool) {
      if (slot.prewarmTimer) {
        clearTimeout(slot.prewarmTimer);
        slot.prewarmTimer = undefined;
      }
      slot.prewarmedSession = undefined;
      slot.warmSessions?.clear?.();
      if (slot.streamClient) {
        const cli = slot.streamClient;
        slot.streamClient = undefined;
        waitTasks.push(cli.closeAsync(timeoutMs));
      }
      slot.streamClientReady = undefined;
    }
    this.profilePool.clear();
    this._cancelIdleSweep();
    await Promise.allSettled(waitTasks);
  }

  /** 彻底关闭指定 profileDir 的常驻连接（如删除账号时释放资源） */
  disposeProfile(targetProfileDir) {
    const trimmed = String(targetProfileDir ?? '').trim();
    if (!trimmed) return;
    if (trimmed === this.profileDir) {
      this.cancelLogin();
      this.resetStreamClient();
      this.profilePool.delete(trimmed);
      return;
    }
    const slot = this.profilePool.get(trimmed);
    if (slot) {
      this.profilePool.delete(trimmed);
      this._disposePooledSlot(slot);
    }
  }

  /** 淘汰超出上限（MAX_POOLED_PROFILES）的最久未使用后台账号连接 */
  _evictProfilePool() {
    while (this.profilePool.size > MAX_POOLED_PROFILES) {
      let oldestKey;
      let oldestTime = Infinity;
      for (const [key, slot] of this.profilePool) {
        if (key === this.profileDir) continue;
        if (slot.lastUsedAt < oldestTime) {
          oldestTime = slot.lastUsedAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      const stale = this.profilePool.get(oldestKey);
      this.profilePool.delete(oldestKey);
      this._disposePooledSlot(stale);
    }
  }

  /** 切换当前使用的隔离 Profile 目录（多账号切换：保活旧账号常驻进程实现秒切） */
  setProfileDir(nextProfileDir) {
    const trimmed = String(nextProfileDir ?? '').trim();
    if (!trimmed || trimmed === this.profileDir) return;
    this.cancelLogin();

    // 1. 先同步刷盘当前账号尚未落盘（含飞行中）的热会话索引，再将常驻连接存入保活池
    if (!this.disposingProfiles.has(this.profileDir) && (this._warmSaveTimer || this._warmSaveDirty)) {
      this._savePersistedWarmSessions();
    }
    this._lastWarmSessionsSerialized = undefined;
    //    先取消尚未触发的预热定时器，防止切号后定时器误作用于新账号
    if (this.prewarmTimer) {
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = undefined;
    }
    this._detachPrewarm();
    const prevKey = this.profileDir;
    if (this.streamClient && !this.streamClient.closed && !this.disposingProfiles.has(prevKey)) {
      this.profilePool.set(prevKey, {
        streamClient: this.streamClient,
        streamClientReady: this.streamClientReady,
        warmSessions: this.warmSessions,
        prewarmedSession: this.prewarmedSession,
        prewarmTimer: undefined,
        prewarmInFlight: false,
        accountTier: this.accountTier,
        authenticated: Boolean(
          this.streamClient._authenticated === true ||
            (this.streamClient._authenticated !== false && this.loginState.authenticated === true),
        ),
        lastUsedAt: Date.now(),
      });
    } else {
      this._clearPrewarmedSession();
      this.profilePool.delete(prevKey);
    }

    // 2. 切换目标 profileDir，并优先从保活池 0ms 恢复
    this.profileDir = trimmed;
    this.lastAuthUrl = undefined;
    const pooled = this.profilePool.get(trimmed);
    if (pooled && pooled.streamClient && !pooled.streamClient.closed) {
      this.profilePool.delete(trimmed);
      this.streamClient = pooled.streamClient;
      this.streamClientReady = pooled.streamClientReady;
      this.warmSessions = pooled.warmSessions || new Map();
      this.prewarmedSession = pooled.prewarmedSession;
      this.prewarmTimer = pooled.prewarmTimer;
      this.prewarmInFlight = pooled.prewarmInFlight === true;
      this.accountTier = pooled.accountTier || '';
      const pooledAuthenticated = !this.loggingOutProfiles.has(trimmed) && Boolean(
        pooled.streamClient._authenticated === true ||
          (pooled.streamClient._authenticated !== false && pooled.authenticated === true),
      );
      this.loginState = {
        inProgress: false,
        authenticated: pooledAuthenticated,
        authorizationUrl: undefined,
        message: '',
        error: '',
      };
    } else {
      if (pooled) {
        this.profilePool.delete(trimmed);
        this._disposePooledSlot(pooled);
      }
      this.streamClient = undefined;
      this.streamClientReady = undefined;
      this.warmSessions = new Map();
      this.prewarmedSession = undefined;
      this.prewarmTimer = undefined;
      this.prewarmInFlight = false;
      this.accountTier = '';
      this._loadPersistedWarmSessions();
      this.loginState = {
        inProgress: false,
        authenticated: false,
        authorizationUrl: undefined,
        message: '',
        error: '',
      };
    }

    this._evictProfilePool();
    this._scheduleIdleSweep();
  }

  /** 取消正在进行的浏览器登录 */
  cancelLogin() {
    if (this.loginExpiryTimer) {
      clearTimeout(this.loginExpiryTimer);
      this.loginExpiryTimer = undefined;
    }
    if (this.loginProcess && !this.loginProcess.killed) {
      killProcessTree(this.loginProcess);
    }
    this.loginProcess = undefined;
    this.loginPromise = undefined;
    this.loginProfileDir = undefined;
    this.loginState = {
      ...this.loginState,
      inProgress: false,
      authorizationUrl: undefined,
      message: '已取消登录。',
      error: '',
    };
    return this.getLoginState();
  }

  /** 退出登录：通过官方 agy.exe acp 触发 logout 并重置常驻连接 */
  async _logoutProfile({ cwd = process.cwd() } = {}) {
    const ownerProfile = this.profileDir;
    this.cancelLogin();
    this.resetStreamClient();
    this._clearPrewarmTemplate();
    const { executablePath } = this.resolveBinary();
    const client = new AntigravityAcpClient({
      executablePath,
      profileDir: ownerProfile,
      cwd,
      authMethod: this.authMethod,
      allowRead: false,
      allowWrite: false,
    });
    try {
      await client.start(15000);
      try {
        await client.request('auth/logout', {}, 10000);
      } catch {
        // 兼容未登录或不支持 auth/logout 的情况
      }
    } finally {
      client.close();
    }
    this.onAuthMetaChange?.({ authenticated: false, tierName: '' }, ownerProfile);
    if (this.profileDir === ownerProfile) {
      this.lastAuthUrl = undefined;
      this.accountTier = '';
      this._clearPersistedWarmSessions();
      this.loginState = {
        inProgress: false,
        authenticated: false,
        authorizationUrl: undefined,
        message: '已退出登录。',
        error: '',
      };
    } else {
      // 中途已切换到其他账号：仅清理原登出账号的磁盘热会话与后台池，绝不触碰当前新账号
      const pooled = this.profilePool.get(ownerProfile);
      if (pooled) {
        this.profilePool.delete(ownerProfile);
        this._disposePooledSlot(pooled);
      }
      try {
        rmSync(join(ownerProfile, 'warm-sessions.json'), { force: true });
      } catch {
        // ignore
      }
    }
    return this.getLoginState();
  }

  logout(options = {}) {
    const ownerProfile = this.profileDir;
    const existing = this.loggingOutProfiles.get(ownerProfile);
    if (existing) return existing;
    const task = Promise.resolve().then(async () => {
      if (this._binaryInstallPromise) await this._binaryInstallPromise;
      if (this.profileDir !== ownerProfile) throw new Error('登出期间账号已切换，请重试。');
      return this._logoutProfile(options);
    }).finally(() => {
      this._bumpAuthGen(ownerProfile);
      if (this.profileDir === ownerProfile && this.streamClient) this.resetStreamClient();
      const pooled = this.profilePool.get(ownerProfile);
      if (pooled) { this.profilePool.delete(ownerProfile); this._disposePooledSlot(pooled); }
      if (this.loggingOutProfiles.get(ownerProfile) === task) this.loggingOutProfiles.delete(ownerProfile);
    });
    this._bumpAuthGen(ownerProfile);
    this.loggingOutProfiles.set(ownerProfile, task);
    return task;
  }

  /** 切换、重置时使旧任务失效，不能把迟到的会话交给下次请求。 */
  _detachPrewarm() {
    this._startupWarmup = undefined;
    this._refill = undefined;
    const flight = this._warmFlight;
    this._warmFlight = undefined;
    this.prewarmInFlight = false;
    this._prewarmState = 'empty';
    flight?.cancelWait?.();
  }

  resetStreamClient({ preservePersisted = false, flushPending = false } = {}) {
    // 宿主按倒序清理，适配器可能先于管理器释放连接。仅在正常退出时落盘。
    if (flushPending && (this._warmSaveTimer || this._warmSaveDirty)) {
      this._savePersistedWarmSessions();
      // 若退出写盘失败，不能用随后清空的 Map 再次覆盖旧索引。
      this._warmSaveDirty = false;
    }
    this._detachPrewarm();
    this._clearPrewarmedSession();
    if (!preservePersisted) {
      this.warmSessions.clear();
    } else {
      for (const [id, entry] of this.warmSessions) {
        if (!entry.needsResume) this.warmSessions.delete(id);
      }
    }
    if (this.streamClient) {
      this.streamClient.close();
      this.streamClient = undefined;
    }
    this.streamClientReady = undefined;
    this._scheduleIdleSweep();
  }

  /** 获取或启动常驻复用的只读 agy.exe acp 进程（默认开启 --process-per-session 隔离各对话窗口） */
  async ensureStreamClient(cwd = process.cwd()) {
    const requestedProfile = this.profileDir;
    if (this._binaryInstallPromise) await this._binaryInstallPromise;
    const logoutTask = this.loggingOutProfiles.get(requestedProfile);
    if (logoutTask) await logoutTask.catch(() => {});
    if (this.profileDir !== requestedProfile) throw new Error('账号已切换，请重试。');
    const authGenAtStart = this._getAuthGen(requestedProfile);
    if (this.disposingProfiles.has(this.profileDir)) {
      throw new Error('当前账号正在删除中，无法启动常驻连接。');
    }
    if (this.streamClient && !this.streamClient.closed && this.streamClientReady) {
      const existingClient = this.streamClient;
      const existingReady = this.streamClientReady;
      await existingReady;
      if (!this._canPublishAuth(requestedProfile, authGenAtStart)) throw new Error('当前账号正在登出或删除。');
      return existingClient;
    }

    this.resetStreamClient({ preservePersisted: true });
    const ownerProfile = this.profileDir;
    if (this.disposingProfiles.has(ownerProfile)) {
      throw new Error('当前账号正在删除中，无法启动常驻连接。');
    }
    const { executablePath } = this.resolveBinary();
    const client = new AntigravityAcpClient({
      executablePath,
      profileDir: ownerProfile,
      cwd,
      authMethod: this.authMethod,
      allowRead: false,
      allowWrite: false,
      processPerSession: this.config.processPerSession !== false,
      onAuthUrl: (url) => {
        if (this.streamClient === client && this.profileDir === ownerProfile) {
          this.lastAuthUrl = url;
        }
      },
    });
    this.streamClient = client;
    this.streamClientReady = (async () => {
      const initAt = performance.now();
      await client.start(20000);
      const authAt = performance.now();
      const authRes = await client.authenticate({ timeoutMs: 15000 });
      this._startupTimes.set(client, {
        initMs: Math.round(authAt - initAt), authMs: Math.round(performance.now() - authAt),
      });
      if (!this._canPublishAuth(ownerProfile, authGenAtStart)) {
        client.close();
        throw new Error('当前账号正在登出或删除。');
      }
      client._authenticated = true;
      const tierName = authRes?._meta?.antigravity?.tier?.name;
      const trimmedTier = typeof tierName === 'string' ? tierName.trim() : '';
      if (this.streamClient === client && this.profileDir === ownerProfile) {
        this.loginState = { ...this.loginState, inProgress: false, authenticated: true, authorizationUrl: undefined, error: '' };
      }
      this.onAuthMetaChange?.({ authenticated: true, ...(trimmedTier ? { tierName: trimmedTier } : {}) }, ownerProfile);
      if (trimmedTier) {
        if (this.streamClient === client && this.profileDir === ownerProfile) {
          this.accountTier = trimmedTier;
        } else {
          const pooled = this.profilePool.get(ownerProfile);
          if (pooled && pooled.streamClient === client) {
            pooled.accountTier = trimmedTier;
            pooled.authenticated = true;
          }
        }
      } else {
        const pooled = this.profilePool.get(ownerProfile);
        if (pooled && pooled.streamClient === client) {
          pooled.authenticated = true;
        }
      }
    })();

    try {
      await this.streamClientReady;
      return client;
    } catch (error) {
      const capturedUrl = client.lastAuthUrl;
      const authFailed = Boolean(capturedUrl) || isAcpAuthFailure(error?.message ?? error);
      client._authenticated = false;
      if (this.streamClient === client) {
        this.resetStreamClient();
      } else {
        const pooled = this.profilePool.get(ownerProfile);
        if (pooled && pooled.streamClient === client) {
          this.profilePool.delete(ownerProfile);
          this._disposePooledSlot(pooled);
        } else if (!client.closed) {
          try {
            client.close();
          } catch {
            // ignore
          }
        }
      }
      if (authFailed && this._getAuthGen(ownerProfile) === authGenAtStart) {
        if (this.profileDir === ownerProfile) {
          this.loginState = { ...this.loginState, inProgress: false, authenticated: false };
        }
        if (!this.disposingProfiles.has(ownerProfile)) {
          this.onAuthMetaChange?.({ authenticated: false, tierName: '' }, ownerProfile);
        }
      }
      if (capturedUrl) {
        throw new Error(
          '当前尚未登录 Google 账号。请打开「设置 -> Antigravity ACP」点击「登录 Google 账号」完成授权。',
        );
      }
      throw error;
    }
  }

  resolveBinary() {
    const found = locateAgyBinary(this.config.binaryPath);
    if (!found) {
      throw new Error(
        '未找到官方 Antigravity CLI (agy.exe)。请先安装 Antigravity CLI，或在插件配置中指定 binaryPath。',
      );
    }
    return found;
  }

  /** 启动官方 `agy.exe acp --login` 隔离登录流程：立刻拉起系统浏览器并等待在设置页提交授权码 */
  async startLogin({ cwd = process.cwd(), waitUrlMs = 10000 } = {}) {
    const ownerProfile = this.profileDir;
    if (this.isInstallingBinary) throw new Error('Antigravity CLI 正在安装中，请稍后登录。');
    if (this.loggingOutProfiles.has(ownerProfile)) throw new Error('当前账号正在登出，请稍后登录。');
    const authGenAtStart = this._getAuthGen(ownerProfile);
    if (this.disposingProfiles.has(ownerProfile)) {
      throw new Error('当前账号正在删除中，无法发起登录。');
    }
    const { executablePath } = this.resolveBinary();
    this.cancelLogin();
    mkdirSync(ownerProfile, { recursive: true });

    let resolveUrl;
    const urlPromise = new Promise((resolve) => {
      resolveUrl = resolve;
    });

    this.lastAuthUrl = undefined;
    const child = spawn(
      executablePath,
      ['acp', '--login', '--gemini-dir', ownerProfile, '--app-data-dir', 'antigravity-acp'],
      {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...(process.platform !== 'win32' ? { detached: true } : {}),
        env: {
          ...process.env,
          GEMINI_HOME: ownerProfile,
          AGY_ACP_FORCE_FILE_STORAGE: '1',
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
          SSH_CONNECTION: process.env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
        },
      },
    );
    child.stdin?.on('error', () => {
      // 防止登录子进程提前退出时写入授权码触发未监听 EPIPE
    });
    this.loginProcess = child;
    this.loginProfileDir = ownerProfile;
    this.loginState = {
      inProgress: true,
      authenticated: false,
      authorizationUrl: undefined,
      message: '正在获取官方 Google 登录链接…',
      error: '',
    };

    const stderrChunks = [];
    let urlResolved = false;
    const onLine = (raw) => {
      const line = String(raw ?? '').trim();
      if (!line) return;
      const url = extractGoogleAuthUrl(line);
      if (url && !urlResolved && this.loginProcess === child) {
        urlResolved = true;
        this.lastAuthUrl = url;
        resolveUrl(url);
      }
    };

    try {
      createInterface({ input: child.stdout }).on('line', onLine);
      createInterface({ input: child.stderr }).on('line', (line) => {
        stderrChunks.push(line);
        if (stderrChunks.length > 20) stderrChunks.shift();
        onLine(line);
      });
    } catch (initErr) {
      killProcessTree(child);
      if (this.loginProcess === child) {
        this.loginProcess = undefined;
        this.loginPromise = undefined;
        this.loginProfileDir = undefined;
        this.loginState = {
          inProgress: false,
          authenticated: false,
          authorizationUrl: undefined,
          message: '',
          error: initErr?.message || String(initErr),
        };
      }
      throw initErr;
    }

    const exitPromise = new Promise((resolve) => {
      child.on('error', (err) => resolve({ ok: false, error: err.message }));
      child.on('close', (code) => {
        if (code === 0) {
          resolve({ ok: true });
        } else {
          const detail = stderrChunks.slice(-5).join('\n').trim();
          resolve({ ok: false, error: detail || `官方登录进程退出 (code=${code})` });
        }
      });
    });
    this.loginPromise = exitPromise;

    let waitTimer;
    const timeoutPromise = new Promise((resolve) => {
      waitTimer = setTimeout(() => resolve({ status: 'timeout' }), waitUrlMs);
      waitTimer.unref?.();
    });
    const raced = await Promise.race([
      urlPromise.then((url) => ({ status: 'url_ready', url })),
      exitPromise.then((res) => ({ status: 'exited', res })),
      timeoutPromise,
    ]);
    clearTimeout(waitTimer);

    if (raced.status === 'url_ready') {
      if (this.loginProcess !== child || this.profileDir !== ownerProfile) {
        killProcessTree(child);
        return { authenticated: false, authorizationUrl: undefined, message: '登录已取消。' };
      }
      openExternalUrl(raced.url);
      // 10 分钟未提交授权码则自动回收登录子进程，防止孤儿进程残留
      this.loginExpiryTimer = setTimeout(() => {
        if (this.loginProcess === child) {
          this.cancelLogin();
          this.loginState = {
            inProgress: false,
            authenticated: false,
            authorizationUrl: undefined,
            message: '',
            error: '登录会话已超时，请重新点击「登录 Google 账号」。',
          };
        }
      }, 10 * 60 * 1000);
      this.loginExpiryTimer.unref?.();
      // 若登录子进程在用户提交授权码前意外崩溃或退出，自动清理登录态避免 inProgress 永久卡死
      exitPromise.then((res) => {
        if (this.loginProcess !== child) return;
        if (this.loginExpiryTimer) {
          clearTimeout(this.loginExpiryTimer);
          this.loginExpiryTimer = undefined;
        }
        this.loginProcess = undefined;
        this.loginPromise = undefined;
        this.loginProfileDir = undefined;
        if (res?.ok && this._canPublishAuth(ownerProfile, authGenAtStart)) {
          this._clearReloginState(ownerProfile);
          this.onAuthMetaChange?.({ authenticated: true }, ownerProfile);
          if (this.profileDir === ownerProfile) {
            this.loginState = {
              inProgress: false,
              authenticated: true,
              authorizationUrl: undefined,
              message: '登录成功。',
              error: '',
            };
          }
        } else if (this.profileDir === ownerProfile) {
          this.loginState = {
            inProgress: false,
            authenticated: false,
            authorizationUrl: undefined,
            message: '',
            error: res?.error || '登录进程意外退出，请重新点击「登录 Google 账号」。',
          };
        }
      });
      this.loginState = {
        inProgress: true,
        authenticated: false,
        authorizationUrl: raced.url,
        message: '已自动打开浏览器。请在 Google 页面同意授权后，复制页面显示的授权码（或完整网址）粘贴到下方并点击「完成登录」。',
        error: '',
      };
      return {
        authenticated: false,
        authorizationUrl: raced.url,
        message: this.loginState.message,
      };
    }

    if (raced.status === 'exited' && raced.res.ok && this._canPublishAuth(ownerProfile, authGenAtStart)) {
      if (this.loginProcess === child) {
        this.loginProcess = undefined;
        this.loginPromise = undefined;
        this.loginProfileDir = undefined;
      }
      this._clearReloginState(ownerProfile);
      this.onAuthMetaChange?.({ authenticated: true }, ownerProfile);
      if (this.profileDir === ownerProfile) {
        this.loginState = {
          inProgress: false,
          authenticated: true,
          authorizationUrl: undefined,
          message: 'Google 账号已登录！',
          error: '',
        };
      }
      return {
        authenticated: true,
        authorizationUrl: undefined,
        message: 'Google 账号已登录！',
      };
    }

    const errMsg =
      raced.status === 'exited'
        ? raced.res.error
        : '获取官方 Google 登录链接超时，请检查网络连接后重试。';
    if (this.loginProcess === child) {
      this.cancelLogin();
      if (this.profileDir === ownerProfile) {
        this.loginState = {
          inProgress: false,
          authenticated: false,
          authorizationUrl: undefined,
          message: '',
          error: errMsg,
        };
      }
    } else {
      killProcessTree(child);
    }
    throw new Error(errMsg);
  }

  /** 将用户从浏览器复制的授权码（或回调 URL）提交给正在等待的 `agy.exe acp --login` */
  async submitLoginCode(rawCode) {
    if (this._submittingLoginPromise) throw new Error('正在验证授权码，请勿重复提交。');
    const task = this._submitLoginCode(rawCode);
    this._submittingLoginPromise = task;
    try { return await task; }
    finally { if (this._submittingLoginPromise === task) this._submittingLoginPromise = undefined; }
  }

  async _submitLoginCode(rawCode) {
    let code = String(rawCode ?? '').trim();
    if (
      (code.startsWith('"') && code.endsWith('"')) ||
      (code.startsWith("'") && code.endsWith("'"))
    ) {
      code = code.slice(1, -1).trim();
    }
    if (!code || /[\r\n]/u.test(code)) {
      throw new Error('请输入有效的授权码或完整回调链接（不能包含换行）。');
    }
    if (!this.loginProcess || this.loginProcess.killed || !this.loginProcess.stdin?.writable) {
      if (this.loginExpiryTimer) {
        clearTimeout(this.loginExpiryTimer);
        this.loginExpiryTimer = undefined;
      }
      this.loginProcess = undefined;
      this.loginPromise = undefined;
      this.loginProfileDir = undefined;
      this.loginState = {
        inProgress: false,
        authenticated: false,
        authorizationUrl: undefined,
        message: '',
        error: '登录进程已结束，请重新点击「登录 Google 账号」。',
      };
      throw new Error('当前没有进行中的登录会话，请先点击「登录 Google 账号」。');
    }

    if (this.loginExpiryTimer) {
      clearTimeout(this.loginExpiryTimer);
      this.loginExpiryTimer = undefined;
    }

    const child = this.loginProcess;
    const waitExit = this.loginPromise;
    const ownerProfile = this.loginProfileDir || this.profileDir;
    const authGenAtStart = this._getAuthGen(ownerProfile);
    child.stdin.write(`${code}\n`, 'utf8');
    child.stdin.end();

    let submitTimer;
    const submitTimeout = new Promise((resolve) => {
      submitTimer = setTimeout(
        () => resolve({ ok: false, error: '提交授权码验证超时，请重新点击登录。' }),
        30000,
      );
      submitTimer.unref?.();
    });
    const result = await Promise.race([waitExit, submitTimeout]);
    clearTimeout(submitTimer);

    if (this.loginProcess === child) {
      this.loginProcess = undefined;
      this.loginPromise = undefined;
      this.loginProfileDir = undefined;
    }

    if (result?.ok && this._canPublishAuth(ownerProfile, authGenAtStart)) {
      this._clearReloginState(ownerProfile);
      this.onAuthMetaChange?.({ authenticated: true }, ownerProfile);
      if (this.profileDir === ownerProfile) {
        this.loginState = {
          inProgress: false,
          authenticated: true,
          authorizationUrl: undefined,
          message: 'Google 账号登录成功！正在自动刷新模型列表…',
          error: '',
        };
      }
      return { authenticated: true, message: 'Google 账号登录成功！正在自动刷新模型列表…' };
    }

    killProcessTree(child);
    const errMsg = result?.error || '授权码无效或已过期，请重新点击「登录 Google 账号」。';
    if (this.profileDir === ownerProfile) {
      this.loginState = {
        inProgress: false,
        authenticated: false,
        authorizationUrl: undefined,
        message: '',
        error: errMsg,
      };
    }
    throw new Error(errMsg);
  }

  /**
   * 从官方 agy.exe acp 拉取当前账号的可用模型目录与 configOptions（复用常驻进程，避免每次冷启动）。
   */
  async fetchCatalog({ cwd = process.cwd(), signal } = {}) {
    const ownerProfile = this.profileDir;
    const authGenAtStart = this._getAuthGen(ownerProfile);
    let client;
    let created;
    try {
      client = await this.ensureStreamClient(cwd);
      created = await client.newSession({ cwd, timeoutMs: 15000, signal });
    } catch (error) {
      const msg = String(error?.message ?? error ?? '');
      if (isAcpAuthFailure(msg)) {
        if (client) client._authenticated = false;
        const pooled = this.profilePool.get(ownerProfile);
        if (pooled) pooled.authenticated = false;
        if (this.profileDir === ownerProfile) {
          this.accountTier = '';
          this.loginState = {
            ...this.loginState,
            authenticated: false,
            message: '',
            error: msg,
          };
        }
        this.onAuthMetaChange?.({ authenticated: false, tierName: '' }, ownerProfile);
      }
      throw error;
    }
    const sessionId = created?.sessionId;
    const rawTier = created?._meta?.antigravity?.tier?.name;
    const tierName = typeof rawTier === 'string' ? rawTier.trim() : '';
    if (tierName && this.profileDir === ownerProfile) {
      this.accountTier = tierName;
    }
    const models = Array.isArray(created?.models?.availableModels)
      ? created.models.availableModels
      : [];
    if ((models.length > 0 || tierName) && this._canPublishAuth(ownerProfile, authGenAtStart)) {
      if (client) client._authenticated = true;
      this.onAuthMetaChange?.({ authenticated: true, ...(tierName ? { tierName } : {}) }, ownerProfile);
    }
    try {
      const configOptions = Array.isArray(created?.configOptions) ? created.configOptions : [];
      return { models, configOptions };
    } finally {
      if (sessionId && !client.closed) {
        client.request('session/close', { sessionId }, 5000).catch(() => {});
      }
    }
  }

  /** 只在边界图片预检需要时查询现有 ACP 客户端能力，不创建会话或重置连接。 */
  async supportsSystemPromptAppend(cwd = process.cwd(), signal) {
    const client = await waitForTurn(this.ensureStreamClient(cwd), signal);
    return client.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
  }

  /**
   * 为 DSH 原生 LlmAdapter 提供实时流式执行：
   * - 支持复用热 ACP Session（增量发送 + 原地切模型/Thinking Level，大幅提升缓存命中率）
   * - 支持多模态 promptBlocks（文本 + 图片）
   * - onSessionEntry(entry, settle) 接管收尾：交付时 settle(replyHash)，否则 settle()。
   */
  async *streamTurn(options) {
    const owner = this.profileDir;
    this._pauseRefill(owner);
    try {
      yield* this._foregroundTurn(options);
    } finally {
      this._releaseRefill(owner);
    }
  }

  _pauseRefill(owner) {
    this._foreground.set(owner, (this._foreground.get(owner) || 0) + 1);
  }

  _releaseRefill(owner) {
    const left = this._foreground.get(owner) - 1;
    if (left) this._foreground.set(owner, left);
    else {
      this._foreground.delete(owner);
      // 保持原定时器及较长延迟；若已在前台期间到期，仅补挂一次。
      if (owner === this.profileDir && this._refill) {
        this._idleAfter = performance.now() + 300;
        this._armRefill(Math.max(300, this._refillDelay));
      }
    }
  }

  async *_foregroundTurn({
    prompt,
    fallbackPrompt,
    promptBlocks,
    imageBlocksPromise,
    beforePrompt,
    onReportedUsage,
    systemPromptAppend,
    resumeAppend,
    resumeHint,
    reuseSession,
    isSessionTitle = false,
    hostSessionId,
    onTakeover,
    systemToolsHash,
    messageHashes,
    toolTag,
    onSessionEntry,
    model,
    reasoningEffort,
    thinkingConfigOptionId,
    cwd = process.cwd(),
    timeoutMs,
    signal,
  } = {}) {
    const effectiveTimeout = Math.max(10000, Number(timeoutMs) || this.defaultTimeoutMs);
    // 锁定本轮对话归属的账号目录与热会话 Map，防止流式输出中途切号造成跨账号污染
    const ownerProfile = this.profileDir;
    const authGenAtStart = this._getAuthGen(ownerProfile);
    const ownerWarmSessions = this.warmSessions;
    const timing = {};
    if (Number.isSafeInteger(reuseSession?.lastUsedAt)) {
      const idle = Date.now() - reuseSession.lastUsedAt;
      if (idle >= 0) timing.idleMs = idle;
    }
    const connectAt = performance.now();
    const startup = !isSessionTitle && !reuseSession && this._startupWarmup;
    if (startup) startup.pending++;
    let client;
    try {
      if (signal?.aborted) {
        throw new DOMException('Antigravity ACP 流式请求已取消', 'AbortError');
      }
      client = await waitForTurn(this.ensureStreamClient(cwd), signal);
      timing.connectMs = Math.round(performance.now() - connectAt);
    } catch (error) {
      if (startup) {
        startup.pending--;
        this._finishStartupWarmup(startup);
      }
      if (reuseSession && !onTakeover) {
        reuseSession.busy = false;
      }
      throw error;
    }

    onTakeover?.();
    const internalAbort = new AbortController();
    const effectiveSignal = internalAbort.signal;
    const buffer = new StreamBuffer(error => {
      if (currentSessionId) client.notify('session/cancel', { sessionId: currentSessionId });
      internalAbort.abort(error);
    });

    let currentSessionId = reuseSession?.sessionId;
    let activeEntry = reuseSession;
    if (activeEntry) {
      activeEntry.busy = true;
      this.cacheStats.hits += 1;
    } else {
      this.cacheStats.misses += 1;
    }

    // 仅复用已就绪且尚未向 CLI 提交任何变更的读图续聊；不回滚已发送的历史。
    let cleanImageWait = Boolean(imageBlocksPromise && reuseSession && !onTakeover &&
      !isSessionTitle && !reuseSession.needsResume && !reuseSession.preResumePromise);
    const onAbort = () => {
      if (internalAbort.signal.aborted) return;
      if (currentSessionId && !cleanImageWait) client.notify('session/cancel', { sessionId: currentSessionId });
      internalAbort.abort();
      buffer.cancel(new DOMException('Antigravity ACP 流式请求已取消', 'AbortError'));
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    // 两阶段结束：RPC 完成并不表示适配器已交付。消费完流之前保持独占；
    // 只有适配器确认可见答案后才能发布，失败/提前退出则由原客户端关闭。
    let settled = false;
    const settle = (replyHash, finalText = false) => {
      if (settled || !activeEntry) return;
      settled = true;
      const id = activeEntry.sessionId;
      const existing = ownerWarmSessions.get(id);
      activeEntry.busy = false;
      if (existing && existing !== activeEntry) return;
      const sameOwner = this.profileDir === ownerProfile;
      const owner = sameOwner ? this : this.profilePool.get(ownerProfile);
      const valid = owner?.warmSessions === ownerWarmSessions && this._canPublishAuth(ownerProfile, authGenAtStart);
      if (cleanImageWait && signal?.aborted && existing === activeEntry && valid && sameOwner &&
          client === this.streamClient && !client.closed) return;
      if (isSessionTitle || !replyHash || !hostSessionId || !systemToolsHash || !messageHashes?.length ||
          signal?.aborted || effectiveSignal.aborted || buffer.error || client.closed || !valid) {
        if (existing) ownerWarmSessions.delete(id);
        if (valid && (existing || reuseSession)) {
          if (sameOwner) this._savePersistedWarmSessions();
          else this._savePooledSessions(ownerProfile, ownerWarmSessions);
        }
        if (!client.closed && !activeEntry.needsResume) {
          client.request('session/close', { sessionId: id }, 5000).catch(() => {});
        }
        return;
      }
      // 只使用恢复前的真实交互时间，不以本次答复或预恢复时间推断相邻关系。
      const previousUse = timing.resumeAppendBytes && activeEntry.messageHashes?.length >= 3
        ? activeEntry.lastUsedAt : undefined;
      Object.assign(activeEntry, {
        hostSessionId, replyHash, systemToolsHash, messageHashes: [...messageHashes],
        cwd: activeEntry.cwd || cwd, toolTag: activeEntry.toolTag || toolTag,
        needsResume: false, lastUsedAt: Date.now(),
      });
      ownerWarmSessions.set(id, activeEntry);
      if (sameOwner) {
        this._evictExpiredSessions(undefined, timing.capacityResume ? activeEntry : undefined);
        this._scheduleSavePersistedWarmSessions();
        // Defer at most one partner resume until the restored answer is delivered.
        // Never compete with an active tool loop, a pending RPC or startup prewarm.
        if (timing.resumeAppendBytes && !finalText) activeEntry.partnerPending = true;
        if (finalText && (timing.resumeAppendBytes || activeEntry.partnerPending)) {
          activeEntry.partnerPending = false;
          if (!timing.capacityResume) this._schedulePartnerResume(client, activeEntry, ownerProfile, authGenAtStart, previousUse);
        }
        // 标题保留正常生成和计量，但不能挤掉已有预热、待执行定时器或启动模板。
        if (!reuseSession && !isSessionTitle) this._schedulePrewarm({
          systemToolsHash, systemPromptAppend, cwd, toolTag: activeEntry.toolTag,
          model: activeEntry.model, reasoningEffort: activeEntry.reasoningEffort, thinkingConfigOptionId,
        });
      } else {
        this._savePooledSessions(ownerProfile, ownerWarmSessions);
        this._scheduleIdleSweep();
      }
    };

    let listener;
    const runPromise = (async () => {
      let awaitingAcceptance = false;
      try {
        if (effectiveSignal.aborted) throw new DOMException('Antigravity ACP 流式请求已取消', 'AbortError');
        let configOptions = activeEntry?.configOptions ?? [];
        const supportsSystemPromptAppend =
          client.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
        let originalDigest, clockUpdate;
        let usedSystemPromptAppend = Boolean(currentSessionId);
        let sessionSource = activeEntry?.needsResume ? 'resume' : activeEntry?.preResumed ? 'restored' : 'reuse';
        let newSessionMs;
        const resumeAt = performance.now();

        // 若后台 preResumeLatestWarmSession 正在飞行中，直接复用该 Promise 等待其完成（不重复发 session/resume，也不误走冷新建）
        if (currentSessionId && activeEntry?.preResumePromise) {
          await waitForTurn(activeEntry.preResumePromise.catch(() => {}), effectiveSignal);
          if (sessionSource === 'resume') timing.resumeJoinMs = Math.round(performance.now() - resumeAt);
          if (effectiveSignal.aborted) {
            throw new DOMException('Antigravity ACP 流式请求已取消', 'AbortError');
          }
          configOptions = activeEntry.configOptions ?? configOptions;
        }

        // 若命中来自磁盘持久化的热会话（DSH 重启后），先通过官方 session/resume 恢复
        const directResume = Boolean(currentSessionId && activeEntry?.needsResume);
        if (directResume) {
          if (activeEntry.capacityBytes) timing.capacityResume = 1;
          if (activeEntry.idleClose) {
            const closingAt = performance.now();
            const closed = await waitForTurn(activeEntry.idleClose, effectiveSignal);
            timing.closeWaitMs = Math.round(performance.now() - closingAt);
            if (effectiveSignal.aborted || !this._canPublishAuth(ownerProfile, authGenAtStart) ||
                this.streamClient !== client || client.closed || ownerWarmSessions.get(currentSessionId) !== activeEntry) {
              throw new DOMException('闲置会话已变更', 'AbortError');
            }
            if (timing.capacityResume && closed === false) {
              // No prompt has been sent. Rebuild instead of using an uncertain binding.
              throw Object.assign(new Error('容量回收未确认'), { code: 'ACP_SESSION_EXPIRED' });
            }
          }
          awaitingAcceptance = true;
          const candidate = resumeAppend && !isSessionTitle ? {
            systemPromptAppend: resumeAppend(), cwd, systemToolsHash, toolTag, model, reasoningEffort,
          } : undefined;
          const rpcAt = performance.now();
          const { result: resumed, clock } = await resumeBound(client, activeEntry, ownerProfile, candidate,
            { cwd, timeoutMs: 20000, signal: effectiveSignal });
          clockUpdate = clock;
          timing.resumeRpcMs = Math.round(performance.now() - rpcAt);
          awaitingAcceptance = false;
          activeEntry.needsResume = false;
          activeEntry.idleReleased = false;
          if (timing.capacityResume) delete activeEntry.capacityBytes;
          configOptions = Array.isArray(resumed?.configOptions) ? resumed.configOptions : [];
          activeEntry.configOptions = configOptions;
          activeEntry.model =
            configOptions.find((o) => o?.id === 'model' || o?.category === 'model')?.currentValue ??
            resumed?.models?.currentModelId;
          activeEntry.reasoningEffort =
            configOptions.find(
              (o) =>
                o?.id === thinkingConfigOptionId ||
                o?.id === 'thought_level' ||
                o?.category === 'thought_level',
            )?.currentValue ?? activeEntry.reasoningEffort;
          const resumedTier = resumed?._meta?.antigravity?.tier?.name;
          if (typeof resumedTier === 'string' && resumedTier.trim() && this._canPublishAuth(ownerProfile, authGenAtStart)) {
            if (this.profileDir === ownerProfile) this.accountTier = resumedTier.trim();
            this.onAuthMetaChange?.({ authenticated: true, tierName: resumedTier.trim() }, ownerProfile);
          }
        }

        if (!currentSessionId) {
          let prewarmed;
          if (isSessionTitle) timing.prewarmState = 'title';
          else if (this.config.disablePrewarm === true && !this.prewarmedSession) timing.prewarmState = 'disabled';
          else if (this.profileDir === ownerProfile && client === this.streamClient) {
            const query = {systemToolsHash, cwd, toolTag, model, reasoningEffort, thinkingConfigOptionId};
            prewarmed = this._takePrewarmedSession(query);
            timing.prewarmState = prewarmed ? 'ready' : this.prewarmTimer ? 'scheduled' : this._prewarmState;
            if (!prewarmed && this._warmFlight && !this._warmFlight.finished) {
              const pending = claimFlight(this._warmFlight, query, effectiveSignal, timing);
              if (pending) {
                prewarmed = await pending;
                if (this.profileDir !== ownerProfile || client !== this.streamClient || client.closed ||
                    !this._canPublishAuth(ownerProfile, authGenAtStart) || this.isInstallingBinary) {
                  if (prewarmed && !client.closed) client.request('session/close', {sessionId:prewarmed.sessionId},5000).catch(()=>{});
                  throw new DOMException('预热所属连接已变更', 'AbortError');
                }
              }
            }
          }
          if (prewarmed) {
            sessionSource = 'prewarm';
            currentSessionId = prewarmed.sessionId;
            configOptions = prewarmed.configOptions;
            originalDigest = prewarmed.appendDigest;
            usedSystemPromptAppend = prewarmed.usedSystemPromptAppend;
            activeEntry = {
              sessionId: currentSessionId,
              systemToolsHash: systemToolsHash || '',
              messageHashes: [],
              cwd,
              toolTag: prewarmed.toolTag || toolTag,
              model: prewarmed.model,
              reasoningEffort: prewarmed.reasoningEffort,
              configOptions,
              lastUsedAt: Date.now(),
              busy: true,
              needsResume: false,
            };
          } else {
            sessionSource = 'new';
            const newStarted = performance.now();
            const created = await client.newSession({
              cwd,
              systemPromptAppend: supportsSystemPromptAppend ? systemPromptAppend : undefined,
              timeoutMs: 30000,
              signal: effectiveSignal,
            });
            newSessionMs = Math.round(performance.now() - newStarted);
            if (!isSessionTitle && created?.sessionId) this._creationTimes.set(client, newSessionMs);
            usedSystemPromptAppend = Boolean(supportsSystemPromptAppend && systemPromptAppend);
            if (usedSystemPromptAppend && !isSessionTitle) originalDigest = appendDigest(systemPromptAppend);
            currentSessionId = created?.sessionId;
            if (!currentSessionId) {
              throw new Error('Antigravity ACP 未返回有效的 sessionId。');
            }
            const tierName = created?._meta?.antigravity?.tier?.name;
            if (typeof tierName === 'string' && tierName.trim() && this._canPublishAuth(ownerProfile, authGenAtStart)) {
              if (this.profileDir === ownerProfile) this.accountTier = tierName.trim();
              this.onAuthMetaChange?.({ authenticated: true, tierName: tierName.trim() }, ownerProfile);
            }
            configOptions = Array.isArray(created?.configOptions) ? created.configOptions : [];
            activeEntry = {
              sessionId: currentSessionId,
              systemToolsHash: systemToolsHash || '',
              messageHashes: [],
              cwd,
              toolTag,
              model: configOptions.find((o) => o?.id === 'model' || o?.category === 'model')?.currentValue ??
                created?.models?.currentModelId,
              reasoningEffort: configOptions.find(
                (o) =>
                  o?.id === thinkingConfigOptionId ||
                  o?.id === 'thought_level' ||
                  o?.category === 'thought_level',
              )?.currentValue,
              configOptions,
              lastUsedAt: Date.now(),
              busy: true,
              needsResume: false,
            };
          }
        }

        if (sessionSource === 'new') rememberDefaultEffort(client, cwd, activeEntry.model, activeEntry.reasoningEffort);
        if (effectiveSignal.aborted) throw new DOMException('Antigravity ACP 流式请求已取消', 'AbortError');
        const configAt = performance.now();
        if (sessionSource === 'resume') {
          timing.resumeMs = Math.round(configAt - resumeAt);
          if (directResume) timing.resumeDirectMs = timing.resumeMs - (timing.resumeJoinMs ?? 0);
          else timing.resumeJoinMs = timing.resumeMs;
        }
        const modelConfigOpt = configOptions.find(
          (opt) => opt?.id === 'model' || opt?.category === 'model',
        );
        const thoughtConfigOpt = configOptions.find(
          (opt) =>
            opt?.id === thinkingConfigOptionId ||
            opt?.id === 'thought_level' ||
            opt?.category === 'thought_level' ||
            /thought|think|reason|effort/iu.test(String(opt?.id ?? opt?.name ?? '')),
        );

        if (model && model !== 'default' && activeEntry.model !== model) {
          cleanImageWait = false;
          await selectModel(client, currentSessionId, modelConfigOpt?.id, model, effectiveSignal);
          activeEntry.model = model;
        }

        if (reasoningEffort && thoughtConfigOpt?.id && activeEntry.reasoningEffort !== reasoningEffort) {
          cleanImageWait = false;
          try {
            await client.request(
              'session/set_config_option',
              {
                sessionId: currentSessionId,
                configId: thoughtConfigOpt.id,
                value: reasoningEffort,
              },
              15000,
              effectiveSignal,
            );
            activeEntry.reasoningEffort = reasoningEffort;
          } catch {
            // 忽略该模型不支持的思考档位
          }
        }

        timing.configMs = Math.round(performance.now() - configAt);
        if (originalDigest) activeEntry.appendProof = bindAppend(ownerProfile, activeEntry, originalDigest);
        let contextSize, promptAt;
        listener = (notification) => {
          if (notification?.params?.sessionId !== currentSessionId) return;
          cleanImageWait = false;
          if (promptAt !== undefined && timing.firstUpdateMs === undefined) {
            timing.firstUpdateMs = Math.round(performance.now() - promptAt);
          }
          const parsed = parseSessionUpdate(notification.params);
          if ((parsed.kind === 'thought' || parsed.kind === 'text') && parsed.text) {
            if (promptAt !== undefined && (timing.firstEventMs === undefined ||
                (parsed.kind === 'thought' && timing.firstThoughtMs === undefined) ||
                (parsed.kind === 'text' && timing.firstTextMs === undefined))) {
              const elapsed = Math.round(performance.now() - promptAt);
              timing.firstEventMs ??= elapsed;
              if (parsed.kind === 'thought') timing.firstThoughtMs ??= elapsed;
              if (parsed.kind === 'text') timing.firstTextMs ??= elapsed;
            }
            awaitingAcceptance = false;
            buffer.push({ kind: parsed.kind, text: parsed.text });
          } else if (parsed.kind === 'usage_update' && parsed.size) {
            contextSize = parsed.size;
          }
        };
        client.updateListeners.add(listener);
        try {
          const resolvedFallback =
            !usedSystemPromptAppend && fallbackPrompt
              ? typeof fallbackPrompt === 'function'
                ? fallbackPrompt()
                : fallbackPrompt
              : undefined;
          // Keep the fallback hint ready until the in-flight resume actually succeeds.
          const replayed = activeEntry?.resumeAppendBytes;
          if (activeEntry?.resumeReason) timing.resumeReason = activeEntry.resumeReason;
          const effectiveText = resolvedFallback || (clockUpdate ?? '') + (replayed && resumeHint && prompt.startsWith(resumeHint)
            ? prompt.slice(resumeHint.length) : prompt);
          if (replayed) {
            timing.resumeAppendBytes = replayed;
            if (clockUpdate) timing.clockBytes = Buffer.byteLength(clockUpdate);
            timing.textBytes = Buffer.byteLength(effectiveText);
          }
          const deferredImages = imageBlocksPromise ? await waitForTurn(imageBlocksPromise, effectiveSignal) : [];
          if (effectiveSignal.aborted) throw new DOMException('Antigravity ACP 流式请求已取消', 'AbortError');
          const extraBlocks = [
            ...(Array.isArray(promptBlocks)
              ? promptBlocks.filter((b, idx) => !(idx === 0 && b?.type === 'text'))
              : []),
            ...(Array.isArray(deferredImages) ? deferredImages : []),
          ];
          const finalPromptBlocks = [{ type: 'text', text: effectiveText }, ...extraBlocks];
          // 仅未指定时限的图片轮采用分阶段等待；显式配置仍为绝对时限。
          const imageDeadline = !this.hasConfiguredTimeout && timeoutMs == null &&
            extraBlocks.some(block => block?.type === 'image');
          if (this._startupTimes.has(client)) {
            Object.assign(timing, this._startupTimes.get(client));
            this._startupTimes.delete(client);
          }
          if (activeEntry?.preResumed && !directResume && this._resumeTimes.has(activeEntry)) {
            timing.backgroundResumeMs = this._resumeTimes.get(activeEntry);
            this._resumeTimes.delete(activeEntry);
          }
          timing.warmAtPrompt = Number(Boolean(this.prewarmInFlight));
          timing.warmDeferred = Number(Boolean(this._refill));
          beforePrompt?.({ ...timing, sessionSource, newSessionMs }, effectiveText);
          cleanImageWait = false;
          if (replayed) activeEntry.resumeAppendBytes = undefined;
          if (activeEntry?.resumeReason) activeEntry.resumeReason = undefined;
          if (activeEntry?.preResumed) activeEntry.preResumed = false;
          awaitingAcceptance = Boolean(reuseSession);
          promptAt = performance.now();
          const promptResp = await client.request(
            'session/prompt',
            { sessionId: currentSessionId, prompt: finalPromptBlocks },
            effectiveTimeout,
            effectiveSignal,
            { imageDeadline,
              onWrite: () => { timing.writeMs = Math.round(performance.now() - promptAt); },
              onWriteDone: () => { timing.writeDoneMs = Math.round(performance.now() - promptAt); },
            },
          );
          awaitingAcceptance = false;
          if (effectiveSignal.aborted) throw buffer.error || new DOMException('Antigravity ACP 流式请求已取消', 'AbortError');
          const cancelled = promptResp?.stopReason === 'cancelled';
          if (this.streamClient === client && this._refill) timing.warmDeferred = 1;
          timing.promptMs = Math.round(performance.now() - promptAt);
          const usage = normalizeAcpUsage(promptResp?.usage);
          if (usage) {
            const read = promptResp.usage.cachedReadTokens ?? promptResp.usage.cacheReadTokens;
            if (!Number.isSafeInteger(read) || read < 0) timing.cacheReadMissing = true;
            // 服务端主动取消也可能明确回报用量；只记账，不向宿主伪造完成。
            const accepted = cancelled || buffer.push({ kind: 'usage', usage, ...(contextSize ? { contextSize } : {}) });
            try {
              this.onUsage?.(usage, ownerProfile, timing.cacheReadMissing !== true);
            } catch {
              // 用量统计写入失败不阻断对话流
            }
            // 即使消费方尚未读到 usage，就地关联这次回包；不改变账号累计逻辑。
            try { onReportedUsage?.(usage, timing); } catch { /* 诊断不能阻断对话 */ }
            if (!accepted) throw buffer.error;
          }
          if (cancelled) throw new DOMException('Antigravity ACP 流式请求已取消', 'AbortError');
          buffer.finish();
        } finally {
          client.updateListeners.delete(listener);
          listener = undefined;
        }
      } catch (error) {
        if (client.closed && this.streamClient === client) {
          this.resetStreamClient();
        }
        buffer.finish(awaitingAcceptance ? sessionRejection(error) : error);
      }
    })();

    let handedOff = false;
    try {
      while (!buffer.done || buffer.size) {
        if (buffer.size) yield buffer.shift();
        else await buffer.wait();
      }
      if (buffer.error) throw buffer.error;
      if (startup && this._startupWarmup === startup) this._startupWarmup = undefined;
      if (onSessionEntry && activeEntry) {
        onSessionEntry(activeEntry, settle);
        handedOff = true;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      // 若消费者提前 break/return 退出而底层仍在流式推理，立即发 session/cancel 并中止等待，避免死等超时
      if (!buffer.done) {
        if (currentSessionId) client.notify('session/cancel', { sessionId: currentSessionId });
        if (!internalAbort.signal.aborted) internalAbort.abort();
      }
      if (!handedOff) {
        if (listener) client.updateListeners.delete(listener);
        settle();
        // 即使底层忽略取消后才返回 session/new，也应关闭迟到的会话。
        if (!activeEntry) void runPromise.then(() => settle(), () => settle());
      }
      if (startup) {
        startup.pending--;
        this._finishStartupWarmup(startup);
      }
      if (!signal?.aborted && !internalAbort.signal.aborted) {
        await runPromise.catch(() => {});
      }
    }
  }

  /** 关闭当前账号及保活池中的全部常驻进程（用于更新 CLI 二进制防文件占用或插件退出） */
  resetAllClients() {
    this.resetStreamClient();
    for (const [, slot] of this.profilePool) {
      this._disposePooledSlot(slot);
    }
    this.profilePool.clear();
    this._cancelIdleSweep();
  }

  /** 关闭所有子进程并同步刷盘挂起（含飞行中）的热会话索引（插件卸载/DSH 退出时调用） */
  dispose() {
    if (this._warmSaveTimer || this._warmSaveDirty) {
      this._savePersistedWarmSessions();
    }
    this.resetAllClients();
    this.cancelLogin();
  }
}

