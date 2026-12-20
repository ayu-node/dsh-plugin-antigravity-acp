import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const rows = [
  { group: 'gemini', period: 'fiveHours', remaining: 0 },
  { group: 'gemini', period: 'week', remaining: 26 },
  { group: 'claudeGpt', period: 'fiveHours', remaining: 45 },
  { group: 'claudeGpt', period: 'week', remaining: 100 },
];

// 只运行首次挂载效果，从模拟 API 加载快照，不依赖组件内部的状态序号。
async function mount(slot) {
  const state = [], effects = [], slots = new Map();
  let cursor, bundle, mounting = true;
  const React = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: fn => fn,
    useRef: current => ({ current }),
    useEffect(fn) { if (mounting) effects.push(fn); },
    useState(initial) {
      const i = cursor++;
      if (mounting) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value; }];
    },
  };
  const quota = { rows, updatedAt: new Date().toISOString() };
  const responses = {
    '/api/antigravity-acp/status': { activeAccountId: 'demo', auth: { authenticated: true }, quota, quotaRefreshing: false },
    '/api/antigravity-acp/usage': { accountId: 'demo', authenticated: true, quota },
  };
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { innerWidth: 1280, innerHeight: 800, __ModuleLoader__: { load(spec) { bundle = spec; } } },
    fetch: async path => ({ ok: path in responses, json: async () => responses[path] }),
    setInterval() {}, clearInterval() {},
  });
  bundle.factory(name => name === 'react' ? React : undefined).apply({
    effect() {},
    slots: {
      inject(_name, register) { register(); },
      register(spec, component) { slots.set(spec.name, component); },
    },
  });
  const render = () => {
    cursor = 0;
    return slots.get(slot)({
      useProjection: key => key === 'modelSelection' ? { provider: 'antigravity-acp', model: 'gemini' } : undefined,
    });
  };
  render();
  mounting = false;
  for (const effect of effects) effect();
  await setImmediate();
  return render;
}

function walk(node) {
  return [node, ...(node?.children ?? []).flat(Infinity).flatMap(walk)];
}

test('发布客户端：设置页与底部弹窗的 8 条剩余额度按入口、模型组和周期区分且数值匹配', async () => {
  const settings = await mount('settings.section');
  const dock = await mount('conversation.composer.dock');
  const button = walk(dock()).find(node => node?.type === 'button');
  button.props.ref.current = { getBoundingClientRect: () => ({ left: 350, top: 650 }) };
  button.props.onClick();
  const dialog = walk(dock()).find(node => node?.props?.role === 'dialog');
  assert.equal(dialog?.props['aria-label'], 'Antigravity 额度用量');

  const names = [];
  for (const [surface, root] of [['设置页', settings()], ['底部弹窗', dialog]]) {
    const bars = walk(root).filter(node => node?.props?.role === 'progressbar');
    assert.equal(bars.length, 4, surface);
    for (const [i, { props }] of bars.entries()) {
      assert.deepEqual([props['aria-valuemin'], props['aria-valuenow'], props['aria-valuemax']], [0, rows[i].remaining, 100]);
      names.push(props['aria-label']);
    }
  }
  assert.deepEqual(names, ['设置页', '底部弹窗'].flatMap(surface => [
    `Gemini · 5 小时剩余额度（${surface}）`,
    `Gemini · 每周剩余额度（${surface}）`,
    `Claude / GPT · 5 小时剩余额度（${surface}）`,
    `Claude / GPT · 每周剩余额度（${surface}）`,
  ]));
  assert.equal(new Set(names).size, 8);
});
