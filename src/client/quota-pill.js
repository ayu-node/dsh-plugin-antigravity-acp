const { React, ReactDOM, h } = __host;
const { callApi, theme, styles, formatCompactTokens } = __localRequire("api-and-theme.js");
const quotaStore = __localRequire("quota-store.js");
const {
  QUOTA_GROUPS,
  QUOTA_PERIOD_LABELS,
  QUOTA_PERIOD_SHORT,
  sharedQuotaListeners,
  beginSharedMutation,
  isCurrentSharedMutation,
  isCurrentQuotaResponse,
  isNewerQuota,
  syncQuotaAccount,
  updateSharedQuotaCache,
  loadSharedQuota,
  clearSharedQuotaCache,
  quotaToneColor,
  formatQuotaReset,
  formatQuotaFreshness,
  resolveActiveModelId,
  resolveQuotaGroupForModel,
  renderQuotaProgress,
} = quotaStore;

function formatExactNumber(value) {
  return (Number(value) || 0).toLocaleString("en-US");
}

function shortTierLabel(tierName) {
  const raw = String(tierName || "").trim();
  if (!raw) return "Antigravity";
  if (/ultra/iu.test(raw)) return "Ultra";
  if (/pro/iu.test(raw)) return "Pro";
  if (/free/iu.test(raw)) return "Free";
  return raw.length > 14 ? `${raw.slice(0, 14)}…` : raw;
}

function computeCacheHitRate(bucket) {
  if (!bucket) return null;
  const denom = (bucket.inputTokens || 0) + (bucket.cacheReadTokens || 0) + (bucket.cacheWriteTokens || 0);
  if (denom <= 0) return null;
  return Math.round(((bucket.cacheReadTokens || 0) / denom) * 100);
}

function resolveActiveProvider(modelSelection) {
  if (!modelSelection || typeof modelSelection !== "object") return "";
  const candidate =
    modelSelection.next?.provider ||
    modelSelection.pending?.provider ||
    modelSelection.current?.provider ||
    modelSelection.selected?.provider ||
    modelSelection.lastUsed?.provider ||
    modelSelection.provider ||
    "";
  return typeof candidate === "string" ? candidate.trim() : "";
}

// 切号响应已有新账号的用量。/usage 只负责后续校准，失败时不能继续沿用旧账号身份。
function usageFromAccountSnapshot(snapshot, previous) {
  const { activeAccountId, auth, usage, settings, accounts = [] } = snapshot;
  const active = accounts.find((a) => a.id === activeAccountId);
  if (!active || !auth) return null;
  const summaries = new Map(previous?.accounts?.map((a) => [a.id, a]));
  return {
    accountId: activeAccountId,
    accountLabel: active.label,
    authenticated: auth.authenticated,
    authVerificationPending: auth.verificationPending,
    tierName: auth.tierName,
    usage,
    autoFailoverEnabled: settings?.autoFailoverEnabled,
    accounts: accounts.map(({ id, label }) => ({
      ...summaries.get(id), id, label, isActive: id === activeAccountId,
      ...(id === activeAccountId ? {
        authenticated: auth.authenticated, authVerificationPending: auth.verificationPending, quota: snapshot.quota,
      } : {}),
    })),
  };
}

// ACP 规范化会省略 0；有诊断上下文时，未回报或无效读数另标 cacheReadMissing。
function attemptCacheRead(item) {
  if (item.context?.cacheReadMissing === true) return null;
  const read = item.cacheReadTokens;
  if (read === undefined) return 0;
  return Number.isSafeInteger(read) && read >= 0 ? read : null;
}

function attemptDetails(item) {
  if (!Number.isSafeInteger(item.inputTokens) || !Number.isSafeInteger(item.outputTokens)) return null;
  const n = formatExactNumber;
  const read = attemptCacheRead(item);
  const missing = read === null;
  const hit = missing ? null : computeCacheHitRate(item);
  const fields = ["未缓存 " + n(item.inputTokens), missing ? "缓存读取未回报" : "读 " + n(read), "写 " + n(item.cacheWriteTokens),
    "输出 " + n(item.outputTokens) + (item.reasoningTokens ? "（含思考 " + n(item.reasoningTokens) + "）" : "")];
  if (hit !== null) fields.push("读命中 " + hit + "%");
  if (item.context && item.inputTokens > 0 && read === 0) fields.push("缓存零命中");
  if (Number.isSafeInteger(item.prepareMs)) fields.push("发送准备 " + n(item.prepareMs) + " ms");
  return h("span", { style: { ...styles.muted, flexBasis: "100%", overflowWrap: "anywhere" } }, fields.join(" · "));
}

const restoreLabels = {
  "exact": "原前缀一致",
  "verified_template": "原模板校验通过",
  "proof_missing": "缺少绑定证明",
  "template_missing": "无可用模板",
  "template_invalid": "模板无效",
  "template_expired": "模板过期",
  "cwd_mismatch": "工作目录不同",
  "tag_mismatch": "工具标签不同",
  "schema_mismatch": "系统或工具不同",
  "model_mismatch": "模型不同",
  "effort_mismatch": "思考等级不同",
  "prefix_changed": "前缀内容不同",
  "unsupported": "CLI 不支持追加",
  "rejected": "CLI 拒绝追加"
};

const phaseNames = { answer: "普通作答", select: "工具发起", result: "回传作答", chain: "回传再调用" };
function contextDetails(context, phase) {
  if (!context || !Number.isSafeInteger(context.textBytes)) return null;
  const n = formatExactNumber;
  const mode = context.mode === "full" ? "完整" : context.mode === "delta" ? "增量" : "纠错";
  const parts = ["上下文诊断 · " + mode + "文本 " + n(context.textBytes) + " B"];
  if (Object.hasOwn(phaseNames, phase)) parts.push(phaseNames[phase]);
  const joined = Number.isSafeInteger(context.resumeJoinMs) && context.resumeJoinMs >= 0;
  const direct = Number.isSafeInteger(context.resumeDirectMs) && context.resumeDirectMs >= 0;
  let resume = "恢复";
  if (joined && direct) resume = "预恢复转前台（后台 " + n(context.resumeJoinMs) + " ms，前台 " + n(context.resumeDirectMs) + " ms）";
  else if (joined) resume = "等待预恢复";
  else if (direct) resume = "前台恢复";
  const source = { new: "新建", reuse: "续用", resume, restored: "已预恢复", prewarm: "命中预热" }[context.sessionSource];
  if (source) parts.push("会话" + source + (Number.isSafeInteger(context.newSessionMs) ? " " + n(context.newSessionMs) + " ms" : ""));
  if (context.sessionSource === "resume" && joined && !direct) {
    parts.push("前台等候预恢复 " + n(context.resumeJoinMs) + " ms");
    if (Number.isSafeInteger(context.backgroundResumeMs) && context.backgroundResumeMs >= context.resumeJoinMs) {
      parts.push("加入前已执行约 " + n(context.backgroundResumeMs - context.resumeJoinMs) + " ms");
    }
  }
  if (context.idleMs >= 60000) parts.push("闲置 " + n(Math.floor(context.idleMs / 60000)) + " 分钟");
  if (Object.hasOwn(restoreLabels, context.resumeReason)) {
    parts.push((context.resumeAppendBytes ? "恢复依据：" : "轻量回退：") + restoreLabels[context.resumeReason]);
  }
  const history = { matched: "历史匹配", history: "历史或分支不符", schema: "系统或工具不同",
    new: "无可用历史", busy: "历史占用中", ambiguous: "历史匹配不唯一" };
  if (Object.hasOwn(history, context.historyState)) parts.push(history[context.historyState]);
  for (const [key, label] of [["systemMark", "系统"], ["toolsMark", "工具"], ["deltaMark", "增量"]]) {
    if (typeof context[key] === "string" && /^[a-f0-9]{12}$/.test(context[key])) {
      parts.push(label + " " + context[key]);
    }
  }
  if (context.liveReturn === 1) parts.push("闲置直连");
  if (context.capacityResume === 1) parts.push("容量回访");
  if (context.resumeMs >= 10000) parts.push("恢复等待较长");
  if (context.firstTextMs >= 10000) parts.push("等待首文本较长");
  const warm = {
    title: "标题独立", disabled: "预热关闭", empty: "无预热", ready: "已就绪", joined: "预热接管",
    building: "预热创建中", scheduled: "预热待启动", timeout: "接管等待到期", busy: "已有接管者",
    failed: "预热失败", fallback: "接管回退", mismatch: "预热条件不同", noTemplate: "无启动模板",
    invalid: "模板无效", expired: "预热过期", legacy: "旧模板跳过"
  }[context.prewarmState];
  if (warm && context.prewarmState !== "ready") parts.push(warm);
  if (context.warmAtPrompt === 1) parts.push("发问时预热在途");
  else if (context.warmAtPrompt === 0) parts.push("发问时无在途预热");
  if (context.warmDeferred === 1) parts.push("备用预热让行");
  for (const [k,label] of [["initMs","CLI 初始化全程"],["authMs","认证全程"],["backgroundResumeMs","预恢复全程"],
    ["joinMs","接管等待"],["toolPrepMs","工具整理"],["historyHashMs","历史校验"],["connectMs","连接等待"],
    ["resumeMs","恢复等待"],["closeWaitMs","其中等待关闭"],["resumeRpcMs","其中恢复调用"],["configMs","模型配置"],["writeMs","提交写入"],["writeDoneMs","管道写完"],["firstUpdateMs","首通知"],["firstEventMs","首事件"],["firstThoughtMs","首思考"],["firstTextMs","ACP 首文本"],["promptMs","请求"]]) {
    if (Number.isSafeInteger(context[k]) && context[k] >= 0) parts.push(label + " " + n(context[k]) + " ms");
  }
  if (context.resumeAppendBytes) parts.push("恢复追加 " + n(context.resumeAppendBytes) + " B");
  if (context.toolCount) parts.push("工具 " + n(context.toolCount) + " 项 " + n(context.toolBytes) + " B");
  if (context.skillCount) parts.push("技能 " + n(context.skillCount) + " 项 " + n(context.skillBytes) + " B");
  for (const [key, label] of [["runtimeBytes","运行环境"],["timeBytes","时间上下文"],["userBytes","用户消息"],
    ["clockBytes","时钟更新"],["otherBytes","其他增量"],["hintBytes","工具提醒"]]) {
    if (context[key]) parts.push(label + " " + n(context[key]) + " B");
  }
  for (const [label, start, end] of [
    ["提交至首事件", 0, context.firstEventMs],
    ["首事件至首文本", context.firstEventMs, context.firstTextMs],
    ["首文本至完成", context.firstTextMs, context.promptMs],
  ]) {
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start) {
      parts.push(label + " " + n(end - start) + " ms");
    }
  }
  if (context.dedupCount) parts.push("去重 " + n(context.dedupCount) + " 项 " + n(context.dedupBytes) + " B");
  if (context.systemBytes) parts.push("系统 " + n(context.systemBytes) + " B");
  return h("span", { style: { ...styles.muted, flexBasis: "100%", overflowWrap: "anywhere" } }, parts.join(" · "));
}

// 汇总沿用已有账号窗口，不追加轮询或采样存储。小样本分位数取最近秩。
function performanceSummary(rows) {
  const valid = x => Number.isSafeInteger(x) && x >= 0;
  const times = [], startup = [], waiting = [], ready = [], direct = [], capacity = [];
  const phases = { answer: [], select: [], result: [], chain: [] };
  let misses = 0, known = 0, appended = 0, fallback = 0;
  for (const row of rows.slice(0, 8)) {
    const c = row.context;
    if (!c || row.purpose !== "conversation" || row.kind !== "initial" ||
        row.attempt !== 1 || row.status !== "success") continue;
    const read = attemptCacheRead(row);
    if (read !== null && valid(row.inputTokens) && (row.inputTokens || read)) {
      known++;
      if (read === 0) misses++;
    }
    if (Object.hasOwn(restoreLabels, c.resumeReason)) {
      if (c.resumeAppendBytes > 0) appended++;
      else fallback++;
    }
    if (!valid(row.prepareMs) || !valid(c.firstTextMs)) continue;
    const elapsed = row.prepareMs + c.firstTextMs;
    times.push(elapsed);
    if (Object.hasOwn(phases, row.phase)) phases[row.phase].push(elapsed);
    if (valid(c.initMs)) startup.push(elapsed);
    if (c.capacityResume === 1) capacity.push(elapsed);
    else if (c.sessionSource === "resume" && valid(c.resumeDirectMs)) direct.push(elapsed);
    else if (c.sessionSource === "restored") ready.push(elapsed);
    else if (c.sessionSource === "resume" && valid(c.resumeJoinMs) && !valid(c.resumeDirectMs)) waiting.push(elapsed);
  }
  const parts = [];
  if (times.length) {
    times.sort((a, b) => a - b);
    const pct = p => formatExactNumber(times[Math.ceil(times.length * p) - 1]) + " ms";
    parts.push("准备＋首文本 " + times.length + " 次", "P50 " + pct(0.5), "P95 " + pct(0.95));
    const cohorts = [["连接首问", startup], ["等待预恢复", waiting], ["已预恢复", ready], ["前台恢复", direct], ["容量回访", capacity]];
    for (const [key, group] of Object.entries(phases)) cohorts.push([phaseNames[key], group]);
    for (const [label, group] of cohorts) {
      if (!group.length) continue;
      const mean = Math.round(group.reduce((a, b) => a + b, 0) / group.length);
      parts.push(label + "均值 " + formatExactNumber(mean) + " ms（" + group.length + " 次）");
    }
  }
  if (known) parts.push("缓存零命中 " + misses + "/" + known);
  if (appended || fallback) parts.push("恢复追加 " + appended + " 次", "轻量回退 " + fallback + " 次");
  if (!parts.length) return null;
  return h("div", { style: { ...styles.muted, margin: "5px 0" } },
    "常规对话首次成功调用 · " + parts.join(" · "));
}

function recentUsageDetails(rows) {
  if (!rows?.length) return null;
  const titles = rows.filter(row => row.purpose === "session-title");
  const purposeLabel = value => value === "session-title" ? "自动标题"
    : value === "conversation" ? "常规对话" : value === "other" ? "其他辅助" : "来源未标注";
  const kinds = { initial: "首次", repair: "工具纠错", rebuild: "会话重建", failover: "容灾" };
  const status = { pending: "处理中", success: "成功", failed: "失败", retried: "已重试", cancelled: "已取消" };
  return h("details", { style: { borderTop: `1px solid ${theme.borderSubtle}`, paddingTop: 6 } },
    h("summary", { style: { cursor: "pointer" } }, "最近用量明细（本次运行）"),
    performanceSummary(rows),
    titles.length ? h("div", { style: styles.muted }, "本列表标题小计：" + titles.length + " 笔 · " +
      formatExactNumber(titles.reduce((sum, row) => sum + row.tokens, 0)) + " Token（已计入总量）") : null,
    h("div", { style: { ...styles.muted, margin: "5px 0" } },
      "仅列当前账号最近 8 次有用量回报的尝试。调用按本次运行编号，并非聊天轮次。账号用量包含标题，取消或失败也可能消耗 Token。会话恢复不保证模型缓存命中。读命中按缓存读取占全部输入的比例计算。发送准备含会话就绪及读图，不含模型回复。首事件（思考或文本）、ACP 首文本、请求完成均从发送起计，不能相加。首文本可能是工具协议，不等于界面正文。上下文诊断为本次桥接文本的 UTF-8 字节，不含附件、官方内部提示和已复用的前缀，不代表 Token。技能只统计已核对的目录。分组均值为准备＋首文本，不含宿主执行工具的时间。回传再调用单列，前台等候包含在恢复等待内。统计限上述窗口，连接首问与恢复分组可重叠，首文本可能含工具协议，未回报缓存不计入零命中率。系统、工具与增量短码仅限本次运行同账号对照，不代表服务端缓存键。"),
    rows.map(item => h("div", {
      key: item.turn + "-" + item.attempt,
      style: { display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "space-between", padding: "3px 0" },
    },
    h("span", null, new Date(item.at).toLocaleTimeString("zh-CN", { hour12: false }),
      ` · ${purposeLabel(item.purpose)} · 调用 #${item.turn} · 尝试 ${item.attempt} · ${kinds[item.kind]} · ${status[item.status]}`),
    h("strong", null, formatExactNumber(item.tokens) + " tok"), attemptDetails(item), contextDetails(item.context, item.phase))),
  );
}

function usageStatusSignature(data) {
  return JSON.stringify([
    data?.authenticated,
    data?.authVerificationPending,
    data?.accountId,
    data?.accountLabel,
    data?.tierName,
    data?.usage?.todayDate,
    data?.recentUsage,
    data?.usage?.today?.requests,
    data?.usage?.today?.totalTokens,
    data?.usage?.total?.requests,
    data?.usage?.total?.totalTokens,
    data?.quota?.updatedAt,
    data?.quotaRefreshing,
    data?.autoFailoverEnabled,
    data?.lastFailover?.at,
    (data?.accounts || []).map((a) => `${a.id}:${a.isActive ? 1 : 0}:${a.authenticated ? 1 : 0}:${a.authVerificationPending ? 1 : 0}:${a.quota?.updatedAt || ""}`).join(","),
  ]);
}

/**
 * 底部状态栏（conversation.composer.dock）轻量额度用量胶囊：
 * 紧跟 DSH 原生 ActivityPill / UsagePill 之后，仅在当前会话使用 antigravity-acp 模型时显示，
 * 展示当前账号套餐与今日累计 Token 用量，点击可展开详情。
 */
function AntigravityQuotaPill(props) {
  const useProjection = props?.useProjection;
  const modelSelection =
    typeof useProjection === "function" ? useProjection("modelSelection") : undefined;
  const tokenUsage =
    typeof useProjection === "function" ? useProjection("tokenUsage") : undefined;
  const activeProvider = resolveActiveProvider(modelSelection);
  const activeModelId = resolveActiveModelId(modelSelection);
  const activeGroup = resolveQuotaGroupForModel(activeModelId);
  const isForeignProvider = Boolean(activeProvider && activeProvider !== "antigravity-acp");

  const [info, setInfo] = React.useState(null);
  const [quotaData, setQuotaData] = React.useState(() => quotaStore.sharedQuotaCache);
  const [quotaLoading, setQuotaLoading] = React.useState(false);
  const [quotaSyncing, setQuotaSyncing] = React.useState(false);
  const [quotaError, setQuotaError] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const [popoverPos, setPopoverPos] = React.useState(null);
  const [hovered, setHovered] = React.useState(false);
  const [resetting, setResetting] = React.useState(false);
  const [switchingId, setSwitchingId] = React.useState("");
  const [switchError, setSwitchError] = React.useState("");
  const [resetError, setResetError] = React.useState("");
  const wrapRef = React.useRef(null);
  const btnRef = React.useRef(null);
  const popoverRef = React.useRef(null);
  const mountedRef = React.useRef(true);
  const pillAbortRef = React.useRef(null);
  const pillSwrTimerRef = React.useRef(null);
  const lastAutoQuotaAtRef = React.useRef(0);
  const lastUsageSigRef = React.useRef("");
  const quotaRequestRef = React.useRef(0);
  const resetRequestRef = React.useRef(0);
  const usageRevisionRef = React.useRef(0);

  React.useEffect(() => {
    mountedRef.current = true;
    pillAbortRef.current = typeof AbortController === "function" ? new AbortController() : null;
    const onSharedQuota = (quota, accountChange) => {
      setQuotaData(quota);
      if (accountChange) {
        // 即使后来切回同一账号，旧操作也不能再写入错误或结束新一轮加载。
        quotaRequestRef.current++;
        resetRequestRef.current++;
        setQuotaLoading(false);
        setResetting(false);
        if (accountChange.snapshot) {
          lastUsageSigRef.current = "";
          setInfo((previous) => usageFromAccountSnapshot(accountChange.snapshot, previous));
        }
        setQuotaSyncing(false);
        setQuotaError("");
        setSwitchError("");
        setResetError("");
      }
    };
    const onUsageReset = (id, usage) => {
      usageRevisionRef.current++;
      lastUsageSigRef.current = "";
      setInfo((prev) => prev?.accountId === id ? { ...prev, usage, recentUsage: [] } : prev);
    };
    quotaStore.usageResetListeners.add(onUsageReset);
    sharedQuotaListeners.add(onSharedQuota);
    return () => {
      mountedRef.current = false;
      pillAbortRef.current?.abort();
      sharedQuotaListeners.delete(onSharedQuota);
      quotaStore.usageResetListeners.delete(onUsageReset);
      if (pillSwrTimerRef.current) {
        clearTimeout(pillSwrTimerRef.current);
        pillSwrTimerRef.current = null;
      }
    };
  }, []);

  const loadQuota = React.useCallback(async (force = false) => {
    const request = ++quotaRequestRef.current;
    if (mountedRef.current) {
      setQuotaLoading(true);
      if (force) setQuotaError("");
    }
    try {
      const res = await loadSharedQuota(force, false, pillAbortRef.current?.signal);
      if (mountedRef.current && !res.discarded) {
        if (res.authRequired) {
          setQuotaData(null);
          setQuotaSyncing(false);
          return;
        }
        setQuotaData((prev) => (res.switched || isNewerQuota(res.quota, prev) ? res.quota : prev || res.quota));
        setQuotaSyncing(Boolean(res.refreshing));
        setQuotaError("");
      }
      // SWR 秒返旧快照后，复用后台校准任务并无缝刷新到最新值
      if (!res.discarded && res.refreshing && !force) {
        if (pillSwrTimerRef.current) clearTimeout(pillSwrTimerRef.current);
        pillSwrTimerRef.current = setTimeout(() => {
          pillSwrTimerRef.current = null;
          if (!mountedRef.current) return;
          void loadSharedQuota(false, true, pillAbortRef.current?.signal)
            .then((fresh) => {
              if (!mountedRef.current || fresh.discarded) return;
              if (fresh.authRequired) {
                setQuotaData(null);
                setQuotaSyncing(false);
                return;
              }
              setQuotaData((prev) => (fresh.switched || isNewerQuota(fresh.quota, prev) ? fresh.quota : prev || fresh.quota));
              setQuotaSyncing(false);
            })
            .catch(() => {
              if (mountedRef.current) setQuotaSyncing(false);
            });
        }, 0);
      }
    } catch (err) {
      if (mountedRef.current && request === quotaRequestRef.current && err?.name !== "AbortError") {
        setQuotaError(err?.message || String(err));
        setQuotaSyncing(false);
      }
    } finally {
      if (mountedRef.current && request === quotaRequestRef.current) setQuotaLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (!open || !quotaSyncing || pillSwrTimerRef.current) return undefined;
    const timer = setTimeout(() => { void loadQuota(false); }, 0);
    return () => clearTimeout(timer);
  }, [open, quotaSyncing, loadQuota]);

  const loadUsage = React.useCallback(async () => {
    const revision = usageRevisionRef.current;
    const serialAtStart = quotaStore.sharedQuotaAccountSerial;
    const accountAtStart = quotaStore.sharedQuotaAccountId;
    try {
      const data = await callApi("/api/antigravity-acp/usage", "GET", undefined,
        { signal: pillAbortRef.current?.signal });
      if (mountedRef.current && revision === usageRevisionRef.current &&
          isCurrentQuotaResponse(serialAtStart, accountAtStart, data?.accountId)) {
        const sig = usageStatusSignature(data);
        if (data?.authRevoked && quotaStore.sharedQuotaCache) clearSharedQuotaCache();
        if (sig !== lastUsageSigRef.current) {
          lastUsageSigRef.current = sig;
          setInfo(data);
        }
        setQuotaSyncing(Boolean(data?.quotaRefreshing));
        const switched = updateSharedQuotaCache(data?.quota, data?.accountId);
        if (data?.quota?.rows?.length) {
          setQuotaData((prev) => (switched || isNewerQuota(data.quota, prev) ? data.quota : prev || data.quota));
        } else if (switched || data?.authRevoked || (!data?.authenticated && !data?.authVerificationPending)) {
          if (pillSwrTimerRef.current) {
            clearTimeout(pillSwrTimerRef.current);
            pillSwrTimerRef.current = null;
          }
          setQuotaData(null);
        }
        return data;
      }
      return null;
    } catch {
      // 静默忽略网络抖动，不干扰对话区
      return null;
    }
  }, []);

  /** 仅在 /usage 未携带新鲜额度快照或后端仍在校准时补发 /quota，避免常规打开弹窗双请求 */
  const syncUsageAndQuotaIfNeeded = React.useCallback(async () => {
    const data = await loadUsage();
    if (!mountedRef.current || !data || (!data.authenticated && !data.authVerificationPending)) return;
    if (data.authRevoked) return;
    const updatedMs = data.quota?.updatedAt ? Date.parse(data.quota.updatedAt) : 0;
    const hasFreshQuota =
      Boolean(data.quota?.rows?.length) &&
      Number.isFinite(updatedMs) &&
      Date.now() - updatedMs < 240000;
    if (!hasFreshQuota || data.quotaRefreshing) {
      void loadQuota(false);
    }
  }, [loadUsage, loadQuota]);

  const updatePopoverPosition = React.useCallback(() => {
    if (!btnRef.current || typeof window === "undefined") return;
    const rect = btnRef.current.getBoundingClientRect();
    const width = Math.min(304, window.innerWidth - 24);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    // 限制的是整个弹窗（包含边框和内边距），错误行增长时只滚动内部。
    const above = rect.top - 8;
    const below = rect.bottom + 8;
    if (above < 180 && window.innerHeight - below > above) {
      setPopoverPos({ left, width, top: below, maxHeight: window.innerHeight - below - 12 });
    } else {
      const bottom = Math.max(12, window.innerHeight - above);
      setPopoverPos({ left, width, bottom, maxHeight: window.innerHeight - bottom - 12 });
    }
  }, []);

  // 仅在挂载或切回 Antigravity 供应商时拉取初始快照（切换轮询频率不再重复触发请求）
  React.useEffect(() => {
    if (isForeignProvider) {
      if (pillSwrTimerRef.current) {
        clearTimeout(pillSwrTimerRef.current);
        pillSwrTimerRef.current = null;
      }
      setOpen(false);
      return undefined;
    }
    void syncUsageAndQuotaIfNeeded();
    return undefined;
  }, [syncUsageAndQuotaIfNeeded, isForeignProvider]);

  // 按需自适应轮询：弹窗展开或后台校准时 12s，平时静默状态放宽到 60s（对话结束会由 usageTick 立刻同步）
  const pollIntervalMs = info?.authVerificationPending ? 5000 : open || quotaSyncing ? 12000 : 60000;
  React.useEffect(() => {
    if (isForeignProvider) return undefined;
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        loadUsage();
      }
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [loadUsage, isForeignProvider, pollIntervalMs]);

  // 每轮对话 tokenUsage 变化时立刻同步今日用量，并在 1.5s 后温和读取后端后台校准结果（不再重复发 ?force=1 双刷）
  const usageTick = tokenUsage
    ? `${tokenUsage.uncachedInputTokens ?? 0}:${tokenUsage.cacheReadTokens ?? 0}:${tokenUsage.outputTokens ?? 0}`
    : "";
  React.useEffect(() => {
    if (isForeignProvider || !usageTick) return undefined;
    loadUsage();
    const now = Date.now();
    if (now - lastAutoQuotaAtRef.current < 30000) return undefined;
    const quotaTimer = setTimeout(() => {
      lastAutoQuotaAtRef.current = Date.now();
      void loadQuota(false);
    }, 1500);
    return () => clearTimeout(quotaTimer);
  }, [usageTick, isForeignProvider, loadUsage, loadQuota]);

  React.useEffect(() => {
    if (!open) return undefined;
    updatePopoverPosition();
    void syncUsageAndQuotaIfNeeded();
    const onDocClick = (e) => {
      const inTrigger = wrapRef.current && wrapRef.current.contains(e.target);
      const inPopover = popoverRef.current && popoverRef.current.contains(e.target);
      if (!inTrigger && !inPopover) {
        setOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onResize = () => updatePopoverPosition();
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [open, syncUsageAndQuotaIfNeeded, updatePopoverPosition]);

  const wrongAccount = quotaStore.sharedQuotaAccountId && info?.accountId !== quotaStore.sharedQuotaAccountId;
  if (isForeignProvider || wrongAccount || !info || (!info.authenticated && !info.authVerificationPending)) return null;

  const today = info.usage?.today || {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
  const total = info.usage?.total || { requests: 0, totalTokens: 0 };
  const tierShort = info.authVerificationPending ? "验证中" : shortTierLabel(info.tierName);
  const sample = info.usage?.todayCache;
  const todayCacheHit = sample?.requests > 0 ? computeCacheHitRate(sample) : null;
  const rateLabel = todayCacheHit === null ? "暂无数据"
    : todayCacheHit + "%" + (sample.requests < today.requests ? "（有效 " + sample.requests + "/" + today.requests + "）" : "");
  const quotaRows = Array.isArray(quotaData?.rows) ? quotaData.rows : [];
  const pillGroup = activeGroup || "gemini";
  const pillRows = quotaRows.filter((r) => r.group === pillGroup);
  const pill5h = pillRows.find((r) => r.period === "fiveHours");
  const pillWeek = pillRows.find((r) => r.period === "week");
  const isQuotaLow = Boolean(
    pill5h?.disabled ||
      pillWeek?.disabled ||
      (pill5h && pill5h.remaining < 10) ||
      (pillWeek && pillWeek.remaining < 10),
  );
  const pillAccounts = Array.isArray(info.accounts) ? info.accounts : [];
  const recentFailover =
    info.lastFailover?.at && Date.now() - Date.parse(info.lastFailover.at) < 2 * 60 * 1000
      ? info.lastFailover
      : null;

  const handleQuickSwitch = async (acc) => {
    if (!acc?.id || acc.isActive || switchingId) return;
    const mutationToken = beginSharedMutation();
    setSwitchingId(acc.id);
    setSwitchError("");
    try {
      if (pillSwrTimerRef.current) {
        clearTimeout(pillSwrTimerRef.current);
        pillSwrTimerRef.current = null;
      }
      const data = await callApi("/api/antigravity-acp/accounts/switch", "POST", { accountId: acc.id });
      if (!mountedRef.current || !isCurrentSharedMutation(mutationToken)) return;
      syncQuotaAccount(data?.activeAccountId || acc.id, data);
      clearSharedQuotaCache();
      setQuotaSyncing(false);
      if (data?.quota?.rows?.length) {
        updateSharedQuotaCache(data.quota, data?.activeAccountId || acc.id);
        setQuotaData(data.quota);
      } else {
        setQuotaData(null);
      }
      setQuotaError("");
      await loadUsage();
      if (!mountedRef.current || !isCurrentSharedMutation(mutationToken)) return;
      if (data?.auth?.authenticated || data?.auth?.verificationPending) {
        void loadQuota(false);
      }
    } catch (err) {
      if (mountedRef.current && isCurrentSharedMutation(mutationToken)) {
        setSwitchError(err?.message || String(err));
      }
    } finally {
      if (mountedRef.current) setSwitchingId("");
    }
  };

  const handleReset = async () => {
    const request = ++resetRequestRef.current;
    const accountId = quotaStore.sharedQuotaAccountId;
    setResetting(true);
    setResetError("");
    try {
      const result = await callApi("/api/antigravity-acp/usage/reset", "POST", {});
      if (!mountedRef.current || request !== resetRequestRef.current) return;
      // 写入响应是已持久化的快照；不能依赖下一次 GET 成功才能显示。
      quotaStore.publishUsageReset(accountId, result?.usage);
      const fresh = await loadUsage();
      if (mountedRef.current && request === resetRequestRef.current &&
          fresh?.accountId === accountId && !result?.usage) {
        quotaStore.publishUsageReset(accountId, fresh.usage);
      }
    } catch (err) {
      if (mountedRef.current && request === resetRequestRef.current) {
        setResetError(err?.message || String(err));
      }
    } finally {
      if (mountedRef.current && request === resetRequestRef.current) setResetting(false);
    }
  };

  const iconSvg = h(
    "svg",
    {
      width: 13,
      height: 13,
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.4,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      style: { flexShrink: 0, opacity: 0.85 },
    },
    h("path", { d: "M9.2 1.8L3.8 8.8h4.1L6.8 14.2l5.4-7H8.1l1.1-5.4z" }),
  );

  const popoverNode =
    open &&
    popoverPos &&
    h(
      "div",
      {
        ref: popoverRef,
        role: "dialog",
        "aria-label": "Antigravity 额度用量",
        style: {
          position: "fixed",
          ...popoverPos,
          boxSizing: "border-box",
          overflowY: "auto",
          zIndex: 9999,
          padding: 14,
          borderRadius: 12,
          border: `1px solid ${theme.borderPrimary}`,
          background: theme.surfaceMenu,
          backdropFilter: "var(--dsw-menu-backdrop-filter, none)",
          boxShadow: "var(--dsw-elevation-panel, 0 12px 32px rgba(0,0,0,0.32))",
          color: theme.textPrimary,
          fontSize: 12,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        },
      },
      h(
        "div",
        { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 } },
        h(
          "div",
          { style: { fontWeight: 600, fontSize: 13 } },
          `${info.accountLabel || "主账号"}`,
        ),
        info.tierName &&
          h("span", { style: styles.badge("purple") }, info.tierName),
      ),
      recentFailover &&
        h(
          "div",
          {
            style: {
              padding: "6px 8px",
              borderRadius: 6,
              fontSize: 11,
              lineHeight: 1.4,
              background: theme.surfaceActive,
              color: theme.textPrimary,
              border: `1px solid ${theme.borderSubtle}`,
            },
          },
          `已因限流自动切换：${recentFailover.fromLabel} → ${recentFailover.toLabel}`,
        ),
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            gap: 8,
            paddingTop: 6,
            borderTop: `1px solid ${theme.borderSubtle}`,
          },
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
          h("span", { style: { fontWeight: 600, fontSize: 12 } }, "Antigravity 剩余额度"),
          quotaLoading
            ? h("span", { style: { fontSize: 11, color: theme.textTertiary } }, "读取中…")
            : quotaSyncing
              ? h("span", { style: { fontSize: 11, color: theme.textTertiary } }, "后台校准中…")
              : quotaData?.updatedAt &&
                h(
                  "span",
                  { style: { fontSize: 11, color: theme.textTertiary } },
                  formatQuotaFreshness(quotaData, true),
                ),
        ),
        quotaRows.length > 0
          ? QUOTA_GROUPS.map(({ key, label }) => {
              const items = quotaRows.filter((r) => r.group === key);
              if (!items.length) return null;
              const dimmed = Boolean(activeGroup && activeGroup !== key);
              return h(
                "div",
                {
                  key,
                  style: {
                    display: "flex",
                    flexDirection: "column",
                    gap: 5,
                    opacity: dimmed ? 0.6 : 1,
                  },
                },
                h("span", { style: { fontSize: 11, fontWeight: 600, color: theme.textSecondary } }, label),
                ...items.map((row) =>
                  h(
                    "div",
                    {
                      key: row.period,
                      title: `${label} · ${QUOTA_PERIOD_LABELS[row.period] || row.period} · ${formatQuotaReset(row)}`,
                      style: {
                        display: "grid",
                        gridTemplateColumns: "36px 1fr 36px",
                        alignItems: "center",
                        gap: 8,
                        fontSize: 11,
                      },
                    },
                    h("span", { style: { color: theme.textTertiary } }, QUOTA_PERIOD_SHORT[row.period] || row.period),
                    renderQuotaProgress(row, label, "底部弹窗", 5),
                    h(
                      "strong",
                      {
                        style: {
                          textAlign: "right",
                          color: quotaToneColor(row.remaining),
                          fontVariantNumeric: "tabular-nums",
                        },
                      },
                      row.disabled ? "停用" : `${row.remaining}%`,
                    ),
                  ),
                ),
              );
            })
          : !quotaError && h("span", { style: { fontSize: 11, color: theme.textTertiary } }, "暂无云端额度数据，点击下方刷新"),
        (quotaError || switchError || resetError) && h(
          "div",
          { role: "alert", style: { ...styles.alertError, overflowWrap: "anywhere" } },
          quotaError && h("div", null, "刷新额度失败：", quotaError),
          switchError && h("div", null, "切换账号失败：", switchError),
          resetError && h("div", null, "清零本地统计失败：", resetError),
        ),
      ),
      h(
        "div",
        {
          style: {
            display: "grid",
            gridTemplateColumns: "1fr auto",
            rowGap: 5,
            columnGap: 10,
            paddingTop: 6,
            borderTop: `1px solid ${theme.borderSubtle}`,
          },
        },
        h("span", { style: styles.muted }, `今日用量 (${info.usage?.todayDate || ""})`),
        h("strong", null, `${formatExactNumber(today.totalTokens)} tok`),
        h("span", { style: styles.muted }, "今日请求 / 缓存命中"),
        h("span", null, `${today.requests} 次 · ${rateLabel}`),
        h("span", { style: styles.muted }, "今日未缓存输入"),
        h("span", null, formatExactNumber(today.inputTokens)),
        h("span", { style: styles.muted }, "今日缓存读取"),
        h("span", null, formatExactNumber(today.cacheReadTokens)),
        h("span", { style: styles.muted }, "今日缓存写入"),
        h("span", null, formatExactNumber(today.cacheWriteTokens)),
        h("span", { style: styles.muted }, "今日输出（含思考）"),
        h("span", null, formatExactNumber(today.outputTokens)),
      ),
      h(
        "div",
        {
          style: {
            display: "grid",
            gridTemplateColumns: "1fr auto",
            rowGap: 5,
            columnGap: 10,
            paddingTop: 6,
            borderTop: `1px solid ${theme.borderSubtle}`,
          },
        },
        h("span", { style: styles.muted }, "账号累计用量"),
        h("strong", null, `${formatCompactTokens(total.totalTokens)} tok (${total.requests} 次)`),
      ),
      recentUsageDetails(info.recentUsage),
      pillAccounts.length >= 2 &&
        h(
          "div",
          {
            style: {
              display: "flex",
              flexDirection: "column",
              gap: 6,
              paddingTop: 6,
              borderTop: `1px solid ${theme.borderSubtle}`,
            },
          },
          h(
            "div",
            { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
            h("span", { style: { fontWeight: 600, fontSize: 12 } }, "快捷切换账号"),
            info.autoFailoverEnabled &&
              h("span", { style: { fontSize: 10, color: theme.successText } }, "自动防断流已开"),
          ),
          h(
            "div",
            {
              style: {
                display: "flex",
                flexDirection: "column",
                gap: 5,
                maxHeight: 136,
                overflowY: "auto",
              },
            },
            ...pillAccounts.map((acc) => {
              const accRows = Array.isArray(acc.quota?.rows)
                ? acc.quota.rows.filter((r) => r.group === pillGroup)
                : [];
              const acc5h = accRows.find((r) => r.period === "fiveHours");
              const accWeek = accRows.find((r) => r.period === "week");
              const quotaSummary = acc.authVerificationPending
                ? "登录待验证"
                : !acc.authenticated
                  ? "未登录"
                : acc5h && accWeek
                  ? `5h ${acc5h.disabled ? "停用" : `${acc5h.remaining}%`} · 周 ${accWeek.disabled ? "停用" : `${accWeek.remaining}%`}`
                  : "待查额度";
              const isBusyThis = switchingId === acc.id;
              const canSwitch = !acc.isActive && (acc.authenticated || acc.authVerificationPending) && !switchingId;
              return h(
                "button",
                {
                  key: acc.id,
                  type: "button",
                  disabled: !canSwitch,
                  title: acc.authVerificationPending
                    ? `点击切换到「${acc.label}」并验证登录状态`
                    : !acc.authenticated
                    ? "该账号尚未登录，请先在设置页完成登录"
                    : acc.isActive
                      ? "当前使用账号"
                      : `点击切换到「${acc.label}」`,
                  onClick: () => handleQuickSwitch(acc),
                  style: {
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    width: "100%",
                    padding: "6px 8px",
                    borderRadius: 6,
                    border: `1px solid ${acc.isActive ? theme.borderPrimary : theme.borderSubtle}`,
                    background: acc.isActive ? theme.surfaceActive : theme.surfaceSubtle,
                    color: theme.textPrimary,
                    opacity: !acc.authenticated && !acc.authVerificationPending ? 0.6 : 1,
                    fontSize: 11,
                    cursor: canSwitch ? "pointer" : "default",
                    textAlign: "left",
                  },
                },
                h(
                  "span",
                  { style: { fontWeight: acc.isActive ? 600 : 400, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                  `${acc.label}${acc.isActive ? "（当前）" : ""}`,
                ),
                h(
                  "span",
                  {
                    style: {
                      flexShrink: 0,
                      fontSize: 11,
                      fontVariantNumeric: "tabular-nums",
                      color: !acc.authenticated
                        ? theme.textTertiary
                        : acc5h
                          ? quotaToneColor(acc5h.remaining)
                          : theme.textSecondary,
                    },
                  },
                  isBusyThis ? "切换中…" : quotaSummary,
                ),
              );
            }),
          ),
        ),
      h(
        "div",
        { style: { fontSize: 11, color: theme.textTertiary, lineHeight: 1.4 } },
        "剩余额度通过官方 agy -p /usage 查询（本地缓存秒显并后台校准）；Token 统计来自本地 ACP 每轮回报。",
      ),
      h(
        "div",
        { style: { display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 2 } },
        h(
          "button",
          {
            type: "button",
            disabled: quotaLoading,
            onClick: () => {
              loadUsage();
              loadQuota(true);
            },
            style: { ...styles.btnSecondary, padding: "4px 10px", fontSize: 12 },
          },
          quotaLoading ? "刷新中…" : "刷新",
        ),
        h(
          "button",
          {
            type: "button",
            disabled: resetting,
            onClick: handleReset,
            title: "仅重置本地 Token 统计，不影响云端剩余额度",
            style: { ...styles.btnSecondary, padding: "4px 10px", fontSize: 12 },
          },
          resetting ? "清零中…" : "清零本地统计",
        ),
      ),
    );

  return h(
    "div",
    {
      ref: wrapRef,
      style: { position: "relative", display: "inline-flex", alignItems: "center" },
      "data-antigravity-quota-pill": "true",
    },
    h(
      "button",
      {
        ref: btnRef,
        type: "button",
        onClick: () => {
          if (!open) updatePopoverPosition();
          setOpen((v) => !v);
        },
        onMouseEnter: () => setHovered(true),
        onMouseLeave: () => setHovered(false),
        title: `${info.accountLabel || "主账号"}${info.tierName ? ` (${info.tierName})` : ""}${
          isQuotaLow
            ? pillAccounts.length >= 2
              ? " · 当前模型组额度告急，点击快捷切号"
              : " · 当前模型组额度告急，点击查看重置时间或前往设置页新增账号"
            : " · 点击查看今日与累计用量"
        }`,
        style: {
          display: "inline-flex",
          alignItems: "center",
          gap: 5,
          height: 24,
          padding: "0 7px",
          borderRadius: 6,
          border: isQuotaLow ? `1px solid ${theme.dangerText}` : "none",
          background: open || hovered ? theme.surfaceHover : isQuotaLow ? theme.surfaceSubtle : "transparent",
          color: isQuotaLow ? theme.dangerText : theme.textSecondary,
          fontSize: 12,
          lineHeight: 1,
          cursor: "pointer",
          whiteSpace: "nowrap",
          transition: "background 120ms ease",
        },
      },
      iconSvg,
      pill5h && pillWeek
        ? h(
            "span",
            { style: { display: "inline-flex", alignItems: "center", gap: 4, fontVariantNumeric: "tabular-nums" } },
            `${tierShort} · 5h `,
            h(
              "span",
              { style: { color: quotaToneColor(pill5h.remaining), fontWeight: 600 } },
              pill5h.disabled ? "停用" : `${pill5h.remaining}%`,
            ),
            " · 周 ",
            h(
              "span",
              { style: { color: quotaToneColor(pillWeek.remaining), fontWeight: 600 } },
              pillWeek.disabled ? "停用" : `${pillWeek.remaining}%`,
            ),
          )
        : h("span", null, `${tierShort} · 今日 ${formatCompactTokens(today.totalTokens)} tok`),
    ),
    popoverNode &&
      (ReactDOM && typeof ReactDOM.createPortal === "function" && typeof document !== "undefined" && document.body
        ? ReactDOM.createPortal(popoverNode, document.body)
        : popoverNode),
  );
}

exports.recentUsageDetails = recentUsageDetails;
exports.AntigravityQuotaPill = AntigravityQuotaPill;
exports.usageStatusSignature = usageStatusSignature;
