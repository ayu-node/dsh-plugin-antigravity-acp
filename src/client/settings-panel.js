const { React, h } = __host;
const { callApi, theme, styles, formatCompactTokens } = __localRequire("api-and-theme.js");
const quotaStore = __localRequire("quota-store.js");
const {
  QUOTA_GROUPS,
  QUOTA_PERIOD_LABELS,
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
  renderQuotaProgress,
} = quotaStore;

function AntigravitySettingsPanel() {
  const [tab, setTab] = React.useState("account");
  const [snapshot, setSnapshot] = React.useState(null);
  const [busy, setBusy] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [error, setError] = React.useState("");
  const [authCode, setAuthCode] = React.useState("");
  const [newAccountLabel, setNewAccountLabel] = React.useState("");
  const [quotaData, setQuotaData] = React.useState(() => quotaStore.sharedQuotaCache);
  const [quotaLoading, setQuotaLoading] = React.useState(false);
  const [quotaSyncing, setQuotaSyncing] = React.useState(false);
  const [quotaError, setQuotaError] = React.useState("");
  const [refreshAllProgress, setRefreshAllProgress] = React.useState(null);
  const panelMountedRef = React.useRef(true);
  const panelSwrTimerRef = React.useRef(null);
  const refreshAllPollRef = React.useRef(null);

  React.useEffect(() => {
    panelMountedRef.current = true;
    const onSharedQuota = (quota) => setQuotaData(quota);
    sharedQuotaListeners.add(onSharedQuota);
    return () => {
      panelMountedRef.current = false;
      sharedQuotaListeners.delete(onSharedQuota);
      if (panelSwrTimerRef.current) {
        clearTimeout(panelSwrTimerRef.current);
        panelSwrTimerRef.current = null;
      }
      if (refreshAllPollRef.current) {
        clearInterval(refreshAllPollRef.current);
        refreshAllPollRef.current = null;
      }
    };
  }, []);

  const loadQuota = React.useCallback(async (force = false) => {
    if (panelMountedRef.current) {
      setQuotaLoading(true);
      setQuotaError("");
    }
    try {
      const res = await loadSharedQuota(force);
      if (!panelMountedRef.current || res.discarded) return;
      if (res.authRequired) {
        setQuotaData(null);
        setQuotaSyncing(false);
        return;
      }
      setQuotaData((prev) => (res.switched || isNewerQuota(res.quota, prev) ? res.quota : prev || res.quota));
      setQuotaSyncing(Boolean(res.refreshing));
      // SWR 秒返旧快照后，温和等待后台校准完成并自动拉取最新值
      if (res.refreshing && !force) {
        if (panelSwrTimerRef.current) clearTimeout(panelSwrTimerRef.current);
        panelSwrTimerRef.current = setTimeout(() => {
          panelSwrTimerRef.current = null;
          if (!panelMountedRef.current) return;
          void loadSharedQuota(false, true)
            .then((fresh) => {
              if (!panelMountedRef.current || fresh.discarded) return;
              if (fresh.authRequired) {
                setQuotaData(null);
                setQuotaSyncing(false);
                return;
              }
              setQuotaData((prev) => (fresh.switched || isNewerQuota(fresh.quota, prev) ? fresh.quota : prev || fresh.quota));
              setQuotaSyncing(false);
            })
            .catch(() => {
              if (panelMountedRef.current) setQuotaSyncing(false);
            });
        }, 0);
      }
    } catch (err) {
      if (panelMountedRef.current) {
        setQuotaError(err?.message || String(err));
        setQuotaSyncing(false);
      }
    } finally {
      if (panelMountedRef.current) setQuotaLoading(false);
    }
  }, []);

  const loadStatus = React.useCallback(async (silent = false) => {
    const serialAtStart = quotaStore.sharedQuotaAccountSerial;
    const accountAtStart = quotaStore.sharedQuotaAccountId;
    if (!silent) setBusy("status");
    try {
      const data = await callApi("/api/antigravity-acp/status", "GET");
      if (!panelMountedRef.current || !isCurrentQuotaResponse(serialAtStart, accountAtStart, data?.activeAccountId)) return;
      setSnapshot(data);
      if (data?.authRevoked && quotaStore.sharedQuotaCache) clearSharedQuotaCache();
      const switched = updateSharedQuotaCache(data?.quota, data?.activeAccountId);
      if (data?.quota?.rows?.length) {
        setQuotaData((prev) => (switched || isNewerQuota(data.quota, prev) ? data.quota : prev || data.quota));
      } else if (switched || data?.authRevoked || (!data?.auth?.authenticated && !data?.auth?.verificationPending)) {
        setQuotaData(null);
      }
      setError(data?.persistence?.error
        ? data.persistence.error || "账号状态未能保存到磁盘"
        : data?.auth?.error || "");
      return data;
    } catch (err) {
      if (panelMountedRef.current && serialAtStart === quotaStore.sharedQuotaAccountSerial) {
        setError(err?.message || String(err));
      }
      return null;
    } finally {
      if (!silent && panelMountedRef.current) setBusy("");
    }
  }, []);

  React.useEffect(() => {
    void loadStatus(false).then((data) => {
      if (!panelMountedRef.current || !data) return;
      if (data.authRevoked) return;
      if (!data.auth?.authenticated && !data.auth?.verificationPending) return;
      const updatedMs = data.quota?.updatedAt ? Date.parse(data.quota.updatedAt) : 0;
      const hasFreshQuota =
        Boolean(data.quota?.rows?.length) &&
        Number.isFinite(updatedMs) &&
        Date.now() - updatedMs < 240000;
      if (!hasFreshQuota || data.quotaRefreshing !== false) {
        void loadQuota(false);
      }
    });
  }, [loadStatus, loadQuota]);

  React.useEffect(() => {
    if (!snapshot?.auth?.verificationPending) return undefined;
    const timer = setInterval(() => { void loadStatus(true); }, 5000);
    return () => clearInterval(timer);
  }, [snapshot?.auth?.verificationPending, loadStatus]);

  const runAction = async (key, path, successHint, bodyObj) => {
    const isAccountOrAuthMutation =
      key === "login" ||
      key === "cancel" ||
      key === "logout" ||
      key === "addAccount" ||
      key.startsWith("switch:") ||
      key.startsWith("remove:") ||
      key === "installCli" ||
      key === "submit";
    const mutationToken = isAccountOrAuthMutation ? beginSharedMutation() : null;
    setBusy(key);
    setError("");
    setNotice("");
    try {
      const data = await callApi(path, "POST", bodyObj);
      if (!panelMountedRef.current) return;
      // 若期间底部胶囊或其他组件发起了更新的账号/认证写操作，丢弃过期响应，避免覆盖新账号 UI 与共享缓存
      if (mutationToken !== null && !isCurrentSharedMutation(mutationToken)) return;
      setSnapshot(data);
      if (key === "submit") setAuthCode("");
      if (key === "addAccount") setNewAccountLabel("");
      if (data?.cleanupPending) setNotice("账号已移除，残留目录将在后台重试清理。");
      else if (successHint) setNotice(successHint);
      if (data?.persistence?.error) setError(data.persistence.error);
      else if (data?.auth?.error) setError(data.auth.error);
      if (isAccountOrAuthMutation) {
        if (panelSwrTimerRef.current) {
          clearTimeout(panelSwrTimerRef.current);
          panelSwrTimerRef.current = null;
        }
        setQuotaSyncing(false);
        setQuotaError("");
        syncQuotaAccount(data?.activeAccountId);
        clearSharedQuotaCache();
        if (data?.quota?.rows?.length && key !== "logout") {
          updateSharedQuotaCache(data.quota, data?.activeAccountId);
          setQuotaData(data.quota);
        } else {
          setQuotaData(null);
        }
        if (data?.auth?.authenticated || data?.auth?.verificationPending) {
          const needForce = key === "submit" || key === "installCli";
          void loadQuota(needForce);
        }
      } else if (data?.authRevoked || (!data?.auth?.authenticated && !data?.auth?.verificationPending)) {
        // 非账号写操作（例如点击「刷新模型」）期间检测到认证失效时，同步清空旧额度缓存
        clearSharedQuotaCache();
        setQuotaData(null);
        setQuotaSyncing(false);
      }
    } catch (err) {
      if (panelMountedRef.current && (mutationToken === null || isCurrentSharedMutation(mutationToken))) {
        setError(err?.message || String(err));
      }
    } finally {
      if (panelMountedRef.current) setBusy("");
    }
  };

  const cli = snapshot?.cli || { available: false, compatible: false };
  const auth = snapshot?.auth || { authenticated: false, inProgress: false };
  const runtime = snapshot?.runtime || { streamClientAlive: false, warmSessions: 0, cacheHits: 0, cacheMisses: 0 };
  const agyFast = snapshot?.agyFast || { available: false, enabled: false, running: false, source: "", version: "", callCount: 0 };
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  const accounts = Array.isArray(snapshot?.accounts)
    ? snapshot.accounts
    : [{ id: "default", label: "主账号" }];
  const activeAccountId = snapshot?.activeAccountId || "default";
  const activeAccount = accounts.find((a) => a.id === activeAccountId) || accounts[0];
  const otherAccounts = accounts.filter((a) => a.id !== activeAccountId);

  const renderAccountTab = () =>
    h(
      React.Fragment,
      null,
      h(
        "div",
        { style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } },
        h("input", {
          type: "text",
          value: newAccountLabel,
          placeholder: "新账号备注名（可选）",
          onChange: (e) => setNewAccountLabel(e.target.value),
          style: {
            flex: "1 1 200px",
            padding: "7px 10px",
            borderRadius: 8,
            border: `1px solid ${theme.borderPrimary}`,
            background: theme.surfaceSubtle,
            color: theme.textPrimary,
            fontSize: 13,
            outline: "none",
          },
        }),
        h(
          "button",
          {
            type: "button",
            disabled: Boolean(busy),
            style: styles.btnPrimary,
            onClick: () =>
              runAction(
                "addAccount",
                "/api/antigravity-acp/accounts/add",
                "已新建独立账号，请点击「登录 Google 账号」完成授权。",
                { label: newAccountLabel.trim() },
              ),
          },
          busy === "addAccount" ? "创建中…" : "新增账号",
        ),
        h(
          "button",
          {
            type: "button",
            disabled: Boolean(busy),
            style: !cli.compatible ? styles.btnPrimary : styles.btnSecondary,
            onClick: () =>
              runAction(
                "installCli",
                "/api/antigravity-acp/cli/install",
                "已从 Google 官方源下载并校验安装官方 Antigravity CLI。",
              ),
          },
          busy === "installCli"
            ? "正在下载官方 CLI…"
            : cli.compatible
              ? "安装/更新官方 CLI"
              : "安装官方 CLI",
        ),
        h(
          "button",
          {
            type: "button",
            disabled: Boolean(busy),
            style: styles.btnSecondary,
            onClick: () => loadStatus(false),
          },
          busy === "status" ? "检测中…" : "刷新状态",
        ),
      ),

      h(
        "div",
        { style: styles.actionRow },
        !auth.inProgress &&
          h(
            "button",
            {
              type: "button",
              disabled: Boolean(busy) || !cli.compatible,
              style: {
                ...styles.btnPrimary,
                opacity: busy || !cli.compatible ? 0.55 : 1,
              },
              onClick: () =>
                runAction(
                  "login",
                  "/api/antigravity-acp/login",
                  "已触发官方 Google 登录，请在浏览器中完成授权。",
                ),
            },
            busy === "login"
              ? "正在启动登录…"
              : auth.authenticated
                ? "重新登录 Google 账号"
                : "登录 Google 账号",
          ),
        auth.inProgress &&
          h(
            "button",
            {
              type: "button",
              disabled: Boolean(busy),
              style: styles.btnDanger,
              onClick: () =>
                runAction("cancel", "/api/antigravity-acp/cancel-login", "已取消本次登录。"),
            },
            busy === "cancel" ? "取消中…" : "取消登录",
          ),
        auth.authenticated &&
          !auth.inProgress &&
          h(
            "button",
            {
              type: "button",
              disabled: Boolean(busy),
              style: styles.btnSecondary,
              onClick: () =>
                runAction("logout", "/api/antigravity-acp/logout", "已退出当前 Google 账号。"),
            },
            busy === "logout" ? "退出中…" : "退出登录",
          ),
      ),

      h(
        "div",
        { style: styles.card },
        h(
          "div",
          { style: styles.cardHeader },
          h(
            "div",
            { style: styles.titleGroup },
            h("strong", { style: { fontSize: 14 } }, `${activeAccount?.label || "主账号"}（Google 官方登录）`),
            h("span", { style: styles.badge("green") }, "当前使用"),
            auth.inProgress
              ? h("span", { style: styles.badge("blue") }, "等待浏览器授权…")
              : auth.verificationPending
                ? h("span", { style: styles.badge("blue") }, "登录状态待验证…")
              : auth.authenticated
                ? h("span", { style: styles.badge("green") }, "已登录")
                : h("span", { style: styles.badge("gray") }, "未登录"),
            auth.authenticated &&
              auth.tierName &&
              h("span", { style: styles.badge("purple") }, auth.tierName),
          ),
          cli.available
            ? h(
                "span",
                { style: styles.badge(cli.compatible ? "gray" : "red") },
                `官方 CLI ${cli.version || "版本未确认"}`,
              )
            : h("span", { style: styles.badge("red") }, "未检测到官方 CLI（agy）"),
        ),

        auth.inProgress &&
          auth.authorizationUrl &&
          h(
            "div",
            { style: styles.alertInfo },
            h(
              "div",
              null,
              "已自动拉起系统浏览器。请在 Google 页面同意授权后，将页面显示的授权码（或完整回调网址）粘贴到下方并点击「完成登录」。",
            ),
            h(
              "div",
              { style: styles.actionRow },
              h(
                "a",
                {
                  href: auth.authorizationUrl,
                  target: "_blank",
                  rel: "noreferrer",
                  style: { color: theme.brandText, textDecoration: "underline", fontSize: 12 },
                },
                "如果浏览器未弹出，点此打开 Google 登录页",
              ),
              h(
                "button",
                {
                  type: "button",
                  style: { ...styles.btnSecondary, padding: "3px 8px", fontSize: 11 },
                  onClick: () => {
                    const write = navigator.clipboard?.writeText?.(auth.authorizationUrl);
                    if (!write) {
                      if (panelMountedRef.current) setError("当前环境不支持一键复制，请手动复制上方链接。");
                      return;
                    }
                    Promise.resolve(write)
                      .then(() => {
                        if (panelMountedRef.current) setNotice("已复制官方登录链接。");
                      })
                      .catch(() => {
                        if (panelMountedRef.current) setError("无法写入剪贴板，请手动复制上方链接。");
                      });
                  },
                },
                "复制链接",
              ),
            ),
            h(
              "div",
              { style: { display: "flex", gap: 8, marginTop: 4 } },
              h("input", {
                type: "text",
                value: authCode,
                placeholder: "在此粘贴 Google 授权码或完整回调链接…",
                onChange: (e) => setAuthCode(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === "Enter" && authCode.trim() && !busy) {
                    runAction(
                      "submit",
                      "/api/antigravity-acp/submit-code",
                      "Google 账号登录成功，模型列表已自动更新！",
                      { code: authCode.trim() },
                    );
                  }
                },
                style: {
                  flex: 1,
                  padding: "6px 10px",
                  borderRadius: 6,
                  border: `1px solid ${theme.borderPrimary}`,
                  background: theme.surfaceSubtle,
                  color: theme.textPrimary,
                  fontSize: 12,
                  outline: "none",
                },
              }),
              h(
                "button",
                {
                  type: "button",
                  disabled: Boolean(busy) || !authCode.trim(),
                  style: {
                    ...styles.btnPrimary,
                    padding: "6px 12px",
                    fontSize: 12,
                    opacity: busy || !authCode.trim() ? 0.55 : 1,
                  },
                  onClick: () =>
                    runAction(
                      "submit",
                      "/api/antigravity-acp/submit-code",
                      "Google 账号登录成功，模型列表已自动更新！",
                      { code: authCode.trim() },
                    ),
                },
                busy === "submit" ? "验证中…" : "完成登录",
              ),
            ),
          ),

        h("hr", { style: styles.divider }),

        h(
          "div",
          { style: styles.cardHeader },
          h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 4 } },
            h("span", { style: { fontWeight: 500 } }, "模型与可用状态"),
            h(
              "span",
              { style: styles.muted },
              auth.authenticated
                ? `已就绪：共加载 ${models.length} 个官方主模型，直接在聊天框左下角模型选择器中点选即可使用（支持 Thinking Level 与 DSH 编排）。`
                : "未登录，点击上方「登录 Google 账号」完成授权后将自动拉取可用模型。",
            ),
            snapshot?.usage &&
              h(
                "span",
                { style: styles.muted },
                `当前账号用量：今日 ${formatCompactTokens(snapshot.usage.today?.totalTokens || 0)} tok（${snapshot.usage.today?.requests || 0} 次） · 累计 ${formatCompactTokens(snapshot.usage.total?.totalTokens || 0)} tok`,
              ),
          ),
          h(
            "button",
            {
              type: "button",
              disabled: Boolean(busy) || !cli.compatible,
              style: styles.btnSecondary,
              onClick: () =>
                runAction("refresh", "/api/antigravity-acp/refresh", "已刷新官方模型列表。"),
            },
            busy === "refresh" ? "刷新中…" : "刷新模型",
          ),
        ),

        h("hr", { style: styles.divider }),

        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 10 } },
          h(
            "div",
            { style: styles.cardHeader },
            h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 2 } },
              h("span", { style: { fontWeight: 500 } }, "Antigravity 剩余额度"),
              h(
                "span",
                { style: styles.muted },
                quotaData?.updatedAt
                  ? `${formatQuotaFreshness(quotaData)} · ${quotaSyncing ? "后台校准中…" : "不消耗模型额度"}`
                  : "显示最近一次 5 小时/每周额度快照；对话结束后在后台校准",
              ),
            ),
            h(
              "button",
              {
                type: "button",
                disabled: Boolean(busy) || quotaLoading || !cli.available || (!auth.authenticated && !auth.verificationPending),
                style: styles.btnSecondary,
                onClick: () => loadQuota(true),
              },
              quotaLoading ? "查询中…" : "刷新额度",
            ),
          ),
          quotaError && h("div", { style: styles.alertError, role: "alert" }, quotaError),
          Array.isArray(quotaData?.rows) && quotaData.rows.length > 0
            ? h(
                "div",
                {
                  style: {
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                    gap: 12,
                  },
                },
                ...QUOTA_GROUPS.map(({ key, label }) => {
                  const groupRows = quotaData.rows.filter((r) => r.group === key);
                  if (!groupRows.length) return null;
                  return h(
                    "div",
                    {
                      key,
                      style: {
                        padding: "10px 12px",
                        borderRadius: 8,
                        border: `1px solid ${theme.borderSubtle}`,
                        background: theme.surfaceSubtle,
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      },
                    },
                    h("strong", { style: { fontSize: 12 } }, `${label} 模型`),
                    ...groupRows.map((row) =>
                      h(
                        "div",
                        {
                          key: row.period,
                          style: { display: "flex", flexDirection: "column", gap: 4 },
                        },
                        h(
                          "div",
                          {
                            style: {
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              fontSize: 12,
                            },
                          },
                          h("span", { style: styles.muted }, QUOTA_PERIOD_LABELS[row.period] || row.period),
                          h(
                            "strong",
                            { style: { color: quotaToneColor(row.remaining), fontVariantNumeric: "tabular-nums" } },
                            row.disabled ? "已停用" : `${row.remaining}%`,
                          ),
                        ),
                        renderQuotaProgress(row.remaining, 6),
                        h("span", { style: { fontSize: 11, color: theme.textTertiary } }, formatQuotaReset(row)),
                      ),
                    ),
                  );
                }),
              )
            : !quotaError &&
              h(
                "span",
                { style: styles.muted },
                quotaLoading ? "正在读取 Antigravity 剩余额度…" : "暂无额度数据，点击右侧「刷新额度」获取。",
              ),
        ),
      ),

      snapshot?.pendingCleanupCount > 0 &&
        h(
          "div",
          { style: styles.card },
          `有 ${snapshot.pendingCleanupCount} 个已移除账号的残留目录待清理；插件会自动重试。`,
        ),
      otherAccounts.length > 0 &&
        h(
          "div",
          { style: styles.card },
          h(
            "div",
            { style: styles.cardHeader },
            h("strong", { style: { fontSize: 13 } }, `其他已配置账号 (${otherAccounts.length})`),
            h(
              "button",
              {
                type: "button",
                disabled: Boolean(busy),
                style: styles.btnSecondary,
                onClick: async () => {
                  setBusy("refreshAllQuota");
                  setError("");
                  setNotice("");
                  try {
                    const res = await callApi("/api/antigravity-acp/quota/refresh-all", "POST", {
                      force: true,
                      async: true,
                    });
                    if (res?.accepted && res?.progress) {
                      setRefreshAllProgress(res.progress);
                      setNotice(`已在后台并发刷新全部 ${res.progress.total} 个账号额度，完成后逐个实时更新…`);
                      let lastCompleted = res.progress.completed || 0;
                      let consecutiveErrors = 0;
                      let polling = false;
                      const pollStartedAt = Date.now();
                      const finishPolling = async (prog, errText = "") => {
                        if (refreshAllPollRef.current) {
                          clearInterval(refreshAllPollRef.current);
                          refreshAllPollRef.current = null;
                        }
                        if (!panelMountedRef.current) return;
                        setRefreshAllProgress(null);
                        setBusy("");
                        if (errText) {
                          setError(errText);
                        } else if (prog) {
                          const msg =
                            prog.failedCount > 0
                              ? `已刷新 ${prog.refreshedCount} 个账号额度，${prog.failedCount} 个失败，${prog.skippedCount} 个未登录跳过。`
                              : `已并发刷新全部 ${prog.refreshedCount} 个已登录账号额度${prog.skippedCount > 0 ? `（${prog.skippedCount} 个未登录跳过）` : ""}。`;
                          setNotice(msg);
                        }
                        await loadStatus(true);
                      };
                      const pollOnce = async () => {
                        if (!panelMountedRef.current || polling) return;
                        if (Date.now() - pollStartedAt > 180000) {
                          await finishPolling(null, "批量刷新等待超时，已停止轮询，请点击刷新状态查看最新结果。");
                          return;
                        }
                        polling = true;
                        const serialAtStart = quotaStore.sharedQuotaAccountSerial;
                        const accountAtStart = quotaStore.sharedQuotaAccountId;
                        try {
                          const usageData = await callApi("/api/antigravity-acp/usage", "GET");
                          consecutiveErrors = 0;
                          if (!panelMountedRef.current) return;
                          if (
                            usageData?.quota?.rows?.length &&
                            !usageData?.authRevoked &&
                            isCurrentQuotaResponse(serialAtStart, accountAtStart, usageData?.accountId)
                          ) {
                            updateSharedQuotaCache(usageData.quota, usageData.accountId);
                            setQuotaData((prev) =>
                              isNewerQuota(usageData.quota, prev) ? usageData.quota : prev || usageData.quota,
                            );
                          }
                          const prog = usageData?.refreshAllProgress;
                          if (prog) {
                            setRefreshAllProgress(prog);
                            if (prog.completed > lastCompleted) {
                              lastCompleted = prog.completed;
                            }
                            if (!prog.running) {
                              await finishPolling(prog);
                            }
                          } else {
                            await finishPolling(null);
                          }
                        } catch {
                          consecutiveErrors += 1;
                          if (consecutiveErrors >= 5) {
                            await finishPolling(null, "查询批量刷新进度连续失败，请稍后手动刷新状态。");
                          }
                        } finally {
                          polling = false;
                        }
                      };
                      if (!res.progress.running) {
                        await finishPolling(res.progress);
                      } else {
                        if (refreshAllPollRef.current) clearInterval(refreshAllPollRef.current);
                        refreshAllPollRef.current = setInterval(() => {
                          void pollOnce();
                        }, 1500);
                      }
                      return;
                    }
                    if (!panelMountedRef.current) return;
                    const msg =
                      res.failedCount > 0
                        ? `已刷新 ${res.refreshedCount} 个账号额度，${res.failedCount} 个失败，${res.skippedCount} 个未登录跳过。`
                        : `已并发刷新全部 ${res.refreshedCount} 个已登录账号额度${res.skippedCount > 0 ? `（${res.skippedCount} 个未登录跳过）` : ""}。`;
                    setNotice(msg);
                    await loadStatus(true);
                    if (!panelMountedRef.current) return;
                    void loadQuota(false);
                    setBusy("");
                  } catch (err) {
                    if (!panelMountedRef.current) return;
                    setError(err?.message || String(err));
                    setRefreshAllProgress(null);
                    setBusy("");
                  }
                },
              },
              busy === "refreshAllQuota"
                ? refreshAllProgress
                  ? `批量刷新中 (${refreshAllProgress.completed}/${refreshAllProgress.total})…`
                  : "批量刷新中…"
                : "刷新全部额度",
            ),
          ),
          h(
            "div",
            { style: styles.modelGrid },
            ...otherAccounts.map((acc) =>
              h(
                "div",
                { key: acc.id, style: styles.modelRow },
                h(
                  "div",
                  { style: { display: "flex", flexDirection: "column", gap: 3 } },
                  h(
                    "div",
                    { style: styles.titleGroup },
                    h("strong", { style: { fontSize: 13 } }, acc.label),
                    acc.authMeta?.tierName &&
                      h("span", { style: styles.badge("purple") }, acc.authMeta.tierName),
                    h(
                      "span",
                      { style: styles.badge("gray") },
                      `今日 ${formatCompactTokens(acc.usage?.today?.totalTokens || 0)} tok`,
                    ),
                  ),
                  h("span", { style: styles.muted }, acc.profileDir || acc.id),
                ),
                h(
                  "div",
                  { style: styles.actionRow },
                  h(
                    "button",
                    {
                      type: "button",
                      disabled: Boolean(busy),
                      style: styles.btnPrimary,
                      onClick: () =>
                        runAction(
                          `switch:${acc.id}`,
                          "/api/antigravity-acp/accounts/switch",
                          `已切换到账号「${acc.label}」。`,
                          { accountId: acc.id },
                        ),
                    },
                    busy === `switch:${acc.id}` ? "切换中…" : "切换使用",
                  ),
                  acc.id !== "default" &&
                    h(
                      "button",
                      {
                        type: "button",
                        disabled: Boolean(busy),
                        style: styles.btnDanger,
                        onClick: () =>
                          runAction(
                            `remove:${acc.id}`,
                            "/api/antigravity-acp/accounts/remove",
                            `已移除账号「${acc.label}」。`,
                            { accountId: acc.id },
                          ),
                      },
                      "删除",
                    ),
                ),
              ),
            ),
          ),
        ),

      h(
        "div",
        { style: styles.card },
        h(
          "div",
          { style: styles.cardHeader },
          h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 4 } },
            h(
              "div",
              { style: styles.titleGroup },
              h("strong", { style: { fontSize: 13 } }, "限流自动切号（防断流）"),
              h(
                "span",
                { style: styles.badge(snapshot?.settings?.autoFailoverEnabled ? "green" : "gray") },
                snapshot?.settings?.autoFailoverEnabled ? "已开启" : "未开启",
              ),
            ),
            h(
              "span",
              { style: styles.muted },
              "开启后，当当前账号触发 429 限流或额度上限时，自动按余量切换至其他已登录备用账号并无缝重发当前请求（默认关闭）。",
            ),
          ),
          h(
            "button",
            {
              type: "button",
              disabled: Boolean(busy),
              style: snapshot?.settings?.autoFailoverEnabled ? styles.btnSecondary : styles.btnPrimary,
              onClick: () => {
                const next = !(snapshot?.settings?.autoFailoverEnabled === true);
                runAction(
                  "toggleFailover",
                  "/api/antigravity-acp/failover/toggle",
                  next ? "已开启限流自动切号（防断流）。" : "已关闭限流自动切号。",
                  { enabled: next },
                );
              },
            },
            busy === "toggleFailover"
              ? "切换中…"
              : snapshot?.settings?.autoFailoverEnabled
                ? "关闭自动切号"
                : "开启自动切号",
          ),
        ),
      ),
    );

  const renderModelsTab = () =>
    h(
      React.Fragment,
      null,
      h(
        "div",
        { style: styles.cardHeader },
        h(
          "span",
          { style: styles.muted },
          `当前已加载 ${models.length} 个 Antigravity 主模型，可在 DSH 模型选择器中直接点选。`,
        ),
        h(
          "button",
          {
            type: "button",
            disabled: Boolean(busy) || !cli.compatible,
            style: styles.btnPrimary,
            onClick: () =>
              runAction("refresh", "/api/antigravity-acp/refresh", "模型列表已更新。"),
          },
          busy === "refresh" ? "刷新中…" : "刷新模型列表",
        ),
      ),
      h(
        "div",
        { style: styles.card },
        models.length === 0
          ? h(
              "div",
              { style: styles.muted },
              "暂无可用模型。请先在「账号」页点击「登录 Google 账号」完成授权，然后点击「刷新模型列表」。",
            )
          : h(
              "div",
              { style: styles.modelGrid },
              ...models.map((m) =>
                h(
                  "div",
                  { key: m.id, style: styles.modelRow },
                  h(
                    "div",
                    { style: { display: "flex", flexDirection: "column", gap: 2 } },
                    h("strong", { style: { fontSize: 13 } }, m.name),
                    h("span", { style: styles.muted }, m.id),
                  ),
                  h(
                    "div",
                    { style: styles.titleGroup },
                    ...(m.efforts && m.efforts.length > 0
                      ? m.efforts.map((e) =>
                          h("span", { key: e.id, style: styles.badge("gray") }, e.name),
                        )
                      : [h("span", { key: "none", style: styles.muted }, "默认思考模式")]),
                  ),
                ),
              ),
            ),
      ),
    );

  const renderAdvancedTab = () =>
    h(
      "div",
      { style: styles.card },
      h(
        "div",
        { style: styles.kvRow },
        h(
          "div",
          { style: styles.titleGroup },
          h("strong", null, "官方 CLI 路径与版本"),
          cli.available &&
            h("span", { style: styles.badge(cli.compatible ? "gray" : "red") }, `v${cli.version || "unknown"}`),
          cli.available &&
            cli.source &&
            h("span", { style: styles.badge("gray") }, `source: ${cli.source}`),
        ),
        h(
          "div",
          { style: styles.codeBox },
          cli.available ? cli.executablePath : "未检测到官方 Antigravity CLI（agy，需 >= 1.5.1）",
        ),
      ),
      h(
        "div",
        { style: styles.kvRow },
        h("strong", null, "独立隔离 Profile 目录"),
        h("div", { style: styles.codeBox }, snapshot?.profileDir || "加载中…"),
        h(
          "span",
          { style: styles.muted },
          "认证凭据仅由官方签名的 Antigravity CLI（agy）保存在此隔离目录，不碰其他本地客户端数据。",
        ),
      ),
      h(
        "div",
        { style: styles.kvRow },
        h(
          "div",
          { style: styles.cardHeader },
          h(
            "div",
            { style: styles.titleGroup },
            h("strong", null, "agy-fast 批量加速工具"),
            h(
              "span",
              { style: styles.badge(agyFast.enabled && agyFast.available ? "green" : "gray") },
              !agyFast.available
                ? "未检测到"
                : agyFast.enabled
                  ? `已启用 (${agyFast.source === "bundled" ? "内置" : agyFast.source || "就绪"} v${agyFast.version || "0.3.4"})`
                  : "已停用",
            ),
            agyFast.running && h("span", { style: styles.badge("blue") }, "MCP 运行中"),
            agyFast.callCount > 0 &&
              h("span", { style: styles.badge("gray") }, `已加速调用：${agyFast.callCount} 次`),
          ),
          h(
            "button",
            {
              type: "button",
              disabled: Boolean(busy) || !agyFast.available,
              style: agyFast.enabled ? styles.btnSecondary : styles.btnPrimary,
              onClick: () =>
                runAction(
                  "toggleAgyFast",
                  "/api/antigravity-acp/agy-fast/toggle",
                  agyFast.enabled ? "已停用 agy-fast 批量加速工具。" : "已启用 agy-fast 批量加速工具。",
                  { enabled: !agyFast.enabled },
                ),
            },
            busy === "toggleAgyFast"
              ? "切换中…"
              : agyFast.enabled
                ? "停用 agy-fast"
                : "启用 agy-fast",
          ),
        ),
        h(
          "span",
          { style: styles.muted },
          "提供 agy_fast_batch_search / agy_fast_apply_edits / agy_fast_quick_outline / agy_fast_read_slices / agy_fast_run_checks 5 个批量工具，合并多轮搜索、编辑与检查调用。",
        ),
      ),
      h("hr", { style: styles.divider }),
      h(
        "div",
        { style: styles.kvRow },
        h("strong", null, "常驻进程与多轮会话缓存"),
        h(
          "div",
          { style: styles.titleGroup },
          h(
            "span",
            { style: styles.badge(runtime.streamClientAlive ? "green" : "gray") },
            runtime.streamClientAlive ? "常驻 ACP 进程：运行中" : "常驻 ACP 进程：空闲",
          ),
          h("span", { style: styles.badge("gray") }, `热会话数：${runtime.warmSessions}`),
          h(
            "span",
            { style: styles.badge("blue") },
            `多轮缓存命中：${runtime.cacheHits} / ${runtime.cacheHits + runtime.cacheMisses}`,
          ),
        ),
      ),
      h("hr", { style: styles.divider }),
      h(
        "div",
        { style: styles.actionRow },
        h(
          "button",
          {
            type: "button",
            disabled: Boolean(busy),
            style: styles.btnSecondary,
            onClick: () =>
              runAction("reset", "/api/antigravity-acp/reset", "已重置常驻 ACP 连接。"),
          },
          busy === "reset" ? "重置中…" : "重置常驻连接",
        ),
      ),
    );

  const switchTab = (nextTab) => {
    setTab(nextTab);
    setNotice("");
  };

  return h(
    "div",
    { style: styles.root, "data-testid": "antigravity-acp-settings" },
    h(
      "div",
      { style: styles.tabBar },
      h(
        "button",
        { type: "button", style: styles.tab(tab === "account"), onClick: () => switchTab("account") },
        "账号",
      ),
      h(
        "button",
        { type: "button", style: styles.tab(tab === "models"), onClick: () => switchTab("models") },
        `模型${models.length > 0 ? ` (${models.length})` : ""}`,
      ),
      h(
        "button",
        { type: "button", style: styles.tab(tab === "advanced"), onClick: () => switchTab("advanced") },
        "连接与高级",
      ),
    ),
    error && h("div", { style: styles.alertError, role: "alert" }, error),
    notice && !error && h("div", { style: styles.alertInfo }, notice),
    tab === "account"
      ? renderAccountTab()
      : tab === "models"
        ? renderModelsTab()
        : renderAdvancedTab(),
  );
}

exports.AntigravitySettingsPanel = AntigravitySettingsPanel;
