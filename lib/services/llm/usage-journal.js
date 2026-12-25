import { createHmac, randomBytes } from 'node:crypto';

// 只保留有用量回报的最近 64 次尝试。全局有界、按账号过滤，不记录提示、路径或会话 ID。
const MAX_ROWS = 64;
const prewarmStates = new Set(['title','disabled','empty','ready','joined','building','scheduled',
  'timeout','busy','failed','fallback','mismatch','noTemplate','invalid','expired','legacy']);
const restoreReasons = new Set(["exact","verified_template","proof_missing","template_missing","template_invalid","template_expired","cwd_mismatch","tag_mismatch","schema_mismatch","model_mismatch","effort_mismatch","prefix_changed","unsupported","rejected"]);
const fields = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];

export class UsageJournal {
  #rows = [];
  #sequence = 0;
  #markKey;

  // 只在同一实例和同一账号内比较。独立于绑定证明，绝不参与路由或持久化。
  mark(accountId, part, text) {
    if (!accountId || typeof text !== 'string' || text.length > 524288) return;
    try {
      this.#markKey ??= randomBytes(32);
      return createHmac('sha256', this.#markKey)
        .update(JSON.stringify([accountId, part])).update(text).digest('hex').slice(0, 12);
    } catch { return undefined; } // 诊断失败不阻断发问
  }

  list(accountId) {
    return this.#rows.filter(row => row.accountId === accountId)
      .map(({ accountId: _, ...rest }) => rest);
  }

  clear(accountId) {
    this.#rows = this.#rows.filter(row => row.accountId !== accountId);
  }

  begin(hostPurpose) {
    // DSH 常规对话不传 purpose。仅保存固定分类，不记录自定义用途、提示或会话标识。
    const purpose = hostPurpose == null ? 'conversation'
      : hostPurpose === 'session-title' ? 'session-title' : 'other';
    const turn = ++this.#sequence;
    let attempt = 0;
    let current;
    let total;
    let emitted = false;
    const complete = (status, phase) => {
      if (current) {
        current.status = status;
        if (status === 'success' && purpose === 'conversation' && current.kind === 'initial' &&
            current.attempt === 1 && ['answer', 'select', 'result', 'chain'].includes(phase)) {
          current.phase = phase;
        }
      }
      current = undefined;
    };
    return {
      start: (accountId, kind) => {
        complete('retried');
        const index = ++attempt;
        let reported = false;
        // 管理器在回包时记账，适配器消费流时也会看到同一份用量；每次尝试只接收一次。
        return (usage, prepareMs, context) => {
          if (reported || !usage) return;
          reported = true;
          if (!total) total = { ...usage };
          else for (const key of fields) {
            if (usage[key] != null) total[key] = (total[key] ?? 0) + usage[key];
          }
          if (!accountId) return;
          current = { accountId, turn, purpose, attempt: index, kind, status: 'pending',
            tokens: usage.totalTokens, at: Date.now() };
          // 只复制标准数值，不保留模型回包或诊断对象；思考已计入输出。
          for (const key of fields) {
            if (key !== 'totalTokens' && Number.isSafeInteger(usage[key]) && usage[key] >= 0) current[key] = usage[key];
          }
          if (Number.isSafeInteger(prepareMs) && prepareMs >= 0) current.prepareMs = prepareMs;
          if (['full', 'delta', 'repair'].includes(context?.mode) &&
            Number.isSafeInteger(context.textBytes) && context.textBytes >= 0) {
            current.context = { mode: context.mode, textBytes: context.textBytes };
            if (['new','matched','history','schema','busy','ambiguous'].includes(context.historyState)) {
              current.context.historyState = context.historyState;
            }
            for (const key of ['systemMark', 'toolsMark', 'deltaMark']) {
              if (typeof context[key] === 'string' && /^[a-f0-9]{12}$/.test(context[key])) current.context[key] = context[key];
            }
            if (restoreReasons.has(context.resumeReason)) current.context.resumeReason = context.resumeReason;
            if (context.cacheReadMissing === true) current.context.cacheReadMissing = true;
            if (['new', 'reuse', 'resume', 'restored', 'prewarm'].includes(context.sessionSource)) {
              current.context.sessionSource = context.sessionSource;
            }
            if (prewarmStates.has(context.prewarmState)) current.context.prewarmState = context.prewarmState;
            for (const key of ['toolCount', 'toolBytes', 'skillCount', 'skillBytes', 'systemBytes', 'newSessionMs',
              'initMs','authMs','backgroundResumeMs','warmAtPrompt','warmDeferred','writeMs','writeDoneMs','clockBytes','firstUpdateMs',
              'idleMs','liveReturn','capacityResume','closeWaitMs','resumeRpcMs','firstThoughtMs','historyHashMs','hintBytes',
              'runtimeBytes','timeBytes','userBytes','otherBytes','dedupCount','dedupBytes',
              'toolPrepMs','connectMs','configMs','resumeMs','resumeJoinMs','resumeDirectMs','resumeAppendBytes','joinMs','firstEventMs','firstTextMs','promptMs']) {
              if (Number.isSafeInteger(context[key]) && context[key] >= 0) current.context[key] = context[key];
            }
            Object.freeze(current.context);
          }
          this.#rows.unshift(current);
          if (this.#rows.length > MAX_ROWS) this.#rows.pop();
        };
      },
      complete,
      take: () => {
        if (!total || emitted) return undefined;
        emitted = true;
        return { type: 'usage', usage: total };
      },
    };
  }
}
