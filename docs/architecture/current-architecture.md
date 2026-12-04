# VideoDownloader：现状架构

审查与实测基线：`2bbe105990a46e29703d6881353ccbb44652839e`（默认分支 `main` 同为此提交；历史审查基线为 `4e399026bc77be37e440c8772868643094899ffd`）。范围是本地仓库的任务执行链路，不限于该提交的差异；V0.3.4-0 已按该提交在干净环境重跑单测与真实浏览器验收，结论见[版本实证](../review/v034-current-architecture.md)。本文描述现状；见[状态与恢复](task-lifecycle.md)、[技术债](technical-debt.md)及[最小改造路线](../roadmap/v0.3.4.md)。

## 组件边界与消息方向

```text
Popup ── 创建 / 控制 / GET_ALL_UNIFIED_TASKS ──▶ Background (MV3 Worker)
Popup ◀── Direct 状态及删除通知 ──────────────── Background
Popup / Background ◀── 协议任务快照 ────────── Offscreen
Background ── PING / START / RESUME / PAUSE / CANCEL / STOP 等 ──▶ Offscreen
Background ── download / pause / resume / cancel / search ──▶ Chrome Downloads
Background ◀── onChanged ─────────────────────────────────── Chrome Downloads
Offscreen ── 保存 Blob URL 请求 ──▶ Background ── download ──▶ Chrome Downloads
```

- **资源发现与 UI**：Popup 使用资源列表及协议预览选 Variant 或 Representation，提交任务；既拉取统一列表，也直接消费部分 Offscreen 广播。统一任务是判别联合的**只读展示模型**，不是四协议共用的持久化状态机。[App.tsx](../../src/App.tsx#L283-L301) · [App.tsx](../../src/App.tsx#L534-L659) · [task.ts](../../src/types/task.ts#L1-L85)
- **Background**：接收用户命令，维护任务快照、来源 Tab 索引、已派发等辅助集合，负责准入/派发、原生下载和历史删除。点播池由 Direct/HLS/DASH 共用，直播单独成池，默认各 2 槽；排队按优先级、入队时间和 ID 排序。队列是 Worker 内存状态，分片并发及合并/导出不等于任务槽位。[taskQueue.ts](../../src/services/taskQueue.ts#L9-L85) · [taskQueue.ts](../../src/services/taskQueue.ts#L134-L216) · [background.ts](../../src/background.ts#L1169-L1186)
- **Offscreen**：持有 HLS/DASH/Live 的运行对象、取消控制器、分片与产物缓存。Background 按需创建并 `PING`；`PING` 只证明监听已就绪，不等价于恢复完成或任务已接管。不同协议另有恢复入口，`OFFSCREEN_SYNC_TASKS` 回播 HLS/DASH，未覆盖 Live。[background.ts](../../src/background.ts#L701-L765) · [offscreen.ts](../../src/offscreen.ts#L3979-L4028)

## 四种任务的完整路径

| 协议 | 创建、执行与状态回流 | 文件输出 |
| --- | --- | --- |
| Direct | Popup `DOWNLOAD_VIDEO` → Background 建扩展 ID、写 `queued`、申请点播槽 → `chrome.downloads.download` → 绑定 `chromeDownloadId` → `onChanged`/`search` 更新镜像、IDB 和 UI。暂停/继续/取消由 Background 调用 Chrome，续传沿用原生 ID。[background.ts](../../src/background.ts#L1635-L1721) · [background.ts](../../src/background.ts#L1880-L2055) | 由 Chrome 落盘，重名用 `uniquify`；不进入 Offscreen，不保存分片。 |
| HLS 点播 | Popup `START_HLS_DOWNLOAD` 携带 Variant → Background 写排队记录、派发 `OFFSCREEN_START_TASK` / `OFFSCREEN_RESUME_TASK` → Offscreen 解析媒体计划与独立音轨，写摘要后下载、批写分片并广播。恢复计划完整时继续只补缺片。[background.ts](../../src/background.ts#L2058-L2124) · [background.ts](../../src/background.ts#L1411-L1430) · [offscreen.ts](../../src/offscreen.ts#L1133-L1227) | 下载完不代表文件已保存。手动合并触发自动导出；校验 init/序号，TS 顺序拼接，双轨 fMP4 可复用成 MP4，未复用音轨可单独导出。[hlsMerger.ts](../../src/services/hlsMerger.ts#L146-L245) · [offscreen.ts](../../src/offscreen.ts#L1458-L1503) |
| DASH | Popup `GET_DASH_MANIFEST` 预览，`START_DASH_DOWNLOAD` 提交音视频 Representation ID → Background 持久化并申请点播槽 → Offscreen 重读 MPD，分别下载计划内音视频的 init/media 并写入 IDB，广播进度；续传重建计划并复用已存分片。现有解析面向静态单 Period，不是动态 MPD。[App.tsx](../../src/App.tsx#L725-L746) · [dashParser.ts](../../src/services/dashParser.ts#L1142-L1182) · [offscreen.ts](../../src/offscreen.ts#L1982-L2082) · [offscreen.ts](../../src/offscreen.ts#L3657-L3760) | 所选下载轨道成功后自动合并/导出。双轨复用为 MP4；不会把音轨下载失败当作双轨成功。[dashMerge.ts](../../src/services/dashMerge.ts#L166-L194) |
| HLS Live | Popup `START_LIVE_RECORDING` 携带 Variant → Background 写排队记录并申请独立录制槽 → Offscreen 解析直播清单、轮询滑窗、抓取分片并维护轨道索引；暂停、继续与停止由 Offscreen 执行，快照回流。运行中的录制不会仅因来源 Tab 被关而停止。[App.tsx](../../src/App.tsx#L815-L852) · [background.ts](../../src/background.ts#L2131-L2198) · [offscreen.ts](../../src/offscreen.ts#L2825-L2952) · [background.ts](../../src/background.ts#L3580-L3599) | 人工停止或 ENDLIST 后尝试合并导出，保留已录制分片；主文件未复用独立音轨时另存音轨。[offscreen.ts](../../src/offscreen.ts#L3584-L3615) |

协议产物以 Blob URL 交给 Background 提交 Chrome 下载，按完成、中断或超时回执，由 Offscreen 在 `finally` 回收 URL。撤销 URL 不等于清掉 Map 持有的 Blob。历史删除处理扩展记录及分片，不删除已经落盘的用户文件。[background.ts](../../src/background.ts#L3335-L3360) · [offscreen.ts](../../src/offscreen.ts#L1652-L1673) · [background.ts](../../src/background.ts#L2847-L2905)

## 存储与一致性边界

| 数据 | 位置与所有权 | 不保证的事 |
| --- | --- | --- |
| 主记录与分片 | v5 IndexedDB：`tasks` / `dashTasks` / `liveTasks` / `directTasks` 独立；`segments` 共用，主键含任务 ID、分片种类、序号。Background 通常提交排队和原生下载镜像，Offscreen 写运行摘要与分片。[hlsStorage.ts](../../src/services/hlsStorage.ts#L37-L108) | 不是单写入者；跨上下文更新、分片批次与终态摘要并不是一个原子事务。 |
| 启动失败补偿 | `chrome.storage.local` 的 `vdStartFailureIsolation`，用于派发失败且 IDB `failed` 未写入；不是任务库。记录包含 ID、原因、可选引擎和更新时间。[startFailureIsolation.ts](../../src/services/startFailureIsolation.ts#L9-L19) · [background.ts](../../src/background.ts#L1289-L1384) | 不保证跨 IDB 原子性；也没有执行代次。 |
| 内存状态 | Background 是准入与快照，Offscreen 是协议执行内存，Popup 是视图；原生 Direct 实况由 Chrome Downloads 提供。 | Worker 清空队列不代表执行者消失。列表读也可能触发恢复/派发，不能视为纯查询。[background.ts](../../src/background.ts#L1006-L1115) · [background.ts](../../src/background.ts#L3414-L3459) |

保留现有协议解析器、合并器、分池队列与四个 store。优先消除重复的**派发回执判断、快照合并、恢复准入和运行清理**，而不是把协议运行细节或 UI 文案强行合并。
