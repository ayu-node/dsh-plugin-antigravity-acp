import { AntigravityAccountStore } from './accounts.js';
import { AntigravitySessionManager } from './acp-client.js';
import { AgyFastBridge } from './agy-fast-bridge.js';
import { AGY_FAST_ROUTING_PROMPT, registerAgyFastTools } from './agy-fast-tools.js';
import { ANTIGRAVITY_PROVIDER_ID, AntigravityLlmAdapter } from './llm-adapter.js';
import { registerAntigravityHttpApi } from './http-api.js';

export const name = 'antigravity-acp';
export const inject = [];

/**
 * 纯图形化 DSH 插件入口（零命令）：
 * 1. 注册 Antigravity 为 DSH 原生模型下拉框供应商（支持模型、Thinking Level、多模态看图、多轮缓存与复杂编排）
 * 2. 集成 agy-fast 批量加速工具（batch_search / apply_edits / quick_outline / read_slices / run_checks）
 * 3. 注册受认证 HTTP 接口供“设置 -> Antigravity ACP”图形界面多账号管理、官方 CLI 一键安装与 agy-fast 开关
 */
export function apply(ctx, config = {}) {
  const accountStore = new AntigravityAccountStore({
    defaultProfileDir: config.profileDir,
  });
  const activeAccount = accountStore.getActive();

  const accountIdByProfile = (profileDir) => {
    if (!profileDir) return undefined;
    return accountStore.list().accounts.find((a) => a.profileDir === profileDir)?.id;
  };

  const manager = new AntigravitySessionManager({
    binaryPath: config.binaryPath,
    profileDir: activeAccount.profileDir,
    authMethod: config.authMethod ?? 'oauth-personal',
    defaultTimeoutMs: config.defaultTimeoutMs ?? 180000,
    allowWrite: false,
    onUsage: (usage, profileDir) => {
      if (profileDir) {
        const accId = accountIdByProfile(profileDir);
        if (!accId) return; // 该账号已被删除，丢弃迟到用量，绝不回退错记到当前激活账号
        accountStore.recordUsage(usage, accId);
        return;
      }
      accountStore.recordUsage(usage);
    },
    onAuthMetaChange: (meta, profileDir) => {
      if (profileDir) {
        const accId = accountIdByProfile(profileDir);
        if (!accId) return;
        accountStore.setAuthMeta(meta, accId);
        return;
      }
      accountStore.setAuthMeta(meta);
    },
  });

  let adapterHandle;
  const notifyAdapterUpdated = () => {
    try {
      adapterHandle?.replace?.([ANTIGRAVITY_PROVIDER_ID]);
    } catch {
      // ignore if disposed
    }
  };

  const failoverState = { last: null };
  let onExternalAccountSwitched = () => {};

  const adapter = new AntigravityLlmAdapter(manager, {
    accountStore,
    onCatalogRefreshed: notifyAdapterUpdated,
    onAutoFailover: (nextAccount, { fromAccount } = {}) => {
      accountStore.switchTo(nextAccount.id);
      manager.setProfileDir(nextAccount.profileDir);
      adapter.syncProfile();
      failoverState.last = {
        fromId: fromAccount?.id || '',
        fromLabel: fromAccount?.label || '原账号',
        toId: nextAccount.id,
        toLabel: nextAccount.label || nextAccount.id,
        at: new Date().toISOString(),
      };
      onExternalAccountSwitched();
      notifyAdapterUpdated();
    },
  });
  const agyFastBridge = new AgyFastBridge({
    serverPath: config.agyFastServerPath,
    enabled: accountStore.getSettings().agyFastEnabled,
  });

  ctx.inject(['llm'], (llmCtx) => {
    if (typeof llmCtx.llm?.registerAdapter === 'function') {
      adapterHandle = llmCtx.llm.registerAdapter([ANTIGRAVITY_PROVIDER_ID], adapter);
    }
  });

  ctx.inject(['tools'], (toolsCtx) => {
    registerAgyFastTools(toolsCtx, agyFastBridge);
  });

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: 'antigravity-acp:agy-fast',
      order: 119,
      text: () => (agyFastBridge.enabled && agyFastBridge.getStatus().available ? AGY_FAST_ROUTING_PROMPT : ''),
    });
  });

  ctx.inject(['attachments'], (attCtx) => {
    if (typeof attCtx.attachments?.readImage === 'function') {
      adapter.setImageReader(async (block, signal) => {
        if (!block?.attachment) return undefined;
        const result = await attCtx.attachments.readImage(block.attachment, signal);
        if (!result?.data) return undefined;
        return {
          data: result.data,
          mimeType: result.ref?.mediaType || 'image/png',
        };
      });
    }
  });

  ctx.inject(['connection'], (connCtx) => {
    const apiHandle = registerAntigravityHttpApi(
      connCtx,
      manager,
      adapter,
      notifyAdapterUpdated,
      accountStore,
      agyFastBridge,
      { failoverState },
    );
    if (typeof apiHandle?.onAccountSwitched === 'function') {
      onExternalAccountSwitched = apiHandle.onAccountSwitched;
    }
  });

  // 插件加载完成后立即在后台静默预连 agy.exe 与 agy-fast MCP 进程（非阻塞、零 Token 消耗），消除重启后的首轮等待
  let disposed = false;
  const shouldPreconnectAgy = accountStore.getAuthMeta().authenticated;
  const shouldPreconnectFast = agyFastBridge.enabled && agyFastBridge.getStatus().available;
  if (shouldPreconnectAgy || shouldPreconnectFast) {
    queueMicrotask(() => {
      if (disposed) return;
      if (shouldPreconnectAgy) {
        manager
          .ensureStreamClient()
          .then(async () => {
            if (disposed) return;
            await manager.preResumeLatestWarmSession?.().catch(() => {});
            if (!disposed) {
              manager.prewarmFromPersistedTemplate?.();
            }
          })
          .catch(() => {
            // 静默忽略后台预连失败（如断网或凭据过期），不干扰 DSH 启动
          });
      }
      if (shouldPreconnectFast) {
        agyFastBridge.ensureStarted().catch(() => {
          // 静默忽略 agy-fast 预热失败
        });
      }
    });
  }

  ctx.effect(() => () => {
    disposed = true;
    accountStore.flush();
    agyFastBridge.dispose();
    adapter.dispose();
    manager.dispose();
  }, 'antigravity-acp: process cleanup');
}
