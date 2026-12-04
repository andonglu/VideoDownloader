# V0.3.4 风险评估与回归矩阵

基线：`main@2bbe105`（审查 SHA、默认分支 SHA、实测 SHA 一致；历史审查基线为 `fix/v034-dispatch-recovery@a26edab`）。这里的「静态确认」指源代码存在该路径，不代表当前已在真实浏览器复现。P0 代表可能重复执行、丢失最终状态或核心功能不可用；P1 代表稳定性；P2 代表性能或结构；P3 代表体验与文档。

## 最危险的三个问题

### R1 · P0：派发结果未知时释放槽位（V0.3.4 步骤 1 已收敛并实测）

- **文件与函数**：[background.ts](../../src/background.ts#L1723-L1933) `sendDispatchCommand`、[background.ts](../../src/background.ts#L1934-L1948) `rejectAdmitted`、[background.ts](../../src/background.ts#L1949-L1965) `startAdmitted`；对照 [offscreen.ts](../../src/offscreen.ts#L4198) 快照入口。
- **条件与证据**：现按三态处理——`{ok:true}` 视为已接受；`{ok:false}` 视为明确拒绝，写失败并用 `rejectAdmitted` 释放；回执缺失且快照查询也失败时返回 `undefined`，`startAdmitted` 读取 `offscreenDispatches` 的 `uncertain` 标记后直接抛出，不经过 `rejectAdmitted`，槽位保持占用。派发前 `markStartFailureIsolation` 已把最小派发意图写入 `chrome.storage.local` 的 `vdStartFailureIsolation`；广播到拒绝且失败状态持久化失败时，隔离标记保留，记录仍可追溯。hydrate 遇到快照中的活动任务先接管，`queued` 且带隔离标记的记录不重新入队。
- **影响**：原来的「双故障必然释放」已收敛为「未知先占槽、等待快照或显式处置」。残余限制是界面只能显示「等待确认」，浏览器 API 无法证明恰好一次。
- **验证**：真机脚本 [v034-dispatch-recovery.mjs](../../e2e/v034-dispatch-recovery.mjs) 的 H1 场景（Offscreen 已接管 + 本地记录仍为 `queued` + 隔离标记 + 仅终止 Worker）在 Chromium `159.0.8154.6` 与 Edge `158.0.4370.45` 上验证：不重派、槽位不释放、H3 保持排队、标记保留，H1 完成后标记被清除且各分片只请求一次；单测见 [persistHydrate.test.ts](../../src/persistHydrate.test.ts)。

### R2 · P0：Direct 原生下载与 IndexedDB 绑定非原子（V0.3.4 步骤 1 已收敛并实测）

- **文件与函数**：[background.ts](../../src/background.ts#L2169-L2247) `startDirectChromeDownload`、[background.ts](../../src/background.ts#L2113-L2135) `hasUnboundDirectAttempt`、[background.ts](../../src/background.ts#L2248-L2330) `hydrateDirectTasks`。
- **条件与证据**：`chrome.downloads.download` 前先持久化 `startAttemptId`。重启恢复时，记录没有 `chromeDownloadId` 但处于 `queued`（带尝试 ID）、`downloading` 或 `paused`（带尝试 ID）即视为「可能已在浏览器中创建」，改为入队等待确认并写入「等待确认：浏览器可能已有下载，请先检查浏览器下载列表；取消只会放弃扩展跟踪」，不再自动重派；暂停/继续返回 `ok:false`，取消放弃扩展跟踪但不删除浏览器下载。
- **影响**：恢复后不会创建第二个原生项；代价是该记录只能由用户核对浏览器下载列表后显式处置。
- **验证**：真机脚本 D2 场景（原生下载已接受、Worker 在绑定 ID 前终止、记录被重建为未绑定派发意图）在 Chromium `159.0.8154.6` 与 Edge `158.0.4370.45` 上验证：仅 1 个原生下载、文件 262144 字节完整、恢复后为「等待确认」、HLS-C 未被提前放行、暂停/继续被拒绝、取消成功；D1 场景验证原生接受后仅终止 Worker 时按 `chromeDownloadId` 重连且无第二项。单测见 [directDownload.test.ts](../../src/directDownload.test.ts)。

### R3 · P0：直播停止成功不代表终态已提交

- **文件与函数**：[offscreen.ts](../../src/offscreen.ts#L3182-L3212) `stopLiveTask`、[offscreen.ts](../../src/offscreen.ts#L2539-L2621) `persistLiveTask`、[background.ts](../../src/background.ts#L940-L1018) `hydrateQueuedLiveTasks`。
- **条件与证据**：停止会 abort、立即更新内存并返回成功，`persistLiveTask` 在后台写入；如果文档在写入前退出，或写入失败，旧的活动记录仍可参与冷恢复。控制器可以取消请求，但不能让已返回的回执与数据库事务自动一致。
- **影响**：用户已经停止的录制可能在后续恢复时继续；已提交分片应保留，最后一批尚待提交的分片需另测。静态确认成功回执先于提交，实际崩溃结果尚待验证。
- **建议与验证**：阻止新工作后等待已有关键写入，再提交停止状态；成功回执与排队释放以提交为界，写入失败明确返回。挂起持久化，触发停止并关闭 Offscreen；重启后比较清单请求数、分片索引和 `stopReason`，断言已确认停止的任务不再录制。

## 其他风险与验收

| ID / 优先级 | 对应文件、函数与发生条件 | 影响、建议与验收 |
| --- | --- | --- |
| R4 · P1（V0.3.4 步骤 3 已收敛） | [offscreen.ts](../../src/offscreen.ts) 的 `setExportState` / `exportTrack` / `reconcileExportState`、`exportDashTaskCore`、`exportLiveTrack`；[exportReconcile.ts](../../src/services/exportReconcile.ts) `toPendingExportState` / `resolveSaveOutcome` / `classifyReconcileDownloads`；[background.ts](../../src/background.ts) `waitForDownload` 与 `RECONCILE_MERGED_EXPORT`。调用原生保存前先持久化 `saving` 意图（含 `startedAt`）并等待落库；回执 `ok` → `saved`、`pending` → `unknown`、明确失败/抛错按是否已发起保存区分 `failed` / `unknown`。 | 恢复时三个引擎把持久化的 `saving` 统一映射为 `unknown`，再用文件名（兼容 Chrome ` (1)` 后缀）与 `startedAt` 时间窗查询 `chrome.downloads.search`：`complete` 直接归为已保存，`in_progress` 保持待确认，`interrupted` / 无记录归为失败；主文件与独立音轨分别对账。完成事件早于监听或查询超时不再判失败，避免自动重试制造重复文件；界面区分「保存结果待确认，可重试保存」并保留显式重试与删除。 | [exportReconcile.test.ts](../../src/services/exportReconcile.test.ts) 覆盖状态归一化、文件名匹配与下载记录归类；[offscreenRecovery.test.ts](../../src/offscreenRecovery.test.ts) 覆盖恢复时 `saving` → `saved` / `unknown` 及主/音轨分别对账。真实保存中断与最终文件比对仍待浏览器验收。 |
| R5 · P1 | [background.ts](../../src/background.ts#L1360-L1389) `mergeEngineSnapshot`、[background.ts](../../src/background.ts#L3381-L3403) `OFFSCREEN_RUNTIME_READY`、[background.ts](../../src/background.ts#L840-L858) `acceptOffscreenSender`。READY 握手由 Background 下发本代 `documentId`，Offscreen 状态回传必须携带匹配令牌，旧代际迟到消息被拒绝；逐条更新的 `mergeEngineSnapshot` 仍以 `updatedAt` 比较同代消息，不是业务轮次身份。 | 旧文档消息的跨代混淆已被令牌拦截，V0.3.4-0 仅停 Worker 验收确认 `documentId` 不变、排队任务只派发一次；同代内乱序更新的极端场景尚未实测。 | 保留令牌校验；对同代乱序更新与旧终态消息补单测，确认恢复中的控制请求不影响已有原生执行器。 |
| R6 · P2 | [offscreen.ts](../../src/offscreen.ts#L1591-L1607) `mergedProduct`、[offscreen.ts](../../src/offscreen.ts#L2353-L2439) `exportDashTaskCore`；见[技术债](v034-technical-debt.md)中的内存/封装证据。 | 不把可从 IDB 重建等同于全程流式。按规模阶梯实测内存与输出正确性；达到瓶颈后再选分批读取或 OPFS，不能凭代码预测浏览器容量上限。 |
| R7 · P2 | [server-range.test.mjs](../../e2e/media/server-range.test.mjs#L1-L5)；[CI](../../.github/workflows/ci.yml) 仍只跑类型检查、单元测试、构建与产物校验，未执行浏览器 E2E。 | 干净 `npm ci` 后 Range 套件已被 Vitest 正常收集，4 项全部通过，原先的装载报错不再复现；浏览器 E2E（生命周期 28/28、Worker 重启 15/15）目前只在本地 Chromium / Edge 手工执行，不在 CI 门禁内。 | 保留 Range 断言；把关键 E2E 纳入 CI，或在发版说明中固定手工验收口径与浏览器版本。Chrome 稳定版品牌限制无法加载未打包扩展，不作为门禁目标。 |
| R8 · P3（版本已统一） | V0.3.4-0 已把 [package.json](../../package.json#L1-L6)、[manifest.json](../../manifest.json#L1-L5) 与 [package-lock.json](../../package-lock.json#L1-L12) 统一为有效 SemVer `0.3.0`，`dist/manifest.json` 由构建重新生成并校验。 | 下载行为不受影响，剩余风险只在发版口径：`V0.3.x` 是开发里程碑代号，不等于 Git tag 或 Release。 | 发版前用干净安装、构建产物、Tag/Release 和本轮测试报告交叉核对，保持版本、里程碑与 tag 的映射说明。 |
| R9 · P0（已补处置，待合入确认） | [background.ts](../../src/background.ts#L2764-L2850) `controlOffscreenExit` 已按三态处理控制回执：显式 `{ok:false}` 不释放槽位；回执缺失或非对象时查询远端快照，仅当远端状态与目标一致才确认，否则返回「操作结果待确认；未释放执行槽位」。引擎侧 [offscreen.ts](../../src/offscreen.ts#L1455-L1660) 的 HLS 暂停/取消与 [offscreen.ts](../../src/offscreen.ts#L2387-L2520) 的 DASH 暂停/取消、[offscreen.ts](../../src/offscreen.ts#L4284-L4410) 的两种删除均已建立退出提交屏障：先阻断新轮次，再等待本轮执行、关键提交、分片写入与快照链。 | 旧任务与下一任务并跑的风险已收窄；同代内远端状态与目标一致但旧写入迟到、以及回执丢失后的重复对账仍是残余风险。 | 合入前保留三态断言；用已运行夹具分别模拟拒绝、无接收、已执行但丢回执与查询失败，确认都不提前释放；补同轮次迟到写入的回归。 |
| R10 · P1（V0.3.4 步骤 3 已收敛） | [background.ts](../../src/background.ts) `waitForDownload` 原先只等变更事件、默认 30 秒超时且不查询已发生的终态。现先 `chrome.downloads.search({id})` 查询初始状态，订阅 `onChanged` 后再补查一次；超时返回 `pending`（导出映射为 `unknown`），不再移除监听后判失败。 | 超时只说明未观察到结果，不能据此判定文件不存在；`unknown` 保持待确认并允许显式重试，避免自动重派产生重复文件。 | 监听前已完成与延迟保存两种场景已由 `waitForDownload` 的初始查询/补查覆盖，导出映射单测见 [exportReconcile.test.ts](../../src/services/exportReconcile.test.ts)；真实浏览器下载目录比对仍待验收。 |
| R11 · P1 | [hlsStorage.ts](../../src/services/hlsStorage.ts#L45-L111) `openDatabase` 在 `versionchange` 关闭连接但未清空缓存；本上下文仍存活且再调用时可能拿到旧连接。当前扩展更新会否保留旧上下文未验证。 | 旧调用方可能无法再创建事务。为连接失效定义清理和可诊断的重开/版本错误；用两个连接从旧库升到新库，验证升级不会挂住、旧端不会反复返回关闭的连接、原记录及分片仍在。 |

## 崩溃后的恢复判定

| 最后可确认的事实 | 恢复规则（建议） | 不应做的事 |
| --- | --- | --- |
| 分片已提交，进度或完成状态未提交 | 按已保存的清单计划与分片主键重新核对完成度；仅请求缺失项。对 DASH 分轨及 Live 时间线单独核对。 | 不按进度百分比判断数据完整，也不把非空分片等同于完成。 |
| 完整分片仍在，但只在内存中完成了合并 | 保留分片，允许按原格式重新合并；只在持久化产物已校验时复用产物。 | 不将已合并误报成已保存。 |
| 浏览器接受了保存，但缺少最终结果 | 若有可核对的下载 ID，查询原生状态；若身份或结果无法确认，标记待核对并保留显式重新导出的入口。 | 不自动另存，也不删除可能已生成的用户文件。 |

## 发布前检查矩阵

| 场景 | 最少观察数据 | 是否可用模拟替代 |
| --- | --- | --- |
| 回执拒绝、未接管、已接管但丢回执、回执和查询双失败 | 发出的命令、实际执行数、占槽、持久化结果 | 可用单测命中确切时序；已接管分支还要做 Chrome / Edge 消息时序验证 |
| 仅停 Worker、仅重建 Offscreen、整个浏览器重启 | 恢复前后的执行数、任务状态、媒体请求和原生 ID；分开记录三组 | 否；清空 Map 与整个浏览器重启都不能代替仅停 Worker |
| 停止/取消/删除与首个或最后分片写入交错 | 回执、最终状态、二次恢复、已提交分片、是否有旧写入 | 故障注入可用于找窗口；重启后的分片与文件行为需浏览器验证 |
| 合并成功后保存失败或结果未知；删除事务失败 | 最终文件完整性、重复文件数、音轨/主轨状态；数据库失败后缓存可用性 | 状态单测外，还需真实音视频样本、完整解码与浏览器播放 |

验收依据：已有 [Background 恢复测试](../../src/persistHydrate.test.ts)、[Offscreen 并发测试](../../src/offscreenConcurrency.test.ts)、[Offscreen 恢复测试](../../src/offscreenRecovery.test.ts)、[DASH 恢复 E2E](../../e2e/v033-h3-restore.mjs)。这些是基线与扩展入口，不是上述新场景已通过的证明。构建与测试实跑结果见[架构审查](v034-current-architecture.md)。
