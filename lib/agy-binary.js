import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { replaceAfterClose } from './core/replace-after-close.js';

/** 带全链路超时（含响应头与流式读取响应体）与外部 AbortSignal 合并的 fetch 封装，防止网络卡死永久挂起 */
async function fetchWithTimeout(url, { signal, timeoutMs = 30_000, readBody } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    controller.abort(signal.reason);
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`));
  }, timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (typeof readBody === 'function') {
      return await readBody(res, controller.signal);
    }
    return res;
  } catch (err) {
    if (timedOut) {
      throw new Error(`下载官方 Antigravity CLI 超时 (${Math.round(timeoutMs / 1000)}s)，请检查网络或代理后重试。`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** 使用 spawn 执行 tar 解压，避免宿主包装 child_process.execFile 丢失 promisify.custom */
function runTarExtract(archivePath, destDir, timeoutMs = 30_000, signal) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('tar', ['-xzf', archivePath, '-C', destDir], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    const stderrChunks = [];
    const onAbort = () => {
      killProcessTree(child);
      done(new DOMException('官方 CLI 安装已取消', 'AbortError'));
    };
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      done(new Error(`解压官方 CLI 归档超时 (${Math.round(timeoutMs / 1000)}s)。`));
    }, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr?.on('data', (c) => stderrChunks.push(c));
    child.on('error', (err) => done(err));
    child.on('close', (code) => {
      if (code === 0) done();
      else {
        const detail = Buffer.concat(stderrChunks).toString('utf8').trim();
        done(new Error(detail || `tar 解压失败 (code=${code})`));
      }
    });
  });
}

/** 官方开放非白名单客户端 ACP 访问的最低 agy 版本 */
export const MIN_OPEN_ACP_VERSION = [1, 5, 1];
export const OFFICIAL_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
export const MAX_CLI_DOWNLOAD_BYTES = 512 * 1024 * 1024;
// 官方 CLI 超过 300 MiB，给持续传输与校验留足时间。
export const CLI_DOWNLOAD_TIMEOUT_MS = 600_000;
export const OFFICIAL_TRUSTED_DOWNLOAD_SOURCES = [
  { origin: 'https://storage.googleapis.com', pathPrefix: '/antigravity-public/antigravity-cli/' },
  { origin: 'https://dl.google.com', pathPrefix: '/antigravity/' },
];

/**
 * 解析 agy 版本号（如 "1.5.20" 或 "agy_acp_server_1.5.20"）。
 * @param {string | undefined | null} raw
 * @returns {[number, number, number] | undefined}
 */
export function parseAgyVersion(raw) {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/u.exec(String(raw ?? '').trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * 比较两个三段式版本号。
 * @param {[number, number, number]} a
 * @param {[number, number, number]} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 判断版本号是否满足官方开放 ACP 要求（>= 1.5.1）。
 * @param {string | undefined | null} version
 * @returns {boolean}
 */
export function isOpenAcpVersion(version) {
  const parsed = parseAgyVersion(version);
  return parsed !== undefined && compareVersions(parsed, MIN_OPEN_ACP_VERSION) >= 0;
}

/**
 * 获取跨平台的插件独立数据根目录：
 * - Windows: %LOCALAPPDATA%\DSH-Antigravity-ACP
 * - macOS:   ~/Library/Application Support/DSH-Antigravity-ACP
 * - Linux:   $XDG_DATA_HOME/dsh-antigravity-acp 或 ~/.local/share/dsh-antigravity-acp
 * @returns {string}
 */
export function defaultBaseDir() {
  const home = homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return join(localAppData, 'DSH-Antigravity-ACP');
  }
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'DSH-Antigravity-ACP');
  }
  const xdgData = process.env.XDG_DATA_HOME || join(home, '.local', 'share');
  return join(xdgData, 'dsh-antigravity-acp');
}

export function manualCliBinaryPath(baseDir = defaultBaseDir(), platform = process.platform) {
  return join(baseDir, 'bin', platform === 'win32' ? 'agy.exe' : 'agy');
}

export function formatManualCliFallbackHint(baseDir = defaultBaseDir(), platform = process.platform) {
  return `你也可安装官方 Antigravity 桌面端，或将官方 CLI 手动放入 "${manualCliBinaryPath(baseDir, platform)}"（或配置环境变量 DSH_ANTIGRAVITY_BINARY），随后点击「刷新状态」即可直接使用。`;
}

/**
 * 获取默认的隔离 Profile 目录（与 Antigravity 桌面端、T3 Code 完全隔离）。
 * @returns {string}
 */
export function defaultProfileDir() {
  return join(defaultBaseDir(), 'profile');
}

/** 计算当前系统对应的官方 Antigravity CLI 发布目标标识 */
export function officialCliTarget(platform = process.platform, arch = process.arch) {
  if (!['darwin', 'linux', 'win32'].includes(platform)) return undefined;
  if (!['x64', 'arm64'].includes(arch)) return undefined;
  const os = platform === 'win32' ? 'windows' : platform;
  const cpu = arch === 'x64' ? 'amd64' : arch;
  return `${os}_${cpu}`;
}

/**
 * 校验并解析 Google 官方 CLI 发布清单（仅允许官方 GCS 下载源与合法 SHA-512）。
 * @param {any} manifest
 * @param {string} [platform]
 * @param {string} [arch]
 */
export function parseOfficialCliManifest(manifest, platform = process.platform, arch = process.arch) {
  if (!manifest || typeof manifest !== 'object') return undefined;
  const { version, url, sha512 } = manifest;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version) || !isOpenAcpVersion(version)) return undefined;
  if (typeof sha512 !== 'string' || !/^[a-fA-F0-9]{128}$/u.test(sha512)) return undefined;
  if (typeof url !== 'string' || url.length === 0 || url.length > 512 || /\.\.|\\|[?#%]|[\s\u0000-\u001f]/u.test(url)) {
    return undefined;
  }
  let parsed;
  try { parsed = new URL(url); } catch { return undefined; }
  const source = OFFICIAL_TRUSTED_DOWNLOAD_SOURCES.find(
    (src) => parsed.origin === src.origin && parsed.pathname.startsWith(src.pathPrefix),
  );
  const subpath = source ? parsed.pathname.slice(source.pathPrefix.length) : '';
  const segments = subpath ? subpath.split('/') : [];
  if (
    parsed.protocol !== 'https:' ||
    !source ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    subpath.startsWith('/') ||
    subpath.endsWith('/') ||
    segments.length === 0 ||
    segments.length > 16 ||
    segments.some((seg) => !seg || seg === '.' || seg === '..' || !/^[A-Za-z0-9._-]+$/u.test(seg))
  ) {
    return undefined;
  }
  return {
    version,
    url,
    sha512: sha512.toLowerCase(),
    executableName: platform === 'win32' ? 'agy.exe' : 'agy',
    format: platform === 'win32' ? 'executable' : 'tar.gz',
  };
}

/**
 * 从 Google 官方源下载并校验 CLI，在所选原路径替换；首次安装默认写入插件自有 bin/。
 * @param {{ baseDir?: string, executablePath?: string, signal?: AbortSignal, beforeReplace?: () => Promise<void>, onProgress?: (progress: object) => void }} [options]
 * @returns {Promise<{ executablePath: string, version: string }>}
 */
export async function installOfficialAgyCli({ baseDir = defaultBaseDir(), executablePath, signal, beforeReplace, onProgress } = {}) {
  // 进度观察者的异常不改变安装和完整性校验结果。
  const report = (phase, extra = {}) => {
    try { onProgress?.({ phase, percent: null, ...extra }); } catch { /* observational only */ }
  };
  report('manifest');
  const target = officialCliTarget();
  if (!target) {
    throw new Error(`暂不支持当前平台架构 (${process.platform}/${process.arch}) 的自动安装。`);
  }

  const manifestUrl = `${OFFICIAL_MANIFEST_BASE}/${target}.json`;
  let manifestJson;
  try {
    manifestJson = await fetchWithTimeout(manifestUrl, {
    signal,
    timeoutMs: 15_000,
    readBody: async (res) => {
      if (!res.ok) {
        throw new Error(`无法获取官方 Antigravity CLI 发布清单 (HTTP ${res.status})。`);
      }
      return await res.json();
    },
    });
  } catch (err) {
    throw new Error(`${err?.message || String(err)} ${formatManualCliFallbackHint(baseDir)}`, { cause: err });
  }
  const release = parseOfficialCliManifest(manifestJson);
  if (!release) {
    throw new Error(`官方 Antigravity CLI 发布清单校验失败，已中止安装。 ${formatManualCliFallbackHint(baseDir)}`);
  }

  // 更新已选中的 CLI 时保留原目录和文件名；首次安装才使用插件托管 bin/。
  const targetPath = executablePath?.trim()
    ? resolve(executablePath.trim())
    : join(baseDir, 'bin', release.executableName);
  const binDir = dirname(targetPath);
  mkdirSync(binDir, { recursive: true });
  const tempPath = join(binDir, `.agy-download-${randomUUID()}.tmp`);
  report('checking', { version: release.version, executablePath: targetPath });
  try {
    // Windows 清单校验的是 EXE 本身，可验证本地同版文件以避免重复下载。
    // Unix 清单校验的是压缩包，不能与已解压文件直接比较。
    if (release.format === 'executable' && isExistingFile(targetPath) && statSync(targetPath).size <= MAX_CLI_DOWNLOAD_BYTES) {
      const installedHash = createHash('sha512');
      for await (const chunk of createReadStream(targetPath, { signal })) installedHash.update(chunk);
      if (signal?.aborted) throw new DOMException('官方 CLI 安装已取消', 'AbortError');
      if (installedHash.digest('hex') === release.sha512) {
        invalidateAgyBinaryCache();
        versionCache.set(targetPath, release.version);
        return { executablePath: targetPath, version: release.version };
      }
    }
    report('downloading', { downloadedBytes: 0, totalBytes: null });
    const actualSha512 = await fetchWithTimeout(release.url, {
      signal,
      timeoutMs: CLI_DOWNLOAD_TIMEOUT_MS,
      readBody: async (res, downloadSignal) => {
        if (!res.ok) throw new Error(`下载官方 Antigravity CLI 失败 (HTTP ${res.status})。`);
        const length = Number(res.headers?.get?.('content-length'));
        if (Number.isFinite(length) && length > MAX_CLI_DOWNLOAD_BYTES) {
          throw new Error('官方 CLI 下载文件超过 512 MiB 上限。');
        }
        if (!res.body || (typeof res.body[Symbol.asyncIterator] !== 'function' && typeof res.body[Symbol.iterator] !== 'function')) {
          throw new Error('官方 CLI 下载未提供可流式读取的响应体。');
        }
        const totalBytes = Number.isSafeInteger(length) && length > 0 ? length : null;
        report('downloading', { downloadedBytes: 0, totalBytes, percent: totalBytes ? 0 : null });
        const hash = createHash('sha512');
        let total = 0;
        const file = await open(tempPath, 'wx', 0o600);
        try {
          for await (const chunk of res.body) {
            if (downloadSignal.aborted) throw new DOMException('官方 CLI 下载已取消', 'AbortError');
            const size = Number(chunk?.byteLength);
            if (!Number.isSafeInteger(size) || size < 0 || total + size > MAX_CLI_DOWNLOAD_BYTES) {
              throw new Error('官方 CLI 下载文件超过 512 MiB 上限。');
            }
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += bytes.byteLength;
            hash.update(bytes);
            let offset = 0;
            while (offset < bytes.byteLength) {
              const { bytesWritten } = await file.write(bytes, offset, bytes.byteLength - offset);
              if (bytesWritten <= 0) throw new Error('官方 CLI 临时文件写入失败。');
              offset += bytesWritten;
            }
            report('downloading', {
              downloadedBytes: total,
              totalBytes,
              // 100% 表示整个安装完成，而不是仅完成传输。
              percent: totalBytes ? Math.min(99, Math.floor(total / totalBytes * 100)) : null,
            });
          }
          if (downloadSignal.aborted) throw new DOMException('官方 CLI 下载已取消', 'AbortError');
          await file.sync();
        } finally {
          await file.close();
        }
        return hash.digest('hex').toLowerCase();
      },
    });
    report('verifying');
    if (actualSha512 !== release.sha512) {
      throw new Error('官方 Antigravity CLI SHA-512 完整性校验不匹配，已中止安装。');
    }
    if (signal?.aborted) throw new DOMException('官方 CLI 安装已取消', 'AbortError');
    if (release.format === 'executable') {
      await beforeReplace?.();
      if (signal?.aborted) throw new DOMException('官方 CLI 安装已取消', 'AbortError');
      report('replacing');
      await replaceAfterClose(() => renameSync(tempPath, targetPath), signal);
    } else {
      const stageDir = mkdtempSync(join(binDir, `.agy-stage-${release.version}-`));
      try {
        report('extracting');
        await runTarExtract(tempPath, stageDir, 30_000, signal);
      // macOS/Linux 压缩包内可能名为 agy 或 antigravity；在临时目录中定位后原子覆盖旧二进制
      const extractedAgy = join(stageDir, 'agy');
      const extractedAlt = join(stageDir, 'antigravity');
      const extractedBin = isExistingFile(extractedAgy)
        ? extractedAgy
        : isExistingFile(extractedAlt)
          ? extractedAlt
          : undefined;
      if (!extractedBin) {
        throw new Error('官方 CLI 解压完成但未在新包中找到可执行文件。');
      }
      chmodSync(extractedBin, 0o755);
      await beforeReplace?.();
      if (signal?.aborted) throw new DOMException('官方 CLI 安装已取消', 'AbortError');
      report('replacing');
      renameSync(extractedBin, targetPath);
      } finally {
        rmSync(stageDir, { recursive: true, force: true });
      }
    }
  } catch (err) {
    throw new Error(`${err?.message || String(err)} ${formatManualCliFallbackHint(baseDir)}`, { cause: err });
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }

  if (!existsSync(targetPath)) {
    throw new Error('官方 CLI 解压完成但未找到可执行文件。');
  }

  invalidateAgyBinaryCache();
  versionCache.set(targetPath, release.version);
  return { executablePath: targetPath, version: release.version };
}

/**
 * 在指定版本目录中查找最新的 agy 可执行文件。
 * @param {string} versionsRoot
 * @param {string} exeName
 * @returns {string[]}
 */
function findInVersionedDir(versionsRoot, exeName) {
  if (!existsSync(versionsRoot)) return [];
  try {
    const entries = readdirSync(versionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const candidate = join(versionsRoot, entry.name, exeName);
        if (!existsSync(candidate)) return undefined;
        try {
          return { path: candidate, mtimeMs: statSync(candidate).mtimeMs };
        } catch {
          return undefined;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return entries.map((item) => item.path);
  } catch {
    return [];
  }
}

function isExistingFile(filePath) {
  try {
    return Boolean(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 在 PATH 中查找可执行文件。
 * @param {string} name
 * @returns {string | undefined}
 */
function findInPath(name) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = join(trimmed, name);
    if (isExistingFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 按优先级自动探测本机官方 agy 可执行文件：
 * 1. 插件显式配置的 binaryPath
 * 2. 环境变量 DSH_ANTIGRAVITY_BINARY
 * 3. 插件自有 bin/ 目录
 * 4. 系统 PATH 中的 agy.exe / agy / antigravity
 * 5. 本机已有其他官方 agy 目录（例如 Antigravity 安装目录或 ~/.t3/tools/antigravity-acp）
 *
 * @param {string | undefined} configuredPath
 * @returns {{ executablePath: string, source: string } | undefined}
 */
const binaryLocateCache = new Map();
const binaryLocateNegativeUntil = new Map();
const BINARY_LOCATE_NEGATIVE_TTL_MS = 10_000;

export function locateAgyBinary(configuredPath) {
  const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const altExeName = process.platform === 'win32' ? 'agy.exe' : 'antigravity';

  const explicit = configuredPath?.trim() || process.env.DSH_ANTIGRAVITY_BINARY?.trim();
  if (explicit) {
    if (isExistingFile(explicit)) {
      return { executablePath: explicit, source: configuredPath ? 'config' : 'env' };
    }
    throw new Error(`配置的 Antigravity CLI 路径不存在：${explicit}`);
  }

  const baseDir = defaultBaseDir();
  const cacheKey = `${process.env.PATH || process.env.Path || ''}\0${baseDir}`;
  const cached = binaryLocateCache.get(cacheKey);
  if (cached && isExistingFile(cached.executablePath)) {
    return cached;
  }
  if (Date.now() < (binaryLocateNegativeUntil.get(cacheKey) ?? 0)) {
    return undefined;
  }

  // 优先使用插件自有 bin/ 目录（用户一键安装/更新的受控最新版），避免被系统 PATH 中的旧版遮蔽
  const managedCandidates = [
    join(baseDir, 'bin', exeName),
    ...(altExeName !== exeName ? [join(baseDir, 'bin', altExeName)] : []),
  ];
  for (const candidate of managedCandidates) {
    if (isExistingFile(candidate)) {
      const res = { executablePath: candidate, source: 'local' };
      binaryLocateCache.set(cacheKey, res);
      binaryLocateNegativeUntil.delete(cacheKey);
      return res;
    }
  }

  const pathNames = exeName === altExeName ? [exeName] : [exeName, altExeName];
  for (const name of pathNames) {
    const hit = findInPath(name);
    if (hit) {
      const res = { executablePath: hit, source: 'path' };
      binaryLocateCache.set(cacheKey, res);
      binaryLocateNegativeUntil.delete(cacheKey);
      return res;
    }
  }

  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const platformKey = `${process.platform}-${process.arch}`;

  const directCandidates = [
    ...(process.platform === 'win32' ? [
      join(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'bin', exeName),
      join(localAppData, 'Programs', 'Antigravity', 'bin', exeName),
    ] : []),
    ...(process.platform === 'darwin' ? [
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
      join(home, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'agy'),
      '/opt/homebrew/bin/agy', '/usr/local/bin/agy',
    ] : []),
    ...(process.platform === 'linux' ? [
      '/opt/Antigravity/resources/app/bin/agy', '/opt/antigravity/bin/agy',
      '/usr/share/antigravity/resources/app/bin/agy', '/usr/share/antigravity/bin/agy',
      join(home, '.local', 'bin', 'agy'),
    ] : []),
    join(home, '.antigravity', 'bin', exeName),
  ];

  for (const candidate of directCandidates) {
    if (isExistingFile(candidate)) {
      const res = { executablePath: candidate, source: 'local' };
      binaryLocateCache.set(cacheKey, res);
      binaryLocateNegativeUntil.delete(cacheKey);
      return res;
    }
  }

  const versionedRoots = [
    join(baseDir, 'versions'),
    join(home, '.t3', 'tools', 'antigravity-acp', platformKey, 'versions'),
  ];

  for (const root of versionedRoots) {
    const matches = findInVersionedDir(root, exeName);
    if (matches.length > 0) {
      const res = { executablePath: matches[0], source: 'discovered' };
      binaryLocateCache.set(cacheKey, res);
      binaryLocateNegativeUntil.delete(cacheKey);
      return res;
    }
  }

  binaryLocateNegativeUntil.set(cacheKey, Date.now() + BINARY_LOCATE_NEGATIVE_TTL_MS);
  return undefined;
}

/**
 * 跨平台安全终止子进程及其整个进程树：
 * Windows 上使用 `taskkill /pid <pid> /T /F` 级联清理 agy.exe 派生的 acp-server/acp-worker 子进程树，
 * 避免遗留孤儿进程占内存或锁死目录句柄；其他平台直接使用 `child.kill()`。
 * @param {import('node:child_process').ChildProcess | undefined} child
 */
const killingChildren = new WeakSet();

export function killProcessTree(child) {
  if (!child || child.killed || child.exitCode !== null || child.signalCode !== null) return;
  if (killingChildren.has(child)) return;
  killingChildren.add(child);
  try {
    if (process.platform === 'win32' && child.pid) {
      try {
        const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        let settled = false;
        const fallback = () => {
          if (settled) return;
          settled = true;
          if (child.exitCode !== null || child.signalCode !== null) return;
          try {
            child.kill();
          } catch {
            // ignore
          }
        };
        const timer = setTimeout(() => {
          fallback();
          try { tk.kill(); } catch { /* ignore */ }
        }, 1500);
        timer.unref?.();
        tk.once('error', () => {
          clearTimeout(timer);
          fallback();
        });
        tk.once('close', (code) => {
          clearTimeout(timer);
          if (code !== 0) fallback();
          else settled = true;
        });
        tk.unref?.();
        return;
      } catch {
        // 回退到普通 child.kill()
      }
    } else if (process.platform !== 'win32' && child.pid) {
      // 非 Windows 平台优先向进程组 (-pid) 级联发 SIGTERM，短超时后升级 SIGKILL，清理 --process-per-session worker
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      const escalate = setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already exited */ }
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, 1500);
      escalate.unref?.();
      return;
    }
    child.kill();
  } catch {
    // ignore
  }
}

/**
 * 终止子进程树并等待进程退出（最多 timeoutMs），避免 Windows 删目录或替换二进制时遭遇文件句柄占用。
 * @param {import('node:child_process').ChildProcess | undefined} child
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
export function killProcessTreeAsync(child, timeoutMs = 1500) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off?.('close', finish);
      child.off?.('exit', finish);
      resolve();
    };
    const timer = setTimeout(() => {
      // taskkill 在 Windows 繁忙时可能晚于等待预算完成；放行替换前先终止当前进程。
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* 替换阶段仍会保留文件占用错误 */ }
      }
      finish();
    }, Math.max(50, Number(timeoutMs) || 1500));
    timer.unref?.();
    child.once('close', finish);
    child.once('exit', finish);
    killProcessTree(child);
    if (child.exitCode !== null || child.signalCode !== null) {
      finish();
    }
  });
}

const versionCache = new Map();
const versionInflight = new Map();
const versionFailureUntil = new Map();
const VERSION_FAILURE_COOLDOWN_MS = 15_000;

/** 清空 CLI 路径与版本号进程内缓存（一键安装/更新 CLI 或用户手动刷新状态时调用） */
export function invalidateAgyBinaryCache() {
  binaryLocateCache.clear();
  binaryLocateNegativeUntil.clear();
  versionCache.clear();
  versionFailureUntil.clear();
}

/**
 * 读取 agy --version（按路径缓存 + singleflight 并发去重，并使用 spawn 收集输出避免宿主包装 execFile 风险）。
 * @param {string} executablePath
 * @returns {Promise<string | undefined>}
 */
export async function probeAgyVersion(executablePath) {
  if (versionCache.has(executablePath)) {
    return versionCache.get(executablePath);
  }
  if (Date.now() < (versionFailureUntil.get(executablePath) ?? 0)) return undefined;
  if (versionInflight.has(executablePath)) {
    return versionInflight.get(executablePath);
  }
  const task = new Promise((resolve) => {
    let settled = false;
    let timer;
    const done = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (val) versionFailureUntil.delete(executablePath);
      else versionFailureUntil.set(executablePath, Date.now() + VERSION_FAILURE_COOLDOWN_MS);
      resolve(val);
    };
    let child;
    try {
      child = spawn(executablePath, ['--version'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      done(undefined);
      return;
    }
    const chunks = [];
    timer = setTimeout(() => {
      killProcessTree(child);
      done(undefined);
    }, 4000);
    timer.unref?.();
    child.stdout?.on('data', (c) => chunks.push(c));
    child.on('error', () => done(undefined));
    child.on('close', (code) => {
      if (code !== 0) {
        done(undefined);
        return;
      }
      const stdout = Buffer.concat(chunks).toString('utf8');
      const ver = stdout.trim().split(/\r?\n/u)[0]?.trim() || undefined;
      if (ver) versionCache.set(executablePath, ver);
      done(ver);
    });
  }).finally(() => {
    versionInflight.delete(executablePath);
  });
  versionInflight.set(executablePath, task);
  return task;
}
