import { contextRevision, hasContextRevision, presentationOf } from './services/llm/context-optimizer.js';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultBaseDir } from './agy-binary.js';
export { collectTurnImages, extractAcpImages, readTurnImages } from './services/llm/image-input.js';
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
const ARCHIVE_PREVIEW_CHARS = 12_000;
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

// 仅在指纹中折叠独立的宿主时钟行。保留时区、业务截止时间、版本日期及混合行；
// 不处理用户消息，也不改发给 ACP 的原文。未识别的格式宁可重建。
const CLOCK_LINE = /^([ \t]*(?:(?:Current time|clock|当前时间)[:：][ \t]*|当前时间[ \t]+))(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}[T ])?(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?((?:Z|[+-]\d{2}:?\d{2})?[ \t]*)$/gimu;
export function normalizeVolatileSystemPrompt(text) {
  return String(text ?? '').replace(CLOCK_LINE, '$1<CLOCK>$2');
}

// 仅允许一行独立的宿主时钟不同。不能靠归一化后的摘要判断两段文本等价。
export function verifiedClockUpdate(original, current) {
  if (typeof original !== 'string' || typeof current !== 'string' ||
      original.length > 512_000 || current.length > 512_000 || original === current) return;
  const a = original.match(CLOCK_LINE);
  const b = current.match(CLOCK_LINE);
  if (a?.length !== 1 || b?.length !== 1 || b[0].length > 100 || a[0] === b[0]) return;
  if (normalizeVolatileSystemPrompt(a[0]) !== normalizeVolatileSystemPrompt(b[0]) ||
      original.replace(CLOCK_LINE, () => b[0]) !== current) return;
  return '[时钟更新] ' + b[0].trim() + '\n\n';
}

const SYSTEM_TOOLS_HASH_LRU_MAX = 8;

let lastSysPromptRaw;
let lastSysPromptNorm = '';
let lastToolsSnapshot;
// 独立的标题请求不应挤掉常规对话的工具清单。无工具快照同样限制 8 个系统指纹。
const noTools = { summary: [], hashes: new Map(), formatted: '' };

function summarizeTool(tool) {
  return {
    name: tool?.name,
    description: tool?.description,
    parameters: tool?.parameters ?? tool?.inputSchema ?? tool?.input_schema,
  };
}

// DSH 的请求头通常深冻结。仅在同一组引用再次出现时验证，不冻结宿主对象，
// 也不把浅冻结、getter 或自定义实例当作不可变 JSON。
function isFrozenJson(value, seen) {
  if (value === null || typeof value !== 'object') return typeof value !== 'function';
  if (!Object.isFrozen(value)) return false;
  if (seen.has(value)) return true;
  seen.add(value);
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype && proto !== Array.prototype) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!Object.hasOwn(desc, 'value') || !isFrozenJson(desc.value, seen)) return false;
  }
  return true;
}

function sameTools(list, refs) {
  if (list.length !== refs.length) return false;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] !== refs[i]) return false;
  }
  return true;
}

// 指纹与清单共享同一个内容版本；用字符串保留旧值，不能只保存指向可变 schema 的引用。
function snapshotTools(list) {
  if (!list.length) return noTools;
  const prev = lastToolsSnapshot;
  const sameRefs = prev && sameTools(list, prev.refs);
  if (sameRefs && prev.immutable) return prev;
  const summary = list.map(summarizeTool);
  let key;
  try {
    key = JSON.stringify(summary);
  } catch {
    // 非 JSON 输入（例如循环引用）不参与缓存，沿用格式化降级路径。
    return { summary, hashes: new Map() };
  }
  if (prev?.key === key) {
    // 新请求通常只查一次指纹、一次清单；持续复用引用时才支付深冻结检查成本。
    if (sameRefs && prev.repeated && Object.isFrozen(list[0])) {
      const seen = new WeakSet();
      prev.immutable = list.every((tool) => isFrozenJson(tool, seen));
    }
    prev.repeated = sameRefs;
    if (!sameRefs) {
      prev.immutable = false;
      prev.refs = list.slice();
    }
    prev.summary = summary;
    return prev;
  }
  lastToolsSnapshot = { key, refs: list.slice(), summary, hashes: new Map(), immutable: false };
  return lastToolsSnapshot;
}

/** 同一工具快照缓存最近 8 个指纹；仅改变受新格式影响的会话版本。 */
export function computeSystemToolsHash({ systemPrompt = '', tools = [] } = {}) {
  return hashSnapshot(systemPrompt, snapshotTools(Array.isArray(tools) ? tools : []));
}

function hashSnapshot(systemPrompt, snapshot) {
  const { summary, hashes } = snapshot;
  // 仅新版简写实际生效的目录需要刷新前缀；结果随内容快照一起失效。
  snapshot.briefGlob ??= summary.some(t => t.name === 'glob' && presentationOf(t) !== t);
  const normSys =
    systemPrompt === lastSysPromptRaw
      ? lastSysPromptNorm
      : ((lastSysPromptRaw = systemPrompt), (lastSysPromptNorm = normalizeVolatileSystemPrompt(systemPrompt)));
  const hash = hashes.get(normSys) ?? stableHash({
    systemPrompt: normSys, tools: summary,
    ...(summary.some(hasContextRevision) ? { contextRevision } : {}),
    ...(snapshot.briefGlob ? { globRevision: 3 } : {}),
  });
  hashes.delete(normSys);
  hashes.set(normSys, hash);
  if (hashes.size > SYSTEM_TOOLS_HASH_LRU_MAX) hashes.delete(hashes.keys().next().value);
  return hash;
}

// 一次逻辑请求只观察一版工具；跨 await 只保留字符串，不保留可变 schema。
export function prepareToolSnapshot(systemPrompt = '', tools = []) {
  const snapshot = snapshotTools(tools);
  return {
    systemToolsHash: hashSnapshot(systemPrompt, snapshot),
    allowedToolNames: snapshot.summary.map(t => t.name).filter(Boolean),
    briefGlob: snapshot.briefGlob,
    toolsText: formatSnapshot(snapshot, tools),
  };
}

const messageHashCache = new WeakMap();
// 仅随已校验深冻结消息的生命周期缓存，不持有跨会话的目录索引。
let catalogCache = new WeakMap();
let catalogSlots = 0;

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
  const catalog = compactSkillCatalog(message);
  const hash = stableHash({
    role: message.role ?? 'user',
    toolCallId: message.toolCallId ?? undefined,
    name: message.name ?? undefined,
    content: formatMessageForBridge(message),
    // 同样的可见文字，普通用户输入与结构化目录不能复用彼此的序列化结果。
    ...(catalog !== undefined ? { compactCatalog: true } : {}),
    // 禁止把看起来像工具标签的纯文本等同于已交付的结构化调用。
    ...(message.role === 'assistant' && Array.isArray(message.content) &&
      message.content.some(b => b?.type === 'tool-call' || b?.type === 'tool_use')
      ? { calls: message.content.filter(b => b?.type === 'tool-call' || b?.type === 'tool_use').map(b => b.id) }
      : {}),
    ...(imageIds.length > 0 ? { imageIds } : {}),
  });
  if (Object.isFrozen(message) && isFrozenJson(message, new WeakSet())) {
    messageHashCache.set(message, hash);
    if (catalog && catalog.text.length <= 65536) {
      // 最多 8 条，每条 64K UTF-16 码元；超限刷新，不长期持有大目录。
      if (catalogSlots >= 8) {
        catalogCache = new WeakMap();
        catalogSlots = 0;
      }
      catalogCache.set(message, catalog);
      catalogSlots++;
    }
  }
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

// 只压缩宿主可核对的完整目录。保留外层提示、顺序、全部描述及转义；不猜测 CLI 自带的技能。
function compactSkillCatalog(message) {
  const cached = catalogCache.get(message);
  if (cached) return cached;
  const source = message?.source;
  if (message?.role !== 'user' || source?.kind !== 'skill-catalog' || source.form !== 'catalog' ||
      source.update || source.incomplete || !Array.isArray(source.entries) || !source.entries.length ||
      !Array.isArray(message.content) || message.content.length !== 1 || message.content[0]?.type !== 'text') return;
  const text = message.content[0].text;
  const open = '\n<available_skills>\n';
  const close = '\n</available_skills>\n';
  if (typeof text !== 'string' || !text.startsWith('<system-reminder>\n') || !text.endsWith('\n</system-reminder>')) return;
  const start = text.indexOf(open);
  const end = text.indexOf(close);
  if (start < 0 || end <= start || start !== text.lastIndexOf(open) || end !== text.lastIndexOf(close)) return;
  const lines = text.slice(start + open.length, end).split('\n');
  if (lines.length !== source.entries.length) return;
  const unique = new Map();
  for (const [i, entry] of source.entries.entries()) {
    const { name, description } = entry ?? {};
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/u.test(name) ||
        typeof description !== 'string' || /[\r\n]/u.test(description)) return;
    const escaped = description.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    if (lines[i] !== '- `' + name + '`: ' + escaped || (unique.has(name) && unique.get(name) !== escaped)) return;
    unique.set(name, escaped);
  }
  const body = Array.from(unique, ([name, summary]) => name + ': ' + summary).join('\n');
  return { text: text.slice(0, start + open.length) + body + text.slice(end), count: unique.size };
}

// 只识别无附加语义的宿主通知。使用原文而非格式化结果比较，避免去掉不同附件或更新。
function hostReminder(msg) {
  const kind = msg?.source?.kind;
  if ((kind !== 'runtime-context' && kind !== 'time-context') || msg.role !== 'user' ||
      Object.keys(msg.source).length !== 1 || Object.keys(msg).length !== 3 ||
      !Array.isArray(msg.content) || msg.content.length !== 1) return;
  const block = msg.content[0];
  if (block?.type !== 'text' || Object.keys(block).length !== 2 || typeof block.text !== 'string' ||
      !block.text.startsWith('<system-reminder>\n') || !block.text.endsWith('\n</system-reminder>')) return;
  return block.text;
}

// 只合并本次实际发送范围内相邻、相同的目录。更新和不完整通知必须逐条保留。
function formatPromptLines(messages, toolTag, options) {
  const lines = [];
  let previous, lastReminder, lastKind;
  const metrics = options?.metrics;
  for (const msg of messages) {
    const kind = msg?.source?.kind;
    const reminder = options?.delta ? hostReminder(msg) : undefined;
    const duplicate = reminder !== undefined && reminder === lastReminder && kind === lastKind;
    lastReminder = reminder;
    lastKind = kind;
    const catalog = compactSkillCatalog(msg);
    if (catalog && previous === catalog.text) continue;
    previous = catalog?.text;
    const line = catalog === undefined ? formatMessageForBridge(msg, toolTag, options) : '[user]\n' + catalog.text;
    if (line && duplicate) {
      if (metrics) {
        metrics.dedupCount = (metrics.dedupCount ?? 0) + 1;
        metrics.dedupBytes = (metrics.dedupBytes ?? 0) + Buffer.byteLength(line) + 2;
      }
      continue;
    }
    if (options?.delta && metrics && line && !catalog) {
      const field = kind === 'runtime-context' ? 'runtimeBytes' : kind === 'time-context' ? 'timeBytes'
        : msg?.role === 'user' && !kind ? 'userBytes' : 'otherBytes';
      metrics[field] = (metrics[field] ?? 0) + Buffer.byteLength(line);
    }
    if (catalog && metrics) {
      metrics.skillBytes = (metrics.skillBytes ?? 0) + Buffer.byteLength(line);
      metrics.skillCount = (metrics.skillCount ?? 0) + catalog.count;
    }
    if (line) lines.push(line);
  }
  return lines;
}

/**
 * 为复用中的 ACP Session 构造增量 Prompt（仅包含本轮新增消息/工具结果）。
 * @param {any[]} deltaMessages
 * @returns {string}
 */
export function buildIncrementalPrompt(deltaMessages = [], toolTag = DEFAULT_TOOL_TAG, options = {}) {
  const fmtOpts = {
    metrics: options.metrics,
    allowSpill: true,
    asyncSpill: options.asyncSpill === true,
    archiveDir: options.archiveDir,
  };
  return formatPromptLines(deltaMessages, toolTag, { ...fmtOpts, delta: true }).join('\n\n') || '请继续。';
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

// 整组变化时，按内容校验单项后再复用其签名。
const formattedToolItemCache = new WeakMap();

function formatSingleToolForBridge(tool, ref) {
  let key;
  if (ref && typeof ref === 'object') {
    try {
      key = JSON.stringify(tool);
      const cached = formattedToolItemCache.get(ref);
      if (cached?.key === key) return cached.formatted;
    } catch {
      // 非 JSON 工具不缓存。
    }
  }
  const display = presentationOf(tool);
  const rawSchema = display.parameters ?? {};
  const desc = String(display.description ?? '').replace(/\s+/gu, ' ').trim();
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
  if (key !== undefined) formattedToolItemCache.set(ref, { key, formatted });
  return formatted;
}

/** 将 DSH 工具定义精简为紧凑说明，保留完整参数契约。 */
export function formatToolsForBridge(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  return formatSnapshot(snapshotTools(tools), tools);
}

function formatSnapshot(snapshot, tools) {
  return snapshot.formatted ??= snapshot.summary
    .map((tool, i) => formatSingleToolForBridge(tool, tools[i])).join('\n');
}

function safeJsonStringify(value) {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value ?? '');
  }
}

function isResultBlock(block) {
  return block?.type === 'tool-result' || block?.type === 'tool_result';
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
    } else if (isResultBlock(block)) {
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
  // 同步 API 无法确认异步写盘结果；该模式只返回预览，不保存私人长输出或承诺路径。
  if (options.allowSpill === true && options.asyncSpill !== true) {
    const archiveDir = options.archiveDir || join(defaultBaseDir(), 'history-archive');
    const spillPath = archiveToolResultToDisk(raw, archiveDir);
    if (spillPath) {
      schedulePruneHistoryArchive(archiveDir, new Set([spillPath]));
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

// 仅用于磁盘恢复后的首个增量；不导入历史指令、工具描述或参数值，不改变解析白名单。
export function buildResumeToolHint(names, toolTag, briefGlob = false) {
  const { open, close } = tagPair(toolTag);
  const format = 'DSH 宿主工具（非内置），需要时按此格式调用并等待真实结果：' +
    open + '{"name":"工具名","arguments":{}}' + close + '\n';
  let list = '';
  let more = false;
  for (const name of names) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_$.:-]{1,128}$/u.test(name)) continue;
    if (list.length + name.length + 1 > 1600) { more = true; break; }
    list += (list ? ',' : '') + name;
  }
  if (!list) return '';
  const glob = briefGlob ? 'glob: path=目录; pattern 无前导 /; 直下 **/sub/*.txt，递归 **/sub/**/*.txt，核对父路径。\n' : '';
  return format + (more ? '部分可用：' : '可用：') + list + '\n' + glob + '\n';
}

/**
 * 构造发送给官方 agy acp `session/new._meta.antigravity.systemPrompt.append` 的宿主系统指令与工具协议。
 * 采用中性合作措辞，避免在 user 消息中写入覆写指令导致安全分类器误报。
 * @param {{ systemPrompt?: string, tools?: any[], toolsText?: string, toolTag?: string }} [options]
 * @returns {string}
 */
export function buildSystemPromptAppend({ systemPrompt, tools = [], toolsText = formatToolsForBridge(tools), toolTag = DEFAULT_TOOL_TAG } = {}) {
  const { open, close } = tagPair(toolTag);
  const sections = [];

  // Static-First 前缀重排：把体积最大、跨会话不变的工具清单置于最前，动态工具标签协议置于尾部，最大化 Prefix KV Cache 命中率
  if (toolsText) {
    sections.push(`=== 可用 DSH 工具清单 ===\n${toolsText}`);
  }

  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    sections.push(`=== DSH 系统指令 ===\n${systemPrompt.trim()}`);
  }

  if (toolsText) {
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

function boundedArchivePreview(body) {
  const head = Math.floor(ARCHIVE_PREVIEW_CHARS * 0.7);
  const tail = ARCHIVE_PREVIEW_CHARS - head;
  if (body.length <= ARCHIVE_PREVIEW_CHARS) return body;
  return `${body.slice(0, head)}\n...[已截断 ${body.length - ARCHIVE_PREVIEW_CHARS} 字符；原文未保存]...\n${body.slice(-tail)}`;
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
    // 外层 ID 不代表正文是纯文本。已封装结果按块保留各自的 ID、错误状态和文本；
    // 普通工具输出仍按原规则归一为字符串，供后续去重和截断。
    if (msg.role === 'tool' && msg.toolCallId &&
        !(Array.isArray(msg.content) && msg.content.some(isResultBlock))) {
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
        if (!isResultBlock(b)) return b;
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
    if (msg.role === 'tool' && msg.toolCallId && !Array.isArray(msg.content)) {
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
        if (!isResultBlock(b)) {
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
  const toPointer = (body, precomputedHash) => {
    if (asyncArchive) {
      return boundedArchivePreview(body);
    }
    const filePath = archiveToolResultToDisk(body, archiveDir, dirReady, precomputedHash);
    if (!filePath) return boundedArchivePreview(body);
    writtenPaths.add(filePath);
    return `[历史工具输出已归档（原长 ${body.length} 字符），完整原文见：${filePath}；如需核对细节请调用 read_file 读取]`;
  };

  const result = afterDedupe.map((msg, i) => {
    if (i >= cutoffIdx || !msg || typeof msg !== 'object') return msg;
    if (msg.role === 'tool' && msg.toolCallId && typeof msg.content === 'string' && msg.content.length > itemMinChars) {
      return { ...msg, content: toPointer(String(msg.content), bodyHashByPos.get(`${i}:-1`)) };
    }
    if (Array.isArray(msg.content)) {
      let changed = false;
      const nextContent = msg.content.map((b, j) => {
        if (!isResultBlock(b)) return b;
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

  if (writtenPaths.size > 0) {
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
    metrics: options.metrics,
    allowSpill: true,
    asyncSpill: options.asyncSpill === true,
    archiveDir: options.archiveDir,
  };
  // 全新对话（尚无历史 assistant 回复）直接发送当前输入
  if (lastAssistantIdx < 0) {
    const lines = formatPromptLines(messages, toolTag, fmtOpts);
    return lines.join('\n\n') || '请继续。';
  }

  const optimizedPrior = optimizePriorHistoryForRebuild(messages.slice(0, lastAssistantIdx + 1), options);
  const priorFmtOpts = { ...fmtOpts, alreadyDenoised: true };
  const priorLines = formatPromptLines(optimizedPrior, toolTag, priorFmtOpts);
  const currentLines = formatPromptLines(messages.slice(lastAssistantIdx + 1), toolTag, fmtOpts);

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
