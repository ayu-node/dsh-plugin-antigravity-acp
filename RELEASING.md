# 发布检查与回退 / Release checks

版本以 package.json 为准。Beta、RC 仅用于自测，不修改公开市场。禁止从开发目录直接发布。

|版本|private|索引与标签|
|---|---|---|
|x.y.z-beta.n 或 x.y.z-rc.n|true|索引首项保持 baseRelease；标签必须精确匹配 v 加版本号|
|x.y.z|false（需单独评审）|正式包验证时先保留原索引。确认该精确版本已可下载后才能单独更新市场并复验|

## 本地验证

Node 24、npm、系统 tar；macOS/Linux 还需 unzip。完整升级演练另需 Git、0.7.0 历史提交和 v0.7.2、v0.8.0、v0.8.1、v0.8.2 本地标签与历史；不会拉取。使用隔离开发副本和新输出目录。

~~~sh
npm run release:source
npm run release:check
npm run release:preflight
npm run release:preflight -- --rollback-to=0.8.2
npm run release:upgrade
npm run release:acceptance
~~~

- check：verify、构建同步、运行文件锁、文档与体积检查、两种归档独立解包核对。输出 dist/版本号，外层 SHA256SUMS.txt，内部 payload.sha256。运行文件按 LF 归一化；不要为通过检查直接刷新锁定摘要。
- preflight：对照当前源码、版本和包清单逐项核对 TGZ/ZIP，不启动插件或读取个人配置。指定 --rollback-to 时额外检查已知的旧版偏好写入约束；不是对目标安装包或日常数据的认证。预检失败时不要替换旧包。
- upgrade：独立 Node 进程，临时中文空格路径，合成双账号；校验干净加载、旧版设置与用量、新版追加、缺入口、切换后模拟启动失败、恢复旧版、回退后追加和再次升级。0.7.0 使用固定历史提交而非发行包。仅在临时目录操作，不能代替 DSH 实际安装器。
- 可选的本地 Beta 对照：在 release:upgrade 后加 -- 再传一个或多个 --previous=目录，目录为已核对的 0.9.1-beta.1 源码或 0.9.2-beta.2、0.9.2-beta.3、0.9.3-beta.1、0.9.3-beta.2、0.9.3-beta.3、0.9.3-beta.4、0.9.3-beta.5、0.9.3-beta.6、0.9.3-beta.7 至 0.9.3-beta.15、0.9.3-rc.1 至 0.9.3-rc.8 的已核对源码或归档解包根目录。只导入固定哈希的包描述和运行文件，不使用原配置。
- 旧包先校验同批 SHA256SUMS.txt。--previous 指向直接含 package.json 的目录（ZIP 解压根目录或 TGZ 解压后的 package/），不传压缩文件。打包会移除 scripts 并调整 files，源码与归档的描述哈希可能不同。验收工具只接受已审阅的字节组合，不能仅修改版本号或重排 JSON。若报 unknown local baseline descriptor，先复核来源、归档摘要与解包位置；不要放宽运行文件校验。

### 旧版回退限制

0.7.0 和 0.7.2 可向上升级，缺少的自动切号偏好按关闭处理。从新版回退后，这两个旧版只读不会改变数据，但写入用量会漏存新版的 autoFailoverEnabled。再次升级时原先的开启状态可能变为关闭。预检因此拒绝将其判为无损回退目标；优先选择 0.8.2。预检不接管宿主，也不会自动恢复或开启切号。保留新版数据独立备份，核对设置时不要用整份旧账号文件覆盖新增用量。

## 独立验收与兼容范围

|场景|执行与判定|
|---|---|
|源码|scripts/release-source.json 是可移植输入清单；另有一份 Git 跟踪的项目规则，不参与构建。release:source 要求清单完整、无额外跟踪文件、工作树干净。release:check 的 --snapshot 只查输入，不代表干净提交。禁止用扫描整个用户目录的方式自动补清单。|
|隔离 npm|release:acceptance 只用刚验证的本地 TGZ，在临时中文空格路径禁用联网安装和生命周期脚本。逐文件、四个入口、合成双账号、卸载保留数据、重装读回。无需登录，不接受指定用户目录。|
|可重复构建|使用相同 Node、npm、系统与源码在两个全新目录各执行 release:check。比对 TGZ、ZIP、payload.sha256、正式版 RELEASE_NOTES.md 及 SHA256SUMS.txt。ZIP 固定时间、顺序与权限；不承诺不同压缩库的字节一致。|
|Windows + DSH|历史 0.14.1 使用已有账号不等于本版首次安装。另备空白环境，用宿主支持的导入方式；不支持则记录受阻，不能手工覆盖后算通过。|
|macOS / Linux|CI 验证不等于桌面实测。逐个平台记录系统、架构、DSH、Node 和官方 CLI 版本；无证据不宣称已验证。|

每项记录通过、失败或未测，附版本、制品 SHA-256、复现步骤及脱敏结果。未经单独批准不触发真实登录、查询或发问。

- [ ] 新用户：空白配置装入一份插件，检查首次引导、授权和重新授权、刷新与选模。确认真人读屏能区分相同比例的不同周期。
- [ ] 升级：正常退出前核对空闲和草稿；独立备份旧插件与测试数据；升级后核对偏好、用量、会话恢复、只读工具、合成图、取消和重试。
- [ ] 回退：仅在隔离宿主中核对失败是否保留旧版；恢复旧包、写一条测试记录、再次升级。卸载保留数据后重装；如要求清空数据立即暂停。
- [ ] 开源：核对 LICENSE、NOTICE、第三方许可证、双语说明及合成预览。不放入任何个人配置、归档日志和测试记录。

## 发布保护与权限 / Publication gates

1. 在仓库 Rulesets 为标签 `v*` 启用禁止更新和删除的规则。创建标签前确认默认分支已包含新版工作流，且该提交的三平台检查通过。旧工作流可能在推送标签时直接发布。
2. 在 Environments 建立 `production`，只允许匹配 `v*` 的标签，要求仓库所有者人工审批；只有一名维护者时需允许本人审批。不要把环境名本身当作审批证明。仓库变量 `ENABLE_STABLE_RELEASE` 默认保持关闭或不设置。
3. 在 npm 的 `dsh-plugin-antigravity-acp` 设置中选择 GitHub Actions Trusted Publisher，所有者 `ayu-node`，仓库 `dsh-plugin-antigravity-acp`，工作流文件名 `release.yml`，环境 `production`，仅授权 publish。由 GitHub 托管的发布作业使用 OIDC（npm ≥ 11.5.1）；不依赖长期 npm 令牌，不改变旧权限。保存后逐字段复核，未实际发布前不声称 OIDC 已端到端通过。
4. 获准合并并创建标签后，在正式标签上手动运行，仅验收时两个输入均留空。下载 verified-package，检查 SHA256SUMS.txt 的摘要、全部文件及 RELEASE_NOTES.md。发布正文取自本次打包的 CHANGELOG 首节，不使用自动生成的 PR 摘要。不得沿用本地构建或其他标签的审批摘要。
5. 另获发布批准才可开启仓库开关并按下方步骤发布；完成后关闭开关。核对 npm 与 GitHub 下载件的哈希后再另行处理市场索引。中途失败禁止直接重跑发布。

## 维护者核对

- 不要在旧远端工作流上推标签。先审阅并合入验证流程，保持发布开关关闭。正式版本另改元数据及文案、复跑全部检查；不能重命名 RC 包。
- 正式发布必须使用受保护的正式标签。先只验证，核对同一提交的制品和工作流摘要中 SHA256SUMS.txt 的 SHA-256。另获批准后才可填写 confirm（精确标签）与 checksums（64 位小写摘要）。任一留空不发布；摘要变化重新验收，不复用旧审批。实际授权还需独立配置 production 审批和仓库保护。

- package.json、两份 README 标题与 CHANGELOG 版本一致；预发布需递增编号，不覆盖历史归档。入口、挂载 ID、市场订阅地址和仓库保持原值。
- 标签推送只验证。手动工作流默认同样只验证。正式发布需要从**同一正式标签**手动运行、确认字段完全匹配、三平台检查通过、仓库开关 ENABLE_STABLE_RELEASE 显式开启，并配置 production 审批和 npm 发布权限。未配置审批前不要开启。工作流不自动更新市场、不覆盖既有附件。实际发布另行确认。
- 正式包仅带审核过的合成预览；需先人工确认截图无隐私信息。Beta/RC 不带截图和开发脚本。核验许可证及合规要求，下载核验完成前不要向市场写入新版本。若 npm 完成而 Release 中断，先核对已发布的版本和摘要，单独补齐缺项，不覆盖、不重发、不提前改索引。
- 回退时先确认宿主空闲并正常退出，保留当前插件、旧归档和独立数据备份；只替换插件文件，不覆盖用户账号目录。复核设置、连接、工具、单图、取消与用量。发生异常时停止升级并留存脱敏证据。实际 DSH 升降级与真人验收不可由离线结果替代。

Local validation is not publication. Tag pushes never publish. Beta and RC stay private; a stable release requires a separate, explicit maintainer decision and a protected production environment.
