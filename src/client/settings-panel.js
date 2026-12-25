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

// 两个页签只解释同一份快照，不因展开引导再次访问 CLI。
function expired(snapshot) {
  return snapshot?.catalogIssue === "expired" || /invalid_grant|登录已失效|授权已过期|登录已过期|token.{0,24}expired/iu.test(snapshot?.auth?.error || "");
}

function setupStatus(snapshot, failed, count) {
  if (failed) return "连接失败，请检查 DSH 与插件连接后重试「刷新状态」或「刷新模型列表」。";
  if (!snapshot) return "正在检查 DSH 与插件连接…";
  const { cli, auth, runtime, catalogIssue } = snapshot;
  if (cli?.available === false) return "未检测到官方 CLI，请在「账号」页安装或检查路径后刷新状态。";
  if (cli?.available !== true || cli.versionStatus === "unknown" || typeof cli.compatible !== "boolean")
    return "无法确认 CLI 版本，请在「账号」页刷新状态。";
  if (!cli.compatible) return "CLI 版本不兼容，请在「账号」页更新官方 CLI 后刷新状态。";
  if (auth?.inProgress) return "等待浏览器授权，请回到「账号」页完成登录。";
  const detail = String(auth?.error || "");
  if (expired(snapshot))
    return "登录已失效，请在「账号」页重新登录 Google 账号。";
  if (catalogIssue === "quota" || /quota[ _-]?(?:exhausted|exceeded|reached)|额度不足|额度已达上限/iu.test(detail))
    return "额度不足，请在「账号」页刷新额度，等待对应周期重置。";
  if (catalogIssue === "limited" || /\b429\b|rate[ _-]?limit|resource[ _-]?exhausted/iu.test(detail))
    return "请求受限，请稍后重试并检查额度。";
  if (catalogIssue === "connection" || /ETIMEDOUT|ECONN|network|连接失败|超时/iu.test(detail))
    return "模型连接失败，请检查网络后重试「刷新模型列表」。";
  if (auth?.verificationPending) return "正在验证登录状态，请稍候，无需重复登录。";
  if (auth?.authenticated === false || snapshot.authRevoked)
    return "尚未登录，请在「账号」页点击「登录 Google 账号」。";
  if (auth?.authenticated !== true) return "登录状态未确认，请刷新状态。";
  if (detail) return "模型状态未确认，请查看错误提示后刷新模型列表。";
  if (parseInt(runtime?.nodeVersion, 10) < 24) return "需要 Node.js 24 或更高版本，请检查 DSH 运行环境。";
  if (!count) return "已登录，暂未加载到可用模型。请刷新模型列表。";
  if (!/^\d+\./u.test(runtime?.nodeVersion || "")) return "Node.js 版本未回报，请在「连接与高级」核对运行环境。";
  return "";
}

// 只读宿主为当前入口明确提供的选择，不把目录第一项或上次调用当作当前选择。
function selectionLabel(selection, models) {
  const selected = selection?.next ?? selection?.pending ?? selection?.current ?? selection?.selected ?? selection;
  if ((selected?.provider ?? selection?.provider) !== "antigravity-acp" || !selected?.model)
    return "当前模型与思考等级请以聊天框选择器为准。";
  const model = models.find(m => m.id === selected.model);
  if (!model) return "所选模型不在当前列表中，请刷新列表或在聊天框重新选择。";
  const level = selected.reasoningEffort ?? selected.reasoning?.effort ?? selected.effort;
  const effort = model.efforts?.find(e => e.id === level)?.name || (typeof level === "string" && level) || "未回报";
  return "当前模型：" + (model.name || model.id) + " · 思考等级：" + effort;
}

const CLI_INSTALL_PHASES = {
  idle: "等待安装", manifest: "正在获取官方安装清单…", checking: "正在检查 CLI 版本…",
  downloading: "正在下载官方 CLI…", verifying: "正在校验下载文件…", extracting: "正在解压官方 CLI…",
  stopping: "正在停止现有 CLI 连接…", replacing: "正在替换官方 CLI…", finalizing: "正在完成安装…",
  completed: "官方 CLI 安装完成", failed: "官方 CLI 安装失败", cancelled: "官方 CLI 安装已取消",
  unknown: "官方 CLI 安装结果待确认",
};

function normalizeCliInstallProgress(value = {}) {
  const phase = Object.hasOwn(CLI_INSTALL_PHASES, value.phase) ? value.phase : "idle";
  const completed = phase === "completed" && value.running === false;
  const totalBytes = Number.isFinite(value.totalBytes) && value.totalBytes > 0 ? value.totalBytes : null;
  return {
    ...value, phase, running: value.running === true,
    operationId: typeof value.operationId === "string" ? value.operationId : "",
    downloadedBytes: Number.isFinite(value.downloadedBytes) ? Math.max(0, value.downloadedBytes) : 0,
    totalBytes,
    // 传输完毕仍有校验和替换；只有整个安装完成才显示 100%。
    percent: completed ? 100 : phase === "downloading" && totalBytes !== null && Number.isFinite(value.percent)
      ? Math.max(0, Math.min(99.9, value.percent)) : null,
    restartRequired: value.restartRequired === true,
    error: typeof value.error === "string" ? value.error : "",
  };
}

function restoreCliInstallReminder(current, data) {
  const progress = normalizeCliInstallProgress(data?.progress || {});
  if (current) return progress.restartRequired && !current.restartRequired ? { ...current, restartRequired: true } : current;
  return progress.restartRequired ? progress : null;
}

function cliInstallProgressView(value) {
  const progress = normalizeCliInstallProgress(value);
  const percentText = progress.percent === null ? "" : `${Math.floor(progress.percent * 10) / 10}%`;
  const bytes = n => `${Math.trunc(n).toLocaleString("zh-CN")} B`;
  const detail = progress.phase === "downloading"
    ? `${bytes(progress.downloadedBytes)} / ${progress.totalBytes === null ? "总大小未知" : bytes(progress.totalBytes)}${percentText ? ` · 下载 ${percentText}` : " · 下载进度待确认"}`
    : progress.phase === "completed" ? "100%" : "";
  return { ...progress, label: CLI_INSTALL_PHASES[progress.phase], detail, percentText };
}

// 仅管理本次安装的进度，不写账号、额度或 runAction 的忙碌状态。
function createCliInstallTracker({ api, onProgress, onConnection, previousOperationId = "", previousRestartRequired = false, now = Date.now,
  schedule = setTimeout, unschedule = clearTimeout }) {
  const startedAt = now();
  let active = true, timer = null, controller = null, operationId = "", latest = null;
  let confirmationTimer = null, resolveConfirmation = null, confirmation = null;
  const stop = (completed = false) => {
    active = false;
    if (timer !== null) unschedule(timer);
    if (confirmationTimer !== null) unschedule(confirmationTimer);
    timer = confirmationTimer = null;
    controller?.abort();
    controller = null;
    const resolve = resolveConfirmation;
    resolveConfirmation = null;
    resolve?.(completed);
  };
  const isTerminal = p => ["completed", "failed", "cancelled"].includes(p?.phase) && !p.running;
  const accept = (value, authoritative = false) => {
    if (!active || !value || typeof value.operationId !== "string" || !value.operationId) return false;
    if (operationId && operationId !== value.operationId) return false;
    if (!operationId && !authoritative && (value.operationId === previousOperationId ||
      !Number.isFinite(Date.parse(value.startedAt)) || Date.parse(value.startedAt) < startedAt)) return false;
    const progress = normalizeCliInstallProgress({ ...value,
      restartRequired: value.restartRequired === true || latest?.restartRequired === true || previousRestartRequired });
    if (latest && !authoritative && (isTerminal(latest) && !isTerminal(progress) ||
      Date.parse(progress.updatedAt) < Date.parse(latest.updatedAt))) return false;
    operationId = progress.operationId;
    latest = progress;
    onProgress(progress);
    if (resolveConfirmation && isTerminal(progress)) stop(progress.phase === "completed");
    return true;
  };
  const poll = async () => {
    timer = null;
    if (!active) return;
    controller = typeof AbortController === "function" ? new AbortController() : null;
    try {
      const data = await api("/api/antigravity-acp/cli/install/progress", "GET", undefined,
        { signal: controller?.signal, timeoutMs: 5000 });
      if (!active) return;
      onConnection(resolveConfirmation ? "安装结果正在确认，将继续查询服务端终态。" : "");
      accept(data?.progress);
    } catch (err) {
      if (active) onConnection(`进度连接暂时中断：${err?.message || String(err)}。安装请求仍在等待，将自动重试查询。`);
    } finally {
      controller = null;
      // 响应完成后再安排下一次，慢请求也始终只有一个在途轮询。
      if (active) timer = schedule(() => { void poll(); }, 650);
    }
  };
  onConnection("");
  onProgress(normalizeCliInstallProgress({ phase: "manifest", running: true, restartRequired: previousRestartRequired,
    startedAt: new Date(startedAt).toISOString() }));
  timer = schedule(() => { void poll(); }, 650);
  return {
    acceptPost(data) {
      if (!data?.progress?.operationId) throw new Error("安装接口未返回进度，请刷新状态确认。");
      if (!accept(data.progress, true)) return false;
      if (latest.phase !== "completed" || latest.running) throw new Error(latest.error || "安装请求未完成，请刷新状态确认。");
      return true;
    },
    fail(err) {
      if (!active) return false;
      // GET 已确认的完成状态优先于长 POST 的传输错误，保留重启提醒。
      if (latest?.phase === "completed" && !latest.running) return true;
      if (isTerminal(latest)) return false;
      if (err?.name === "AbortError") {
        latest = normalizeCliInstallProgress({ ...latest, phase: "cancelled", running: false,
          error: err.message || String(err), restartRequired: latest?.restartRequired || previousRestartRequired });
        onProgress(latest);
        stop();
        return false;
      }
      // POST 仅能证明通信结果；由同一 operationId 的 GET 确认真正终态。
      if (confirmation) return confirmation;
      onConnection(`安装响应连接中断：${err?.message || String(err)}。安装结果正在确认，将继续查询服务端终态。`);
      confirmation = new Promise((resolve) => { resolveConfirmation = resolve; });
      confirmationTimer = schedule(() => {
        latest = normalizeCliInstallProgress({ ...latest, phase: "unknown", running: false,
          restartRequired: latest?.restartRequired || previousRestartRequired,
          error: "安装结果尚未确认，已停止自动查询。请关闭并重开设置页查看完成提醒，勿重复安装。" });
        onProgress(latest);
        stop();
      }, 30000);
      return confirmation;
    },
    getError() { return latest?.error; },
    stop,
  };
}

function AntigravitySettingsPanel({ useProjection } = {}) {
  const selection = typeof useProjection === "function" ? useProjection("modelSelection") : undefined;
  const [tab, setTab] = React.useState("account");
  const [snapshot, setSnapshot] = React.useState(null);
  const [busy, setBusy] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [error, setError] = React.useState("");
  const [authCode, setAuthCode] = React.useState("");
  const [newAccountLabel, setNewAccountLabel] = React.useState("");
  const [quotaSnapshot, setQuotaData] = React.useState(() => quotaStore.sharedQuotaCache);
  const [quotaLoading, setQuotaLoading] = React.useState(false);
  const [quotaSyncing, setQuotaSyncing] = React.useState(false);
  const [quotaError, setQuotaError] = React.useState("");
  const [refreshAllProgress, setRefreshAllProgress] = React.useState(null);
  const [statusFailed, setStatusFailed] = React.useState(false);
  const [cliInstallProgress, setCliInstallProgress] = React.useState(null);
  const [cliInstallConnection, setCliInstallConnection] = React.useState("");
  const cliInstallTrackerRef = React.useRef(null);
  const panelMountedRef = React.useRef(true);
  const panelAbortRef = React.useRef(null);
  const panelSwrTimerRef = React.useRef(null);
  const refreshAllPollRef = React.useRef(null);
  const quotaRequestRef = React.useRef(0);
  const usageRevisionRef = React.useRef(0);

  // 状态请求可能跨过一次清零。保留其他字段的更新，但不能用旧统计覆盖新统计。
  const applySnapshot = (data, revision) => {
    setStatusFailed(false);
    const stale = revision !== usageRevisionRef.current;
    setSnapshot((prev) => stale && prev?.activeAccountId === data?.activeAccountId && prev?.usage
      ? { ...data, usage: prev.usage, recentUsage: [] } : data);
  };

  React.useEffect(() => {
    panelMountedRef.current = true;
    panelAbortRef.current = typeof AbortController === "function" ? new AbortController() : null;
    const onSharedQuota = (quota, accountChange) => {
      setQuotaData(quota);
      if (accountChange) {
        // 只撤回属于旧账号的切换提示，保留本次切号成功及无关的操作通知。
        setNotice((prev) => prev?.switchTarget && prev.switchTarget !== accountChange.accountId ? "" : prev);
        quotaRequestRef.current++;
        setQuotaLoading(false);
        setQuotaError("");
        setQuotaSyncing(false);
        // 后台自动切号可能只通过 /usage 或 /quota 被发现，需要补取设置页状态。
        if (accountChange.snapshot) { setStatusFailed(false); setError(""); setSnapshot(accountChange.snapshot); }
        else void loadStatus(true);
      }
    };
    const onUsageReset = (id, usage) => {
      usageRevisionRef.current++;
      setSnapshot((prev) => prev?.activeAccountId === id ? { ...prev, usage, recentUsage: [] } : prev);
    };
    quotaStore.usageResetListeners.add(onUsageReset);
    sharedQuotaListeners.add(onSharedQuota);
    // 服务端保留至 DSH 重启；重开面板恢复提醒，迟到结果不得覆盖本轮安装。
    const progressSignal = panelAbortRef.current?.signal;
    void callApi("/api/antigravity-acp/cli/install/progress", "GET", undefined,
      { signal: progressSignal, timeoutMs: 5000 }).then((data) => {
      if (!panelMountedRef.current || progressSignal?.aborted) return;
      setCliInstallProgress((current) => restoreCliInstallReminder(current, data));
    }).catch(() => {});
    return () => {
      panelMountedRef.current = false;
      cliInstallTrackerRef.current?.stop();
      cliInstallTrackerRef.current = null;
      panelAbortRef.current?.abort();
      sharedQuotaListeners.delete(onSharedQuota);
      quotaStore.usageResetListeners.delete(onUsageReset);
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
    const request = ++quotaRequestRef.current;
    if (panelMountedRef.current) {
      setQuotaLoading(true);
      setQuotaError("");
    }
    try {
      const res = await loadSharedQuota(force, false, panelAbortRef.current?.signal);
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
          void loadSharedQuota(false, true, panelAbortRef.current?.signal)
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
      if (panelMountedRef.current && request === quotaRequestRef.current && err?.name !== "AbortError") {
        setQuotaError(err?.message || String(err));
        setQuotaSyncing(false);
      }
    } finally {
      if (panelMountedRef.current && request === quotaRequestRef.current) setQuotaLoading(false);
    }
  }, []);

  const loadStatus = React.useCallback(async (silent = false, { preserveError = false, refreshCli = false } = {}) => {
    const revision = usageRevisionRef.current;
    const serialAtStart = quotaStore.sharedQuotaAccountSerial;
    const accountAtStart = quotaStore.sharedQuotaAccountId;
    if (!silent) setBusy("status");
    try {
      const data = await callApi(refreshCli ? "/api/antigravity-acp/refresh" : "/api/antigravity-acp/status",
        refreshCli ? "POST" : "GET", refreshCli ? { cliOnly: true } : undefined,
        { signal: panelAbortRef.current?.signal });
      if (!panelMountedRef.current || !isCurrentQuotaResponse(serialAtStart, accountAtStart, data?.activeAccountId)) return;
      applySnapshot(data, revision);
      if (data?.authRevoked && quotaStore.sharedQuotaCache) clearSharedQuotaCache();
      const switched = updateSharedQuotaCache(data?.quota, data?.activeAccountId, data);
      if (data?.quota?.rows?.length) {
        setQuotaData((prev) => (switched || isNewerQuota(data.quota, prev) ? data.quota : prev || data.quota));
      } else if (switched || data?.authRevoked || (!data?.auth?.authenticated && !data?.auth?.verificationPending)) {
        setQuotaData(null);
      }
      if (!preserveError) setError(data?.persistence?.error
        ? data.persistence.error || "账号状态未能保存到磁盘"
        : data?.auth?.error || "");
      return data;
    } catch (err) {
      if (panelMountedRef.current && serialAtStart === quotaStore.sharedQuotaAccountSerial) {
        setStatusFailed(true);
        if (!preserveError) setError(err?.message || String(err));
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
    if (!snapshot?.auth?.verificationPending && !snapshot?.auth?.inProgress) return undefined;
    const timer = setInterval(() => { void loadStatus(true); }, 5000);
    return () => clearInterval(timer);
  }, [snapshot?.auth?.verificationPending, snapshot?.auth?.inProgress, loadStatus]);

  const runAction = async (key, path, successHint, bodyObj) => {
    const revision = usageRevisionRef.current;
    const serial = quotaStore.sharedQuotaAccountSerial;
    const owner = quotaStore.sharedQuotaAccountId;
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
    // beginSharedMutation 本身会推进账号序列，从写操作开始后的序列判断安装期间是否切号。
    const installSerial = quotaStore.sharedQuotaAccountSerial;
    setBusy(key);
    setError("");
    setNotice("");
    let installTracker = null;
    if (key === "installCli") {
      cliInstallTrackerRef.current?.stop();
      installTracker = createCliInstallTracker({ api: callApi,
        previousOperationId: cliInstallProgress?.operationId,
        previousRestartRequired: cliInstallProgress?.restartRequired === true,
        onProgress: (progress) => {
          if (panelMountedRef.current) setCliInstallProgress((current) => ({ ...progress,
            restartRequired: progress.restartRequired || current?.restartRequired === true }));
        },
        onConnection: (message) => { if (panelMountedRef.current) setCliInstallConnection(message); },
      });
      cliInstallTrackerRef.current = installTracker;
    }
    try {
      const data = await callApi(path, "POST", bodyObj, key === "installCli" ? { signal: panelAbortRef.current?.signal } : undefined);
      if (!panelMountedRef.current) return;
      // 安装结果独立保留；旧账号快照仍受原有写序列和账号序列保护。
      if (installTracker && (cliInstallTrackerRef.current !== installTracker || !installTracker.acceptPost(data))) return;
      if (installTracker && !isCurrentQuotaResponse(installSerial, owner, data?.activeAccountId)) return;
      // 若期间底部胶囊或其他组件发起了更新的账号/认证写操作，丢弃过期响应，避免覆盖新账号 UI 与共享缓存
      if (mutationToken !== null && !isCurrentSharedMutation(mutationToken)) return;
      if (mutationToken === null && !isCurrentQuotaResponse(serial, owner, data?.activeAccountId)) return;
      applySnapshot(data, revision);
      if (key === "submit") setAuthCode("");
      if (key === "addAccount") setNewAccountLabel("");
      if (data?.cleanupPending) setNotice("账号已移除，残留目录将在后台重试清理。");
      else if ((key === "refresh" || key === "submit") && setupStatus(data, false, data?.models?.length)) setNotice("");
      else if (successHint) setNotice(key.startsWith("switch:")
        ? { switchTarget: data.activeAccountId, message: successHint } : successHint);
      if (data?.persistence?.error) setError(data.persistence.error);
      else if (data?.auth?.error) setError(data.auth.error);
      if (isAccountOrAuthMutation) {
        if (panelSwrTimerRef.current) {
          clearTimeout(panelSwrTimerRef.current);
          panelSwrTimerRef.current = null;
        }
        setQuotaSyncing(false);
        setQuotaError("");
        syncQuotaAccount(data?.activeAccountId, data);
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
      if (installTracker) {
        if (cliInstallTrackerRef.current !== installTracker) return;
        const completed = await installTracker.fail(err);
        if (cliInstallTrackerRef.current !== installTracker) return;
        if (completed) {
          if (panelMountedRef.current) setNotice("CLI 已安装完成，但安装响应未完整接收。请重启 DSH 后继续使用。");
          return;
        }
      }
      if (panelMountedRef.current && (mutationToken === null ? serial === quotaStore.sharedQuotaAccountSerial : isCurrentSharedMutation(mutationToken))) {
        if (key === "refresh") setStatusFailed(true);
        setError(installTracker?.getError() || err?.message || String(err));
      }
    } finally {
      const ownsInstall = !installTracker || cliInstallTrackerRef.current === installTracker;
      installTracker?.stop();
      if (installTracker && ownsInstall) {
        cliInstallTrackerRef.current = null;
        if (panelMountedRef.current) setCliInstallConnection("");
      }
      if (panelMountedRef.current && ownsInstall) setBusy((current) => current === key ? "" : current);
    }
  };

  const cli = snapshot?.cli || { available: false, compatible: false };
  const auth = snapshot?.auth || { authenticated: false, inProgress: false };
  const runtime = snapshot?.runtime || {};
  const agyFast = snapshot?.agyFast || { available: false, enabled: false, running: false, source: "", version: "", callCount: 0 };
  const models = Array.isArray(snapshot?.models) ? snapshot.models.filter(m => m?.id && m.id !== "default") : [];
  const accounts = Array.isArray(snapshot?.accounts)
    ? snapshot.accounts
    : [{ id: "default", label: "主账号" }];
  const activeAccountId = snapshot?.activeAccountId || "default";
  const quotaData = quotaStore.sharedQuotaAccountId && quotaStore.sharedQuotaAccountId !== activeAccountId
    ? null : quotaSnapshot;
  const activeAccount = accounts.find((a) => a.id === activeAccountId) || accounts[0];
  const otherAccounts = accounts.filter((a) => a.id !== activeAccountId);

  const loginLabel = !snapshot || statusFailed ? "待确认" : expired(snapshot) ? "登录已失效" : auth.inProgress ? "等待浏览器授权…"
    : auth.verificationPending ? "登录状态待验证…" : auth.authenticated && !snapshot.authRevoked ? "已登录"
    : auth.authenticated === false || snapshot.authRevoked ? "未登录" : "待确认";
  const usageValue = value => Number.isFinite(value) ? formatCompactTokens(value) : "未回报";
  const issue = setupStatus(snapshot, statusFailed, models.length);
  const ready = !issue;
  const nodeVersion = runtime.nodeVersion;
  const modelHint = ready ? selectionLabel(selection, models) : "";
  const refreshModels = (label) => h("button", {
    type: "button", disabled: Boolean(busy) || !cli.compatible,
    style: ready ? styles.btnSecondary : styles.btnPrimary,
    onClick: () => runAction("refresh", "/api/antigravity-acp/refresh", "模型列表已更新。"),
  }, busy === "refresh" ? "刷新中…" : label);
  const setup = h("div", { style: { ...styles.kvRow, minWidth: 0 }, "data-testid": "setup-status", role: "status", "aria-atomic": true },
    h("strong", null, issue || "已就绪 · 已加载 " + models.length + " 个官方模型"),
    modelHint && h("span", { style: styles.muted }, modelHint));
  const checks = h("details", { style: styles.card },
    h("summary", { style: { cursor: "pointer", fontWeight: 600 } }, "首次使用检查"),
    h("ul", { style: { marginBottom: 0, paddingLeft: 20 } },
      h("li", null, "DSH 设置接口：" + (statusFailed ? "连接失败" : snapshot ? "接口已连接" : "检测中") + ""),
      h("li", null, "Node.js：" + (nodeVersion ? nodeVersion + (parseInt(nodeVersion, 10) >= 24 ? " · 已就绪" : " · 需处理") : "版本未回报，需 24 或以上")),
      h("li", null, "官方 CLI：" + (statusFailed ? "待确认" : cli.available && cli.compatible ? "已就绪" : snapshot ? "需处理" : "待确认")),
      h("li", null, "登录：" + loginLabel),
      h("li", null, "模型目录：" + (ready ? "已就绪，在聊天框左下角选择模型并发出首问。" : "待确认，见上方提示。")),
      h("li", null, "agy-fast（可选）：" + (agyFast.running ? "运行中" : agyFast.available && agyFast.enabled ? "已启用，等待调用" : "未启用，不影响聊天"))));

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
          "aria-label": "新账号备注名（可选）",
          placeholder: "新账号备注名（可选）",
          onChange: (e) => setNewAccountLabel(e.target.value),
          style: {
            minWidth: 0, flex: "1 1 200px",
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
                "官方 CLI 已按 Google 官方清单校验安装完成。请重启 DSH 后继续使用。",
              ),
          },
          busy === "installCli"
            ? "正在校验/更新官方 CLI…"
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
            onClick: () => loadStatus(false, { refreshCli: true }),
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
                ...(auth.authenticated ? styles.btnSecondary : styles.btnPrimary),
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
            h("span", { style: styles.badge(loginLabel === "已登录" ? "green" : "gray") }, loginLabel),
            auth.authenticated &&
              auth.tierName &&
              h("span", { style: styles.badge("purple") }, auth.tierName),
          ),
          !snapshot || statusFailed ? null : cli.available
            ? h(
                "span",
                { style: styles.badge(cli.compatible ? "gray" : "red") },
                `官方 CLI ${cli.version || "版本未确认"}`,
              )
            : h("span", { style: styles.badge("red") }, "未检测到官方 CLI（agy）"),
        ),

        !cli.compatible &&
          cli.manualBinPath &&
          h(
            "div",
            { style: { color: theme.textSecondary, fontSize: 12, marginTop: 8, overflowWrap: "anywhere" } },
            `若网络受限或在线安装失败，也可安装官方桌面端，或将官方 CLI 放入 ${cli.manualBinPath}，然后点击「刷新状态」。`,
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
              { style: { display: "flex", flexWrap: "wrap", gap: 8, marginTop: 4 } },
              h("input", {
                type: "text",
                value: authCode,
                "aria-label": "Google 授权码或完整回调链接",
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
                  minWidth: 0, flex: 1,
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
            h("span", { style: { fontWeight: 500 } }, "模型与用量"),
            snapshot?.usage &&
              h(
                "span",
                { style: styles.muted },
                `当前账号用量：今日 ${usageValue(snapshot.usage.today?.totalTokens)} tok（${snapshot.usage.today?.requests ?? "未回报"} 次） · 累计 ${usageValue(snapshot.usage.total?.totalTokens)} tok`,
              ),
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
                    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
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
                        renderQuotaProgress(row, label, "设置页", 6),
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
                    }, { allowBusinessError: true });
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
                        await loadStatus(true, { preserveError: Boolean(errText) });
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
                      `今日 ${usageValue(acc.usage?.today?.totalTokens)} tok`,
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
          ready ? "可在聊天框左下角选择模型和思考等级。" : "请按上方提示完成检查。",
        ),
        refreshModels("刷新模型列表"),
      ),
      h(
        "div",
        { style: styles.card },
        !ready
          ? h("button", { type: "button", style: styles.btnSecondary, onClick: () => switchTab("account") }, "返回账号页")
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
          cli.available ? cli.executablePath || "CLI 路径未回报" : "未检测到官方 Antigravity CLI（agy，需 >= 1.5.1）",
        ),
      ),
      h(
        "div",
        { style: styles.kvRow },
        h("strong", null, "独立隔离 Profile 目录"),
        h("div", { style: styles.codeBox }, snapshot?.profileDir || (snapshot ? "目录未回报" : "加载中…")),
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
                  ? "已启用"
                  : "已停用",
            ),
            agyFast.available && h("span", { style: styles.badge("gray") },
              ({ bundled: "内置", local: "本机", config: "指定路径" }[agyFast.source] || "来源待确认") +
              " · " + (agyFast.running && agyFast.version ? "v" + agyFast.version : "版本待确认")),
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
          "合并搜索、大纲、切片、编辑与检查。符号定位、签名大纲和失败即停需 v0.3.5 及以上。版本以引擎握手为准。",
        ),
      ),
      h("hr", { style: styles.divider }),
      h(
        "div",
        { style: styles.kvRow },
        h("strong", null, "本机会话与模型缓存"),
        h("span", { style: styles.muted }, "Node.js " + (nodeVersion || "版本未回报") + " · 本机续用和预热不保证模型缓存命中。分段耗时、Token 和预热记录见用量明细。"),
        snapshot?.recentUsage?.length ? __localRequire("quota-pill.js").recentUsageDetails(snapshot.recentUsage)
          : h("span", { style: styles.muted }, "本次运行暂无用量回报。"),
        h(
          "div",
          { style: styles.titleGroup },
          h(
            "span",
            { style: styles.badge(runtime.streamClientAlive ? "green" : "gray") },
            runtime.streamClientAlive == null ? "常驻 ACP 进程：未回报" : runtime.streamClientAlive ? "常驻 ACP 进程：运行中" : "常驻 ACP 进程：空闲",
          ),
          h("span", { style: styles.badge("gray") }, `热会话数：${runtime.warmSessions ?? "未回报"}`),
          h(
            "span",
            { style: styles.badge("blue") },
            Number.isSafeInteger(runtime.cacheHits) && Number.isSafeInteger(runtime.cacheMisses)
              ? "本机会话命中：" + runtime.cacheHits + " / " + (runtime.cacheHits + runtime.cacheMisses) : "本机会话命中：未回报",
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

  const installView = cliInstallProgress ? cliInstallProgressView(cliInstallProgress) : null;
  const installProgressRegion = installView && h("section", {
    style: { ...styles.card, gap: 8 }, "aria-label": "官方 CLI 安装进度", "aria-busy": installView.running,
  },
    h("strong", { role: "status", "aria-live": "polite" }, installView.label),
    (installView.running || installView.phase === "completed") && h("progress", { max: 100, ...(installView.percent === null ? {} : { value: installView.percent, "aria-valuenow": installView.percent }),
      "aria-label": "官方 CLI 安装进度", "aria-valuemin": 0, "aria-valuemax": 100,
      "aria-valuetext": `${installView.label}${installView.detail ? ` · ${installView.detail}` : " · 进度不确定"}`,
      style: { width: "100%", height: 10, accentColor: theme.brandText } }),
    installView.detail && h("span", { style: { ...styles.muted, fontVariantNumeric: "tabular-nums" } }, installView.detail),
    installView.version && h("span", { style: styles.muted }, `版本：${installView.version}`),
    installView.executablePath && h("span", { style: styles.codeBox }, installView.executablePath),
    installView.error && h("div", { role: "alert", style: { color: theme.dangerText } }, installView.error),
    cliInstallConnection && h("span", { role: "status", style: styles.muted }, cliInstallConnection),
    installView.restartRequired && h("strong", { role: "alert", style: { color: theme.brandText } },
      "请重启 DSH 后继续使用。刷新浏览器页面不会重启 DSH。"));

  const switchTab = (nextTab) => {
    setTab(nextTab);
    setNotice("");
  };

  return h(
    "div",
    { style: styles.root, "data-testid": "antigravity-acp-settings" },
    h(
      "div",
      { style: styles.tabBar, role: "group", "aria-label": "Antigravity 设置分页" },
      h(
        "button",
        { type: "button", style: styles.tab(tab === "account"), "aria-pressed": tab === "account", onClick: () => switchTab("account") },
        "账号",
      ),
      h(
        "button",
        { type: "button", style: styles.tab(tab === "models"), "aria-pressed": tab === "models", onClick: () => switchTab("models") },
        `模型${models.length > 0 ? ` (${models.length})` : ""}`,
      ),
      h(
        "button",
        { type: "button", style: styles.tab(tab === "advanced"), "aria-pressed": tab === "advanced", onClick: () => switchTab("advanced") },
        "连接与高级",
      ),
    ),
    installProgressRegion,
    error && h("div", { style: styles.alertError, role: "alert" }, error),
    notice && !error && h("div", { role: "status", style: styles.alertInfo }, notice.message ?? notice),
    tab !== "advanced" && h("div", { style: styles.cardHeader },
      setup, tab === "account" && cli.compatible && auth.authenticated && !auth.inProgress &&
        !auth.verificationPending && !expired(snapshot) && !snapshot.authRevoked &&
        refreshModels(ready ? "刷新模型" : "刷新模型列表")),
    tab === "account" && checks,
    tab === "account"
      ? renderAccountTab()
      : tab === "models"
        ? renderModelsTab()
        : renderAdvancedTab(),
  );
}

exports.AntigravitySettingsPanel = AntigravitySettingsPanel;
exports.normalizeCliInstallProgress = normalizeCliInstallProgress;
exports.restoreCliInstallReminder = restoreCliInstallReminder;
exports.cliInstallProgressView = cliInstallProgressView;
exports.createCliInstallTracker = createCliInstallTracker;
