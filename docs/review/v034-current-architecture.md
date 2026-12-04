# V0.3.4 当前架构与审查基线

审查对象是默认分支 `main@2bbe105990a46e29703d6881353ccbb44652839e`，原 `fix/v034-dispatch-recovery@a26edab7321c902cf098a6eed9acee13b74269b0` 的修复已合入该提交。本文的架构判断沿用历史静态审查，版本与验证数据已按当前默认分支重新实测：审查 SHA、默认分支 SHA、实测 SHA 均为 `2bbe105`，历史审查基线保留为 `a26edab`。具体问题及优先级见[风险评估](v034-risk-assessment.md)和[技术债](v034-technical-debt.md)。

## 系统分层与状态归属

| 层 | 职责与边界 |
| --- | --- |
| 内容脚本 / React 界面 | 捕获候选资源，向 Worker 发送查询/控制命令；[taskRegistry.ts](../../src/services/taskRegistry.ts) 投影统一列表，[taskHistory.ts](../../src/services/taskHistory.ts) 限制历史删除；统一显示不等于统一生命周期。 |
| Service Worker | [background.ts](../../src/background.ts#L1506-L1606) 记录排队、区分首次启动/恢复、派发、释放槽位；维护四套内存快照、操作入口及 Direct 原生下载索引。 [TaskQueue](../../src/services/taskQueue.ts) 默认 VOD 与 Live 各 2 槽；Direct/HLS/DASH 共享 VOD 池，Live 单独排队。引擎内部的分片并发不同于任务槽位。 |
| Offscreen | [offscreen.ts](../../src/offscreen.ts) 执行 HLS VOD、DASH、HLS Live、保存分片、合并并交付 Blob URL；Worker 通过 Chrome API 保存，等待完成或中断。控制回执、分片提交、任务终态提交、外部文件保存各有不同的成功边界。 |
| 持久化 | [hlsStorage.ts](../../src/services/hlsStorage.ts#L37-L111) 打开 IndexedDB v5；四类元数据 store 用 `taskId`，共享 `segments` 用 `[taskId,type,index]` 主键与 `taskId` 索引。运行时 Map、AbortController、锁及合并缓存不会随库恢复。 |

## 四类任务生命周期

| 引擎 / store | 创建和执行 | 控制、失败与完成 | 删除和恢复 |
| --- | --- | --- | --- |
| Direct / `directTasks` | [startDirectDownload / startDirectChromeDownload](../../src/background.ts#L1789-L2026) 持久化排队记录，由 `chrome.downloads` 下载，收到原生 ID 后回绑任务。不是应用层分片下载，不将文件读进扩展合并。 | [controlDirectDownload](../../src/background.ts#L2027-L2157) 对有原生 ID 的任务委托 pause/resume/cancel，未启动任务由本地排队分支处理；[directChrome.ts](../../src/services/directChrome.ts) 映射原生进度、完成和中断。续传依赖浏览器及服务器，不能承诺每个失败可续传。 | [hydrateDirectTasks](../../src/background.ts#L1841-L1968) 用原生 ID 查询并接管运行项，隔离后再处理无 ID 的可排队记录；删除扩展历史不删除用户文件。 |
| HLS VOD / `tasks` | [startHlsDownload](../../src/background.ts#L2158-L2231) 准入后送 `startTask`，解析 Variant、选取音视频、计划分片和解密上下文；[downloadTrack](../../src/offscreen.ts#L818-L897) 按轨道落库并报告进度。 | [pauseTask / resumeTask / cancelTask](../../src/offscreen.ts#L1332-L1465) 暂停/取消中止本轮，继续依据已存分片及计划重启；下载失败与保存失败分开。完整分片可用 [mergeTask](../../src/offscreen.ts#L1543-L1607) 合并/重新合并与导出。 | [restoreTasks](../../src/offscreen.ts#L1270-L1331) 恢复运行上下文；Background 恢复快照及未派发排队记录。 [deleteHlsHistory](../../src/offscreen.ts#L3884-L3917) 与合并/导出互斥，数据库删除成功后清内存。 |
| DASH / `dashTasks` | [startDashDownload](../../src/background.ts#L2633-L2693) 提交选轨；[startDashTask / runDashTrack](../../src/offscreen.ts#L1951-L2167) 用静态 MPD Representation、轨道计划及 Range 下载与持久化。 | [pauseDashTask / resumeDashTask / cancelDashTask](../../src/offscreen.ts#L2168-L2270) 恢复已存计划和已提交分片，失败与完成由执行器更新；[mergeDashTask / exportDashTaskCore](../../src/offscreen.ts#L2330-L2439) 合并或重新导出。 | [restoreDashTasks / deleteDashHistory](../../src/offscreen.ts#L3799-L3974) 恢复时等待计划可用，删除持久化数据后再清运行时；控制借 [runAfterDashRestore](../../src/offscreen.ts#L3997-L4013) 等恢复并返回真实错误。 |
| HLS Live / `liveTasks` | [startLiveRecording](../../src/background.ts#L2232-L2316) 进独立的 Live 池；[runLiveTrack / runLiveLoop / startLiveTask](../../src/offscreen.ts#L2715-L3119) 周期拉清单，根据序号、轨道及录制索引增量提交，状态有 starting/observing/recording。 | [pauseLiveTask / resumeLiveTask / stopLiveTask](../../src/offscreen.ts#L3120-L3212) 管理轮询控制器；用户停止、清单结束或失败是与点播不同的边界。停止与文件合并/保存成功不是同一事件；已有分片按录制索引合并，可再次导出。 | [restoreLiveTasks](../../src/offscreen.ts#L3295-L3409) 重建执行上下文不自动开始轮询；Background [hydrateQueuedLiveTasks](../../src/background.ts#L943-L1018) 决定何时准入，包括持久化了选轨但未下载分片的任务；[deleteLiveHistory](../../src/offscreen.ts#L3918-L3945) 按任务互斥删除。 |

`paused` 不是最终完成；`completed` 不等于文件已保存；Live `stopped` 也不等于导出成功。失败可能来自启动、网络/解析、数据库、封装或浏览器保存。不建议将协议状态枚举或私有元数据强制并表。保存失败后从已提交分片重新合并是现有恢复能力，不是对上次文件副作用的幂等保证。

## 存储、控制与恢复边界

- [数据库升级](../../src/services/hlsStorage.ts#L37-L130) 按 store 是否存在补建，不在此过程重写既存任务；连接收到 `versionchange` 时关闭，阻塞目前只记录日志，缓存生命周期见风险 R11。分片提交与任务进度更新并非普遍在同一事务；[删除操作](../../src/services/hlsStorage.ts#L539-L619) 则为对应任务记录与分片提供事务级清理。不能用进度字段代替检查计划及分片集合。
- [startFailureIsolation.ts](../../src/services/startFailureIsolation.ts) 通过 `chrome.storage.local` 保存启动状态写失败的隔离标记，`mark/clear` 在本上下文串行；恢复查询不可用时不盲重排。隔离与 IndexedDB 不是单一事务，也不能覆盖执行上下文被突然杀死而未走异常分支。任务删除入口 [deleteHistoryTask](../../src/background.ts#L2885-L2945) 与 Offscreen 按任务 ID 加锁的操作需区分：内存互斥不会跨文档重建。
- **Worker 重启、Offscreen 仍在**：[hydrateDownloadTasks](../../src/background.ts#L1130) 暂停准入，探测现存 Offscreen，通过 [readOffscreenTasks](../../src/background.ts#L1687) 获取运行快照（查询不创建文档），先接管已有执行器和原生下载，再恢复持久化记录和晋升队列。接管不是重新下发命令；可暂时超过配置上限以如实记账。专项脚本 [v034-worker-restart.mjs](../../e2e/v034-worker-restart.mjs) 验证：只终止 Worker 时 Offscreen `documentId` 不变、下载继续写库，恢复后不重抓已存分片、运行槽位不超额、排队任务恰好派发一次。
- **派发三态与最小意图**：[sendDispatchCommand](../../src/background.ts#L1723-L1933) 区分已接受（`ok:true`）、明确拒绝（`ok:false`，经 [rejectAdmitted](../../src/background.ts#L1934-L1948) 释放槽位）与结果未知（回执缺失且快照探测失败，`offscreenDispatches` 标记 `uncertain`，[startAdmitted](../../src/background.ts#L1949-L1965) 直接抛出、不释放）。派发前写 `vdStartFailureIsolation` 隔离标记；明确拒绝且失败状态写入失败时保留标记，hydrate 对 `queued` 且带标记的记录不再入队。Direct 在调用 `chrome.downloads.download` 前持久化 `startAttemptId`，恢复时无 `chromeDownloadId` 的尝试只进入「等待确认」，不自动重派。专项脚本 [v034-dispatch-recovery.mjs](../../e2e/v034-dispatch-recovery.mjs) 覆盖 Direct 原生接受后仅终止 Worker、Direct 未绑定 ID、HLS 回执丢失后重启三类场景。
- **Offscreen 单独重建**：[OFFSCREEN_RUNTIME_READY](../../src/background.ts#L3381) 通过 READY 握手把当前 `documentId` 作为令牌下发，状态回传由 [acceptOffscreenSender](../../src/background.ts#L840) 严格代际校验；替换文档时释放失去执行器的已派发非 Direct 槽位并重新对账；Direct 不随之停止。 [OFFSCREEN_SYNC_TASKS](../../src/offscreen.ts#L4198) 返回 `hls/dash/live/pendingDispatchTaskIds` 而不重广播。回执不是全部工作提交成功，失去回执的状态仍需对账。
- **完整浏览器重启**：运行 Map 全丢失；Direct 对照已绑定 ID，点播按持久化记录和分片重建可继续状态，按计划补缺；Live 由 Background 在恢复完成后按池准入。对最后分片已提交但状态未提交、停止回执先于提交以及外部保存未确认，见[风险矩阵](v034-risk-assessment.md)。

## 构建、测试与版本实证

| 核对项 | 结果 |
| --- | --- |
| 工作区与远端版本 | [package.json](../../package.json#L1-L6)、源 [manifest.json](../../manifest.json)、新构建 `dist/manifest.json` 与 [package-lock.json](../../package-lock.json#L1-L12) 两处均为 `0.3.0`；V0.3.4-0 已把无效的 `0.2.6.1` 统一为有效 SemVer。V0.3.4-4 起 `npm run check:dist-manifest` 在构建后同时断言这五处版本一致，避免旧构建产物与拟发布资产错配。 |
| 文档与 GitHub | [README.md](../../README.md) 未声明项目版本；[CHANGELOG.md](../../CHANGELOG.md) 最近已发布编号仍为 `0.2.6.1`，`[未发布]` 已包含 `V0.3.4-x` 系列条目。步骤 1 基线统计为 459/459；步骤 3 后本轮为 36 个文件 / 477 项（本地提交 `5153fa3`），382/382 与 342 为更早的历史统计，均不冒充本次通过数。远端只见 `v0.2.6`（`c67c650`），GitHub Releases API 返回空列表；tag 不等于 release，本次未创建 tag/release。 |
| 本轮验证 | Windows，Node `24.14.0` / npm `11.9.0`（CI 仍为 Node 20）。干净环境 `npm ci && npm run verify` 通过；步骤 3 后 Vitest 36/36 个文件、477 项测试全部通过，[Range 套件](../../e2e/media/server-range.test.mjs) 4 项已在收集范围内通过；`npm run build` 与扩展后的 `npm run check:dist-manifest`（版本 + 权限）通过，生成 MV3 保留 `activeTab`、`downloads`、`tabs`、`offscreen`、`storage`。 |
| 浏览器证据边界 | [CI](../../.github/workflows/ci.yml) 使用 Node 20，在单测/构建外仅检查独立 E2E 脚本语法，不实际运行媒体 E2E。本轮在 Windows 实测 Playwright Chromium `159.0.8154.6` 与 Edge `158.0.4370.45`：[生命周期脚本](../../e2e/v034-lifecycle.mjs) 各 28/28 通过，[Worker 单独重启脚本](../../e2e/v034-worker-restart.mjs) 各 15/15 通过，[派发恢复脚本](../../e2e/v034-dispatch-recovery.mjs) 各 30/30 通过。Chrome 稳定版 `158.0.8127.38` 已移除品牌版 `--load-extension`，无法启动未打包扩展，故未取得 Chrome 实测证据；Chromium 仅作同引擎基线，不宣称 Chrome 稳定版通过。 |

版本来源：[实测提交](https://github.com/andonglu/VideoDownloader/commit/2bbe105990a46e29703d6881353ccbb44652839e)、[历史审查基线](https://github.com/andonglu/VideoDownloader/commit/a26edab7321c902cf098a6eed9acee13b74269b0)、[Tags](https://github.com/andonglu/VideoDownloader/tags)、[Releases API](https://api.github.com/repos/andonglu/VideoDownloader/releases)。
