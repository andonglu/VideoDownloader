# 下载任务生命周期：现状与边界

基线：`2bbe105`（默认分支 `main` 同为此提交；历史审查基线 `4e39902`）。这是现有行为，不是拟定后的状态机。调用方向见[现状架构](current-architecture.md)，修订项见[技术债](technical-debt.md)。

## 主状态与控制

| 操作 | Direct | HLS 点播 | DASH | HLS Live |
| --- | --- | --- | --- | --- |
| 创建 / 排队 | `queued`；没有单独的 `created`；首次排队没有 Chrome ID | `queued`，保存 Variant，完整计划在执行端生成 | `queued`，保存音视频 Representation ID | `queued`，保存 Variant |
| 开始 | 获槽且绑定 Chrome ID 后 `downloading` | 获槽、解析计划并持久化后执行，主状态 `downloading` | 获槽、解析 MPD 和轨道后执行，主状态 `downloading` | `starting` → `observing` / `recording`；后两者可随清单和可录分片变化 |
| 暂停 | 正在下载时由 Chrome pause；首次排队不可暂停 | 未派发可在 B 持久化 `paused`；运行时由 O 中止并保留分片 | 未派发可在 B 持久化 `paused`；运行时由 O 中止并保留分片 | 未派发可在 B 暂停；运行时停轮询并保留已录片 |
| 继续 | 已暂停任务重新申请槽，使用原 Chrome ID。满槽会记录 `queued`，但重启后原生 paused 可覆盖这一意图 | `paused` / `failed` 可继续；优先补缺片，未启动或无进度可重新启动；满槽时旧快照可仍是 `paused` / `failed` | `paused` / `failed` 可继续；必要时重建计划并用已存分片 | `paused` 可继续，重新准入，保留直播分片索引 |
| 失败 / 成功 | Chrome `interrupted` 映射为 `failed` 或 `canceled`；`complete` → `completed` | 分片成功 → `completed`；失败 → `failed`；合并/保存独立 | 所选轨道收齐 → `completed`，随后自动合并/保存；失败 → `failed` | 失败 → `failed`；手动停止或 ENDLIST → `stopped`，正常停止后尝试产出；列表把 `stopped` 投影成 `completed` |
| 取消 / 停止 | 请求 Chrome cancel 后更新 `canceled`；即使 API 抛错也可能写成 `canceled` | 未派发取消保存 `canceled`；运行中取消广播后异步删记录和分片，取消历史不一定存留 | 已派发取消中止运行、尝试清片、保留 `canceled`；删片错误可能被吞掉 | `stop` 不等于取消，保留已录制内容；未派发停止不产生录制 |
| 删除 | 终态历史移除扩展记录及索引，不删文件 | 终态且无活跃文件操作；先事务删记录和分片，成功才清运行态和缓存 | 同前；成功删除后仍有缓存清理缺口 | 同前；成功删除后仍有视频/音轨缓存清理缺口 |

状态定义见 [task.ts](../../src/types/task.ts#L31-L45)、[download.ts](../../src/types/download.ts#L7-L24)、[dash.ts](../../src/types/dash.ts)、[live.ts](../../src/types/live.ts#L15-L24)。控制路径见 [background.ts](../../src/background.ts#L1927-L2028)、[background.ts](../../src/background.ts#L2208-L2338)、[background.ts](../../src/background.ts#L2428-L2532)、[background.ts](../../src/background.ts#L2612-L2748)、[offscreen.ts](../../src/offscreen.ts#L1328-L1445)、[offscreen.ts](../../src/offscreen.ts#L2153-L2221)、[offscreen.ts](../../src/offscreen.ts#L3124-L3188)。

**文件阶段与主状态正交。** 合并为 `merging → merged / failed`，导出为 `saving → saved / failed`，HLS/Live 可有独立音轨导出。正在合并/保存优先显示在列表，且历史删除受限；主下载结束已可释放任务槽。恢复后没有对应执行者的 `merging` / `saving` 不能假定会自行结束。[task.ts](../../src/types/task.ts#L174-L238) · [taskHistory.ts](../../src/services/taskHistory.ts#L12-L53) · [background.ts](../../src/background.ts#L1121-L1186)

## 初始化和恢复

| 生命周期事件 | 当前行为 | 不能从当前路径推出 |
| --- | --- | --- |
| 仅 Worker 重启 | Background 从 IDB hydrate，并异步请求仍存活的 O 同步；Direct 另用 Chrome ID 查实况；部分队列项在同步前就可能派发 | 运行中的 O 任务已经占回正确槽位；实况快照不会与持久化状态冲突 |
| O 冷启动 / 整浏览器关闭后重启 | HLS/DASH 根据 IDB 实际分片校正；原 `downloading` 通常恢复为 `paused`，待用户继续。Live 非暂停活跃记录冷启动可直接续录；`paused` 不自动继续。Direct 仍以 Chrome 状态为准。`queued` 未隔离项可重入队 | Live 自动续录经过统一准入；所有协议控制都等同一个恢复屏障；恢复一定没有重复请求 |
| 关闭来源 Tab | 运行中的 Live 保持运行。HLS 活跃任务尝试暂停；部分未派发协议项从队列/Map 移除，但 IDB 可能仍是 `queued` | 关页动作已持久化、以后不会再入队 |
| 派发失败且 IndexedDB 写失败 | 尝试写入 `chrome.storage.local` 标记。恢复命中标记时尝试补写 `failed`，成功后尽力清标记；读标记异常则禁止自动重新入队，不能视作空表 | 写失败前后之间没有退出窗口；恢复入口以后必然重新执行；隔离标记必然清除 |

参考：[background.ts](../../src/background.ts#L814-L859) · [background.ts](../../src/background.ts#L1006-L1115) · [background.ts](../../src/background.ts#L1743-L1783) · [background.ts](../../src/background.ts#L3580-L3634) · [hlsRecovery.ts](../../src/services/hlsRecovery.ts#L250-L273) · [offscreen.ts](../../src/offscreen.ts#L3266-L3348) · [offscreen.ts](../../src/offscreen.ts#L3798-L3832) · [offscreen.ts](../../src/offscreen.ts#L3979-L4193)。

## V0.3.4 应锁定的不变量

1. **准入和所有权**：先确认已运行者并登记槽位，再提升等待任务。重复继续只能承认一个有效执行轮次；恢复时已超额只阻止新派发，不把真实运行者改成等待。
2. **可靠提交**：命令投递不等于接受；拒绝或缺少回执归还槽位。`queued` 只代表明确允许派发的等待意图，不能兼任“已启动但结果未知”。
3. **旧写入失效**：上一轮不能覆盖新轮开始、暂停、终态或删除。涉及持久化的异步回调要按当前执行代次验收；停止/取消结果要与执行退出、必要写入或清理一致。
4. **重启保留语义**：暂停不自动恢复，未确认安全的启动不重发；允许继续的任务用已提交分片恢复，文件阶段的中断不得永久阻塞重试和删除。

协议状态仍各自保留；不要求为了统一流程增加四个都用不到的状态，也不把 Live 的 `stopped` 和取消、删除混成同一语义。
