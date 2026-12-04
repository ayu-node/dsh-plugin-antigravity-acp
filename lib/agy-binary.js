import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 官方开放非白名单客户端 ACP 访问的最低 agy 版本 */
export const MIN_OPEN_ACP_VERSION = [1, 5, 1];
const OFFICIAL_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const OFFICIAL_DOWNLOAD_PREFIX =
  'https://storage.googleapis.com/antigravity-public/antigravity-cli/';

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
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version)) return undefined;
  if (typeof sha512 !== 'string' || !/^[a-fA-F0-9]{128}$/u.test(sha512)) return undefined;
  if (typeof url !== 'string' || !url.startsWith(`${OFFICIAL_DOWNLOAD_PREFIX}${version}-`)) {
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
 * 从 Google 官方公开源一键下载并校验安装官方 agy CLI 到插件自有 bin/ 目录。
 * @param {{ baseDir?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<{ executablePath: string, version: string }>}
 */
export async function installOfficialAgyCli({ baseDir = defaultBaseDir(), signal } = {}) {
  const target = officialCliTarget();
  if (!target) {
    throw new Error(`暂不支持当前平台架构 (${process.platform}/${process.arch}) 的自动安装。`);
  }

  const manifestUrl = `${OFFICIAL_MANIFEST_BASE}/${target}.json`;
  const manifestRes = await fetch(manifestUrl, { signal });
  if (!manifestRes.ok) {
    throw new Error(`无法获取官方 Antigravity CLI 发布清单 (HTTP ${manifestRes.status})。`);
  }
  const release = parseOfficialCliManifest(await manifestRes.json());
  if (!release) {
    throw new Error('官方 Antigravity CLI 发布清单校验失败，已中止安装。');
  }

  const binRes = await fetch(release.url, { signal });
  if (!binRes.ok) {
    throw new Error(`下载官方 Antigravity CLI 失败 (HTTP ${binRes.status})。`);
  }
  const buffer = Buffer.from(await binRes.arrayBuffer());
  const actualSha512 = createHash('sha512').update(buffer).digest('hex').toLowerCase();
  if (actualSha512 !== release.sha512) {
    throw new Error('官方 Antigravity CLI SHA-512 完整性校验不匹配，已中止安装。');
  }

  const binDir = join(baseDir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const targetPath = join(binDir, release.executableName);

  if (release.format === 'executable') {
    const tempPath = `${targetPath}.tmp-${Date.now()}`;
    writeFileSync(tempPath, buffer);
    renameSync(tempPath, targetPath);
  } else {
    const archivePath = join(binDir, `agy-${release.version}.tar.gz`);
    writeFileSync(archivePath, buffer);
    try {
      await execFileAsync('tar', ['-xzf', archivePath, '-C', binDir], {
        timeout: 30000,
        windowsHide: true,
      });
      // macOS/Linux 压缩包内可能名为 antigravity 或 agy
      const altPath = join(binDir, 'antigravity');
      if (!existsSync(targetPath) && existsSync(altPath)) {
        renameSync(altPath, targetPath);
      }
      if (existsSync(targetPath)) {
        chmodSync(targetPath, 0o755);
      }
    } finally {
      try {
        rmSync(archivePath, { force: true });
      } catch {
        // ignore
      }
    }
  }

  if (!existsSync(targetPath)) {
    throw new Error('官方 CLI 解压完成但未找到可执行文件。');
  }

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
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 按优先级自动探测本机官方 agy 可执行文件：
 * 1. 插件显式配置的 binaryPath
 * 2. 环境变量 DSH_ANTIGRAVITY_BINARY
 * 3. 系统 PATH 中的 agy.exe / agy / antigravity
 * 4. 本机已有官方 agy 托管目录（例如插件自有目录、Antigravity 安装目录或 ~/.t3/tools/antigravity-acp）
 *
 * @param {string | undefined} configuredPath
 * @returns {{ executablePath: string, source: string } | undefined}
 */
export function locateAgyBinary(configuredPath) {
  const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const altExeName = process.platform === 'win32' ? 'agy.exe' : 'antigravity';

  const explicit = configuredPath?.trim() || process.env.DSH_ANTIGRAVITY_BINARY?.trim();
  if (explicit) {
    if (existsSync(explicit)) {
      return { executablePath: explicit, source: configuredPath ? 'config' : 'env' };
    }
    throw new Error(`配置的 Antigravity CLI 路径不存在：${explicit}`);
  }

  for (const name of [exeName, altExeName]) {
    const hit = findInPath(name);
    if (hit) return { executablePath: hit, source: 'path' };
  }

  const home = homedir();
  const baseDir = defaultBaseDir();
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const platformKey = `${process.platform}-${process.arch}`;

  const directCandidates = [
    join(baseDir, 'bin', exeName),
    join(baseDir, 'bin', altExeName),
    join(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'bin', exeName),
    join(localAppData, 'Programs', 'Antigravity', 'bin', exeName),
    join(home, '.antigravity', 'bin', exeName),
  ];

  for (const candidate of directCandidates) {
    if (existsSync(candidate)) return { executablePath: candidate, source: 'local' };
  }

  const versionedRoots = [
    join(baseDir, 'versions'),
    join(home, '.t3', 'tools', 'antigravity-acp', platformKey, 'versions'),
  ];

  for (const root of versionedRoots) {
    const matches = findInVersionedDir(root, exeName);
    if (matches.length > 0) {
      return { executablePath: matches[0], source: 'discovered' };
    }
  }

  return undefined;
}

const versionCache = new Map();

/**
 * 读取 agy --version（按路径缓存，避免每次状态查询重复拉起子进程）。
 * @param {string} executablePath
 * @returns {Promise<string | undefined>}
 */
export async function probeAgyVersion(executablePath) {
  if (versionCache.has(executablePath)) {
    return versionCache.get(executablePath);
  }
  try {
    const { stdout } = await execFileAsync(executablePath, ['--version'], {
      timeout: 8000,
      windowsHide: true,
    });
    const ver = stdout.trim().split(/\r?\n/u)[0]?.trim() || undefined;
    if (ver) versionCache.set(executablePath, ver);
    return ver;
  } catch {
    return undefined;
  }
}
