import { base64EncodedBytes, declaredImageBytes, encodeAcpImage, LARGE_IMAGE_TURN_BYTES, MAX_IMAGE_TURN_BYTES } from '../../core/acp-write-budget.js';

// 窗口仅限制同时在读的原图和编码开销，不把待写队列当作进程内存上限。
const READ_WINDOW = 32 * 1024 * 1024;
const ENCODE_WINDOW = base64EncodedBytes(READ_WINDOW);
const IMAGE_READ_CONCURRENCY = 4;

function batchEnd(blocks, start) {
  let raw = 0;
  let encoded = 0;
  let end = start;
  while (end < blocks.length && end - start < IMAGE_READ_CONCURRENCY) {
    const bytes = declaredImageBytes(blocks[end]);
    if (bytes === undefined) break;
    raw += bytes;
    encoded += base64EncodedBytes(bytes);
    if (raw > READ_WINDOW || encoded > ENCODE_WINDOW) break;
    end++;
  }
  // 单张超出并发窗口或未知大小：独占本批，不改变整轮 256 MB 上限。
  return Math.max(start + 1, end);
}

// 在占用热条目或创建会话之前检查已知图片总量；未知大小仍以读取结果为准。
export function collectTurnImages(messages, readImage) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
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
  let declared = 0;
  for (const block of imageBlocks) {
    declared += declaredImageBytes(block) ?? 0;
    if (declared > MAX_IMAGE_TURN_BYTES) throw imageLimitError();
  }
  if (imageBlocks.length && typeof readImage !== 'function') {
    throw imageReadError(new Error('图片读取器不可用'));
  }
  return imageBlocks;
}

function imageLimitError() {
  return new Error('本轮图片总大小超过 ' + MAX_IMAGE_TURN_BYTES / 1_000_000 + ' MB 上限（本轮所有图片合计）。');
}

function imageReadError(cause) {
  const error = new Error('图片读取失败或缺少可用图片类型，本轮未发送。请重新添加图片后重试。', { cause });
  error.code = 'ACP_IMAGE_UNAVAILABLE';
  return error;
}

export async function extractAcpImages(messages, readImage, signal) {
  return readTurnImages(collectTurnImages(messages, readImage), readImage, signal);
}

export async function readTurnImages(imageBlocks, readImage, signal, guard) {
  if (imageBlocks.length === 0) return [];

  // 限制并发与整轮原始图片大小；超限明确报错，不把大图静默丢弃。
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const loadedList = new Array(imageBlocks.length);
  let totalBytes = 0;
  let firstError;
  const readWithAbort = (block) => new Promise((resolve, reject) => {
    if (controller.signal.aborted) {
      reject(new DOMException('图片读取已取消', 'AbortError'));
      return;
    }
    const settle = (callback, value) => {
      controller.signal.removeEventListener('abort', onCancel);
      callback(value);
    };
    const onCancel = () => settle(reject, new DOMException('图片读取已取消', 'AbortError'));
    controller.signal.addEventListener('abort', onCancel, { once: true });
    try {
      Promise.resolve(readImage(block, controller.signal)).then(
        (value) => settle(resolve, value),
        (error) => settle(reject, error),
      );
    } catch (error) {
      settle(reject, error);
    }
  });
  const readOne = async index => {
    const block = imageBlocks[index];
    try {
      if (controller.signal.aborted) throw new DOMException('图片读取已取消', 'AbortError');
      const loaded = await readWithAbort(block);
      if (controller.signal.aborted) throw new DOMException('图片读取已取消', 'AbortError');
      if (loaded?.data?.byteLength > 0 && typeof loaded.mimeType === 'string' &&
          /^image\/[a-z0-9.+-]+$/iu.test(loaded.mimeType.trim())) {
        if (totalBytes + Number(loaded.data.byteLength) > MAX_IMAGE_TURN_BYTES) {
          throw imageLimitError();
        }
        const data = loaded.data;
        // Uint8Array 仅借用当前视图，同步编码后不再引用原始字节。
        const buf = Buffer.isBuffer(data) ? data
          : data instanceof Uint8Array && data.buffer instanceof ArrayBuffer
            ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
            : Buffer.from(data);
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_IMAGE_TURN_BYTES) {
          throw imageLimitError();
        }
        // 大小由宿主提供；若申报偏小，在实际跨过阈值后、编码前补取同一轮名额。
        if (guard && totalBytes > LARGE_IMAGE_TURN_BYTES) {
          await guard.acquire();
          if (controller.signal.aborted) throw new DOMException('图片读取已取消', 'AbortError');
        }
        loadedList[index] = encodeAcpImage(buf, loaded.mimeType);
      } else {
        throw new Error('图片内容为空或图片类型不可用');
      }
    } catch (err) {
      if (!firstError) {
        firstError = err?.name === 'AbortError' || signal?.aborted ||
          /图片总大小超过/u.test(String(err?.message)) ? err : imageReadError(err);
        controller.abort(firstError);
      }
    }
  };
  try {
    for (let start = 0; start < imageBlocks.length && !firstError;) {
      const end = batchEnd(imageBlocks, start);
      await Promise.all(Array.from({ length: end - start }, (_, offset) => readOne(start + offset)));
      start = end;
    }
    if (firstError) throw firstError;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return loadedList.filter(Boolean);
}
