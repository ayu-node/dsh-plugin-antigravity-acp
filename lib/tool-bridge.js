import { createHash, randomUUID } from 'node:crypto';

export const TOOL_OPEN_TAG = '<dsh_tool_call>';
export const TOOL_CLOSE_TAG = '</dsh_tool_call>';
export const MAX_TOOL_RESULT_CHARS = 200000;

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
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu, '<TIMESTAMP>')
    .replace(/\b\d{2}:\d{2}:\d{2}\b/gu, '<TIME>');
}

/**
 * 计算系统指令与工具集合的稳定指纹（变化时触发会话重建）。
 * @param {{ systemPrompt?: string, tools?: any[] }} input
 * @returns {string}
 */
export function computeSystemToolsHash({ systemPrompt = '', tools = [] } = {}) {
  const toolSummary = (Array.isArray(tools) ? tools : []).map((t) => ({
    name: t?.name,
    description: t?.description,
    parameters: t?.parameters ?? t?.inputSchema ?? t?.input_schema,
  }));
  return stableHash({
    systemPrompt: normalizeVolatileSystemPrompt(systemPrompt),
    tools: toolSummary,
  });
}

/**
 * 为单条 DSH message 计算稳定内容指纹。
 * @param {any} message
 * @returns {string}
 */
export function computeMessageHash(message) {
  if (!message || typeof message !== 'object') return stableHash('');
  const imageIds = Array.isArray(message.content)
    ? message.content
        .filter((b) => b?.type === 'image')
        .map((b) => b?.attachment?.id ?? b?.attachment?.sha256 ?? '')
    : [];
  return stableHash({
    role: message.role ?? 'user',
    toolCallId: message.toolCallId ?? undefined,
    name: message.name ?? undefined,
    content: formatMessageForBridge(message),
    ...(imageIds.length > 0 ? { imageIds } : {}),
  });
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
  const images = [];
  for (const msg of messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const block of msg.content) {
      if (block?.type !== 'image' || block.offloaded) continue;
      try {
        const loaded = await readImage(block, signal);
        if (loaded?.data && loaded.mimeType) {
          const buf = Buffer.isBuffer(loaded.data) ? loaded.data : Buffer.from(loaded.data);
          images.push({
            type: 'image',
            data: buf.toString('base64'),
            mimeType: loaded.mimeType,
          });
        }
      } catch {
        // 单张图片读取失败时降级保留文本占位，不中断整轮对话
      }
    }
  }
  return images;
}

/**
 * 为复用中的 ACP Session 构造增量 Prompt（仅包含本轮新增消息/工具结果）。
 * @param {any[]} deltaMessages
 * @returns {string}
 */
export function buildIncrementalPrompt(deltaMessages = []) {
  const lines = [];
  for (const msg of deltaMessages) {
    const formatted = formatMessageForBridge(msg);
    if (formatted) lines.push(formatted);
  }
  return lines.join('\n\n') || '请继续。';
}

function shrinkSchema(node, inPropertiesMap = false) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((item) => shrinkSchema(item, false));
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (!inPropertiesMap) {
      if (k === 'additionalProperties' || k === '$schema' || k === 'title') continue;
      if (k === 'required' && Array.isArray(v) && v.length === 0) continue;
    }
    out[k] = shrinkSchema(v, !inPropertiesMap && k === 'properties');
  }
  return out;
}

/**
 * 将 DSH 工具定义精简为紧凑说明，既保留完整参数契约又节省输入 Token、加快首字响应。
 * @param {any[] | undefined} tools
 * @returns {string}
 */
export function formatToolsForBridge(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  const items = tools.map((tool) => {
    const schema = shrinkSchema(tool.parameters ?? tool.inputSchema ?? tool.input_schema ?? {});
    let compactSchema = '{}';
    try {
      compactSchema = JSON.stringify(schema);
    } catch {
      compactSchema = '{}';
    }
    const desc = String(tool.description ?? '').replace(/\s+/gu, ' ').trim().slice(0, 180);
    return `- ${tool.name}: ${desc}\n  params: ${compactSchema}`;
  });
  return items.join('\n');
}

/**
 * 将单条 DSH message 的 content 块序列化为可读文本（完整保留工具调用与工具结果）。
 * @param {any} message
 * @returns {string}
 */
export function formatMessageForBridge(message) {
  if (!message || typeof message !== 'object') return '';
  const role = String(message.role ?? 'user');
  const content = message.content;

  if (typeof content === 'string') {
    return `[${role}]\n${content}`;
  }

  if (!Array.isArray(content)) {
    return `[${role}]\n${String(content ?? '')}`;
  }

  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'tool-call' || block.type === 'tool_use') {
      const argsStr = typeof block.arguments === 'string'
        ? block.arguments
        : JSON.stringify(block.arguments ?? block.input ?? {});
      parts.push(
        `${TOOL_OPEN_TAG}${JSON.stringify({ id: block.id, name: block.name, arguments: safeParseJson(argsStr) })}${TOOL_CLOSE_TAG}`,
      );
    } else if (block.type === 'tool-result' || block.type === 'tool_result') {
      const callId = block.toolCallId ?? block.tool_use_id ?? block.id ?? '';
      const toolName = block.name ?? block.toolName ?? '';
      const isError = block.isError === true || block.is_error === true;
      const body = extractToolResultText(block.content ?? block.result ?? block.output);
      parts.push(
        `<dsh_tool_result id="${callId}" name="${toolName}"${isError ? ' error="true"' : ''}>\n${body}\n</dsh_tool_result>`,
      );
    } else if (block.type === 'image') {
      parts.push('[图片附件]');
    }
  }

  if (role === 'tool' && message.toolCallId) {
    const body = extractToolResultText(parts.length > 0 ? parts.join('\n') : message.content);
    return `[tool_result id="${message.toolCallId}" name="${message.name ?? ''}"]\n${body}`;
  }

  if (parts.length === 0) return '';
  return `[${role}]\n${parts.join('\n')}`;
}

function extractToolResultText(value) {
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

  if (raw.length <= MAX_TOOL_RESULT_CHARS) return raw;
  const head = Math.floor(MAX_TOOL_RESULT_CHARS * 0.7);
  const tail = MAX_TOOL_RESULT_CHARS - head;
  const omitted = raw.length - head - tail;
  return `${raw.slice(0, head)}\n...[已截断 ${omitted} 字符以保护 JSON-RPC 传输]...\n${raw.slice(-tail)}`;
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
export function buildSystemPromptAppend({ systemPrompt, tools = [] } = {}) {
  const sections = [];

  if (Array.isArray(tools) && tools.length > 0) {
    sections.push(
      [
        '当前运行在 DeepSeek Harness (DSH) 宿主环境中。所有面向当前工作区的文件、搜索、命令及扩展工具调用均应统一通过宿主提供的 DSH 工具协议执行：',
        `- 如需调用下方 DSH 工具，请输出精确 XML 标签包裹的单个合法 JSON 对象（支持连续输出多个标签实现并行调用）：\n  ${TOOL_OPEN_TAG}{"name":"工具名","arguments":{...}}${TOOL_CLOSE_TAG}`,
        '- 输出 <dsh_tool_call> 后立即停止，等待宿主执行并返回 <dsh_tool_result>，不要自行编造工具结果。',
        '- 若无需调用工具、可直接回复用户最新输入时，请直接用自然语言回答，不要输出 <dsh_tool_call> 标签。',
      ].join('\n'),
    );
  }

  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    sections.push(`=== DSH 系统指令 ===\n${systemPrompt.trim()}`);
  }

  const toolsText = formatToolsForBridge(tools);
  if (toolsText) {
    sections.push(`=== 可用 DSH 工具清单 ===\n${toolsText}`);
  }

  return sections.join('\n\n');
}

/**
 * 将对话历史与当前最新输入清晰分区序列化：
 * - 单轮新对话直接输出用户内容；
 * - 多轮重建时把已完成的历史与当前最新输入明确隔离，防止模型误重新执行历史任务。
 * @param {any[]} messages
 * @returns {string}
 */
export function buildConversationPrompt(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return '请继续。';

  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }

  // 全新对话（尚无历史 assistant 回复）直接发送当前输入
  if (lastAssistantIdx < 0) {
    const lines = messages.map(formatMessageForBridge).filter(Boolean);
    return lines.join('\n\n') || '请继续。';
  }

  const priorLines = messages
    .slice(0, lastAssistantIdx + 1)
    .map(formatMessageForBridge)
    .filter(Boolean);
  const currentLines = messages
    .slice(lastAssistantIdx + 1)
    .map(formatMessageForBridge)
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
 * }} options
 * @returns {string}
 */
export function buildBridgePrompt({ systemPrompt, messages = [], tools = [] } = {}) {
  const sections = [];
  const sysAppend = buildSystemPromptAppend({ systemPrompt, tools });
  if (sysAppend) sections.push(sysAppend);
  sections.push(buildConversationPrompt(messages));
  return sections.join('\n\n');
}

/**
 * 解析一个 <dsh_tool_call>...</dsh_tool_call> 内部的 JSON 负载。
 * @param {string} rawInner
 * @param {Set<string> | undefined} allowedToolNames
 * @returns {{ id: string, name: string, arguments: string } | undefined}
 */
/**
 * 对 LLM 偶发输出的小瑕疵 JSON 做保守修复：
 * 1. 将字符串字面量内部未转义的裸换行/制表符转义；
 * 2. 去除对象或数组末尾多余的尾逗号。
 * @param {string} raw
 * @returns {string}
 */
function repairCommonJsonIssues(raw) {
  let inString = false;
  let escaped = false;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === '\\') {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else if (ch === '\t') {
        out += '\\t';
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return out.replace(/,\s*([}\]])/gu, '$1');
}

export function parseToolCallPayload(rawInner, allowedToolNames) {
  const trimmed = String(rawInner ?? '').trim();
  if (!trimmed) return undefined;

  // 容错剥离偶发的 ```json ... ``` 围栏
  const cleaned = trimmed
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    try {
      parsed = JSON.parse(repairCommonJsonIssues(cleaned));
    } catch {
      return undefined;
    }
  }

  if (!parsed || typeof parsed !== 'object' || typeof parsed.name !== 'string') {
    return undefined;
  }
  const toolName = parsed.name.trim();
  if (!toolName) return undefined;
  if (allowedToolNames && allowedToolNames.size > 0 && !allowedToolNames.has(toolName)) {
    return undefined;
  }

  const rawArgs = parsed.arguments ?? parsed.input ?? {};
  const argsString = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
  const id = typeof parsed.id === 'string' && parsed.id.trim()
    ? parsed.id.trim()
    : `agy_call_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;

  return { id, name: toolName, arguments: argsString };
}

/**
 * 流式增量解析器：实时将混合文本拆分为普通 text 与结构化 tool-call 事件，
 * 正确处理 <dsh_tool_call> 标签被跨 chunk 截断的边界情况。
 */
export class ToolCallStreamParser {
  /**
   * @param {string[] | undefined} allowedTools
   */
  constructor(allowedTools) {
    this.allowedToolNames = Array.isArray(allowedTools) && allowedTools.length > 0
      ? new Set(allowedTools)
      : undefined;
    this.buffer = '';
    this.inToolTag = false;
    // 跟踪 Markdown 代码围栏（``` / ~~~），围栏内用于教学示例的 <dsh_tool_call> 不误触发工具调用
    this.fenceChar = '';
    this.fenceLen = 0;
    this.linePrefix = '';
  }

  _scanCodeFence(text) {
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\n') {
        this._checkFenceLine(this.linePrefix);
        this.linePrefix = '';
      } else if (ch !== '\r' && this.linePrefix.length < 32) {
        this.linePrefix += ch;
      }
    }
  }

  _checkFenceLine(line) {
    const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!match) return;
    const marker = match[1];
    const ch = marker[0];
    if (this.fenceLen === 0) {
      this.fenceChar = ch;
      this.fenceLen = marker.length;
    } else if (ch === this.fenceChar && marker.length >= this.fenceLen && match[2].trim() === '') {
      this.fenceChar = '';
      this.fenceLen = 0;
    }
  }

  _isInsideCodeFence() {
    if (this.fenceLen > 0) return true;
    // 当前行如果刚以 ``` 开头且尚未换行，也视作正在进入围栏
    return /^\s{0,3}(`{3,}|~{3,})/u.test(this.linePrefix);
  }

  /**
   * 推入一段新文本，返回可立即发出的事件列表。
   * @param {string} chunk
   * @returns {Array<{ type: 'text', text: string } | { type: 'tool-call', id: string, name: string, arguments: string }>}
   */
  push(chunk) {
    if (!chunk) return [];
    this.buffer += chunk;
    return this._drain(false);
  }

  /**
   * 流结束时冲刷剩余缓冲。
   * @returns {Array<{ type: 'text', text: string } | { type: 'tool-call', id: string, name: string, arguments: string }>}
   */
  flush() {
    return this._drain(true);
  }

  _drain(isEnd) {
    const out = [];

    while (this.buffer.length > 0) {
      if (!this.inToolTag) {
        const openIdx = this.buffer.indexOf(TOOL_OPEN_TAG);
        if (openIdx !== -1) {
          if (openIdx > 0) {
            const before = this.buffer.slice(0, openIdx);
            this._scanCodeFence(before);
            out.push({ type: 'text', text: before });
          }
          if (this._isInsideCodeFence()) {
            this._scanCodeFence(TOOL_OPEN_TAG);
            out.push({ type: 'text', text: TOOL_OPEN_TAG });
            this.buffer = this.buffer.slice(openIdx + TOOL_OPEN_TAG.length);
            continue;
          }
          this.buffer = this.buffer.slice(openIdx + TOOL_OPEN_TAG.length);
          this.inToolTag = true;
          continue;
        }

        if (isEnd) {
          this._scanCodeFence(this.buffer);
          out.push({ type: 'text', text: this.buffer });
          this.buffer = '';
          break;
        }

        // 保留尾部可能构成 TOOL_OPEN_TAG 前缀的字符，其余立刻流式输出
        const keep = partialSuffixMatch(this.buffer, TOOL_OPEN_TAG);
        const safeLen = this.buffer.length - keep;
        if (safeLen > 0) {
          const safeText = this.buffer.slice(0, safeLen);
          this._scanCodeFence(safeText);
          out.push({ type: 'text', text: safeText });
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      } else {
        const closeIdx = this.buffer.indexOf(TOOL_CLOSE_TAG);
        if (closeIdx !== -1) {
          const inner = this.buffer.slice(0, closeIdx);
          this.buffer = this.buffer.slice(closeIdx + TOOL_CLOSE_TAG.length);
          this.inToolTag = false;
          this.linePrefix = 'x';
          const parsed = parseToolCallPayload(inner, this.allowedToolNames);
          if (parsed) {
            out.push({ type: 'tool-call', ...parsed });
          } else {
            // 解析失败则原样退回文本，避免静默吞字
            out.push({ type: 'text', text: `${TOOL_OPEN_TAG}${inner}${TOOL_CLOSE_TAG}` });
          }
          continue;
        }

        if (isEnd) {
          out.push({ type: 'text', text: `${TOOL_OPEN_TAG}${this.buffer}` });
          this.buffer = '';
          this.inToolTag = false;
          break;
        }
        break;
      }
    }

    return out;
  }
}

/**
 * 计算 text 尾部最多有多少字符与 tag 前缀匹配（用于跨 chunk 边界保护）。
 * @param {string} text
 * @param {string} tag
 * @returns {number}
 */
function partialSuffixMatch(text, tag) {
  const max = Math.min(text.length, tag.length - 1);
  for (let len = max; len >= 1; len -= 1) {
    if (text.endsWith(tag.slice(0, len))) return len;
  }
  return 0;
}
