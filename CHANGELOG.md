# 变更记录 / Changes

## 0.9.4 · CLI 安装、额度兼容与会话恢复 / CLI installation, quota compatibility and session recovery

- 官方 CLI 原位更新，下载时限 600 秒，界面安装请求 660 秒；保留完整性校验和取消流程，同哈希免重复下载。
- 实时安装阶段和实际下载字节；长请求断线后有界确认同一操作终态，独立保留尚未履行的重启提醒，不自动重启。
- 兼容官方 CLI 1.6.4 空重置时间额度行；百分比照常显示，缺少时间明确提示待回报。
- 保留四个热会话；有界内存恢复索引、默认思考强度匹配、递归检索提示和分段耗时诊断，无额外常驻会话或模型请求。
- 历史工具结果保真、时间上下文兼容及缓存读数口径；未回报不算零命中。
- Runtime matches Beta.7. In-place CLI update, real installation progress, bounded reconciliation, retained restart reminder, CLI 1.6.4 quota support, capacity recovery and diagnostic improvements. Session recovery does not guarantee cache hits, reduced token usage or lower latency. Actual clean DSH Desktop acceptance is separate from automated checks.

## 0.9.4-beta.7 · 安装终态确认与容量回访修复 / Local beta

- 修复长 POST 响应断线时过早停止安装进度确认；按同一操作有界确认终态，区分安装结果未知与后端明确失败。
- 重启要求独立于单次安装结果保留；成功安装后的失败重试、取消和面板重开不再清掉尚未履行的重启提醒。
- 修复 CLI 回报默认思考强度而宿主未显式设置时的容量回访匹配；保留真实档位、模型及目录变化的隔离。
- Reconcile uncertain installation responses, retain pending restart reminders across retries, and restore capacity sessions with the observed default effort.

## 0.9.4-beta.6 · CLI 安装进度与新版额度兼容 / Local beta

- 安装按钮实时展示实际下载字节与阶段；未知总大小、校验和替换使用不确定进度，整体完成后才显示 100%。
- 完成后提示重启 DSH；重开设置面板恢复提醒，避免把 GET 已确认的成功误报成长 POST 传输失败；不自动重启。
- 兼容 CLI 1.6.4 的空重置时间额度行，保留百分比并显示“重置时间待回报”；保持四行四列、分组、范围与非空时间校验。
- Real CLI installation progress, persistent restart reminders and CLI 1.6.4 quota parsing compatibility.

## 0.9.4-beta.5 · CLI 原位更新与连接切换 / Local beta

- CLI 下载总时限延长至 600 秒，界面安装请求延长至 660 秒；保留官方清单、大小限制、SHA-512 校验和取消。
- 更新当前所选 CLI 的原路径；首次安装使用插件自有 bin/。Windows 同 SHA-512 文件免重复下载。
- 替换前统一等待旧登录和 ACP 进程退出；更新路径并失效缓存后才放行新连接。同版校验也关闭旧连接，后续连接使用所选 CLI。
- Windows 关闭旧进程达到等待上限时，先执行强制终止兜底再放行替换。
- In-place CLI updates, aligned download deadlines and connection switching after verified installation.

## 0.9.4-beta.3 · 多会话轮换与递归检索 / Local beta

- 保留四个热会话上限。支持恢复时，容量回收后短期保留有限的内存索引，仅对匹配的续问恢复，不增加后台唤醒。
- 收窄只读限制语中顿号的歧义判断，强调单次递归覆盖本层与子层；不改工具执行。
- 用量明细区分容量回访、前台恢复与请求首事件等待；不改变用量计算。
- Bounded in-memory capacity recovery, clearer recursive glob guidance and separate timing cohorts. No new runtime dependencies.

## 0.9.4-beta.2 · 续问时间上下文兼容 / Local beta

- 当匹配的增量仅包含明确标记的用户请求和一条独立时间消息时，按该请求判断是否提供 glob 参数提示。保留原消息、禁用工具指令及首问边界。
- 补充分段耗时和时间消息回归测试，不改变预热、缓存恢复、工具执行或用量统计。
- Recognize an explicit user request followed by a standalone host clock in a matched delta. Keep the original prompt and tool opt-outs; no scheduling or cache changes.

## 0.9.4-beta.1 · 历史工具结果、检索提示和今日缓存统计 / Local beta

- 历史重建保留已封装的工具结果、调用 ID 和错误标记，避免重复转义挤占文本限额。
- 补充非递归和禁用工具的中英文表达；范围冲突时省略可选示例，不改变工具权限。
- 今日读命中按有效样本的输入量加权。未回报和升级前缺少覆盖信息的记录不作为零命中；请求和 Token 总量照常累计。
- Preserve structured tool results on rebuild, respect shallow searches and tool opt-outs, and distinguish missing daily cache readings from explicit zeros.

## 0.9.3 · 会话恢复、文件检索与用量明细 / Session recovery, file search and usage

### 从 0.8.2 升级

- **续聊与启动**：优先处理前台请求，匹配历史和工具配置后恢复会话。不匹配时使用轻量提醒或新会话。过期的空白预热会话会自动释放。
- **文件检索**：区分“只查当前层”和“递归查找”，保留新会话首问的工具提示。识别到明确禁用工具、指定 pattern 或范围冲突时，省略可选 glob 示例。提示不代替权限控制；同名目录仍需核对父路径。
- **用量与响应时间**：最近明细区分工具发起、回传作答和自动标题。标题可能单独计量，已经计入账号总量。缓存没有回报不等于零命中；ACP 首文本可能是工具协议，不等于最终回答出现时间。
- **安装与回退**：要求 Node.js ≥ 24、DSH ≥ 0.2.1-rc.2、官方 CLI ≥ 1.5.1。官方 CLI 需单独安装和授权。升级前分别备份旧包和数据，确认宿主空闲后再操作。出现问题时恢复已核验的旧包，优先使用 0.8.2，不覆盖账号数据；0.7.0 和 0.7.2 不适合无损回退。

### Notes for English readers

- Foreground turns take priority over spare sessions. Compatible sessions restore their context; other sessions fall back to a lighter reminder or a fresh start. Unused warm sessions expire.
- File search guidance distinguishes direct children from recursive matches. Recognized tool opt-outs, conflicting scopes and explicit patterns suppress optional examples, not tool permissions.
- Usage details separate tool requests, results and automatic titles. Title usage is already included in totals. Missing cache data is not a miss. ACP first text may be protocol output.
- Requires Node.js 24+, DSH 0.2.1-rc.2+ and separate authorization for the official CLI 1.5.1+. Back up the previous package and data separately. Prefer a verified 0.8.2 package for rollback without replacing account data.

本机 CLI 可能把消息、图片和工具结果发送给远程模型服务；会话复用不保证缓存命中。 / The local CLI may send messages, images and tool results to a remote model service. Session reuse does not guarantee cache hits.

本版沿用 RC.8 的运行文件，仅更新发行材料和验收工具。Windows 现有账号的验证不代表首次授权或所有平台的桌面验证。 / Runtime files match RC.8. Existing-account testing on Windows does not certify a clean install or desktop behavior on other platforms.

## 0.9.3-rc.8 · 2026-12-20 · 本地发布候选 / Private release candidate

- 先识别“不需要递归”“不要包含子目录”等范围限制，再判断是否递归。范围冲突、明确禁用工具或指定 pattern 时不追加可选 glob 示例。保留 RC.7 首问识别，不改写请求和模型输出，不改变工具权限。
- 在同一消息的文本块间识别限制，超过 2048 个 UTF-16 码元时不猜测范围。未更改缓存、恢复、调度或工具执行逻辑。
- Respect negative search scopes across text blocks. Omit optional glob examples on conflicting scope, tool opt-out, explicit patterns or oversized requests. Keep first-turn handling and the execution path unchanged.

## 0.9.3-rc.7 · 2026-12-19 · 本地发布候选 / Private release candidate

- 修正新会话中未包裹的时间上下文阻断 glob 提示的问题，仅识别带已知宿主提醒和明确用户来源的尾部组合。保留全部上下文与模型原文，不追加请求。
- Restore first-turn glob guidance across a plain host clock following wrapped context. Preserve the original prompt, tool arguments and streamed responses.

## 0.9.3-rc.6 · 2026-12-18 · 本地发布候选 / Private release candidate

- 标准 DSH glob 跳过尾部宿主提醒，区分递归和单层，明确时给出对应路径模式，否则使用通用反例；不改写参数、追加调用或改动缓存与调度。补充流式文本保真测试。
- Clarify recursive versus direct file searches without rewriting arguments or retrying. Add split-response fidelity tests.

## 0.9.3-rc.5 · 2026-12-18 · 本地发布候选 / Private release candidate

- 仅为已识别的 DSH glob 补充递归子目录写法与目录前缀核对，保留直下文件提示。未改写工具参数，未增加调用或重试。
- Clarify recursive and direct subdirectory patterns for the known DSH glob schema. No argument rewriting, new calls or retries.

## 0.9.3-rc.4 · 2026-12-18 · 本地发布候选 / Private release candidate

- 补齐经核对的旧版归档描述，继续逐项校验运行文件。修正三个测试文件的混合换行，补充永久回归。运行层与 RC.3 相同。
- Recognize reviewed archive descriptors without relaxing runtime hash checks. Normalize mixed test line endings and add regression coverage. No runtime changes.

## 0.9.3-rc.3 · 2026-12-18 · 本地发布候选 / Private release candidate

- 保持 RC.2 运行文件不变。补齐源码清单、发布摘要确认、固定 ZIP 元数据、隔离卸载重装与 RC.2 回退演练。仓库换用合成预览。
- Unchanged RC.2 runtime. Added a source inventory, digest-bound review, deterministic ZIP metadata, offline reinstall and RC.2 rollback checks. Repository previews now use synthetic data.

## 0.9.3-rc.2 · 2026-12-18 · 本地发布候选 / Private release candidate

- 修正最近八次中明确零命中被排除的问题。未回报、无效读数和空输入不计入分母；不改变实际用量、请求及缓存行为。
- Count reported zero cache reads consistently in the eight-row window. Exclude missing or invalid readings and empty inputs. No change to accounting, requests or caching.

## 0.9.3-rc.1 · 2026-12-18 · 本地发布候选 / Private release candidate

- 冻结 Beta.15 运行核心。将 Beta.15 纳入隔离升级、回退与再次升级校验。未发布，不变更市场。
- Frozen Beta.15 runtime. Exercise Beta.15 upgrade, rollback and re-upgrade offline. No publication or market changes.

## 0.9.3-beta.15 · 2026-12-18 · 空白预热回收 / Spare expiry

- 共用闲置计时器，主动释放已过期的空白预热会话。保留领取边界、替换中的预热与正常会话恢复，不新增模型请求。
- Release expired unused warm-up sessions using the existing idle timer, preserving claims, replacements and regular session recovery. No extra prompts.

## 0.9.3-beta.14 · 2026-12-17 · 恢复与工具分段诊断 / Resume and tool phases

- 相邻会话在一次预恢复内复用已校验的前缀判定；保留绑定及轻量回退。区分前台等候与后台恢复，按结构化工具回传和实际调用分组，不增加模型请求。
- Reuse one validated partner prefix decision per speculative resume. Split foreground wait and tool phases without additional model calls.

## 0.9.3-beta.13 · 2026-12-17 · 缓存诊断与启动让行 / Cache diagnostics and startup priority

- 增加本次运行内的历史匹配原因、私有摘要、首文本分位数及恢复分组。仅启动恢复成功后延后备用预热。保留 Beta.12 原始绑定校验与轻量回退，不加保活或重试。
- Add scoped diagnostics, first-text percentiles and restore cohorts. Defer only spare prewarming after a successful startup restore. Preserve Beta.12 fallback and binding checks.

## 0.9.3-beta.12 · 2026-12-17 · 恢复一致性与独立回收 / Verified restore and independent cleanup

- 保留 Beta.11 轻量回退；时钟变化仅复用严格匹配的原模板，补充恢复原因和管道写完计时。用量接口不再触发会话回收，不加保活请求。
- Keep the lightweight fallback, verify clock-only template reuse, expose restore decisions and pipe completion, and separate idle cleanup from usage reads.

## 0.9.3-beta.11 · 2026-12-17 · 闲置续问与增量诊断 / Idle return and delta diagnostics

- 避免在精确续问时先关再恢复，保留原后台调度、缓存匹配及轻量回退。区分恢复、首思考与首文本等待；仅合并同次增量内可验证的相邻重复宿主通知。
- Reuse an eligible live binding before eviction. Keep background scheduling and cache validation; measure delta sources and merge verified adjacent reminders only.

## 0.9.3-beta.10 · 2026-12-16 · 前台优先 / Foreground priority

- 推迟未启动的空白预热，合并连续需求，保留已在途接管与双会话恢复。增加本地分段计时与预热状态，不新增模型请求，不改变提示或恢复匹配条件。
- Defer spare sessions while foreground turns run. Keep the existing resume and tool contracts; expose local startup, write and update timing.

## 0.9.3-beta.9 · 2026-12-16 · 区分恢复等待与空闲接续 / Resume attribution and paired handoff

- 将前台恢复、等待后台及失败后转前台分开显示。保留原有恢复总等待和旧记录。仅在前一轮实际活动紧邻、两条历史与模板都可验证时放宽空闲接续时间，不增加连接数或模型提问。
- Separate foreground waits from joins and fallbacks. Allow a recently used pair to share the existing idle handoff budget; retain the lightweight fallback.

## 0.9.3-beta.8 · 2026-12-16 · 预恢复闲置计时 / Restored connection lifetime

- 修复启动预恢复成功后仍按上次对话时间立即清理的问题。仅记录本次连接的恢复时间，不写入历史，不改变普通会话、预恢复候选或轻量回退。
- Start the idle timer for a pre-resumed connection at successful resume, without changing persisted recency, selection or fallback.

## 0.9.3-beta.7 · 2026-12-16 · 空闲恢复交接 / Idle resume handoff

- 短答复与启动预热重叠时，预热成功后仅对原第二会话重查一次空闲条件。已被接管、目标更换、账号变化、过期或仍忙时不顺延到其他会话。保留 Beta.6 的工具提示与轻量回退。
- Hand off one verified partner after successful prewarm without polling, extra prompts or retargeting. Keep the Beta.6 lightweight fallback.

## 0.9.3-beta.6 · 2026-12-16 · 子目录匹配与空闲恢复 / Scoped glob and idle resume

- 已识别的 DSH glob 在单层匹配请求中补充路径提示，不修改参数或过滤工具结果。保留精确恢复与轻量回退。
- 仅精确恢复交付后，空闲时尝试提前恢复另一条十分钟内且模板一致的会话。每连接至多一次，不额外提交模型问题。
- Scope directory hints to relevant requests. Opportunistically resume one verified recent partner after delivery. No latency or cache guarantees.

## 0.9.3-beta.5 · 2026-12-16 · 精确恢复 / Exact resume

- 仅在会话和系统追加内容精确匹配时恢复原始前缀，旧会话继续轻量回退。用量明细区分恢复追加字节与普通增量。
- Replay verified append metadata on resume only. Keep the lightweight fallback; do not store prompt text in the warm-session index. No guarantee of cache hits or quota savings.

## 0.9.3-beta.4 · 2026-12-16 · 恢复后的 glob 提示 / Glob reminder on resume

- 仅在已核对的 glob 恢复提示中补充子目录示例和父路径检查。不改变恢复流程、工具指纹、参数或重试。新增恢复后先续算再查文件的回归用例。
- Add a subdirectory example and a parent check to the verified glob reminder. No changes to session recovery, tool fingerprints, arguments or retries.

## 0.9.3-beta.3 · 2026-12-16 · glob 子目录说明 / Subdirectory patterns

- 仅更新已核对的 glob 参数提示和对应前缀版本。子目录示例用 **/sub/*.txt，严格限定目录时核对返回路径。未改变实际参数、宿主匹配行为、重试或恢复流程。
- Clarify glob patterns and parent checks for the reviewed host schema. Refresh only affected prefixes. No changes to argument handling, retries or session recovery.

## 0.9.3-beta.2 · 2026-12-16 · 轻量恢复 / Lightweight resume

- 预恢复或按需恢复后仅首个增量附带简短工具协议与名称，不重发完整目录。明确已核对的 glob 的相对模式与深度语义；该目录的旧前缀首次升级需刷新。新增上一版的本地升级、回退校验。
- Remind the model of host tool names and syntax once after resume, without resending schemas. Clarify relative glob patterns and depth; refresh affected prefixes on upgrade. Add local beta.1 compatibility checks.

## 0.9.3-beta.1 · 2026-12-15 · 本地请求准备 / Request preparation

- 自动标题及无有效宿主会话号的请求跳过续聊指纹，仍按原流程计量和关闭。旧版合并提示按需构造，带图预检在接近上限时精算。新增 0.9.2-beta.3 离线升级及回退对照。
- Skip unused fingerprints on transient turns. Defer legacy prompt assembly and retain exact image budget checks near the limit. Add the previous private beta to offline upgrade checks.

## 0.9.2-beta.3 · 2026-12-15 · 升级兼容 / Upgrade compatibility

- 新增归档和源码一致性预检、旧版账号数据跨版本读写及中断回退演练。识别 0.7.0、0.7.2 写入时丢失自动切号偏好的限制；不接管 DSH 安装器。
- Offline archive preflight, historical settings and usage round trips, interrupted upgrade rehearsal. No runtime migration or automatic installation.

## 0.9.2-beta.2 · 2026-12-15 · 本地测试版 / private beta

- 在原仓库内加入通道、标签、市场版本和文件清单检查。默认不发布；加入从 0.8.2 到候选版、重装和失败回退的离线验收。与先前独立打包的 beta.1 分开编号。运行逻辑不变。
- Integrated channel and package checks, archive verification and offline upgrade/rollback rehearsal. No changes to the runtime or public index.

## 0.9.2-beta.1 · 2026-12-15 · 本地候选 / private candidate
- 仅调整交付：固定文件清单、双语操作说明、许可文件、解包核验。移除候选包中的市场链接、发布脚本与截图；运行代码保持不变。
- Packaging only: pinned files, bilingual guides, notices and archive verification. No marketplace metadata, release workflow or screenshots. No runtime change.

## 0.9.1-beta.1
首次使用检查、模型状态一致性、恢复提示、额度名称和用量明细。First-use checks, model state consistency, recovery hints, accessible quota labels and usage details.

## 0.9.0-beta.3
调整取消、会话恢复和标题用量显示。Cancellation, session recovery and title usage reporting.
