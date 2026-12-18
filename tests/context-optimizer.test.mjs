import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { stableHash, ToolCallStreamParser } from '../lib/tool-bridge.js';
import { buildIncrementalPrompt, buildConversationPrompt, prepareToolSnapshot, formatToolsForBridge, computeMessageHash } from '../lib/tool-bridge.js';
import { UsageJournal } from '../lib/services/llm/usage-journal.js';

const grep = {
  name: 'grep',
  description: 'Search file contents with a ripgrep regular expression. Returns matching lines with line numbers, grouped by file. Returns up to 250 matches; a larger result reports where the complete match list was saved.',
  parameters: { type: 'object', properties: {
    pattern: { type: 'string', description: 'Regular expression to search for (ripgrep syntax).' },
    path: { type: 'string', description: 'File or directory to search. Defaults to the session workspace; a relative path resolves against it.' },
    include: { type: 'string', description: 'One glob filter for which files to search (e.g. "*.ts", "*.{js,jsx}"). Not a list; negation is not supported.' },
  }, required: ['pattern'] },
};

test('上下文轻量：未知说明跨过 180 字符，保留完整单词、代理对和末尾限制', () => {
  for (const description of ['a'.repeat(179)+'🟢 仅限只读', 'word '.repeat(35)+'permitted after explicit consent.', '说明'.repeat(120)+'不得删除']) {
    const text = formatToolsForBridge([{name:'remote', description,parameters:{type:'object',properties:{}}}]);
    assert.ok(text.endsWith(description));
    assert.ok(text.isWellFormed());
  }
});

test('上下文轻量：匹配同版工具说明，保留完整参数契约，定义变化后自动回退', () => {
  const tool = structuredClone(grep);
  const before = prepareToolSnapshot('',[tool]);
  assert.match(before.toolsText,/250/);
  assert.match(before.toolsText,/ripgrep/i);
  assert.match(before.toolsText,/pattern: string/);
  assert.match(before.toolsText,/include\?: string/);
  assert.match(before.toolsText,/no negation/i);
  assert.ok(before.toolsText.length < 420);
  assert.deepEqual(tool,grep);
  const again = prepareToolSnapshot('',[structuredClone(tool)]);
  assert.deepEqual(again,before);
  tool.parameters.properties.include.description += ' Only *.ts.';
  const changed = prepareToolSnapshot('',[tool]);
  assert.notEqual(changed.systemToolsHash,before.systemToolsHash);
  assert.ok(changed.toolsText.includes(tool.description));
  assert.ok(changed.toolsText.includes('Only *.ts.'));
  tool.parameters.properties.pattern.minLength = 4;
  assert.ok(formatToolsForBridge([tool]).includes(JSON.stringify(tool.parameters)));
  assert.deepEqual(prepareToolSnapshot('',[grep]),before);
});

test('上下文轻量：65 个工具不隐藏、不重排、不按用户提问改变指纹，空列表不污染缓存', () => {
  const tools = [grep,...Array.from({length:64},(_,i)=>({name:'t'+i, description:'保留 '+i, parameters:{type:'object',properties:{}}}))];
  const a = prepareToolSnapshot('sys',tools);
  assert.deepEqual(a.allowedToolNames,tools.map(t=>t.name));
  assert.equal(a.toolsText.split('\n').length,65);
  assert.equal(prepareToolSnapshot('',[]).toolsText,'');
  assert.deepEqual(a,prepareToolSnapshot('sys',tools));
  assert.notEqual(a.systemToolsHash,prepareToolSnapshot('sys',tools.toReversed()).systemToolsHash);
});

test('上下文轻量：关闭短版后不复用短版指纹，恢复原说明而非恢复断词', async () => {
  const {execFileSync}=await import('node:child_process');
  const js="import {prepareToolSnapshot} from "+JSON.stringify(new URL('../lib/tool-bridge.js',import.meta.url).href)+
    ";console.log(JSON.stringify(prepareToolSnapshot('',["+JSON.stringify(grep)+"])))";
  const raw = JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',js],
    {env:{...process.env,DSH_ACP_COMPACT_CONTEXT:'0'},encoding:'utf8',windowsHide:true}));
  assert.ok(raw.toolsText.includes(grep.description));
  assert.notEqual(raw.systemToolsHash,prepareToolSnapshot('',[grep]).systemToolsHash);
});

test('上下文轻量：52 个技能保持顺序和完整转义，重复按实际发送计数，更新不错误复用', () => {
  const entries=Array.from({length:52},(_,i)=>({name:'item'+i,description:'中文 <A&B> / when requested '+i}));
  const text='<system-reminder>\n<available_skills>\n'+entries.map((e,i)=>'- '+String.fromCharCode(96)+e.name+String.fromCharCode(96)+': 中文 &lt;A&amp;B&gt; / when requested '+i).join('\n')+'\n</available_skills>\n</system-reminder>';
  const m={role:'user',content:[{type:'text',text}],source:{kind:'skill-catalog',form:'catalog',entries}};
  const freeze=o=>{if(o&&typeof o==='object'){Object.values(o).forEach(freeze);Object.freeze(o)}};
  freeze(m);
  const hash=computeMessageHash(m);
  const metrics={};
  const body=buildConversationPrompt([m,m],undefined,{metrics});
  assert.equal(metrics.skillBytes,Buffer.byteLength(body));
  assert.equal(metrics.skillCount,52);
  assert.equal(body,buildIncrementalPrompt([m]));
  assert.equal(body.match(/&lt;A&amp;B&gt;/g).length,52);
  const other=structuredClone(m);
  other.source.entries[0].description='new';
  assert.notEqual(hash,computeMessageHash(other));
  assert.ok(buildConversationPrompt([other]).includes(text));
  assert.equal(buildConversationPrompt([m]),body);
});

test('上下文轻量：诊断只保留白名单计数，不泄露原文、不重复计费', () => {
  const j=new UsageJournal(),turn=j.begin(),record=turn.start('A','initial');
  const diag={mode:'full',toolBytes:120,skillBytes:500,skillCount:52,toolCount:65,systemBytes:6,textBytes:802,secret:'NEVER'};
  record({inputTokens:10,outputTokens:2,totalTokens:12},4,diag);
  record({totalTokens:77},88,diag);
  diag.toolBytes=1234;
  const row=j.list('A')[0];
  assert.equal(row.context.toolBytes,120);
  assert.equal(row.context.mode,'full');
  assert.doesNotMatch(JSON.stringify(row),/NEVER/);
  assert.equal(turn.take().usage.totalTokens,12);
  assert.deepEqual(j.list('B'),[]);
  j.begin().start('A','repair')({totalTokens:4},0,{mode:'NEVER',toolBytes:-1});
  assert.equal(j.list('A')[0].context,undefined);
});

// DSH 0.14.1 内置工具的原始公开签名，不包含任何会话内容。
const briefs = JSON.parse(readFileSync(new URL('./dsh-0141-briefs.json', import.meta.url), 'utf8'));
const briefConditions = {
  glob: /\*\*\/sub\/\*\.txt/,
  agent_teams_reassign_task: /assignee="captain"/,
  agent_teams_resume: /non-empty reason/i,
  agent_teams_status: /members: own inbox only/i,
  schedule_edit: /new_once.*different session/i,
  workflow: /stage throws.*item.*null.*skip.*other items continue/i,
};
for (const tool of briefs) {
  test('短说明边界：' + tool.name, () => {
    const raw = structuredClone(tool);
    const snap = prepareToolSnapshot('sys', [tool]);
    assert.match(snap.toolsText, briefConditions[tool.name]);
    assert.notEqual(snap.systemToolsHash, stableHash({systemPrompt:'sys',tools:[tool],contextRevision:'dsh-brief-v1'}));
    assert.deepEqual(tool, raw);
    raw.description += ' Changed upstream.';
    const changed = prepareToolSnapshot('sys', [raw]);
    assert.ok(changed.toolsText.includes(raw.description.replace(/\s+/gu,' ').trim()));
    assert.notEqual(changed.systemToolsHash, snap.systemToolsHash);
  });
}

const globFixture = briefs.find(t => t.name === 'glob');

test('glob 参数：只精简已核对的 schema，保留深度语义、参数和回退', () => {
  const tool = structuredClone(globFixture);
  const snap = prepareToolSnapshot('', [tool]);
  assert.match(snap.toolsText, /no leading \//i);
  assert.match(snap.toolsText, /basename at any depth/i);
  assert.match(snap.toolsText, /\*\*\/sub\/\*\.txt/);
  assert.match(snap.toolsText, /path\?: string/);
  assert.equal(snap.briefGlob, true);
  tool.parameters.properties.pattern.description += ' Custom match.';
  const changed = prepareToolSnapshot('', [tool]);
  assert.equal(changed.briefGlob, false);
  assert.match(changed.toolsText, /Custom match/);
  assert.notEqual(changed.systemToolsHash, snap.systemToolsHash);
});

test('恢复提示：仅使用有效工具名，拒绝文本混入，大清单限长', async () => {
  const { buildResumeToolHint } = await import('../lib/tool-bridge.js');
  assert.equal(buildResumeToolHint([], 'test_tag'), '');
  assert.equal(buildResumeToolHint(['x\ninjected', '<tag>'], 'test_tag'), '');
  const hint = buildResumeToolHint(['glob', 'x\ninjected', ...Array.from({ length: 500 }, (_, i) => 'tool_' + i)], 'test_tag', true);
  assert.ok(Buffer.byteLength(hint) <= 2048);
  assert.match(hint, /glob.*pattern/);
  assert.doesNotMatch(hint, /injected/);
  assert.match(hint, /<test_tag>.*<\/test_tag>/);
});

test('glob 参数：根目录和同名子目录须核对父路径，不能把递归示例当作唯一目录', () => {
  const snap = prepareToolSnapshot('', [globFixture]);
  assert.match(snap.toolsText, /check exact parent.*root/i);
  assert.match(snap.toolsText, /same name|names repeat/i);
  assert.doesNotMatch(snap.toolsText, /(?:^|\s)sub\/\*\.txt/);
  assert.equal(snap.toolsText.match(/\*\*\/sub\/\*\.txt/g)?.length, 1);
  assert.ok(Buffer.byteLength(snap.toolsText) < 380);
  assert.equal(snap.toolsText.split('**/sub/**/*.txt').length, 2);
  assert.match(snap.toolsText, /recursive/i);
});

test('glob 参数：只刷新采用新版说明的前缀，其他工具及同名自定义定义不受影响', () => {
  const fingerprint = tools => ({ systemPrompt: 'sys', tools, contextRevision: 'dsh-brief-v2' });
  const tools = [grep, globFixture];
  const current = prepareToolSnapshot('sys', tools);
  for (const globRevision of [1, 2]) {
    assert.notEqual(current.systemToolsHash, stableHash({ ...fingerprint(tools), globRevision }));
  }
  assert.deepEqual(prepareToolSnapshot('sys', structuredClone(tools)), current);
  for (const group of [[grep], [{ ...globFixture, description: 'custom glob' }]]) {
    const snap = prepareToolSnapshot('sys', group);
    assert.equal(snap.systemToolsHash, stableHash(fingerprint(group)));
    assert.equal(snap.briefGlob, false);
    assert.ok(!snap.toolsText.includes('**/sub/*.txt'));
  }
});

// 复用桌面实测的参数组合，只验证桥接行为；匹配结果由 DSH 而不是插件决定。
for (const [label, path, pattern] of [
  ['根目录', 'D:/lab', 'note-*.txt'],
  ['目录尾斜杠', 'D:/lab/', 'single/card-*.txt'],
  ['不带尾斜杠', 'D:/lab', 'single/card-*.txt'],
  ['目录直接指定', 'D:/lab/single', 'card-*.txt'],
  ['子目录第一层', 'D:/lab', '**/single/card-*.txt'],
  ['同名目录', 'D:/lab', '**/single/tag-*.txt'],
  ['RC.4 递归空结果模式不改写', 'D:/lab', 'single/**/card-*.txt'],
  ['RC.5 递归对照模式', 'D:/lab', '**/single/**/card-*.txt'],
]) {
  test('glob 参数：流式解析原样保留且只调用一次：' + label, () => {
    const snap = prepareToolSnapshot('', [globFixture]);
    const parser = new ToolCallStreamParser(snap.allowedToolNames, { toolTag: 'glob_test' });
    const args = { path, pattern };
    const input = '<glob_test>' + JSON.stringify({ name: 'glob', arguments: args }) + '</glob_test>';
    const split = input.indexOf('*') + 1;
    const events = [...parser.push(input.slice(0, split)), ...parser.push(input.slice(split)), ...parser.flush()];
    assert.deepEqual(events.map(e => e.type), ['tool-call']);
    assert.equal(events[0].name, 'glob');
    assert.deepEqual(JSON.parse(events[0].arguments), args);
  });
}

test('恢复提示：仅已核对的 glob 有短示例，工具变化和无 glob 不继承', async () => {
  const { buildResumeToolHint } = await import('../lib/tool-bridge.js');
  const hint = tools => {
    const snap = prepareToolSnapshot('', tools);
    return buildResumeToolHint(snap.allowedToolNames, 'glob_test', snap.briefGlob);
  };
  const custom = { ...globFixture, description: 'custom glob' };
  const normal = hint([globFixture]);
  assert.ok(normal.includes('**/sub/*.txt'));
  assert.equal(normal.split('**/sub/**/*.txt').length, 2);
  assert.match(normal, /递归/);
  assert.match(normal, /父路径|父目录|exact parent/);
  assert.ok(Buffer.byteLength(normal) - Buffer.byteLength(hint([custom])) <= 112);
  assert.ok(!hint([grep]).includes('**/sub/'));
  assert.equal(hint([]), '');
  assert.equal(hint([globFixture]), normal);
});
