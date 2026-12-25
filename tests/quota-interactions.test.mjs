import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const walk = node => [node, ...(node?.children ?? []).flat(Infinity).flatMap(walk)];
const text = node => walk(node).filter(x => typeof x === 'string').join('');
const bars = node => walk(node).filter(x => x?.props?.role === 'progressbar');
const alerts = node => walk(node).filter(x => x?.props?.role === 'alert').map(text).join('');

// 两个入口共用同一个发布包及缓存；只模拟挂载和显式重绘，不运行轮询。
async function mount(height = 800, top = height - 46, fast, setup = {}) {
  const slots = new Map(), effects = [], requests = [];
  const api = { id: 'A', fail: '', disabled: false, requests, fast, setup };
  const tokens = { A: 11, B: 22 };
  // 在响应已经生成、还未交付给组件时暂停一次，模拟乱序到达。
  let hold;
  api.pause = route => {
    const { promise, resolve } = Promise.withResolvers();
    hold = { route, promise };
    return () => {
      assert.equal(hold, undefined, '预定请求应已发出：' + route);
      resolve();
    };
  };
  const stamp = Date.now() - 10000;
  let spec, hooks, cursor, mounting = true, seq = 0;
  const React = {
    Fragment: 'fragment',
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useCallback: fn => fn,
    useEffect(fn) { if (mounting) effects.push(fn); },
    useRef(current) { return hooks[cursor++] ??= { current }; },
    useState(initial) {
      const state = hooks, i = cursor++;
      if (mounting) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
  };
  async function fetch(path, options) {
    const route = path.replace('/api/antigravity-acp/', '');
    requests.push(route);
    const reply = async response => {
      if (hold?.route === route) {
        const { promise } = hold;
        hold = undefined;
        await promise;
      }
      return response;
    };
    if (route === api.fail) return reply({ ok: false, status: 500, json: async () => ({ error: '合成失败' }) });
    if (route === 'accounts/switch') api.id = JSON.parse(options.body).accountId;
    const id = api.id;
    const quota = {
      updatedAt: new Date(stamp + ++seq).toISOString(),
      rows: [
        { group: 'gemini', period: 'fiveHours', remaining: id === 'A' ? 0 : 9, disabled: api.disabled },
        { group: 'gemini', period: 'week', remaining: id === 'A' ? 50 : 10 },
      ],
    };
    if (route === 'usage/reset') tokens[id] = 0;
    const count = { requests: tokens[id] ? 1 : 0, totalTokens: tokens[id] };
    const usage = api.usage ?? { today: count, total: count };
    const accounts = ['A', 'B'].map(key => ({ id: key, label: 'Demo-' + key }));
    const base = { quota, quotaRefreshing: false, usage, agyFast: api.fast };
    let data;
    if (route === 'usage') {
      data = { ...base, recentUsage: api.rows ?? (tokens[id] ? [
          { ...api.details, purpose: api.purpose, turn: 5, attempt: 1, at: stamp, tokens: tokens[id] + 100, kind: 'initial', status: 'failed' },
        ] : []), authenticated: true, accountId: id, accountLabel: 'Demo-' + id,
        accounts: accounts.map(a => ({ ...a, isActive: a.id === id, authenticated: true })) };
    } else if (route === 'accounts/switch' || route === 'status' || route === 'refresh') {
      data = { ...base, activeAccountId: id, accounts, auth: { authenticated: true }, cli: { available: true, compatible: true }, runtime: { nodeVersion: '24.18.0' }, models: [], ...api.setup };
    } else if (route === 'cli/install/progress') {
      assert.equal(options.method, 'GET', '恢复提醒只读已有进度，不触发安装或 CLI 查询');
      data = { ok: true, progress: { phase: 'idle', running: false } };
    } else if (route.startsWith('quota')) data = { quota, accountId: id };
    else if (route === 'usage/reset') data = api.legacy ? { ok: true } : { ok: true, usage };
    else throw Error('unexpected route: ' + route);
    return reply({ ok: true, json: async () => data });
  }
  runInNewContext(client, {
    window: { innerWidth: 1280, innerHeight: height, __ModuleLoader__: { load(value) { spec = value; } } },
    fetch, setInterval() {}, clearInterval() {},
  });
  spec.factory(name => name === 'react' ? React : undefined).apply({
    effect() {},
    slots: { inject(_slot, fn) { fn(); }, register(s, fn) { slots.set(s.name, fn); } },
  });
  function surface(name) {
    const state = [];
    return () => {
      hooks = state;
      cursor = 0;
      return slots.get(name)({ useProjection: key => key === 'modelSelection'
        ? api.selection ?? { provider: 'antigravity-acp', model: 'gemini' } : undefined });
    };
  }
  api.panel = surface('settings.section');
  api.dock = surface('conversation.composer.dock');
  api.panel();
  api.dock();
  mounting = false;
  for (const effect of effects) effect();
  await flush();
  api.click = async (label, render = api.dock) => {
    const button = walk(render()).find(x => x?.tag === 'button' &&
      (label === '打开' ? x.props.ref : text(x) === label || x.props.title === label));
    assert(button && !button.props.disabled, label);
    if (button.props.ref) button.props.ref.current = { getBoundingClientRect: () => ({ left: 350, top, bottom: top + 24 }) };
    await button.props.onClick();
    await flush();
  };
  await api.click('打开');
  return api;
}

test('用量同步发现后台切号时，设置页不能将新额度挂在旧账号下', async () => {
  const ui = await mount();
  ui.id = 'B';
  await ui.click('刷新');
  assert.match(text(ui.panel()), /Demo-B（Google 官方登录）/u);
  assert.deepEqual(bars(ui.panel()).map(x => x.props['aria-valuenow']), [9, 10]);
});

const switchB = '点击切换到「Demo-B」';
const switchA = '点击切换到「Demo-A」';

test('最近明细只显示当前账号；切号、清零后不保留上个账号的明细', async () => {
  const ui = await mount();
  assert.match(text(ui.dock()), /最近用量明细.*调用 #5.*尝试 1.*失败111 tok/u);
  await ui.click(switchB);
  await ui.click('刷新');
  assert.doesNotMatch(text(ui.dock()), /111 tok/u);
  assert.match(text(ui.dock()), /失败122 tok/u);
  await ui.click('清零本地统计');
  assert.doesNotMatch(text(ui.dock()), /最近用量明细|122 tok/u);
});

test('设置页刷新失败迟到，快捷切出再切回后不显示过时错误', async () => {
  const ui = await mount();
  const release = ui.pause('quota?force=1');
  ui.fail = 'quota?force=1';
  const pending = ui.click('刷新额度', ui.panel);
  await flush();
  ui.fail = '';
  await ui.click(switchB);
  await ui.click(switchA);
  release();
  await pending;
  await flush();
  assert.equal(alerts(ui.panel()), '');
  await ui.click('刷新额度', ui.panel);
});

test('按钮靠近视口上边缘时弹窗向下展开', async () => {
  const ui = await mount(650, 80);
  const { style } = walk(ui.dock()).find(x => x?.props?.role === 'dialog').props;
  assert.equal(style.top, 112);
  assert.equal(style.bottom, undefined);
  assert.equal(style.maxHeight, 526);
});

test('清零回执立即生效，不等后续用量读取完成', async () => {
  const ui = await mount();
  const release = ui.pause('usage');
  const pending = ui.click('清零本地统计');
  await flush();
  checkReset(ui);
  release();
  await pending;
  checkReset(ui);
});

for (const source of ['快捷切换', '后台切换']) {
  test(source + '更新身份时移除旧成功提示，设置页自身成功提示保留', async () => {
    const ui = await mount();
    await ui.click('切换使用', ui.panel);
    assert.match(text(ui.panel()), /已切换到账号「Demo-B」/u);
    await ui.click('刷新');
    assert.match(text(ui.panel()), /已切换到账号「Demo-B」/u);
    if (source === '快捷切换') await ui.click(switchA);
    else {
      ui.id = 'A';
      await ui.click('刷新');
    }
    assert.match(text(ui.panel()), /Demo-A（Google 官方登录）/u);
    assert.doesNotMatch(text(ui.panel()), /已切换到账号「Demo-B」/u);
    await ui.click('切换使用', ui.panel);
    assert.match(text(ui.panel()), /已切换到账号「Demo-B」/u);
  });
}

function checkReset(ui) {
  assert.match(text(ui.dock()), /\)0 tok/u);
  assert.match(text(ui.panel()), /当前账号用量：今日 0 tok（0 次） · 累计 0 tok/u);
  assert.equal(alerts(ui.dock()), '');
}

for (const mode of ['正常', '后续用量查询失败', '旧版响应不含用量']) {
  test('清零后两个入口同步，其他账号不变：' + mode, async () => {
    const ui = await mount();
    await ui.click(switchB);
    assert.match(text(ui.panel()), /今日 22 tok/u);
    if (mode === '后续用量查询失败') ui.fail = 'usage';
    ui.legacy = mode === '旧版响应不含用量';
    await ui.click('清零本地统计');
    checkReset(ui);
    assert.deepEqual(bars(ui.panel()).map(x => x.props['aria-valuenow']), [9, 10]);
    ui.fail = '';
    await ui.click(switchA);
    assert.match(text(ui.panel()), /今日 11 tok/u);
    await ui.click(switchB);
    checkReset(ui);
  });
}

for (const route of ['usage', 'refresh']) {
  test('清零前的 ' + route + ' 迟到不能恢复旧统计', async () => {
    const ui = await mount();
    const release = ui.pause(route);
    const pending = route === 'usage' ? ui.click('刷新') : ui.click('刷新状态', ui.panel);
    await flush();
    await ui.click('清零本地统计');
    release();
    await pending;
    await flush();
    checkReset(ui);
  });
}

test('切号后迟到的清零成功不能清除新账号统计', async () => {
  const ui = await mount();
  const release = ui.pause('usage/reset');
  const pending = ui.click('清零本地统计');
  await flush();
  await ui.click(switchB);
  release();
  await pending;
  assert.match(text(ui.panel()), /今日 22 tok/u);
  assert.match(text(ui.dock()), /22 tok/u);
});

for (const height of [650, 720]) {
  test('弹窗在 ' + height + 'px 高度下保留边距，错误增加时内容可滚动', async () => {
    const ui = await mount(height);
    for (const [route, button] of [['quota?force=1', '刷新'], ['accounts/switch', switchB], ['usage/reset', '清零本地统计']]) {
      ui.fail = route;
      await ui.click(button);
      const { style } = walk(ui.dock()).find(x => x?.props?.role === 'dialog').props;
      assert.equal(style.overflowY, 'auto');
      assert.equal(style.boxSizing, 'border-box');
      assert.equal(style.bottom, 54);
      assert.equal(style.maxHeight, height - style.bottom - 12);
      if (height === 650) break;
    }
    assert.equal(alerts(ui.dock()).split('合成失败').length - 1, height === 650 ? 1 : 3);
  });
}

for (const [route, button] of [['quota?force=1', '刷新'], ['usage/reset', '清零本地统计']]) {
  test(button + '：A → B → A 后丢弃第一轮迟到的错误，仍允许再次操作', async () => {
    const ui = await mount();
    const release = ui.pause(route);
    ui.fail = route;
    const pending = ui.click(button);
    await flush();
    ui.fail = '';
    await ui.click(switchB);
    await ui.click(switchA);
    assert.equal(alerts(ui.dock()), '');
    release();
    await pending;
    await flush();
    assert.equal(alerts(ui.dock()), '');
    assert.deepEqual(bars(ui.dock()).map(x => x.props['aria-valuenow']), [0, 50]);
    await ui.click(button);
  });
}

for (const from of ['弹窗', '设置页']) {
  test(from + '切换账号：不依赖后续用量查询，两处身份、统计与额度同步', async () => {
    const ui = await mount();
    ui.fail = 'usage';
    if (from === '弹窗') await ui.click(switchB);
    else await ui.click('切换使用', ui.panel);
    assert.equal(ui.id, 'B');
    assert.match(text(ui.panel()), /Demo-B（Google 官方登录）/u);
    assert.match(text(ui.dock()), /Demo-B（当前）/u);
    assert.match(text(ui.dock()), /22 tok/u);
    assert.doesNotMatch(text(ui.dock()), /11 tok|Demo-A（当前）/u);
    for (const render of [ui.dock, ui.panel]) {
      assert.deepEqual(bars(render()).map(x => x.props['aria-valuenow']), [9, 10]);
    }
  });
}

for (const [route, button, message] of [
  ['quota?force=1', '刷新', '刷新额度失败'],
  ['accounts/switch', switchB, '切换账号失败'],
  ['usage/reset', '清零本地统计', '清零本地统计失败'],
]) {
  test(message + '：保留快照、明确报错、重试成功后清除', async () => {
    const ui = await mount();
    ui.fail = route;
    await ui.click(button);
    assert(ui.requests.includes(route));
    assert.deepEqual(bars(ui.dock()).map(x => x.props['aria-valuenow']), [0, 50]);
    assert.equal(alerts(ui.dock()), message + '：合成失败');
    ui.fail = '';
    if (route !== 'quota?force=1') {
      await ui.click('刷新');
      assert(alerts(ui.dock()).includes(message), '刷新不能清除其他操作的错误');
    }
    await ui.click(button);
    assert.equal(alerts(ui.dock()), '');
  });
}

test('额度停用和真实 0% 在两个入口均可区分，重新启用不残留停用文案', async () => {
  const ui = await mount();
  for (const disabled of [false, true, false]) {
    ui.disabled = disabled;
    await ui.click('刷新额度', ui.panel);
    for (const render of [ui.dock, ui.panel]) {
      const { props } = bars(render())[0];
      assert.equal(props['aria-valuenow'], 0);
      assert.match(props['aria-label'], /Gemini · 5 小时剩余额度/u);
      if (disabled) assert.match(props['aria-valuetext'], /停用/u);
      else assert.equal(props['aria-valuetext'], undefined);
    }
  }
});

test('额度明细：区分标题、常规和其他辅助调用，兼容没有用途的旧记录', async () => {
  const ui = await mount();
  assert.match(text(ui.dock()), /来源未标注.*调用 #5.*尝试 1/u);
  for (const [purpose, label] of [['session-title','自动标题'],['conversation','常规对话'],['other','其他辅助']]) {
    ui.purpose = purpose;
    await ui.click('刷新');
    const display = text(ui.dock());
    assert.ok(display.includes(label + ' · 调用 #5 · 尝试 1'));
    assert.equal(display.split('111 tok').length, 2);
  }
});

test('缓存明细：按输入计算读命中、写入与思考不叠加；无输入不虚报命中率，兼容旧数据', async () => {
  const ui = await mount();
  assert.doesNotMatch(text(ui.dock()), /未缓存 10 · 读/);
  ui.purpose='session-title';
  ui.details={inputTokens:10,cacheReadTokens:70,cacheWriteTokens:20,outputTokens:11,reasoningTokens:2,prepareMs:0};
  await ui.click('刷新');
  const display = text(ui.dock());
  assert.match(display,/自动标题.*111 tok.*未缓存 10 · 读 70 · 写 20 · 输出 11（含思考 2） · 读命中 70% · 发送准备 0 ms/u);
  ui.details={inputTokens:0,outputTokens:111};
  await ui.click('刷新');
  assert.match(text(ui.dock()),/未缓存 0 · 读 0 · 写 0 · 输出 111/u);
  assert.doesNotMatch(text(ui.dock()),/读命中 \d|发送准备 0 ms/u);
});

test('035 高级页区分来源，未握手不冒充旧版本',async()=>{
  for (const [source,name,version] of [['bundled','内置',''],['bundled','内置','0.3.5'],['local','本机','0.3.4'],['config','指定路径','0.3.5']]) {
    const ui=await mount(800,754,{available:true,enabled:true,source,version,running:!!version,callCount:0});
    await ui.click('连接与高级',ui.panel);
    const label=text(ui.panel());
    assert.ok(label.includes(name+' · '+(version?'v'+version:'版本待确认')),label.slice(-400));
    if(!version) assert.doesNotMatch(label,/v0\.3\.4/);
  }
});

test('上下文轻量：用量面板区分上下文字节、Token 和增量',async()=>{
  const ui=await mount();
  ui.details={inputTokens:10,outputTokens:1,context:{mode:'full',toolCount:65,toolBytes:39110,skillCount:52,skillBytes:22951,systemBytes:11899,textBytes:76408}};
  await ui.click('刷新');
  assert.match(text(ui.dock()),/上下文诊断.*65.*39,110 B.*52.*22,951 B.*11,899 B/);
  ui.details={inputTokens:20,outputTokens:2,context:{mode:'delta',textBytes:879}};
  await ui.click('刷新');
  assert.match(text(ui.dock()),/上下文诊断.*增量.*879 B/);
  assert.doesNotMatch(text(ui.dock()),/39,110 B/);
});

test('性能分段：首事件与 ACP 文本分开标注，无文本时不冒充零耗时',async()=>{
  const ui=await mount();
  ui.details={context:{mode:'full',textBytes:7,prewarmState:'joined',joinMs:17,firstEventMs:32,promptMs:103}};
  await ui.click('刷新');const display=text(ui.dock());
  assert.match(display,/预热接管.*17 ms.*首事件 32 ms.*请求 103 ms/);
  assert.doesNotMatch(display,/首文本 0 ms/);
});

test('Beta3 用量明细区分未报告、明确零和标题小计，常规请求不计作标题',async()=>{
  const ui=await mount();
  ui.details={inputTokens:100,outputTokens:11,context:{mode:'delta',textBytes:20,sessionSource:'restored',cacheReadMissing:true,resumeAppendBytes:123}};
  await ui.click('刷新');
  const initial=text(ui.dock());
  assert.match(initial,/缓存读取未回报/u);
  assert.match(initial,/会话已预恢复/u);
  assert.match(initial,/恢复追加 123 B/u);
  assert.doesNotMatch(initial,/读命中 0%|标题小计/u);
  ui.purpose='session-title';
  ui.details={inputTokens:100,outputTokens:11,context:{mode:'full',textBytes:400}};
  await ui.click('刷新');
  const updated=text(ui.dock());
  assert.match(updated,/本列表标题小计：1 笔 · 111 Token/u);
  assert.match(updated,/读命中 0%/u);
});


const setupPanel = data => mount(800, 754, undefined, data);
const guide = ui => text(walk(ui.panel()).find(n => n?.props?.['data-testid'] === 'setup-status'));
for (const [name, data, message] of [
  ['空目录', {}, '已登录，暂未加载到可用模型'],
  ['未安装', { cli: { available: false } }, '未检测到官方 CLI'],
  ['版本未知', { cli: { available: true, compatible: false, versionStatus: 'unknown' } }, '无法确认 CLI 版本'],
  ['不兼容', { cli: { available: true, compatible: false, versionStatus: 'unsupported' } }, 'CLI 版本不兼容'],
  ['验证中', { auth: { verificationPending: true } }, '正在验证登录状态'],
  ['授权中', { auth: { inProgress: true } }, '等待浏览器授权'],
  ['未登录', { auth: { authenticated: false }, authRevoked: true }, '尚未登录'],
  ['登录已失效', { auth: { authenticated: false, error: 'invalid_grant' } }, '登录已失效'],
  ['网络异常', { auth: { authenticated: true, error: 'ETIMEDOUT' } }, '模型连接失败'],
  ['限流', { auth: { authenticated: true, error: 'HTTP 429' } }, '请求受限'],
  ['额度不足', { auth: { authenticated: true, error: 'quota exhausted' } }, '额度不足'],
  ['运行时过旧', { runtime: { nodeVersion: '22.14.0' } }, '需要 Node.js 24'],
  ['旧快照', { runtime: undefined, models: [{ id: 'gemini' }] }, 'Node.js 版本未回报'],
]) {
  test('首次使用：账号与模型页一致 / ' + name, async () => {
    const ui = await setupPanel(data);
    const before = guide(ui);
    assert.ok(before.includes(message), before);
    assert.doesNotMatch(text(ui.panel()), /已就绪：共加载 0/);
    await ui.click(data.models ? '模型 (1)' : '模型', ui.panel);
    assert.equal(guide(ui), before);
    if (name === '空目录') assert.doesNotMatch(text(ui.panel()), /请先.*登录/);
    assert.ok(ui.requests.every(r => ['status','usage','quota','cli/install/progress'].includes(r)));
    assert.equal(ui.requests.filter(r => r === 'cli/install/progress').length, 1, '挂载仅恢复一次重启提醒');
  });
}
test('刷新模型：空目录不误报更新，手动重试后就绪；可选加速不阻断', async () => {
  const ui = await setupPanel({});
  await ui.click('模型', ui.panel);
  await ui.click('刷新模型列表', ui.panel);
  assert.doesNotMatch(text(ui.panel()), /列表已更新/);
  ui.setup.models = [{ id: 'gemini', name: '合成模型', efforts: [{ id: 'mid', name: '中' }] }];
  ui.selection = { current: { provider: 'antigravity-acp', model: 'gemini', reasoningEffort: 'mid' } };
  await ui.click('刷新模型列表', ui.panel);
  assert.match(guide(ui), /已就绪/);
  assert.match(guide(ui), /合成模型.*思考等级：中/);
  ui.selection = { provider: 'other', model: 'other-id' };
  assert.doesNotMatch(guide(ui), /other-id|合成模型/);
  assert.equal(ui.requests.filter(r => r === 'refresh').length, 2);
});
test('刷新失败后不展示缓存就绪；不把模型连接错误当成登录失败', async () => {
  const ui = await setupPanel({ models: [{ id: 'gemini', name: 'Demo' }] });
  ui.fail = 'refresh';
  await ui.click('刷新模型', ui.panel);
  assert.match(guide(ui), /连接失败.*重试/);
  assert.doesNotMatch(guide(ui), /已就绪|重新登录/);
  ui.fail = '';
  await ui.click('刷新模型列表', ui.panel);
  assert.match(guide(ui), /已就绪/);
});
test('设置入口提供按下状态、输入名称和高级缺报提示', async () => {
  const ui = await setupPanel({});
  const nodes = walk(ui.panel());
  assert.ok(nodes.some(n => n?.props?.['aria-pressed'] === true && text(n) === '账号'));
  assert.ok(nodes.some(n => n?.tag === 'input' && n.props['aria-label']?.includes('备注')));
  assert.match(text(ui.panel()), /DSH.*Node.js.*CLI.*登录.*模型.*agy-fast.*可选/);
  await ui.click('连接与高级', ui.panel);
  assert.match(text(ui.panel()), /本机会话命中：未回报/);
  assert.doesNotMatch(text(ui.panel()), /undefined|NaN/);
});
test('模型刷新迟到不得覆盖底栏已切换的账号', async () => {
  const ui = await setupPanel({});
  const release = ui.pause('refresh');
  const pending = ui.click('刷新模型列表', ui.panel);
  await flush();
  await ui.click(switchB);
  release(); await pending;
  assert.match(text(ui.panel()), /Demo-B（Google 官方登录）/);
});

test('旧账号刷新错误迟到不覆盖新账号，清零后高级明细也为空', async () => {
  const ui = await setupPanel({ recentUsage: [{ turn: 33, attempt: 1, at: 0, tokens: 99, kind: 'initial', status: 'success' }] });
  const release = ui.pause('refresh');
  ui.fail = 'refresh';
  const pending = ui.click('刷新模型列表', ui.panel);
  await flush(); ui.fail = '';
  await ui.click(switchB);
  release(); await pending;
  assert.equal(alerts(ui.panel()), '');
  await ui.click('连接与高级', ui.panel);
  assert.match(text(ui.panel()), /调用 #33/);
  await ui.click('清零本地统计');
  assert.doesNotMatch(text(ui.panel()), /调用 #33/);
});

test('Beta9: distinguish direct, joined, fallback, previous and zero-duration recovery', async () => {
  const ui = await mount();
  for (const [fields, expected] of [
    [{ resumeDirectMs: 51 }, /会话前台恢复.*恢复等待 51 ms/],
    [{ resumeJoinMs: 51 }, /会话等待预恢复.*恢复等待 51 ms/],
    [{ resumeJoinMs: 20, resumeDirectMs: 31 }, /预恢复转前台.*后台 20 ms.*前台 31 ms.*恢复等待 51 ms/],
    [{}, /会话恢复.*恢复等待 51 ms/],
    [{ resumeJoinMs: 0, resumeMs: 0 }, /会话等待预恢复.*恢复等待 0 ms/],
  ]) {
    ui.details = { inputTokens: 10, context: { mode: 'delta', textBytes: 20,
      sessionSource: 'resume', resumeMs: 51, ...fields } };
    await ui.click('刷新');
    assert.match(text(ui.dock()), expected);
  }
});


test('Beta11: idle, context sources, slow stages and missing cache stay distinct', async () => {
  const ui=await mount();
  const base={mode:'delta',textBytes:100,idleMs:18*60000,firstThoughtMs:20,
    runtimeBytes:40,timeBytes:30,userBytes:26,dedupCount:1,dedupBytes:32};
  for (const [fields, expected] of [
    [{firstTextMs:53000,resumeMs:3000,resumeRpcMs:2999},/等待首文本较长/],
    [{firstTextMs:1500,resumeMs:10001},/恢复等待较长/],
    [{liveReturn:1,cacheReadMissing:true},/闲置直连/],
  ]) {
    ui.details={inputTokens:100,outputTokens:1,context:{...base,...fields}};
    await ui.click('刷新');
    const view=text(ui.dock());
    assert.match(view,expected);
    assert.match(view,/闲置 18 分钟/);
    assert.match(view,/首思考 20 ms/);
    assert.match(view,/运行环境 40 B.*时间上下文 30 B.*用户消息 26 B.*去重 1 项 32 B/);
    if (fields.cacheReadMissing) assert.doesNotMatch(view,/缓存零命中/);
    else assert.match(view,/缓存零命中/);
  }
});


test('Beta12: restore provenance and write offsets in details; do not render untrusted text',async()=>{
 const ui=await mount();
 for(const [reason,label] of [['verified_template','原模板校验通过'],['proof_missing','缺少绑定证明'],['exact','原前缀一致'],['private','']]){
   ui.details={context:{mode:'delta',textBytes:100,resumeReason:reason,writeMs:1,writeDoneMs:8,clockBytes:27}};
   await ui.click('刷新');const view=text(ui.dock());
   assert.ok(view.includes(label));assert.match(view,/管道写完 8 ms/);assert.match(view,/时钟更新 27 B/);
   assert.doesNotMatch(view,/private/);
 }
});

const perfRow = (turn, context = {}, more = {}) => ({
  turn, purpose: 'conversation', attempt: 1, kind: 'initial', status: 'success', at: 1,
  prepareMs: 10, tokens: 100, inputTokens: 10, cacheReadTokens: 90,
  context: { mode: 'delta', textBytes: 12, firstTextMs: 10 * turn, ...context }, ...more,
});

test('Beta13: performance window excludes auxiliary, failed, repeated and missing timings', async () => {
  const ui = await mount();
  ui.rows = [
    perfRow(1, { sessionSource:'resume', resumeJoinMs:0, resumeReason:'exact', resumeAppendBytes:900 }, {cacheReadTokens:0}),
    perfRow(2, { sessionSource:'restored', resumeReason:'proof_missing', cacheReadMissing:true }, {cacheReadTokens:0}),
    perfRow(3, {}, {purpose:'session-title'}), perfRow(4, {}, {status:'failed'}),
    perfRow(5, {}, {kind:'repair',attempt:2}), perfRow(6, {firstTextMs:undefined}),
    perfRow(7, {}, {prepareMs:undefined}), perfRow(8, {}, {status:'pending'}),
  ];
  await ui.click('刷新');
  const view = text(ui.dock());
  for (const label of ['首文本 2 次','P50 20 ms','P95 30 ms','等待预恢复均值 20 ms（1 次）',
    '已预恢复均值 30 ms（1 次）','缓存零命中 1/3','恢复追加 1 次','轻量回退 1 次']) assert.ok(view.includes(label), label);
  ui.rows = [perfRow(1,{}, {purpose:'session-title'})];
  await ui.click('刷新');
  assert.doesNotMatch(text(ui.dock()), /P50|预恢复均值/);
});

test('Beta13: zero timing is real, cap at eight, never display raw diagnostic strings', async () => {
  const ui = await mount();
  ui.rows = Array.from({length:9}, (_,i) => perfRow(i+1, {historyState:'matched',
    systemMark:'0123456789ab', toolsMark:'do-not-show', deltaMark:'aabbccddeeff',
    firstTextMs: i === 8 ? 99999 : 0 }, {prepareMs:0}));
  await ui.click('刷新');
  const view = text(ui.dock());
  for (const part of ['首文本 8 次','P50 0 ms','P95 0 ms','历史匹配','系统 0123456789ab','增量 aabbccddeeff']) assert.ok(view.includes(part),part);
  assert.doesNotMatch(view,/do-not-show/);
});

test('Beta13: first request on a new client is not necessarily waiting; exclude direct retry from wait mean', async () => {
  const ui = await mount();
  ui.rows = [
    perfRow(1, {initMs:0, sessionSource:'restored', backgroundResumeMs:3000}),
    perfRow(2, {sessionSource:'resume', resumeJoinMs:1, resumeDirectMs:22}),
    perfRow(5, {sessionSource:'resume', resumeJoinMs:3}),
  ];
  await ui.click('刷新');
  const view = text(ui.dock());
  assert.match(view, /连接首问均值 20 ms（1 次）/);
  assert.match(view, /等待预恢复均值 60 ms（1 次）/);
  assert.match(view, /已预恢复均值 20 ms（1 次）/);
});

test('Beta14: phase groups separate protocol, return and chained call; omit unknown and cancelled', async () => {
  const ui = await mount();
  ui.rows = ['select','result','answer','chain','private-value','select','result','answer'].map((phase,i)=>
    perfRow(i+1, {firstEventMs:4, promptMs:100+i}, {phase,...(i===5?{status:'cancelled'}:i===6?{attempt:2}:i===7?{purpose:'other'}:{})}));
  await ui.click('刷新');
  const view = text(ui.dock());
  for(const label of ['工具发起均值 20 ms（1 次）','回传作答均值 30 ms（1 次）','普通作答均值 40 ms（1 次）',
    '回传再调用均值 50 ms（1 次）','首事件至首文本 6 ms','首文本至完成 90 ms']) assert.ok(view.includes(label),label);
  assert.doesNotMatch(view,/private-value/);
});
test('Beta14: distinguish foreground residual from background; exclude retried joins and reversed clocks', async () => {
  const ui = await mount();
  ui.rows = [
    perfRow(1,{sessionSource:'resume',resumeJoinMs:60,backgroundResumeMs:220,firstEventMs:10,promptMs:10}),
    perfRow(2,{sessionSource:'resume',resumeJoinMs:10,backgroundResumeMs:5,firstEventMs:40,promptMs:11}),
    perfRow(3,{sessionSource:'resume',resumeJoinMs:25,resumeDirectMs:50,backgroundResumeMs:80}),
    perfRow(4,{sessionSource:'restored',backgroundResumeMs:60}),
  ];
  await ui.click('刷新');
  const view = text(ui.dock());
  assert.match(view,/前台等候预恢复 60 ms/);
  assert.match(view,/加入前已执行约 160 ms/);
  assert.match(view,/首事件至首文本 0 ms/);
  assert.doesNotMatch(view,/加入前已执行约 (55|-5) ms|首事件至首文本 -|首文本至完成 -/);
});

const journalMiss = (turn, context = {}, changes = {}) => {
  const row = perfRow(turn, context, { inputTokens: 7, outputTokens: 2, tokens: 9, ...changes });
  // ACP 正常回报 0 时省略读字段；未回报或无效时另有 cacheReadMissing。
  delete row.cacheReadTokens;
  return row;
};

test('RC2: omitted normalized zero plus seven hits counts 1/8, not 0/7', async () => {
  const ui = await mount();
  ui.rows = [journalMiss(1), ...Array.from({ length: 7 }, (_, i) => perfRow(i + 2))];
  await ui.click('刷新');
  const view = text(ui.dock());
  assert.match(view, /缓存零命中 1\/8/);
  assert.match(view, /读命中 0%/);
  assert.match(view, /首文本 8 次/);
});

test('RC2: eight misses include explicit zero, ninth positive is outside the window', async () => {
  const ui = await mount();
  ui.rows = [perfRow(1, {}, {cacheReadTokens: 0}),
    ...Array.from({length: 7}, (_, i) => journalMiss(i + 2)), perfRow(9)];
  await ui.click('刷新');
  assert.match(text(ui.dock()), /缓存零命中 8\/8/);
});

test('RC2: missing flag overrides omitted or numeric fields; invalid values are not misses', async () => {
  const ui = await mount();
  ui.rows = [journalMiss(1, {cacheReadMissing: true}), perfRow(2, {cacheReadMissing: true}),
    ...[null, -1, 0.5, '0', Number.MAX_SAFE_INTEGER + 1].map((v,i) =>
      perfRow(i + 3, {}, {cacheReadTokens:v, outputTokens:2})), perfRow(8)];
  await ui.click('刷新');
  const view = text(ui.dock());
  assert.match(view, /缓存零命中 0\/1/);
  assert.doesNotMatch(view, /读命中 0%/);
  assert.match(view, /缓存读取未回报/);
});

test('RC2: zero input excluded unless cache was actually read; no timing required', async () => {
  const ui = await mount();
  ui.rows = [journalMiss(1, {}, { inputTokens: 0 }), perfRow(2, {}, { inputTokens: 0 }),
    journalMiss(3, { firstTextMs: undefined }), journalMiss(4, {}, {inputTokens:-1})];
  await ui.click('刷新');
  assert.match(text(ui.dock()), /缓存零命中 1\/2/);
  ui.rows = [journalMiss(1, {}, {inputTokens:0}), journalMiss(2,{cacheReadMissing:true})];
  await ui.click('刷新');
  assert.doesNotMatch(text(ui.dock()), /缓存零命中 \d+\//);
});

test('RC2: initial successful conversations only; no backfill past eight rows', async () => {
  const ui = await mount();
  ui.rows = [journalMiss(1), perfRow(2), ...[{purpose:'session-title'}, {status:'failed'},
    {status:'cancelled'}, {attempt:2}, {kind:'repair'}, {status:'pending'}].map((v,i) =>
      journalMiss(i + 3, {}, v)), journalMiss(9)];
  await ui.click('刷新');
  const view = text(ui.dock());
  assert.match(view, /缓存零命中 1\/2/);
  assert.match(view, /首文本 2 次/);
});

test('094b1: daily cache rate is weighted by reported inputs; unknown differs from zero', async () => {
  const ui = await mount();
  const today = {requests:2, inputTokens:200, cacheReadTokens:900, totalTokens:1120};
  for (const [todayCache, expected] of [
    [undefined, '暂无数据'],
    [{requests:0}, '暂无数据'],
    [{requests:1, inputTokens:100, cacheReadTokens:900}, '90%（有效 1/2）'],
    [{requests:2, inputTokens:200, cacheReadTokens:900}, '82%'],
    [{requests:2, inputTokens:100, cacheReadTokens:0}, '0%'],
    [{requests:2, inputTokens:100, cacheReadTokens:700, cacheWriteTokens:200}, '70%'],
    [{requests:2, inputTokens:0, cacheReadTokens:0}, '暂无数据'],
  ]) {
    ui.usage = {today, todayCache, total:today};
    await ui.click('刷新');
    const display = text(ui.dock());
    assert.ok(display.includes('今日请求 / 缓存命中2 次 · '+expected), expected);
  }
});

test('094b3: separate capacity recovery, request wait and event-to-text without double counting',async()=>{
  const ui=await mount();
  ui.details={inputTokens:20,outputTokens:1,context:{mode:'delta',textBytes:30,
    sessionSource:'resume',capacityResume:1,resumeMs:5000,resumeRpcMs:4999,
    firstUpdateMs:1,firstEventMs:6200,firstTextMs:7900,promptMs:8100}};
  await ui.click('刷新');
  const v=text(ui.dock());
  assert.match(v,/容量回访/);
  assert.match(v,/提交至首事件 6,200 ms/);
  assert.match(v,/首事件至首文本 1,700 ms/);
  assert.match(v,/首文本至完成 200 ms/);
});
