const { installNonFileMentionFix } = __localRequire("non-file-mention-fix.js");
const { AntigravitySettingsPanel } = __localRequire("settings-panel.js");
const { AntigravityQuotaPill } = __localRequire("quota-pill.js");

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

exports.inject = inject;
exports.apply = apply;

