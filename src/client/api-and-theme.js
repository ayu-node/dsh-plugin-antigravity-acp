async function callApi(path, method = "GET", bodyObj, options = {}) {
  const defaultTimeout =
    typeof path === "string" && path.includes("/cli/install")
      ? 150000
      : typeof path === "string" && path.includes("/quota")
        ? 45000
        : 35000;
  const timeoutMs = Number.isFinite(options?.timeoutMs) ? options.timeoutMs : defaultTimeout;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timedOut = false;
  let timer;
  const onCallerAbort = () => controller?.abort(options.signal?.reason);
  if (options?.signal?.aborted) onCallerAbort();
  else options?.signal?.addEventListener?.("abort", onCallerAbort, { once: true });
  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  try {
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: method === "POST" ? { "content-type": "application/json" } : undefined,
      body: method === "POST" ? JSON.stringify(bodyObj || {}) : undefined,
      ...(controller ? { signal: controller.signal } : options?.signal ? { signal: options.signal } : {}),
    });
    let data;
    try {
      data = await response.json();
    } catch (err) {
      if (timedOut || options?.signal?.aborted) throw err;
      throw new Error(`接口返回无效响应 (HTTP ${response.status})`);
    }
    if (response.ok && options?.allowBusinessError === true && data && typeof data === "object") {
      return data;
    }
    if (!response.ok || data?.ok === false) {
      throw new Error(data?.error || `请求失败 (HTTP ${response.status})`);
    }
    return data;
  } catch (err) {
    if (timedOut) throw new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)，请稍后重试`);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    options?.signal?.removeEventListener?.("abort", onCallerAbort);
  }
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
    minWidth: 0,
    overflowWrap: "anywhere",
  },
  tabBar: {
    flexWrap: "wrap",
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

function formatCompactTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1000000) return `${(n / 1000000).toFixed(n >= 10000000 ? 1 : 2).replace(/\.0+$/u, "")}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0+$/u, "")}K`;
  return String(Math.trunc(n));
}

exports.callApi = callApi;
exports.theme = theme;
exports.styles = styles;
exports.formatCompactTokens = formatCompactTokens;
