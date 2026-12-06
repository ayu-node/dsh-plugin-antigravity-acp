import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultBaseDir, killProcessTree, locateAgyBinary } from './agy-binary.js';

/** 插件隔离 profile 下 agy 的应用数据子目录（与 acp-client 的 --app-data-dir 保持一致） */
const PLUGIN_APP_DATA_NAME = 'antigravity-acp';
/** print 模式固定使用的应用数据目录名（~/.gemini/antigravity-cli） */
const CLI_APP_DATA_NAME = 'antigravity-cli';
/** 需要同步到沙箱的文件：文件存储的登录令牌与安装标识 */
const TOKEN_FILE = 'antigravity-oauth-token';
const SYNC_FILES = Object.freeze([TOKEN_FILE, 'installation_id']);
/** 持久化额度快照文件名（仅含公开百分比与重置时间，不含任何凭据） */
const QUOTA_CACHE_FILE = 'quota-cache.json';
/** 沙箱内空工作目录名，避免 agy 启动时扫描系统临时目录 */
const EMPTY_CWD_NAME = 'empty-cwd';
/** 沙箱内保留的最近日志数量 */
const KEEP_LOGS = 5;

/** 计算指定 profileDir 对应的沙箱根目录（仅在大小写不敏感的 Windows 平台归一化小写） */
export function quotaSandboxDir(profileDir, rootDir = join(defaultBaseDir(), 'quota-home')) {
  const normalized = process.platform === 'win32' ? String(profileDir).toLowerCase() : String(profileDir);
  const key = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return join(rootDir, key);
}

const PERSISTED_QUOTA_MEM_TTL_MS = 15_000;
const PERSISTED_QUOTA_MEM_MAX = 64;
const persistedQuotaMemCache = new Map();

function setPersistedQuotaMemCache(filePath, value, now = Date.now()) {
  if (persistedQuotaMemCache.size >= PERSISTED_QUOTA_MEM_MAX && !persistedQuotaMemCache.has(filePath)) {
    const oldestKey = persistedQuotaMemCache.keys().next().value;
    if (oldestKey !== undefined) persistedQuotaMemCache.delete(oldestKey);
  }
  persistedQuotaMemCache.set(filePath, { value, at: now });
}

/**
 * 彻底清理指定账号的额度查询沙箱（含复制进去的令牌副本、日志与磁盘缓存）。
 * 退出登录或删除账号时必须调用，避免残留凭据副本或旧额度回显。
 * @param {string | undefined} profileDir
 * @param {string} [rootDir]
 */
export function clearQuotaSandbox(profileDir, rootDir) {
  if (!profileDir) return;
  const dir = quotaSandboxDir(profileDir, rootDir);
  persistedQuotaMemCache.delete(join(dir, QUOTA_CACHE_FILE));
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 清理失败不阻塞退出/删号流程
  }
}

/**
 * 读取指定账号落盘的额度快照（供重启/切号 0ms 秒显、SWR 与多账号自动切号选号使用）。
 * 内置 15s 进程内短内存缓存（savePersistedQuota/clearQuotaSandbox 自动同步更新/失效），避免多账号选号重复读盘。
 * @param {string | undefined} profileDir
 * @param {string} [rootDir]
 * @returns {{ rows: ReturnType<typeof parseAgyQuota>, updatedAt: string } | null}
 */
export function loadPersistedQuota(profileDir, rootDir) {
  if (!profileDir) return null;
  try {
    const filePath = join(quotaSandboxDir(profileDir, rootDir), QUOTA_CACHE_FILE);
    const now = Date.now();
    const cached = persistedQuotaMemCache.get(filePath);
    if (cached && now - cached.at < PERSISTED_QUOTA_MEM_TTL_MS) {
      return cached.value;
    }
    if (!existsSync(filePath)) {
      setPersistedQuotaMemCache(filePath, null, now);
      return null;
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed?.rows) || parsed.rows.length === 0 || typeof parsed.updatedAt !== 'string') {
      setPersistedQuotaMemCache(filePath, null, now);
      return null;
    }
    const snapshot = { rows: parsed.rows, updatedAt: parsed.updatedAt };
    setPersistedQuotaMemCache(filePath, snapshot, now);
    return snapshot;
  } catch {
    return null;
  }
}

let quotaTmpSeq = 0;

/**
 * 将额度快照原子写入指定账号的沙箱目录（仅保存公开百分比与重置时间）。
 * @param {string | undefined} profileDir
 * @param {{ rows: ReturnType<typeof parseAgyQuota>, updatedAt: string }} quota
 * @param {string} [rootDir]
 */
export function savePersistedQuota(profileDir, quota, rootDir) {
  if (!profileDir || !Array.isArray(quota?.rows) || quota.rows.length === 0) return;
  let tmp;
  try {
    const dir = quotaSandboxDir(profileDir, rootDir);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, QUOTA_CACHE_FILE);
    const snapshot = { rows: quota.rows, updatedAt: quota.updatedAt };
    tmp = `${target}.${process.pid}.${Date.now()}.${++quotaTmpSeq}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot), 'utf8');
    renameSync(tmp, target);
    tmp = undefined;
    setPersistedQuotaMemCache(target, snapshot);
  } catch {
    if (tmp) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
    // 落盘失败不影响内存缓存返回
  }
}

/** 判断两份文件是否内容元数据一致（避免每次重复写盘） */
function isSameFileMeta(src, dest) {
  try {
    const a = statSync(src);
    const b = statSync(dest);
    return a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 1;
  } catch {
    return false;
  }
}

/**
 * 为插件隔离账号准备一个独立的“沙箱 HOME”，让 `agy -p /usage` 读取插件账号而非系统 Keyring。
 *
 * 背景：print 模式不支持 --gemini-dir / --app-data-dir，固定使用 `~/.gemini/antigravity-cli`；
 * 这里重定向 USERPROFILE/HOME 到插件私有目录，并把隔离 profile 中的文件令牌同步进去，
 * 配合 SSH_CONNECTION 强制官方 CLI 走文件令牌存储。令牌仅在本机插件目录间复制，不读取、不外传。
 *
 * @param {string} profileDir 插件隔离 profile 根目录（内含 antigravity-acp/）
 * @param {string} [rootDir] 沙箱根目录，默认 <插件数据目录>/quota-home
 * @returns {string} 沙箱 HOME 路径
 */
export function prepareQuotaHome(profileDir, rootDir = join(defaultBaseDir(), 'quota-home')) {
  const sourceDir = join(profileDir, PLUGIN_APP_DATA_NAME);
  if (!existsSync(join(sourceDir, TOKEN_FILE))) {
    throw Object.assign(new Error('当前插件账号尚未登录 Antigravity，请先在设置页完成登录后再查询额度。'), {
      code: 'AUTH',
    });
  }
  const home = quotaSandboxDir(profileDir, rootDir);
  const appDataDir = join(home, '.gemini', CLI_APP_DATA_NAME);
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(join(home, EMPTY_CWD_NAME), { recursive: true });
  for (const name of SYNC_FILES) {
    const src = join(sourceDir, name);
    const dest = join(appDataDir, name);
    if (existsSync(src)) {
      if (!isSameFileMeta(src, dest)) {
        copyFileSync(src, dest);
      }
    } else if (existsSync(dest)) {
      rmSync(dest, { force: true });
    }
  }
  pruneLogs(join(appDataDir, 'log'));
  return home;
}

/** 清理沙箱内历史 CLI 日志，仅保留最近几份 */
function pruneLogs(logDir) {
  try {
    if (!existsSync(logDir)) return;
    const files = readdirSync(logDir)
      .filter((name) => name.endsWith('.log'))
      .map((name) => ({ path: join(logDir, name), mtime: statSync(join(logDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const item of files.slice(KEEP_LOGS)) rmSync(item.path, { force: true });
  } catch {
    // 清理失败不影响查询
  }
}

/** 诊断信息最大截断长度，避免把大段日志塞进前端报错 */
const DIAG_MAX_CHARS = 600;

/**
 * 基于 spawn 手动收集 stdout/stderr 的子进程执行器。
 * 不使用 promisify(execFile)：宿主若包装/替换 child_process.execFile 而丢失
 * util.promisify.custom，promisify 结果将不再是 { stdout, stderr }，导致拿到空输出。
 * @param {string} file
 * @param {string[]} args
 * @param {{ cwd?: string, timeout?: number, maxBuffer?: number, windowsHide?: boolean, env?: NodeJS.ProcessEnv }} opts
 * @returns {Promise<{ stdout: string, stderr: string, code: number | null, signal: string | null }>}
 */
export function spawnCollect(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: opts.windowsHide ?? true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
    /** @type {Buffer[]} */
    const out = [];
    /** @type {Buffer[]} */
    const err = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let killed = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = opts.timeout
      ? setTimeout(() => {
          killed = true;
          // 统一复用跨平台进程树终止（含 Windows taskkill 失败/超时回退 child.kill）
          killProcessTree(child);
          finish(() =>
            reject(Object.assign(new Error(`agy -p /usage timed out after ${opts.timeout}ms`), { killed: true })),
          );
        }, opts.timeout)
      : undefined;
    child.stdout?.on('data', (chunk) => {
      if (outLen < maxBuffer) {
        out.push(chunk);
        outLen += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk) => {
      if (errLen < maxBuffer) {
        err.push(chunk);
        errLen += chunk.length;
      }
    });
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code, signal) => {
      if (killed) return;
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      finish(() => {
        if (code !== 0) {
          reject(
            Object.assign(new Error(`agy -p /usage exited with code ${code}${signal ? ` (${signal})` : ''}`), {
              code,
              signal,
              stdout,
              stderr,
            }),
          );
          return;
        }
        resolve({ stdout, stderr, code, signal });
      });
    });
  });
}

/** 截断诊断文本 */
function clip(text) {
  const s = String(text ?? '').trim();
  return s.length > DIAG_MAX_CHARS ? `${s.slice(0, DIAG_MAX_CHARS)}…` : s;
}

const GROUP_MAP = Object.freeze({
  'Gemini Models': 'gemini',
  'Claude and GPT models': 'claudeGpt',
});

const PERIOD_MAP = Object.freeze({
  'Five Hour Limit Remaining': 'fiveHours',
  'Weekly Limit Remaining': 'week',
});

const GROUP_ORDER = Object.freeze({ gemini: 0, claudeGpt: 1 });
const PERIOD_ORDER = Object.freeze({ fiveHours: 0, week: 1 });

/**
 * 解析 `agy -p /usage` 返回的 4 行 4 列 TSV 额度快照。
 * @param {string} tsv
 * @returns {Array<{ group: 'gemini' | 'claudeGpt', period: 'fiveHours' | 'week', remaining: number, resetAt: string, resetPending: boolean }>}
 */
export function parseAgyQuota(tsv) {
  const raw = String(tsv ?? '').trim();
  if (!raw) {
    throw new Error('agy -p /usage 未返回额度数据。');
  }
  const seen = new Set();
  const rows = raw.split(/\r?\n/u).map((line) => {
    const [name, metric, percent, resetAt = '', extra] = line.split('\t');
    const group = Object.hasOwn(GROUP_MAP, name) ? GROUP_MAP[name] : undefined;
    const period = Object.hasOwn(PERIOD_MAP, metric) ? PERIOD_MAP[metric] : undefined;
    const isDisabled = typeof percent === 'string' && percent.trim().toLowerCase() === 'disabled';
    const validPercent = typeof percent === 'string' && /^\d+(?:\.\d+)?%$/u.test(percent);
    const remaining = isDisabled ? 0 : validPercent ? Number(percent.slice(0, -1)) : Number.NaN;
    const resetTrimmed = String(resetAt ?? '').trim();
    const resetMs = resetTrimmed ? Date.parse(resetTrimmed) : Number.NaN;
    const validReset = isDisabled ? !resetTrimmed || Number.isFinite(resetMs) : Number.isFinite(resetMs);
    if (
      !group ||
      !period ||
      (!isDisabled && !validPercent) ||
      !Number.isFinite(remaining) ||
      remaining < 0 ||
      remaining > 100 ||
      !validReset ||
      extra !== undefined
    ) {
      throw new Error('Unexpected `agy -p /usage` TSV');
    }
    const key = `${group}/${period}`;
    if (seen.has(key)) {
      throw new Error(`Duplicate agy quota row: ${key}`);
    }
    seen.add(key);
    return {
      group,
      period,
      remaining,
      resetAt: resetTrimmed,
      resetPending: !resetTrimmed || resetMs <= 0,
      ...(isDisabled ? { disabled: true } : {}),
    };
  });
  if (rows.length !== 4) {
    throw new Error('Expected four agy quota rows');
  }
  rows.sort(
    (a, b) =>
      (GROUP_ORDER[a.group] ?? 9) - (GROUP_ORDER[b.group] ?? 9) ||
      (PERIOD_ORDER[a.period] ?? 9) - (PERIOD_ORDER[b.period] ?? 9),
  );
  return rows;
}

/**
 * 归类额度查询错误，识别未登录/认证失效状态。
 * @param {any} error
 * @returns {{ code: string, message: string }}
 */
export function classifyQuotaError(error) {
  const message = error?.message || String(error);
  if (
    /\bauth(?:entication)?[ _-]required\b|unauthenticated|not (?:logged|signed) in|login required|invalid_grant|\b401\b/iu.test(
      message,
    )
  ) {
    return {
      code: 'AUTH',
      message: '当前 Antigravity CLI 未登录或授权已过期，请先完成登录。',
    };
  }
  if (/etimedout|timed out|killed/iu.test(message) || error?.killed) {
    return {
      code: 'TIMEOUT',
      message: '查询 agy 剩余额度超时，请稍后重试。',
    };
  }
  return {
    code: error?.code || 'QUOTA_ERROR',
    message,
  };
}

/**
 * 调用官方 `agy -p /usage` 查询账号 5 小时与每周剩余额度（不消耗模型推理额度）。
 * @param {{
 *   binaryPath?: string,
 *   profileDir?: string,
 *   timeoutMs?: number,
 *   retries?: number,
 *   quotaHomeRoot?: string,
 *   persist?: boolean,
 *   execFileImpl?: (file: string, args: string[], opts: any) => Promise<{ stdout?: string, stderr?: string }>,
 * }} [options]
 * @returns {Promise<{ rows: ReturnType<typeof parseAgyQuota>, updatedAt: string }>}
 */
export async function queryAgyQuota(options = {}) {
  const found = locateAgyBinary(options.binaryPath);
  if (!found) {
    throw Object.assign(new Error('未检测到官方 Antigravity CLI (agy)，请先在设置页安装。'), {
      code: 'CLI_NOT_FOUND',
    });
  }

  const runExec = options.execFileImpl ?? spawnCollect;
  // 传入插件隔离 profile 时，用沙箱 HOME + 文件令牌查询插件账号额度；否则回退到系统登录态
  const sandboxHome = options.profileDir
    ? prepareQuotaHome(options.profileDir, options.quotaHomeRoot)
    : undefined;
  const env = {
    ...process.env,
    ...(sandboxHome
      ? {
          USERPROFILE: sandboxHome,
          HOME: sandboxHome,
          SSH_CONNECTION: process.env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
        }
      : {}),
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    NO_COLOR: '1',
  };
  const execOpts = {
    cwd: sandboxHome ? join(sandboxHome, EMPTY_CWD_NAME) : tmpdir(),
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    env,
  };
  // 空输出（退出码 0 但 stdout 为空）时自动重试，规避 /usage 偶发 context canceled
  const maxAttempts = 1 + Math.max(0, options.retries ?? 1);

  let lastResult;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const startedAt = Date.now();
    try {
      const result = await runExec(found.executablePath, ['-p', '/usage'], execOpts);
      // 兼容宿主返回字符串/Buffer 或 { stdout, stderr } 的不同形态
      const stdout =
        typeof result === 'string' || Buffer.isBuffer(result)
          ? String(result)
          : String(result?.stdout ?? '');
      const stderr = typeof result === 'object' && result && !Buffer.isBuffer(result) ? String(result.stderr ?? '') : '';
      if (stdout.trim()) {
        let rows;
        try {
          rows = parseAgyQuota(stdout);
        } catch (parseErr) {
          // 偶发部分分组缺失（如仅返回 2 行）时若仍有重试次数则自动重试一次
          if (attempt < maxAttempts) {
            lastResult = {
              stderr: `${parseErr?.message || parseErr} | stdout: ${clip(stdout)}`,
              ms: Date.now() - startedAt,
              resultType: Array.isArray(result) ? 'array' : typeof result,
            };
            continue;
          }
          throw parseErr;
        }
        const snapshot = {
          rows,
          updatedAt: new Date().toISOString(),
        };
        if (options.profileDir && options.persist !== false) {
          savePersistedQuota(options.profileDir, snapshot, options.quotaHomeRoot);
        }
        return snapshot;
      }
      lastResult = { stderr, ms: Date.now() - startedAt, resultType: Array.isArray(result) ? 'array' : typeof result };
    } catch (cause) {
      const detail = clip(cause?.stderr || cause?.stdout || '');
      if (detail) {
        throw Object.assign(new Error(`agy -p /usage: ${detail}`, { cause }), {
          code: cause?.code,
        });
      }
      throw cause;
    }
  }

  const diag = [
    `尝试 ${maxAttempts} 次`,
    `耗时 ${lastResult?.ms ?? 0}ms`,
    `返回类型 ${lastResult?.resultType ?? 'unknown'}`,
    `可执行文件 ${found.executablePath}`,
    lastResult?.stderr?.trim() ? `stderr: ${clip(lastResult.stderr)}` : 'stderr 为空',
  ].join('；');
  throw Object.assign(new Error(`agy -p /usage 未返回额度数据（${diag}）。`), { code: 'QUOTA_EMPTY' });
}
