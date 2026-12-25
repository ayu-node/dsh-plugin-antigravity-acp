import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

const PERSISTED_QUOTA_MEM_TTL_MS = 120_000;
const PERSISTED_QUOTA_MEM_MAX = 64;
const persistedQuotaMemCache = new Map();
/** 已完成目录初始化的沙箱路径缓存，减少重复 mkdirSync */
const preparedSandboxDirs = new Set();
/** 异步日志清理节流时间表（每沙箱每 5 分钟最多扫描一次） */
const LOG_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const lastLogPruneAt = new Map();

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
export function clearQuotaSandbox(profileDir, rootDir, { removeDir = rmSync } = {}) {
  if (!profileDir) return;
  const root = resolve(rootDir ?? join(defaultBaseDir(), 'quota-home'));
  const dir = resolve(quotaSandboxDir(profileDir, rootDir));
  const sameParent = process.platform === 'win32'
    ? dirname(dir).toLowerCase() === root.toLowerCase()
    : dirname(dir) === root;
  if (!sameParent || !/^[a-f0-9]{12}$/u.test(dir.slice(dirname(dir).length + 1))) {
    throw new Error('Invalid quota sandbox cleanup path');
  }
  persistedQuotaMemCache.delete(join(dir, QUOTA_CACHE_FILE));
  preparedSandboxDirs.delete(dir);
  lastLogPruneAt.delete(join(dir, '.gemini', CLI_APP_DATA_NAME, 'log'));
  removeDir(dir, { recursive: true, force: true });
  if (existsSync(dir)) throw new Error('Quota sandbox cleanup incomplete');
}

/**
 * 读取指定账号落盘的额度快照（供重启/切号 0ms 秒显、SWR 与多账号自动切号选号使用）。
 * 内置 120s 进程内短内存缓存（savePersistedQuota/clearQuotaSandbox 自动同步更新/失效），避免多账号选号重复读盘。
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
    const source = parsed.source === 'cli-live' ? 'cli-live' : 'legacy';
    const verifiedAt = typeof parsed.verifiedAt === 'string' && Number.isFinite(Date.parse(parsed.verifiedAt))
      ? parsed.verifiedAt : null;
    const snapshot = { rows: parsed.rows, updatedAt: parsed.updatedAt, source, verifiedAt };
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
    const snapshot = {
      rows: quota.rows,
      updatedAt: quota.updatedAt,
      source: quota.source || 'legacy',
      verifiedAt: quota.verifiedAt || null,
    };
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
  if (!preparedSandboxDirs.has(home) || !existsSync(appDataDir)) {
    mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, EMPTY_CWD_NAME), { recursive: true, mode: 0o700 });
    preparedSandboxDirs.add(home);
  }
  for (const name of SYNC_FILES) {
    const src = join(sourceDir, name);
    const dest = join(appDataDir, name);
    if (existsSync(src)) {
      if (!isSameFileMeta(src, dest)) {
        const srcStat = statSync(src);
        if (existsSync(dest)) {
          const destStat = statSync(dest);
          if (destStat.mtimeMs > srcStat.mtimeMs + 1 && destStat.size > 0) continue;
        }
        copyFileSync(src, dest);
        try { utimesSync(dest, srcStat.atime, srcStat.mtime); } catch { /* ignore */ }
        if (process.platform !== 'win32') {
          try {
            chmodSync(dest, 0o600);
          } catch {
            // ignore chmod errors on special filesystems
          }
        }
      }
    } else if (existsSync(dest)) {
      rmSync(dest, { force: true });
    }
  }
  schedulePruneLogs(join(appDataDir, 'log'));
  return home;
}

/** 异步节流清理沙箱内历史 CLI 日志，仅保留最近几份，不阻塞主事件循环 */
function schedulePruneLogs(logDir) {
  const now = Date.now();
  const prev = lastLogPruneAt.get(logDir) ?? 0;
  if (now - prev < LOG_PRUNE_INTERVAL_MS) return;
  lastLogPruneAt.set(logDir, now);
  readdir(logDir)
    .then(async (names) => {
      const logNames = names.filter((name) => name.endsWith('.log'));
      if (logNames.length <= KEEP_LOGS) return;
      const items = (
        await Promise.all(
          logNames.map(async (name) => {
            const fullPath = join(logDir, name);
            try {
              const info = await stat(fullPath);
              return { path: fullPath, mtime: info.mtimeMs };
            } catch {
              return null;
            }
          }),
        )
      )
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
      await Promise.allSettled(items.slice(KEEP_LOGS).map((item) => rm(item.path, { force: true })));
    })
    .catch(() => {
      // 清理失败不影响查询
    });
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
    const abortSignal = opts.signal;
    const makeAbortError = () =>
      Object.assign(new Error('agy -p /usage aborted'), { name: 'AbortError', code: 'ABORT_ERR', aborted: true });
    if (abortSignal?.aborted) {
      reject(makeAbortError());
      return;
    }
    let child;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: opts.windowsHide ?? true,
        ...(process.platform !== 'win32' ? { detached: true } : {}),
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
    let aborted = false;
    let abortWaitTimer;
    const onAbort = () => {
      if (aborted || settled) return;
      aborted = true;
      killed = true;
      clearTimeout(timer);
      killProcessTree(child);
      if (child.exitCode !== null || child.signalCode !== null) {
        finish(() => reject(makeAbortError()));
        return;
      }
      // 等待子进程真正关闭释放文件句柄（含 Windows taskkill 异步退出），防止 barrier 0ms 返回触发 EBUSY
      abortWaitTimer = setTimeout(() => {
        finish(() => reject(makeAbortError()));
      }, 1200);
      abortWaitTimer.unref?.();
    };
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(abortWaitTimer);
      abortSignal?.removeEventListener?.('abort', onAbort);
      fn();
    };
    abortSignal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = opts.timeout
      ? setTimeout(() => {
          if (aborted || settled) return;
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
    child.on('error', (error) => finish(() => reject(aborted ? makeAbortError() : error)));
    child.on('close', (code, signal) => {
      if (aborted) {
        finish(() => reject(makeAbortError()));
        return;
      }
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
  // 仅去除外围换行，保留首尾制表符，避免吞掉空 resetAt 或掩盖额外空列。
  const raw = String(tsv ?? '').replace(/^(?:\r?\n)+|(?:\r?\n)+$/gu, '');
  if (!raw.trim()) {
    throw new Error('agy -p /usage 未返回额度数据。');
  }
  const seen = new Set();
  const rows = raw.split(/\r?\n/u).map((line) => {
    const columns = line.split('\t');
    const [name, metric, percent, resetAt] = columns;
    const group = Object.hasOwn(GROUP_MAP, name) ? GROUP_MAP[name] : undefined;
    const period = Object.hasOwn(PERIOD_MAP, metric) ? PERIOD_MAP[metric] : undefined;
    const isDisabled = typeof percent === 'string' && percent.trim().toLowerCase() === 'disabled';
    const validPercent = typeof percent === 'string' && /^\d+(?:\.\d+)?%$/u.test(percent);
    const remaining = isDisabled ? 0 : validPercent ? Number(percent.slice(0, -1)) : Number.NaN;
    const resetTrimmed = String(resetAt ?? '').trim();
    const resetMs = resetTrimmed ? Date.parse(resetTrimmed) : Number.NaN;
    // 官方 CLI 可能已回报百分比但尚未回报重置时间，此时交由 resetPending 表示。
    const validReset = !resetTrimmed || Number.isFinite(resetMs);
    if (
      !group ||
      !period ||
      (!isDisabled && !validPercent) ||
      !Number.isFinite(remaining) ||
      remaining < 0 ||
      remaining > 100 ||
      !validReset ||
      columns.length !== 4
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
  const rawMessage = error?.message || String(error);
  // 脱敏可能包含的 Bearer / OAuth Token，避免透传到前端错误框
  const message = rawMessage
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/giu, 'Bearer [REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]{12,}/gu, '[REDACTED_TOKEN]');
  if (
    /\bauth(?:entication)?[ _-]required\b|unauthenticated|not (?:logged|signed) in|login required|invalid_grant|\b401\b/iu.test(
      message,
    )
  ) {
    return {
      code: 'AUTH',
      message: '当前账号未登录或授权已过期，请前往「设置 -> Antigravity ACP」重新登录。',
    };
  }
  if (/etimedout|timed out|killed/iu.test(message) || error?.killed) {
    return {
      code: 'TIMEOUT',
      message: '查询剩余额度超时，请检查网络连接或稍后重试。',
    };
  }
  if (error?.code === 'QUOTA_EMPTY') {
    return {
      code: 'QUOTA_EMPTY',
      message: '官方 CLI 未返回额度数据，请检查网络/代理或更新官方 CLI 后重试。',
    };
  }
  if (/Unexpected `agy -p \/usage` TSV|Expected four agy quota rows|Duplicate agy quota row|Invalid agy quota row/iu.test(message)) {
    return {
      code: 'QUOTA_PARSE',
      message: '官方 CLI 返回的额度格式与插件预期不符，请稍后重试；若持续出现，请检查 CLI 与插件版本兼容性。',
    };
  }
  if (/agy -p \/usage exited with code/iu.test(message)) {
    return {
      code: 'QUOTA_CLI_ERROR',
      message: '官方 CLI 额度查询异常退出，请检查网络、代理或重新登录后重试。',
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
  if (options.signal?.aborted) {
    throw Object.assign(new Error('agy -p /usage aborted'), { name: 'AbortError', code: 'ABORT_ERR', aborted: true });
  }
  // 非强制后台刷新让出当前事件循环 tick，确保 SWR HTTP 响应先以 <1ms 发出，再在后台 spawn 子进程
  if (options.force === false && !options.execFileImpl) {
    await new Promise((resolve) => setImmediate(resolve));
    if (options.signal?.aborted) {
      throw Object.assign(new Error('agy -p /usage aborted'), { name: 'AbortError', code: 'ABORT_ERR', aborted: true });
    }
  }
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
    signal: options.signal,
  };
  // 空输出（退出码 0 但 stdout 为空）时自动重试，规避 /usage 偶发 context canceled
  const maxAttempts = 1 + Math.max(0, options.retries ?? 1);
  const totalTimeoutMs = execOpts.timeout;
  const deadlineAt = Date.now() + totalTimeoutMs;

  let lastResult;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw Object.assign(new Error('agy -p /usage 查询超时。'), { code: 'ETIMEDOUT' });
    }
    const startedAt = Date.now();
    try {
      const result = await runExec(found.executablePath, ['-p', '/usage'], { ...execOpts, timeout: remainingMs });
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
          source: 'cli-live',
        };
        snapshot.verifiedAt = snapshot.updatedAt;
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
          ...(cause?.killed ? { killed: true } : {}),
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
