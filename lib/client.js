window.__ModuleLoader__.load({
  id: "dsh-plugin-antigravity-acp",
  factory: (require) => {
    const React = require("react");
    let ReactDOM;
    try {
      ReactDOM = require("react-dom");
    } catch {
      ReactDOM = undefined;
    }
    const h = React.createElement;

    async function callApi(path, method = "GET", bodyObj) {
      const response = await fetch(path, {
        method,
        credentials: "same-origin",
        headers: method === "POST" ? { "content-type": "application/json" } : undefined,
        body: method === "POST" ? JSON.stringify(bodyObj || {}) : undefined,
      });
      let data;
      try {
        data = await response.json();
      } catch {
        throw new Error(`接口返回无效响应 (HTTP ${response.status})`);
      }
      if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || `请求失败 (HTTP ${response.status})`);
      }
      return data;
    }

    // 对齐 DSH 官方 Design Tokens（--dsw-alias-* / --dsw-specific-*），自动适配深/浅色与任意第三方皮肤插件
    const theme = {
      textPrimary: "var(--dsw-alias-label-primary, var(--dsh-text-primary, #e5e7eb))",
      textSecondary: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-caption, rgba(148,163,184,0.92)))",
      textTertiary: "var(--dsw-alias-label-tertiary, var(--dsw-alias-label-dimmed, rgba(148,163,184,0.74)))",
      surfaceCard: "var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.06)))",
      surfaceSubtle: "var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.05))",
      surfaceMenu: "var(--dsw-specific-menu, var(--dsw-alias-bg-elevated, var(--dsh-bg-elevated, #181a1f)))",
      surfaceHover: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12))",
      surfaceActive: "var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.16))",
      borderPrimary: "var(--dsw-alias-border-l1, rgba(128,128,128,0.24))",
      borderSubtle: "var(--dsw-alias-border-l2, rgba(128,128,128,0.16))",
      brandText: "var(--dsw-alias-brand-text, var(--dsw-alias-brand-primary, #3b82f6))",
      dangerText: "var(--dsw-alias-label-error, #ef4444)",
      successText: "var(--dsw-alias-hovercard-state-done, #22c55e)",
    };

    const styles = {
      root: {
        display: "flex",
        flexDirection: "column",
        gap: 16,
        color: theme.textPrimary,
        fontSize: 13,
        lineHeight: 1.5,
        maxWidth: 760,
      },
      tabBar: {
        display: "flex",
        alignItems: "center",
        gap: 8,
        borderBottom: `1px solid ${theme.borderSubtle}`,
        paddingBottom: 12,
      },
      tab: (active) => ({
        padding: "6px 14px",
        borderRadius: 8,
        border: active ? `1px solid ${theme.borderPrimary}` : "1px solid transparent",
        background: active ? theme.surfaceActive : "transparent",
        color: active ? theme.textPrimary : theme.textSecondary,
        fontWeight: active ? 600 : 400,
        cursor: "pointer",
        fontSize: 13,
      }),
      actionRow: {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 10,
      },
      btnPrimary: {
        padding: "7px 14px",
        borderRadius: 8,
        border: `1px solid ${theme.borderPrimary}`,
        background: theme.surfaceActive,
        color: theme.textPrimary,
        fontWeight: 600,
        cursor: "pointer",
        fontSize: 13,
      },
      btnSecondary: {
        padding: "7px 14px",
        borderRadius: 8,
        border: `1px solid ${theme.borderPrimary}`,
        background: theme.surfaceSubtle,
        color: theme.textPrimary,
        cursor: "pointer",
        fontSize: 13,
      },
      btnDanger: {
        padding: "7px 14px",
        borderRadius: 8,
        border: "1px solid rgba(239,68,68,0.35)",
        background: "rgba(239,68,68,0.12)",
        color: theme.dangerText,
        cursor: "pointer",
        fontSize: 13,
      },
      card: {
        border: `1px solid ${theme.borderPrimary}`,
        borderRadius: 12,
        background: theme.surfaceCard,
        padding: 16,
        display: "flex",
        flexDirection: "column",
        gap: 12,
      },
      cardHeader: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        flexWrap: "wrap",
      },
      titleGroup: {
        display: "flex",
        alignItems: "center",
        gap: 8,
        flexWrap: "wrap",
      },
      badge: (tone) => {
        const map = {
          green: { bg: "rgba(34,197,94,0.14)", fg: theme.successText, bd: "rgba(34,197,94,0.3)" },
          blue: { bg: "rgba(59,130,246,0.14)", fg: theme.brandText, bd: "rgba(59,130,246,0.3)" },
          purple: { bg: "rgba(168,85,247,0.16)", fg: "#c084fc", bd: "rgba(192,132,252,0.36)" },
          gray: { bg: theme.surfaceSubtle, fg: theme.textSecondary, bd: theme.borderSubtle },
          red: { bg: "rgba(239,68,68,0.14)", fg: theme.dangerText, bd: "rgba(239,68,68,0.3)" },
        }[tone || "gray"];
        return {
          display: "inline-flex",
          alignItems: "center",
          padding: "2px 8px",
          borderRadius: 6,
          fontSize: 12,
          background: map.bg,
          color: map.fg,
          border: `1px solid ${map.bd}`,
        };
      },
      divider: {
        height: 1,
        background: theme.borderSubtle,
        border: 0,
        margin: "2px 0",
      },
      muted: {
        color: theme.textSecondary,
        fontSize: 12,
      },
      alertError: {
        padding: "10px 12px",
        borderRadius: 8,
        border: "1px solid rgba(239,68,68,0.35)",
        background: "rgba(239,68,68,0.1)",
        color: theme.dangerText,
        fontSize: 12,
      },
      alertInfo: {
        padding: "10px 12px",
        borderRadius: 8,
        border: "1px solid rgba(59,130,246,0.32)",
        background: "rgba(59,130,246,0.1)",
        color: theme.textPrimary,
        fontSize: 12,
        display: "flex",
        flexDirection: "column",
        gap: 6,
      },
      codeBox: {
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: 12,
        padding: "6px 10px",
        borderRadius: 6,
        background: theme.surfaceSubtle,
        border: `1px solid ${theme.borderSubtle}`,
        wordBreak: "break-all",
        color: theme.textPrimary,
      },
      modelGrid: {
        display: "flex",
        flexDirection: "column",
        gap: 8,
      },
      modelRow: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        padding: "10px 12px",
        borderRadius: 8,
        border: `1px solid ${theme.borderSubtle}`,
        background: theme.surfaceSubtle,
        flexWrap: "wrap",
      },
      kvRow: {
        display: "flex",
        flexDirection: "column",
        gap: 4,
      },
    };

    const QUOTA_GROUPS = [
      { key: "gemini", label: "Gemini" },
      { key: "claudeGpt", label: "Claude / GPT" },
    ];
    const QUOTA_PERIOD_LABELS = { fiveHours: "5 小时", week: "每周" };
    const QUOTA_PERIOD_SHORT = { fiveHours: "5h", week: "周" };

    let sharedQuotaCache = null;
    let sharedQuotaAt = 0;
    let sharedQuotaAccountId = "";
    let sharedQuotaInflight = null;
    let sharedQuotaForceInflight = null;

    function isNewerQuota(next, prev) {
      if (!next?.rows?.length) return false;
      if (!prev?.rows?.length) return true;
      const nextMs = Date.parse(next.updatedAt || "");
      const prevMs = Date.parse(prev.updatedAt || "");
      if (!Number.isFinite(nextMs)) return false;
      if (!Number.isFinite(prevMs)) return true;
      return nextMs > prevMs;
    }

    /** 切换账号时无条件重置前端共享缓存，避免跨账号串号或旧时间戳阻断更新 */
    function syncQuotaAccount(accountId) {
      if (!accountId) return false;
      if (sharedQuotaAccountId && sharedQuotaAccountId !== accountId) {
        sharedQuotaCache = null;
        sharedQuotaAt = 0;
        sharedQuotaInflight = null;
        sharedQuotaForceInflight = null;
        sharedQuotaAccountId = accountId;
        return true;
      }
      sharedQuotaAccountId = accountId;
      return false;
    }

    function updateSharedQuotaCache(quota, accountId) {
      const switched = syncQuotaAccount(accountId);
      if (!quota?.rows?.length) return switched;
      if (switched || isNewerQuota(quota, sharedQuotaCache)) {
        sharedQuotaCache = quota;
        const parsedAt = Date.parse(quota.updatedAt || "");
        sharedQuotaAt = Number.isFinite(parsedAt) ? parsedAt : 0;
      }
      return switched;
    }

    function loadSharedQuota(force = false) {
      if (!force && sharedQuotaCache && Date.now() - sharedQuotaAt < 60000) {
        return Promise.resolve({ quota: sharedQuotaCache, stale: false, refreshing: false });
      }
      // 强制刷新也做前端并发合并，避免设置页与底部胶囊同时触发双请求
      if (force && sharedQuotaForceInflight) return sharedQuotaForceInflight;
      if (!force && (sharedQuotaForceInflight || sharedQuotaInflight)) {
        return sharedQuotaForceInflight || sharedQuotaInflight;
      }
      const accountAtStart = sharedQuotaAccountId;
      const task = callApi(
        force ? "/api/antigravity-acp/quota?force=1" : "/api/antigravity-acp/quota",
        "GET",
      )
        .then((res) => {
          if (res?.quota) {
            if (!accountAtStart || !sharedQuotaAccountId || sharedQuotaAccountId === accountAtStart) {
              sharedQuotaCache = res.quota;
              sharedQuotaAt = res.stale ? 0 : Date.now();
            }
            return {
              quota: res.quota,
              stale: Boolean(res.stale),
              refreshing: Boolean(res.refreshing),
            };
          }
          throw new Error("未获取到剩余额度数据");
        })
        .finally(() => {
          if (sharedQuotaInflight === task) sharedQuotaInflight = null;
          if (sharedQuotaForceInflight === task) sharedQuotaForceInflight = null;
        });
      if (force) {
        sharedQuotaForceInflight = task;
      } else {
        sharedQuotaInflight = task;
      }
      return task;
    }

    function clearSharedQuotaCache() {
      sharedQuotaCache = null;
      sharedQuotaAt = 0;
      sharedQuotaInflight = null;
      sharedQuotaForceInflight = null;
    }

    function quotaToneColor(remaining) {
      const n = Number(remaining);
      if (!Number.isFinite(n)) return theme.textSecondary;
      if (n < 10) return theme.dangerText;
      if (n < 30) return "#f59e0b";
      return theme.successText;
    }

    function formatQuotaReset(row) {
      if (row?.disabled) return "当前周期暂不可用（已达上级限额）";
      if (!row || row.resetPending) return "未开始计时";
      const ms = Date.parse(row.resetAt);
      if (!Number.isFinite(ms) || ms <= 0) return "未开始计时";
      return `${new Date(ms).toLocaleString()} 重置`;
    }

    function resolveActiveModelId(modelSelection) {
      if (!modelSelection || typeof modelSelection !== "object") return "";
      const candidate =
        modelSelection.next?.model ||
        modelSelection.pending?.model ||
        modelSelection.current?.model ||
        modelSelection.selected?.model ||
        modelSelection.lastUsed?.model ||
        modelSelection.model ||
        "";
      return typeof candidate === "string" ? candidate.trim() : "";
    }

    function resolveQuotaGroupForModel(modelId) {
      const raw = String(modelId || "");
      if (/claude|gpt|opus|sonnet/iu.test(raw)) return "claudeGpt";
      if (/gemini|orchestrator/iu.test(raw)) return "gemini";
      return "";
    }

    function renderQuotaProgress(remaining, height = 6) {
      const pct = Math.max(0, Math.min(100, Number(remaining) || 0));
      return h(
        "div",
        {
          role: "progressbar",
          "aria-valuemin": 0,
          "aria-valuemax": 100,
          "aria-valuenow": pct,
          style: {
            width: "100%",
            height,
            borderRadius: height,
            overflow: "hidden",
            background: theme.surfaceActive,
          },
        },
        h("div", {
          style: {
            width: `${pct}%`,
            height: "100%",
            borderRadius: height,
            background: quotaToneColor(pct),
            transition: "width 240ms ease",
          },
        }),
      );
    }

    function AntigravitySettingsPanel() {
      const [tab, setTab] = React.useState("account");
      const [snapshot, setSnapshot] = React.useState(null);
      const [busy, setBusy] = React.useState("");
      const [notice, setNotice] = React.useState("");
      const [error, setError] = React.useState("");
      const [authCode, setAuthCode] = React.useState("");
      const [newAccountLabel, setNewAccountLabel] = React.useState("");
      const [quotaData, setQuotaData] = React.useState(() => sharedQuotaCache);
      const [quotaLoading, setQuotaLoading] = React.useState(false);
      const [quotaSyncing, setQuotaSyncing] = React.useState(false);
      const [quotaError, setQuotaError] = React.useState("");
      const panelMountedRef = React.useRef(true);
      const panelSwrTimerRef = React.useRef(null);

      React.useEffect(() => {
        panelMountedRef.current = true;
        return () => {
          panelMountedRef.current = false;
          if (panelSwrTimerRef.current) {
            clearTimeout(panelSwrTimerRef.current);
            panelSwrTimerRef.current = null;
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
          if (!panelMountedRef.current) return;
          setQuotaData(res.quota);
          setQuotaSyncing(Boolean(res.refreshing));
          // SWR 秒返旧快照后，温和等待后台校准完成并自动拉取最新值
          if (res.refreshing && !force) {
            if (panelSwrTimerRef.current) clearTimeout(panelSwrTimerRef.current);
            panelSwrTimerRef.current = setTimeout(() => {
              panelSwrTimerRef.current = null;
              if (!panelMountedRef.current) return;
              void loadSharedQuota(true)
                .then((fresh) => {
                  if (!panelMountedRef.current) return;
                  setQuotaData(fresh.quota);
                  setQuotaSyncing(false);
                })
                .catch(() => {
                  if (panelMountedRef.current) setQuotaSyncing(false);
                });
            }, 300);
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
        if (!silent) setBusy("status");
        try {
          const data = await callApi("/api/antigravity-acp/status", "GET");
          if (!panelMountedRef.current) return;
          setSnapshot(data);
          const switched = updateSharedQuotaCache(data?.quota, data?.activeAccountId);
          if (data?.quota?.rows?.length) {
            setQuotaData((prev) => (switched || isNewerQuota(data.quota, prev) ? data.quota : prev || data.quota));
          } else if (switched || !data?.auth?.authenticated) {
            setQuotaData(null);
          }
          setError(data?.auth?.error || "");
        } catch (err) {
          if (panelMountedRef.current) setError(err?.message || String(err));
        } finally {
          if (!silent && panelMountedRef.current) setBusy("");
        }
      }, []);

      React.useEffect(() => {
        void loadStatus(false);
        void loadQuota(false);
      }, [loadStatus, loadQuota]);

      const runAction = async (key, path, successHint, bodyObj) => {
        setBusy(key);
        setError("");
        setNotice("");
        try {
          const data = await callApi(path, "POST", bodyObj);
          setSnapshot(data);
          if (key === "submit") setAuthCode("");
          if (key === "addAccount") setNewAccountLabel("");
          if (successHint) setNotice(successHint);
          if (data?.auth?.error) setError(data.auth.error);
          if (key === "logout" || key === "addAccount" || key.startsWith("switch:") || key.startsWith("remove:") || key === "installCli" || key === "submit") {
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
            if (data?.auth?.authenticated) {
              const needForce = key === "submit" || key === "installCli";
              void loadQuota(needForce);
            }
          }
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy("");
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
                    `官方 CLI ${cli.version || "已检测到"}`,
                  )
                : h("span", { style: styles.badge("red") }, "未检测到官方 agy.exe"),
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
                        navigator.clipboard?.writeText(auth.authorizationUrl);
                        setNotice("已复制官方登录链接。");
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
                  h("span", { style: { fontWeight: 500 } }, "云端剩余额度（agy /usage）"),
                  h(
                    "span",
                    { style: styles.muted },
                    quotaData?.updatedAt
                      ? `上次读取：${new Date(quotaData.updatedAt).toLocaleString()} · ${quotaSyncing ? "后台校准中…" : "不消耗模型额度"}`
                      : "通过官方 agy -p /usage 查询 5 小时与每周剩余配额（不消耗模型额度）",
                  ),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    disabled: quotaLoading || !cli.available,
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
                    quotaLoading ? "正在读取官方 agy 剩余额度…" : "暂无额度数据，点击右侧「刷新额度」获取。",
                  ),
            ),
          ),

          otherAccounts.length > 0 &&
            h(
              "div",
              { style: styles.card },
              h("strong", { style: { fontSize: 13 } }, `其他已配置账号 (${otherAccounts.length})`),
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
              cli.available ? cli.executablePath : "未检测到官方 agy.exe（需 >= 1.5.1）",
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
              "认证凭据仅由官方签名的 agy.exe 保存在此隔离目录，不碰 Antigravity 桌面端或 T3 Code 数据。",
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
              "提供 batch_search / apply_edits / quick_outline / read_slices / run_checks 5 个批量工具，合并多轮搜索、编辑与检查调用。",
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

    function formatCompactTokens(value) {
      const n = Number(value) || 0;
      if (n >= 1000000) return `${(n / 1000000).toFixed(n >= 10000000 ? 1 : 2).replace(/\.0+$/u, "")}M`;
      if (n >= 1000) return `${(n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0+$/u, "")}K`;
      return String(Math.trunc(n));
    }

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
      const [quotaData, setQuotaData] = React.useState(() => sharedQuotaCache);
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
        return () => {
          mountedRef.current = false;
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
          if (mountedRef.current) {
            setQuotaData(res.quota);
            setQuotaSyncing(Boolean(res.refreshing));
            setQuotaError("");
          }
          // SWR 秒返旧快照后，复用后台校准任务并无缝刷新到最新值
          if (res.refreshing && !force) {
            if (pillSwrTimerRef.current) clearTimeout(pillSwrTimerRef.current);
            pillSwrTimerRef.current = setTimeout(() => {
              pillSwrTimerRef.current = null;
              if (!mountedRef.current) return;
              void loadSharedQuota(true)
                .then((fresh) => {
                  if (!mountedRef.current) return;
                  setQuotaData(fresh.quota);
                  setQuotaSyncing(false);
                })
                .catch(() => {
                  if (mountedRef.current) setQuotaSyncing(false);
                });
            }, 300);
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

      const loadUsage = React.useCallback(async () => {
        try {
          const data = await callApi("/api/antigravity-acp/usage", "GET");
          if (mountedRef.current) {
            const sig = JSON.stringify([
              data?.authenticated,
              data?.accountId,
              data?.accountLabel,
              data?.tierName,
              data?.usage?.today?.requests,
              data?.usage?.today?.totalTokens,
              data?.usage?.total?.totalTokens,
              data?.quota?.updatedAt,
              data?.quotaRefreshing,
              data?.autoFailoverEnabled,
              data?.lastFailover?.at,
              (data?.accounts || []).map((a) => `${a.id}:${a.isActive ? 1 : 0}:${a.authenticated ? 1 : 0}:${a.quota?.updatedAt || ""}`).join(","),
            ]);
            if (sig !== lastUsageSigRef.current) {
              lastUsageSigRef.current = sig;
              setInfo(data);
            }
            setQuotaSyncing(Boolean(data?.quotaRefreshing));
            const switched = updateSharedQuotaCache(data?.quota, data?.accountId);
            if (data?.quota?.rows?.length) {
              setQuotaData((prev) => (switched || isNewerQuota(data.quota, prev) ? data.quota : prev || data.quota));
            } else if (switched || !data?.authenticated) {
              if (pillSwrTimerRef.current) {
                clearTimeout(pillSwrTimerRef.current);
                pillSwrTimerRef.current = null;
              }
              setQuotaData(null);
            }
          }
        } catch {
          // 静默忽略网络抖动，不干扰对话区
        }
      }, []);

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
        loadUsage();
        loadQuota(false);
        return undefined;
      }, [loadUsage, loadQuota, isForeignProvider]);

      // 按需自适应轮询：弹窗展开或后台校准时 12s，平时静默状态放宽到 60s（对话结束会由 usageTick 立刻同步）
      const pollIntervalMs = open || quotaSyncing ? 12000 : 60000;
      React.useEffect(() => {
        if (isForeignProvider) return undefined;
        const timer = setInterval(() => {
          if (typeof document === "undefined" || document.visibilityState === "visible") {
            loadUsage();
          }
        }, pollIntervalMs);
        return () => clearInterval(timer);
      }, [loadUsage, isForeignProvider, pollIntervalMs]);

      // 每轮对话 tokenUsage 变化时立刻同步今日用量；云端额度自动校准带 60s 冷却防抖且不锁定按钮
      const usageTick = tokenUsage
        ? `${tokenUsage.uncachedInputTokens ?? 0}:${tokenUsage.cacheReadTokens ?? 0}:${tokenUsage.outputTokens ?? 0}`
        : "";
      React.useEffect(() => {
        if (isForeignProvider || !usageTick) return undefined;
        loadUsage();
        const now = Date.now();
        if (now - lastAutoQuotaAtRef.current < 60000) return undefined;
        const quotaTimer = setTimeout(() => {
          lastAutoQuotaAtRef.current = Date.now();
          if (mountedRef.current) setQuotaSyncing(true);
          void loadSharedQuota(true)
            .then((fresh) => {
              if (!mountedRef.current) return;
              setQuotaData(fresh.quota);
              setQuotaSyncing(false);
              setQuotaError("");
            })
            .catch(() => {
              if (mountedRef.current) setQuotaSyncing(false);
            });
        }, 1500);
        return () => clearTimeout(quotaTimer);
      }, [usageTick, isForeignProvider, loadUsage]);

      React.useEffect(() => {
        if (!open) return undefined;
        updatePopoverPosition();
        loadUsage();
        loadQuota(false);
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
      }, [open, loadUsage, updatePopoverPosition]);

      if (isForeignProvider || !info || !info.authenticated) return null;

      const today = info.usage?.today || {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
      };
      const total = info.usage?.total || { requests: 0, totalTokens: 0 };
      const tierShort = shortTierLabel(info.tierName);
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
        setSwitchingId(acc.id);
        try {
          if (pillSwrTimerRef.current) {
            clearTimeout(pillSwrTimerRef.current);
            pillSwrTimerRef.current = null;
          }
          const data = await callApi("/api/antigravity-acp/accounts/switch", "POST", { accountId: acc.id });
          syncQuotaAccount(data?.activeAccountId || acc.id);
          clearSharedQuotaCache();
          if (data?.quota?.rows?.length) {
            updateSharedQuotaCache(data.quota, data?.activeAccountId || acc.id);
            setQuotaData(data.quota);
          } else {
            setQuotaData(null);
          }
          setQuotaError("");
          await loadUsage();
          if (data?.auth?.authenticated) {
            void loadQuota(false);
          }
        } catch (err) {
          if (mountedRef.current) setQuotaError(err?.message || String(err));
        } finally {
          if (mountedRef.current) setSwitchingId("");
        }
      };

      const handleReset = async () => {
        setResetting(true);
        try {
          await callApi("/api/antigravity-acp/usage/reset", "POST", {});
          await loadUsage();
        } catch {
          // ignore
        } finally {
          setResetting(false);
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
              h("span", { style: { fontWeight: 600, fontSize: 12 } }, "云端剩余额度"),
              quotaLoading
                ? h("span", { style: { fontSize: 11, color: theme.textTertiary } }, "读取中…")
                : quotaSyncing
                  ? h("span", { style: { fontSize: 11, color: theme.textTertiary } }, "后台校准中…")
                  : quotaData?.updatedAt &&
                    h(
                      "span",
                      { style: { fontSize: 11, color: theme.textTertiary } },
                      new Date(quotaData.updatedAt).toLocaleTimeString(),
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
                  const quotaSummary = !acc.authenticated
                    ? "未登录"
                    : acc5h && accWeek
                      ? `5h ${acc5h.disabled ? "停用" : `${acc5h.remaining}%`} · 周 ${accWeek.disabled ? "停用" : `${accWeek.remaining}%`}`
                      : "待查额度";
                  const isBusyThis = switchingId === acc.id;
                  const canSwitch = !acc.isActive && acc.authenticated && !switchingId;
                  return h(
                    "button",
                    {
                      key: acc.id,
                      type: "button",
                      disabled: !canSwitch,
                      title: !acc.authenticated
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
                        opacity: !acc.authenticated ? 0.6 : 1,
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
            "剩余额度来自官方 agy -p /usage 实时快照（不消耗额度）；Token 统计来自本地 ACP 每轮回报。",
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
                style: { ...styles.btnSecondary, padding: "4px 10px", fontSize: 12 },
              },
              resetting ? "清零中…" : "清零统计",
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
            title: `${info.accountLabel || "主账号"}${info.tierName ? ` (${info.tierName})` : ""}${isQuotaLow ? " · 当前模型组额度告急，点击快捷切号" : " · 点击查看今日与累计用量"}`,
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

    const UNIX_ROOT_DIRS = new Set([
      "bin", "boot", "dev", "etc", "home", "lib", "lib64", "media",
      "mnt", "opt", "proc", "root", "run", "sbin", "srv", "sys", "tmp", "usr", "var",
    ]);

    const COMMON_PROJECT_DIRS = new Set([
      "src", "lib", "bin", "test", "tests", "dist", "build", "docs", "scripts",
      "config", "configs", "packages", "apps", "plugins", "components", "pages",
      "utils", "hooks", "assets", "public", "static", "vendor", "tools", "cmd",
      "pkg", "internal", "include", "resources", "examples", "node_modules",
    ]);

    const KNOWN_FILE_EXT_RE =
      /\.(?:js|mjs|cjs|ts|tsx|jsx|json|jsonc|jsonl|md|mdx|txt|yml|yaml|toml|ini|cfg|conf|env|lock|log|csv|tsv|xml|html|htm|css|scss|less|vue|svelte|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|bat|cmd|exe|dll|so|dylib|app|dmg|msi|pkg|zip|tar|gz|tgz|zstd|7z|rar|png|jpg|jpeg|gif|webp|svg|ico|pdf|doc|docx|xls|xlsx|ppt|pptx|sql|db|sqlite|pb|pbtxt|wasm|map)$/iu;

    /**
     * 判断 DSH 渲染为 _fileMention_ 的行内代码是否属于非文件路径（命令、路由、IP/CIDR、指标、配置键、函数表达式等）。
     * 优先放行真实文件路径与可执行程序（如 model.js、agy.exe、lib/quota.js、~/.local/bin/agy、C:\...、/etc/hosts）。
     */
    function isNonFileMention(raw) {
      const text = String(raw || "").trim();
      if (!text) return false;
      // 1. 明显函数调用（标识符紧贴括号）、正则字面量或代码语法符号（箭头/可选链/分号/花括号）
      if (
        /[a-zA-Z0-9_$]\([^)]*\)/u.test(text) ||
        /^\/(?:\^|.*\\[dDwWsS.*+?()[\]|]).*\/[gimsuvy]*$/u.test(text) ||
        /=>|->|\?\.|[;{}]|===|!==/u.test(text)
      )
        return true;
      // 2. URL（http://、https://、file:// 等）
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(text)) return true;
      // 3. HTTP 动词 + 路由 / API 路由
      if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//iu.test(text)) return true;
      if (/^\/api(?:\/|$)/iu.test(text)) return true;
      // 4. 含命令行参数标志或带空格的斜杠对比（如 agy -p /usage、max / p95 / stddev、Find-NetRoute -...）
      if (/\s--?[a-zA-Z]/u.test(text) || /^--?[a-zA-Z][a-zA-Z0-9_-]*(?:\s|$)/u.test(text)) return true;
      if (/\s\/\s/u.test(text)) return true;
      // 5. 优先放行明确的真实本地文件与可执行程序路径（兼容 Program Files (x86) 与 Next.js [id]/page.tsx）
      if (/^[a-zA-Z]:[\\/]/u.test(text) || /^~[\\/]/u.test(text) || /^\.\.?[\\/]/u.test(text)) return false;
      if (!/\s/u.test(text) && !/[=]/u.test(text) && KNOWN_FILE_EXT_RE.test(text)) return false;
      // 6. 剩余含赋值/方括号的配置片段（如 avg=3.71ms、route-exclude-address: [192.168.31.0/24]）
      if (/[[\]=]/u.test(text)) return true;
      // 6. IP / CIDR / 端口 / IPv6 / MAC / Wi-Fi 标准 / 数值单位 / 序号 / 转义符
      if (/^\d{1,3}(?:\.\d{1,3}){2}\.(?:\d{1,3}|x)(?:\/\d{1,2}|:\d{1,5})?$/iu.test(text)) return true;
      if (/^[0-9a-fA-F:]*::[0-9a-fA-F:]*(?:\/\d{1,3})?$/u.test(text)) return true;
      if (/^(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}(?:\/[0-9a-fA-F]{2})?$/u.test(text)) return true;
      if (/^802\.11[a-z0-9/]+$/iu.test(text)) return true;
      if (/^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(text)) return true;
      if (/^\d+(?:\.\d+)?(?:\s*~\s*\d+(?:\.\d+)?)?\s*(?:ms|s|us|ns|bps|kbps|mbps|gbps|kb|mb|gb|tb|hz|khz|mhz|ghz|dbm|%|px|rem)$/iu.test(text)) return true;
      if (/^\d+\.\s+\S/u.test(text)) return true;
      if (/^\\[tnr0bfv\\'"]$/u.test(text)) return true;
      // 7. 含空格的非路径短语（如 avg 3.71ms、.NET Ping、WPA2/WPA3 混合、Unexpected '...' TSV）
      if (/\s/u.test(text) && !/[\\/].+\.[a-zA-Z0-9]{1,8}$/u.test(text)) return true;
      // 8. 单段斜杠命令（排除真实 Unix 根目录）
      const slashCmd = /^\/([a-zA-Z][a-zA-Z0-9_-]{0,31})$/u.exec(text);
      if (slashCmd && !UNIX_ROOT_DIRS.has(slashCmd[1].toLowerCase())) return true;
      // 9. 无扩展名的两段斜杠词对（如 group/period、WLAN-AutoConfig/Operational），放行常见代码/系统目录
      const slashPair = /^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/u.exec(text);
      if (slashPair) {
        const head = slashPair[1].toLowerCase();
        if (!UNIX_ROOT_DIRS.has(head) && !COMMON_PROJECT_DIRS.has(head)) return true;
      }
      // 10. 无斜杠的点号配置键/槽位名（如 settings.section、conversation.input.dock、tun.route-exclude-address）
      if (!/[\\/]/u.test(text) && /^[a-zA-Z_][a-zA-Z0-9_-]*(?:\.[a-zA-Z_][a-zA-Z0-9_-]*)+$/u.test(text)) {
        const lastSeg = text.slice(text.lastIndexOf(".") + 1);
        if (lastSeg.length >= 4 || lastSeg.includes("-")) return true;
      }
      return false;
    }

    /**
     * 无侵入修复 DSH 将斜杠命令、API 路由与函数调用表达式误渲染为文件按钮的问题：
     * 保留 DSH 原生蓝色文字，隐藏文件图标、禁用点击打开文件管理器，不删改 React DOM 节点。
     */
    function installNonFileMentionFix() {
      if (typeof document === "undefined") return () => {};
      const STYLE_ID = "dsh-antigravity-nonfile-mention-fix";
      let styleEl = document.getElementById(STYLE_ID);
      if (!styleEl) {
        styleEl = document.createElement("style");
        styleEl.id = STYLE_ID;
        styleEl.textContent = [
          'button[data-dsh-nonfile-code="1"] {',
          "  cursor: text !important;",
          "  user-select: text !important;",
          "  -webkit-user-select: text !important;",
          "}",
          'button[data-dsh-nonfile-code="1"]:hover {',
          "  text-decoration: none !important;",
          "}",
          'button[data-dsh-nonfile-code="1"] > svg {',
          "  display: none !important;",
          "}",
        ].join("\n");
        (document.head || document.documentElement).appendChild(styleEl);
      }

      const patchNode = (el) => {
        if (!el || el.nodeType !== 1) return;
        const text = (el.getAttribute("title") || el.textContent || "").trim();
        if (el.dataset.dshNonfileText === text) return;
        el.dataset.dshNonfileText = text;
        if (isNonFileMention(text)) {
          if (el.dataset.dshNonfileCode !== "1") {
            el.dataset.dshOrigAriaLabel = el.getAttribute("aria-label") || "";
            el.dataset.dshOrigTabindex = el.getAttribute("tabindex") ?? "";
          }
          el.dataset.dshNonfileCode = "1";
          el.setAttribute("aria-label", text);
          el.setAttribute("tabindex", "-1");
        } else if (el.dataset.dshNonfileCode) {
          // 流式输出中途从命令前缀增长为真实路径（如 /us -> /usr/local/bin/agy）时，完整还原原属性
          delete el.dataset.dshNonfileCode;
          if (el.dataset.dshOrigAriaLabel) {
            el.setAttribute("aria-label", el.dataset.dshOrigAriaLabel);
          }
          if (el.dataset.dshOrigTabindex !== undefined) {
            if (el.dataset.dshOrigTabindex === "") el.removeAttribute("tabindex");
            else el.setAttribute("tabindex", el.dataset.dshOrigTabindex);
          }
          delete el.dataset.dshOrigAriaLabel;
          delete el.dataset.dshOrigTabindex;
        }
      };

      const isFileMentionButton = (el) =>
        Boolean(
          el &&
            el.nodeType === 1 &&
            el.tagName === "BUTTON" &&
            typeof el.className === "string" &&
            el.className.includes("_fileMention_"),
        );

      const scanSubtree = (root) => {
        if (!root || root.nodeType !== 1 || root.isConnected === false) return;
        if (root.tagName === "BUTTON") {
          if (isFileMentionButton(root)) patchNode(root);
          return;
        }
        if (typeof root.getElementsByTagName === "function") {
          const buttons = root.getElementsByTagName("button");
          for (let i = 0; i < buttons.length; i += 1) {
            if (isFileMentionButton(buttons[i])) patchNode(buttons[i]);
          }
        }
      };

      /** 仅增量扫描本次变更涉及的节点，避免流式输出期间每帧全页 querySelectorAll */
      const pendingRoots = new Set();
      let rafId = 0;
      let usedRaf = false;
      const scheduleFlush = () => {
        if (rafId) return;
        if (typeof requestAnimationFrame === "function") {
          usedRaf = true;
          rafId = requestAnimationFrame(flushPending);
        } else {
          usedRaf = false;
          rafId = setTimeout(flushPending, 16);
        }
      };
      const flushPending = () => {
        rafId = 0;
        if (pendingRoots.size === 0) return;
        const roots = Array.from(pendingRoots);
        // 若父子节点同时入队，跳过被已入队祖先包含的子节点，避免重复扫描同一子树
        const deduped =
          roots.length <= 1
            ? roots
            : roots.filter((node) => {
                if (!node || node.isConnected === false) return false;
                let cur = node.parentElement;
                while (cur) {
                  if (pendingRoots.has(cur)) return false;
                  cur = cur.parentElement;
                }
                return true;
              });
        pendingRoots.clear();
        for (let i = 0; i < deduped.length; i += 1) {
          scanSubtree(deduped[i]);
        }
      };

      const onInterceptClick = (e) => {
        const target = e.target && typeof e.target.closest === "function"
          ? e.target.closest('button[data-dsh-nonfile-code="1"]')
          : null;
        if (!target) return;
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
      };

      const onInterceptKeyDown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        onInterceptClick(e);
      };

      document.addEventListener("click", onInterceptClick, true);
      document.addEventListener("keydown", onInterceptKeyDown, true);

      let observer = null;
      const observeRoot = document.body || document.documentElement;
      if (typeof MutationObserver === "function" && observeRoot) {
        observer = new MutationObserver((records) => {
          for (let i = 0; i < records.length; i += 1) {
            const rec = records[i];
            if (rec.type === "characterData") {
              // O(1) 标签短路：_fileMention_ 文本最多嵌套 1 层于 BUTTON 内，99.9% 流式正文直接跳过
              const p1 = rec.target && rec.target.parentElement;
              if (isFileMentionButton(p1)) {
                pendingRoots.add(p1);
              } else {
                const p2 = p1 && p1.parentElement;
                if (isFileMentionButton(p2)) pendingRoots.add(p2);
              }
            } else if (rec.type === "childList" && rec.addedNodes) {
              for (let j = 0; j < rec.addedNodes.length; j += 1) {
                const node = rec.addedNodes[j];
                if (node && node.nodeType === 1) pendingRoots.add(node);
              }
            }
          }
          if (pendingRoots.size > 0) scheduleFlush();
        });
        observer.observe(observeRoot, { childList: true, subtree: true, characterData: true });
      }
      if (observeRoot) scanSubtree(observeRoot);

      return () => {
        if (observer) observer.disconnect();
        pendingRoots.clear();
        if (rafId) {
          if (usedRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
          else clearTimeout(rafId);
          rafId = 0;
        }
        document.removeEventListener("click", onInterceptClick, true);
        document.removeEventListener("keydown", onInterceptKeyDown, true);
        if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
      };
    }

    const inject = ["slots"];

    function apply(ctx) {
      // 0. 无侵入修复 DSH 将命令/路由/函数表达式误判为文件按钮（保留蓝色文字，去文件图标与打开文件行为）
      if (typeof ctx.effect === "function") {
        ctx.effect(() => installNonFileMentionFix(), "antigravity-acp: non-file mention fix");
      } else {
        installNonFileMentionFix();
      }

      // 1. 注册到 DSH 设置左侧导航栏（一级菜单：Antigravity ACP）
      ctx.slots.inject("settings.section", () =>
        ctx.slots.register(
          {
            name: "settings.section",
            id: "antigravity-acp",
            order: 60,
            label: () => "Antigravity ACP",
          },
          AntigravitySettingsPanel,
        ),
      );

      // 2. 同时挂载到“内置插件”配置槽位，方便从插件列表直接打开
      ctx.slots.inject("plugins.bundle.config", () =>
        ctx.slots.register(
          {
            name: "plugins.bundle.config",
            key: "dsh-plugin-antigravity-acp",
          },
          AntigravitySettingsPanel,
        ),
      );

      // 3. 挂载到对话底部状态栏（紧跟 ActivityPill / UsagePill 之后）展示当前账号套餐与今日用量
      ctx.slots.inject("conversation.composer.dock", () =>
        ctx.slots.register(
          {
            name: "conversation.composer.dock",
            id: "antigravity-acp-quota",
            order: 2,
          },
          AntigravityQuotaPill,
        ),
      );
    }

    return { inject, apply };
  },
});
