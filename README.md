# dsh-plugin-antigravity-acp (v0.8.2)

通过 Google 官方 **Antigravity CLI (`agy acp`)** 标准 **ACP（Agent Client Protocol）** 协议，将 Google Antigravity 原生接入 **DeepSeek Harness (DSH)**，并内置 **`agy-fast`** 批量加速工具。

**零命令、开箱即用、跨平台（Windows / macOS / Linux）**：安装插件后，所有操作均在 DSH **设置 -> Antigravity ACP** 图形界面中点击完成。

## 实机预览

**设置页（官方 CLI 状态、多账号与云端 5 小时/每周剩余额度、限流自动切号）**

![Antigravity ACP 设置页](assets/screenshot-settings.png)

**DSH 原生底部状态栏（`tok/s`、Token 与缓存命中率、云端 5h/周额度胶囊、上下文占比环）**

![DSH 原生状态栏与底部额度胶囊](assets/screenshot-status-bar.png)

## 核心特性

1. **基于官方 ACP 协议与隔离凭据设计**
   - 不内置任何第三方 OAuth Client ID，不抓包、不提取或反代任何客户端私有 Token。
   - 全部 Google 账号认证与推理均由 Google 官方签名的 `agy acp` 进程本地执行，并使用独立隔离的 Profile 目录。
   - *说明：本项目为社区第三方集成插件，使用前请自行遵守 Google Antigravity 服务条款与使用配额政策。*
2. **纯图形化设置页（`设置 -> Antigravity ACP`）**
   - **安装官方 CLI**：一键从 Google 官方公开 CDN 下载并校验 SHA-512 安装官方 `agy`（无需手动装 CLI）。
   - **多 Google 账号管理与防断流**：支持新增多个独立隔离账号、一键切换使用、直显套餐等级与今日用量，支持通过官方 `agy -p /usage` 查询云端 5 小时/每周剩余额度（本地缓存秒显 + SWR 后台静默校准）及可选「限流自动切号（Auto-Failover）」。
   - **模型列表**：可视化查看账号下所有主模型（`Gemini 4 Neon`、`Gemini 4 Carbon`、`Claude Opus 5.5` 等）与 Thinking Level 档位。
   - **连接与高级**：查看常驻进程与多轮会话缓存命中统计，一键启停 `agy-fast` 批量加速工具。
3. **DSH 原生状态栏统计 + 底部用量胶囊**
   - 完整透传官方 `agy acp` 逐轮精确 Token 用量，原生点亮 DSH 底部状态栏的 **`tok/s`、`总 Token · 缓存命中 %`、`◯ 上下文占比环`**。
   - 在对话底部状态栏新增轻量「**云端剩余额度 + 今日用量**」胶囊（低额度自动红框提醒，弹窗内支持多账号余量预览与一键快捷切号，切到其他供应商自动隐藏）。
4. **DSH 原生模型选择器 + 高缓存命中 + 多模态看图 + 复杂编排**
   - 通过官方原生 `session/new._meta.antigravity.systemPrompt.append` 注入宿主协议，历史与最新轮次清晰隔离，图片附件精确限定于当前轮次。
   - 宿主工具清单优先使用紧凑 TypeScript 风格签名，保留必填项、类型、枚举和参数说明；复杂 JSON Schema 约束保留原文，以减少每轮固定输入。
   - 支持多轮热 ACP Session 增量复用（动态时间戳归一化保护 KV Cache 命中率）、重启后 `session/resume` 跨进程恢复、新对话后台零消耗空白会话预热与 `--process-per-session` 窗口隔离。
   - 支持原生图片附件多模态看图、DSH 复杂多轮工具编排（含 Markdown 代码块防误触发与畸形 JSON 容错），以及配额限流/网络异常的友好中文提示。
5. **内置 `agy-fast` 批量加速工具（开箱即用）**
   - 内置 5 个批量加速工具（`agy_fast_batch_search`、`agy_fast_apply_edits`、`agy_fast_quick_outline`、`agy_fast_read_slices`、`agy_fast_run_checks`），所有 DSH 模型均可调用，显著减少多轮搜索、编辑与检查耗时。请求指定工具时请使用完整注册名，例如 `agy_fast_quick_outline`。

## 环境要求

- **Node.js**：`>= 22`
- **DeepSeek Harness (DSH)**：`>= 0.2.1-rc.2`
- **官方 Antigravity CLI (`agy`)**：`>= 1.5.1`（无需手动安装，可在 **设置 -> Antigravity ACP** 中一键下载校验安装）

## 安装方式

### 方式一：在 DSH Desktop 图形界面一键安装（最简单，零命令行）
1. 打开 DSH Desktop **插件 → 添加插件**。
2. 输入包名 **`dsh-plugin-antigravity-acp`**，点击 **安装** 并启用。
3. 重启后打开 **设置 -> Antigravity ACP**，即可一键安装官方 CLI 并登录 Google 账号。

### 方式二：通过 DSH CLI 一键安装（npm 秒装）
```bash
dsh plugin --profile desktop add dsh-plugin-antigravity-acp
```

### 方式三：通过 DSH 插件市场索引源安装
1. 在 DSH Desktop 打开 **插件 → 实验性插件**，开启 **自定义插件索引**。
2. 切换到 **发现** 标签页，点击 **添加索引源**，填入以下地址：
   ```text
   https://raw.githubusercontent.com/ayu-node/dsh-plugin-antigravity-acp/main/market-index.json
   ```
3. 搜索 **Antigravity ACP** 并点击 **安装**。

### 方式四：手动链接本地仓库
将本仓库链接到 DSH profile 的 `package.json`（`dependencies` + `dsh.profile.bundles`），重启 DSH Desktop 即可在 **设置 -> Antigravity ACP** 中使用。

## 本地开发与验证

前端源码位于 `src/client/*.js`，`lib/client.js` 为自动打包产物（严禁直接手工修改）。

```bash
# 修改 src/client/*.js 后重新生成 lib/client.js
npm run build:client

# 运行全量验证（静态架构/安全守卫 + 前端同步校验 + 全部单元测试）
npm run verify
```

## 开源致谢

- 内置的 `vendor/agy-fast/mcp-server.mjs` 来自开源项目 [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast)（MIT License，版权归原作者 inkwhite 所有，原许可证保留于 `vendor/agy-fast/LICENSE`）。
