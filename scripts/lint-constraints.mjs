import { validateRelease } from './release-policy.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClientBundle, CLIENT_MODULES } from './build-client.mjs';

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 递归收集指定目录下的目标扩展名文件。
 * @param {string} dir
 * @param {string[]} exts
 * @returns {string[]}
 */
function walkFiles(dir, exts) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 轻量剥离 JS 注释与字符串/模板字面量内容（保留换行与骨架），避免正则静态检查对注释/文案产生误报。
 * @param {string} source
 * @returns {string}
 */
export function stripCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    // 单行注释
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    // 块注释
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    // 单引号 / 双引号字符串
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      out += quote;
      i += 1;
      continue;
    }
    // 模板字面量（保留 ${...} 内代码以便检查，但清空静态文本段）
    if (ch === '`') {
      out += '`';
      i += 1;
      while (i < n && source[i] !== '`') {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          out += '${';
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            const c = source[i];
            if (c === '{') depth += 1;
            else if (c === '}') depth -= 1;
            out += c;
            i += 1;
          }
          continue;
        }
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      out += '`';
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 扫描单个源码片段的可强制执行约束（可供单元测试直接调用验证）。
 * @param {string} relPath
 * @param {string} rawSource
 * @param {{ isClient?: boolean, isRoute?: boolean }} [options]
 * @returns {string[]}
 */
export function checkSourceConstraints(relPath, rawSource, options = {}) {
  const errors = [];
  const { isClient = false, isRoute = false } = options;
  const code = stripCommentsAndStrings(rawSource);

  // 1. JS 安全与风格硬红线
  if (/\bvar\s+[A-Za-z_$[{]/u.test(code)) {
    errors.push(`[js-style] ${relPath}: 禁止使用 var 声明，请改用 const / let。`);
  }
  if (/\bwith\s*\(/u.test(code)) {
    errors.push(`[js-style] ${relPath}: 禁止使用 with 语句。`);
  }
  if (/\beval\s*\(|\bnew\s+Function\s*\(/u.test(code)) {
    errors.push(`[js-safety] ${relPath}: 禁止使用 eval() 或 new Function()。`);
  }
  if (/\bexport\s+default\b/u.test(code)) {
    errors.push(`[js-style] ${relPath}: 禁止使用 export default，请使用具名导出。`);
  }

  // 2. 合规与防敏感信息硬编码（在原始文本上检查）
  const secretPatterns = [
    { name: 'Google OAuth Client ID', re: /\b[0-9]{6,}-[a-z0-9]{16,}\.apps\.googleusercontent\.com\b/u },
    { name: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{35}\b/u },
    { name: 'Google OAuth Access Token', re: /\bya29\.[0-9A-Za-z._-]{20,}\b/u },
    { name: 'Private Key Block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u },
  ];
  for (const { name, re } of secretPatterns) {
    if (re.test(rawSource)) {
      errors.push(`[compliance] ${relPath}: 检测到疑似硬编码敏感凭据（${name}）。`);
    }
  }

  // 3. 后端 ESM 导入校验（零运行时外部依赖 + 强制扩展名，剥离注释防止注释示例误报，支持多行静态 import 与动态 import()）
  if (!isClient) {
    const noComments = rawSource.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
    const staticImportRe = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gu;
    const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu;
    const specs = [];
    let m;
    while ((m = staticImportRe.exec(noComments)) !== null) specs.push(m[1]);
    while ((m = dynamicImportRe.exec(noComments)) !== null) specs.push(m[1]);
    for (const spec of specs) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        if (!/\.(?:m?js|json)$/u.test(spec)) {
          errors.push(`[esm-ext] ${relPath}: 相对导入 "${spec}" 必须显式包含 .js/.mjs 扩展名。`);
        }
        continue;
      }
      errors.push(`[zero-deps] ${relPath}: 禁止引入外部运行时依赖 "${spec}"。`);
    }
  }

  // 4. 前端隔离与零第三方 UI 框架校验
  if (isClient) {
    if (/(?:^|\n)\s*import\s+/u.test(code)) {
      errors.push(`[client-isolation] ${relPath}: src/client/*.js 禁止使用 ES import，请使用 __localRequire / __host。`);
    }
    if (/(?<![A-Za-z0-9_$])require\s*\(/u.test(code)) {
      errors.push(`[client-isolation] ${relPath}: src/client/*.js 禁止直接调用 require()，请使用 __localRequire / __host。`);
    }
    if (/@radix-ui|tailwindcss|class-variance-authority|shadcn/u.test(rawSource)) {
      errors.push(`[client-isolation] ${relPath}: 禁止引入 Tailwind / Radix / shadcn 等外部前端样式框架。`);
    }
    if (/background\s*:\s*['"]#(?:fff|ffffff|000|000000)['"]/iu.test(rawSource)) {
      errors.push(`[client-theme] ${relPath}: 禁止硬编码纯白/纯黑背景色，请复用宿主 theme 变量。`);
    }
  }

  // 5. HTTP 路由生命周期校验
  if (isRoute) {
    if (/\bfetchReg\.register\s*\(/u.test(code)) {
      errors.push(`[route-lifecycle] ${relPath}: 禁止绕过 createRouteRegistrar 直接调用 fetchReg.register()。`);
    }
    if (!/\brouter\.register\s*\(/u.test(code)) {
      errors.push(`[route-lifecycle] ${relPath}: 路由模块必须通过 router.register() 注册端点。`);
    }
  }

  return errors;
}

/**
 * 运行全仓库可执行架构与规范守卫检查。
 * @param {string} [rootDir]
 * @returns {{ ok: boolean, errors: string[], checkedFiles: number }}
 */
export function runConstraintChecks(rootDir = DEFAULT_ROOT) {
  const errors = [];
  let checkedFiles = 0;

  // 1. 校验 package.json 零运行时依赖
  const pkgPath = join(rootDir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    if (pkg[field] && Object.keys(pkg[field]).length > 0) {
      errors.push(`[zero-deps] package.json 的 "${field}" 必须为空（保持零运行时依赖）。`);
    }
  }

  // 2. 收集后端与脚本文件并检查语法与约束
  const libFiles = walkFiles(join(rootDir, 'lib'), ['.js', '.mjs']);
  const scriptFiles = walkFiles(join(rootDir, 'scripts'), ['.js', '.mjs']);
  const clientFiles = walkFiles(join(rootDir, 'src', 'client'), ['.js']);

  for (const full of [...libFiles, ...scriptFiles]) {
    const rel = relative(rootDir, full).replace(/\\/gu, '/');
    checkedFiles += 1;
    // 全量 node --check 语法校验
    try {
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    } catch (err) {
      const msg = err?.stderr?.toString?.('utf8')?.trim() || err?.message || String(err);
      errors.push(`[syntax] ${rel}: 语法检查失败: ${msg}`);
    }
    if (rel === 'lib/client.js') continue;
    const raw = readFileSync(full, 'utf8');
    const isRoute = rel.startsWith('lib/api/routes/');
    errors.push(...checkSourceConstraints(rel, raw, { isClient: false, isRoute }));
  }

  // 3. 校验 src/client/*.js 与 CLIENT_MODULES 完整映射及隔离约束
  const actualClientNames = clientFiles.map((f) => relative(join(rootDir, 'src', 'client'), f).replace(/\\/gu, '/')).sort();
  const declaredClientNames = [...CLIENT_MODULES].sort();
  if (JSON.stringify(actualClientNames) !== JSON.stringify(declaredClientNames)) {
    errors.push(
      `[client-modules] src/client/*.js (${actualClientNames.join(', ')}) 与 scripts/build-client.mjs 的 CLIENT_MODULES (${declaredClientNames.join(', ')}) 不一致。`,
    );
  }
  for (const full of clientFiles) {
    const rel = relative(rootDir, full).replace(/\\/gu, '/');
    checkedFiles += 1;
    const raw = readFileSync(full, 'utf8');
    errors.push(...checkSourceConstraints(rel, raw, { isClient: true }));
  }

  // 4. 校验 lib/client.js 与 src/client/*.js 同步
  if (rootDir === DEFAULT_ROOT) {
    const readme = readFileSync(join(rootDir, 'README.md'), 'utf8');
    const market = JSON.parse(readFileSync(join(rootDir, 'market-index.json'), 'utf8'));
    try {
      validateRelease(pkg, market);
      const english = readFileSync(join(rootDir, 'README.en.md'), 'utf8');
      for (const text of [readme, english]) {
        if (!text.split(/\r?\n/u)[0].endsWith('(v' + pkg.version + ')')) throw Error('README version');
      }
      const node = /\*\*Node\.js\*\*[^\n]*?`([^`]+)`/u.exec(readme)?.[1];
      if (node?.replace(/\s+/gu, '') !== pkg.engines.node) throw Error('Node.js requirement');
      if (!readFileSync(join(rootDir, 'CHANGELOG.md'), 'utf8').includes('## ' + pkg.version + ' ')) {
        throw Error('missing changelog entry');
      }
    } catch (error) {
      errors.push('[metadata] ' + error.message);
    }
    const screenshots = JSON.parse(readFileSync(join(rootDir, 'screenshots.json'), 'utf8'));
    for (const name of screenshots) {
      const full = typeof name === 'string' ? resolve(rootDir, name) : '';
      const validFile = typeof name === 'string' && !isAbsolute(name) &&
        full.startsWith(resolve(rootDir) + sep) && existsSync(full) && statSync(full).isFile();
      if (!validFile) {
        errors.push(`[metadata] screenshots.json 文件不存在或路径不合法: ${name}`);
      }
    }
    const built = buildClientBundle();
    const current = readFileSync(join(rootDir, 'lib', 'client.js'), 'utf8').replace(/\r\n/gu, '\n');
    if (current !== built) {
      errors.push('[client-sync] lib/client.js 与 src/client/*.js 不同步，请运行 npm run build:client。');
    }

    // 5. 校验 scripts/build-client.mjs footer 不含未被引用的冗余解构绑定（消融实验高频失败模式固化）
    const buildClientSrc = readFileSync(join(rootDir, 'scripts', 'build-client.mjs'), 'utf8');
    const footerMatch = buildClientSrc.match(/const footer = \[([\s\S]*?)\]\.join/u);
    if (footerMatch) {
      const testFiles = walkFiles(join(rootDir, 'tests'), ['.mjs', '.js']);
      const allTestsSrc = testFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
      const footerBody = footerMatch[1];
      for (const m of footerBody.matchAll(/const\s*\{\s*([^}]+)\s*\}\s*=\s*__localRequire/gu)) {
        for (const name of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
          const usedInReturn = new RegExp(`return\\s*\\{[^}]*\\b${name}\\b`, 'u').test(footerBody);
          const usedInTests = new RegExp(`\\b${name}\\b`, 'u').test(allTestsSrc);
          if (!usedInReturn && !usedInTests) {
            errors.push(`[build-client] scripts/build-client.mjs footer 存在未被引用的冗余绑定 "${name}"。`);
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, checkedFiles };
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
  const result = runConstraintChecks();
  if (!result.ok) {
    console.error(`[lint-constraints] 发现 ${result.errors.length} 项约束违规:`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(`[lint-constraints] OK: 已校验 ${result.checkedFiles} 个源码文件，零违规。`);
}
