import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isOpenAcpVersion, killProcessTree, locateAgyBinary, defaultProfileDir } from './agy-binary.js';

/** 尝试用系统默认浏览器打开官方 Google 登录链接（不经 cmd.exe，避免 & 截断与命令注入） */
function openExternalUrl(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {
    // 忽略无桌面环境时的打开错误
  }
}

const GOOGLE_AUTH_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>]+/u;
const DEFAULT_PROTOCOL_VERSION = 1;
const MAX_WARM_SESSIONS = 4;
const MAX_POOLED_PROFILES = 3;
const CLIENT_INFO = {
  name: 'dsh-antigravity-acp',
  title: 'DSH Antigravity ACP',
  version: '0.8.1',
};

/**
 * 从 agy 输出行中提取官方 Google OAuth 登录链接（仅接受 accounts.google.com 标准授权地址）。
 * @param {string} line
 * @returns {string | undefined}
 */
export function extractGoogleAuthUrl(line) {
  const match = GOOGLE_AUTH_URL_RE.exec(String(line ?? ''));
  if (!match) return undefined;
  try {
    const parsed = new URL(match[0]);
    if (parsed.origin !== 'https://accounts.google.com') return undefined;
    if (parsed.searchParams.get('response_type') !== 'code') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * 从 ACP session/update 通知中抽取可读文本与思考内容。
 * @param {any} params
 * @returns {{ kind: 'text' | 'thought' | 'tool' | 'other', text?: string, title?: string, status?: string }}
 */
export function parseSessionUpdate(params) {
  const update = params?.update ?? params;
  if (!update || typeof update !== 'object') return { kind: 'other' };

  const type = update.sessionUpdate ?? update.type;
  if (type === 'agent_message_chunk' || type === 'message_chunk' || type === 'text') {
    const text = typeof update.content === 'string'
      ? update.content
      : update.content?.text ?? update.text ?? '';
    return { kind: 'text', text: String(text) };
  }
  if (type === 'agent_thought_chunk' || type === 'thought_chunk' || type === 'thought') {
    const text = typeof update.content === 'string'
      ? update.content
      : update.content?.text ?? update.text ?? '';
    return { kind: 'thought', text: String(text) };
  }
  if (type === 'tool_call' || type === 'tool_call_update') {
    return {
      kind: 'tool',
      title: String(update.title ?? update.name ?? 'tool'),
      status: String(update.status ?? ''),
    };
  }
  if (type === 'usage_update') {
    const used = Number(update.used);
    const size = Number(update.size);
    return {
      kind: 'usage_update',
      used: Number.isFinite(used) && used >= 0 ? Math.trunc(used) : undefined,
      size: Number.isFinite(size) && size > 0 ? Math.trunc(size) : undefined,
    };
  }
  return { kind: 'other' };
}

/**
 * 将底层 ACP JSON-RPC 错误或网络异常翻译为带操作指引的友好中文提示，同时保留原始关键细节。
 * @param {string | number | undefined} code
 * @param {string} detail
 * @returns {string}
 */
export function formatFriendlyAcpError(code, detail) {
  const raw = String(detail ?? '').trim();
  const codeTag = code !== undefined && code !== null && code !== '' ? `[${code}] ` : '';

  if (/resource_exhausted|quota|rate.?limit|too many requests|\b429\b/iu.test(raw)) {
    return `当前 Google 账号额度已达上限或触发限流，可在「设置 -> Antigravity ACP」切换其他账号或稍后重试。（${codeTag}${raw}）`;
  }
  if (/not logged in|unauthenticated|sign in|authentication required|invalid_grant|\boauth\b/iu.test(raw) || Number(code) === -32000) {
    return `当前 Google 账号未登录或授权已过期，请在「设置 -> Antigravity ACP」重新登录。（${codeTag}${raw}）`;
  }
  if (/etimedout|econnrefused|enotfound|econnreset|socket hang up|tls|proxy|network/iu.test(raw)) {
    return `连接 Google Antigravity 服务失败，请检查本地网络或代理设置后重试。（${codeTag}${raw}）`;
  }
  return `ACP 错误 [${code ?? 'unknown'}]: ${raw}`;
}

/**
 * 将官方 agy acp 返回的 session/prompt usage 映射为 DSH 标准 TokenUsage（各桶互不重叠）。
 * @param {any} raw
 * @returns {{ inputTokens: number, outputTokens: number, totalTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, reasoningTokens?: number } | undefined}
 */
export function normalizeAcpUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const toInt = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
  };
  const inputTokens = toInt(raw.inputTokens);
  const outputTokens = toInt(raw.outputTokens);
  const cacheReadTokens = toInt(raw.cachedReadTokens ?? raw.cacheReadTokens);
  const cacheWriteTokens = toInt(raw.cachedWriteTokens ?? raw.cacheWriteTokens);
  const reasoningTokens = toInt(raw.thoughtTokens ?? raw.reasoningTokens);
  const sum = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (sum === 0) return undefined;

  // 始终以互不重叠各桶之和作为权威 totalTokens，避免个别模型重复计入 thoughtTokens 导致 DSH 判定记账不一致
  const totalTokens = sum;

  /** @type {any} */
  const usage = {
    inputTokens,
    outputTokens,
    totalTokens,
  };
  if (cacheReadTokens > 0) usage.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens > 0) usage.cacheWriteTokens = cacheWriteTokens;
  if (reasoningTokens > 0) usage.reasoningTokens = reasoningTokens;
  return usage;
}

/**
 * 单个官方 agy.exe acp 进程客户端（JSON-RPC 2.0 over stdio）。
 */
export class AntigravityAcpClient {
  /**
   * @param {{
   *   executablePath: string,
   *   profileDir: string,
   *   cwd: string,
   *   authMethod?: string,
   *   allowWrite?: boolean,
   *   onAuthUrl?: (url: string) => void,
   *   onStderr?: (line: string) => void,
   * }} options
   */
  constructor(options) {
    this.executablePath = options.executablePath;
    this.profileDir = options.profileDir;
    this.cwd = options.cwd;
    this.authMethod = options.authMethod || 'oauth-personal';
    this.allowRead = options.allowRead !== false;
    this.allowWrite = options.allowWrite === true;
    this.processPerSession = options.processPerSession === true;
    this.suppressBrowser = options.suppressBrowser !== false;
    this.onAuthUrl = options.onAuthUrl;
    this.onStderr = options.onStderr;

    this.child = undefined;
    this.nextId = 1;
    this.pending = new Map();
    this.updateListeners = new Set();
    this.stderrTail = [];
    this.initialized = false;
    this.startPromise = undefined;
    this.initResult = undefined;
    this.lastAuthUrl = undefined;
    this.closed = false;
  }

  /** 启动 agy.exe acp 子进程并完成 initialize 握手（并发调用自动合并为单次启动） */
  async start(timeoutMs = 20000) {
    if (this.closed) {
      throw new Error('Antigravity ACP 客户端已关闭。');
    }
    if (this.initialized) return this.initResult;
    if (this.startPromise) return this.startPromise;
    const task = this._doStart(timeoutMs).catch((error) => {
      if (this.startPromise === task) this.startPromise = undefined;
      throw error;
    });
    this.startPromise = task;
    return task;
  }

  async _doStart(timeoutMs = 20000) {
    mkdirSync(this.profileDir, { recursive: true });

    const baseEnv = { ...process.env };
    if (!this.suppressBrowser) {
      delete baseEnv.SSH_CONNECTION;
      delete baseEnv.SSH_CLIENT;
      delete baseEnv.SSH_TTY;
    }

    const acpArgs = [
      'acp',
      ...(this.processPerSession ? ['--process-per-session'] : []),
      '--gemini-dir',
      this.profileDir,
      '--app-data-dir',
      'antigravity-acp',
    ];
    const child = spawn(
      this.executablePath,
      acpArgs,
      {
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...baseEnv,
          GEMINI_HOME: this.profileDir,
          AGY_ACP_FORCE_FILE_STORAGE: '1',
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
          ...(this.suppressBrowser && this.authMethod === 'oauth-personal'
            ? { SSH_CONNECTION: baseEnv.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0' }
            : {}),
        },
      },
    );
    this.child = child;

    const stdoutRl = createInterface({ input: child.stdout });
    stdoutRl.on('line', (line) => this._handleStdoutLine(line));

    const stderrRl = createInterface({ input: child.stderr });
    stderrRl.on('line', (line) => this._handleStderrLine(line));

    child.on('error', (error) => {
      this._rejectAll(new Error(`无法启动 Antigravity CLI (${this.executablePath}): ${error.message}`));
    });
    child.on('close', (code, signal) => {
      this.closed = true;
      const tail = this.stderrTail.slice(-5).join('\n');
      this._rejectAll(
        new Error(
          `Antigravity ACP 进程已退出 (code=${code}, signal=${signal ?? 'none'})${tail ? `\n${tail}` : ''}`,
        ),
      );
    });

    const result = await this.request(
      'initialize',
      {
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: this.allowRead !== false,
            writeTextFile: this.allowWrite,
          },
          terminal: false,
        },
        clientInfo: CLIENT_INFO,
      },
      timeoutMs,
    );

    const serverVersion = result?.agentInfo?.version;
    if (serverVersion && !isOpenAcpVersion(serverVersion)) {
      this.close();
      throw new Error(
        `本机 agy 版本过低 (${serverVersion})，官方开放 ACP 协议需要 >= 1.5.1。`,
      );
    }

    this.initResult = result;
    this.initialized = true;
    return result;
  }

  /**
   * 触发官方 authenticate 握手。
   * 如果未登录，agy 会在 stdout/stderr 打印官方 Google 登录链接，本方法可选择等待链接或等待完成。
   */
  async authenticate({ timeoutMs = 15000 } = {}) {
    await this.start();
    return await this.request('authenticate', { methodId: this.authMethod }, timeoutMs);
  }

  /** 创建新的 ACP 会话 */
  async newSession({ cwd, systemPromptAppend, timeoutMs = 30000, signal } = {}) {
    await this.start();
    const params = {
      cwd: cwd || this.cwd,
      mcpServers: [],
    };
    if (
      systemPromptAppend &&
      this.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true
    ) {
      params._meta = { antigravity: { systemPrompt: { append: systemPromptAppend } } };
    }
    return await this.request('session/new', params, timeoutMs, signal);
  }

  /** 恢复已有 ACP 会话（用于 DSH 重启后跨进程续接热会话） */
  async resumeSession({ sessionId, cwd, timeoutMs = 20000, signal } = {}) {
    await this.start();
    return await this.request(
      'session/resume',
      {
        sessionId,
        cwd: cwd || this.cwd,
        mcpServers: [],
      },
      timeoutMs,
      signal,
    );
  }

  /** 在指定 ACP 会话中发送一轮 prompt 并收集完整回复 */
  async prompt({ sessionId, text, model, timeoutMs = 180000, signal } = {}) {
    await this.start();

    if (model) {
      try {
        await this.request('session/set_model', { sessionId, modelId: model }, 15000);
      } catch {
        // 部分版本使用 set_config_option 或不支持按轮切换模型，忽略不阻塞主流程
      }
    }

    const textChunks = [];
    const thoughtChunks = [];
    const toolEvents = [];

    const listener = (notification) => {
      if (notification?.params?.sessionId && notification.params.sessionId !== sessionId) return;
      const parsed = parseSessionUpdate(notification.params);
      if (parsed.kind === 'text' && parsed.text) textChunks.push(parsed.text);
      else if (parsed.kind === 'thought' && parsed.text) thoughtChunks.push(parsed.text);
      else if (parsed.kind === 'tool') toolEvents.push(`${parsed.title}${parsed.status ? ` (${parsed.status})` : ''}`);
    };

    this.updateListeners.add(listener);

    const onAbort = () => {
      this.notify('session/cancel', { sessionId });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await this.request(
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text }],
        },
        timeoutMs,
        signal,
      );
      return {
        sessionId,
        stopReason: response?.stopReason ?? 'end_turn',
        text: textChunks.join('').trim(),
        thoughts: thoughtChunks.join('').trim(),
        toolsUsed: toolEvents,
        raw: response,
      };
    } finally {
      this.updateListeners.delete(listener);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 发送 JSON-RPC 请求 */
  request(method, params, timeoutMs = 30000, signal) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException(`Antigravity ACP 请求 "${method}" 已取消`, 'AbortError'));
    }
    if (this.closed || !this.child?.stdin?.writable) {
      return Promise.reject(new Error('Antigravity ACP 进程未运行或已关闭。'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Antigravity ACP 请求 "${method}" 超时 (${timeoutMs}ms)`));
      }, timeoutMs);

      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new DOMException(`Antigravity ACP 请求 "${method}" 已取消`, 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      });

      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.child.stdin.write(payload, 'utf8', (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            entry.reject(err);
          }
        }
      });
    });
  }

  /** 发送 JSON-RPC 通知（无响应） */
  notify(method, params) {
    if (this.closed || !this.child?.stdin?.writable) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    this.child.stdin.write(payload, 'utf8');
  }

  /** 主动关闭子进程 */
  close() {
    this.closed = true;
    this._rejectAll(new Error('Antigravity ACP 客户端已关闭。'));
    if (this.child && !this.child.killed) {
      killProcessTree(this.child);
    }
  }

  _handleStdoutLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return;

    // 合法 JSON-RPC 行必以 '{' 开头，快速短路跳过 99.99% 流式行的 OAuth URL 正则匹配
    if (line.charCodeAt(0) !== 123) {
      const authUrl = extractGoogleAuthUrl(line);
      if (authUrl) {
        this.lastAuthUrl = authUrl;
        this.onAuthUrl?.(authUrl);
        return;
      }
    }

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // 1. 对本客户端请求的响应
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        const detail = msg.error.data?.details || msg.error.message || JSON.stringify(msg.error);
        entry.reject(new Error(formatFriendlyAcpError(msg.error.code, detail)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. 服务端发来的权限/输入请求（默认自动安全应答：只读或拒绝高危写操作）
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this._handleServerRequest(msg);
      return;
    }

    // 3. 服务端流式通知（如 session/update）
    if (msg.method === 'session/update') {
      for (const listener of this.updateListeners) {
        try {
          listener(msg);
        } catch {
          // ignore listener error
        }
      }
    }
  }

  _handleServerRequest(msg) {
    if (msg.method === 'session/request_permission') {
      const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
      // 仅在 allowWrite=true 时允许自动批准，否则选择 reject/deny 或首个安全选项
      const preferred = this.allowWrite
        ? options.find((opt) => /allow|approve/i.test(String(opt.kind ?? opt.optionId ?? '')))
        : options.find((opt) => /reject|deny|cancel/i.test(String(opt.kind ?? opt.optionId ?? '')));
      const chosen = preferred ?? options[options.length - 1];
      const result = chosen
        ? { outcome: { outcome: 'selected', optionId: chosen.optionId ?? chosen.id } }
        : { outcome: { outcome: 'cancelled' } };
      this._sendResponse(msg.id, result);
      return;
    }

    // 其他未实现的客户端回调，返回标准 JSON-RPC method not found
    this._sendError(msg.id, -32601, `Method not supported by DSH ACP bridge: ${msg.method}`);
  }

  _sendResponse(id, result) {
    if (this.closed || !this.child?.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n', 'utf8');
  }

  _sendError(id, code, message) {
    if (this.closed || !this.child?.stdin?.writable) return;
    this.child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n',
      'utf8',
    );
  }

  _handleStderrLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return;
    this.stderrTail.push(line);
    if (this.stderrTail.length > 30) this.stderrTail.shift();
    const authUrl = extractGoogleAuthUrl(line);
    if (authUrl) {
      this.lastAuthUrl = authUrl;
      this.onAuthUrl?.(authUrl);
    }
    this.onStderr?.(line);
  }

  _rejectAll(error) {
    for (const [, entry] of this.pending) {
      entry.reject(error);
    }
    this.pending.clear();
  }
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
    /** @type {Map<string, { sessionId: string, systemToolsHash: string, messageHashes: string[], model?: string, reasoningEffort?: string, configOptions: any[], lastUsedAt: number, busy: boolean }>} */
    this.warmSessions = new Map();
    /** @type {Map<string, { streamClient: any, streamClientReady: any, warmSessions: Map<string, any>, prewarmedSession: any, prewarmTimer: any, prewarmInFlight: boolean, accountTier: string, lastUsedAt: number }>} */
    this.profilePool = new Map();
    /** @type {{ sessionId: string, systemToolsHash: string, cwd: string, model?: string, reasoningEffort?: string, configOptions: any[], createdAt: number } | undefined} */
    this.prewarmedSession = undefined;
    this.prewarmTimer = undefined;
    this.prewarmInFlight = false;
    this._warmSaveTimer = undefined;
    this._warmSaveGen = 0;
    this._warmSaveDirty = false;
    this._lastPrewarmTemplateSerialized = undefined;
    this._inFlightPrewarmTemplateKey = undefined;
    this._prewarmTemplateGen = 0;
    this.cacheStats = { hits: 0, misses: 0 };
    this.loginState = {
      inProgress: false,
      authenticated: false,
      authorizationUrl: undefined,
      message: '',
      error: '',
    };
    this._loadPersistedWarmSessions();
  }

  _warmSessionsPath() {
    return join(this.profileDir, 'warm-sessions.json');
  }

  _prewarmTemplatePath() {
    return join(this.profileDir, 'prewarm-template.json');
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
    if (!systemToolsHash || !cwd) return;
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
    };
    const fingerprint = JSON.stringify({
      systemToolsHash: payload.systemToolsHash,
      cwd: payload.cwd,
      toolTag: payload.toolTag,
      model: payload.model,
      reasoningEffort: payload.reasoningEffort,
      thinkingConfigOptionId: payload.thinkingConfigOptionId,
      appendLen: payload.systemPromptAppend?.length ?? 0,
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
    mkdir(ownerProfile, { recursive: true })
      .then(() => writeFile(tmp, serialized, 'utf8'))
      .then(() => {
        if (this.profileDir !== ownerProfile || this._prewarmTemplateGen !== gen) {
          return rm(tmp, { force: true }).catch(() => {});
        }
        return rename(tmp, target).then(() => {
          if (this.profileDir === ownerProfile && this._prewarmTemplateGen === gen) {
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

  /** DSH 重启预连完成后，按持久化模板立即后台预热 1 个空白会话，消除重启后首个全新对话的 4~5s newSession 等待 */
  prewarmFromPersistedTemplate() {
    if (this.config.disablePrewarm === true) return false;
    if (this.prewarmedSession || this.prewarmInFlight) return false;
    if (!this.streamClient || this.streamClient.closed) return false;
    try {
      const p = this._prewarmTemplatePath();
      if (!existsSync(p)) return false;
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
      if (
        !parsed?.systemToolsHash ||
        !parsed?.cwd ||
        Date.now() - (Number(parsed.savedAt) || 0) > maxAgeMs
      ) {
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
        delayMs: 0,
        skipTemplateSave: true,
      });
      return true;
    } catch {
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
          systemToolsHash: String(item.systemToolsHash),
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
  _serializeWarmSessions() {
    const items = [];
    for (const entry of this.warmSessions.values()) {
      if (!entry?.sessionId || !entry?.systemToolsHash || !entry?.messageHashes?.length) continue;
      items.push({
        sessionId: entry.sessionId,
        systemToolsHash: entry.systemToolsHash,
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
    if (this._warmSaveTimer) clearTimeout(this._warmSaveTimer);
    this._warmSaveDirty = true;
    const ownerProfile = this.profileDir;
    const gen = ++this._warmSaveGen;
    this._warmSaveTimer = setTimeout(() => {
      this._warmSaveTimer = undefined;
      if (this.profileDir !== ownerProfile || this._warmSaveGen !== gen) return;
      const serialized = this._serializeWarmSessions();
      if (this._lastWarmSessionsSerialized === serialized) {
        this._warmSaveDirty = false;
        return;
      }
      const target = join(ownerProfile, 'warm-sessions.json');
      const tmp = `${target}.${process.pid}.${gen}.tmp`;
      mkdir(ownerProfile, { recursive: true })
        .then(() => writeFile(tmp, serialized, 'utf8'))
        .then(() => {
          if (this.profileDir !== ownerProfile || this._warmSaveGen !== gen) {
            return rm(tmp, { force: true }).catch(() => {});
          }
          return rename(tmp, target).then(() => {
            if (this.profileDir === ownerProfile && this._warmSaveGen === gen) {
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
    if (this.prewarmTimer) {
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = undefined;
    }
    const stale = this.prewarmedSession;
    this.prewarmedSession = undefined;
    if (stale?.sessionId && this.streamClient && !this.streamClient.closed) {
      this.streamClient.request('session/close', { sessionId: stale.sessionId }, 5000).catch(() => {});
    }
  }

  /** 查看当前是否有可复用的预热会话（只读，用于对齐其专属防碰撞 toolTag） */
  peekPrewarmedToolTag({ systemToolsHash, cwd }) {
    const entry = this.prewarmedSession;
    if (!entry) return undefined;
    const expired = Date.now() - entry.createdAt > 10 * 60 * 1000;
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
    if (this.config.disablePrewarm === true) return;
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
    const now = Date.now();
    if (
      this.prewarmedSession &&
      this.prewarmedSession.systemToolsHash === systemToolsHash &&
      this.prewarmedSession.cwd === cwd &&
      (!model || this.prewarmedSession.model === model) &&
      (!reasoningEffort || this.prewarmedSession.reasoningEffort === reasoningEffort) &&
      now - this.prewarmedSession.createdAt < 8 * 60 * 1000
    ) {
      return;
    }
    if (this.prewarmTimer) clearTimeout(this.prewarmTimer);
    const ownerProfile = this.profileDir;
    this.prewarmTimer = setTimeout(() => {
      this.prewarmTimer = undefined;
      if (
        this.profileDir !== ownerProfile ||
        this.prewarmInFlight ||
        !this.streamClient ||
        this.streamClient.closed
      ) {
        return;
      }
      this.prewarmInFlight = true;
      const client = this.streamClient;
      const supportsAppend =
        client.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
      (async () => {
        const created = await client.newSession({
          cwd,
          systemPromptAppend: supportsAppend ? systemPromptAppend : undefined,
          timeoutMs: 25000,
        });
        if (
          !created?.sessionId ||
          client.closed ||
          this.streamClient !== client ||
          this.profileDir !== ownerProfile
        ) {
          // 中途切号或客户端已被替换时主动关闭孤儿会话（旧 client 可能仍在保活池中）
          if (created?.sessionId && !client.closed) {
            client.request('session/close', { sessionId: created.sessionId }, 5000).catch(() => {});
          }
          return;
        }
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
        let currentModel = modelConfigOpt?.currentValue;
        let currentThought = thoughtConfigOpt?.currentValue;

        // 后台提前配好上次使用的模型与思考档位，新对话首轮免去 1~2 次串行配置 RPC
        if (model && currentModel !== model) {
          let modelSet = false;
          if (modelConfigOpt?.id) {
            try {
              await client.request(
                'session/set_config_option',
                { sessionId: created.sessionId, configId: modelConfigOpt.id, value: model },
                15000,
              );
              modelSet = true;
            } catch {
              // 回退到 session/set_model
            }
          }
          if (!modelSet) {
            try {
              await client.request(
                'session/set_model',
                { sessionId: created.sessionId, modelId: model },
                15000,
              );
              modelSet = true;
            } catch {
              // ignore
            }
          }
          if (modelSet) currentModel = model;
        }
        if (
          reasoningEffort &&
          thoughtConfigOpt?.id &&
          currentThought !== reasoningEffort &&
          !client.closed &&
          this.streamClient === client &&
          this.profileDir === ownerProfile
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
        if (client.closed || this.streamClient !== client || this.profileDir !== ownerProfile) {
          if (!client.closed) {
            client.request('session/close', { sessionId: created.sessionId }, 5000).catch(() => {});
          }
          return;
        }
        this._clearPrewarmedSession();
        this.prewarmedSession = {
          sessionId: created.sessionId,
          systemToolsHash,
          cwd,
          toolTag,
          usedSystemPromptAppend: Boolean(supportsAppend && systemPromptAppend),
          model: currentModel,
          reasoningEffort: currentThought,
          configOptions,
          createdAt: Date.now(),
        };
      })()
        .catch(() => {
          // 后台预热失败静默忽略，不影响正常主流程
        })
        .finally(() => {
          this.prewarmInFlight = false;
        });
    }, Math.max(0, Number(delayMs) || 0));
    this.prewarmTimer.unref?.();
  }

  /** 尝试消费与当前工作区、系统指令指纹及工具标签完全匹配的预热空白会话 */
  _takePrewarmedSession({ systemToolsHash, cwd, toolTag }) {
    const entry = this.prewarmedSession;
    if (!entry) return undefined;
    const expired = Date.now() - entry.createdAt > 10 * 60 * 1000;
    const tagMismatch = Boolean(entry.toolTag && toolTag && entry.toolTag !== toolTag);
    if (expired || entry.systemToolsHash !== systemToolsHash || entry.cwd !== cwd || tagMismatch) {
      if (expired) this._clearPrewarmedSession();
      return undefined;
    }
    this.prewarmedSession = undefined;
    return entry;
  }

  /** 获取运行态与缓存统计信息（供设置页展示） */
  getRuntimeStats() {
    this._evictExpiredSessions();
    return {
      streamClientAlive: Boolean(this.streamClient && !this.streamClient.closed),
      warmSessions: this.warmSessions.size,
      cacheHits: this.cacheStats.hits,
      cacheMisses: this.cacheStats.misses,
      tierName: this.accountTier || '',
    };
  }

  /**
   * 重启后台静默预恢复最近 1 条 1 小时内活跃的持久化热会话（零 Token 消耗），
   * 让 DSH 重启后续聊首句直接省去 session/resume 往返延迟。
   */
  async preResumeLatestWarmSession() {
    if (this.config.disablePrewarm === true) return false;
    const client = this.streamClient;
    if (!client || client.closed) return false;
    const ownerProfile = this.profileDir;
    const now = Date.now();
    const maxPreResumeAgeMs = 60 * 60 * 1000;
    let latest;
    for (const entry of this.warmSessions.values()) {
      if (!entry.needsResume || entry.busy || entry.preResumePromise) continue;
      if (now - (entry.lastUsedAt || 0) > maxPreResumeAgeMs) continue;
      if (!latest || (entry.lastUsedAt || 0) > (latest.lastUsedAt || 0)) {
        latest = entry;
      }
    }
    if (!latest) return false;

    // 不设 latest.busy = true，避免用户重启后立即发首句时被 matchWarmSession 跳过而退回冷建；
    // 改为挂在 latest.preResumePromise 上，供首句 streamTurn 直接复用等待。
    const task = (async () => {
      try {
        const resumed = await client.resumeSession({
          sessionId: latest.sessionId,
          cwd: latest.cwd || process.cwd(),
          timeoutMs: 15000,
        });
        if (client.closed || this.streamClient !== client || this.profileDir !== ownerProfile) {
          return false;
        }
        const configOptions = Array.isArray(resumed?.configOptions) ? resumed.configOptions : [];
        latest.needsResume = false;
        latest.configOptions = configOptions;
        latest.model =
          configOptions.find((o) => o?.id === 'model' || o?.category === 'model')?.currentValue ??
          latest.model;
        latest.reasoningEffort =
          configOptions.find((o) => o?.id === 'thought_level' || o?.category === 'thought_level')
            ?.currentValue ?? latest.reasoningEffort;
        const resumedTier = resumed?._meta?.antigravity?.tier?.name;
        if (typeof resumedTier === 'string' && resumedTier.trim()) {
          this.accountTier = resumedTier.trim();
          this.onAuthMetaChange?.({ authenticated: true, tierName: this.accountTier }, ownerProfile);
        }
        return true;
      } catch {
        // 预恢复失败静默保留原状态，首句时再按既有逻辑无感重建
        return false;
      } finally {
        if (latest.preResumePromise === task) {
          latest.preResumePromise = undefined;
        }
      }
    })();
    latest.preResumePromise = task;
    return await task;
  }

  /** 清理超过闲置上限的热 ACP 会话或超出 LRU 上限（6 个）的旧会话 */
  _evictExpiredSessions() {
    const now = Date.now();
    const maxIdleMs = 15 * 60 * 1000;
    const maxPersistMs = 24 * 60 * 60 * 1000;
    let changed = false;
    for (const [id, entry] of this.warmSessions) {
      const limit = entry.needsResume ? maxPersistMs : maxIdleMs;
      if (!entry.busy && !entry.preResumePromise && now - entry.lastUsedAt > limit) {
        this.warmSessions.delete(id);
        changed = true;
        if (!entry.needsResume && this.streamClient && !this.streamClient.closed) {
          this.streamClient.request('session/close', { sessionId: id }, 5000).catch(() => {});
        }
      }
    }
    while (this.warmSessions.size > MAX_WARM_SESSIONS) {
      let oldestId;
      let oldestTime = Infinity;
      for (const [id, entry] of this.warmSessions) {
        if (!entry.busy && !entry.preResumePromise && entry.lastUsedAt < oldestTime) {
          oldestTime = entry.lastUsedAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      const old = this.warmSessions.get(oldestId);
      this.warmSessions.delete(oldestId);
      changed = true;
      if (!old?.needsResume && this.streamClient && !this.streamClient.closed) {
        this.streamClient.request('session/close', { sessionId: oldestId }, 5000).catch(() => {});
      }
    }
    if (changed) this._scheduleSavePersistedWarmSessions();
  }

  /**
   * 查找可原地复用的热 ACP Session（用于多轮增量发送、命中服务端 KV Cache）。
   * 仅当 systemToolsHash 一致、历史前缀哈希严格匹配且未夹杂其他供应商的多轮回复时复用。
   */
  matchWarmSession({ systemToolsHash, messageHashes = [], messages = [] }) {
    this._evictExpiredSessions();
    if (!systemToolsHash || messageHashes.length === 0) return undefined;

    let best;
    for (const entry of this.warmSessions.values()) {
      if (entry.busy || entry.systemToolsHash !== systemToolsHash) continue;
      const k = entry.messageHashes.length;
      if (k === 0 || k >= messageHashes.length) continue;

      let prefixMatch = true;
      for (let i = 0; i < k; i += 1) {
        if (entry.messageHashes[i] !== messageHashes[i]) {
          prefixMatch = false;
          break;
        }
      }
      if (!prefixMatch) continue;

      // 上一轮 agy 自己刚回复的 assistant 消息已在 ACP 会话内，增量发送从其后的新消息开始
      let deltaStart = k;
      if (messages[k]?.role === 'assistant') {
        deltaStart = k + 1;
      }
      if (deltaStart >= messageHashes.length) continue;

      // 若后续新增消息里又出现了 assistant，说明中间切过其他供应商，安全回退到重建会话
      let hasForeignAssistant = false;
      for (let i = deltaStart; i < messages.length; i += 1) {
        if (messages[i]?.role === 'assistant') {
          hasForeignAssistant = true;
          break;
        }
      }
      if (hasForeignAssistant) continue;

      const isBetter =
        !best ||
        k > best.entry.messageHashes.length ||
        (k === best.entry.messageHashes.length &&
          ((!entry.needsResume && best.entry.needsResume) ||
            (Boolean(entry.needsResume) === Boolean(best.entry.needsResume) &&
              entry.lastUsedAt > best.entry.lastUsedAt)));
      if (isBetter) {
        best = { entry, deltaStart };
      }
    }
    if (best) {
      best.entry.busy = true;
    }
    return best;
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
    if (this._warmSaveTimer || this._warmSaveDirty) {
      this._savePersistedWarmSessions();
    }
    this._lastWarmSessionsSerialized = undefined;
    //    先取消尚未触发的预热定时器，防止切号后定时器误作用于新账号
    if (this.prewarmTimer) {
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = undefined;
    }
    const prevKey = this.profileDir;
    if (this.streamClient && !this.streamClient.closed) {
      this.profilePool.set(prevKey, {
        streamClient: this.streamClient,
        streamClientReady: this.streamClientReady,
        warmSessions: this.warmSessions,
        prewarmedSession: this.prewarmedSession,
        prewarmTimer: undefined,
        prewarmInFlight: false,
        accountTier: this.accountTier,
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
      this.loginState = {
        inProgress: false,
        authenticated: true,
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
  async logout({ cwd = process.cwd() } = {}) {
    this.cancelLogin();
    this.resetStreamClient();
    this._clearPrewarmTemplate();
    const { executablePath } = this.resolveBinary();
    const client = new AntigravityAcpClient({
      executablePath,
      profileDir: this.profileDir,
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
    this.lastAuthUrl = undefined;
    this.accountTier = '';
    this._clearPersistedWarmSessions();
    this.onAuthMetaChange?.({ authenticated: false, tierName: '' });
    this.loginState = {
      inProgress: false,
      authenticated: false,
      authorizationUrl: undefined,
      message: '已退出登录。',
      error: '',
    };
    return this.getLoginState();
  }

  /** 重置常驻流式子进程（例如网络切换、重新登录或出错恢复时） */
  resetStreamClient({ preservePersisted = false } = {}) {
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
  }

  /** 获取或启动常驻复用的只读 agy.exe acp 进程（默认开启 --process-per-session 隔离各对话窗口） */
  async ensureStreamClient(cwd = process.cwd()) {
    if (this.streamClient && !this.streamClient.closed && this.streamClientReady) {
      await this.streamClientReady;
      return this.streamClient;
    }

    this.resetStreamClient({ preservePersisted: true });
    const { executablePath } = this.resolveBinary();
    const client = new AntigravityAcpClient({
      executablePath,
      profileDir: this.profileDir,
      cwd,
      authMethod: this.authMethod,
      allowRead: false,
      allowWrite: false,
      processPerSession: this.config.processPerSession !== false,
      onAuthUrl: (url) => {
        this.lastAuthUrl = url;
      },
    });
    this.streamClient = client;
    this.streamClientReady = (async () => {
      await client.start(20000);
      const authRes = await client.authenticate({ timeoutMs: 15000 });
      const tierName = authRes?._meta?.antigravity?.tier?.name;
      if (typeof tierName === 'string' && tierName.trim()) {
        this.accountTier = tierName.trim();
      }
    })();

    try {
      await this.streamClientReady;
      return client;
    } catch (error) {
      const capturedUrl = client.lastAuthUrl;
      this.resetStreamClient();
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
    const { executablePath } = this.resolveBinary();
    this.cancelLogin();
    mkdirSync(this.profileDir, { recursive: true });

    let resolveUrl;
    const urlPromise = new Promise((resolve) => {
      resolveUrl = resolve;
    });

    const child = spawn(
      executablePath,
      ['acp', '--login', '--gemini-dir', this.profileDir, '--app-data-dir', 'antigravity-acp'],
      {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          GEMINI_HOME: this.profileDir,
          AGY_ACP_FORCE_FILE_STORAGE: '1',
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
          SSH_CONNECTION: process.env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
        },
      },
    );
    this.loginProcess = child;
    this.loginState = {
      inProgress: true,
      authenticated: false,
      authorizationUrl: undefined,
      message: '正在获取官方 Google 登录链接…',
      error: '',
    };

    const stderrChunks = [];
    const onLine = (raw) => {
      const line = String(raw ?? '').trim();
      if (!line) return;
      const url = extractGoogleAuthUrl(line);
      if (url && !this.lastAuthUrl) {
        this.lastAuthUrl = url;
        resolveUrl(url);
      }
    };

    createInterface({ input: child.stdout }).on('line', onLine);
    createInterface({ input: child.stderr }).on('line', (line) => {
      stderrChunks.push(line);
      if (stderrChunks.length > 20) stderrChunks.shift();
      onLine(line);
    });

    this.lastAuthUrl = undefined;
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

    const raced = await Promise.race([
      urlPromise.then((url) => ({ status: 'url_ready', url })),
      exitPromise.then((res) => ({ status: 'exited', res })),
      new Promise((resolve) => setTimeout(() => resolve({ status: 'timeout' }), waitUrlMs)),
    ]);

    if (raced.status === 'url_ready') {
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

    if (raced.status === 'exited' && raced.res.ok) {
      this.loginProcess = undefined;
      this.loginPromise = undefined;
      this.resetStreamClient();
      this.loginState = {
        inProgress: false,
        authenticated: true,
        authorizationUrl: undefined,
        message: 'Google 账号已登录！',
        error: '',
      };
      return {
        authenticated: true,
        authorizationUrl: undefined,
        message: this.loginState.message,
      };
    }

    const errMsg =
      raced.status === 'exited'
        ? raced.res.error
        : '获取官方 Google 登录链接超时，请检查网络连接后重试。';
    this.cancelLogin();
    this.loginState = {
      inProgress: false,
      authenticated: false,
      authorizationUrl: undefined,
      message: '',
      error: errMsg,
    };
    throw new Error(errMsg);
  }

  /** 将用户从浏览器复制的授权码（或回调 URL）提交给正在等待的 `agy.exe acp --login` */
  async submitLoginCode(rawCode) {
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
      throw new Error('当前没有进行中的登录会话，请先点击「登录 Google 账号」。');
    }

    if (this.loginExpiryTimer) {
      clearTimeout(this.loginExpiryTimer);
      this.loginExpiryTimer = undefined;
    }

    const child = this.loginProcess;
    const waitExit = this.loginPromise;
    child.stdin.write(`${code}\n`, 'utf8');
    child.stdin.end();

    const result = await Promise.race([
      waitExit,
      new Promise((resolve) =>
        setTimeout(() => resolve({ ok: false, error: '提交授权码验证超时，请重新点击登录。' }), 30000),
      ),
    ]);

    if (this.loginProcess === child) {
      this.loginProcess = undefined;
      this.loginPromise = undefined;
    }

    if (result?.ok) {
      this.resetStreamClient();
      this.onAuthMetaChange?.({ authenticated: true });
      this.loginState = {
        inProgress: false,
        authenticated: true,
        authorizationUrl: undefined,
        message: 'Google 账号登录成功！正在自动刷新模型列表…',
        error: '',
      };
      return { authenticated: true, message: this.loginState.message };
    }

    killProcessTree(child);
    const errMsg = result?.error || '授权码无效或已过期，请重新点击「登录 Google 账号」。';
    this.loginState = {
      inProgress: false,
      authenticated: false,
      authorizationUrl: undefined,
      message: '',
      error: errMsg,
    };
    throw new Error(errMsg);
  }

  /**
   * 从官方 agy.exe acp 拉取当前账号的可用模型目录与 configOptions（复用常驻进程，避免每次冷启动）。
   */
  async fetchCatalog({ cwd = process.cwd(), signal } = {}) {
    const ownerProfile = this.profileDir;
    let client;
    let created;
    try {
      client = await this.ensureStreamClient(cwd);
      created = await client.newSession({ cwd, timeoutMs: 15000, signal });
    } catch (error) {
      const msg = String(error?.message ?? error ?? '');
      if (/not logged in|unauthenticated|sign in|authentication required|oauth|-32000|未登录|授权已过期/iu.test(msg)) {
        if (this.profileDir === ownerProfile) this.accountTier = '';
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
    if (models.length > 0 || tierName) {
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

  /**
   * 为 DSH 原生 LlmAdapter 提供实时流式执行：
   * - 支持复用热 ACP Session（增量发送 + 原地切模型/Thinking Level，大幅提升缓存命中率）
   * - 支持多模态 promptBlocks（文本 + 图片）
   */
  async *streamTurn({
    prompt,
    fallbackPrompt,
    promptBlocks,
    systemPromptAppend,
    reuseSession,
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
    if (signal?.aborted) {
      throw new DOMException('Antigravity ACP 流式请求已取消', 'AbortError');
    }
    // 锁定本轮对话归属的账号目录与热会话 Map，防止流式输出中途切号造成跨账号污染
    const ownerProfile = this.profileDir;
    const ownerWarmSessions = this.warmSessions;
    const client = await this.ensureStreamClient(cwd);

    const queue = [];
    let queueHead = 0;
    let notifyWaiter = undefined;
    let done = false;
    let streamError = undefined;
    const internalAbort = new AbortController();
    const effectiveSignal = internalAbort.signal;

    const push = (item) => {
      queue.push(item);
      if (notifyWaiter) {
        const wake = notifyWaiter;
        notifyWaiter = undefined;
        wake();
      }
    };

    const finish = (err) => {
      if (err) streamError = err;
      done = true;
      if (notifyWaiter) {
        const wake = notifyWaiter;
        notifyWaiter = undefined;
        wake();
      }
    };

    let currentSessionId = reuseSession?.sessionId;
    let activeEntry = reuseSession;
    if (activeEntry) {
      activeEntry.busy = true;
      this.cacheStats.hits += 1;
    } else {
      this.cacheStats.misses += 1;
    }

    const onAbort = () => {
      if (currentSessionId) client.notify('session/cancel', { sessionId: currentSessionId });
      if (!internalAbort.signal.aborted) internalAbort.abort();
      finish(new DOMException('Antigravity ACP 流式请求已取消', 'AbortError'));
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    const runPromise = (async () => {
      let succeeded = false;
      try {
        let configOptions = activeEntry?.configOptions ?? [];
        const supportsSystemPromptAppend =
          client.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
        let usedSystemPromptAppend = Boolean(currentSessionId);

        // 若后台 preResumeLatestWarmSession 正在飞行中，直接复用该 Promise 等待其完成（不重复发 session/resume，也不误走冷新建）
        if (currentSessionId && activeEntry?.preResumePromise) {
          await activeEntry.preResumePromise.catch(() => {});
          if (effectiveSignal.aborted) {
            throw new DOMException('Antigravity ACP 流式请求已取消', 'AbortError');
          }
          configOptions = activeEntry.configOptions ?? configOptions;
        }

        // 若命中来自磁盘持久化的热会话（DSH 重启后），先通过官方 session/resume 恢复
        if (currentSessionId && activeEntry?.needsResume) {
          const resumed = await client.resumeSession({
            sessionId: currentSessionId,
            cwd: activeEntry.cwd || cwd,
            timeoutMs: 20000,
            signal: effectiveSignal,
          });
          activeEntry.needsResume = false;
          configOptions = Array.isArray(resumed?.configOptions) ? resumed.configOptions : [];
          activeEntry.configOptions = configOptions;
          activeEntry.model =
            configOptions.find((o) => o?.id === 'model' || o?.category === 'model')?.currentValue ??
            activeEntry.model;
          activeEntry.reasoningEffort =
            configOptions.find(
              (o) =>
                o?.id === thinkingConfigOptionId ||
                o?.id === 'thought_level' ||
                o?.category === 'thought_level',
            )?.currentValue ?? activeEntry.reasoningEffort;
          const resumedTier = resumed?._meta?.antigravity?.tier?.name;
          if (typeof resumedTier === 'string' && resumedTier.trim()) {
            if (this.profileDir === ownerProfile) this.accountTier = resumedTier.trim();
            this.onAuthMetaChange?.({ authenticated: true, tierName: resumedTier.trim() }, ownerProfile);
          }
        }

        if (!currentSessionId) {
          const prewarmed =
            this.profileDir === ownerProfile
              ? this._takePrewarmedSession({ systemToolsHash, cwd, toolTag })
              : undefined;
          if (prewarmed) {
            currentSessionId = prewarmed.sessionId;
            configOptions = prewarmed.configOptions;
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
            const created = await client.newSession({
              cwd,
              systemPromptAppend: supportsSystemPromptAppend ? systemPromptAppend : undefined,
              timeoutMs: 30000,
              signal: effectiveSignal,
            });
            usedSystemPromptAppend = Boolean(supportsSystemPromptAppend && systemPromptAppend);
            currentSessionId = created?.sessionId;
            if (!currentSessionId) {
              throw new Error('Antigravity ACP 未返回有效的 sessionId。');
            }
            const tierName = created?._meta?.antigravity?.tier?.name;
            if (typeof tierName === 'string' && tierName.trim()) {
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
              model: configOptions.find((o) => o?.id === 'model' || o?.category === 'model')?.currentValue,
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

        if (model && activeEntry.model !== model) {
          let modelSet = false;
          if (modelConfigOpt?.id) {
            try {
              await client.request(
                'session/set_config_option',
                { sessionId: currentSessionId, configId: modelConfigOpt.id, value: model },
                15000,
                effectiveSignal,
              );
              modelSet = true;
            } catch {
              // 回退到 session/set_model
            }
          }
          if (!modelSet) {
            try {
              await client.request(
                'session/set_model',
                { sessionId: currentSessionId, modelId: model },
                15000,
                effectiveSignal,
              );
              modelSet = true;
            } catch {
              // 忽略不支持的单独 set_model
            }
          }
          if (modelSet) activeEntry.model = model;
        }

        if (reasoningEffort && thoughtConfigOpt?.id && activeEntry.reasoningEffort !== reasoningEffort) {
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

        let contextSize;
        const listener = (notification) => {
          if (notification?.params?.sessionId && notification.params.sessionId !== currentSessionId) return;
          const parsed = parseSessionUpdate(notification.params);
          if ((parsed.kind === 'thought' || parsed.kind === 'text') && parsed.text) {
            push({ kind: parsed.kind, text: parsed.text });
          } else if (parsed.kind === 'usage_update' && parsed.size) {
            contextSize = parsed.size;
          }
        };
        client.updateListeners.add(listener);
        const resolvedFallback =
          !usedSystemPromptAppend && fallbackPrompt
            ? typeof fallbackPrompt === 'function'
              ? fallbackPrompt()
              : fallbackPrompt
            : undefined;
        const effectiveText = resolvedFallback || prompt;
        const extraBlocks = Array.isArray(promptBlocks)
          ? promptBlocks.filter((b, idx) => !(idx === 0 && b?.type === 'text'))
          : [];
        const finalPromptBlocks = [{ type: 'text', text: effectiveText }, ...extraBlocks];
        try {
          const promptResp = await client.request(
            'session/prompt',
            { sessionId: currentSessionId, prompt: finalPromptBlocks },
            effectiveTimeout,
            effectiveSignal,
          );
          const usage = normalizeAcpUsage(promptResp?.usage);
          if (usage) {
            push({ kind: 'usage', usage, ...(contextSize ? { contextSize } : {}) });
            try {
              this.onUsage?.(usage, ownerProfile);
            } catch {
              // 用量统计写入失败不阻断对话流
            }
          }
          succeeded = true;
          finish();
        } finally {
          client.updateListeners.delete(listener);
        }
      } catch (error) {
        if (client.closed && this.streamClient === client) {
          this.resetStreamClient();
        }
        finish(error);
      } finally {
        if (activeEntry) {
          activeEntry.busy = false;
          activeEntry.lastUsedAt = Date.now();
          const sameOwner = this.profileDir === ownerProfile;
          if (succeeded && systemToolsHash && Array.isArray(messageHashes) && !client.closed) {
            activeEntry.systemToolsHash = systemToolsHash;
            activeEntry.messageHashes = [...messageHashes];
            activeEntry.cwd = activeEntry.cwd || cwd;
            activeEntry.toolTag = activeEntry.toolTag || toolTag;
            activeEntry.needsResume = false;
            ownerWarmSessions.set(activeEntry.sessionId, activeEntry);
            if (sameOwner) {
              this._evictExpiredSessions();
              this._scheduleSavePersistedWarmSessions();
            }
            onSessionEntry?.(activeEntry);
            if (!reuseSession && sameOwner) {
              this._schedulePrewarm({
                systemToolsHash,
                systemPromptAppend,
                cwd,
                toolTag: activeEntry.toolTag,
                model: activeEntry.model,
                reasoningEffort: activeEntry.reasoningEffort,
                thinkingConfigOptionId,
              });
            }
          } else {
            ownerWarmSessions.delete(activeEntry.sessionId);
            if (sameOwner) {
              this._scheduleSavePersistedWarmSessions();
            }
            if (currentSessionId && !client.closed && !activeEntry.needsResume) {
              client.request('session/close', { sessionId: currentSessionId }, 5000).catch(() => {});
            }
          }
        }
      }
    })();

    try {
      while (!done || queueHead < queue.length) {
        if (queueHead < queue.length) {
          const next = queue[queueHead];
          queue[queueHead] = undefined;
          queueHead += 1;
          if (queueHead === queue.length) {
            queue.length = 0;
            queueHead = 0;
          }
          yield next;
          continue;
        }
        await new Promise((resolve) => {
          notifyWaiter = resolve;
        });
      }
      if (streamError) throw streamError;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      // 若消费者提前 break/return 退出而底层仍在流式推理，立即发 session/cancel 并中止等待，避免死等超时
      if (!done) {
        if (currentSessionId) client.notify('session/cancel', { sessionId: currentSessionId });
        if (!internalAbort.signal.aborted) internalAbort.abort();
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
