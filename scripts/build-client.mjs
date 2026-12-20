import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = join(ROOT, 'src', 'client');
const OUT_FILE = join(ROOT, 'lib', 'client.js');

/**
 * 零依赖、作用域隔离的客户端模块清单：
 * 每个 src/client/*.js 被包装在独立函数作用域 (exports, __localRequire, __host) => { ... } 内，
 * 彻底杜绝模块间局部变量/辅助函数命名冲突；产物仍保持零运行时依赖单文件兼容 DSH __ModuleLoader__。
 */
export const CLIENT_MODULES = [
  'api-and-theme.js',
  'quota-store.js',
  'settings-panel.js',
  'quota-pill.js',
  'non-file-mention-fix.js',
  'entry.js',
];

function indent6(source) {
  return source
    .replace(/\r\n/gu, '\n')
    .replace(/\n+$/u, '')
    .split('\n')
    .map((line) => (line.length > 0 ? `      ${line}` : ''))
    .join('\n');
}

export function buildClientBundle() {
  const header = [
    '// 此文件由 `npm run build:client` 从 src/client/*.js 自动打包生成，请勿直接手工修改。',
    'window.__ModuleLoader__.load({',
    '  id: "dsh-plugin-antigravity-acp",',
    '  factory: (require) => {',
    '    const React = require("react");',
    '    let ReactDOM;',
    '    try {',
    '      ReactDOM = require("react-dom");',
    '    } catch {',
    '      ReactDOM = undefined;',
    '    }',
    '    const h = React.createElement;',
    '    const __host = { React, ReactDOM, h };',
    '    const __modules = Object.create(null);',
    '    const __cache = Object.create(null);',
    '    function __localRequire(id) {',
    '      if (__cache[id]) return __cache[id].exports;',
    '      const mod = { exports: {} };',
    '      __cache[id] = mod;',
    '      if (typeof __modules[id] !== "function") {',
    '        throw new Error(`Unknown client module: ${id}`);',
    '      }',
    '      __modules[id](mod.exports, __localRequire, __host);',
    '      return mod.exports;',
    '    }',
  ].join('\n');

  const body = CLIENT_MODULES.map((file) => {
    const raw = readFileSync(join(SRC_DIR, file), 'utf8');
    return [
      `    // === isolated module: src/client/${file} ===`,
      `    __modules[${JSON.stringify(file)}] = (exports, __localRequire, __host) => {`,
      indent6(raw),
      '    };',
    ].join('\n');
  }).join('\n\n');

  const footer = [
    '    const __quotaStore = __localRequire("quota-store.js");',
    '    const { syncQuotaAccount, loadSharedQuota, formatQuotaFreshness } = __quotaStore;',
    '    const { AntigravitySettingsPanel } = __localRequire("settings-panel.js");',
    '    const { usageStatusSignature } = __localRequire("quota-pill.js");',
    '    const { inject, apply } = __localRequire("entry.js");',
    '    let sharedQuotaAccountId = __quotaStore.sharedQuotaAccountId;',
    '    let sharedQuotaCache = __quotaStore.sharedQuotaCache;',
    '    __quotaStore._subscribeRawState((id, cache) => {',
    '      sharedQuotaAccountId = id;',
    '      sharedQuotaCache = cache;',
    '    });',
    '    return { inject, apply };',
    '  },',
    '});',
    '',
  ].join('\n');

  return `${header}\n\n${body}\n\n${footer}`;
}

export function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  const canonical = (path) => {
    try { return realpathSync(path); } catch { return resolve(path); }
  };
  const modulePath = canonical(fileURLToPath(metaUrl));
  const argPath = canonical(argv1);
  return process.platform === 'win32'
    ? modulePath.toLowerCase() === argPath.toLowerCase()
    : modulePath === argPath;
}

const isMain = isMainModule(import.meta.url, process.argv[1]);
if (isMain) {
  const isCheckMode = process.argv.includes('--check');
  const output = buildClientBundle();

  if (isCheckMode) {
    const current = readFileSync(OUT_FILE, 'utf8').replace(/\r\n/gu, '\n');
    if (current !== output) {
      console.error('[build-client] lib/client.js 与 src/client/*.js 不同步，请运行 npm run build:client');
      process.exit(1);
    }
    console.log('[build-client] OK: lib/client.js 与 src/client/*.js 完全同步。');
  } else {
    writeFileSync(OUT_FILE, output, 'utf8');
    console.log(`[build-client] 已生成 lib/client.js（隔离打包 ${CLIENT_MODULES.length} 个模块，${output.split('\n').length} 行）。`);
  }
}
