import { randomUUID } from 'node:crypto';
import { tagPair } from './constants.js';

/**
 * 对 LLM 偶发输出的小瑕疵 JSON 做保守修复：
 * 1. 将字符串字面量内部未转义的裸换行/制表符转义；
 * 2. 去除对象或数组末尾多余的尾逗号。
 * @param {string} raw
 * @returns {string}
 */
export function repairCommonJsonIssues(raw) {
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
      if (ch === '"') {
        inString = true;
        out += ch;
      } else if (ch === ',') {
        // 仅在字符串字面量外部剥离对象/数组末尾多余尾逗号，绝不触碰字符串内的代码文本
        let j = i + 1;
        while (j < raw.length && /\s/u.test(raw[j])) j += 1;
        if (j < raw.length && (raw[j] === '}' || raw[j] === ']')) {
          continue;
        }
        out += ch;
      } else {
        out += ch;
      }
    }
  }
  return out;
}

/**
 * 解析一个 <dsh_tool_call>...</dsh_tool_call> 内部的 JSON 负载。
 * @param {string} rawInner
 * @param {Set<string> | undefined} allowedToolNames
 * @returns {{ id: string, name: string, arguments: string } | undefined}
 */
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
  const id =
    typeof parsed.id === 'string' && parsed.id.trim()
      ? parsed.id.trim()
      : `agy_call_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;

  return { id, name: toolName, arguments: argsString };
}

/**
 * 计算 text 尾部最多有多少字符与 tag 前缀匹配（用于跨 chunk 边界保护）。
 * @param {string} text
 * @param {string} tag
 * @returns {number}
 */
export function partialSuffixMatch(text, tag) {
  const max = Math.min(text.length, tag.length - 1);
  if (max <= 0) return 0;
  // 快速短路：绝大多数流式文本尾部不含 tag 首字符（'<'），一步零分配返回 0
  const windowStart = text.length - max;
  let pos = text.indexOf(tag[0], windowStart);
  while (pos !== -1) {
    const len = text.length - pos;
    let matched = true;
    for (let i = 1; i < len; i += 1) {
      if (text.charCodeAt(pos + i) !== tag.charCodeAt(i)) {
        matched = false;
        break;
      }
    }
    if (matched) return len;
    pos = text.indexOf(tag[0], pos + 1);
  }
  return 0;
}

/**
 * 流式增量解析器：实时将混合文本拆分为普通 text 与结构化 tool-call 事件，
 * 正确处理 <dsh_tool_call> 标签被跨 chunk 截断的边界情况。
 */
export class ToolCallStreamParser {
  /**
   * @param {string[] | undefined} allowedTools
   * @param {{ toolTag?: string, deferMalformed?: boolean }} [options]
   */
  constructor(allowedTools, options = {}) {
    this.allowedToolNames =
      Array.isArray(allowedTools) && allowedTools.length > 0 ? new Set(allowedTools) : undefined;
    const pair = tagPair(options.toolTag);
    this.openTag = pair.open;
    this.closeTag = pair.close;
    this.deferMalformed = options.deferMalformed === true;
    this.buffer = '';
    this.inToolTag = false;
    /** Markdown 围栏代码块状态（处于 ``` / ~~~ 内时忽略工具标签，防止示例误触发） */
    this.atLineStart = true;
    this.inCodeFence = false;
    this.fenceChar = '';
    this.fenceLen = 0;
    /** 标签内部已确认不含 closeTag 的分段缓存，避免超大 tool-call 逐 chunk 反复 indexOf 引发 O(n^2) 与 V8 rope flatten */
    this.toolChunks = [];
  }

  /**
   * 尝试消费行首的潜在围栏行（返回 'handled' | 'need-more' | 'none'）。
   * @param {boolean} isEnd
   * @param {Array<any>} out
   */
  _tryConsumeLineStartFence(isEnd, out) {
    if (!this.atLineStart || this.buffer.length === 0) return 'none';
    const leadMatch = /^ {0,3}/u.exec(this.buffer);
    const leadLen = leadMatch ? leadMatch[0].length : 0;
    if (leadLen === this.buffer.length) {
      return isEnd ? 'none' : 'need-more';
    }
    const ch = this.buffer[leadLen];
    if (ch !== '`' && ch !== '~') return 'none';

    const nlIdx = this.buffer.indexOf('\n');
    if (nlIdx === -1 && !isEnd) {
      return 'need-more';
    }
    const lineEnd = nlIdx === -1 ? this.buffer.length : nlIdx + 1;
    const rawLine = this.buffer.slice(0, lineEnd);
    const stripped = rawLine.replace(/\r?\n$/u, '');
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(stripped);
    if (!fenceMatch) return 'none';

    const marker = fenceMatch[1];
    const rest = fenceMatch[2];
    if (!this.inCodeFence) {
      if (marker[0] === '`' && rest.includes('`')) return 'none';
      this.inCodeFence = true;
      this.fenceChar = marker[0];
      this.fenceLen = marker.length;
    } else if (marker[0] === this.fenceChar && marker.length >= this.fenceLen && /^[ \t]*$/u.test(rest)) {
      this.inCodeFence = false;
      this.fenceChar = '';
      this.fenceLen = 0;
    }

    out.push({ type: 'text', text: rawLine });
    this.buffer = this.buffer.slice(lineEnd);
    this.atLineStart = rawLine.endsWith('\n');
    return 'handled';
  }

  _emitText(out, text) {
    if (!text) return;
    out.push({ type: 'text', text });
    this.atLineStart = text.endsWith('\n');
  }

  /**
   * 推入一段新文本，返回可立即发出的事件列表。
   * @param {string} chunk
   */
  push(chunk) {
    if (!chunk) return [];
    this.buffer += chunk;
    return this._drain(false);
  }

  /**
   * 流结束时冲刷剩余缓冲。
   */
  flush() {
    return this._drain(true);
  }

  _drain(isEnd) {
    const out = [];

    while (this.buffer.length > 0 || (isEnd && this.inToolTag)) {
      if (!this.inToolTag) {
        if (this.atLineStart) {
          const fenceRes = this._tryConsumeLineStartFence(isEnd, out);
          if (fenceRes === 'handled') continue;
          if (fenceRes === 'need-more') break;
        }

        if (this.inCodeFence) {
          const nlIdx = this.buffer.indexOf('\n');
          if (nlIdx !== -1) {
            this._emitText(out, this.buffer.slice(0, nlIdx + 1));
            this.buffer = this.buffer.slice(nlIdx + 1);
            continue;
          }
          this._emitText(out, this.buffer);
          this.buffer = '';
          break;
        }

        const openIdx = this.buffer.indexOf(this.openTag);
        const nlIdx = this.buffer.indexOf('\n');
        if (nlIdx !== -1 && (openIdx === -1 || nlIdx < openIdx)) {
          this._emitText(out, this.buffer.slice(0, nlIdx + 1));
          this.buffer = this.buffer.slice(nlIdx + 1);
          continue;
        }

        if (openIdx !== -1) {
          if (openIdx > 0) {
            this._emitText(out, this.buffer.slice(0, openIdx));
          }
          this.buffer = this.buffer.slice(openIdx + this.openTag.length);
          this.inToolTag = true;
          this.atLineStart = false;
          this.toolChunks = [];
          continue;
        }

        if (isEnd) {
          this._emitText(out, this.buffer);
          this.buffer = '';
          break;
        }

        // 保留尾部可能构成 openTag 前缀的字符，其余立刻流式输出
        const keep = partialSuffixMatch(this.buffer, this.openTag);
        const safeLen = this.buffer.length - keep;
        if (safeLen > 0) {
          this._emitText(out, this.buffer.slice(0, safeLen));
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      } else {
        const closeIdx = this.buffer.indexOf(this.closeTag);
        if (closeIdx !== -1) {
          const tail = this.buffer.slice(0, closeIdx);
          const inner = this.toolChunks.length > 0 ? `${this.toolChunks.join('')}${tail}` : tail;
          this.toolChunks = [];
          this.buffer = this.buffer.slice(closeIdx + this.closeTag.length);
          this.inToolTag = false;
          const parsed = parseToolCallPayload(inner, this.allowedToolNames);
          if (parsed) {
            out.push({ type: 'tool-call', ...parsed });
          } else {
            const raw = `${this.openTag}${inner}${this.closeTag}`;
            if (this.deferMalformed) {
              out.push({ type: 'malformed-tool-call', raw });
            } else {
              // 解析失败则原样退回文本，避免静默吞字
              out.push({ type: 'text', text: raw });
            }
          }
          continue;
        }

        if (isEnd) {
          const inner = this.toolChunks.length > 0 ? `${this.toolChunks.join('')}${this.buffer}` : this.buffer;
          const raw = `${this.openTag}${inner}`;
          this.toolChunks = [];
          this.buffer = '';
          this.inToolTag = false;
          if (this.deferMalformed) {
            out.push({ type: 'malformed-tool-call', raw });
          } else {
            out.push({ type: 'text', text: raw });
          }
          break;
        }

        // 仅保留尾部最多 closeTag.length - 1 字符在短 buffer 中匹配，其余安全转入 toolChunks，保持严格 O(n)
        const keep = partialSuffixMatch(this.buffer, this.closeTag);
        const safeLen = this.buffer.length - keep;
        if (safeLen > 0) {
          this.toolChunks.push(this.buffer.slice(0, safeLen));
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      }
    }

    return out;
  }
}
