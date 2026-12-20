// 只为已经进入配置尾声，或接近上一次同连接建会话耗时的任务提供短接管窗口。
// 空白会话只交付一次；取消只释放等待者，绝不向后台会话发送 prompt。
const JOIN_MS = 120;

export function matchesFlight(flight, query) {
  return flight && !flight.offer && flight.valid() &&
    flight.systemToolsHash === query.systemToolsHash && flight.cwd === query.cwd &&
    flight.model === query.model && flight.reasoningEffort === query.reasoningEffort &&
    flight.thinkingConfigOptionId === query.thinkingConfigOptionId;
}

export function claimFlight(flight, query, signal, timing) {
  if (!matchesFlight(flight, query) || flight.toolTag !== query.toolTag) {
    timing.prewarmState = flight.offer ? 'busy' : 'mismatch';
    return;
  }
  const start = performance.now();
  if (!flight.configuring && !(flight.expectedMs > JOIN_MS &&
      Math.abs(start - flight.started - flight.expectedMs) <= JOIN_MS)) {
    timing.prewarmState = 'building';
    return;
  }
  return new Promise((resolve, reject) => {
    const finish = (state, entry) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      flight.offer = undefined;
      flight.cancelWait = undefined;
      timing.joinMs = Math.round(performance.now() - start);
      timing.prewarmState = state;
      if (state === 'cancelled') reject(new DOMException('预热等待已取消', 'AbortError'));
      else resolve(entry);
    };
    const abort = () => finish('cancelled');
    flight.cancelWait = abort;
    const timer = setTimeout(() => finish('timeout'), JOIN_MS);
    flight.offer = entry => {
      if (!entry || !flight.valid() || (query.model && entry.model !== query.model) ||
          (query.reasoningEffort && entry.reasoningEffort !== query.reasoningEffort)) {
        finish('fallback');
        return false;
      }
      finish('joined', entry);
      return true;
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}
