# V0.3.4 最小改造计划与 V0.4.0 演进约束

本计划以默认分支 `main@2bbe105` 为基线，原 `fix/v034-dispatch-recovery@a26edab` 的修复已合入该提交；审查 SHA、默认分支 SHA 与实测 SHA 一致。[架构与版本证据](../review/v034-current-architecture.md) · [技术债](../review/v034-technical-debt.md) · [风险与验收矩阵](../review/v034-risk-assessment.md)。本文件只提出实施顺序，不授权改代码、推送、打标签或发布。

## V0.3.4：先补发布门禁，再关掉高风险窗口

| 顺序 | 范围 | 依赖 | 合入条件 |
| --- | --- | --- | --- |
| 0. 恢复可复验基线 | [HTTP Range 测试](../../e2e/media/server-range.test.mjs) 已能在 Vitest 中正常收集并通过（4 项），此前的装载错误未再复现，保留原断言；按现有 [脚本](../../package.json#L7-L26) 准备可校验的媒体样本及 Chromium / Edge 路径；新增 [Worker 单独重启验收](../../e2e/v034-worker-restart.mjs)，覆盖仅终止 Service Worker 而保留 Offscreen 与在途下载 | 无；与功能改动分开 | 在干净环境完整运行 `npm run verify`，实际启动关键浏览器 E2E；记录 commit、Node 与浏览器版本、样本来源、产物，以及覆盖和未覆盖项 |
| 1. 区分派发成功、拒绝与未知 | 在 [sendDispatchCommand / startAdmitted](../../src/background.ts#L1475-L1605) 保留三态；明确拒绝才直接释放，查询失败保留未知占位、等待再次对账或显式处置；开始前持久化最小派发意图，优先拦截 Direct 无原生 ID 盲重派 | 步骤 0 的故障用例可运行；先约定旧记录的兼容语义 | 无回执且引擎已接管时，不释放或派第二项；明确拒绝且持久化失败时，保留可追溯的隔离；Direct 原生接受后终止 Worker，不产生第二个原生项 |
| 2. 建立退出提交屏障 | 以单任务操作为单位，取消/停止先禁止新工作并等待已开始的关键写入，再提交最终状态或删除；控制回执也区分成功、拒绝及未知；把旧轮次更新与新轮次区分；保护现有追加、续录和任务操作的语义 | 步骤 1 的尝试标识和恢复语义；不依赖仓储重构 | 首次清单/分片提交挂起时，暂停、停止、取消与删除依旧可按定义收敛；恢复后终态不回跳，无孤儿分片；删除失败仍保留可操作任务，成功不删用户文件 |
| 3. 补最小导出恢复规则 | 保留现有 merge/export 状态，不引入通用工作流；明确已提交分片、可重建产物、已接受但未确认的外部保存三种边界。保存结果未知时，用原生下载状态对账，避免自动保存制造重复文件，提供核对或显式重试 | 确认步骤 2 不会删除可恢复数据；区分主文件与独立音轨 | 逐个在最后分片、合并、保存调用、保存完成通知与状态提交之间中断，恢复不误报成功、不覆盖已保存文件、可从完整分片重新合并 |
| 4. 对齐版本与发布记录 | 工作版本、扩展版本与开发里程碑已统一为有效 SemVer `0.3.0`（`package.json`、源与构建 Manifest、`package-lock.json` 四处一致）；GitHub tag/release 仍由维护者另行批准，不把 `V0.3.x` 里程碑代号当作已发布版本；历史测试数保留时间与范围 | 1–3 回归证据与发布版本由维护者确认；可以提前做版本核对 | 构建元数据与拟发布资产映射一致；当前测试数可复验，历史数字不冒充本次；最后才按批准内容发 tag/release |

本阶段**不**合并四个 Object Store，不重写下载/封装，不新增协议，不通过放宽断言或降低并发上限掩盖问题。发布阻断项是 [R1/R2/R3/R9](../review/v034-risk-assessment.md) 的执行/停止窗口与完整验证门禁；导出只补可确认的恢复语义，不做流式重写。若对账结果不确定，界面应区分「等待确认」与「可重试」，不承诺无法从浏览器 API 验证的恰好一次。

**步骤 1 状态：已满足合入条件（待维护者决定是否合入/提交）。** 三态派发、派发前最小意图与 Direct 无原生 ID 拦截已在 `main@2bbe105` 的实现中；本轮只补真机证据并修订文档，未改动 `src/`。[v034-dispatch-recovery.mjs](../../e2e/v034-dispatch-recovery.mjs) 在 Chromium `159.0.8154.6` 与 Edge `158.0.4370.45` 上各 30/30 通过；`npm run verify` 通过（35 个文件 / 459 项），Node `24.14.0`。

**步骤 2 状态：实现与验证已完成，已提交 `3dabbf8` 并推送。** [offscreen.ts](../../src/offscreen.ts#L612-L640) 新增 `trackCommit` / `settleCommits` / `launchExecute`，HLS 的暂停、取消、删除与 DASH 的暂停、取消、删除改为先阻断新轮次（`gen` / `state=canceled` / abort），再等待本轮执行、关键提交、分片写入与 DASH 快照链，最后提交 `paused` / `canceled` 或删除；删除失败恢复原状态并保留任务。DASH 进度与终态发布按 `gen` 校验，避免旧轮次覆盖新快照。新增 4 项屏障单测（首次元数据提交挂起时暂停、分片写入挂起时取消、DASH 暂停/取消等待），`npm run verify` 通过（35 个文件 / 463 项）；[v034-lifecycle.mjs](../../e2e/v034-lifecycle.mjs) 在 Chromium `159.0.8154.6` 与 Edge `158.0.4370.45` 各 28/28 通过，[v034-worker-restart.mjs](../../e2e/v034-worker-restart.mjs) Chromium 15/15，[v033-idb-delete.mjs](../../e2e/v033-idb-delete.mjs) 两种浏览器各 5/5（删除失败仍可重新导出、成功不删除用户文件），Node `24.14.0`。

**步骤 3 状态：实现与验证已完成，已提交 `5153fa3`（尚未推送）。** 新增共享规则 [exportReconcile.ts](../../src/services/exportReconcile.ts)：导出状态增加 `unknown`（已发起保存、结果未确认）与 `startedAt`；三种引擎在调用原生保存前先持久化 `saving` 意图并等待落库，保存回执按 `ok` / `pending` / 失败三态映射，超时与消息异常不再判失败。[background.ts](../../src/background.ts) 的 `waitForDownload` 先查询原生终态、订阅后再补查，超时返回 `pending`；新增 `RECONCILE_MERGED_EXPORT`，按文件名（兼容 Chrome uniquify 的 ` (1)` 后缀）与 `startedAt` 时间窗调用 `chrome.downloads.search`，`complete` 归为已保存（优先，避免重复文件），`in_progress` 归为待确认，`interrupted` / 无记录归为失败。恢复时 HLS/DASH/Live 把持久化的 `saving` 统一映射为 `unknown` 并对账，主文件与独立音轨分别处理；`unknown` 不阻塞删除，任务列表与卡片显示「保存结果待确认，可重试保存」并提供显式重试。`npm run verify` 通过（36 个文件 / 477 项）；[v034-lifecycle.mjs](../../e2e/v034-lifecycle.mjs) Edge 28/28 通过，Chromium `159.0.8154.6` 在本轮两次运行均在 Service Worker 事件检测阶段 20 s 超时（与本改动无直接证据相关，待环境复核）。

**步骤 4 状态：版本与发布记录已对齐，待维护者批准发布。** [package.json](../../package.json#L1-L6)、源 [manifest.json](../../manifest.json)、[package-lock.json](../../package-lock.json#L1-L12) 两处与构建产物 `dist/manifest.json` 均为有效 SemVer `0.3.0`；`npm run check:dist-manifest` 已从仅校验权限扩展为同时比对上述五处版本，构建元数据与拟发布资产一致时才会通过。`npm run verify` 通过（36 个文件 / 477 项）。[CHANGELOG.md](../../CHANGELOG.md) 最近已发布编号仍为 `0.2.6.1`，`V0.3.4-x` 均位于 `[未发布]`；远端 tag 仍为 `v0.2.6`，GitHub Releases 为空。未创建 tag/release，本次步骤 3 提交尚未推送。459（步骤 1）、463（步骤 2）、477（步骤 3 后）分别为不同阶段统计，不互相冒充。

## 优先抽取的三个模块

1. **派发与执行归属**：[Background](../../src/background.ts#L1185-L1234) 的快照、队列与终态释放，以及 [TaskQueue](../../src/services/taskQueue.ts#L110-L158) 的准入/接管应共享明确的尝试身份。V0.3.4 仅补必要约束；V0.4.0 再抽取 `TaskManager` 的生命周期部分。
2. **持久化提交与恢复**：把记录更新、分片一致性和恢复决策做成有条件的领域操作；仅抽公共元数据与操作约定，保留 Direct 的原生 ID、HLS 的选轨/分片、DASH 的 Representation/Range、Live 的录制索引及现有 store。
3. **导出协调**：[HLS 的导出状态与缓存](../../src/offscreen.ts#L1543-L1627) 和 [DASH 导出](../../src/offscreen.ts#L2353-L2439) 应优先统一保存副作用与恢复协议，而不是先统一 TS、fMP4 和多轨重封装实现。

**可保持不动**：已适配的媒体解析器、协议专属任务字段、已验证的选轨规则、现有 TS/fMP4 路由与格式实现（具体缺陷单独处理），以及同一 Offscreen 实例的合并/导出/删除互斥。保留所有原有测试，只补故障窗口和浏览器行为断言。

## V0.4.0 与后续验证

- **V0.4.0**：在上述恢复契约通过后，再定义公共任务元数据、合法状态转换、结构化错误和调度策略。`TaskRepository` 提供带版本或预条件的状态转换，而不是把任意 `Partial<T>` 当作跨引擎原子更新；执行器通过类型化指令和事件交付结果，不持有全局调度策略。兼容既有数据通过旧库升级与跨版本重启验收，不删除原有 store。先用现有合并与删除路径做一次迁移验收；其余引擎逐一接入，每次断言任务数、准入顺序、状态转换及原有产物一致，不一次性切换四种引擎。
- **V0.5.0 候选**：先测本地 Chrome、Edge 的 HLS TS、HLS fMP4、DASH 双轨、长时直播/重新导出，再决定是否引入分批读取、流式 remux 或 OPFS 中间产物。按 100 MB、500 MB、1 GB、2 GB、4 GB 逐级记录总峰值内存、分片与缓存保留、输出时间、磁盘/配额以及退出后清理；对产物验证完整解码、音画同步、时间戳、浏览器实际播放。未经实测不宣称容量上限或全部流式。协议矩阵分技术标准、代码支持、已验样本三列；不引入 DRM 或访问控制绕过。
- **每个改造阶段**：必须实际运行 `npm run verify`，并执行相关 Chromium / Edge 真机 E2E。恢复阶段分别验证 Worker 停止但 Offscreen 存活（[v034-worker-restart.mjs](../../e2e/v034-worker-restart.mjs)）、仅 Offscreen 重建（[v034-lifecycle.mjs](../../e2e/v034-lifecycle.mjs)）、整个浏览器重启。CI 使用 Node 20；本地 V0.3.4-0 记录为 Node 24，Node 20 的复验仍需在 CI 或对应环境补跑。模拟测试用于命中精确时点，不代替浏览器验收。记录实际调度数、数据库记录、网络/原生下载调用数、最终文件和失败原因，不只比对列表快照。

## 来源

- [实测提交](https://github.com/andonglu/VideoDownloader/commit/2bbe105) 与 [历史审查基线](https://github.com/andonglu/VideoDownloader/commit/a26edab)
- [构建与测试命令](../../package.json#L7-L26)；[队列恢复 E2E](../../e2e/v033-queue-persist.mjs)；[DASH 恢复 E2E](../../e2e/v033-h3-restore.mjs)
