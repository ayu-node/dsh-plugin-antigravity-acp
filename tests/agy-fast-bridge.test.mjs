import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

test('035 bundled startup failure shares the local fallback with concurrent callers', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-fast-fallback-'));
  const oldHome = process.env.HOME;
  const oldUserProfile = process.env.USERPROFILE;
  const oldExplicit = process.env.DSH_AGY_FAST_SERVER;
  const local = join(sandbox, '.gemini', 'config', 'plugins', 'agy-fast', 'dist');
  const markerFile = join(sandbox, 'bundled-invoked.txt');
  cpSync(join(ROOT,'package.json'),join(sandbox,'package.json'));
  cpSync(join(ROOT,'lib'),join(sandbox,'lib'),{recursive:true});
  const bundled = join(sandbox,'vendor','agy-fast');
  mkdirSync(bundled,{recursive:true});
  const {AgyFastBridge: FixtureBridge} = await import(pathToFileURL(join(sandbox,'lib','agy-fast-bridge.js')).href);
  const serverUrl = pathToFileURL(join(ROOT,'vendor','agy-fast','mcp-server.mjs')).href;
  mkdirSync(local, { recursive: true });
  writeFileSync(
    join(bundled, 'mcp-server.mjs'),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'invoked'); process.exit(3);`,
  );
  writeFileSync(join(local,'mcp-server.mjs'), "import "+JSON.stringify(serverUrl)+";");
  process.env.HOME = sandbox;
  process.env.USERPROFILE = sandbox;
  delete process.env.DSH_AGY_FAST_SERVER;
  invalidateAgyFastLocateCache();
  const bridge = new FixtureBridge();
  try {
    await Promise.all([bridge.ensureStarted(5000), bridge.ensureStarted(5000)]);
    assert.equal(existsSync(markerFile), true, '应先尝试内置脚本，握手失败再回退');
    assert.equal(bridge.getStatus().source, 'local');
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

test('批量路由：标明独立任务、容量及审批边界，不能承诺免审核或并发冲突操作', async () => {
  const { AGY_FAST_ROUTING_PROMPT: prompt } = await import('../lib/agy-fast-tools.js');
  for(const name of ['batch_search','quick_outline','read_slices','apply_edits','run_checks'])
    assert.ok(prompt.includes('agy_fast_'+name));
  assert.match(prompt,/独立/);
  assert.match(prompt,/20/);
  assert.match(prompt,/依赖.*串行/);
  assert.match(prompt,/审批/);
  assert.doesNotMatch(prompt,/零审核/);
});

function registerForTest(bridge) {
  const specs = new Map();
  registerAgyFastTools({ tools:{ register(spec){ specs.set(spec.name.slice('agy_fast_'.length),spec); } } },bridge);
  return specs;
}

test('035 DSH：五个工具的扩展参数可见，闭合签名与路由总字节受控', async ()=>{
  const {formatToolsForBridge} = await import('../lib/tool-bridge.js');
  const {AGY_FAST_ROUTING_PROMPT} = await import('../lib/agy-fast-tools.js');
  const tools=registerForTest({});
  assert.equal(tools.size,5);
  const fields=name=>tools.get(name).parameters.properties;
  const query=fields('batch_search').queries.items.properties;
  assert.ok(['symbol','related'].every(k=>query.type.enum.includes(k)));
  assert.equal(query.enclosing.type,'boolean');
  assert.equal(fields('read_slices').symbols.items.type,'string');
  assert.deepEqual(fields('quick_outline').mode.enum,['outline','skeleton']);
  assert.equal(fields('run_checks').failFast.type,'boolean');
  const text=formatToolsForBridge([...tools.values()]);
  for(const key of ['symbol','related','enclosing','symbols','skeleton','failFast']) assert.ok(text.includes(key),key);
  assert.ok(Buffer.byteLength(text+'\n'+AGY_FAST_ROUTING_PROMPT)<=3413);
  assert.doesNotMatch(text,/params: \{/);
});

test('035 优先内置，环境变量与手动指定路径仍优先，不启动本机旧版', async t=>{
  const home=mkdtempSync(join(tmpdir(),'fast-choice-'));
  const {HOME,USERPROFILE,DSH_AGY_FAST_SERVER}=process.env;
  const local=join(home,'.gemini','config','plugins','agy-fast','dist');
  mkdirSync(local,{recursive:true});
  const old=join(local,'mcp-server.mjs');
  writeFileSync(old,'process.exit(9)');
  process.env.HOME=process.env.USERPROFILE=home;
  delete process.env.DSH_AGY_FAST_SERVER;
  invalidateAgyFastLocateCache();
  t.after(()=>{
    for(const [k,v] of Object.entries({HOME,USERPROFILE,DSH_AGY_FAST_SERVER})) {
      if(v===undefined) delete process.env[k]; else process.env[k]=v;
    }
    invalidateAgyFastLocateCache();
    rmSync(home,{recursive:true,force:true});
  });
  assert.equal(locateAgyFastServer().source,'bundled');
  process.env.DSH_AGY_FAST_SERVER=old;
  assert.equal(locateAgyFastServer().serverPath,old);
  const chosen=join(ROOT,'vendor','agy-fast','mcp-server.mjs');
  assert.deepEqual(locateAgyFastServer(chosen),{serverPath:chosen,source:'config'});
});

test('035 真实内置 MCP 经 DSH 注册入口查询定义、关联及符号切片，复用同一进程', async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'fast-slice-'));
  const b=new AgyFastBridge();
  t.after(()=>{b.dispose();rmSync(cwd,{recursive:true,force:true})});
  writeFileSync(join(cwd,'palette.ts'),"export function palette(input: string): string {\n  return 'COLOR_X' + input;\n}\nexport function other() {\n  return 'NOT_NEEDED';\n}\n");
  writeFileSync(join(cwd,'palette.test.ts'),"import { palette } from './palette';\nconsole.log(palette('blue'));\n");
  const tools=registerForTest(b);
  const run=async(name,args)=>{
    const data=await tools.get(name).execute(args,{cwd});
    assert.equal(data.is_error,false,data.output);
    return data.output;
  };
  await Promise.all([b.ensureStarted(),b.ensureStarted()]);
  const proc=b.child;
  assert.equal(b.getStatus().version,'0.3.5');
  const res=await run('batch_search',{queries:[{type:'symbol',pattern:'palette',enclosing:true},{type:'related',pattern:'palette.ts'}]});
  assert.match(res,/definitions[\s\S]*COLOR_X/);
  assert.match(res,/related[\s\S]*palette\.test\.ts/);
  const outline=await run('quick_outline',{paths:['palette.ts'],mode:'skeleton'});
  assert.match(outline,/Skeleton:[\s\S]*palette\(/);
  assert.doesNotMatch(outline,/COLOR_X/);
  const body=await run('read_slices',{symbols:['palette.ts::palette']});
  assert.match(body,/COLOR_X/);
  assert.doesNotMatch(body,/NOT_NEEDED/);
  assert.equal(b.child,proc);
  assert.equal(b.getStatus().callCount,3);
  b.stop();
  assert.equal(b.getStatus().version,'');
});

test('035 真实 failFast 遇失败停止排队，不把检查失败当作 RPC 失败',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'fast-check-'));
  const b=new AgyFastBridge();
  t.after(()=>{b.dispose();rmSync(cwd,{recursive:true,force:true})});
  const {output,is_error}=await registerForTest(b).get('run_checks').execute({
    commands:[{command:'node -e "process.exit(1)"'},{command:'node -p 562342'}],concurrency:1,failFast:true
  },{cwd});
  assert.equal(is_error,false);
  assert.match(output,/1 failed, 1 skipped \(failFast\)/);
});

test('035 显式旧引擎拒绝不支持的新语义，普通参数继续执行，不私自重试',async ()=>{
  const b=new AgyFastBridge();
  b.ensureStarted=async()=>{};
  b.serverInfo={version:'0.3.4'};
  let calls=0;
  b._request=async()=>{calls++;return {content:[{type:'text',text:'ok'}]}};
  for(const [name,args] of [['run_checks',{failFast:true}],['batch_search',{queries:[{type:'related'}]}],
    ['read_slices',{symbols:['x::y']}],['quick_outline',{mode:'skeleton'}]]) {
    const reply=await b.callTool(name,args);
    assert.equal(reply.isError,true);
    assert.match(reply.text,/0\.3\.5/);
  }
  assert.equal(calls,0);
  assert.equal((await b.callTool('quick_outline',{paths:['x']})).text,'ok');
  assert.equal(calls,1);
});

test('精准读取：实际系统段和工具签名引导只读符号、按需取上下文、截断仅补缺口',async t=>{
  const {agyFastFeature}=await import('../lib/features/agy-fast/index.js');
  const {formatToolsForBridge}=await import('../lib/tool-bridge.js');
  let bridge, section;
  const tools=[];
  const close=agyFastFeature.setup({
    get(){return {getSettings:()=>({agyFastEnabled:false})}},
    register(_,instance){bridge=instance;return instance},
    scheduleMicrotask(){assert.fail('disabled prewarm')},
  },{inject([name],register){
    register({[name]:name==='tools'?{register:tool=>tools.push(tool)}:{section:s=>{section=s}}});
  }});
  t.after(close);
  assert.equal(section.text(),'');
  bridge.setEnabled(true);
  const prompt=section.text(), signature=formatToolsForBridge(tools);
  const read=signature.split('\n').find(s=>s.startsWith('- agy_fast_read_slices('));
  assert.match(prompt,/已知.*函数.*agy_fast_read_slices.*只传 symbols/);
  assert.match(prompt,/截断.*仅补/);
  assert.match(read,/symbols.*::/);
  assert.match(read,/行号.*lineRanges/);
  assert.match(read,/周边|上下文/);
  assert.ok(Buffer.byteLength(signature+'\n'+prompt)<=2307,'五个工具与引导总字节不能超过升级前');
  assert.equal(section.text(),prompt);
  bridge.setEnabled(false);
  assert.equal(section.text(),'');
});

test('精准读取：显式混合上下文、同名多文件、行号与大纲按原意透传，不静默删参数',async()=>{
  const seen=[];
  const read=registerForTest({async callTool(name,args,opts){seen.push({name,args,opts});return {isError:false,text:'ok'}}}).get('read_slices');
  const signal=new AbortController().signal;
  for(const args of [
    {symbols:['red.ts::shadeCode','blue.ts::shadeCode']},
    {symbols:['red.ts::shadeCode'],lineRanges:['red.ts:1-4','red.ts:48-54']},
    {symbols:['blue.ts::shadeCode'],slices:[{path:'green.ts',ranges:[[1,5]]}],outlines:['more.ts']},
    {lineRanges:['red.ts:49-53','green.ts:67-71'],maxChars:2000},
    {slices:[{path:'tone.ts',ranges:[[1,3],[6,8]]}]},
  ]){
    const before=structuredClone(args);
    assert.deepEqual(await read.execute(args,{cwd:ROOT,signal}),{output:'ok',is_error:false});
    assert.deepEqual(seen.pop(),{name:'read_slices',args:{toolSummary:'DSH read_slices',...before,cwd:ROOT},opts:{signal}});
    assert.deepEqual(args,before);
    assert.equal(seen.length,0);
  }
});

test('精准读取：真实引擎三文件同名函数一次命中，避免宽读截断，保留指定周边',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'symbol-batch-'));
  const b=new AgyFastBridge({serverPath:join(ROOT,'vendor','agy-fast','mcp-server.mjs')});
  t.after(()=>{b.dispose();rmSync(cwd,{recursive:true,force:true})});
  const files=['alpha','beta','gamma'];
  for(const id of files){
    const noise=Array.from({length:90},(_,i)=>'// filler '+i+' '+'.'.repeat(60));
    writeFileSync(join(cwd,id+'.ts'),['// CONTEXT_'+id,...noise,'export function hue() {','  return "TARGET_'+id+'";','}'].join('\n'));
  }
  const read=registerForTest(b).get('read_slices');
  const exact=await read.execute({symbols:files.map(id=>id+'.ts::hue')},{cwd});
  assert.equal(b.getStatus().callCount,1);
  assert.equal(exact.is_error,false);
  for(const id of files)assert.equal(exact.output.split('TARGET_'+id).length,2);
  assert.doesNotMatch(exact.output,/truncated|CONTEXT_/);
  const wide=await read.execute({lineRanges:files.map(id=>id+'.ts:1-200')},{cwd});
  assert.match(wide.output,/truncated/);
  assert.ok(Buffer.byteLength(exact.output)<Buffer.byteLength(wide.output));
  const mixed=await read.execute({symbols:['alpha.ts::hue'],lineRanges:['alpha.ts:1-1']},{cwd});
  assert.match(mixed.output,/CONTEXT_alpha/);
  assert.match(mixed.output,/TARGET_alpha/);
  const range=await read.execute({lineRanges:['gamma.ts:93-93']},{cwd});
  assert.match(range.output,/TARGET_gamma/);
  assert.doesNotMatch(range.output,/CONTEXT_|export function/);
});

test('精准读取：缺失符号、截断和中止不自动扩大范围或擅自重试',async()=>{
  for(const [text,isError] of [['symbol not found',true],['... [truncated: showed 10 of 40 chars]',false]]){
    let calls=0;
    const read=registerForTest({async callTool(){calls++;return {isError,text}}}).get('read_slices');
    assert.deepEqual(await read.execute({symbols:['a.ts::unknown']},{cwd:ROOT}),{output:text,is_error:isError});
    assert.equal(calls,1);
  }
  const b=new AgyFastBridge();
  const read=registerForTest(b).get('read_slices');
  await assert.rejects(read.execute({symbols:['a.ts::fn']},{cwd:ROOT,signal:AbortSignal.abort()}),{name:'AbortError'});
  assert.equal(b.getStatus().callCount,0);
  assert.equal(b.getStatus().running,false);
});
