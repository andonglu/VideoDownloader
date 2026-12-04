# 任务管理技术债

基线 `2bbe105`（默认分支 `main` 同为此提交；历史审查基线 `4e39902`）。以下“确认”指源码中的实现行为；“影响”描述可推导的后果，不代表已做浏览器复现。P1 纳入 V0.3.4 核心验收；P2 按依赖和回归范围处理。

| 编号 | 静态证据与影响 | 最小改造 |
| --- | --- | --- |
| T1 · P1：恢复先派发后核对 | HLS 恢复可立即派发；同步 Offscreen 是异步的，媒体活跃快照不接管槽位，且同步缺 Live。Direct 接管也使用普通队列请求，满槽时可能成为等待项；Live 冷恢复自行续录。仅重启 Worker 后，新任务可能挤占仍运行任务的实际容量。[background.ts](../../src/background.ts#L1041-L1108) · [background.ts](../../src/background.ts#L1169-L1186) · [background.ts](../../src/background.ts#L1759-L1783) · [offscreen.ts](../../src/offscreen.ts#L3329-L3348) · [offscreen.ts](../../src/offscreen.ts#L4018-L4028) | 先接管实况、再开放派发；增加不晋升等待项的队列登记操作，Live 恢复同样申请准入。 |
| T2 · P1：投递成功当成接管成功 | HLS/DASH/Live 派发只等 Promise，不验证响应；DASH 恢复失败或 HLS runtime 未找到可以明确返回 `{ok:false}`，无后续终态回报时槽位可能一直占用。[background.ts](../../src/background.ts#L1411-L1507) · [offscreen.ts](../../src/offscreen.ts#L1354-L1394) · [offscreen.ts](../../src/offscreen.ts#L3979-L3997) | 只承认明确的业务接受，拒绝/无回执走归还槽位和诊断；无法确定是否接管时核对运行轮次，不盲目重发。 |
| T3 · P1：快照缺少归属和顺序 | Background 能把未派发 Live 写成 `paused`，但列表查询会把 O 已缓存的旧 `queued` 无条件写回；HLS 的迟到防护反过来会拦合法 `failed → resume → downloading/completed`，拒收时还可能写回无完整计划的摘要。[background.ts](../../src/background.ts#L1147-L1225) · [background.ts](../../src/background.ts#L2208-L2261) · [background.ts](../../src/background.ts#L2501-L2527) · [background.ts](../../src/background.ts#L2731-L2748) · [offscreen.ts](../../src/offscreen.ts#L3266-L3279) | 列表、事件与恢复共用合并规则，未派发状态由 B 持有；新轮次事件不受旧轮次失败拦截，旧事件也不改写计划或释放新轮次槽。 |
| T4 · P1：未持久化的启动结果 | 先尝试把失败写 IDB，失败才补记 storage；双写均失败或 Worker 在中间退出时，旧 `queued` 无法与从未派发区分。另有异步启动失败路径：HLS 解析抛错后只广播，可能留下 `queued`。隔离读失败虽不自动派发，但仍需验证失败解除后如何安全恢复。[background.ts](../../src/background.ts#L814-L859) · [background.ts](../../src/background.ts#L1289-L1384) · [offscreen.ts](../../src/offscreen.ts#L1154-L1227) | 启动副作用前提交内部派发意图/代次，失败即不派发。未知意图先核实实况，不能确认时保持待处理。原标记仅补偿旧数据和失败诊断。 |
| T5 · P1：退出与资源写入未对齐 | DASH 的初始 MPD 使用独立 abort，取消之后启动流程缺身份复核；Live 在首次清单解析、在途落库和快速暂停再继续时存在旧执行继续写、旧收尾清新 runtime 的入口；HLS 取消只等当前 drain，不等整个运行退出。后果需按时序注入验证。[offscreen.ts](../../src/offscreen.ts#L1842-L1857) · [offscreen.ts](../../src/offscreen.ts#L1982-L2044) · [offscreen.ts](../../src/offscreen.ts#L2153-L2221) · [offscreen.ts](../../src/offscreen.ts#L2734-L2766) · [offscreen.ts](../../src/offscreen.ts#L2870-L2952) · [offscreen.ts](../../src/offscreen.ts#L1328-L1445) | 每任务登记运行代次，清单/分片回调和收尾检查身份；暂停/停止/取消撤销旧代次并等待必要写入或清理；Direct 对实际原生取消结果做核对。 |
| T6 · P2：文件阶段无主、缓存残留 | DASH/Live 恢复保留旧 `merging/saving`，列表和删除逻辑仍把它当成运行中；成功删除未全面清理 `dashMerged`、`liveMerged`、`liveMergedAudio` 等缓存。[offscreen.ts](../../src/offscreen.ts#L3275-L3290) · [offscreen.ts](../../src/offscreen.ts#L3798-L3832) · [offscreen.ts](../../src/offscreen.ts#L3917-L3971) · [taskHistory.ts](../../src/services/taskHistory.ts#L24-L53) | 有证据才承认 Chrome 保存成功，否则归为可重试中断；删除成功后集中撤掉相应缓存，事务失败不删内存。 |
| T7 · P2：恢复输入和存储细节 | DASH 原轨不存在时选择会回落，分片复用未核对 Range；IDB `versionchange` 关闭连接却不重置连接缓存，HLS 初次扫描异常可阻断后续协议恢复。另有 Direct 继续意图及关页后 `queued` 残留问题。[dashSelection.ts](../../src/services/dashSelection.ts#L61-L79) · [offscreen.ts](../../src/offscreen.ts#L3657-L3760) · [hlsStorage.ts](../../src/services/hlsStorage.ts#L80-L108) · [background.ts](../../src/background.ts#L1006-L1115) · [background.ts](../../src/background.ts#L1743-L1783) · [background.ts](../../src/background.ts#L3580-L3634) | 不静默换选定轨道；按轨道与 Range 确认可复用；失效连接缓存并分类报告恢复失败；保留明确的继续意图，先明确关页产品规则再写终态。 |

## 隔离标记专项核对

- `mark/clear` 已按模块内队列串行；标记已有 `updatedAt`，不是独立创建时间或生命周期版本。无需再为这个 Map 引入新的全局锁。[startFailureIsolation.ts](../../src/services/startFailureIsolation.ts#L14-L19) · [startFailureIsolation.ts](../../src/services/startFailureIsolation.ts#L62-L98)
- 补写失败态、终态落库和历史删除路径都存在清理分支；部分清理错误被忽略，不能保证每次清除。同 ID 重试没有代次保护。恢复重试成功后应提交明确状态，再按同代次清理；不得仅凭超时删除标记。[background.ts](../../src/background.ts#L814-L859) · [background.ts](../../src/background.ts#L1289-L1384) · [background.ts](../../src/background.ts#L2847-L2905)
- storage 不可读时保持禁止自动重新入队，增加可诊断的受阻状态。手动恢复应先重读记录和标记、核查活跃执行者，再显式开启新轮次，而不是绕过保护。

## 职责归位与发行观察

重复最多的是 Background 中按协议编排的派发/失败/快照处理，以及 Offscreen 的运行清理。先提取共享规则并保持四种引擎的专用流程、分片落库和输出格式不动。当前提交的 [manifest.json](../../manifest.json#L1-L14) 与 [package.json](../../package.json#L1-L13) 都是 `0.2.6.1`，而 [CHANGELOG.md](../../CHANGELOG.md#L1-L14) 有更晚的开发阶段记录；这不能证明默认分支或正式发布包的版本，发布时单独核对标签、产物与文档。
