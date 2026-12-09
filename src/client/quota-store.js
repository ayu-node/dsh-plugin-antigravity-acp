const { h } = __host;
const { callApi, theme } = __localRequire("api-and-theme.js");

const QUOTA_GROUPS = [
  { key: "gemini", label: "Gemini" },
  { key: "claudeGpt", label: "Claude / GPT" },
];
const QUOTA_PERIOD_LABELS = { fiveHours: "5 小时", week: "每周" };
const QUOTA_PERIOD_SHORT = { fiveHours: "5h", week: "周" };

let sharedQuotaCache = null;
let sharedQuotaAccountId = "";
let sharedQuotaAccountSerial = 0;
let sharedMutationSerial = 0;
let sharedQuotaInflight = null;
let sharedQuotaForceInflight = null;
let sharedQuotaFollowInflight = null;
const sharedQuotaListeners = new Set();
const rawStateListeners = new Set();

/** 为跨组件写操作（设置页与底部胶囊切号/登出/删号等）分配全局递增序号，阻止旧响应覆盖新状态 */
function beginSharedMutation() {
  sharedMutationSerial += 1;
  sharedQuotaAccountSerial += 1;
  sharedQuotaInflight = null;
  sharedQuotaForceInflight = null;
  sharedQuotaFollowInflight = null;
  return sharedMutationSerial;
}

function isCurrentSharedMutation(token) {
  return token === sharedMutationSerial;
}

function notifyRawState() {
  for (const listener of rawStateListeners) listener(sharedQuotaAccountId, sharedQuotaCache);
}

function notifySharedQuota() {
  notifyRawState();
  for (const listener of sharedQuotaListeners) listener(sharedQuotaCache);
}

function isCurrentQuotaResponse(serialAtStart, accountAtStart, responseAccountId) {
  if (serialAtStart === sharedQuotaAccountSerial) return true;
  // Startup requests may overlap the first account discovery. Accept only the same account.
  return !accountAtStart &&
    sharedQuotaAccountSerial === serialAtStart + 1 &&
    Boolean(responseAccountId) &&
    responseAccountId === sharedQuotaAccountId;
}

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
  if (!sharedQuotaAccountId) {
    sharedQuotaAccountId = accountId;
    sharedQuotaAccountSerial += 1;
    notifyRawState();
    return false;
  }
  if (sharedQuotaAccountId && sharedQuotaAccountId !== accountId) {
    sharedQuotaAccountSerial += 1;
    sharedQuotaCache = null;
    sharedQuotaInflight = null;
    sharedQuotaForceInflight = null;
    sharedQuotaFollowInflight = null;
    sharedQuotaAccountId = accountId;
    notifySharedQuota();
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
    notifySharedQuota();
  }
  return switched;
}

function loadSharedQuota(force = false, follow = false) {
  // Read the backend's in-flight flag even when the client already has a fresh snapshot.
  // This lets an open panel follow a calibration started after an ACP turn.
  // 强制刷新也做前端并发合并，避免设置页与底部胶囊同时触发双请求
  if (force && sharedQuotaForceInflight) return sharedQuotaForceInflight;
  if (follow && sharedQuotaFollowInflight) return sharedQuotaFollowInflight;
  if (follow && sharedQuotaForceInflight) return sharedQuotaForceInflight;
  if (!force && !follow && (sharedQuotaForceInflight || sharedQuotaInflight)) {
    return sharedQuotaForceInflight || sharedQuotaInflight;
  }
  const serialAtStart = sharedQuotaAccountSerial;
  const accountAtStart = sharedQuotaAccountId;
  const task = callApi(
    force ? "/api/antigravity-acp/quota?force=1"
      : follow ? "/api/antigravity-acp/quota?follow=1" : "/api/antigravity-acp/quota",
    "GET",
  )
    .then((res) => {
      if (!isCurrentQuotaResponse(serialAtStart, accountAtStart, res?.accountId)) return { discarded: true };
      if (res?.discarded) return { discarded: true };
      if (res?.authRequired) {
        clearSharedQuotaCache();
        return { quota: null, authRequired: true, refreshing: false };
      }
      if (res?.quota) {
        if (!res.accountId) throw new Error("额度接口未返回账号标识，请重启 DSH Desktop");
        const switched = updateSharedQuotaCache(res.quota, res.accountId);
        return {
          quota: res.quota,
          switched,
          stale: Boolean(res.stale),
          refreshing: Boolean(res.refreshing),
        };
      }
      throw new Error("未获取到剩余额度数据");
    })
    .finally(() => {
      if (sharedQuotaInflight === task) sharedQuotaInflight = null;
      if (sharedQuotaForceInflight === task) sharedQuotaForceInflight = null;
      if (sharedQuotaFollowInflight === task) sharedQuotaFollowInflight = null;
    });
  if (force) {
    sharedQuotaForceInflight = task;
  } else if (follow) {
    sharedQuotaFollowInflight = task;
  } else {
    sharedQuotaInflight = task;
  }
  return task;
}

function clearSharedQuotaCache() {
  sharedQuotaAccountSerial += 1;
  sharedQuotaCache = null;
  sharedQuotaInflight = null;
  sharedQuotaForceInflight = null;
  sharedQuotaFollowInflight = null;
  notifySharedQuota();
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

function formatQuotaFreshness(quota, short = false) {
  if (!quota?.updatedAt) return "尚无额度快照";
  const observed = new Date(quota.updatedAt);
  const observedText = short ? observed.toLocaleTimeString() : observed.toLocaleString();
  if (quota.verifiedAt) return short ? `已校准 ${observedText}` : `云端校准：${observedText}`;
  return short ? `快照 ${observedText}` : `快照读取：${observedText} · 云端校准时间未知`;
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

Object.defineProperties(exports, {
  sharedQuotaCache: { get: () => sharedQuotaCache, enumerable: true },
  sharedQuotaAccountId: { get: () => sharedQuotaAccountId, enumerable: true },
  sharedQuotaAccountSerial: { get: () => sharedQuotaAccountSerial, enumerable: true },
});
exports.QUOTA_GROUPS = QUOTA_GROUPS;
exports.QUOTA_PERIOD_LABELS = QUOTA_PERIOD_LABELS;
exports.QUOTA_PERIOD_SHORT = QUOTA_PERIOD_SHORT;
exports.sharedQuotaListeners = sharedQuotaListeners;
exports.beginSharedMutation = beginSharedMutation;
exports.isCurrentSharedMutation = isCurrentSharedMutation;
exports.isCurrentQuotaResponse = isCurrentQuotaResponse;
exports.isNewerQuota = isNewerQuota;
exports.syncQuotaAccount = syncQuotaAccount;
exports.updateSharedQuotaCache = updateSharedQuotaCache;
exports.loadSharedQuota = loadSharedQuota;
exports.clearSharedQuotaCache = clearSharedQuotaCache;
exports.quotaToneColor = quotaToneColor;
exports.formatQuotaReset = formatQuotaReset;
exports.formatQuotaFreshness = formatQuotaFreshness;
exports.resolveActiveModelId = resolveActiveModelId;
exports.resolveQuotaGroupForModel = resolveQuotaGroupForModel;
exports.renderQuotaProgress = renderQuotaProgress;
exports._subscribeRawState = (fn) => {
  rawStateListeners.add(fn);
  fn(sharedQuotaAccountId, sharedQuotaCache);
};
