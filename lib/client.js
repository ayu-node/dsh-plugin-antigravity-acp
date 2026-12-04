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
          purple: { bg: "rgba(168,85,247,0.14)", fg: "#a855f7", bd: "rgba(168,85,247,0.32)" },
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

    function AntigravitySettingsPanel() {
      const [tab, setTab] = React.useState("account");
      const [snapshot, setSnapshot] = React.useState(null);
      const [busy, setBusy] = React.useState("");
      const [notice, setNotice] = React.useState("");
      const [error, setError] = React.useState("");
      const [authCode, setAuthCode] = React.useState("");
      const [newAccountLabel, setNewAccountLabel] = React.useState("");

      const loadStatus = React.useCallback(async (silent = false) => {
        if (!silent) setBusy("status");
        try {
          const data = await callApi("/api/antigravity-acp/status", "GET");
          setSnapshot(data);
          setError(data?.auth?.error || "");
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          if (!silent) setBusy("");
        }
      }, []);

      React.useEffect(() => {
        void loadStatus(false);
      }, [loadStatus]);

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
                status?.usage &&
                  h(
                    "span",
                    { style: styles.muted },
                    `当前账号用量：今日 ${formatCompactTokens(status.usage.today?.totalTokens || 0)} tok（${status.usage.today?.requests || 0} 次） · 累计 ${formatCompactTokens(status.usage.total?.totalTokens || 0)} tok`,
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
            h("strong", null, "官方 CLI 路径与版本"),
            h(
              "div",
              { style: styles.codeBox },
              cli.available
                ? `${cli.executablePath}  (v${cli.version || "unknown"}, source=${cli.source})`
                : "未检测到官方 agy.exe（需 >= 1.5.1）",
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

      return h(
        "div",
        { style: styles.root, "data-testid": "antigravity-acp-settings" },
        h(
          "div",
          { style: styles.tabBar },
          h(
            "button",
            { type: "button", style: styles.tab(tab === "account"), onClick: () => setTab("account") },
            "账号",
          ),
          h(
            "button",
            { type: "button", style: styles.tab(tab === "models"), onClick: () => setTab("models") },
            `模型${models.length > 0 ? ` (${models.length})` : ""}`,
          ),
          h(
            "button",
            { type: "button", style: styles.tab(tab === "advanced"), onClick: () => setTab("advanced") },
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
      const isForeignProvider = Boolean(activeProvider && activeProvider !== "antigravity-acp");

      const [info, setInfo] = React.useState(null);
      const [open, setOpen] = React.useState(false);
      const [popoverPos, setPopoverPos] = React.useState(null);
      const [hovered, setHovered] = React.useState(false);
      const [resetting, setResetting] = React.useState(false);
      const wrapRef = React.useRef(null);
      const btnRef = React.useRef(null);
      const popoverRef = React.useRef(null);
      const mountedRef = React.useRef(true);

      React.useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
        };
      }, []);

      const loadUsage = React.useCallback(async () => {
        try {
          const data = await callApi("/api/antigravity-acp/usage", "GET");
          if (mountedRef.current) setInfo(data);
        } catch {
          // 静默忽略网络抖动，不干扰对话区
        }
      }, []);

      const updatePopoverPosition = React.useCallback(() => {
        if (!btnRef.current || typeof window === "undefined") return;
        const rect = btnRef.current.getBoundingClientRect();
        const width = 280;
        const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
        const bottom = Math.max(12, window.innerHeight - rect.top + 8);
        setPopoverPos({ left, bottom });
      }, []);

      React.useEffect(() => {
        if (isForeignProvider) {
          setOpen(false);
          return undefined;
        }
        loadUsage();
        const timer = setInterval(() => {
          if (typeof document === "undefined" || document.visibilityState === "visible") {
            loadUsage();
          }
        }, 12000);
        return () => clearInterval(timer);
      }, [loadUsage, isForeignProvider]);

      // 每轮对话 tokenUsage 变化时立刻同步今日用量，消除轮询延迟
      const usageTick = tokenUsage
        ? `${tokenUsage.uncachedInputTokens ?? 0}:${tokenUsage.cacheReadTokens ?? 0}:${tokenUsage.outputTokens ?? 0}`
        : "";
      React.useEffect(() => {
        if (!isForeignProvider && usageTick) {
          loadUsage();
        }
      }, [usageTick, isForeignProvider, loadUsage]);

      React.useEffect(() => {
        if (!open) return undefined;
        updatePopoverPosition();
        loadUsage();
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
              width: 280,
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
          h(
            "div",
            { style: { fontSize: 11, color: theme.textTertiary, lineHeight: 1.4 } },
            "数据来自官方 agy acp 每轮返回统计（合规模式不探测云端配额百分比）。",
          ),
          h(
            "div",
            { style: { display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 2 } },
            h(
              "button",
              {
                type: "button",
                onClick: () => loadUsage(),
                style: { ...styles.btnSecondary, padding: "4px 10px", fontSize: 12 },
              },
              "刷新",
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
            title: `${info.accountLabel || "主账号"}${info.tierName ? ` (${info.tierName})` : ""} · 点击查看今日与累计用量`,
            style: {
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              height: 24,
              padding: "0 7px",
              borderRadius: 6,
              border: "none",
              background: open || hovered ? theme.surfaceHover : "transparent",
              color: theme.textSecondary,
              fontSize: 12,
              lineHeight: 1,
              cursor: "pointer",
              whiteSpace: "nowrap",
              transition: "background 120ms ease",
            },
          },
          iconSvg,
          h("span", null, `${tierShort} · 今日 ${formatCompactTokens(today.totalTokens)} tok`),
        ),
        popoverNode &&
          (ReactDOM && typeof ReactDOM.createPortal === "function" && typeof document !== "undefined" && document.body
            ? ReactDOM.createPortal(popoverNode, document.body)
            : popoverNode),
      );
    }

    const inject = ["slots"];

    function apply(ctx) {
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
