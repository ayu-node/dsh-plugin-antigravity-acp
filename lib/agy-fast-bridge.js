import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { killProcessTree } from './agy-binary.js';
import { PLUGIN_VERSION } from './core/version.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDORED_MCP_PATH = join(HERE, '..', 'vendor', 'agy-fast', 'mcp-server.mjs');

const AGY_FAST_LOCATE_TTL_MS = 30_000;
let agyFastLocateCache = null;

/** 清理 agy-fast 探测路径进程内缓存（供测试与重探使用） */
export function invalidateAgyFastLocateCache() {
  agyFastLocateCache = null;
}

/**
 * 自动探测 agy-fast MCP Server 脚本路径：
 * 1. 用户配置路径 / 环境变量 DSH_AGY_FAST_SERVER
 * 2. 本机已安装的 Antigravity agy-fast 插件（~/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs）
 * 3. 插件内置的 MIT 授权版本（vendor/agy-fast/mcp-server.mjs），保证 GitHub 开源分发开箱即用
 *
 * 对命中结果启用 30s 进程内短缓存，避免每轮构造 systemPrompt 与 /status 轮询重复同步 existsSync。
 *
 * @param {string | undefined} configuredPath
 * @param {{ bypassCache?: boolean }} [options]
 * @returns {{ serverPath: string, source: 'config' | 'local' | 'bundled' } | undefined}
 */
export function locateAgyFastServer(configuredPath, { bypassCache = false } = {}) {
  const explicit = configuredPath?.trim() || process.env.DSH_AGY_FAST_SERVER?.trim() || '';
  const now = Date.now();
  if (
    !bypassCache &&
    agyFastLocateCache &&
    agyFastLocateCache.key === explicit &&
    now - agyFastLocateCache.at < AGY_FAST_LOCATE_TTL_MS
  ) {
    return agyFastLocateCache.value;
  }

  let found;
  if (explicit && existsSync(explicit)) {
    found = { serverPath: explicit, source: 'config' };
  } else {
    const localInstalled = join(homedir(), '.gemini', 'config', 'plugins', 'agy-fast', 'dist', 'mcp-server.mjs');
    if (existsSync(localInstalled)) {
      found = { serverPath: localInstalled, source: 'local' };
    } else if (existsSync(VENDORED_MCP_PATH)) {
      found = { serverPath: VENDORED_MCP_PATH, source: 'bundled' };
    }
  }

  if (found) {
    agyFastLocateCache = { key: explicit, value: found, at: now };
  } else if (agyFastLocateCache?.key === explicit) {
    agyFastLocateCache = null;
  }

  return found;
}

/**
 * 轻量常驻 MCP JSON-RPC 2.0 over stdio 客户端，桥接 agy-fast 的 5 个批量加速工具。
 */
export class AgyFastBridge {
  /**
   * @param {{ serverPath?: string, enabled?: boolean }} [options]
   */
  constructor(options = {}) {
    this.configuredPath = options.serverPath;
    this.enabled = options.enabled !== false;
    this.child = undefined;
    this.readyPromise = undefined;
    this.startupPromise = undefined;
    this.lifecycleGen = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.serverInfo = undefined;
    this.resolved = locateAgyFastServer(this.configuredPath);
    this.callCount = 0;
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.stop();
    }
  }

  getStatus() {
    if (!this.child || this.child.killed) {
      this.resolved = locateAgyFastServer(this.configuredPath);
    }
    return {
      available: Boolean(this.resolved),
      enabled: this.enabled,
      running: Boolean(this.child && !this.child.killed),
      source: this.resolved?.source || '',
      serverPath: this.resolved?.serverPath || '',
      version: this.serverInfo?.version || '',
      callCount: this.callCount,
    };
  }

  async ensureStarted(timeoutMs = 15000) {
    if (!this.enabled) {
      throw new Error('agy-fast 批量加速工具已在「设置 -> Antigravity ACP -> 连接与高级」中关闭。');
    }
    if (this.startupPromise) return this.startupPromise;
    const task = this._ensureStartedOnce(timeoutMs);
    this.startupPromise = task;
    try {
      await task;
    } finally {
      if (this.startupPromise === task) this.startupPromise = undefined;
    }
  }

  async _ensureStartedOnce(timeoutMs) {
    if (this.child && !this.child.killed && this.readyPromise) {
      await this.readyPromise;
      return;
    }

    this.stop();
    const startGen = this.lifecycleGen;
    this.resolved = locateAgyFastServer(this.configuredPath, { bypassCache: true });
    if (!this.resolved) {
      throw new Error('未找到 agy-fast MCP Server（mcp-server.mjs）。');
    }

    const spawnAndInit = async (resolved) => {
      const child = spawn(process.execPath, [resolved.serverPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      this.child = child;
      child.stdin?.on('error', (err) => {
        if (this.child === child) {
          this.child = undefined;
          this.readyPromise = undefined;
          this._rejectAll(new Error(`agy-fast MCP stdin 写入失败：${err?.message || err}`));
        }
      });

      createInterface({ input: child.stdout }).on('line', (line) => this._handleLine(line));
      child.stderr.on('data', () => {});
      child.on('error', (err) => {
        if (this.child === child) {
          this._rejectAll(new Error(`无法启动 agy-fast MCP 进程：${err.message}`));
        }
      });
      child.on('close', (code) => {
        if (this.child === child) {
          this.child = undefined;
          this.readyPromise = undefined;
          this._rejectAll(new Error(`agy-fast MCP 进程已退出 (code=${code})`));
        }
      });

      this.readyPromise = (async () => {
        const init = await this._request(
          'initialize',
          {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'dsh-plugin-antigravity-acp', version: PLUGIN_VERSION },
          },
          timeoutMs,
        );
        this.serverInfo = init?.serverInfo;
        this._notify('notifications/initialized', {});
      })();

      await this.readyPromise;
    };

    try {
      await spawnAndInit(this.resolved);
      if (this.lifecycleGen !== startGen) throw new Error('agy-fast MCP 启动已取消。');
    } catch (error) {
      if (this.lifecycleGen !== startGen) throw error;
      const canFallbackBundled =
        this.resolved.source === 'local' &&
        existsSync(VENDORED_MCP_PATH) &&
        this.resolved.serverPath !== VENDORED_MCP_PATH;
      this.stop();
      const fallbackGen = this.lifecycleGen;
      if (canFallbackBundled && this.enabled) {
        this.resolved = { serverPath: VENDORED_MCP_PATH, source: 'bundled' };
        try {
          await spawnAndInit(this.resolved);
          if (this.lifecycleGen !== fallbackGen) throw new Error('agy-fast MCP 启动已取消。');
          return;
        } catch (fallbackErr) {
          this.stop();
          throw fallbackErr;
        }
      }
      throw error;
    }
  }

  /**
   * 调用 agy-fast MCP 工具（batch_search / apply_edits / quick_outline / read_slices / run_checks）。
   * @param {string} toolName
   * @param {Record<string, any>} args
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ text: string, isError: boolean }>}
   */
  async callTool(toolName, args, { timeoutMs = 150000, signal } = {}) {
    if (signal?.aborted) {
      throw new DOMException(`agy-fast MCP 工具 "${toolName}" 已取消`, 'AbortError');
    }
    await this.ensureStarted();
    if (signal?.aborted) {
      throw new DOMException(`agy-fast MCP 工具 "${toolName}" 已取消`, 'AbortError');
    }
    this.callCount += 1;
    const result = await this._request(
      'tools/call',
      { name: toolName, arguments: args ?? {} },
      timeoutMs,
      signal,
    );
    const content = Array.isArray(result?.content) ? result.content : [];
    const text = content
      .map((item) => (item?.type === 'text' ? String(item.text ?? '') : JSON.stringify(item)))
      .join('\n')
      .trim();
    return {
      text: text || '（agy-fast 工具返回空输出）',
      isError: result?.isError === true,
    };
  }

  stop() {
    this.lifecycleGen += 1;
    this._rejectAll(new Error('agy-fast MCP 桥接已停止。'));
    if (this.child && !this.child.killed) {
      killProcessTree(this.child);
    }
    this.child = undefined;
    this.readyPromise = undefined;
    this.serverInfo = undefined;
  }

  dispose() {
    this.stop();
  }

  _request(method, params, timeoutMs = 30000, signal) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException(`agy-fast MCP 请求 "${method}" 已取消`, 'AbortError'));
    }
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new Error('agy-fast MCP 进程未运行。'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`agy-fast MCP 请求 "${method}" 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        this._notify('notifications/cancelled', { requestId: id, reason: 'Client aborted' });
        reject(new DOMException(`agy-fast MCP 请求 "${method}" 已取消`, 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(err);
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

  _notify(method, params) {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n', 'utf8');
  }

  _handleLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(`agy-fast MCP 错误: ${msg.error.message || JSON.stringify(msg.error)}`));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  _rejectAll(error) {
    for (const [, entry] of this.pending) {
      entry.reject(error);
    }
    this.pending.clear();
  }
}
