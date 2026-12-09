import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyFastBridge, invalidateAgyFastLocateCache, locateAgyFastServer } from '../lib/agy-fast-bridge.js';
import { registerAgyFastTools } from '../lib/agy-fast-tools.js';
import { killProcessTree, officialCliTarget, parseOfficialCliManifest } from '../lib/agy-binary.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('Windows taskkill 返回失败时回退到 child.kill', { skip: process.platform !== 'win32' }, async () => {
  let kills = 0;
  const child = {
    pid: 999999999,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill() { kills += 1; return true; },
  };
  killProcessTree(child);
  const deadline = Date.now() + 3000;
  while (kills === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(kills, 1);
});

test('locateAgyFastServer 能自动发现内置或本机 agy-fast MCP Server', () => {
  const found = locateAgyFastServer();
  assert.ok(found, '应能发现 agy-fast mcp-server.mjs');
  assert.ok(['config', 'local', 'bundled'].includes(found.source));
});

test('5 个 agy_fast_* 工具全部符合 DSH 严格标准 JSON Schema', () => {
  const tools = [];
  registerAgyFastTools({ tools: { register: (t) => tools.push(t) } }, {});
  assert.deepEqual(
    tools.map((t) => t.name),
    [
      'agy_fast_batch_search',
      'agy_fast_apply_edits',
      'agy_fast_quick_outline',
      'agy_fast_read_slices',
      'agy_fast_run_checks',
    ],
  );

  function checkSchema(node, path) {
    if (!node || typeof node !== 'object') return;
    if ('required' in node && node.type !== 'object') {
      throw new Error(`Invalid required on non-object at ${path}`);
    }
    if (node.type === 'object' && node.required !== undefined && !Array.isArray(node.required)) {
      throw new Error(`required must be array at ${path}`);
    }
    if (node.properties) {
      for (const [k, v] of Object.entries(node.properties)) checkSchema(v, `${path}.properties.${k}`);
    }
    if (node.items) checkSchema(node.items, `${path}.items`);
  }

  for (const t of tools) {
    checkSchema(t.parameters, `${t.name}.parameters`);
    checkSchema(t.output.schema, `${t.name}.output.schema`);
  }
});

test('真实调用内置 vendor/agy-fast/mcp-server.mjs 执行 quick_outline', async () => {
  const bundledPath = join(ROOT, 'vendor', 'agy-fast', 'mcp-server.mjs');
  const bridge = new AgyFastBridge({ serverPath: bundledPath, enabled: true });
  try {
    const res = await bridge.callTool('quick_outline', {
      cwd: ROOT,
      paths: ['lib/accounts.js'],
    });
    assert.equal(res.isError, false);
    assert.match(res.text, /AntigravityAccountStore/);
    assert.equal(bridge.getStatus().callCount, 1);
  } finally {
    bridge.dispose();
  }
});

test('local agy-fast startup failure shares the bundled fallback with concurrent callers', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-fast-fallback-'));
  const oldHome = process.env.HOME;
  const oldUserProfile = process.env.USERPROFILE;
  const oldExplicit = process.env.DSH_AGY_FAST_SERVER;
  const local = join(sandbox, '.gemini', 'config', 'plugins', 'agy-fast', 'dist');
  const markerFile = join(sandbox, 'local-invoked.txt');
  mkdirSync(local, { recursive: true });
  writeFileSync(
    join(local, 'mcp-server.mjs'),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'invoked'); process.exit(3);`,
  );
  process.env.HOME = sandbox;
  process.env.USERPROFILE = sandbox;
  delete process.env.DSH_AGY_FAST_SERVER;
  invalidateAgyFastLocateCache();
  const bridge = new AgyFastBridge();
  try {
    await Promise.all([bridge.ensureStarted(5000), bridge.ensureStarted(5000)]);
    assert.equal(existsSync(markerFile), true, '应先实际尝试启动 local 脚本失败后再回退');
    assert.equal(bridge.getStatus().source, 'bundled');
  } finally {
    bridge.stop();
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = oldUserProfile;
    if (oldExplicit === undefined) delete process.env.DSH_AGY_FAST_SERVER;
    else process.env.DSH_AGY_FAST_SERVER = oldExplicit;
    invalidateAgyFastLocateCache();
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('官方 CLI 发布清单校验仅接受官方 GCS 源与合法 SHA-512', () => {
  assert.equal(officialCliTarget('win32', 'x64'), 'windows_amd64');
  assert.equal(officialCliTarget('darwin', 'arm64'), 'darwin_arm64');
  assert.equal(officialCliTarget('linux', 'x64'), 'linux_amd64');

  const validSha = 'a'.repeat(128);
  const ok = parseOfficialCliManifest(
    {
      version: '1.5.20',
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-123/windows-x64/cli_windows_x64.exe',
      sha512: validSha,
    },
    'win32',
    'x64',
  );
  assert.ok(ok);
  assert.equal(ok.version, '1.5.20');
  assert.equal(ok.executableName, 'agy.exe');

  // 非官方 URL 必须拒绝
  const evil = parseOfficialCliManifest({
    version: '1.5.20',
    url: 'https://evil.example.com/agy.exe',
    sha512: validSha,
  });
  assert.equal(evil, undefined);
});
