// 原图按十进制 MB；Base64 后的帧和队列按 MiB。256 MB 原图编码后约 325.52 MiB。
export const MAX_IMAGE_TURN_BYTES = 256_000_000;
export const LARGE_IMAGE_TURN_BYTES = 64 * 1024 * 1024;
export const MAX_ACP_PAYLOAD_BYTES = 48 * 1024 * 1024;
export const MAX_ACP_IMAGE_PAYLOAD_BYTES = 352 * 1024 * 1024;
export const MAX_ACP_QUEUED_WRITE_BYTES = 384 * 1024 * 1024;
export const ACP_CONTROL_RESERVE_BYTES = 64 * 1024;

// 大图按整个插件进程串行，而不是按账号或会话；小图和文字不进入队列。
// Set 使用插入顺序。正在等待的轮次取消时只移除自己，不放行下一个。
const largeTurns = new Set();

export function createImageTurnGuard(signal) {
  let ticket;
  let ended = false;
  const aborted = () => new DOMException('图片请求已取消', 'AbortError');
  function release() {
    if (ended) return;
    ended = true;
    signal?.removeEventListener('abort', release);
    if (!ticket) return;
    const head = largeTurns.values().next().value === ticket;
    largeTurns.delete(ticket);
    if (head) largeTurns.values().next().value?.resolve();
    else ticket.reject(aborted());
  }
  function acquire() {
    if (ended || signal?.aborted) throw aborted();
    if (!ticket) {
      ticket = Promise.withResolvers();
      largeTurns.add(ticket);
      signal?.addEventListener('abort', release, { once: true });
      if (largeTurns.size === 1) ticket.resolve();
    }
    return ticket.promise;
  }
  return { acquire, release };
}

export function declaredImageBytes(block) {
  const a = block?.attachment;
  const bytes = a?.size ?? a?.byteLength ?? a?.sizeBytes ?? a?.bytes ?? a?.byteSize;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export function needsLargeImageSlot(images) {
  let total = 0;
  for (const image of images) {
    const size = declaredImageBytes(image);
    if (size === undefined) return true;
    total += size;
    if (total > LARGE_IMAGE_TURN_BYTES) return true;
  }
  return false;
}

export function base64EncodedBytes(rawBytes) {
  return 4 * Math.ceil(rawBytes / 3);
}

export function acpPayloadTooLargeError(limit = MAX_ACP_PAYLOAD_BYTES) {
  const error = new Error(`Antigravity ACP 单条请求超过 ${limit / 1024 / 1024} MiB 传输上限（图片会经 Base64 编码，请缩减图片或文字）。`);
  error.code = 'ACP_WRITE_TOO_LARGE';
  return error;
}

// 只用于读图前的保守预检；最终仍以完整 JSON-RPC UTF-8 字节数为准。
export function estimatePromptBytes(text, imageBlocks) {
  let bytes = Buffer.byteLength(JSON.stringify(String(text ?? '')), 'utf8') + 512;
  for (const block of imageBlocks) {
    const size = declaredImageBytes(block);
    if (size !== undefined) {
      bytes += base64EncodedBytes(size) + 256;
    }
  }
  return bytes;
}

// 仅信任本地编码且未被改写的 Base64。弱引用不延长图片块的生命周期。
const largeImages = new WeakMap();

export function encodeAcpImage(buf, mimeType) {
  const image = { type: 'image', data: Buffer.prototype.toString.call(buf, 'base64'), mimeType };
  if (image.data.length >= 1024 * 1024) largeImages.set(image, image.data);
  return image;
}

// 中文提示会让整帧字符串扩为双字节。仅序列化外壳，Base64 直接写入同一个 UTF-8 帧。
export function serializeAcpRequest(message, limit) {
  const prompt = message.method === 'session/prompt' && message.params?.prompt;
  if (!Array.isArray(prompt) || !prompt.some(block => largeImages.has(block))) {
    return JSON.stringify(message) + '\n';
  }
  const images = [];
  const json = JSON.stringify(message, function (key, value) {
    if (key === 'data' && typeof value === 'string' && largeImages.get(this) === value) {
      images.push(value);
      return '';
    }
    return value;
  }) + '\n';
  // 字符串里的引号会被 JSON 转义。扩展字段若也有空 data，则回退通用序列化。
  const slot = '"data":""';
  const parts = json.split(slot);
  if (parts.length !== images.length + 1) return JSON.stringify(message) + '\n';
  const bytes = Buffer.byteLength(json) + images.reduce((sum, data) => sum + data.length, 0);
  if (bytes > limit) throw acpPayloadTooLargeError(limit);
  const payload = Buffer.allocUnsafe(bytes);
  let offset = 0;
  for (let i = 0; i < images.length; i++) {
    offset += payload.write(parts[i] + '"data":"', offset);
    offset += payload.write(images[i], offset);
    offset += payload.write('"', offset);
  }
  offset += payload.write(parts.at(-1), offset);
  if (offset !== bytes) throw new Error('ACP 图片请求编码长度不一致');
  return payload;
}
