import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isOpenAcpVersion, killProcessTree, killProcessTreeAsync, locateAgyBinary, defaultProfileDir } from '../agy-binary.js';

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
      this.closed = true;
      this._rejectAll(new Error(`Antigravity ACP stdin 写入失败: ${error?.message || error}`));
    });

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
        `本机 agy 版本过低 (${serverVersion})，官方开放 ACP 协议需要 >= 1.5.1；请在「设置 -> Antigravity ACP」一键安装或更新官方 CLI。`,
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
        signal?.removeEventListener('abort', onAbort);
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
