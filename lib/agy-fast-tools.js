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
      '并行批量搜索（1-20 条查询一次完成）：支持 text、regex、glob、fuzzy 路径匹配和只读 git 命令，显著减少多轮搜索延迟。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: '可选：工作目录绝对路径，默认当前工作区。' },
        maxChars: { type: 'number', description: '可选：最大输出字符数（500-8800）。' },
        queries: {
          type: 'array',
          description: '并行查询列表。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              type: { type: 'string', enum: ['text', 'regex', 'glob', 'fuzzy', 'git'] },
              pattern: { type: 'string' },
              path: { type: 'string' },
              glob: { type: 'string' },
              fileType: { type: 'string' },
              multiline: { type: 'boolean' },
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
      '原子多文件/多 hunk 批量编辑（支持创建/覆盖文件与可选 verify 验证命令），把多次串行文件修改合为一次调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: '可选：工作目录绝对路径，默认当前工作区。' },
        dryRun: { type: 'boolean', description: '仅校验不写入。' },
        bestEffort: { type: 'boolean', description: '多文件时按文件尽最大努力写入。' },
        diff: { type: 'boolean', description: '返回上下文 diff。' },
        verify: { type: 'string', description: '可选：写入后立即执行的验证命令。' },
        verifyTimeoutSec: { type: 'number', description: '可选：verify 命令超时秒数。' },
        maxVerifyChars: { type: 'number', description: '可选：verify 输出最大字符数。' },
        edits: {
          type: 'array',
          description: '文件编辑列表（每个文件使用 hunks 或 create 二选一）。',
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
      '批量提取多个代码/文档文件的符号与章节行号大纲（支持 TS/JS/Py/Go/Rust/Java/MD/JSON/YAML 等），用于大文件精准定位。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: '可选：工作目录绝对路径，默认当前工作区。' },
        maxChars: { type: 'number', description: '可选：最大输出字符数。' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '需要提取大纲的文件路径列表（最多 40 个）。',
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
      '批量提取大纲并按精确行号区间读取多个小切片（lineRanges 格式如 "src/a.js:10-40,80-110"）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: '可选：工作目录绝对路径，默认当前工作区。' },
        maxChars: { type: 'number', description: '可选：最大输出字符数。' },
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
      '并发执行多条非交互式 shell 检查/构建/测试命令（默认 compact 精简输出），把多次串行检查合为一次调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: '可选：工作目录绝对路径，默认当前工作区。' },
        concurrency: { type: 'number', description: '并发度（1-8，默认 4）。' },
        outputMode: { type: 'string', enum: ['compact', 'full'] },
        timeoutSec: { type: 'number', description: '单条命令超时秒数。' },
        maxChars: { type: 'number', description: '可选：最大输出字符数。' },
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
  '已启用 agy-fast 本机批量加速工具（零审核延迟，优先用于复杂多轮开发以将 5-10 轮操作压为 1 轮）：',
  '- `agy_fast_batch_search`：>=2 次代码/正则/glob/git 搜索时合并为 1 次并行查询。',
  '- `agy_fast_quick_outline` / `agy_fast_read_slices`：批量浏览多个大文件结构或同时读取多段源码。',
  '- `agy_fast_apply_edits`：多文件或多处编辑时原子批量写入，可直接传 `verify` 参数一次完成“改代码 + 跑检查/测试”。',
  '- `agy_fast_run_checks`：>=2 条构建、语法检查或测试命令时并发执行并返回精简结果。',
].join('\n');
