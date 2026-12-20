import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isOpenAcpVersion, killProcessTree, killProcessTreeAsync, locateAgyBinary, defaultProfileDir } from '../agy-binary.js';
import {
  ACP_CONTROL_RESERVE_BYTES,
  MAX_ACP_IMAGE_PAYLOAD_BYTES,
  MAX_ACP_PAYLOAD_BYTES,
  MAX_ACP_QUEUED_WRITE_BYTES,
  acpPayloadTooLargeError,
  serializeAcpRequest,
} from '../core/acp-write-budget.js';

// 同一 RPC 仅发送一次。把等待管道、图片首段和后续停顿分开计时，
// 总时限从入队开始，不因持续输出而无限延长。
function imageRequestDeadline(client, sessionId, expire) {
  const limits = { queue: 180000, first: 240000, idle: 180000, total: 360000 };
  const labels = { queue: '等待写入', first: '等待首段输出', idle: '等待后续输出', total: '总等待时间' };
  let timer;
  let ended = false;
  const timeout = phase => {
    if (ended) return;
    const message = `Antigravity ACP 图片请求 "session/prompt" ${labels[phase]}超时 (${limits[phase]}ms)，未自动重发，请稍后手动重试。`;
    expire(Object.assign(new Error(message), { code: 'ACP_IMAGE_TIMEOUT', phase }));
    if (phase !== 'queue') client.notify('session/cancel', { sessionId });
  };
  const arm = phase => {
    clearTimeout(timer);
    timer = setTimeout(() => timeout(phase), limits[phase]);
    timer.unref?.();
  };
  const onUpdate = notification => {
    if (ended || notification?.params?.sessionId !== sessionId) return;
    const part = parseSessionUpdate(notification.params);
    if ((part.kind === 'text' || part.kind === 'thought') && part.text) arm('idle');
  };
  const total = setTimeout(() => timeout('total'), limits.total);
  total.unref?.();
  arm('queue');
  return {
    onWrite() {
      if (ended) return;
      arm('first');
      client.updateListeners.add(onUpdate);
    },
    stop() {
      ended = true;
      clearTimeout(timer);
      clearTimeout(total);
      client.updateListeners.delete(onUpdate);
    },
  };
}

/** 尝试用系统默认浏览器打开官方 Google 登录链接（不经 cmd.exe，避免 & 截断与命令注入） */
export function openExternalUrl(url) {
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

import { PLUGIN_VERSION } from '../core/version.js';

const GOOGLE_AUTH_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>]+/u;
const DEFAULT_PROTOCOL_VERSION = 1;
const CLIENT_INFO = {
  name: 'dsh-antigravity-acp',
  title: 'DSH Antigravity ACP',
  version: PLUGIN_VERSION,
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

/** Only explicit authentication failures may revoke the current account. */
export function isAcpAuthFailure(detail) {
  const raw = String(detail ?? '');
  return /not logged in|unauthenticated|sign in|authentication required|invalid_grant|invalid[_ -]?credentials|(?:oauth|access|refresh|id)[ _-]?token.{0,40}(?:expired|invalid)|(?:expired|invalid).{0,40}(?:oauth|access|refresh|id)[ _-]?token|未登录|授权已过期|登录已过期|\b401\b/iu.test(raw);
}

export async function selectModel(client, sessionId, configId, model, signal) {
  const failures = [];
  const choices = [];
  if (configId) choices.push(['session/set_config_option', { sessionId, configId, value: model }]);
  choices.push(['session/set_model', { sessionId, modelId: model }]);
  for (const [method, params] of choices) {
    signal?.throwIfAborted();
    try {
      const result = await client.request(method, params, 15000, signal);
      const reported = result?.configOptions?.find(o => o.id === 'model' || o.category === 'model')?.currentValue
        ?? result?.modelId ?? result?.currentModelId ?? result?.models?.currentModelId;
      if (result === false || result?.success === false || (reported != null && reported !== model)) {
        throw new Error('ACP 未确认指定模型');
      }
      return;
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      failures.push(error);
    }
  }
  const error = new AggregateError(failures, '无法切换到指定模型，未发送请求：' +
    failures.map(e => e?.message ?? String(e)).join('；'), { cause: failures.at(-1) });
  error.code = 'ACP_MODEL_SELECTION_FAILED';
  throw error;
}

/** Translate ACP JSON-RPC errors without treating the generic -32000 code as an auth failure. */
export function formatFriendlyAcpError(code, detail) {
  const raw = String(detail ?? '').trim();
  const codeTag = code !== undefined && code !== null && code !== '' ? `[${code}] ` : '';

  if (/resource_exhausted|quota|rate.?limit|too many requests|\b429\b/iu.test(raw)) {
    return `当前 Google 账号额度已达上限或触发限流，可在「设置 -> Antigravity ACP」切换其他账号或稍后重试。（${codeTag}${raw}）`;
  }
  if (isAcpAuthFailure(raw)) {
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
    this.maxPendingWriteBytes = Number.isSafeInteger(options.maxPendingWriteBytes) && options.maxPendingWriteBytes > 0
      ? options.maxPendingWriteBytes : MAX_ACP_QUEUED_WRITE_BYTES;
    this.maxWritePayloadBytes = Number.isSafeInteger(options.maxWritePayloadBytes) && options.maxWritePayloadBytes > 0
      ? options.maxWritePayloadBytes : Math.min(MAX_ACP_PAYLOAD_BYTES, this.maxPendingWriteBytes);
    this.maxImageWriteBytes = Number.isSafeInteger(options.maxWritePayloadBytes) && options.maxWritePayloadBytes > 0
      ? options.maxWritePayloadBytes : Math.min(MAX_ACP_IMAGE_PAYLOAD_BYTES, this.maxPendingWriteBytes);
    this.controlWriteReserveBytes = Math.min(ACP_CONTROL_RESERVE_BYTES, Math.floor(this.maxPendingWriteBytes / 4));
    this.writeQueue = [];
    this.queuedWriteBytes = 0;
    this.writeBlocked = false;
    this._onWriteDrain = () => {
      this.writeBlocked = false;
      this._flushWriteQueue();
    };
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
        ...(process.platform !== 'win32' ? { detached: true } : {}),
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
    child.stdin?.on('error', (error) => {
      if (this.child !== child) return;
      this.closed = true;
      this._rejectAll(new Error(`Antigravity ACP stdin 写入失败: ${error?.message || error}`));
    });

    const stdoutRl = createInterface({ input: child.stdout });
    stdoutRl.on('line', (line) => this._handleStdoutLine(line));

    const stderrRl = createInterface({ input: child.stderr });
    stderrRl.on('line', (line) => this._handleStderrLine(line));

    child.on('error', (error) => {
      if (this.child !== child) return;
      this._rejectAll(new Error(`无法启动 Antigravity CLI (${this.executablePath}): ${error.message}`));
    });
    child.on('close', (code, signal) => {
      if (this.child !== child) return;
      this.closed = true;
      const tail = this.stderrTail.slice(-5).join('\n');
      this._rejectAll(
        new Error(
          `Antigravity ACP 进程已退出 (code=${code}, signal=${signal ?? 'none'})${tail ? `\n${tail}` : ''}`,
        ),
      );
    });

    try {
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
          `本机 agy 版本过低 (${serverVersion})，官方开放 ACP 协议需要 >= 1.5.1；请在「设置 -> Antigravity ACP」一键安装或更新官方 CLI。`,
        );
      }

      this.initResult = result;
      this.initialized = true;
      return result;
    } catch (error) {
      stdoutRl.close();
      stderrRl.close();
      killProcessTree(child);
      if (this.child === child) this.child = undefined;
      throw error;
    }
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
  async resumeSession({ sessionId, cwd, systemPromptAppend, timeoutMs = 20000, signal } = {}) {
    await this.start();
    const params = { sessionId, cwd: cwd || this.cwd, mcpServers: [] };
    if (systemPromptAppend && this.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true) {
      params._meta = { antigravity: { systemPrompt: { append: systemPromptAppend } } };
    }
    return await this.request('session/resume', params, timeoutMs, signal);
  }

  /** 在指定 ACP 会话中发送一轮 prompt 并收集完整回复 */
  async prompt({ sessionId, text, model, timeoutMs = 180000, signal } = {}) {
    await this.start();

    if (model && model !== 'default') {
      await selectModel(this, sessionId, undefined, model, signal);
    }

    const textChunks = [];
    const thoughtChunks = [];
    const toolEvents = [];

    const listener = (notification) => {
      if (notification?.params?.sessionId !== sessionId) return;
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
  _sendWriteItem(item) {
    const stdin = this.child?.stdin;
    if (this.closed || !stdin?.writable) {
      item.onError(new Error('Antigravity ACP 进程未运行或已关闭。'));
      return;
    }
    try {
      item.onWrite?.();
      if (stdin.write(item.payload, 'utf8', (error) => {
        if (error) item.onError(error);
        else { try { item.onWriteDone?.(); } catch { /* 可选计时不影响写入 */ } }
      }) === false) {
        this.writeBlocked = true;
        stdin.once('drain', this._onWriteDrain);
      }
    } catch (error) {
      item.onError(error);
    } finally {
      // stdin 接管后，待答请求的取消闭包无需再保留整帧。
      item.payload = undefined;
    }
  }

  _writePayload(payload, onError, priority = false, onWrite, limit = this.maxWritePayloadBytes, onWriteDone) {
    const stdin = this.child?.stdin;
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (this.closed || !stdin?.writable) {
      onError(new Error('Antigravity ACP 进程未运行或已关闭。'));
      return () => {};
    }
    if (bytes > limit) {
      onError(acpPayloadTooLargeError(limit));
      return () => {};
    }
    const item = { payload, bytes, onError, priority, onWrite, onWriteDone };
    if (this.writeBlocked || this.writeQueue.length) {
      const queueLimit = this.maxPendingWriteBytes - (priority ? 0 : this.controlWriteReserveBytes);
      if (this.queuedWriteBytes + bytes > queueLimit) {
        const error = new Error('Antigravity ACP 写入队列暂时繁忙，请稍后重试。');
        error.code = 'ACP_WRITE_QUEUE_BUSY';
        onError(error);
        return () => {};
      }
      if (priority) {
        // 控制消息可越过未发送的普通消息；普通消息之间仍保持 FIFO。
        let index = 0;
        while (index < this.writeQueue.length && this.writeQueue[index].priority) index += 1;
        this.writeQueue.splice(index, 0, item);
      } else {
        this.writeQueue.push(item);
      }
      this.queuedWriteBytes += bytes;
    } else {
      this._sendWriteItem(item);
    }
    return () => {
      const index = this.writeQueue.indexOf(item);
      if (index >= 0) {
        this.writeQueue.splice(index, 1);
        this.queuedWriteBytes -= bytes;
      }
    };
  }

  _flushWriteQueue() {
    while (!this.closed && !this.writeBlocked && this.writeQueue.length) {
      const item = this.writeQueue.shift();
      this.queuedWriteBytes -= item.bytes;
      // Keep all request/notification writes in FIFO order and stop at the next false return.
      this._sendWriteItem(item);
    }
  }

  request(method, params, timeoutMs = 30000, signal, { imageDeadline = false, onWrite, onWriteDone } = {}) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException(`Antigravity ACP 请求 "${method}" 已取消`, 'AbortError'));
    }
    if (this.closed || !this.child?.stdin?.writable) {
      return Promise.reject(new Error('Antigravity ACP 进程未运行或已关闭。'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let cancelQueued = () => {};
      const fail = error => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.reject(error);
      };
      const deadline = imageDeadline && method === 'session/prompt' && params?.sessionId
        ? imageRequestDeadline(this, params.sessionId, fail) : undefined;
      const timer = deadline ? undefined : setTimeout(() => {
        fail(new Error(`Antigravity ACP 请求 "${method}" 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      timer?.unref?.();
      const onAbort = () => {
        fail(new DOMException(`Antigravity ACP 请求 "${method}" 已取消`, 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        deadline?.stop();
        signal?.removeEventListener('abort', onAbort);
        cancelQueued();
      };
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      try {
        const hasImage = method === 'session/prompt' && Array.isArray(params?.prompt) &&
          params.prompt.some(block => block?.type === 'image' && typeof block.data === 'string' && block.data.length);
        const limit = hasImage ? this.maxImageWriteBytes : this.maxWritePayloadBytes;
        const payload = serializeAcpRequest({ jsonrpc: '2.0', id, method, params }, limit);
        const written = onWrite ? () => {
          deadline?.onWrite();
          try { onWrite(); } catch { /* 可选计时不影响发送 */ }
        } : deadline?.onWrite;
        cancelQueued = this._writePayload(payload, fail, false, written, limit, onWriteDone);
      } catch (error) {
        fail(error);
      }
    });
  }

  /** 发送 JSON-RPC 通知（无响应） */
  notify(method, params) {
    if (this.closed || !this.child?.stdin?.writable) return false;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    let accepted = true;
    this._writePayload(payload, (error) => {
      if (error?.code === 'ACP_WRITE_QUEUE_BUSY' || error?.code === 'ACP_WRITE_TOO_LARGE') {
        accepted = false;
      } else {
        this._rejectAll(error);
      }
    }, method === 'session/cancel');
    return accepted;
  }

  /** 主动关闭子进程 */
  close() {
    this.closed = true;
    this._rejectAll(new Error('Antigravity ACP 客户端已关闭。'));
    if (this.child && !this.child.killed) {
      killProcessTree(this.child);
    }
  }

  /** 主动关闭子进程并等待进程树退出（供删号/更新二进制前释放 Windows 文件句柄） */
  async closeAsync(timeoutMs = 1500) {
    this.closed = true;
    this._rejectAll(new Error('Antigravity ACP 客户端已关闭。'));
    if (this.child) {
      await killProcessTreeAsync(this.child, timeoutMs);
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
        const error = new Error(formatFriendlyAcpError(msg.error.code, detail));
        if (msg.error.code === -32602) error.rpcCode = -32602;
        entry.reject(error);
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
      // 仅在 allowWrite=true 时允许自动批准；allowWrite=false 且无法匹配明确拒绝项时严格 fail-closed 返回 cancelled
      const preferred = this.allowWrite
        ? options.find((opt) => /allow|approve/i.test(String(opt.kind ?? opt.optionId ?? '')))
        : options.find((opt) => /reject|deny|cancel/i.test(String(opt.kind ?? opt.optionId ?? '')));
      const chosen = this.allowWrite ? (preferred ?? options[options.length - 1]) : preferred;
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
    this._writePayload(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n',
      (error) => this._handleAuxWriteError(error), true);
  }

  _sendError(id, code, message) {
    if (this.closed || !this.child?.stdin?.writable) return;
    this._writePayload(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n',
      (error) => this._handleAuxWriteError(error), true);
  }

  _handleAuxWriteError(error) {
    if (error?.code === 'ACP_WRITE_QUEUE_BUSY' || error?.code === 'ACP_WRITE_TOO_LARGE') return;
    this._rejectAll(error);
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
    if (this.closed && this.writeBlocked) {
      this.child?.stdin?.off?.('drain', this._onWriteDrain);
      this.writeBlocked = false;
    }
    this.writeQueue.length = 0;
    this.queuedWriteBytes = 0;
    for (const [, entry] of this.pending) {
      entry.reject(error);
    }
    this.pending.clear();
  }
}
