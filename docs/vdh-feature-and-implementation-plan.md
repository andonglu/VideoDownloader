# VideoDownloadHelper 功能与实现方案

> 本文是 StreamSnag（仓库 VideoDownloader）对标 Video DownloadHelper（下称 VDH）的产品基准文档，用于指导后续功能开发、界面改版与上架准备。
> 读者：产品、前端、媒体、测试发布四个角色。本文只做产品与方案设计，不含代码改动。

| 项目 | 内容 |
| --- | --- |
| 文档版本 | v1.1（2026-12-14 记录 MP3 与 Firefox 两项决策） |
| 编写日期 | 2026-12-14 |
| 代码基线 | 仓库 `main`，提交 `c1adc4b`（package/manifest 版本 `0.6.0`） |
| 对标对象 | VDH 10.7.9.2（Edge 商店更新于 2026-11-25，31 种语言，Edge 端 150 万+ 用户） |
| 相关文档 | [阶段 1 实施任务书](./phase1-implementation-task-book.md)、[VDH 对标速记](./vdh-benchmark-analysis.md)、[现状架构](./architecture/current-architecture.md)、[任务生命周期](./architecture/task-lifecycle.md)、[技术债](./architecture/technical-debt.md) |

## 0. 阅读约定

全文按「事实 / 推断」区分信息强度，表格中以「证据」列标注：

| 标记 | 含义 |
| --- | --- |
| **A** | 已确认事实：本仓库源码可查，或 VDH 官方商店页 / 官方文档原文 |
| **B** | 外部二手资料：第三方评测、社区讨论、功能聚合站；方向可信，细节可能滞后 |
| **C** | 推断：由已知行为或通行实现推导，需实测或与 VDH 对照验证后才能写进验收 |

**范围边界**：不绕过 DRM / CENC 商业加密与站点访问控制；不做转码（仅 TS→MP4 无损转封装与 fMP4 复用）。音频能力已拍板为「只导出源音轨（`.m4a` / `.aac` / 源容器），不转 MP3」，见 §8 决策 D1；`manifest.json` 权限清单与 `e2e/` 基线产物是回归红线，变更需测试发布角色评审。本文凡涉及这三条的建议，均单列「需评审」标签。

---

## 1. 结论摘要

1. **发现层已基本追平 VDH。** 清单 URL 特征识别（`hls` / `m3u8` / `mpd` / `/api/playlist/master/`）、主清单归并、无 `ENDLIST` 时长加总、PDT 十分钟直播判定、标题与缩略图补全均已落地（见 [networkMediaDetection.ts](../src/services/networkMediaDetection.ts)、[detector.ts](../src/services/detector.ts)、[vdh-benchmark-analysis.md](./vdh-benchmark-analysis.md) §4.1–4.3）。**A**
2. **协议能力在部分维度超过 VDH 的公开描述。** 本仓库已支持 HLS 点播（TS/fMP4、独立音轨、AES-128、SAMPLE-AES-CTR/cenc）、静态 DASH（SegmentTemplate/List/SegmentBase+SIDX）、HLS 直播录制（滑窗、暂停续录、自动分卷）、MSE 无清单 fMP4 分片探测与音视频复用、TS→MP4 流式转封装、逐字节完整性对账；VDH 公开描述只到「1000+ 站点、HLS/DASH/MPD、直播、MP4/MKV/WebM 转换、MP3 音频提取」。**A**（本仓库）／**A**（VDH 商店描述）
3. **真正差距在「产品化」而不是「协议」。** 批量下载、跨标签页媒体总览、按域名命名规则、自定义下载目录、并发数设置、任务侧栏、仅音频下载、界面多语言，这些 VDH 的日常使用功能在本仓库基本缺失。**A**（本仓库源码）
4. **最大架构风险是 Firefox。** 仓库当前是 Chrome/Edge MV3 单链路，核心媒体处理依赖 `chrome.offscreen`；Firefox 无对应 API，需要运行时抽象，属于独立里程碑而非顺带适配。**C**（需技术预研确认）
5. **商业形态与 VDH 不同。** 本仓库已是 free/member/premium 三档 + Cloudflare Workers/D1 授权服务（[license.ts](../src/services/license.ts)、[backend/src/index.ts](../backend/src/index.ts)），门控点是直播录制、TS→MP4、自动分卷与并发数，**不是** VDH 的「免费层限次数/等待」。这条差异化应保留。**A**

---

## 2. VideoDownloadHelper 功能全貌

### 2.1 定位与规模

| 维度 | 内容 | 证据 |
| --- | --- | --- |
| 开发商 | Aclap（downloadhelper.net） | A |
| 形态 | Chrome / Edge / Firefox 浏览器扩展（MV3），v10 起不再需要本地 CoApp | A（商店）/B（CoApp 退役） |
| 规模 | 1000+ 站点、31 种语言、Edge 商店 150 万+ 用户 | A |
| 卖点 | 自动检测、直播录制、高清与格式转换（MP4/MKV/WebM）、音频提取为 MP3 | A |
| 收费 | 免费层有次数/时长限制，转换与合并历史上属付费升级项 | B |

> 口径提醒：Edge 商店部分语言版本的描述写有「支持下载 YouTube 视频」，与「商店版因政策不支持 YouTube」的历史资料冲突。**这类站点级承诺不进入我们的对标依据**——本仓库不做站点特例规则，也不绕过访问控制。**B/C**

### 2.2 媒体检测范围（发现层）

| 能力 | VDH 表现 | 证据 |
| --- | --- | --- |
| 网络监听 | `webRequest` 为正式权限，安装即监听 | A（历史对照结论）/B（商店权限） |
| 清单识别 | `Content-Type` 含 `mpegurl`，或 URL 任意位置含 `hls`/`m3u8`，或 `/api/playlist/master/` 类路径 | A（本项目对照实测记录） |
| 二次确认 | URL 命中只是候选，仍需拉取并解析清单内容 | C |
| 分片排除 | `.ts` / `.m4s` 不单独成条 | A（行为观察） |
| 页面元素扫描 | 读取页面 `video` 元素与页面元数据补全标题、封面 | C |
| 深度检测 | 提供「Analyze page」对当前页做额外检测 | B |
| 兜底录制 | 遇到不支持的流媒体技术时，退化为屏幕录制生成文件 | B |
| 工具栏提示 | 检测到可下载媒体时图标高亮 / 计数 | B |

### 2.3 支持的格式与协议

| 类别 | VDH 公开能力 | 证据 |
| --- | --- | --- |
| HTTP 直链 | MP4 / WebM 等常规媒体文件 | A |
| HLS | `.m3u8` 主清单 + 子清单，点播与直播 | A |
| DASH | `.mpd` / MPD 清单 | A |
| 直播 | 支持直播流录制（商店描述） | A |
| 音频 | 从视频中提取音频为 MP3 | A |
| 输出转换 | MP4 / MKV / WebM 等「偏好格式」 | A |
| 图片 | 图片画廊下载 | B（功能聚合页，可能为旧版） |
| 加密内容 | 同类产品与商店政策的通行边界是「受保护内容不支持」；本项目按此执行，仅处理清单内可直接取得密钥的常见加密 | C |

**关键判断**：VDH 的转换能力（含 MP3）依赖音频重编码，属于「转码」。本仓库红线是只做无损转封装，**不能照搬**，详见 §5.6 与 §5.12。

### 2.4 下载与任务管理

| 能力 | VDH 表现 | 证据 |
| --- | --- | --- |
| 任务粒度 | 一条视频一个任务，清晰度作为任务选项 | A（弹窗行为） |
| 暂停 / 恢复 | 支持 | A |
| 并发控制 | 设置中可配置最大并发下载数 | B |
| 批量 | 可一次发起多个已检测媒体（历史版本支持多选） | C |
| 粘贴 URL 下载 | 可复制/粘贴地址直接发起 | B |
| 任务追踪 | 侧栏（sidebar / side panel）展示进行中与已完成 | B |
| 已下载条目 | 可 Pin、可直接播放 | B |
| 历史与清理 | 一键清空列表、按状态排序、隐藏已下载 | B |
| 文件名 | 下载前可编辑文件名、选择目标目录 | B |
| 命名规则 | Smart Naming：按域名配置命名来源（原始文件名 / 页面标题 / 页面文本 / 模糊名）；v10.1 起有独立下载目录与按站点命名 | B |
| 过滤 | 域名黑名单、低质量条目开关、细粒度过滤 | B |
| 音轨偏好 | v10.5 增加首选音频与字幕语言 | B |

### 2.5 转封装 / 转换能力

| 阶段 | VDH 做法 | 对本项目的含义 | 证据 |
| --- | --- | --- | --- |
| v10 之前 | 依赖本地 CoApp 调 ffmpeg 完成合并、格式转换、调系统播放器 | 浏览器内做不了重编码 | B |
| v10 起 | 合并/转换收回扩展内部（WASM 或等价方案），CoApp 退役 | 「浏览器内合并」已被验证可行；但**转换**仍是重编码 | B |
| 商业 | 合并/转换属付费升级项 | 与本仓库 member/premium 门控思路一致 | B |

### 2.6 界面与交互特色

| 界面元素 | 特征 | 证据 |
| --- | --- | --- |
| 工具栏图标 | 有可下载媒体时高亮并显示数量 | B |
| 弹窗条目 | 缩略图 + 标题 + 时长角标 + 清晰度/格式下拉 + 下载按钮，一条视频一条 | A |
| 直播标识 | 直播条目显示 LIVE 角标，普通条目显示时长角标 | A |
| 列表紧凑 | 主清单归并后同一视频的多个清晰度不重复成条 | A |
| 任务侧栏 | 与弹窗分离的常驻任务视图 | B |
| 设置分层 | 检测行为、视频质量、命名、目录、并发、黑名单、视图选项 | B |
| 可定制 | 「高度可定制的界面」 | B |
| 多语言 | 31 种语言 | A |

### 2.7 商业化与免费层

- 免费层限制形如「等待 2 小时只能下载 1 个」；转换、合并、部分高质量下载为付费项。**B**
- 付费信息涉及金融与支付数据（商店隐私声明披露）。**A**
- **不建议照搬**：限次等待 + 功能墙会显著伤害口碑；本仓库已选择「按能力分档」而不是「按数量限流」。

### 2.8 不借鉴 / 需规避

| 项 | 原因 |
| --- | --- |
| 站点级写死规则、绕过访问控制 | 与仓库边界冲突，维护成本高、风险大 |
| DRM / CENC 商业密钥体系（Widevine、PlayReady、FairPlay） | 明确不做 |
| 重编码（MP3、MKV 等格式转换） | 与「不转码」红线冲突，需产品决策后才能立项 |
| 免费层等待/限次 | 与既有三档能力门控冲突 |
| 屏幕录制兜底（近期） | 权限与体验成本高，且录屏质量低于流式下载；列为 P3 观察项 |

---

## 3. 本仓库现有能力与实现映射

> 本节全部为 **A（源码事实）**，行号对应基线 `c1adc4b`；若后续重构导致行号漂移，以文件与小节标题为准。

### 3.1 架构总览

```text
Popup (App.tsx / VideoCard.tsx)
  ├─ 创建 / 控制 / GET_ALL_UNIFIED_TASKS / GET_TAB_MEDIA ─▶ Background (MV3 Service Worker)
  ├─ GET_HLS_PLAYLIST / GET_DASH_MANIFEST / GET_VIDEO_SIZE ─▶ Background（拉取并缓存清单）
  └─ 直接消费部分 Offscreen 广播（HLS/DASH/Live 进度）◀───────── Offscreen

Content Script (content.ts, all_frames)
  ├─ 3s 轮询 + MutationObserver + PerformanceObserver + Shadow DOM 扫描
  ├─ HLS 候选上报 (HLS_DETECTED) / 全量快照 (VIDEOS_UPDATED)
  └─ REPORT_EXISTING_MEDIA（开启网络识别后的 Performance 历史补扫）

Background
  ├─ tabMedia: Map<tabId, {frames, reports, network}>  ← 按帧聚合、去重、归并
  ├─ 工具栏角标、域名黑名单、下载任务统一查询、批量清理
  ├─ TaskQueue（点播池 / 直播池）/ Direct 原生下载调度 / 导出对账
  └─ License（free/member/premium）+ 会员门控 + 懒复核

Offscreen（媒体运行时，无 UI）
  ├─ HLS 点播运行时：解析 → 选轨 → 分片下载 → IDB 落库 → 合并 → 导出
  ├─ DASH 运行时：MPD 重读 → 双轨下载 → 合并/复用 → 导出
  ├─ Live 运行时：滑窗轮询 → 分片抓取 → 轨道索引 → 分卷/停止 → 导出
  └─ OPFS 暂存 + 流式写入（streamFileWriter.ts）

存储
  ├─ IndexedDB v5：tasks / dashTasks / liveTasks / directTasks / segments
  ├─ chrome.storage.local：设置、偏好、黑名单、许可证、启动失败隔离标记
  └─ chrome.storage.session：网络识别会话目标

后端（独立，不参与扩展构建）
  └─ Cloudflare Workers + D1：/v1/activate、/v1/verify、/v1/admin/{issue,revoke,renew,list}
```

### 3.2 模块与能力映射表

| 目录 / 文件 | 职责 | 已实现能力（要点） | 缺口 / 备注 |
| --- | --- | --- | --- |
| [manifest.json](../manifest.json) | MV3 清单 | 7 项权限（`activeTab`、`downloads`、`tabs`、`offscreen`、`storage`、`webNavigation`、`declarativeNetRequest`）+ 可选 `webRequest`；host 权限 `http(s)://*/*`；popup + content scripts（`all_frames`） | 无 `sidePanel`、`contextMenus`、`commands`、`i18n` 资源；无 Firefox 变体 |
| [background.ts](../src/background.ts) | Service Worker 编排 | 帧级聚合与去重、主清单归并、角标、重新扫描、历史补扫调度、黑名单过滤、四引擎准入与派发、Direct 原生下载、暂停/继续/取消/删除、导出回执对账、批量清理、许可证状态机 | 单文件 5478 行，协议编排与共享规则混排（见技术债 T1–T5） |
| [content.ts](../src/content.ts) | 页面检测 | 3 s 轮询、300 ms 去抖、MutationObserver（含 Shadow DOM）、PerformanceObserver、SPA 路由重置、HLS 候选上报、`REPORT_EXISTING_MEDIA` 历史补扫、每 3 s 兜底扫描 | 无页面悬浮 UI；仅顶层帧响应 `QUERY_VIDEOS` |
| [detector.ts](../src/services/detector.ts) | 资源归一 | URL 归一化（去 fragment）、后缀与清单特征双判、同 URL 合并（来源并集、大小可信度择优）、`ld+json` 标题、`poster`/`data-thumb`/`og:image` 封面、页面级封面兜底 | 依赖 `document`，只能在 content 环境运行 |
| [networkMediaDetection.ts](../src/services/networkMediaDetection.ts) | 可选网络监听 | `webRequest` 响应分类（HLS/DASH/FLV/MSE）、`manifestLikeKindFromUrl`、帧归属与祖先链校验、会话持久化与失效原因、重定向防重入 | 需用户授权；仅覆盖开启后的请求（历史靠补扫） |
| [offscreen.ts](../src/offscreen.ts) | 媒体运行时 | HLS/DASH/Live 全流程、取消控制器、分片批写与释放、合并、导出、TS 预算与取消、OPFS 暂存、恢复重建 | 5970 行；文件阶段状态与运行状态混在同一快照（技术债 T6） |
| [App.tsx](../src/App.tsx) | 弹窗容器 | 当前标签页媒体流、卡片与任务列表双视图、设置面板、会员面板、直播分卷设置、扫描/刷新、语言切换、批量清理确认 | 无多选批量下载；无跨标签页媒体视图；无命名规则/目录/并发设置 |
| [VideoCard.tsx](../src/components/VideoCard.tsx) | 卡片 | 缩略图 + LIVE/时长角标、标题、大小/时长/「可能是预览」/「已下载」、✎ 文件名、格式与清晰度下拉、下载/录制按钮、技术详情折叠、四类任务状态与操作 | 格式下拉目前只有一个选项（直链/MSE 为原生格式）；无「仅音频」选项 |
| [VideoList.tsx](../src/components/VideoList.tsx) | 列表与空态 | 类型分组排序、预览降权、空态引导开启网络识别、任务与卡片关联 | 无多选、无按状态筛选 |
| [types/video.ts](../src/types/video.ts) | 资源模型 | `kind: file/hls/dash/mse/unknown`、`format: flv`、`mseTrack`/`codecs`、`sizeStatus`、`previewSuspect`、`thumbnailUrl` | 无「音频」「字幕」独立类型 |
| [types/task.ts](../src/types/task.ts) | 统一任务视图 | 四引擎判别联合、只读阶段映射、进度视图、字节合并 | 不是持久化状态机（设计如此） |
| [hlsParser.ts](../src/services/hlsParser.ts) / [hlsSelection.ts](../src/services/hlsSelection.ts) | HLS 解析与选轨 | Master/Media 解析、`EXT-X-MEDIA` 音轨、`EXT-X-MAP` BYTERANGE（含隐式偏移限定）、`EXT-X-KEY`/`SESSION-KEY`、`DISCONTINUITY`、`GAP`、`PROGRAM-DATE-TIME`、`ENDLIST`、`PLAYLIST-TYPE` | 不处理 `EXT-X-DEFINE` 变量替换等高级特性 |
| [hlsDownloader.ts](../src/services/hlsDownloader.ts) / [hlsStorage.ts](../src/services/hlsStorage.ts) | 分片下载与落库 | 并发 4、重试、20 s 超时、暂停中断、批量写 IDB 后释放 Blob、严格 Range 读取 | 分片级并发固定，未暴露设置 |
| [hlsDecrypt.ts](../src/services/hlsDecrypt.ts) / [cencDecrypt.ts](../src/services/cencDecrypt.ts) | 解密 | AES-128-CBC/PKCS7；CENC `cenc`（AES-CTR）fMP4，`senc` 内嵌 IV 8/16 字节 | 明确不支持 `cbcs`、constant IV、`saiz/saio`；失败即报错不产出损坏文件 |
| [hlsMerger.ts](../src/services/hlsMerger.ts) / [mp4Remux.ts](../src/services/mp4Remux.ts) / [mp4StreamRemux.ts](../src/services/mp4StreamRemux.ts) / [tsTransmux.ts](../src/services/tsTransmux.ts) | 合并与转封装 | TS 顺序拼接、双轨 fMP4 复用为 MP4、TS→MP4 无损转封装（流式）、预算与取消（默认 64/512/1024 MiB，上限 128/2048/2048） | 不做重编码；TS→MP4 要求无独立音轨、无断点、编码受支持 |
| [hlsLive.ts](../src/services/hlsLive.ts) / [hlsLiveSegments.ts](../src/services/hlsLiveSegments.ts) / [liveVolumes.ts](../src/services/liveVolumes.ts) | 直播 | 滑窗状态机、直播/点播分类、暂停/继续/停止、去重枚举、自动分卷（默认 2048 MiB 或 30 min，范围 64–8192 MiB / 1–180 min） | 独立音轨直播不分卷；离开窗口的分片不可补 |
| [dashParser.ts](../src/services/dashParser.ts) / [dashPlan.ts](../src/services/dashPlan.ts) / [dashSidx.ts](../src/services/dashSidx.ts) / [dashSelection.ts](../src/services/dashSelection.ts) / [dashMerge.ts](../src/services/dashMerge.ts) | DASH | 静态单 Period、fMP4、`BaseURL` 四级继承、SegmentTemplate（含 Timeline、`r=-1`）、SegmentList、单层 SIDX SegmentBase（严格 Range）、音视频双轨、复用导出 | 动态 MPD、多 Period、WebM、CENC 明确拒绝；CENC 仅标记不下载 |
| [mseProbe.ts](../src/services/mseProbe.ts) / [mseManifest.ts](../src/services/mseManifest.ts) / [mseHeaders.ts](../src/services/mseHeaders.ts) / [trackMerge.ts](../src/services/trackMerge.ts) / [fmp4Probe.ts](../src/services/fmp4Probe.ts) | MSE 无清单分片 | 读前 64 KiB 探测轨道/编码/是否加密、定位 sidx、DNR 临时补 `Referer`/`Origin`、视频+音频轨复用为 MP4 | 要求 206 且总长一致；多轨/无 sidx/加密一律拒绝 |
| [taskQueue.ts](../src/services/taskQueue.ts) | 队列 | 点播池（Direct/HLS/DASH 共用，默认 2，按档位 1/2/3）与直播池（默认 2）；按优先级、入队时间、ID 排序；暂停等待项 | 并发数写死在代码（按 license 档位），无用户设置 |
| [taskProgress.ts](../src/services/taskProgress.ts) | 进度 | 8 s 滑动窗口速率、ETA 估算、错误归一化 | — |
| [exportReconcile.ts](../src/services/exportReconcile.ts) | 保存对账 | `saving/unknown/saved/failed` 三态、按文件名与时间窗查 `chrome.downloads.search`、待确认不重存 | — |
| [streamFileWriter.ts](../src/services/streamFileWriter.ts) | 流式落盘 | OPFS 暂存、分块写入、关闭与清理、容量记录 | 暂存占用需用户预留空间 |
| [mediaListPrefs.ts](../src/services/mediaListPrefs.ts) | 列表偏好 | 域名黑名单（精确/子域）、隐藏预览、隐藏已下载 | 无排序偏好、无按状态筛选 |
| [license.ts](../src/services/license.ts) / [types/license.ts](../src/types/license.ts) | 授权纯逻辑 | 三档能力常量、24 h 懒复核、7 天离线宽限、门控文案、并发生效 | 无试用/设备管理 |
| [uiI18n.ts](../src/services/uiI18n.ts) / [uiI18nEn.ts](../src/services/uiI18nEn.ts) | 界面语言 | 中/英双语，中文原文为键，英文缺省回落中文 | 无 `_locales`，不覆盖商店与 manifest 描述 |
| [backend/](../backend) | 授权服务 | `/v1/activate`、`/v1/verify`、admin 签发/吊销/续期/列表；D1 `licenses` 表（tier、expires_at、revoked、last_seen_at） | 无设备指纹/限流细节披露；CORS 白名单在代码内 |
| [e2e/](../e2e) | 浏览器验收 | 46 个 Playwright 脚本：并发隔离、DNR 过渡、TS 预算取消、容量汇总、直播分卷、fMP4 复用、Worker 重启、原地升级等 | 仅 Chromium 系通道（chrome/msedge），无 Firefox |

### 3.3 四类任务链路（摘要）

| 协议 | 创建 → 执行 → 回流 | 产物 | 恢复行为 |
| --- | --- | --- | --- |
| Direct | `DOWNLOAD_VIDEO` → 建扩展任务 + 申请点播槽 → `chrome.downloads.download`（`VideoDownloader/` 前缀，`uniquify`）→ `onChanged`/`search` 回写 | 由浏览器落盘；扩展只留记录 | 按 `chromeDownloadId` 接回；排队项重新申请槽位 |
| HLS 点播 | `START_HLS_DOWNLOAD`（Variant）→ 排队 → Offscreen 解析/选轨/下载/落库 → 手动「合并」→ 自动导出 | TS 或 MP4；独立音轨另存 `.audio.ts` / `.audio.m4a` | 停在「已暂停」，手动继续；复用已存分片与所选 Variant |
| DASH | `GET_DASH_MANIFEST` 预览 → `START_DASH_DOWNLOAD`（视频/音频 Representation）→ 双轨下载 → 自动合并导出 | MP4（可复用双轨）；失败可分别保存 | 同 HLS，恢复所选清晰度与音轨 |
| HLS 直播 | `START_LIVE_RECORDING`（Variant）→ 独立直播池 → 滑窗轮询/抓片/索引 → 停止或 ENDLIST → 合并导出（可选分卷） | 单文件或逐卷 TS/fMP4 | 任务保留；录制中来源标签页关闭不中断 |

### 3.4 已实现能力清单（按域）

**检测与展示**
- 直链（含 FLV）、HLS、DASH、MSE、未知类型五类资源识别；主清单归并（网络候选 + 页面扫描子清单 + `EXT-X-MEDIA` 音轨清单）。
- 时长加总（不要求 `ENDLIST`）；PDT 十分钟直播判定；直播只在展示层判定，与录制状态机解耦。
- 标题优先级：`video[title]/aria-label` → `ld+json` → 页面 `og:title`/`twitter:title`/`itemprop`；文件名剥离站点后缀（B 站、YouTube、抖音等）。
- 封面：`poster` → `[data-thumb]` → `og:image`/`twitter:image` → 占位。
- 预览降权：时长 < 30 s 且不足最长流 1/4 → 组内排尾 + 「可能是预览」角标，不删除。
- 角标计数（上限 99）、重新扫描、历史补扫、黑名单、隐藏预览/已下载、已下载标记、中英切换。

**下载与任务**
- 点播池 + 直播池；排队、暂停、继续、取消、删除、重试、重新合并、重试保存、重新导出、确认保存结果、批量清理已完成记录。
- 速率与 ETA（有总量时）、分片进度、双轨进度、错误归一化文案。
- 保存三态与重启对账；流式保存原始 TS（OPFS 暂存）；直播自动分卷与逐卷对账。

**协议细节**
- HLS：Master/Media、音轨、`BYTERANGE`（含隐式偏移限定）、`DISCONTINUITY`、AES-128、SAMPLE-AES-CTR（cenc）、TS/fMP4。
- DASH：静态单 Period、三种寻址、SIDX Range、双轨。
- MSE：无清单 fMP4 分片探测 + 音视频复用 + DNR 补头。

**工程**
- `npm run verify`（typecheck + vitest + build + dist manifest 校验）；`src` 下 51 个测试文件、约 681 个 `it/test` 用例（静态计数，本轮未运行）；46 个 E2E 脚本；版本五处一致性校验。

### 3.5 本仓库侧的推断项（需实测确认）

| 推断 | 依据 | 验证方式 |
| --- | --- | --- |
| Direct 对 `.mov/.mkv/.ogv` 仅做识别，实际保存由浏览器决定，不保证可播放 | `kindFromUrl` 识别后缀，下载走原生 `chrome.downloads` | 真机下载后 FFprobe 校验容器与编码 |
| 移动端 / Android 版 Chrome 不支持扩展，故不在对标范围 | 平台限制 | 商店与文档确认 |
| Edge 商店与 Chrome 商店对下载类扩展的审核口径可能不同（尤其站点规则与付费） | 行业经验 | 上架前与测试发布角色核对最新政策 |
| 直播分卷在真实长录（> 2 GiB/卷）下表现未验证 | 现有验收使用本地样本 | 真实站点长录 + 容量采样 |

### 3.6 上一轮对标进度（已合入）

| 项 | 状态 | 证据 |
| --- | --- | --- |
| 放宽清单识别（`hls` 片段、非清单 MIME + 清单 URL、confirm 候选） | 已完成 | [networkMediaDetection.ts](../src/services/networkMediaDetection.ts) `manifestLikeKindFromUrl` |
| 主清单归并扩展至页面扫描子清单与音轨清单 | 已完成 | `background.ts` 聚合逻辑 |
| 点播显示修复（未确定 ≠ 直播、EXTINF 无条件加总、PDT 判定） | 已完成 | `classifyPlaylistForDisplay` 相关逻辑 |
| 缩略图补全与页面级兜底 | 已完成 | [detector.ts](../src/services/detector.ts) `pageThumbnail` |
| 空列表 + 流媒体页特征提示开启网络识别 | 已完成 | [VideoList.tsx](../src/components/VideoList.tsx) |
| 历史补扫、自动开启网络识别（会员）、预览降权、meta 标题补全 | 已完成 | [content.ts](../src/content.ts) `REPORT_EXISTING_MEDIA` |
| 角标计数、重新扫描、域名黑名单、视图选项、已下载标记 | 已完成 | [background.ts](../src/background.ts)、[mediaListPrefs.ts](../src/services/mediaListPrefs.ts) |
| Smart Naming、仅音频、并发设置、侧栏、Firefox | 未开始 | 本文 §4、§5 |

---

## 4. 差距分析与优先级

### 4.1 能力矩阵

状态定义：**对齐**＝可用且体验接近；**部分**＝有底层能力但入口/形态不足；**缺失**＝无实现；**领先**＝本仓库独有或更完整。

| # | 能力 | VDH | StreamSnag 现状 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | 直链 MP4/WebM 下载 | 有 | 有（原生下载 + 统一任务） | 对齐 |
| 2 | HLS 点播（TS/fMP4/音轨/加密） | 有 | 有，且含 AES-128 与 cenc | 领先（细节） |
| 3 | 静态 DASH | 有 | 有（三寻址 + 双轨复用） | 对齐 |
| 4 | DASH 直播/动态 MPD | 有（商店称支持直播） | 缺失（明确拒绝） | 缺失 |
| 5 | HLS 直播录制 | 有 | 有，含暂停/续录/自动分卷 | 领先 |
| 6 | MSE 无清单分片 | 常驻监听天然覆盖 | 有探测 + 复用（需手动开启网络识别） | 部分 |
| 7 | 检测默认开启 | 安装即监听 | 可选权限，需手动开启 | 部分（产品取向） |
| 8 | 跨标签页媒体总览 | 有（all tabs） | 缺失（仅当前标签页 + 全局任务） | 缺失 |
| 9 | 批量下载 | 有 | 缺失（只有批量清理） | 缺失 |
| 10 | 并发数设置 | 有 | 部分（按会员档位固定 1/2/3） | 部分 |
| 11 | 暂停/恢复/取消 | 有 | 有（四引擎） | 对齐 |
| 12 | 任务侧栏/独立任务视图 | 有 | 部分（弹窗内「其他下载任务」） | 部分 |
| 13 | 已下载标记 / 隐藏 | 有 | 有 | 对齐 |
| 14 | 黑名单域名 | 有 | 有 | 对齐 |
| 15 | 按域名命名规则 | 有 | 缺失（仅逐条编辑 + 自动推荐） | 缺失 |
| 16 | 自定义下载目录 | 有 | 缺失（固定 `VideoDownloader/`） | 缺失 |
| 17 | 仅下载音频 | 有（MP3） | 部分（HLS/DASH 音轨可单独导出，但无 ROI 入口与转码） | 部分 |
| 18 | 格式转换（MKV/WebM/MP3） | 有 | 缺失（红线：不转码） | 不做 |
| 19 | 屏幕录制兜底 | 有 | 缺失 | 缺失（P3） |
| 20 | 图片画廊下载 | 有 | 缺失 | 不做（超出定位） |
| 21 | 界面多语言 | 31 种 | 中/英 2 种 | 部分 |
| 22 | 工具栏角标 | 有 | 有 | 对齐 |
| 23 | 页面悬浮入口 | 未确认 | 缺失 | 待确认 |
| 24 | 下载完整性校验/对账 | 未公开 | 有（逐字节 SHA-256、保存三态） | 领先 |
| 25 | 三档授权与门控 | 免费层限次 | 能力分档 + 独立授权服务 | 领先（形态不同） |
| 26 | Firefox 支持 | 有 | 缺失 | 缺失（架构级） |

### 4.2 差距性质分类

- **能力缺口（协议/引擎）**：#4 DASH 直播、#6 MSE 覆盖、#26 Firefox。成本高，收益取决于用户场景。
- **体验缺口（日常使用摩擦）**：#8 跨标签页、#9 批量、#10 并发、#12 任务中心、#15 命名、#16 目录、#17 仅音频入口、#21 多语言。成本中低，收益直接。
- **商业缺口**：#25 已在能力分档上领先，但缺少购买链路（现在提示「爱发电店铺链接即将开放」）。
- **合规缺口**：商店素材、隐私政策（授权服务会联网与收集密钥/支付信息）、权限说明。属于上架前置。

### 4.3 优先级评分

价值 1–5（用户覆盖面 × 使用频次），成本 1–5（人日与回归面），优先级 = 价值/成本。

> 评分只用于同类比较。表中「优先级」在评分之外叠加两项修正：**VDH 对标缺口**（用户已在竞品中形成习惯）与**实现依赖顺序**。例如「仅音频」评分不高但属明确对标缺口，仍进 P1；「任务中心」依赖批量与筛选带来的信息量，排在 P2 首位。

| 优先级 | 事项 | 价值 | 成本 | 评分 | 依赖 / 风险 |
| --- | --- | --- | --- | --- | --- |
| P0 | 商店上架合规包（隐私政策、权限说明、截图与文案、版本一致性） | 5 | 2 | 2.5 | 商店政策；无需改代码 |
| P0 | 购买/激活闭环（会员面板支付引导、错误与到期提示） | 4 | 2 | 2.0 | 支付渠道；backend 已有签发能力 |
| P1 | 跨标签页媒体视图（本会话） | 5 | 2 | 2.5 | Worker 重启丢失快照，需明确文案 |
| P1 | 批量下载（多选 + 顺序入队） | 5 | 2 | 2.5 | 队列槽位与部分失败语义 |
| P1 | Smart Naming（按域名命名规则） | 4 | 2 | 2.0 | 复用 `cleanFilenameStem`；需规则编辑器 |
| P1 | 自定义下载子目录 | 4 | 1 | 4.0 | 仅相对 Downloads 子目录 |
| P1 | 并发数设置（在档位上限内） | 3 | 1 | 3.0 | `setVodConcurrency` 已有 |
| P1 | 「仅音频」入口（原格式导出） | 4 | 3 | 1.3 | HLS 需选音轨、DASH 选 audio；不转码 |
| P2 | 任务中心独立页（复用同一 React 入口） | 4 | 2 | 2.0 | 不新增权限 |
| P2 | 列表筛选/排序/搜索 | 3 | 2 | 1.5 | 数据已有 |
| P2 | 页面悬浮入口（可拖拽、默认关闭） | 3 | 3 | 1.0 | 站点 CSS/CSP 冲突 |
| P2 | 界面 4–6 语言（`_locales`） | 3 | 3 | 1.0 | 文案量大；需术语表 |
| P2 | DASH 动态 MPD / 多 Period | 2 | 5 | 0.4 | 解析与录制模型改造 |
| P2 | Firefox 端口 | 3 | 5 | 0.6 | `offscreen` 无替代，需运行时抽象 |
| P3 | 屏幕录制兜底 | 2 | 4 | 0.5 | 新权限、体验差 |
| P3 | 重编码（MP3/MKV） | 3 | 5 | 0.6 | 与红线冲突，需决策 |
| ✗ | 站点写死规则、DRM 绕过、限次等待 | — | — | — | 不做 |

### 4.4 分阶段路线图

> 阶段划分按依赖关系，不设时间承诺；每阶段结束必须产出对应验收记录并更新功能清单。

#### 阶段 0：上架就绪（Chrome / Edge）

| 项 | 交付 | 验收 |
| --- | --- | --- |
| 商店合规 | 隐私政策页、数据收集说明（授权服务）、权限逐条说明、商店文案与截图 | 文案与 [manifest.json](../manifest.json) 权限一一对应；无未声明数据用途 |
| 购买闭环 | 会员面板购买引导、激活/续期/到期提示、离线宽限提示 | 三档激活与降级路径可走通；错误文案可理解 |
| 版本与产物 | `check:dist-manifest` 五处版本一致；发布包不含 sourcemap | `npm run verify` 全绿；产物清单核对通过 |
| 回归 | Chrome / Edge 全量 E2E + 本地媒体回归 | 红线用例（§7.3）全过 |

#### 阶段 1：日常使用体验（对标 VDH 高频功能）

> 工作项、接口契约与验收标准见[阶段 1 实施任务书](./phase1-implementation-task-book.md)。
>
> **发布版本：`0.6.0`**。`package.json` / `manifest.json` 已是 `0.6.0`，而 `CHANGELOG.md` 最新条目为 `0.5.0`，说明 `0.6.0` 尚未发布，阶段 1 即其内容，不跳号；若发现 `0.6.0` 已有 tag / Release / 商店版本，则整体顺延 `0.7.0` 并同步版本号与新增 e2e 脚本命名。

| 顺序 | 项 | 交付物 | 验收要点 |
| --- | --- | --- | --- |
| 1 | 跨标签页媒体视图 | Background `GET_ALL_TAB_MEDIA`（本会话）+ 弹窗标签分组 | 切换标签页可看到他页媒体；Worker 重启后明确提示「已重置」而不是空白 |
| 2 | 批量下载 | 多选状态 + 「下载所选」+ 顺序入队与失败汇总 | 选择 N 条 → 队列不超池上限；部分失败可重试；不产生重复任务 |
| 3 | 命名规则 | `services/namingRules.ts` + 设置面板规则编辑 + 按 hostname 匹配 | 同域名新资源自动套用规则；规则可预览与恢复默认 |
| 4 | 下载目录 | 设置项（相对 Downloads 子目录）+ 全链路 filename 前缀 | 非法字符/空值被清洗；四引擎产物均落在该目录 |
| 5 | 并发设置 | 弹窗设置项，范围受 license 档位上限约束 | 超上限被夹紧并提示；在途任务不受影响，下次准入生效 |
| 6 | 仅音频（已拍板方案 A，见 §8 D1） | 卡片「仅音频（原格式）」开关 + HLS 音轨/DASH audio 选择 + 独立产物；不提供 MP3 转换 | 只下载音轨；输出容器保持源格式（仅音频模式为 `.m4a`/`.audio.ts`/`.aac`，双轨回退仍 `.audio.m4a`/`.audio.ts`），不转码；文案不承诺 `.mp3` |

#### 阶段 2：桌面化与可发现性

| 项 | 交付 | 验收 |
| --- | --- | --- |
| 任务中心 | 复用 `index.html` 的独立标签页（`?view=tasks`），展示全局任务与历史 | 不新增权限；与弹窗状态一致；关闭弹窗后仍在 |
| 列表筛选/排序 | 按类型、状态、站点、是否已下载筛选；按时间/大小排序 | 偏好持久化；与「隐藏」开关不冲突 |
| 页面悬浮入口 | 可拖拽小气泡（默认关闭），显示本页可下载数 | 不影响播放器交互；Shadow DOM 隔离样式；可一键关闭且记忆 |
| 更多语言 | `_locales` + 4–6 种语言（优先 ja/es/pt-BR/de） | 回退链正确；布局不溢出 |
| Firefox 预研（已拍板方案 A 的 PoC，见 §8 D2） | 运行时抽象 PoC：`MediaRuntime` 接口 + Firefox 后台事件页实现；双 manifest；能力探测表 | 按 §5.10 的 8 条判据：1–5、8 全过 → 立项；第 2（Blob URL 落盘）或第 4（事件页保活）硬阻塞 → 转降级方案 C |

#### 阶段 3：能力扩展（按收益再评估）

- DASH 动态 MPD / 多 Period（含直播）：需要新录制模型，优先级最低。
- 屏幕录制兜底：仅在「流不支持」占比被数据证明后立项。
- 重编码：需产品重新定义红线，不建议。
- Firefox 正式版：PoC 通过后独立里程碑（manifest 双份 + API 适配 + E2E 通道）。

### 4.5 明确不做

1. 不针对具体站点写死解析规则。
2. 不绕过 DRM/CENC 商业加密与站点访问控制。
3. 不做重编码（含把音频转成 MP3）。音频只导出源音轨；MP3 转换挂起为「数据验证后的增值项」，红线暂不改（§8 D1）。
4. 不为了对标而恢复已精简的界面元素（会员信息铺满、播放列表明细等）。
5. 不改变四引擎存储结构与下载/暂停/恢复/录制状态机语义。

---

## 5. 实现方案

### 5.1 总原则

1. **复用四引擎，不加第五套下载器。** 新功能优先做「入口 + 编排 + 展示」，底层仍走 `START_*` / `OFFSCREEN_*` 既有链路。
2. **manifest 权限零新增为默认。** 需要新权限的方案（`sidePanel`、`contextMenus`、`scripting`、`webRequest` 转正）一律走评审，并同步更新权限说明与商店材料。
3. **不引入转码。** 输出容器由源格式决定；「仅音频」导出原始音轨而不是 MP3。
4. **状态只加视图层字段。** 统一任务是只读包装（[types/task.ts](../src/types/task.ts)），新功能不得把 UI 状态写进四个 store。
5. **每个功能都必须可恢复。** 涉及持久化的，按既有「先写库再准入」与「保存三态对账」规则处理。

### 5.2 批量下载

**目标**：一次为多条已检测媒体创建任务，行为与逐条点击一致。

- **交互**：卡片左侧多选框；列表顶部出现「已选 N 条」操作条（下载所选 / 取消选择）；全选仅作用于当前筛选结果。
- **编排**：新增 `BULK_DOWNLOAD` 消息，参数 `{ tabId, items: [{ url, kind, filenameStem, filenameStemIsSuggested?, tabId?, variantUri?, representationIds?, audioOnly? }] }`。`kind` 支持 `file/hls/dash/mse/unknown/live`：`live` 路由到 `startLiveRecording` 并占**直播池**，其余走 `startHlsDownload` / `startDashDownload` / `startDirectChromeDownload` 并占点播池；逐条返回 `{ ok, taskId | error, code? }` 聚合成汇总回包。
- **命名**：`filenameStemIsSuggested: true` 表示前端建议名，后台按按域名规则生成文件名，建议值只在规则产出为空时兜底；`false`/缺省表示用户手动名，规则**只提供目录、不改名**。
- **去重**：前端提交前按 `url + kind` 折叠跨标签页重复选择；后台命中已有活动任务时复用并返回 `reused: true`，汇总计为「已存在」而非「新建成功」。
- **队列**：不改 [taskQueue.ts](../src/services/taskQueue.ts) 语义。超出池上限的自动排队，文案沿用「等待下载空位…」；直播条目不得被降级为点播。
- **涉及文件**：`src/App.tsx`（选择态、汇总提示）、`src/components/VideoList.tsx`、`src/components/VideoCard.tsx`（复选框）、`src/background.ts`（消息与顺序编排）、`src/services/taskListView.ts`（汇总展示）。
- **风险**：
  - 部分失败（某条清单解析失败）必须逐条可见，不能整体回滚已入队任务。
  - 批量触发时的许可证门控要逐条判断（直播录制需 member），不能一条失败阻断全部；直播条目失败返回 `LICENSE_REQUIRED`，同批其余条目照常入队。
- **验收**：选 5 条（3 直链 + 2 HLS）→ 点播池最多 2 个运行、其余排队；混合批次含 1 条直播时，非会员该条被逐条拒绝而其余成功；跨标签页同一媒体只产生 1 个任务且汇总显示「已存在」；未手动改名的条目应用命名规则，手动改名的仅套目录；取消其中 2 条不影响其余；刷新弹窗后选择态清空但任务在列表。

### 5.3 跨标签页媒体视图

**目标**：对标 VDH「all tabs」，让用户不必来回切标签页。

- **数据源**：Background 已维护 `tabMedia: Map<tabId, { frames, reports, network }>` 并在每次广播时更新角标；新增只读查询 `GET_ALL_TAB_MEDIA` 返回 `[{ tabId, pageUrl, pageTitle, videos }]`（复用 `aggregateTabMedia`）。
- **归属**：`tabMedia` 是内存状态，Worker 重启即清空。UI 需明确「本会话内检测结果」；不引入持久化，避免历史脏数据。
- **交互**：弹窗顶部增加分段控件「当前页 / 全部标签页」；全部视图按标签页分组，组头显示 favicon、标题、计数，点击可跳转该标签页（`chrome.tabs.update`）。
- **涉及文件**：`src/background.ts`（消息 + 聚合复用）、`src/App.tsx`（视图切换）、`src/components/VideoList.tsx`（分组渲染）、`src/types/video.ts`（新增消息类型）。
- **风险**：标签页数量多时的渲染量；答案是用虚拟列表或分组折叠。跨标签页下载需带正确的 `tabId` 用于归属与角标清理。
- **验收**：3 个标签页各有媒体 → 全部视图计数正确；关闭某标签页 → 该组消失且角标清除；Worker 重启 → 视图回落到当前页并提示已重置。

### 5.4 Smart Naming 与下载目录

**目标**：减少「下载后手动改名/移动」，这是 VDH 用户口碑最高的功能之一。

- **数据模型**（`chrome.storage.local`，键 `namingRules`）：

```ts
interface NamingRule {
  hostname: string;               // 精确或父域匹配
  source: "video-title" | "page-title" | "url" | "template";
  template?: string;              // 支持 {title} {pageTitle} {site} {date} {quality} {index}
  folder?: string;                // 相对 Downloads 的子目录，缺省 "VideoDownloader"
}
```

- **hostname 匹配口径（定稿）**：先用**播放页** URL 的 hostname（该标签页顶层页面）做精确/父域匹配，同轮取最长；命中即停。未命中再用**媒体资源** URL 的 hostname 匹配，规则同上；两者均未命中才回落 `suggestedFilenameStem`（video title → page title（去站点后缀）→ URL）。页面 URL 不可用（标签页已关闭、detached、非 `http(s)`）时直接走媒体域名一轮。**不跨轮比较长度**，避免 CDN 通用规则覆盖站点规则；`{site}` 取页面域名，不可用时取媒体域名。
- **解析时点**：命名在**创建任务时解析一次**并写入任务记录，暂停/重启/重新导出不再重新匹配，保证产物名稳定。清洗复用 [types/video.ts](../src/types/video.ts) 的 `cleanFilenameStem`（保留字、长度 180 字节、非法字符）。
- **命名来源标记（单条/直播/批量统一）**：`START_HLS_DOWNLOAD` / `START_DASH_DOWNLOAD` / `START_DIRECT_CHROME_DOWNLOAD` / `START_LIVE_RECORDING` 与 `BulkItem` 均带可选 `filenameStemIsSuggested`：`true`＝建议名（走规则，建议值仅兜底）、`false`/缺省＝手动名（规则只接管目录）、`filenameStem` 为空则不看标记直接走规则。缺省取 `false` 以兼容旧调用方，**三处 UI 提交点必须显式传值**；否则会出现「直播未改名但规则不接管文件名」的缺陷（D-1）。
- **下载前缀**：所有产物统一经一个函数生成 `folder/filename`（现在硬编码在 [background.ts](../src/background.ts) `VideoDownloader/${leaf}`），四引擎与分卷产物都改为读取设置。
- **设置 UI**：设置面板新增「命名与保存位置」折叠块：规则列表（hostname + 来源 + 模板 + 目录）、添加/删除、当前页预览示例、恢复默认。
- **涉及文件**：新增 `src/services/namingRules.ts`（纯函数 + 单测）、`src/App.tsx`（编辑器）、`src/background.ts`（前缀与规则读取）、`src/types/video.ts`（如需扩展）。
- **风险**：模板注入非法字符/空结果必须回落默认名；目录只能是相对路径（Chrome 不允许绝对路径），UI 需说明。
- **验收**：为 `example.com` 配置模板 `{pageTitle}-{quality}` 与目录 `Shows`；该站点新资源下载后文件名与目录符合规则；模板产生空值时回落默认名且不报错。

### 5.5 并发与队列设置

- 现有 [taskQueue.ts](../src/services/taskQueue.ts) 已支持 `setVodConcurrency`，且 `license.ts` 给出 `TIER_VOD_CONCURRENCY`（1/2/3）。新增用户设置 `vodConcurrency`，解析规则为 `effective = clamp(stored ?? 档位上限, 1, 档位上限)`：**未设置时等于档位上限**（免费 1 / 会员 2 / 高级 3），显式设置后才夹紧；「恢复默认」删除该键。不得以固定 2 作为缺省，否则高级档会从 3 降为 2。
- 直播池保持固定 2（录制是长任务，放开并发会放大带宽与失败面）；若要放开，需先补直播槽位的容量测试。
- 设置变更只影响后续准入，不打断在途任务（与 VDH「最大并发」语义一致）。
- **涉及文件**：`src/App.tsx`（设置项）、`src/background.ts`（启动时与变更时 `setVodConcurrency`）、`src/services/license.ts`（上限常量复用）。

### 5.6 仅下载音频（原格式）

**目标**：对标 VDH「音频下载」，但**不转码**。

> **决策 D1（2026-12-14 已拍板）**：采用方案 A——只导出源音轨，不引入任何编码器；产品文案统一写「仅音频（原格式）」，**不承诺 `.mp3`**。方案 B（WASM 转 MP3）挂起，仅作为后续数据证明需求后的增值项，届时需三方评审修订红线。详见 §8。

- **HLS**：当主清单有 `EXT-X-MEDIA TYPE=AUDIO` 时，卡片出现「仅音频」开关；选中后只下载音轨清单分片，按源容器导出。
- **后缀规则（判定键＝本次导出是否会产生视频产物，终稿）**：无视频产物（`audioOnly: true`，或源本身纯音频如 DASH 仅 audio AdaptationSet）→ fMP4 `<stem>.m4a`、TS `<stem>.audio.ts`、裸 AAC `<stem>.aac`；**有视频产物且音轨单独另存（双轨未复用）→ 保持 `<stem>.audio.m4a` / `<stem>.audio.ts` / `<stem>.audio.aac` 不变**。`.m4a` 自身即纯音频语义，无需 `.audio`；`.ts` 不能自证音轨，故保留标记；双轨场景存在同名视频产物，`.audio` 是防撞名手段，裸 AAC 处则作为「另存」模式标记。

  > 边界口径：DASH 纯音频源即使 `audioOnly: false` 也落 `.m4a`，任务记录保持 `false`，UI 标注「纯音频源」而非暗示开关已开。
- **DASH**：选中 audio AdaptationSet 的 Representation，只下载音轨并导出（现有 `audioExport` 已支持未复用音轨单独保存）。
- **直链/MSE**：MSE 音频轨已有 `mseTrack: "audio"` 与复用链路，可直接下载单轨。
- **不做**：MP3 转码。若产品坚持要 MP3，必须单独立项、重定义红线，并评估 WASM 编码器体积与商店「远程代码」政策风险。
- **涉及文件**：`src/components/VideoCard.tsx`（开关与文案）、`src/App.tsx`（提交参数）、`src/background.ts`（`audioOnly` 透传）、`src/offscreen.ts`（跳过视频轨分支）、`src/services/hlsSelection.ts` / `dashSelection.ts`（默认音轨选择）。
- **验收**：有独立音轨的 HLS 点播选「仅音频」→ 只发音频分片请求、产物可解码、无视频轨；无独立音轨时开关禁用并提示。

### 5.7 任务中心（独立页，不改权限）

- 复用现有 `index.html` 入口，增加 `?view=tasks`：只渲染「全局任务 + 历史 + 筛选」，复用 `GET_ALL_UNIFIED_TASKS` 与四类状态组件。
- 打开方式：弹窗工具栏「打开任务页」按钮（`chrome.tabs.create`）；不新增 `sidePanel` 权限。
- 若后续确需侧栏，作为**需评审**项：新增 `sidePanel` 权限会改变权限清单，必须同步更新商店说明与 E2E 权限断言（[manifestPermissions.test.ts](../src/manifestPermissions.test.ts)）。
- **验收**：独立页与弹窗任务列表数据一致；操作（暂停/继续/取消/删除）在两侧都能生效；关闭弹窗不影响任务页。

### 5.8 页面悬浮入口（可选）

- **方案**：content script 注入一个可拖拽气泡，显示本页检测计数，点击打开弹窗（`chrome.runtime.sendMessage` 由 Background 调 `chrome.action.openPopup`，失败则回落提示）。
- **约束**：默认关闭；样式使用 Shadow DOM + `all: initial` 隔离；`pointer-events` 仅作用于气泡自身；不覆盖 `video` 元素中心区域；对全屏播放自动隐藏。
- **风险**：站点 CSP、DOM 重渲染导致气泡被移除、与播放器控件冲突、性能（滚动时）。需按站点类型做灰度开关。
- **备选**：不做悬浮入口，改为弹窗内「本页媒体浮层预览」。若实现成本超预期，优先砍此功能。

### 5.9 MSE / FLV 能力延伸（评估项）

- 现状：MSE 分片需 206 + 总长一致 + 可解析 sidx + 单轨；FLV 仅接受有限长度的整文件响应。
- 可延伸方向：分片总长为空但可读 `sidx` 的样本、非 206 但支持 Range 声明的服务器、FLV 直播不支持（保持）。
- **不建议**在没有真实站点样本前扩大探测面，避免误识别与"下载失败"投诉。

### 5.10 Firefox 移植（架构级，先预研）

| 议题 | Chrome/Edge 现状 | Firefox 差异 | 方案 |
| --- | --- | --- | --- |
| 后台模型 | `background.service_worker`（MV3） | Firefox MV3 使用事件页（`background.scripts`），不支持 Service Worker | 构建产出双 manifest；入口代码保持无 DOM 依赖，媒体运行时下沉 |
| 媒体运行时 | `chrome.offscreen` 文档 | 无 `offscreen` API | 抽象 `MediaRuntime` 接口：Chromium 实现=offscreen；Firefox 实现=后台事件页（本身带 DOM） |
| 请求头补丁 | `declarativeNetRequest` 会话规则 | DNR 支持范围与 `modifyHeaders` 条件不同 | 适配层优先用 `webRequest` 阻断式 API（Firefox 支持更完整），并做能力探测 |
| 权限 | 7 + 可选 `webRequest` | 部分权限语义不同（如 `downloads`） | 逐项映射表 + 运行时能力探测，缺失能力降级而不是崩溃 |
| E2E | Chrome/Edge 通道 | 需要 Firefox 通道与 fixture 服务 | 增加 `E2E_CHANNEL=firefox`，先覆盖 HLS 点播与直链 |

> **决策 D2（2026-12-14 已拍板）**：先做方案 A 的 PoC（`MediaRuntime` 抽象 + Firefox 后台事件页），PoC 已另行开工。拍板规则：下列 1–5、8 全过 → 正式立项；第 2 条（后台页 Blob URL 无法交给 `downloads`）或第 4 条（事件页必被终止导致长任务失败）出现硬阻塞 → 转降级方案 C，并同步修订商店功能矩阵。不选方案 B（隐藏标签页）。

**PoC 最小范围**：Firefox 正式版 + 临时加载双 manifest 构建（`browser_specific_settings.gecko.id` + `background.scripts`）；只覆盖**直链 MP4** 与 **HLS 点播（TS、无加密、单轨）**：检测 → 出卡 → 分片下载（≥ 50 片）→ 写 IDB → 拼接 → TS→MP4 转封装 → 落盘。不覆盖 DASH、直播、AES-128/cenc、分卷、流式保存、跨重启接管。

| # | 验证判据 | 硬门槛 |
| --- | --- | --- |
| 1 | 扩展可在 Firefox 加载，popup 正常出卡且计数正确 | 是 |
| 2 | 后台页可创建 Blob URL 并成功调用 `downloads.download`，只产生 1 次原生下载 | **是（硬阻塞项）** |
| 3 | 产物 SHA-256 与源分片拼接逐字节一致；FFprobe 可完整解码 | 是 |
| 4 | 任务运行期间后台页不被终止（心跳/port 日志为证）；任务结束后可正常休眠 | **是（硬阻塞项）** |
| 5 | 运行中关闭后台或重启浏览器，任务至少停在可恢复状态且不重复下载 | 是 |
| 6 | 记录 CPU/内存峰值与总耗时，并与 Chromium 同夹具对比 | 否（记录即可） |
| 7 | 产出能力探测表：`storage.session`、`declarativeNetRequest.modifyHeaders`、`webRequest` 阻断、host 权限授予模型 | 否（记录即可） |
| 8 | Chromium 侧 `npm run verify` 与既有 E2E 不退化 | 是 |

PoC 结论（通过/降级/需要哪些妥协）回填本文档 §8 并与测试发布角色对齐后再排期正式版。

### 5.11 数据模型与迁移影响

| 变更 | 是否改 IDB | 兼容策略 |
| --- | --- | --- |
| 命名规则 / 目录 / 并发设置 | 否（`chrome.storage.local`） | 新增键，缺省值即当前行为 |
| 批量下载 | 否 | 复用现有任务创建，逐条独立 |
| 跨标签页视图 | 否（内存） | Worker 重启即清空，UI 明示 |
| 仅音频 | 是（任务需记录 `audioOnly` 与轨道选择） | 任务记录加可选字段；旧记录缺省即现有行为，不需要 DB 版本升级 |
| 任务中心 | 否 | 只读查询 |

> 原则：能加可选字段就不升 DB 版本；`hlsStorage.ts` 当前 `DB_VERSION = 5`，升级需评估旧版本回滚与 E2E 基线。

### 5.12 技术风险与红线

| 风险 | 触发条件 | 影响 | 缓解 | 验证 |
| --- | --- | --- | --- | --- |
| 权限清单变更 | 引入 `sidePanel` / `contextMenus` / `scripting` | 商店重新审核、用户权限提示、E2E 失败 | 默认零新增；必须新增时走评审并同步文档与断言 | [manifestPermissions.test.ts](../src/manifestPermissions.test.ts) + dist 清单检查 |
| Firefox 无 offscreen | 直接移植 | 媒体处理无处运行 | 运行时抽象 + 隐藏页方案 | Firefox PoC |
| 转码红线被突破 | 「MP3 提取」「格式转换」需求 | 体积、性能、合规与产品定位风险 | 明确只导出原格式；重编码单独立项 | 评审记录 |
| DRM 边界蔓延 | cenc 之外的 `cbcs`、Widevine | 法律与政策风险 | 保持「仅清单内可直接取密钥」的实现边界，失败即报错 | [cencDecrypt.ts](../src/services/cencDecrypt.ts) 的不支持分支 |
| e2e 基线漂移 | 改选择器或用例 | 回归失效 | `e2e/` 产物与选择器视为契约，改动需测试发布角色同步 | 全量 E2E |
| 队列/恢复语义回归 | 批量下载绕过准入、并发设置越界 | 槽位超发、重复下载 | 只经 `TaskQueue` 准入；并发夹紧 | 队列单测 + Worker 重启 E2E |
| 授权服务不可用 | 后端故障 / 离线 | 付费功能被误降级 | 已有 24 h 懒复核 + 7 天离线宽限；UI 明确提示 | 断网场景手工验证 |
| 站点 DOM/CSP 冲突 | 悬浮入口 | 页面异常、气泡被移除 | 默认关闭、Shadow DOM、可关闭记忆 | 多类型站点抽样 |

---

## 6. 界面特色方案

### 6.1 设计原则

1. **一条视频一条目。** 清晰度是条目内的选项，不是并列条目（已实现，继续保持）。
2. **状态优先于信息。** 用户先要知道「能不能下、在下什么、下到哪」，技术细节折叠。
3. **危险操作必二次确认。** 清理、删除、覆盖已有文件名都需确认（现有批量清理已是此模式）。
4. **默认安静。** 新增入口默认关闭或低干扰（悬浮气泡、跨标签页视图）。
5. **中英双语可扩展。** 文案走 `t()`，为 `_locales` 迁移预留。

### 6.2 弹窗信息架构（目标态）

```text
┌──────────────────────────────────────────────────────────────┐
│ StreamSnag   example.com                    [扫描] [⟳] [EN]  │
│ 检测到 5 个资源 · 本页 / 全部标签页（分段控件）                │
├──────────────────────────────────────────────────────────────┤
│ [全选] [已选 2 条]  [下载所选]              筛选：全部 ▾      │
├──────────────────────────────────────────────────────────────┤
│ ┌──────┬───────────────────────────────────────────────────┐ │
│ │ 缩略 │ 标题（页面视频标题 → 页面标题）              ×     │ │
│ │  ▶   │ 1.24 GB · 01:47:05 · 已下载                       │ │
│ │ 16:9 │ ✎ 文件名  │ 格式 ▾ │ 清晰度 720p ▾ │ [下载]      │ │
│ └──────┴───────────────────────────────────────────────────┘ │
│ ┌──────┬───────────────────────────────────────────────────┐ │
│ │ LIVE │ 直播中 · 该流为动态列表                            │ │
│ │      │ 2.1 GB · 已录制 46 片      [暂停] [停止录制]        │ │
│ └──────┴───────────────────────────────────────────────────┘ │
├──────────────────────────────────────────────────────────────┤
│ 其他下载任务 3                        [打开任务页] [清理…]    │
│  HLS  分片 128/512 · 2.4 MB/s · 剩余 3 分 12 秒   [暂停][取消]│
│  DASH 视频 88/400 · 音频 88/400 · 合并中…                     │
└──────────────────────────────────────────────────────────────┘
```

### 6.3 卡片规范

| 区域 | 现状 | 目标 |
| --- | --- | --- |
| 缩略图 | 有（失败移除退回占位），角标 LIVE/时长 | 保持；增加多选态边框 |
| 标题 | 有，`title` 提示全文 | 保持，超长两行截断 |
| 信息行 | 大小 · 时长 · 预览标记 · 已下载 | 增加「站点」与「音轨数」 |
| 操作行 | ✎ 文件名、格式、清晰度、下载 | 增加「仅音频（原格式）」；格式下拉按能力启用（现在只有一项）；不出现 MP3 选项 |
| 直播 | 「录制直播」按钮（会员） | 保持；录制中显示分片数/体积/速率 |
| 技术详情 | 折叠（HLS/DASH 面板） | 保持折叠，默认不展开 |
| 任务状态 | 卡片内嵌状态 + 操作 | 保持，与任务页共用组件 |

### 6.4 任务中心（独立页）

- 顶部：汇总卡（运行中 N / 排队 N / 已完成 N / 失败 N）+ 并发占用（点播 x/2、直播 x/2）。
- 列表：类型标签、来源站点与标题、进度条、速率/ETA、操作按钮、保存状态（已保存/待确认/失败）。
- 筛选：类型、状态、站点、时间范围；排序：时间、大小、名称。
- 空态：解释四类任务的区别（文件 / HLS / DASH / 直播），并给「去下载」入口。

### 6.5 设置面板信息架构（目标态）

```text
设置
├─ 检测
│   ├─ 当前标签页网络识别（开关）
│   ├─ 自动开启网络识别（会员）
│   ├─ 隐藏「可能是预览」/ 隐藏已下载
│   └─ 域名黑名单 [添加当前站点]
├─ 下载
│   ├─ 下载目录（相对 Downloads）[VideoDownloader]
│   ├─ 并发任务数 [1–3，按档位]
│   └─ 命名规则（按域名：来源 / 模板 / 目录 / 预览）
├─ 直播
│   └─ 高级：直播自动分卷（高级会员；字节/时长上限）
└─ 会员
    └─ 当前等级、有效期、刷新、退出、激活
```

### 6.6 空状态与引导

| 场景 | 文案方向 | 动作 |
| --- | --- | --- |
| 无媒体且页面有 `video` | 「页面可能在用 MSE 播放，开启网络识别可补充检测」 | 一键开启（触发权限） |
| 无媒体且页面无 `video` | 「本页暂未发现可下载媒体，播放后自动检测」 | 重新扫描 |
| 网络识别已开仍为空 | 「已开启网络识别但未捕获清单，尝试重新播放或刷新页面」 | 刷新页面 |
| 任务页为空 | 「暂无下载任务」+ 四类任务说明 | 去下载 |
| 会员功能被门控 | 「MP4 转封装需会员」「直播录制需会员」「自动分卷需高级会员」 | 打开会员面板 |
| 保存待确认 | 「保存结果待确认，可点『确认保存结果』核对」 | 确认 / 重试保存 |

### 6.7 差异化亮点（相对 VDH 的卖点）

1. **无损与可校验**：TS→MP4 只转封装；导出可显示字节数与 SHA-256 级完整性结论；保存三态对账避免重复文件。
2. **直播分卷**：长录自动按容量/时长封卷，逐卷对账与重试，不丢已录分片。
3. **可解释的技术详情**：卡片折叠区展示清单类型、分片列表、加密与音轨信息，问题可定位，不靠猜。
4. **克制的商业化**：按能力分档（并发、直播、转封装、分卷），不做限次等待。
5. **中文优先 + 本地化命名**：站点后缀剥离、中文标题与目录处理更稳。

### 6.8 多语言与无障碍

- 短期：保持中/英；文案集中在 `uiI18n*`，避免内联中文。
- 中期：迁移到 `_locales`（`i18n.getMessage`），覆盖 manifest 名称/描述与商店文案；至少 4–6 种语言。
- 无障碍：卡片与任务列表已有 `aria-label`/`role`，新增控件沿用；状态变化使用 `role="status"` 播报；键盘可达（多选框、批量操作条）。

---

## 7. 验收标准

### 7.1 通用门槛

1. `npm run verify`（typecheck + vitest + build + dist 权限清单）通过。
2. 新增纯逻辑必须有单测；新增浏览器行为必须有 E2E 或在既有脚本中扩展断言。
3. 版本五处一致（`package.json`、源与构建 `manifest.json`、`package-lock.json` 两处）。
4. 文档同步：功能清单、权限说明、CHANGELOG。

### 7.2 分功能验收用例

| 功能 | 关键用例 | 通过判据 |
| --- | --- | --- |
| 跨标签页视图 | 3 标签页各有媒体；关闭其一；仅重启 Worker | 计数正确、分组消失、重启后明确「已重置」且不显示脏数据 |
| 批量下载 | 5 条混合类型；中途取消 2 条；许可证不足时混合含直播 | 不超池上限、部分失败逐条可见、门控逐条生效 |
| 命名规则 | 模板命中 / 空结果 / 非法字符 / 超长 | 文件名为清洗后结果；空结果回落默认；不产生空文件名 |
| 直播命名（D-1） | 直播保持默认名 / 手改名后提交 | 未改名时规则接管文件名（目录同时生效）；手改名不被覆盖但仍套目录 |
| 下载目录 | 正常目录 / 含空格 / 非法字符 / 空 | 仅接受相对子目录，非法值回落默认并提示 |
| 并发设置 | 免费用户设 3；会员设 1；在途任务时修改 | 夹紧到档位上限；在途任务不受影响 |
| 仅音频 | HLS 有/无独立音轨；DASH 纯音频；MSE 音频轨；双轨回退后缀回归 | 只请求音轨；产物可解码；无音轨时开关禁用；DASH 纯音频源未开开关也落 `.m4a` 且标注「纯音频源」；双轨回退仍为 `.audio.m4a`/`.audio.ts`/`.audio.aac`（`v025c` 断言原样通过） |
| 任务中心 | 弹窗与任务页双开；在任务页操作 | 状态双向同步；无重复任务 |
| Firefox PoC | HLS 点播全链路 | 导出产物与源逐字节一致（或记录偏差原因） |

### 7.3 回归红线

1. `manifest.json` 权限清单：任何新增/删除必须评审并同步 [manifestPermissions.test.ts](../src/manifestPermissions.test.ts)、`scripts/check-dist-manifest.mjs` 与商店说明。
2. `e2e/` 基线脚本与夹具：不得随意改断言或选择器；改动需测试发布角色确认。唯一授权例外 **E-1「测试资产修复」**：仅允许修复选择器失效、定位文案与 UI 语言不匹配、夹具前置状态错误等测试资产自身缺陷，期望行为不得改变；每条须登记缺陷编号（B-1/B-2/B-3）、文件:行与修复前失败证据，修复后 `v025c` 4/4、`v033-direct` 全过、`v034-worker-restart` 15/15 且全量回归不退化。**不覆盖**因产品口径改变而调整期望值的情形——`e2e/v025c.mjs` 的 `podcast.audio.m4a` 仍须逐字一致（后缀按 §5.6 两模式规则实现，而非改基线）。
3. 四引擎任务链路：下载/暂停/恢复/取消/删除/合并/导出的既有语义不变。
4. 不绕过 DRM/CENC；不做重编码（含音频转 MP3，见 §8 D1）；音频只导出源音轨，文案不得承诺 `.mp3`。
5. 恢复与对账：不得出现重复原生下载、重复文件、静默成功。

---

## 附录

### A. 证据索引（文件 → 能力）

| 能力 | 文件 |
| --- | --- |
| 资源识别与合并 | [detector.ts](../src/services/detector.ts)、[types/video.ts](../src/types/video.ts) |
| 网络候选分类 | [networkMediaDetection.ts](../src/services/networkMediaDetection.ts) |
| 页面检测与补扫 | [content.ts](../src/content.ts) |
| 任务编排与准入 | [background.ts](../src/background.ts)、[taskQueue.ts](../src/services/taskQueue.ts) |
| 媒体运行时 | [offscreen.ts](../src/offscreen.ts) |
| HLS 解析/下载/解密 | [hlsParser.ts](../src/services/hlsParser.ts)、[hlsDownloader.ts](../src/services/hlsDownloader.ts)、[hlsDecrypt.ts](../src/services/hlsDecrypt.ts)、[cencDecrypt.ts](../src/services/cencDecrypt.ts) |
| 合并与转封装 | [hlsMerger.ts](../src/services/hlsMerger.ts)、[mp4StreamRemux.ts](../src/services/mp4StreamRemux.ts)、[tsTransmux.ts](../src/services/tsTransmux.ts) |
| 直播 | [hlsLive.ts](../src/services/hlsLive.ts)、[liveVolumes.ts](../src/services/liveVolumes.ts) |
| DASH | [dashParser.ts](../src/services/dashParser.ts)、[dashPlan.ts](../src/services/dashPlan.ts)、[dashMerge.ts](../src/services/dashMerge.ts) |
| MSE | [mseProbe.ts](../src/services/mseProbe.ts)、[mseHeaders.ts](../src/services/mseHeaders.ts)、[trackMerge.ts](../src/services/trackMerge.ts) |
| 存储 | [hlsStorage.ts](../src/services/hlsStorage.ts)、[streamFileWriter.ts](../src/services/streamFileWriter.ts) |
| 进度与对账 | [taskProgress.ts](../src/services/taskProgress.ts)、[exportReconcile.ts](../src/services/exportReconcile.ts) |
| 偏好与黑名单 | [mediaListPrefs.ts](../src/services/mediaListPrefs.ts) |
| 授权 | [license.ts](../src/services/license.ts)、[types/license.ts](../src/types/license.ts)、[backend/src/index.ts](../backend/src/index.ts)、[backend/schema.sql](../backend/schema.sql) |
| 界面 | [App.tsx](../src/App.tsx)、[VideoList.tsx](../src/components/VideoList.tsx)、[VideoCard.tsx](../src/components/VideoCard.tsx)、[uiI18n.ts](../src/services/uiI18n.ts) |

### B. 术语表

| 术语 | 含义 |
| --- | --- |
| MSE | Media Source Extensions，页面用 `blob:` + SourceBuffer 自行喂流，被动检测拿不到真实地址 |
| fMP4 | 分片化 MP4（`moof` + `mdat`），HLS/DASH 的现代容器 |
| CENC | ISO/IEC 23001-7 通用加密；本仓库仅支持 `cenc`（AES-CTR）且要求清单可直接取密钥 |
| 转封装（remux） | 只改容器不改编码，如 TS→MP4、双轨 fMP4 复用 |
| 转码（transcode） | 重新编码音视频，本项目不做 |
| PDT | `EXT-X-PROGRAM-DATE-TIME`，用于直播判定 |
| SIDX | fMP4 段索引（`sidx` box），SegmentBase 寻址依赖它 |
| VOD / Live | 点播 / 直播；本仓库分池限流 |
| 分卷 | 直播长录按容量或时长切分为多个文件 |

### C. 参考来源

- [Video Download Helper – Microsoft Edge Addons](https://microsoftedge.microsoft.com/addons/detail/video-downloadhelper/jmkaglaafmhbcpleggkmaliipiilhldn)（版本 10.7.9.2、31 种语言、150 万+ 用户、1000+ 站点、MP4/MKV/WebM 转换、MP3 音频）
- [Video DownloadHelper Review 2026 – StreamFab](https://streamfab.dvdfab.cn/blog/video-downloadhelper-review.htm)（v10.1 独立下载目录与按站点 Smart Naming；v10.5 首选音频/字幕语言）
- [Video Download Helper 功能页 – browserinsider](https://video-downloadhelper.browserinsider.com/)（黑名单、并发数、过滤、界面定制、图片画廊）
- [VidHelper](https://vidhelper.app/)（同类产品的公开能力描述，用于交叉参考「直接下载 / 流下载 / 合并 / 录制」的行业形态）
- 仓库内：[VDH 对标速记](./vdh-benchmark-analysis.md)、[现状架构](./architecture/current-architecture.md)、[技术债](./architecture/technical-debt.md)、[V0.3.4 路线图](./roadmap/v0.3.4.md)

> 外部资料会随版本变化；涉及 VDH 具体行为（尤其命名规则、并发限制、免费层政策）在立项前需重新核对官方文档或实测，不以本文为最终依据。

---

## 8. 决策记录

记录已拍板的产品决策，供开发与测试直接引用；后续变更必须新增条目并注明替代关系，不得静默改写。

### D1 · 音频能力只做原格式导出（2026-12-14 已拍板）

| 项 | 内容 |
| --- | --- |
| 决策 | 采用方案 A：HLS/DASH/MSE 的音轨可单独下载并**按源容器导出**（fMP4 `.m4a`、TS `.audio.ts`、裸 AAC `.aac`），不引入任何编码器 |
| 不做什么 | 不提供 MP3/其他格式转换；不引入 lamejs / ffmpeg.wasm；不加音频转码相关权限与依赖 |
| 文案口径 | 统一写「仅音频（原格式）」，**不得承诺 `.mp3`**；商店描述、卡片标签、CHANGELOG 同步 |
| 方案 B（WASM 转 MP3） | 挂起。仅当阶段 1 上线后数据证明存在明确需求，再按「会员增值项 + 内嵌 wasm（不得远程加载）+ 长音频预算」单独立项，届时由产品/媒体/测试发布三方评审修订红线 |
| 红线口径 | 原「不做转码」不变：TS→MP4 转封装、fMP4 双轨复用、音频原容器导出都不算转码；任何解码再编码都算转码 |
| 影响范围 | §4.4 阶段 1 第 6 项、§5.6、§6.3、§7.3；实施拆分见[阶段 1 实施任务书](./phase1-implementation-task-book.md) MED-1～MED-4 |

### D2 · Firefox 先做方案 A 的 PoC（2026-12-14 已拍板）

| 项 | 内容 |
| --- | --- |
| 决策 | 先做「`MediaRuntime` 抽象 + Firefox 后台事件页」PoC，验证可行后再立项正式适配；PoC 已另行开工 |
| 拍板规则 | §5.10 判据 1–5、8 全过 → 立项；第 2 条（后台页 Blob URL 无法交给 `downloads`）或第 4 条（事件页必被终止）硬阻塞 → 转降级方案 C |
| 不选什么 | 不选隐藏标签页方案（用户可见、易被关闭，体验不可接受）；PoC 通过前不对外承诺 Firefox 时间点 |
| 降级方案 C | Firefox 仅支持直链 + 无加密单轨 HLS 拼接，不支持 DASH/直播/转封装/分卷；需在商店描述与功能矩阵中明示 |
| 红线口径 | 双 manifest 与 API 适配层**不得改动 Chromium 端 `manifest.json` 权限清单**；Firefox 侧权限按能力探测逐项映射，缺失即降级不崩溃 |
| 影响范围 | §4.4 阶段 2「Firefox 预研」、§5.10；PoC 结论回填本节 |

### D3 · 阶段 1 两项契约定稿（2026-12-14 已定稿）

| 契约 | 定稿结论 |
| --- | --- |
| C-C `vodConcurrency` | 缺省值改为「未设置」，生效值 = `clamp(stored ?? 档位上限, 1, 档位上限)`；未设置时免费 1 / 会员 2 / 高级 3，与既有行为一致。**不得以固定 2 为缺省**，避免高级档从 3 降为 2；「恢复默认」删除该键。核心侧若已把 `background.test.ts` 两处旧断言 3→2，需回退为 3 |
| C-B `BulkItem.kind` | 增加 `"live"`，由 `BULK_DOWNLOAD` 路由到 `START_LIVE_RECORDING` 并占直播池；逐条返回 `LICENSE_REQUIRED`，同批其余条目照常入队；直播不得被静默降级为点播或整批拒绝 |

影响：上游 §5.2、§5.5 与[阶段 1 实施任务书](./phase1-implementation-task-book.md) C-B、C-C、C-G、FE-2、FE-4、CORE-2、CORE-5 已同步。

### D4 · 命名规则 hostname 匹配口径（2026-12-14 已定稿）

| 项 | 结论 |
| --- | --- |
| 匹配对象 | 先播放页 URL 的 hostname（标签页顶层页面），未命中再回退媒体资源 URL 的 hostname；两轮均为精确/父域匹配、同轮取最长、命中即停，**不跨轮比长度** |
| 不可用兜底 | 标签页已关闭 / detached / 非 `http(s)` → 跳过页面一轮，直接用媒体域名 |
| 解析时点 | 创建任务时解析一次并写入任务记录；恢复、重新导出不重新匹配，产物名稳定 |
| 配套字段 | `BulkItem.tabId?` 可选、缺省继承消息级 `tabId`，用于跨标签页批量时确定各条的页面 URL |

影响：上游 §5.4 与[阶段 1 实施任务书](./phase1-implementation-task-book.md) C-B、C-D、CORE-3、CORE-4、FE-3 已同步。

### D5 · 批量命名与跨标签页去重（2026-12-14 已定稿）

| 项 | 结论 |
| --- | --- |
| 批量命名 | C-B 增加可选 `filenameStemIsSuggested`：`true`＝前端建议名，后台按按域名规则生成文件名，建议值仅在规则产出为空时兜底；`false`/缺省＝用户手动名，规则**只提供目录、不改名**。单条下载沿用「有草稿即手动名」语义，不受影响 |
| 跨标签页重复 | **前端提交前**按 `url + kind` 折叠重复选择，操作条提示「已合并 N 条重复」；后台仍按同一键去重/复用，回执新增 `reused: true`，汇总必须区分「新建 / 已存在 / 失败」，`reused` 不计入新建 |
| 原因 | 前端总会填建议名，若后台一律按手动名处理，`video-title`/`page-title`/模板对批量失效；仅前端去重不足以解释回执，需双端一致口径 |

影响：上游 §5.2 与[阶段 1 实施任务书](./phase1-implementation-task-book.md) C-B、C-D、CORE-2、CORE-4、FE-2、FE-3 已同步。

### D6 · 音频后缀与 e2e 基线冲突（2026-12-14 已定稿）

| 项 | 结论 |
| --- | --- |
| 后缀 | **判定键＝是否产生视频产物**：无视频产物（`audioOnly: true` 或源本身纯音频）→ `.m4a` / `.audio.ts` / `.aac`；有视频产物且音轨另存 → 保持 `.audio.m4a` / `.audio.ts` / `.audio.aac` |
| 边界 1 · 裸 AAC 双轨另存 | 确认为 `.audio.aac`：`.audio` 在此为「另存」模式标记（视频产物不会产出 `.aac`），一致性优先，且不改既有落盘名 |
| 边界 2 · DASH 纯音频源 | 确认自动落 `.m4a`（即使 `audioOnly: false`）；任务记录保持 `false`，UI 标注「纯音频源」，不得渲染成开关已开 |
| e2e 基线 | **不设红线例外**：`e2e/v025c.mjs:496` 的 `podcast.audio.m4a` 断言原样保留，QA-4 只新增脚本 |
| 实现约束 | 若 MED-4 把双轨回退也改成 `.m4a`，视为实现偏差，需回退；QA-5 以 `git diff -- e2e/` 无既有断言改动为放行条件 |
| 理由 | `v025c` 属「视频 TS + 独立音轨分别导出」，`.audio` 是防撞名标记；仅音频无视频产物，`.m4a` 本身即纯音频语义 |

### D7 · 单条/直播命名契约与阶段 1 发布版本（2026-12-14 已定稿）

| 项 | 结论 |
| --- | --- |
| 命名标记 | `START_*`（含 `START_LIVE_RECORDING`）统一新增可选 `filenameStemIsSuggested`：`true`＝建议名走规则、`false`/缺省＝手动名只接目录、`filenameStem` 为空则不看标记走规则；与 `BulkItem` 第 6 条共用同一实现 |
| 缺省值 | 取 `false`，保持「有草稿即手动名」的旧语义，兼容未更新调用方；**UI 三处提交点（卡片、直播入口、批量）必须显式传 `true`**，否则 D-1 会复现 |
| 发布版本 | **`0.6.0`**：版本文件已是 `0.6.0` 且 CHANGELOG 无 `[0.6.0]` 条目，说明未发布，阶段 1 直接作为其内容；若发现已有 tag / Release / 商店版本则顺延 `0.7.0` 并同步版本号与 `v060-*` 脚本命名 |
| README/CHANGELOG 口径 | CHANGELOG 新增 `[0.6.0]`，只写已验收能力并保留「不绕过 DRM / 不转码」；README 版本改 `0.6.0`、补「仅音频（原格式）」、**不出现 `.mp3` 承诺**、Firefox 标注「尚未支持，PoC 中」、未上架不得写成已上架 |

影响：上游 §4.4、§5.4、§7.2 与[阶段 1 实施任务书](./phase1-implementation-task-book.md) C-H、C-B、CORE-4、FE-7、QA-3、QA-6 已同步。

### D8 · e2e 测试资产修复例外 E-1（2026-12-14 已定稿）

| 项 | 结论 |
| --- | --- |
| 授权范围 | 允许修改 `e2e/` 既有断言/夹具，仅限测试资产自身缺陷：选择器失效、定位文案与 UI 语言不匹配（B-1）、输入框默认隐藏需先进入编辑态（B-2）、夹具前置状态错误致点播槽占满（B-3） |
| 边界 | 仅 `e2e/`；不改期望行为、不删校验、不加 `skip`/`only`、不靠延长等待掩盖竞态；夹具不得提档或调大并发绕过 |
| 证据要求 | QA 报告附登记表：缺陷编号、文件:行、改动类型、原值 → 新值、修复前失败日志；与 `git diff` 逐条对应 |
| 通过门槛 | `v025c` 4/4、`v033-direct` 全过、`v034-worker-restart` 15/15；`npm run verify` 全绿、其余既有 E2E 不退化 |
| 不覆盖 | 因产品口径改变而改期望值——D-6 的 `podcast.audio.m4a` 断言仍不得改动 |
| 有效期 | 仅本阶段、仅 B-1/B-2/B-3；结束后红线恢复，新改动需重新定稿 |

影响：上游 §7.3 与[阶段 1 实施任务书](./phase1-implementation-task-book.md) §0 红线、QA-5、QA-6 已同步。

### 决策变更流程

1. 新增条目（D3、D4…），写明日期、结论、被替代条目。
2. 同步修订路线图、红线口径、对应实现方案小节与[阶段 1 实施任务书](./phase1-implementation-task-book.md)。
3. 涉及权限、DRM/转码红线、`e2e/` 基线的，需产品 + 媒体 + 测试发布三方确认后生效。
