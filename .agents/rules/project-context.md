---
trigger: always_on
---

- Node >=22 纯 ESM 零运行时依赖 DSH 插件（`dsh-plugin-antigravity-acp`）；所有认证与推理仅通过 Google 官方 `agy acp` 执行，保持纯图形化交互。
- 严禁手改 `lib/client.js`；修改 `src/client/*.js` 后运行 `npm run build:client`。
- 交付前运行 `npm run verify`（覆盖静态架构/合规/主题守卫、前端同步校验与全量单元测试）。
