import { randomUUID } from 'node:crypto';

export const DEFAULT_TOOL_TAG = 'dsh_tool_call';
export const TOOL_OPEN_TAG = `<${DEFAULT_TOOL_TAG}>`;
export const TOOL_CLOSE_TAG = `</${DEFAULT_TOOL_TAG}>`;
export const MAX_TOOL_RESULT_CHARS = 200000;

/** 超长会话重建归档门槛：总历史字符 > 150K、保留最近 5 轮原文、单条 > 8K 落盘留路径指针 */
export const ARCHIVE_TOTAL_THRESHOLD = 150_000;
export const ARCHIVE_KEEP_RECENT_TURNS = 5;
export const ARCHIVE_ITEM_MIN_CHARS = 8_000;

/**
 * 为单个 ACP 会话生成带短随机后缀的防碰撞工具标签（如 dsh_call_a7f2），
 * 避免正文/文档中出现固定标签字面量导致误触发。
 * @returns {string}
 */
export function createSessionToolTag() {
  return `dsh_call_${randomUUID().replace(/-/gu, '').slice(0, 4)}`;
}

/** 进程级高熵稳定工具标签：保持对外部不可预测的同时解锁跨会话 Prefix KV Cache 复用 */
let processToolTag = createSessionToolTag();

export function getProcessToolTag() {
  return processToolTag;
}

export function rotateProcessToolTag() {
  processToolTag = createSessionToolTag();
  return processToolTag;
}

export function tagPair(toolTag = DEFAULT_TOOL_TAG) {
  const name = typeof toolTag === 'string' && /^[a-z0-9_]+$/iu.test(toolTag) ? toolTag : DEFAULT_TOOL_TAG;
  return { name, open: `<${name}>`, close: `</${name}>` };
}
