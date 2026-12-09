import { EVENTS } from '../core/event-bus.js';

/**
 * 唯一账号切换与状态同步协调器：
 * 收口手动切号、新增账号、删号切回与自动容灾切号全部路径，
 * 保证 manager / quotaService / adapter / failoverState / EventBus 始终原子同步。
 */
export class AccountCoordinator {
  /**
   * @param {{
   *   accountStore?: any,
   *   manager: any,
   *   adapter: any,
   *   quotaService: any,
   *   failoverState?: { last: any },
   *   events?: import('../core/event-bus.js').EventBus,
   *   notifyAdapterUpdated?: () => void,
   *   warmAccountInBackground?: () => void,
   * }} deps
   */
  constructor(deps) {
    this.accountStore = deps.accountStore;
    this.manager = deps.manager;
    this.adapter = deps.adapter;
    this.quotaService = deps.quotaService;
    this.failoverState = deps.failoverState;
    this.events = deps.events;
    this.notifyAdapterUpdated =
      typeof deps.notifyAdapterUpdated === 'function' ? deps.notifyAdapterUpdated : () => {};
    this._warmAccountInBackground =
      typeof deps.warmAccountInBackground === 'function' ? deps.warmAccountInBackground : () => {};
    /** 正在异步删除中的账号 ID 集合，防止删号 await 窗口被并发切号或自动容灾复活 */
    this.removingAccountIds = new Set();
  }

  beginRemoval(accountId) {
    if (!accountId || this.removingAccountIds.has(accountId)) return false;
    this.removingAccountIds.add(accountId);
    return true;
  }

  endRemoval(accountId) {
    if (accountId) this.removingAccountIds.delete(accountId);
  }

  isRemoving(accountId) {
    return Boolean(accountId && this.removingAccountIds.has(accountId));
  }

  setWarmHandler(fn) {
    if (typeof fn === 'function') {
      this._warmAccountInBackground = fn;
    }
  }

  /**
   * 执行核心运行时状态同步（与非关键事件/预热旁路分离，便于失败时精确回滚）。
   */
  _applyCoreState(
    targetAccount,
    { reloadQuotaDisk = true, clearFailoverBanner = true, failoverMeta = undefined } = {},
  ) {
    if (this.failoverState) {
      if (failoverMeta !== undefined) {
        this.failoverState.last = failoverMeta;
      } else if (clearFailoverBanner) {
        this.failoverState.last = null;
      }
    }

    this.manager?.setProfileDir?.(targetAccount.profileDir);
    this.quotaService?.clearCache?.(reloadQuotaDisk);
    this.adapter?.syncProfile?.();
  }

  /**
   * 派发切号后的非关键旁路通知与后台预热，隔离监听器/预热异常，避免破坏已提交的一致性状态。
   */
  _emitPostSwitchEffects(
    targetAccount,
    { reason = 'manual', fromAccount = undefined, reloadQuotaDisk = true, warmBackground = true } = {},
  ) {
    try {
      this.events?.emit(EVENTS.ACCOUNT_SWITCHED, {
        fromAccount,
        toAccount: targetAccount,
        reason,
        reloadQuotaDisk,
        warmBackground,
      });
    } catch {
      // 旁路订阅者异常不得回滚或污染已完成的账号切换
    }

    try {
      this.notifyAdapterUpdated();
    } catch {
      // 忽略通知回调异常
    }

    if (warmBackground) {
      try {
        this._warmAccountInBackground();
      } catch {
        // 忽略后台预热调度异常
      }
    }
  }

  /**
   * 核心同步失败时的补偿回滚：恢复持久化活跃账号、failover 状态与下游运行时服务。
   */
  _rollbackCoreState(
    { prevAccount, prevFailoverLast, prevProfileDir, reloadQuotaDisk = true, allowRestorePrevAccount = true },
    originalError,
  ) {
    const rollbackErrors = [];

    if (allowRestorePrevAccount && prevAccount?.id && this.accountStore?.getActive?.()?.id !== prevAccount.id) {
      try {
        this.accountStore.switchTo(prevAccount.id);
      } catch (err) {
        rollbackErrors.push(err);
      }
    }

    if (this.failoverState) {
      try {
        this.failoverState.last = prevFailoverLast;
      } catch (err) {
        rollbackErrors.push(err);
      }
    }

    const restoreProfileDir = allowRestorePrevAccount ? prevAccount?.profileDir || prevProfileDir : prevProfileDir;
    if (restoreProfileDir && this.manager?.profileDir !== restoreProfileDir) {
      try {
        this.manager?.setProfileDir?.(restoreProfileDir);
      } catch (err) {
        rollbackErrors.push(err);
      }
    }

    try {
      this.quotaService?.clearCache?.(reloadQuotaDisk);
    } catch (err) {
      rollbackErrors.push(err);
    }

    try {
      this.adapter?.syncProfile?.();
    } catch (err) {
      rollbackErrors.push(err);
    }

    if (rollbackErrors.length > 0 && originalError && typeof originalError === 'object') {
      originalError.rollbackErrors = rollbackErrors;
    }
  }

  /**
   * 统一激活目标账号并同步全部下游服务与事件订阅者。
   */
  activateAccount(
    targetAccount,
    {
      reason = 'manual',
      fromAccount = undefined,
      reloadQuotaDisk = true,
      warmBackground = true,
      clearFailoverBanner = true,
      failoverMeta = undefined,
      allowRestorePrevAccount = true,
    } = {},
  ) {
    const prevFailoverLast = this.failoverState ? this.failoverState.last : undefined;
    const prevProfileDir = this.manager?.profileDir;

    try {
      this._applyCoreState(targetAccount, {
        reloadQuotaDisk,
        clearFailoverBanner,
        failoverMeta,
      });
    } catch (err) {
      this._rollbackCoreState(
        { prevAccount: fromAccount, prevFailoverLast, prevProfileDir, reloadQuotaDisk: true, allowRestorePrevAccount },
        err,
      );
      throw err;
    }

    this._emitPostSwitchEffects(targetAccount, {
      reason,
      fromAccount,
      reloadQuotaDisk,
      warmBackground,
    });
    return targetAccount;
  }

  addAccount(label) {
    const fromAccount = this.accountStore?.getActive?.();
    const added = this.accountStore.add(label);
    try {
      return this.activateAccount(added, {
        reason: 'add',
        fromAccount,
        reloadQuotaDisk: false,
        warmBackground: false,
        clearFailoverBanner: true,
      });
    } catch (err) {
      try {
        this.accountStore.remove?.(added.id);
      } catch {
        // 忽略清理失败，保留原始激活异常
      }
      throw err;
    }
  }

  switchAccount(accountId, { reason = 'manual', fromAccount, failoverMeta } = {}) {
    if (this.isRemoving(accountId)) {
      throw new Error('该账号正在删除中，无法切换。');
    }
    const prevAccount = fromAccount ?? this.accountStore?.getActive?.();
    const next = this.accountStore.switchTo(accountId);
    return this.activateAccount(next, {
      reason,
      fromAccount: prevAccount,
      reloadQuotaDisk: true,
      warmBackground: true,
      clearFailoverBanner: reason !== 'auto-failover',
      failoverMeta,
    });
  }

  activateAfterRemoval(activeAccount, { removedAccount } = {}) {
    return this.activateAccount(activeAccount, {
      reason: 'remove',
      fromAccount: removedAccount,
      reloadQuotaDisk: true,
      warmBackground: true,
      clearFailoverBanner: true,
      allowRestorePrevAccount: false,
    });
  }
}
