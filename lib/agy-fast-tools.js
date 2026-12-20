/**
 * 向 DSH 注册 agy-fast 的 5 个批量加速工具（严格标准 JSON Schema，兼容所有 DSH 模型）。
 */

function workspaceOf(exec) {
  const candidates = [
    exec?.cwd,
    exec?.workspaceDir,
    exec?.agent?.cwd,
    exec?.agent?.workspaceDir,
    exec?.agent?.session?.header?.cwd,
    exec?.session?.header?.cwd,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return process.cwd();
}

const STANDARD_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    output: { type: 'string' },
    is_error: { type: 'boolean' },
  },
  required: ['output', 'is_error'],
};

const renderOutput = (_args, value) => [{ type: 'text', text: value.output }];

/**
 * @param {any} ctx
 * @param {import('./agy-fast-bridge.js').AgyFastBridge} bridge
 */
export function registerAgyFastTools(ctx, bridge) {
  const wrapExec = (mcpToolName) => async (args, exec) => {
    const cwd = typeof args?.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : workspaceOf(exec);
    const result = await bridge.callTool(
      mcpToolName,
      { toolSummary: `DSH ${mcpToolName}`, ...args, cwd },
      { signal: exec?.signal },
    );
    return { output: result.text, is_error: result.isError };
  };

  ctx.tools.register({
    name: 'agy_fast_batch_search',
    description:
      '搜索≤20：symbol 定义优先，related 关联，enclosing 展开，git 只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string' },
        maxChars: { type: 'number', description: '500–8800' },
        queries: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              type: { type: 'string', enum: ['text', 'regex', 'glob', 'fuzzy', 'git', 'symbol', 'related'] },
              pattern: { type: 'string' },
              path: { type: 'string' },
              glob: { type: 'string' },
              fileType: { type: 'string' },
              multiline: { type: 'boolean' },
              enclosing: { type: 'boolean' },
              outputMode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] },
              sortBy: { type: 'string', enum: ['path', 'mtime'] },
              caseSensitive: { type: 'boolean' },
              contextLines: { type: 'number' },
              maxResults: { type: 'number' },
            },
            required: ['type', 'pattern'],
          },
        },
      },
      required: ['queries'],
    },
    output: { schema: STANDARD_OUTPUT_SCHEMA, render: renderOutput },
    execute: wrapExec('batch_search'),
  });

  ctx.tools.register({
    name: 'agy_fast_apply_edits',
    description:
      '每文件选 hunks 或 create；verify 写后验证。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string' },
        dryRun: { type: 'boolean', description: '预演不写' },
        bestEffort: { type: 'boolean', description: '允许部分成功' },
        diff: { type: 'boolean', description: '上下文差异' },
        verify: { type: 'string', description: '命令' },
        verifyTimeoutSec: { type: 'number' },
        maxVerifyChars: { type: 'number' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string' },
              create: { type: 'string' },
              overwrite: { type: 'boolean' },
              hunks: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    target: { type: 'string' },
                    replacement: { type: 'string' },
                    startLine: { type: 'number' },
                    endLine: { type: 'number' },
                    replaceAll: { type: 'boolean' },
                  },
                  required: ['target', 'replacement'],
                },
              },
            },
            required: ['path'],
          },
        },
      },
      required: ['edits'],
    },
    output: { schema: STANDARD_OUTPUT_SCHEMA, render: renderOutput },
    execute: wrapExec('apply_edits'),
  });

  ctx.tools.register({
    name: 'agy_fast_quick_outline',
    description:
      '文件大纲 ≤40 个，skeleton 看签名。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string' },
        maxChars: { type: 'number' },
        mode: { type: 'string', enum: ['outline', 'skeleton'] },
        paths: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      required: ['paths'],
    },
    output: { schema: STANDARD_OUTPUT_SCHEMA, render: renderOutput },
    execute: wrapExec('quick_outline'),
  });

  ctx.tools.register({
    name: 'agy_fast_read_slices',
    description:
      '已知符号只用 symbols：["a.ts::fn,Cls.m","b.ts::fn"]。指定行号用 lineRanges 如 a.ts:3-6；需周边才混用，勿重叠。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string' },
        maxChars: { type: 'number' },
        symbols: { type: 'array', items: { type: 'string' } },
        outlines: { type: 'array', items: { type: 'string' } },
        lineRanges: { type: 'array', items: { type: 'string' } },
        slices: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string' },
              ranges: {
                type: 'array',
                items: {
                  type: 'array',
                  items: { type: 'number' },
                },
              },
            },
            required: ['path', 'ranges'],
          },
        },
      },
      required: [],
    },
    output: { schema: STANDARD_OUTPUT_SCHEMA, render: renderOutput },
    execute: wrapExec('read_slices'),
  });

  ctx.tools.register({
    name: 'agy_fast_run_checks',
    description:
      '非交互检查≤12，默认 compact、CI=1；failFast 失败即停。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string' },
        failFast: { type: 'boolean' },
        concurrency: { type: 'number', description: '1–8，默认 4' },
        outputMode: { type: 'string', enum: ['compact', 'full'] },
        timeoutSec: { type: 'number', description: '每条超时秒数' },
        maxChars: { type: 'number' },
        commands: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              command: { type: 'string' },
              cwd: { type: 'string' },
              timeoutSec: { type: 'number' },
            },
            required: ['command'],
          },
        },
      },
      required: ['commands'],
    },
    output: { schema: STANDARD_OUTPUT_SCHEMA, render: renderOutput },
    execute: wrapExec('run_checks'),
  });
}

export const AGY_FAST_ROUTING_PROMPT = [
  'agy-fast：独立同类合批，依赖/写冲突串行，遵守审批。cwd 默认工作区。',
  '已知文件和函数/类名：agy_fast_read_slices 合批只传 symbols，不猜行号。未命中或截断仅补缺口。',
  '定位 agy_fast_batch_search（≤20）/agy_fast_quick_outline；编辑 agy_fast_apply_edits；检查 agy_fast_run_checks。',
].join('\n');
