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

function usageStatusSignature(data) {
  return JSON.stringify([
    data?.authenticated,
    data?.authVerificationPending,
    data?.accountId,
    data?.accountLabel,
    data?.tierName,
    data?.usage?.todayDate,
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
  const wrapRef = React.useRef(null);
  const btnRef = React.useRef(null);
  const popoverRef = React.useRef(null);
  const mountedRef = React.useRef(true);
  const pillSwrTimerRef = React.useRef(null);
  const lastAutoQuotaAtRef = React.useRef(0);
  const lastUsageSigRef = React.useRef("");

  React.useEffect(() => {
    mountedRef.current = true;
    const onSharedQuota = (quota) => setQuotaData(quota);
    sharedQuotaListeners.add(onSharedQuota);
    return () => {
      mountedRef.current = false;
      sharedQuotaListeners.delete(onSharedQuota);
      if (pillSwrTimerRef.current) {
        clearTimeout(pillSwrTimerRef.current);
        pillSwrTimerRef.current = null;
      }
    };
  }, []);

  const loadQuota = React.useCallback(async (force = false) => {
    if (mountedRef.current) {
      setQuotaLoading(true);
      if (force) setQuotaError("");
    }
    try {
      const res = await loadSharedQuota(force);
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
          void loadSharedQuota(false, true)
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
      if (mountedRef.current) {
        setQuotaError(err?.message || String(err));
        setQuotaSyncing(false);
      }
    } finally {
      if (mountedRef.current) setQuotaLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (!open || !quotaSyncing || pillSwrTimerRef.current) return undefined;
    const timer = setTimeout(() => { void loadQuota(false); }, 0);
    return () => clearTimeout(timer);
  }, [open, quotaSyncing, loadQuota]);

  const loadUsage = React.useCallback(async () => {
    const serialAtStart = quotaStore.sharedQuotaAccountSerial;
    const accountAtStart = quotaStore.sharedQuotaAccountId;
    try {
      const data = await callApi("/api/antigravity-acp/usage", "GET");
      if (mountedRef.current && isCurrentQuotaResponse(serialAtStart, accountAtStart, data?.accountId)) {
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
    const width = 304;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const bottom = Math.max(12, window.innerHeight - rect.top + 8);
    setPopoverPos({ left, bottom });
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

  if (isForeignProvider || !info || (!info.authenticated && !info.authVerificationPending)) return null;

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
  const todayCacheHit = computeCacheHitRate(today);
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
    try {
      if (pillSwrTimerRef.current) {
        clearTimeout(pillSwrTimerRef.current);
        pillSwrTimerRef.current = null;
      }
      const data = await callApi("/api/antigravity-acp/accounts/switch", "POST", { accountId: acc.id });
      if (!mountedRef.current || !isCurrentSharedMutation(mutationToken)) return;
      syncQuotaAccount(data?.activeAccountId || acc.id);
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
        setQuotaError(err?.message || String(err));
      }
    } finally {
      if (mountedRef.current) setSwitchingId("");
    }
  };

  const handleReset = async () => {
    setResetting(true);
    try {
      await callApi("/api/antigravity-acp/usage/reset", "POST", {});
      await loadUsage();
    } catch (err) {
      if (mountedRef.current) {
        setQuotaError(err?.message || "清零本地统计失败，请稍后重试。");
      }
    } finally {
      if (mountedRef.current) setResetting(false);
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
          bottom: popoverPos.bottom,
          left: popoverPos.left,
          zIndex: 9999,
          width: 304,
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
                    renderQuotaProgress(row.remaining, 5),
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
          : quotaError
            ? h("span", { style: { fontSize: 11, color: theme.dangerText } }, quotaError)
            : h("span", { style: { fontSize: 11, color: theme.textTertiary } }, "暂无云端额度数据，点击下方刷新"),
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
        h("span", null, `${today.requests} 次${todayCacheHit !== null ? ` · ${todayCacheHit}%` : ""}`),
        h("span", { style: styles.muted }, "今日未缓存输入"),
        h("span", null, formatExactNumber(today.inputTokens)),
        h("span", { style: styles.muted }, "今日缓存读取"),
        h("span", null, formatExactNumber(today.cacheReadTokens)),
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

exports.AntigravityQuotaPill = AntigravityQuotaPill;
exports.usageStatusSignature = usageStatusSignature;
