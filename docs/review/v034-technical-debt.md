# V0.3.4 技术债：执行器、持久化与媒体处理

基线 `main@2bbe105`（审查 SHA、默认分支 SHA、实测 SHA 一致；历史审查基线 `fix/v034-dispatch-recovery@a26edab`）。下列条目是代码证据及其风险，不是已复现浏览器故障；测试与版本实证见[当前架构](v034-current-architecture.md)，派发、原生 ID、Live 停止、导出等待及库升级的发布风险见[风险评估](v034-risk-assessment.md)。P0 可能导致数据丢失、重复执行或核心功能不可用，P1 影响稳定性/维护，P2 为性能/架构，P3 为文档和体验。

## 执行与数据一致性

| 问题 / 优先级 | 文件、函数与发生条件 | 影响范围 | 建议方案与验收 |
| --- | --- | --- | --- |
| TD-01 · P1：错误与重试语义混用 | [hlsDownloader.ts](../../src/services/hlsDownloader.ts#L501-L560) `downloadSegments/runOne` 将请求失败和解密失败放在同一个捕获分支，非取消错误在预算内按相同方式重试；[offscreen.ts](../../src/offscreen.ts#L2793-L2832) `fetchLivePlaylist` 另有清单重试。Direct 不走这套重试，由浏览器负责。 | HLS VOD、DASH 分片与 Live 的分片或清单遇到永久错误时仍可能发重复请求；日志不足以区分网络、格式、权限及解密失败。 | 先只定义错误分类和可重试条件，不改变成功流程；用本地媒体服务分别验证暂时网络错误、永久响应、取消及解密格式错误，比较尝试次数、耗时和恢复后的用户错误。 |
| TD-02 · P1：取消、进度与提交不是同一边界 | [hlsDownloader.ts](../../src/services/hlsDownloader.ts#L476-L559) `setResult/runOne` 在回调中报告进度，成功路径从 `await` 取数/解密后直接发布；[offscreen.ts](../../src/offscreen.ts#L612-L640) `trackCommit/settleCommits/launchExecute` 与 HLS/DASH 的暂停、取消、删除入口负责本轮边界。请求中止仍不撤销已有事务或解密。 | V0.3.4 已为 HLS/DASH 补退出提交屏障：先阻断新轮次，再等待本轮执行、关键提交、分片写入与 DASH 快照链；取消后迟到分片直接丢弃。Live/Direct 的同类提取与跨引擎统一留给 V0.4.0。 | 合入前保持故障注入：最后分片事务挂起、暂停/继续、删除和重启；核对 IDB 主键、按轨道缺失列表及二次恢复，不能只比进度条。 |
| TD-03 · P1：进度与去重的依据不通用 | [hlsDownloader.ts](../../src/services/hlsDownloader.ts#L390-L460) `downloadSegments` 按原计划索引复用上次结果；[offscreen.ts](../../src/offscreen.ts#L2715-L2792) `runLiveTrack` 按直播录制索引处理；Direct [applyChromeItemToTask](../../src/services/directChrome.ts) 来自原生字节与状态。换轨、清单滑窗、断点时，分片数不等于同一含义的百分比。 | 不宜跨协议直接复用分片索引或假定所有任务有总长度；切换执行轮次时需要防止旧进度更新新快照。V0.3.4 已为 HLS/DASH 增加 `gen` 轮次校验，旧轮次的进度与终态不再发布；Live/Direct 的公共进度语义仍待 V0.4.0。 | 保留各协议稳定身份，仅统一公共进度语义（单位、是否已知总量、轮次）。验收同 URI 不同 Range、Live 重叠窗口与序号更新、Direct 未知总量、恢复后不重复请求已提交项。 |
| TD-04 · P1：管理代码按协议重复，控制结果易分叉 | [background.ts](../../src/background.ts#L2027-L2157) `controlDirectDownload`、[controlLiveRecording](../../src/background.ts#L2317-L2436)、[controlHlsDownload](../../src/background.ts#L2499-L2627)、[DASH 控制映射及入口](../../src/background.ts#L2694-L2828) 各自做恢复、暂停/取消、释放或报错。 [offscreen.ts](../../src/offscreen.ts#L3884-L3974) 三套删除都有相同的锁/持久化/缓存生命周期。 | 修改一种引擎时容易漏掉其余控制入口；TypeScript 按 `string`/`ok?` 传递的结果不能强制处理未知状态。不能为去重就强行共用协议枚举。 | V0.3.4 先补有证据的 ACK 和提交窗口；V0.4.0 再抽有判别字段的结果、任务态转移与共享清理契约。验收维护现有断言，逐引擎对相同错误情景比较队列与持久化结果，同时保持私有状态语义。 |

## 文件处理与资源

| 问题 / 优先级 | 文件、函数与发生条件 | 影响范围 | 建议方案与验收 |
| --- | --- | --- | --- |
| TD-05 · P2：恢复读取和合并不是有界流式 | [hlsStorage.ts](../../src/services/hlsStorage.ts#L185-L202) `getSegments` 用 `index.getAll(taskId)`；[loadRecoverableTasks](../../src/services/hlsStorage.ts#L620-L631) 对所有 HLS 任务并行读取分片。[mergeTaskSegments](../../src/services/hlsMerger.ts#L140-L210)、[mergeLiveTrack](../../src/services/liveMerge.ts#L21-L95)、[mergeDashTrack](../../src/services/dashMerge.ts#L105-L165) 持有整批记录再建 Blob。 | 大任务、多历史项或多轨可能增长持有的句柄和存储压力。Blob 拼接不必然复制全部数据到 JS 堆，不能由 `getAll` 推断实际峰值或容量上限。 | 先分开量测恢复、单轨合并和多轨 remux；按轨道分批读取元数据/分片，并根据实测评估 OPFS。测试 100 MB、500 MB、1 GB、2 GB、4 GB，以及历史任务多时启动和取消后的释放。 |
| TD-06 · P2：双轨 remux 显式整轨物化 | [mergeTaskProduct](../../src/services/hlsMerger.ts#L211-L240)、[mergeDashProduct](../../src/services/dashMerge.ts#L166-L194)、[mergeLiveProduct](../../src/services/liveMerge.ts#L101-L133) 把两轨 Blob 都转 `arrayBuffer()`；[mp4Remux.ts](../../src/services/mp4Remux.ts#L264-L390) `remuxFmp4` 接受两个完整数组，重组盒并拼输出，之后再建 Blob。 | 双轨 fMP4 的中间内存和输出成本不同于 TS/单轨 Blob 拼接；并发合并、缓存产物或重复导出时峰值可能叠加。 | 先量测，不替换现有正确链路；用真实双轨样本对比小样本、规模阶梯、两任务并行及取消后回收。记录 Chrome/Edge 进程内存、时延、磁盘/配额，验证完整解码和结果文件。只有确认瓶颈后再做分块 remux。 |
| TD-07 · P1：容器签名不能证明音画和时间线正确 | [hlsExporter.ts](../../src/services/hlsExporter.ts#L82-L120) `verifyMergedBlob` 仅检查 TS 首字节或 fMP4 `ftyp`；[liveMerge.ts](../../src/services/liveMerge.ts#L21-L95) 按录像索引拼接；[mp4Remux.ts](../../src/services/mp4Remux.ts#L264-L380) 重编号轨道并处理 edit list 时间尺度，但这些不是全量媒体验证。 | 有正确容器头的文件仍可能存在截断、缺帧或时间戳/同步问题；不能据此宣称已支持任意 discontinuity、初始化段切换或任意设备。 | 保留轻量签名检查，补样本验收而非运行时全量解码。以不同时间尺度、长录制、跨 discontinuity、Range、独立音轨样本，检查 ffprobe、完整解码、音画起止偏移、同轨时间戳和 Chrome/Edge 播放。 |
| TD-08 · P2：导出缓存与 URL 回收是不同的资源 | [offscreen.ts](../../src/offscreen.ts#L1591-L1607) `mergedProduct` 复用已合并的 Blob；[exportTrack](../../src/offscreen.ts#L1653-L1688) 在 `finally` 回收 URL。删除/缓存失效路径与导出退出分开，URL 回收不等于释放 Map 内所有产品。 | 多产物或反复导出时占用依赖保留时间；保存失败后有缓存可用，但丢缓存后需从分片重建。未实测持有量。V0.3.4 步骤 3 只补保存意图与原生下载对账，不改变缓存/URL 生命周期；对账失败仍保留产物供显式重试。 | 在性能验收中将 URL、缓存条目及任务存储分别计量；有压力再加容量或淘汰策略。对保存成功、失败、取消和删除失败测回收，同时保证删除失败后仍能重新导出。 |
| TD-09 · P3：协议证据未按口径区分 | [README.md](../../README.md)、[CHANGELOG.md](../../CHANGELOG.md)、[dashParser.ts](../../src/services/dashParser.ts) 记录能力或拒绝边界；[e2e/media/README.md](../../e2e/media/README.md) 记录样本入口。新增解析分支或历史测试绿灯不等于真实媒体验收。 | 影响支持承诺、测试选择和故障定位，不能把网站特性归为协议支持。 | 维护下列三栏，留出样本来源、commit、浏览器版本和输出校验的记录；样本缺口标为未验而不是不支持。 |

## 兼容性证据矩阵

| 协议场景（标准或平台能力） | 当前实现 | 已有样本证据 / 本轮限制 |
| --- | --- | --- |
| HTTP 文件与 Range | Direct 由 Chrome 原生管理，应用层不实现断点；媒体服务有 Range/HEAD 独立测试。 | 原生 Node 服务器测试 19/19；不是浏览器断点下载或大型文件容量证明。 |
| HLS 点播 TS、fMP4、独立音轨与加密场景 | 按任务选择与分片计划执行；fMP4 双轨可复用为一个文件，不适合复用时分轨导出；README 声明 AES-128、SAMPLE-AES-CTR 的项目支持范围，不代表 DRM。 | 现有 [媒体工具](../../e2e/media/README.md) 和对应单元测试提供入口；此次未重新生成/通过全部真实媒体。 |
| HLS Live 滑动窗口、TS/fMP4 时间线 | 轮询并按索引增量、支持录制与重新导出；不能由去重或签名校验推断所有 discontinuity 和长时录制都可靠。 | [CHANGELOG](../../CHANGELOG.md) 记载历史 TS 与 fMP4 实媒、完整解码、时间戳和浏览器播放验收；本轮未复跑。 |
| DASH 静态 MPD、轨道、分片模板/时间线与 Range；标准还含更多组织和保护方式 | 支持项目文档限定的静态 fMP4 路径；明确排除动态 MPD、多 Period、SegmentBase、WebM、纯音频及 CENC 场景。 | 有 [DASH 恢复 E2E](../../e2e/v033-h3-restore.mjs) 入口验证所选分片请求；本轮缺生成样本，不能作为当前已通过证据。 |

优先抽取顺序：派发与归属、仓储提交与恢复、导出协调。解析、选轨、分片身份和封装成功路径优先不动；具体依赖和发布门槛见[实施计划](../roadmap/v034-implementation-plan.md)。不引入 DRM、访问控制绕过或针对特定站点的特殊逻辑。
