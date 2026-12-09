import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultBaseDir } from './agy-binary.js';
import { mapWithConcurrency } from './core/concurrency.js';
import {
  ARCHIVE_ITEM_MIN_CHARS,
  ARCHIVE_KEEP_RECENT_TURNS,
  ARCHIVE_TOTAL_THRESHOLD,
  DEFAULT_TOOL_TAG,
  MAX_TOOL_RESULT_CHARS,
  TOOL_CLOSE_TAG,
  TOOL_OPEN_TAG,
  createSessionToolTag,
  getProcessToolTag,
  rotateProcessToolTag,
  tagPair,
} from './services/llm/tool-bridge/constants.js';
import {
  ToolCallStreamParser,
  parseToolCallPayload,
  partialSuffixMatch,
  repairCommonJsonIssues,
} from './services/llm/tool-bridge/stream-parser.js';

export {
  ARCHIVE_ITEM_MIN_CHARS,
  ARCHIVE_KEEP_RECENT_TURNS,
  ARCHIVE_TOTAL_THRESHOLD,
  DEFAULT_TOOL_TAG,
  MAX_TOOL_RESULT_CHARS,
  TOOL_CLOSE_TAG,
  TOOL_OPEN_TAG,
  ToolCallStreamParser,
  createSessionToolTag,
  getProcessToolTag,
  parseToolCallPayload,
  rotateProcessToolTag,
};

/** 长日志去噪触发门槛（短输出原样保留，不影响调试 ANSI 颜色码本身） */
const DENOISE_MIN_CHARS = 2000;
/** 重建会话时完全一致 tool-result 去重门槛 */
const DEDUPE_MIN_CHARS = 400;
const ARCHIVE_MAX_FILES = 1000;
const ARCHIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/gu;

/**
 * 计算稳定 SHA-256 哈希，用于多轮 ACP Session 增量前缀匹配。
 * @param {any} value
 * @returns {string}
 */
export function stableHash(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value) ?? '';
  } catch {
    serialized = String(value ?? '');
  }
  return createHash('sha256').update(serialized).digest('hex').slice(0, 24);
}

/**
 * 对系统指令中的动态时间戳（如 DSH 注入的 time-context / ISO 时间戳 / 时分秒）做归一化，
 * 仅用于稳定热会话缓存指纹，避免每过 1 分钟触发不必要的 ACP 会话重建（不改变发给模型的原始内容）。
 * @param {string} text
 * @returns {string}
 */
export function normalizeVolatileSystemPrompt(text) {
  return String(text ?? '')
    .replace(
      /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gu,
      '<TIMESTAMP>',
    )
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/gu, '<TIME>');
}

const SYSTEM_TOOLS_HASH_LRU_MAX = 8;
/** @type {Map<string, string>} */
const systemToolsHashLru = new Map();
let lastSysPromptRaw;
let lastSysPromptNorm = '';
let lastToolsSnapshot = null;
let lastToolsSummary = [];
let lastToolsVer = 0;

/**
 * 计算系统指令与工具集合的稳定指纹（变化时触发会话重建）。
 * 启用 8 槽 LRU 缓存，多窗口/多会话并发下避免反复序列化几十 KB Schema，
 * 同时保持输出哈希与旧版 `stableHash({ systemPrompt, tools })` 100% 比特级一致（跨升级不失效热会话）。
 * @param {{ systemPrompt?: string, tools?: any[] }} input
 * @returns {string}
 */
export function computeSystemToolsHash({ systemPrompt = '', tools = [] } = {}) {
  const normSys =
    systemPrompt === lastSysPromptRaw
      ? lastSysPromptNorm
      : ((lastSysPromptRaw = systemPrompt), (lastSysPromptNorm = normalizeVolatileSystemPrompt(systemPrompt)));

  const list = Array.isArray(tools) ? tools : [];
  let toolsUnchanged = lastToolsSnapshot !== null && list.length === lastToolsSnapshot.length;
  if (toolsUnchanged) {
    for (let i = 0; i < list.length; i += 1) {
      if (list[i] !== lastToolsSnapshot[i]) {
        toolsUnchanged = false;
        break;
      }
    }
  }
  if (!toolsUnchanged) {
    lastToolsSummary = list.map((t) => ({
      name: t?.name,
      description: t?.description,
      parameters: t?.parameters ?? t?.inputSchema ?? t?.input_schema,
    }));
    lastToolsSnapshot = list.slice();
    lastToolsVer += 1;
  }

  const cacheKey = `${lastToolsVer}\0${normSys}`;
  const hit = systemToolsHashLru.get(cacheKey);
  if (hit !== undefined) {
    systemToolsHashLru.delete(cacheKey);
    systemToolsHashLru.set(cacheKey, hit);
    return hit;
  }
  const hash = stableHash({
    systemPrompt: normSys,
    tools: lastToolsSummary,
  });
  systemToolsHashLru.set(cacheKey, hash);
  if (systemToolsHashLru.size > SYSTEM_TOOLS_HASH_LRU_MAX) {
    const oldestKey = systemToolsHashLru.keys().next().value;
    systemToolsHashLru.delete(oldestKey);
  }
  return hash;
}

const messageHashCache = new WeakMap();

/**
 * 为单条 DSH message 计算稳定内容指纹（对不可变消息对象启用 WeakMap 缓存，避免长对话每轮重复哈希）。
 * @param {any} message
 * @returns {string}
 */
export function computeMessageHash(message) {
  if (!message || typeof message !== 'object') return stableHash('');
  const cached = messageHashCache.get(message);
  if (cached !== undefined) return cached;
  const imageIds = Array.isArray(message.content)
    ? message.content
        .filter((b) => b?.type === 'image')
        .map((b) => b?.attachment?.id ?? b?.attachment?.sha256 ?? '')
    : [];
  const hash = stableHash({
    role: message.role ?? 'user',
    toolCallId: message.toolCallId ?? undefined,
    name: message.name ?? undefined,
    content: formatMessageForBridge(message),
    ...(imageIds.length > 0 ? { imageIds } : {}),
  });
  messageHashCache.set(message, hash);
  return hash;
}

/**
 * 截取最后一个 assistant 消息之后的最新一轮消息，用于限制图片附件作用域，
 * 避免重建会话时把早已完成的历史旧截图重新附到当前轮次末尾误导模型。
 * @param {any[]} messages
 * @returns {any[]}
 */
export function sliceLatestTurnMessages(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant') {
      return messages.slice(i + 1);
    }
  }
  return messages;
}

/**
 * 提取一组消息中的图片块（供多模态 ACP prompt 透传）。
 * @param {any[]} messages
 * @param {((block: any, signal?: AbortSignal) => Promise<{ data: Uint8Array | Buffer, mimeType: string } | undefined>) | undefined} readImage
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<Array<{ type: 'image', data: string, mimeType: string }>>}
 */
export async function extractAcpImages(messages, readImage, signal) {
  if (!readImage || !Array.isArray(messages) || messages.length === 0) return [];
  const imageBlocks = [];
  for (const msg of messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const block of msg.content) {
      if (block?.type === 'image' && !block.offloaded) {
        imageBlocks.push(block);
      } else if (
        (block?.type === 'tool-result' || block?.type === 'tool_result') &&
        Array.isArray(block.content)
      ) {
        for (const inner of block.content) {
          if (inner?.type === 'image' && !inner.offloaded) {
            imageBlocks.push(inner);
          }
        }
      }
    }
  }
  if (imageBlocks.length === 0) return [];

  // 多图并发读取，保持原顺序；单张读取失败时降级保留文本占位，但显式中止 (AbortError) 必须向外透传
  const loadedList = await Promise.all(
    imageBlocks.map(async (block) => {
      try {
        const loaded = await readImage(block, signal);
        if (loaded?.data && loaded.mimeType) {
          const buf = Buffer.isBuffer(loaded.data) ? loaded.data : Buffer.from(loaded.data);
          return {
            type: 'image',
            data: buf.toString('base64'),
            mimeType: loaded.mimeType,
          };
        }
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          throw err;
        }
        // 单张图片读取失败时降级忽略
      }
      return null;
    }),
  );
  return loadedList.filter(Boolean);
}

/**
 * 为复用中的 ACP Session 构造增量 Prompt（仅包含本轮新增消息/工具结果）。
 * @param {any[]} deltaMessages
 * @returns {string}
 */
export function buildIncrementalPrompt(deltaMessages = [], toolTag = DEFAULT_TOOL_TAG, options = {}) {
  const lines = [];
  const fmtOpts = {
    allowSpill: true,
    asyncSpill: options.asyncSpill === true,
    archiveDir: options.archiveDir,
  };
  for (const msg of deltaMessages) {
    const formatted = formatMessageForBridge(msg, toolTag, fmtOpts);
    if (formatted) lines.push(formatted);
  }
  return lines.join('\n\n') || '请继续。';
}

function shrinkSchema(node, inPropertiesMap = false, active = new WeakSet()) {
  if (!node || typeof node !== 'object') return node;
  if (active.has(node)) return {};
  active.add(node);
  try {
    if (Array.isArray(node)) return node.map((item) => shrinkSchema(item, false, active));
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (!inPropertiesMap) {
        if (k === 'additionalProperties' || k === '$schema' || k === 'title' || k === 'examples' || k === 'example') {
          continue;
        }
        if (k === 'required' && Array.isArray(v) && v.length === 0) continue;
        if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) {
          continue;
        }
      }
      out[k] = shrinkSchema(v, !inPropertiesMap && k === 'properties', active);
    }
    return out;
  } finally {
    active.delete(node);
  }
}

const SIGNATURE_SCHEMA_KEYS = new Set([
  'type', 'properties', 'required', 'items', 'enum', 'description',
  'additionalProperties', '$schema', 'title', 'examples', 'example',
]);

function schemaSignatureType(node, active = new WeakSet()) {
  if (!node || typeof node !== 'object' || Array.isArray(node) || active.has(node)) return null;
  if (Object.keys(node).some((key) => !SIGNATURE_SCHEMA_KEYS.has(key))) return null;
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') return null;
  if (typeof node.description !== 'undefined' && typeof node.description !== 'string') return null;

  active.add(node);
  try {
    let type;
    const isObject = node.type === 'object' || (node.type === undefined && node.properties !== undefined);
    if (Array.isArray(node.enum) && node.enum.length > 0) {
      if (node.enum.some((value) => value === null || !['string', 'number', 'boolean'].includes(typeof value))) return null;
      if (node.properties !== undefined || node.required !== undefined || node.items !== undefined || node.additionalProperties !== undefined) return null;
      if (node.type !== undefined && node.enum.some((value) => typeof value !== node.type && !(node.type === 'integer' && Number.isInteger(value)))) return null;
      type = node.enum.map((value) => JSON.stringify(value)).join(' | ');
    } else if (node.enum !== undefined) {
      return null;
    } else if (isObject) {
      if (!node.properties || typeof node.properties !== 'object' || Array.isArray(node.properties)) return null;
      if (node.required !== undefined && (!Array.isArray(node.required) || node.required.some((name) => typeof name !== 'string' || !Object.hasOwn(node.properties, name)))) return null;
      const required = new Set(node.required ?? []);
      const fields = [];
      for (const [name, child] of Object.entries(node.properties)) {
        const childType = schemaSignatureType(child, active);
        if (childType === null) return null;
        const fieldName = /^[A-Za-z_$][\w$]*$/u.test(name) ? name : JSON.stringify(name);
        fields.push(`${fieldName}${required.has(name) ? '' : '?'}: ${childType}`);
      }
      type = fields.length > 0 ? `{ ${fields.join('; ')} }` : '{}';
      if (node.additionalProperties === false) type += ' /* closed */';
    } else if (node.type === 'array') {
      if (!node.items) return null;
      const itemType = schemaSignatureType(node.items, active);
      if (itemType === null) return null;
      const isUnion = Array.isArray(node.items.enum) && node.items.enum.length > 1;
      type = `${isUnion ? `(${itemType})` : itemType}[]`;
    } else if (node.type === 'integer') {
      type = 'number /* integer */';
    } else if (['string', 'number', 'boolean', 'null'].includes(node.type)) {
      type = node.type;
    } else {
      return null;
    }

    // A schema branch with keywords unrelated to its type needs the JSON fallback.
    if (!isObject && (node.properties !== undefined || node.required !== undefined || node.additionalProperties !== undefined)) return null;
    if (node.type !== 'array' && node.items !== undefined) return null;
    const description = node.description?.replace(/\s+/gu, ' ').trim().replace(/\*\//gu, '* /');
    return description ? `${type} /* ${description} */` : type;
  } finally {
    active.delete(node);
  }
}

let lastFormattedToolsSnapshot = null;
let lastFormattedToolsResult = '';
/** 按单个 tool 对象缓存格式化文本，单个工具引用变更时其余工具 O(1) 命中 */
const formattedToolItemCache = new WeakMap();

function formatSingleToolForBridge(tool) {
  if (tool && typeof tool === 'object') {
    const cached = formattedToolItemCache.get(tool);
    if (cached !== undefined) return cached;
  }
  const rawSchema = tool.parameters ?? tool.inputSchema ?? tool.input_schema ?? {};
  const desc = String(tool.description ?? '').replace(/\s+/gu, ' ').trim().slice(0, 180);
  const buildLegacy = () => {
    const schema = shrinkSchema(rawSchema);
    let compactSchema = '{}';
    try {
      compactSchema = JSON.stringify(schema);
    } catch {
      compactSchema = '{}';
    }
    return `- ${tool.name}: ${desc}\n  params: ${compactSchema}`;
  };
  let formatted;
  if (!/^[A-Za-z0-9_$.:-]+$/u.test(String(tool.name))) {
    formatted = buildLegacy();
  } else {
    const signatureType = schemaSignatureType(rawSchema);
    if (signatureType === null) {
      // Complex schemas retain every constraint, including keywords the old shrinker removed.
      try {
        formatted = `- ${tool.name}: ${desc}\n  params: ${JSON.stringify(rawSchema)}`;
      } catch {
        formatted = buildLegacy();
      }
    } else {
      const signature = `- ${tool.name}(${signatureType}): ${desc}`;
      // 若 rawSchema 显式声明 additionalProperties: false，buildLegacy() 会剥离该字段，此时强制保留签名以防丢失严格契约
      const hasClosedConstraint = rawSchema?.additionalProperties === false;
      if (hasClosedConstraint) {
        formatted = signature;
      } else {
        const legacy = buildLegacy();
        formatted = signature.length < legacy.length ? signature : legacy;
      }
    }
  }
  if (tool && typeof tool === 'object') {
    formattedToolItemCache.set(tool, formatted);
  }
  return formatted;
}

/**
 * 将 DSH 工具定义精简为紧凑说明，既保留完整参数契约又节省输入 Token、加快首字响应。
 * 启用整组单槽缓存 + 单工具 WeakMap 缓存，避免新建多轮会话或局部工具刷新时重复序列化 Schema。
 * @param {any[] | undefined} tools
 * @returns {string}
 */
export function formatToolsForBridge(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  if (lastFormattedToolsSnapshot && lastFormattedToolsSnapshot.length === tools.length) {
    let unchanged = true;
    for (let i = 0; i < tools.length; i += 1) {
      if (tools[i] !== lastFormattedToolsSnapshot[i]) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return lastFormattedToolsResult;
  }
  const items = tools.map(formatSingleToolForBridge);
  const formatted = items.join('\n');
  lastFormattedToolsSnapshot = tools.slice();
  lastFormattedToolsResult = formatted;
  return formatted;
}

function safeJsonStringify(value) {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value ?? '');
  }
}

/**
 * 将单条 DSH message 的 content 块序列化为可读文本（完整保留工具调用与工具结果）。
 * @param {any} message
 * @returns {string}
 */
export function formatMessageForBridge(message, toolTag = DEFAULT_TOOL_TAG, options = {}) {
  if (!message || typeof message !== 'object') return '';
  const { open, close } = tagPair(toolTag);
  const role = String(message.role ?? 'user');
  const content = message.content;

  // 字符串或对象形态的 role='tool' 消息必须先走 extractToolResultText，确保去噪、200K 截断保护与 Spill 归档生效
  if (role === 'tool' && message.toolCallId && !Array.isArray(content)) {
    const body = extractToolResultText(content, options);
    return `[tool_result id="${message.toolCallId}" name="${message.name ?? ''}"]\n${body}`;
  }

  if (typeof content === 'string') {
    return `[${role}]\n${content}`;
  }

  if (!Array.isArray(content)) {
    return `[${role}]\n${String(content ?? '')}`;
  }

  const parts = [];
  let hasWrappedToolResult = false;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'tool-call' || block.type === 'tool_use') {
      const argsStr = typeof block.arguments === 'string'
        ? block.arguments
        : safeJsonStringify(block.arguments ?? block.input ?? {});
      parts.push(
        `${open}${safeJsonStringify({ id: block.id, name: block.name, arguments: safeParseJson(argsStr) })}${close}`,
      );
    } else if (block.type === 'tool-result' || block.type === 'tool_result') {
      const callId = block.toolCallId ?? block.tool_use_id ?? block.id ?? '';
      const toolName = block.name ?? block.toolName ?? '';
      const isError = block.isError === true || block.is_error === true;
      const body = extractToolResultText(block.content ?? block.result ?? block.output, options);
      hasWrappedToolResult = true;
      parts.push(
        `<dsh_tool_result id="${callId}" name="${toolName}"${isError ? ' error="true"' : ''}>\n${body}\n</dsh_tool_result>`,
      );
    } else if (block.type === 'image') {
      parts.push('[图片附件]');
    }
  }

  if (role === 'tool' && message.toolCallId) {
    // 若数组内已是标准 tool-result 块并已完成 extractToolResultText 与 <dsh_tool_result> 包装，直接返回避免双重包装
    if (hasWrappedToolResult) {
      return parts.join('\n');
    }
    const body = extractToolResultText(parts.length > 0 ? parts.join('\n') : message.content, options);
    return `[tool_result id="${message.toolCallId}" name="${message.name ?? ''}"]\n${body}`;
  }

  if (parts.length === 0) return '';
  return `[${role}]\n${parts.join('\n')}`;
}

/**
 * 仅对长输出（> 2,000 字符）剥离终端控制字符噪音（ANSI 颜色码与 \r 覆盖型进度条）。
 * 短输出原样保留，不合并重复行，不改动任何真实文本行。
 * @param {string} raw
 * @returns {string}
 */
export function stripTerminalNoise(raw) {
  if (typeof raw !== 'string' || raw.length <= DENOISE_MIN_CHARS) return raw;
  let cleaned = raw;
  if (cleaned.includes('\x1b[')) {
    cleaned = cleaned.replace(ANSI_ESCAPE_RE, '');
  }
  if (cleaned.includes('\r')) {
    cleaned = cleaned
      .split('\n')
      .map((line) => {
        const noTrailingCr = line.endsWith('\r') ? line.slice(0, -1) : line;
        if (!noTrailingCr.includes('\r')) return noTrailingCr;
        const segments = noTrailingCr.split('\r');
        for (let i = segments.length - 1; i >= 0; i -= 1) {
          if (segments[i].length > 0) return segments[i];
        }
        return '';
      })
      .join('\n');
  }
  return cleaned;
}

function extractToolResultText(value, options = {}) {
  let raw;
  if (typeof value === 'string') {
    raw = value;
  } else if (Array.isArray(value)) {
    raw = value
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item?.type === 'text') return String(item.text ?? '');
        try {
          return JSON.stringify(item);
        } catch {
          return String(item);
        }
      })
      .join('\n');
  } else if (value && typeof value === 'object') {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  } else {
    raw = String(value ?? '');
  }

  if (options.alreadyDenoised !== true) {
    raw = stripTerminalNoise(raw);
  }

  if (options.skipTruncate === true || raw.length <= MAX_TOOL_RESULT_CHARS) return raw;
  const head = Math.floor(MAX_TOOL_RESULT_CHARS * 0.7);
  const tail = MAX_TOOL_RESULT_CHARS - head;
  const omitted = raw.length - head - tail;
  let spillHint = '';
  if (options.allowSpill === true) {
    const archiveDir = options.archiveDir || join(defaultBaseDir(), 'history-archive');
    const spillPath =
      options.asyncSpill === true
        ? archiveToolResultAsync(raw, archiveDir)
        : archiveToolResultToDisk(raw, archiveDir);
    if (spillPath) {
      if (options.asyncSpill !== true) {
        schedulePruneHistoryArchive(archiveDir, new Set([spillPath]));
      }
      spillHint = `，完整原文已保存至：${spillPath}`;
    }
  }
  return `${raw.slice(0, head)}\n...[已截断 ${omitted} 字符以保护 JSON-RPC 传输${spillHint}]...\n${raw.slice(-tail)}`;
}

function safeParseJson(str) {
  if (typeof str !== 'string') return str ?? {};
  try {
    return JSON.parse(str);
  } catch {
    return { _raw: str };
  }
}

/**
 * 构造发送给官方 agy acp `session/new._meta.antigravity.systemPrompt.append` 的宿主系统指令与工具协议。
 * 采用中性合作措辞，避免在 user 消息中写入覆写指令导致安全分类器误报。
 * @param {{ systemPrompt?: string, tools?: any[] }} [options]
 * @returns {string}
 */
export function buildSystemPromptAppend({ systemPrompt, tools = [], toolTag = DEFAULT_TOOL_TAG } = {}) {
  const { open, close } = tagPair(toolTag);
  const sections = [];

  // Static-First 前缀重排：把体积最大、跨会话不变的工具清单置于最前，动态工具标签协议置于尾部，最大化 Prefix KV Cache 命中率
  const toolsText = formatToolsForBridge(tools);
  if (toolsText) {
    sections.push(`=== 可用 DSH 工具清单 ===\n${toolsText}`);
  }

  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    sections.push(`=== DSH 系统指令 ===\n${systemPrompt.trim()}`);
  }

  if (Array.isArray(tools) && tools.length > 0) {
    sections.push(
      [
        '当前运行在 DeepSeek Harness (DSH) 宿主环境中。所有面向当前工作区的文件、搜索、命令及扩展工具调用均应统一通过宿主提供的 DSH 工具协议执行：',
        `- 如需调用上方 DSH 工具，请输出精确 XML 标签包裹的单个合法 JSON 对象（支持连续输出多个标签实现并行调用）：\n  ${open}{"name":"工具名","arguments":{...}}${close}`,
        `- 输出 ${open} 后立即停止，等待宿主执行并返回 <dsh_tool_result>，不要自行编造工具结果。`,
        `- 若无需调用工具、可直接回复用户最新输入时，请直接用自然语言回答，不要输出 ${open} 标签。`,
      ].join('\n'),
    );
  }

  return sections.join('\n\n');
}

/**
 * 将对话历史与当前最新输入清晰分区序列化：
 * - 单轮新对话直接输出用户内容；
 * - 多轮重建时把已完成的历史与当前最新输入明确隔离，防止模型误重新执行历史任务。
 * @param {any[]} messages
 * @param {string} [toolTag]
 * @returns {string}
 */
const ARCHIVE_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const lastArchivePruneAt = new Map();

/** 异步节流后台清理历史归档目录：每目录 5 分钟最多扫描一次，有界并发 stat，优先清理超过 30 天未访问的陈旧归档，再以 1000 份为上限兜底 */
function schedulePruneHistoryArchive(archiveDir, protectedPaths = new Set()) {
  const now = Date.now();
  const prev = lastArchivePruneAt.get(archiveDir) ?? 0;
  if (now - prev < ARCHIVE_PRUNE_INTERVAL_MS) return;
  lastArchivePruneAt.set(archiveDir, now);
  const timer = setImmediate(() => {
    void (async () => {
      try {
        const names = await readdir(archiveDir);
        const scanNow = Date.now();
        const txtNames = names.filter((name) => name.endsWith('.txt'));
        const stats = await mapWithConcurrency(txtNames, 16, async (name) => {
          const full = join(archiveDir, name);
          try {
            const st = await stat(full);
            return { full, mtime: st.mtimeMs };
          } catch {
            return null;
          }
        });
        const files = stats.filter(Boolean).sort((a, b) => b.mtime - a.mtime);

        const kept = [];
        const toRemove = [];
        for (const item of files) {
          if (!protectedPaths.has(item.full) && scanNow - item.mtime > ARCHIVE_TTL_MS) {
            toRemove.push(item.full);
          } else {
            kept.push(item);
          }
        }

        const limit = Math.max(ARCHIVE_MAX_FILES, protectedPaths.size);
        for (const item of kept.slice(limit)) {
          if (!protectedPaths.has(item.full)) toRemove.push(item.full);
        }

        if (toRemove.length > 0) {
          await mapWithConcurrency(toRemove, 16, (p) => rm(p, { force: true }).catch(() => {}));
        }
      } catch {
        // 后台清理失败不影响主流程
      }
    })();
  });
  timer.unref?.();
}

let archiveTmpSeq = 0;

/** 异步将超长 tool-result 原文原子写入私有归档目录，立即返回确定性路径指针，不阻塞对话热路径主线程 */
function archiveToolResultAsync(body, archiveDir, precomputedHash) {
  const hash = precomputedHash || createHash('sha256').update(body).digest('hex').slice(0, 16);
  const target = join(archiveDir, `${hash}.txt`);
  const tmp = `${target}.${process.pid}.${Date.now()}.${++archiveTmpSeq}.tmp`;
  void mkdir(archiveDir, { recursive: true })
    .then(async () => {
      try {
        await stat(target);
        const now = new Date();
        await utimes(target, now, now).catch(() => {});
      } catch {
        try {
          await writeFile(tmp, body, 'utf8');
          await rename(tmp, target);
        } catch {
          await rm(tmp, { force: true }).catch(() => {});
        }
      }
      schedulePruneHistoryArchive(archiveDir, new Set([target]));
    })
    .catch(() => {
      // 后台归档失败不阻断主流程
    });
  return target;
}

/** 将超长旧 tool-result 原文原子写入插件私有归档目录，已存在时刷新 mtime 自动续命 */
function archiveToolResultToDisk(body, archiveDir, dirReady = false, precomputedHash) {
  let tmp;
  try {
    if (!dirReady) mkdirSync(archiveDir, { recursive: true });
    const hash = precomputedHash || createHash('sha256').update(body).digest('hex').slice(0, 16);
    const target = join(archiveDir, `${hash}.txt`);
    if (!existsSync(target)) {
      tmp = `${target}.${process.pid}.${Date.now()}.${++archiveTmpSeq}.tmp`;
      writeFileSync(tmp, body, 'utf8');
      renameSync(tmp, target);
      tmp = undefined;
    } else {
      try {
        const now = new Date();
        utimesSync(target, now, now);
      } catch {
        // 续命失败不影响返回路径
      }
    }
    return target;
  } catch {
    if (tmp) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
    return undefined;
  }
}

/**
 * 重建会话时的无损历史优化：
 * 1. 完全一致的较长历史 tool-result（>= 400 字）仅保留最后一条全文，修改过的旧版文件全部保留；
 * 2. 若重建历史总字符仍 > 150K，将倒数 5 轮之前单条 > 8K 的旧 tool-result 落盘并保留路径指针（零幻觉、100% 可 read_file 回查）。
 */
function optimizePriorHistoryForRebuild(priorMessages, options = {}) {
  const archiveDir = options.archiveDir || join(defaultBaseDir(), 'history-archive');
  const totalThreshold = options.archiveTotalThreshold ?? ARCHIVE_TOTAL_THRESHOLD;
  const keepRecentTurns = options.archiveKeepRecentTurns ?? ARCHIVE_KEEP_RECENT_TURNS;
  const itemMinChars = options.archiveItemMinChars ?? ARCHIVE_ITEM_MIN_CHARS;

  const lastIndexByKey = new Map();
  /** 缓存第一趟算好的去重 key 与原始文本 SHA-256，供第二趟去重与第三趟归档直接复用，避免重复计算大文本哈希 */
  const keyByPos = new Map();
  const bodyHashByPos = new Map();
  const normalized = priorMessages.map((msg, i) => {
    if (!msg || typeof msg !== 'object') return msg;
    if (msg.role === 'tool' && msg.toolCallId) {
      // 保留完整未截断原文以供后续归档落盘；未被归档的条目仍会在 formatMessageForBridge 中走 200K 截断保护
      const body = extractToolResultText(msg.content, { skipTruncate: true });
      if (body.length >= DEDUPE_MIN_CHARS) {
        const pos = `${i}:-1`;
        const bodyHash = createHash('sha256').update(body).digest('hex').slice(0, 16);
        const k = `${msg.name ?? ''}\0${bodyHash}`;
        keyByPos.set(pos, k);
        bodyHashByPos.set(pos, bodyHash);
        lastIndexByKey.set(k, pos);
      }
      return { ...msg, content: body };
    }
    if (Array.isArray(msg.content)) {
      let changed = false;
      const nextContent = msg.content.map((b, j) => {
        if (!b || (b.type !== 'tool-result' && b.type !== 'tool_result')) return b;
        const body = extractToolResultText(b.content ?? b.result ?? b.output, { skipTruncate: true });
        if (body.length >= DEDUPE_MIN_CHARS) {
          const pos = `${i}:${j}`;
          const bodyHash = createHash('sha256').update(body).digest('hex').slice(0, 16);
          const k = `${b.name ?? b.toolName ?? ''}\0${bodyHash}`;
          keyByPos.set(pos, k);
          bodyHashByPos.set(pos, bodyHash);
          lastIndexByKey.set(k, pos);
        }
        changed = true;
        return { ...b, content: body };
      });
      return changed ? { ...msg, content: nextContent } : msg;
    }
    return msg;
  });

  // 1. 完全一致无损去重，同时统计去重后总字符数
  let totalChars = 0;
  const afterDedupe = normalized.map((msg, i) => {
    if (!msg || typeof msg !== 'object') return msg;
    if (msg.role === 'tool' && msg.toolCallId) {
      const body = String(msg.content ?? '');
      const pos = `${i}:-1`;
      const k = keyByPos.get(pos);
      if (k && lastIndexByKey.get(k) !== pos) {
        const rep = `[与后续结果完全一致，已省略 (原长 ${body.length} 字符)]`;
        totalChars += rep.length;
        return { ...msg, content: rep };
      }
      totalChars += body.length;
      return msg;
    }
    if (Array.isArray(msg.content)) {
      let changed = false;
      const nextContent = msg.content.map((b, j) => {
        if (!b || (b.type !== 'tool-result' && b.type !== 'tool_result')) {
          if (b?.type === 'text') totalChars += String(b.text ?? '').length;
          return b;
        }
        const body = String(b.content ?? '');
        const pos = `${i}:${j}`;
        const k = keyByPos.get(pos);
        if (k && lastIndexByKey.get(k) !== pos) {
          changed = true;
          const rep = `[与后续结果完全一致，已省略 (原长 ${body.length} 字符)]`;
          totalChars += rep.length;
          return { ...b, content: rep };
        }
        totalChars += body.length;
        return b;
      });
      return changed ? { ...msg, content: nextContent } : msg;
    }
    totalChars += String(msg.content ?? '').length;
    return msg;
  });

  // 2. 仅当总字符 > 150K 时，对倒数 5 轮之前单条 > 8K 的旧 tool-result 归档为文件路径指针
  if (totalChars <= totalThreshold) return afterDedupe;

  // 倒序找到第 keepRecentTurns + 1 个 assistant 的下一条消息作为起点，确保完整保留最近 keepRecentTurns 轮（含该轮的 tool 输出）
  let assistantSeen = 0;
  let cutoffIdx = 0;
  for (let i = afterDedupe.length - 1; i >= 0; i -= 1) {
    if (afterDedupe[i]?.role === 'assistant') {
      assistantSeen += 1;
      if (assistantSeen > keepRecentTurns) {
        cutoffIdx = i + 1;
        break;
      }
    }
  }
  if (cutoffIdx <= 0) return afterDedupe;

  const asyncArchive = options.asyncArchive === true;
  let dirReady = false;
  if (!asyncArchive) {
    try {
      mkdirSync(archiveDir, { recursive: true });
      dirReady = true;
    } catch {
      dirReady = false;
    }
  }

  const writtenPaths = new Set();
  /** @type {Array<{ target: string, body: string }>} */
  const asyncPending = [];
  const toPointer = (body, precomputedHash) => {
    if (asyncArchive) {
      const hash = precomputedHash || createHash('sha256').update(body).digest('hex').slice(0, 16);
      const target = join(archiveDir, `${hash}.txt`);
      if (!writtenPaths.has(target)) {
        writtenPaths.add(target);
        asyncPending.push({ target, body });
      }
      return `[历史工具输出已归档（原长 ${body.length} 字符），完整原文见：${target}；如需核对细节请调用 read_file 读取]`;
    }
    const filePath = archiveToolResultToDisk(body, archiveDir, dirReady, precomputedHash);
    if (!filePath) return body;
    writtenPaths.add(filePath);
    return `[历史工具输出已归档（原长 ${body.length} 字符），完整原文见：${filePath}；如需核对细节请调用 read_file 读取]`;
  };

  const result = afterDedupe.map((msg, i) => {
    if (i >= cutoffIdx || !msg || typeof msg !== 'object') return msg;
    if (msg.role === 'tool' && msg.toolCallId && String(msg.content ?? '').length > itemMinChars) {
      return { ...msg, content: toPointer(String(msg.content), bodyHashByPos.get(`${i}:-1`)) };
    }
    if (Array.isArray(msg.content)) {
      let changed = false;
      const nextContent = msg.content.map((b, j) => {
        if (!b || (b.type !== 'tool-result' && b.type !== 'tool_result')) return b;
        const body = String(b.content ?? '');
        if (body.length > itemMinChars) {
          changed = true;
          return { ...b, content: toPointer(body, bodyHashByPos.get(`${i}:${j}`)) };
        }
        return b;
      });
      return changed ? { ...msg, content: nextContent } : msg;
    }
    return msg;
  });

  // 异步归档模式：不阻塞当前 Prompt 发送主线程，复用 mapWithConcurrency 限流并发（最多 16 路）落盘后再执行过期清理
  if (asyncArchive && asyncPending.length > 0) {
    const writeOne = async ({ target, body }) => {
      try {
        await stat(target);
        const now = new Date();
        await utimes(target, now, now).catch(() => {});
      } catch {
        const tmp = `${target}.${process.pid}.${Date.now()}.${++archiveTmpSeq}.tmp`;
        try {
          await writeFile(tmp, body, 'utf8');
          await rename(tmp, target);
        } catch {
          await rm(tmp, { force: true }).catch(() => {});
        }
      }
    };
    const bg = mkdir(archiveDir, { recursive: true })
      .then(() => mapWithConcurrency(asyncPending, 16, writeOne))
      .then(() => {
        schedulePruneHistoryArchive(archiveDir, writtenPaths);
      })
      .catch(() => {
        // 后台归档失败不阻断主流程
      });
    void bg;
  } else if (writtenPaths.size > 0) {
    // 整批归档完成后异步后台清理一次，保护本轮刚写入的全部归档文件且不阻塞主线程
    schedulePruneHistoryArchive(archiveDir, writtenPaths);
  }
  return result;
}

export function buildConversationPrompt(messages = [], toolTag = DEFAULT_TOOL_TAG, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return '请继续。';

  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }

  const fmtOpts = {
    allowSpill: true,
    asyncSpill: options.asyncSpill === true,
    archiveDir: options.archiveDir,
  };
  // 全新对话（尚无历史 assistant 回复）直接发送当前输入
  if (lastAssistantIdx < 0) {
    const lines = messages.map((m) => formatMessageForBridge(m, toolTag, fmtOpts)).filter(Boolean);
    return lines.join('\n\n') || '请继续。';
  }

  const optimizedPrior = optimizePriorHistoryForRebuild(messages.slice(0, lastAssistantIdx + 1), options);
  const priorFmtOpts = { ...fmtOpts, alreadyDenoised: true };
  const priorLines = optimizedPrior
    .map((m) => formatMessageForBridge(m, toolTag, priorFmtOpts))
    .filter(Boolean);
  const currentLines = messages
    .slice(lastAssistantIdx + 1)
    .map((m) => formatMessageForBridge(m, toolTag, fmtOpts))
    .filter(Boolean);

  const sections = [];
  if (priorLines.length > 0) {
    sections.push(`=== 历史对话（已完成，仅供参考） ===\n${priorLines.join('\n\n')}`);
  }
  if (currentLines.length > 0) {
    sections.push(`=== 当前最新输入（请优先直接回应此条） ===\n${currentLines.join('\n\n')}`);
  }
  return sections.join('\n\n') || '请继续。';
}

/**
 * 将 DSH 的单轮完整 LLM 请求（systemPrompt + tools + messages）组装为发给 agy acp 的完整桥接 Prompt
 * （用于不支持原生 systemPrompt.append 的旧版服务端回退）。
 * @param {{
 *   systemPrompt?: string,
 *   messages?: any[],
 *   tools?: any[],
 *   toolTag?: string,
 * }} options
 * @returns {string}
 */
export function buildBridgePrompt({ systemPrompt, messages = [], tools = [], toolTag = DEFAULT_TOOL_TAG } = {}) {
  const sections = [];
  const sysAppend = buildSystemPromptAppend({ systemPrompt, tools, toolTag });
  if (sysAppend) sections.push(sysAppend);
  sections.push(buildConversationPrompt(messages, toolTag));
  return sections.join('\n\n');
}

// 流式工具调用解析器已抽离至 ./services/llm/tool-bridge/stream-parser.js 并于文件顶部重导出。
