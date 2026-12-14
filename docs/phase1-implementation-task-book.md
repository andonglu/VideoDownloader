# 阶段 1 实施任务书

> 依据：《[VideoDownloadHelper 功能与实现方案](./vdh-feature-and-implementation-plan.md)》§4.4 阶段 1（日常使用体验）与 §9 决策 D1。
> 用途：直接把工作项分派给前端界面、扩展核心、媒体协议、测试发布四个角色；每项都给出接口契约与验收标准，不依赖口头补充。

| 项目 | 内容 |
| --- | --- |
| 文档版本 | v1.1（2026-12-14 增补 C-H、FE-7、发布版本口径） |
| 编写日期 | 2026-12-14 |
| 代码基线 | `main` @ `c1adc4b`（`0.6.0`） |
| 上游文档 | [功能与实现方案](./vdh-feature-and-implementation-plan.md)、[现状架构](./architecture/current-architecture.md)、[技术债](./architecture/technical-debt.md) |
| 范围 | 阶段 1 的 6 项：跨标签页视图、批量下载、命名规则、下载目录、并发设置、仅音频（原格式） |
| 不在范围 | Firefox PoC（已另行开工）、任务中心独立页、列表筛选/排序、多语言、MP3 转换；均属阶段 2 或已挂起 |

## 0. 使用说明

- **角色**：`FE` 前端界面 / `CORE` 扩展核心 / `MED` 媒体协议 / `QA` 测试发布。
- **规模**：S（单文件、无跨层）/ M（跨 2–3 个模块）/ L（跨层且含状态机或恢复语义）。
- **依赖**：`→` 表示必须等待前项完成；无依赖项可并行。
- **验收**：每条都要可执行、可观察。凡涉及产物，一律按仓库既有判据：落盘字节/SHA-256 与源一致、FFprobe 可解码、只产生 1 次原生下载、不重复请求分片。
- **红线**（任一不满足即打回）：不改 `manifest.json` 权限清单；不改 `e2e/` 既有断言与夹具；不引入转码；不绕过 DRM；不改变四引擎既有状态机语义。`e2e/v025c.mjs` 的 `podcast.audio.m4a` 断言保持不变，音频后缀按 C-E 的两模式规则实现——产品口径调整不得靠改基线过关。

- **例外 E-1（唯一授权）：测试资产修复**
  允许修改 `e2e/` 既有断言/夹具，**仅限修复测试资产自身缺陷**：选择器因 DOM 变化失效、定位文案与 UI 语言不匹配、夹具前置状态不正确。**判定标准**：修复前后断言的「期望行为」完全一致，只是让定位或前置条件重新生效；若为了迎合实现而改变期望值，不属于本例外（如 D-6 音频后缀仍不得改基线）。

  准入条件（全部满足才可提交）：

  1. 改动范围仅 `e2e/`，不涉及 `src/`、`manifest.json`、`dist/`。
  2. 每条改动归属已登记缺陷并在 QA 报告逐条登记：缺陷编号、文件:行、改动类型、原值 → 新值、修复前失败证据。本阶段已登记：**B-1** 中文定位文案与英文 UI 不匹配（选择器/文案匹配）、**B-2** 文件名输入框默认隐藏（需先进入编辑态，等待/交互）、**B-3** free 档并发夹具占满点播槽（夹具前置状态）。
  3. 禁止放宽断言语义：不得删除校验、不得把精确断言改为「存在即通过」、不得新增 `skip`/`only`、不得靠延长等待掩盖竞态。
  4. 夹具不得改产品默认语义：free 档并发用例必须显式置 free 档并清空在途任务，**不得通过提升档位或调大并发绕过**；不得为通过而把录制时长/分片数量缩到失去覆盖意义。
  5. 修复后必须：`v025c` 4/4、`v033-direct` 全过、`v034-worker-restart` 15/15，且 `npm run verify` 全绿、其余既有 E2E 不退化。
  6. 例外只覆盖已登记的 B-1/B-2/B-3，不扩展到其他脚本；本阶段结束后红线自动恢复，新增改动需重新定稿。

## 1. 阶段目标

让扩展从「能下载」变成「日常好用」：不必来回切标签页找资源、能一次下多条、文件名与目录可预期、并发可调、只要声音时不必下整段视频。全部能力复用现有四引擎，只新增入口、编排与展示。

## 2. 公共契约

四个角色共同遵守以下契约；契约变更必须同步本文件与上游文档。

### C-A 跨标签页媒体快照

```ts
// 请求
{ type: "GET_ALL_TAB_MEDIA" }
// 响应
{
  ok: true;
  sessionStartedAt: number;               // Background 启动时间，用于识别「本会话」
  tabs: Array<{
    tabId: number;
    pageUrl: string;
    pageTitle: string;
    videos: DetectedVideo[];              // 复用现有类型
    updatedAt: number;
  }>;
}
```

约束：只读、纯内存数据（`tabMedia`），不写库；Worker 重启后 `tabs` 可为空，UI 以 `sessionStartedAt` 判断并提示「本会话检测结果已重置」。

### C-B 批量下载

```ts
{ type: "BULK_DOWNLOAD"; tabId: number; items: BulkItem[] }

interface BulkItem {
  url: string;
  kind: "file" | "hls" | "dash" | "mse" | "unknown" | "live";
  filenameStem: string;
  filenameStemIsSuggested?: boolean;      // true=前端建议名，后台应用 C-D 命名规则；false/缺省=用户手动名
  tabId?: number;                         // 归属标签页；缺省继承消息级 tabId（供 C-D 解析 pageHost）
  variantUri?: string | null;             // HLS / live（录制变体）
  videoRepresentationId?: string | null;  // DASH
  audioRepresentationId?: string | null;  // DASH
  audioOnly?: boolean;                    // 见 C-E；kind 为 live 时忽略
}

// 响应
{ ok: true; results: Array<
  { url: string; ok: true; taskId: string; reused?: boolean } |
  { url: string; ok: false; error: string; code?: "LICENSE_REQUIRED" }
> }
```

约束：

1. 逐条独立创建任务，不整体回滚；许可证门控逐条判断，**单条门控失败不得中断整批**。
2. `kind: "live"` 路由到 `START_LIVE_RECORDING`，占**直播池**（上限 2），与 Direct/HLS/DASH 共用的点播池互不影响；不得为凑批量把直播静默降级为点播或直接拒绝整批。
3. `audioOnly` 仅对 file/hls/dash/mse 生效；`kind: "live"` 时忽略该字段（不报错、不录制纯音频）。
4. 混合批次按 `items` 顺序逐条派发；「顺序一致」只约束同一池内的准入顺序，两池之间不保证先后。
5. `BulkItem.tabId?` 为**新增可选字段（向后兼容）**：跨标签页批量时逐条携带归属标签页，供 C-D 解析 `pageHost`；缺省继承消息级 `tabId`。旧调用方不带该字段时行为不变。
6. **命名来源**：`filenameStemIsSuggested === true` → 后台按 C-D 规则解析文件名，`filenameStem` 仅在规则产出为空时兜底；`false`/缺省 → 视为用户手动名，规则**只提供 `folder`，不改名**。单条与直播提交见 C-H，两处共用同一优先级实现。
7. **去重与计数**：后台仍按 `url + kind` 去重或复用活动任务；命中已有任务时返回同一 `taskId` 且 `reused: true`，前端必须计为「已存在（复用）」而不是「新建成功」。前端提交前也应按 `url + kind` 折叠重复选择，避免把重复项当成两条成功。

### C-C 设置键（`chrome.storage.local`）

| 键 | 类型 | 缺省 | 说明 |
| --- | --- | --- | --- |
| `namingRules` | `NamingRule[]` | `[]` | 按域名命名规则 |
| `downloadFolder` | `string` | `"VideoDownloader"` | 相对浏览器下载目录的子目录 |
| `vodConcurrency` | `number \| undefined` | `undefined`（未设置） | 未设置时使用**档位上限**（免费 1 / 会员 2 / 高级 3）；用户显式设置后夹紧到 `[1, 档位上限]`。**不得以固定值 2 作为缺省**，否则高级档会从 3 被降为 2 |

沿用既有键：`mediaListView`、`mediaBlacklistDomains`、`autoNetworkDetection`、`liveVolumeSettings`、`licenseState`、`uiLang`。

### C-D 命名规则模型

```ts
interface NamingRule {
  hostname: string;   // 播放页或媒体域名，精确或父域匹配（如 example.com 命中 a.example.com）
  source: "video-title" | "page-title" | "url" | "template";
  template?: string;  // 支持 {title} {pageTitle} {site} {date} {quality} {index}
  folder?: string;    // 覆盖 downloadFolder
}
```

**hostname 匹配口径（定稿）**

| 步骤 | 规则 |
| --- | --- |
| 1 | 取两个候选：`pageHost` = 该任务**所属标签页顶层页面 URL** 的 hostname（`tabMedia` 中 `frameId = 0` 的 `pageUrl`）；`mediaHost` = 媒体资源 URL 的 hostname |
| 2 | 第一轮只用 `pageHost` 匹配（精确或父域），命中多条取最长 `hostname` 后**停止**，不再看媒体域名 |
| 3 | 第一轮未命中，第二轮才用 `mediaHost` 匹配，规则同上 |
| 4 | 两轮均未命中 → 走默认命名 `suggestedFilenameStem`；`folder` 随命中规则解析 |
| 5 | `pageHost` 不可用（detached / 标签页已关闭 / 非 `http(s)`）→ 跳过第一轮，直接第二轮 |

补充约束：

- **不跨轮比较长度**：页面域名规则永远优先于 CDN 域名规则，避免 `googlevideo.com` 这类通用 CDN 规则覆盖 `youtube.com` 的站点规则；同一轮内才取最长匹配。
- 示例：播放页 `youtube.com` + 媒体 `rr1---sn-xx.googlevideo.com` → 命中 `youtube.com`；若只配了 `googlevideo.com` 且无页面规则，则第二轮命中。
- 模板变量 `{site}` 取 `pageHost`，不可用时取 `mediaHost`。
- 批量下载按每条 item 的归属标签页解析页面 URL；`BulkItem.tabId?` 缺省继承消息级 `tabId`（见 C-B）。
- **命名来源优先级**：用户手动名（`filenameStemIsSuggested` 为 `false`/缺省）> 规则 `source`/`template` > 前端建议名（`filenameStemIsSuggested: true` 时作为规则产出的兜底）> 内置默认名。目录（`folder`）始终按规则解析，与命名来源无关。

结果一律经 `cleanFilenameStem` 清洗；空结果回落 `"video"`；`folder` 非法或为空时回落 `downloadFolder`。

### C-E 仅音频

- 请求参数：`START_HLS_DOWNLOAD` / `START_DASH_DOWNLOAD` / `START_MSE_DOWNLOAD` 增加可选 `audioOnly?: true`。
- 任务记录：HLS/DASH/Direct 任务增加可选 `audioOnly?: boolean`，缺省即现有行为；**不升 IndexedDB 版本**。
- **导出后缀（按模式区分，终稿）**：

| 场景（判定键：本次导出是否会产生视频产物） | fMP4 音轨 | TS 音轨 | 裸 AAC 分片 |
| --- | --- | --- | --- |
| 无视频产物：`audioOnly: true` | `<stem>.m4a` | `<stem>.audio.ts` | `<stem>.aac` |
| 无视频产物：源本身纯音频（如 DASH 仅有 audio AdaptationSet），未显式开启 `audioOnly` | `<stem>.m4a` | `<stem>.audio.ts` | `<stem>.aac` |
| 有视频产物且音轨单独另存（双轨未复用、`audioOnly` 未开启） | `<stem>.audio.m4a`（**保持既有**） | `<stem>.audio.ts`（保持既有） | `<stem>.audio.aac`（确认沿用） |

  规则理由：`.m4a` 自身即纯音频容器语义，无需再挂 `.audio`；`.ts` 不能自证是音轨，保留 `.audio` 标记避免与视频 TS 混淆。双轨回退会产生同名视频产物（`.ts`/`.mp4`），`.audio` 标记是防撞名手段，必须保留。
- **裸 AAC 双轨另存为 `.audio.aac`（逐字确认）**：此处 `.audio` 是**模式标记**（让「仅音频」与「双轨另存」在文件名上可区分），不是防撞名——视频产物不会产出 `.aac`。取舍上「双轨另存一律带 `.audio`」的一致性优先于「能省则省」，也避免改动既有落盘名。
- **DASH 纯音频清单自动落 `.m4a`（逐字确认）**：源本身无视频轨时，即便 `audioOnly` 为 `false`，也按「无视频产物」命名 `<stem>.m4a`。UI 需标注为「纯音频源」，不得暗示用户开启了「仅音频」开关；任务记录可保持 `audioOnly: false`，后缀只由产物维度决定。
- **e2e 影响**：`e2e/v025c.mjs` C2 属「双轨未复用、音轨另存」场景，`podcast.audio.m4a` 断言**不在本次改动范围**，红线无例外；若实现把双轨回退也改成了 `.m4a`，属实现偏差，需回退。
- 文案：统一「仅音频（原格式）」，不得出现 `.mp3` 承诺。

### C-F 统一下载路径

新增纯函数（建议 `src/services/downloadPath.ts`）：

```ts
buildDownloadPath(input: {
  folder?: string;        // 已解析的目录（规则 folder > downloadFolder > "VideoDownloader"）
  stem: string;           // 已清洗的文件名主体
  ext: string;            // 不含点，如 "mp4" / "ts" / "m4a" / "aac"
}): string                // 返回 "folder/stem.ext"，供 chrome.downloads.download 的 filename
```

所有产物（直链、HLS 主文件与音轨、DASH 主文件与音轨、直播单文件与分卷）必须经此函数；不得再出现硬编码 `VideoDownloader/${leaf}`。

### C-G 设置生效方式

设置统一由 Popup 写 `chrome.storage.local`，Background 监听 `storage.onChanged` 生效：

- **并发（`vodConcurrency`）**：`tierCap = TIER_VOD_CONCURRENCY[tier]`；`effective = clamp(stored ?? tierCap, 1, tierCap)`。
  - **未设置（`undefined`）→ 等于档位上限**，与当前行为一致（免费 1 / 会员 2 / 高级 3），不得写入默认值、不得把 2 当缺省。
  - 显式设置后只夹紧、不静默改写存储；用户在 UI 点「恢复默认」时**删除该键**，回到随档位上限。
  - 档位变化（激活/到期/降级）时重新解析：未设置者自动跟随新上限；已设置者按新上限夹紧。
  - 只影响后续准入，不打断在途任务。
- `namingRules` / `downloadFolder` → 下一次任务创建时读取，不回溯改已入队任务。

### C-H 单条与直播提交的命名标记

`START_HLS_DOWNLOAD` / `START_DASH_DOWNLOAD` / `START_DIRECT_CHROME_DOWNLOAD` / `START_LIVE_RECORDING` **统一新增可选字段** `filenameStemIsSuggested?: boolean`，语义与 C-B 第 6 条完全一致：

| `filenameStem` | 标记 | 行为 |
| --- | --- | --- |
| 空 / 未传 | 任意 | 走 C-D 规则；规则产出为空 → 内置默认名（无手动名可保） |
| 有值 | `true` | **建议名**：走 C-D 规则；规则产出为空 → 用该值兜底 |
| 有值 | `false` / 缺省 | **手动名**：不改名，仅应用规则的 `folder` |

约束：

1. **缺省值为 `false`**：保持「有草稿即手动名」的既有语义，兼容未更新的调用方（后台内部调用、既有 e2e 脚本），不因新增字段产生行为变化。
2. 因此**三处 UI 提交点必须显式传值**：卡片下载、直播录制入口、批量提交（C-B 的 `BulkItem`）。未编辑文件名 → `true`，用户编辑过 → `false` 或不传。
3. 单条与批量共用同一解析实现，不得各写一套；目录（`folder`）在任何分支都按规则解析。
4. **D-1 回归**：直播入口未手输文件名时，`video-title` / `page-title` / 模板规则必须接管文件名，而非只接管目录。

## 3. 里程碑与依赖

```text
M1 设置层（可并行）
  CORE-3 命名解析 ─┐
  CORE-4 目录前缀 ─┼─▶ FE-3 命名与目录编辑器 ─▶ QA-1 单测 / QA-3 回归
  CORE-5 并发夹紧 ─┴─▶ FE-4 并发设置项

M2 发现与批量（CORE-1 与 CORE-2 可并行）
  CORE-1 跨标签页查询 ─▶ FE-1 视图与分组 ─┐
  CORE-2 批量编排     ─▶ FE-2 多选与操作条 ┼─▶ FE-6 批量结果汇总 ─▶ QA-2 E2E
  CORE-4 命名解析     ─▶ FE-7 命名标记透传（D-1 回归）

M3 仅音频（依赖 M1 的路径函数）
  MED-1 HLS 音轨 ─┐
  MED-2 DASH 音轨 ┼─▶ CORE-6 audioOnly 透传与持久化 ─▶ FE-5 卡片开关 ─▶ QA-4 E2E
  MED-3 MSE 音轨 ─┤
  MED-4 后缀与导出 ┘

M4 收尾
  QA-5 红线与权限回归 → QA-6 文档/文案/发布门禁
```

## 4. 前端界面（FE）

#### FE-1 跨标签页视图

- **目标**：弹窗顶部提供「当前页 / 全部标签页」切换；全部视图按标签页分组（favicon、标题、计数），点击组头跳转该标签页。
- **涉及**：`src/App.tsx`（视图状态、数据拉取）、`src/components/VideoList.tsx`（分组渲染）、`src/index.css`（分组与分段控件样式）。
- **接口**：C-A。
- **依赖**：CORE-1。
- **规模**：M。
- **验收**：
  - 3 个标签页各检测到媒体时，分组与计数正确，组内卡片可正常下载。
  - 关闭某标签页后该组消失；Worker 重启后显示「本会话检测结果已重置」而非空白列表。
  - 分组折叠状态只存内存，刷新弹窗重置；不得引入新存储键。

#### FE-2 多选与批量操作条

- **目标**：卡片支持多选；选中后列表顶部出现操作条（已选 N 条 / 下载所选 / 取消选择）；全选仅作用于当前可见结果。
- **涉及**：`src/App.tsx`（选择集合、提交）、`src/components/VideoList.tsx`、`src/components/VideoCard.tsx`（复选框、禁用态）。
- **接口**：C-B。
- **依赖**：CORE-2。
- **规模**：M。
- **验收**：
  - 选择 5 条混合类型（含至少 1 条 `live`）提交后，逐条回执可见，失败条目仍保持选中可重试。
  - 非会员批量含直播时，直播条目单独返回 `LICENSE_REQUIRED` 与文案，**同批其余条目照常入队**，不得整批失败或静默剔除直播。
  - **提交前去重**：跨标签页选中同一媒体（`url + kind` 相同）两次时折叠为 1 条，操作条提示「已合并 N 条重复」，只产生 1 个任务。
  - **计数口径**：汇总区分「新建 / 已存在（`reused`）/ 失败」三类；`reused` 不得计入新建，也不得把两条选择都移除后只剩一条任务却显示两条成功。
  - **命名标记**：未手动改名的条目标记 `filenameStemIsSuggested: true`，用户编辑过的为 `false`/缺省；两者可同批混合提交。
  - 下载中的卡片不可重复勾选；直播条目计入直播池而非点播池的「已选 N 条」计数说明中需分别呈现。
  - 刷新弹窗后选择态清空，任务在「其他下载任务」中仍在。

#### FE-3 命名与目录设置

- **目标**：设置面板新增「命名与保存位置」折叠块：规则列表（hostname / 来源 / 模板 / 目录）、新增与删除、当前页示例预览、下载目录输入、恢复默认。规则说明需写明「**按播放页域名匹配，媒体在 CDN 域名时同样生效；页面域名未命中才回退媒体域名**」。
- **涉及**：`src/App.tsx`、`src/index.css`、`src/services/uiI18n*.ts`（新增文案）。
- **接口**：C-C、C-D。
- **依赖**：CORE-3、CORE-4。
- **规模**：M。
- **验收**：
  - 规则按 C-D 两轮口径生效：播放页域名优先、命中即停；同轮取最长匹配；页面 URL 不可用时回退媒体域名。
  - 在 `youtube.com` 播放页添加规则（媒体在 `googlevideo.com`）后，预览示例即命中该规则；只添加 CDN 域名时，预览提示其为「回退规则」。
  - 编辑器提供「使用当前页面域名」快捷填入，并展示该页面已检测媒体的媒体域名供对照。
  - 模板产生空结果或非法字符时，预览显示回落后的文件名；目录仅接受相对路径，非法值就地提示且不写入存储。
  - **建议名 vs 手动名**：未编辑卡片提交时 `filenameStemIsSuggested: true`，后台规则生效（`video-title`/`page-title`/模板均改变文件名）；用户编辑过的条目为 `false`，保留用户输入但目录仍按规则。
  - 预览区分两种状态：建议名显示「规则生效后的最终名」，手动名显示「仅目录生效，文件名保持不变」。

#### FE-4 并发设置项

- **目标**：设置面板新增并发任务数（1..档位上限）。**未设置时显示档位上限并标注「默认（随档位）」**，不写入存储；用户可显式设置，「恢复默认」删除该键。非会员上限 1、会员 2、高级 3；超上限自动夹紧并提示。
- **涉及**：`src/App.tsx`、`src/services/license.ts`（复用常量）、`src/index.css`。
- **接口**：C-C、C-G。
- **依赖**：CORE-5。
- **规模**：S。
- **验收**：
  - 高级档首次打开显示 3（**不是 2**），会员 2，免费 1；此时 `chrome.storage.local` 中不存在 `vodConcurrency`。
  - 免费用户显式选 3 → 生效值 1 并提示，但存储保留用户选择（不改写）；升级为高级后自动恢复为 3。
  - 「恢复默认」删除该键，显示与生效值回到档位上限。
  - 档位升降时上限与当前值实时更新；修改不打断在途任务，下一次准入生效。

#### FE-5 卡片「仅音频（原格式）」

- **目标**：HLS 有独立音轨、DASH 有 audio Representation、MSE 音频轨时显示开关；切换后清晰度选择与提交参数联动；无音轨时禁用并说明。
- **涉及**：`src/components/VideoCard.tsx`、`src/App.tsx`（提交参数）、`src/services/uiI18n*.ts`。
- **接口**：C-E。
- **依赖**：CORE-6、MED-1～MED-3。
- **规模**：M。
- **验收**：
  - 开关开启后按钮文案与提交参数一致；产物后缀符合 C-E。
  - 页面与商店文案中不出现 `.mp3` 承诺；开关在无音轨时不可点击且有原因提示。

#### FE-6 批量结果汇总

- **目标**：批量提交后展示汇总（成功 N / 失败 M），失败条目可展开查看原因并可单独重试。
- **涉及**：`src/App.tsx`、`src/components/VideoList.tsx`、`src/services/taskProgress.ts`（错误归一化复用）。
- **接口**：C-B 的 `results`。
- **依赖**：FE-2。
- **规模**：S。
- **验收**：失败原因逐条可读；重试只对失败项发起；汇总在任务开始后不覆盖任务状态。

#### FE-7 命名标记透传（D-1 回归）

- **目标**：卡片下载、直播录制入口、批量提交三处统一按「用户是否编辑过文件名」传 `filenameStemIsSuggested`：未编辑 → `true`，编辑过 → `false`/不传。修掉直播未手输文件名时命名规则不接管文件名的 D-1 缺陷。
- **涉及**：`src/App.tsx`（卡片草稿状态与 `START_*` 调用点）、`src/components/VideoList.tsx`（批量组装 `bulkItemFromDraft`）、`src/types/video.ts`（消息类型加可选字段）。
- **接口**：C-H、C-B 第 6 条。
- **依赖**：CORE-4（解析已具备）、CORE-3。
- **规模**：S。
- **验收**：
  - 直播入口保持默认文件名不编辑时，`video-title` / `page-title` / 模板规则生效，落盘名为规则产物（目录同时生效）。
  - 直播手改名后提交，规则不覆盖手动名，但目录仍按规则；卡片与批量三处行为一致。
  - 未编辑时不显示为「手动名」；刷新弹窗后草稿清空，再次提交恢复为建议名（`true`）。
  - 缺省不传字段的旧调用路径行为不变（规则只接管目录）。

## 5. 扩展核心（CORE）

#### CORE-1 跨标签页媒体快照查询

- **目标**：新增只读消息 `GET_ALL_TAB_MEDIA`，复用 `aggregateTabMedia` 输出各标签页快照；不写库、不改角标逻辑。
- **涉及**：`src/background.ts`（消息分支、`tabMedia` 读取）、`src/types/video.ts`（消息与响应类型）。
- **接口**：C-A。
- **依赖**：无。
- **规模**：S。
- **验收**：
  - 多标签页、多帧场景下计数与当前页查询一致；关闭标签页后不再返回该组。
  - 查询本身不触发派发、恢复或任何写入；Worker 重启后返回空数组且 `sessionStartedAt` 更新。

#### CORE-2 批量下载编排

- **目标**：新增 `BULK_DOWNLOAD`，按 `items` 顺序逐条路由：`kind: "live"` → `startLiveRecording`（直播池），其余 → `startHlsDownload` / `startDashDownload` / `startDirectChromeDownload`（点播池），逐条返回回执。
- **涉及**：`src/background.ts`、`src/services/taskQueue.ts`（只读复用准入）、`src/types/task.ts`（如需类型）。
- **接口**：C-B（含 `live`）。
- **依赖**：无（可与 CORE-1 并行）。
- **规模**：M。
- **验收**：
  - 5 条提交后点播池不超上限，其余进入 `queued`；点播池内准入顺序与 `items` 相对顺序一致。
  - `kind: "live"` 占直播池、不占点播槽；非会员的直播条目返回 `LICENSE_REQUIRED`，同批其它条目照常创建。
  - 单条清单解析失败只影响该条；已入队任务不被回滚；错误码与文案明确。
  - 直播条目不会被静默转成点播、也不会因门控失败被静默丢弃。
  - **去重回执**：`url + kind` 命中已有活动任务时复用同一 `taskId` 并返回 `reused: true`，不新建第二个任务；`results` 条数与去重后 `items` 一致、顺序一致。
  - **命名透传**：`filenameStemIsSuggested` 原样交给 CORE-4 解析，不在编排层改写；单条命名解析失败只回落默认名，不阻断任务创建。

#### CORE-3 命名规则解析服务

- **目标**：新增纯函数模块，完成 hostname 匹配（页面域名优先、媒体域名回退）、来源解析、模板替换、清洗与回落。
- **涉及**：新增 `src/services/namingRules.ts` + 单测；复用 `src/types/video.ts` 的 `cleanFilenameStem`、`stripPageTitleSuffix`。
- **接口**：C-D、C-F。
- **依赖**：无。
- **规模**：M。
- **验收**：
  - 函数入参为 `{ rules, pageUrl?, mediaUrl, meta }`；内部按 C-D 两轮匹配：`pageHost` 优先、命中即停，未命中再用 `mediaHost`。
  - 播放页 `youtube.com` + 媒体 `rr1---sn-xx.googlevideo.com`，仅配 `youtube.com` 规则 → 命中；仅配 `googlevideo.com` 规则 → 第二轮命中；两者都配 → 命中 `youtube.com`（不跨轮比长度）。
  - 精确与父域匹配、同轮最长匹配、非法规则（空 hostname、未知 source）被忽略。
  - `pageUrl` 缺失、为空或非 `http(s)` → 只走媒体域名一轮，不抛错。
  - 模板变量缺失时按空串处理且最终回落默认名；输出长度仍受 180 字节限制。

#### CORE-4 统一下载路径与目录

- **目标**：替换硬编码前缀，四引擎与直播分卷统一走 `buildDownloadPath`；并在**创建任务时**解析命名所需的 `pageHost`（页面 URL 优先、媒体域名回退），把最终 `folder + stem` 固定写入任务记录。
- **涉及**：`src/background.ts`（原生下载调用点、从 `tabMedia` 取该标签页 `frameId = 0` 的 `pageUrl`、调用 CORE-3 解析）、`src/offscreen.ts`（仅按已存 `stem/folder` 生成主文件与分卷名，不重新匹配规则）、新增 `src/services/downloadPath.ts` + 单测。
- **接口**：C-C、C-D、C-F。
- **依赖**：CORE-3；页面 URL 来源依赖 `tabMedia`（CORE-1 只读复用）。
- **规模**：M。
- **验收**：
  - 直链、HLS、DASH、直播、独立音轨、分卷产物的 `filename` 均带配置目录。
  - 命名**只解析一次**：同一任务在暂停/重启/重新导出后产物名不变，不因规则改动或页面状态变化重新匹配；旧任务缺少记录时回落默认命名。
  - **建议名 vs 手动名**：`filenameStemIsSuggested: true` 时按 C-D 规则产出文件名（规则为空才用 `filenameStem` 兜底）；`false`/缺省时保留 `filenameStem` 原名，**只应用规则的 `folder`**；两者都仍受 `cleanFilenameStem` 与 180 字节限制。
  - **单条与直播同口径**：`START_*`（含 `START_LIVE_RECORDING`）按 C-H 解析，与批量共用同一实现；直播未手输文件名且传 `true` 时规则接管文件名（D-1 回归）。
  - `filenameStem` 为空/未传时直接走规则，不看标记；规则也为空则落内置默认名。
  - 页面域名优先命中：播放页 `youtube.com` + CDN 媒体 → 使用 `youtube.com` 规则；标签页已关闭/detached/pageUrl 非 `http(s)` → 回退媒体域名，不报错。
  - 目录含非法字符或为空时回落 `VideoDownloader`；不产生空文件名或绝对路径。
  - 既有 `exportReconcile` 对账仍能按文件名匹配（含 Chrome ` (1)` 后缀）。

#### CORE-5 并发设置生效

- **目标**：`vodConcurrency` 未设置时直接使用档位上限（免费 1 / 会员 2 / 高级 3），**不写入默认值**；显式设置时夹紧；监听 `storage.onChanged` 与档位变化重新解析。直播池保持 2。
- **涉及**：`src/background.ts`（`storage.onChanged`、启动时解析）、`src/services/license.ts`（上限常量）。
- **接口**：C-C、C-G。
- **依赖**：无。
- **规模**：S。
- **验收**：
  - 无存储键时：免费 1、会员 2、高级 3（**高级必须为 3，不得回落为 2**）。
  - 高级显式设 3 → 3；免费显式设 3 → 生效 1，但存储仍保留 3；升级后自动生效 3。
  - 删除键（恢复默认）→ 生效值回到档位上限。
  - 调整不改变已运行任务与等待队列顺序；档位降级后在途任务不被打断。
  - **回归要求**：第 1 批若已把 `src/background.test.ts` 中两处「3 → 2」的旧断言改掉（按旧契约缺省 2），需回退为 3，并在用例注释写明「未设置时使用档位上限」。若尚未改动则保持 3，不得新增「缺省 2」的断言。

#### CORE-6 `audioOnly` 透传与持久化

- **目标**：三种启动消息透传 `audioOnly`，写入对应任务记录，并在恢复时沿用。
- **涉及**：`src/background.ts`、`src/offscreen.ts`（启动参数）、`src/types/download.ts`、`src/types/dash.ts`、`src/types/live.ts`（如涉及）、`src/services/hlsStorage.ts`（仅加可选字段）。
- **接口**：C-E。
- **依赖**：MED-1～MED-3 的参数约定。
- **规模**：M。
- **验收**：
  - 旧记录（无该字段）恢复行为与当前完全一致；不需 DB 版本升级。
  - 重启后「继续」仍按 `audioOnly` 执行，不回落到视频轨。
  - 删除/清理路径不因新字段报错。

## 6. 媒体协议（MED）

#### MED-1 HLS 仅音频下载与导出

- **目标**：`audioOnly` 时只解析并下载 `EXT-X-MEDIA TYPE=AUDIO` 的 rendition 清单，跳过视频 Variant。
- **涉及**：`src/services/hlsSelection.ts`、`src/services/hlsAudio.ts`、`src/services/hlsDownloader.ts`、`src/offscreen.ts`、`src/services/hlsMerger.ts`。
- **接口**：C-E。
- **依赖**：无（与 CORE-6 并行，参数先按 C-E 约定）。
- **规模**：L。
- **验收**：
  - 网络面板只出现音频分片请求（无视频分片）；产物可被 FFprobe 识别为纯音频轨。
  - fMP4 音轨导出 `.m4a` 后可直接播放；TS 音轨导出 `.audio.ts` 与源分片逐字节一致。
  - 无独立音轨时，启动入口返回明确错误，不降级偷下视频。

#### MED-2 DASH 仅音频下载与导出

- **目标**：`audioOnly` 时只下载所选（或最高码率）audio Representation，导出单独音轨。
- **涉及**：`src/services/dashSelection.ts`、`src/services/dashPlan.ts`、`src/services/dashMerge.ts`、`src/offscreen.ts`。
- **接口**：C-E。
- **依赖**：无。
- **规模**：M。
- **验收**：
  - 不请求视频 Representation；导出产物为纯音频 MP4（`.m4a`）且可解码。
  - `dashMerge` 在音频轨缺失（仅视频）或视频轨缺失（仅音频）时不误判失败、不重复保存。
  - 既有双轨流程与导出产物回归不变。

#### MED-3 MSE 音频轨单轨下载

- **目标**：`mseTrack === "audio"` 的分片在 `audioOnly` 下走单轨合成清单并导出 `.m4a`。
- **涉及**：`src/services/mseProbe.ts`、`src/services/mseManifest.ts`、`src/services/trackMerge.ts`、`src/offscreen.ts`。
- **接口**：C-E。
- **依赖**：无。
- **规模**：M。
- **验收**：
  - 单音频 MSE 资源可完成下载与导出；不触发双轨复用分支。
  - 探测失败的样本仍按现有规则拒绝，不因新参数放宽。

#### MED-4 导出后缀与完整性

- **目标**：按 C-E 规则（判定键＝是否产生视频产物）确定后缀：无视频产物为 `.m4a` / `.audio.ts` / `.aac`；有视频产物且音轨另存为 `.audio.m4a` / `.audio.ts` / `.audio.aac` 不变。同时保证完整性校验与单次保存语义不变。
- **涉及**：`src/services/downloadPath.ts`（与 CORE-4 共用）、`src/offscreen.ts`、`src/services/exportReconcile.ts`。
- **接口**：C-E、C-F。
- **依赖**：CORE-3、CORE-4。
- **规模**：S。
- **验收**：
  - `audioOnly: true` 的 fMP4 音轨导出为 `<stem>.m4a`；TS 音轨 `.audio.ts`；裸 AAC `.aac`。
  - **双轨回退不变**：视频 + 独立音轨分别导出时仍为 `<stem>.audio.m4a` / `<stem>.audio.ts` / `<stem>.audio.aac`（裸 AAC 保留 `.audio` 模式标记），`e2e/v025c.mjs` 的 `podcast.audio.m4a` 断言原样通过。
  - **纯音频源**：DASH 仅有 audio AdaptationSet 时，`audioOnly: false` 也落 `<stem>.m4a`；任务记录仍为 `audioOnly: false`，UI 标注「纯音频源」。
  - 后缀只由「是否产生视频产物 + 源容器」决定，不受命名规则、目录设置影响。
  - 同一任务重复导出不产生第二个文件；保存待确认时仍不自动重存。
  - 音频产物同样校验字节数与哈希（沿用现有导出记录字段）。

## 7. 测试发布（QA）

#### QA-1 设置层单测

- **目标**：覆盖命名规则、路径拼接、并发夹紧。
- **涉及**：`src/services/namingRules.test.ts`、`src/services/downloadPath.test.ts`、`src/services/taskQueue.test.ts`、`src/background.test.ts`。
- **依赖**：CORE-3、CORE-4、CORE-5。
- **规模**：M。
- **验收**：父域匹配、最长匹配、非法模板、目录清洗、档位夹紧、旧设置缺省各有用例；`npm run typecheck` 与 `npm test` 全绿。

#### QA-2 跨标签页与批量 E2E

- **目标**：真实浏览器验证 3 标签页快照、关闭标签页、Worker 重启、批量提交与部分失败。
- **涉及**：新增 `e2e/` 脚本（命名建议 `v060-cross-tab.mjs`、`v060-bulk-download.mjs`，最终以测试发布角色命名为准）、`e2e/lib.mjs` 复用。
- **依赖**：CORE-1、CORE-2、FE-1、FE-2、FE-6。
- **规模**：L。
- **验收**：
  - Chrome 与 Edge 各跑通；断言的池上限、回执条数、任务数来自真实 UI 与 IDB/队列查询，不只比对文案。
  - Worker 重启场景下不出现重复任务或重复原生下载。

#### QA-3 命名/目录/并发回归

- **目标**：验证四引擎与直播分卷的落盘目录与文件名，确认 `exportReconcile` 不受影响。
- **涉及**：扩展现有 `e2e/v033-direct.mjs`、`e2e/v05-live-volume.mjs` 断言（仅新增用例，不改既有断言）、新增命名规则用例。
- **依赖**：CORE-3、CORE-4、CORE-5、FE-3、FE-4、FE-7。
- **规模**：M。
- **验收**：
  - 产物路径与配置一致；重名时浏览器 ` (1)` 后缀仍能对账；权限清单未变。
  - **直播命名回归（D-1）**：直播任务保持默认名不编辑时，规则产出被采用（含 `{site}` 取自播放页域名）；手改名后规则不覆盖名字但目录仍生效。
  - 批量与单条在同一规则下产出一致；批量未编辑条目同样应用规则（C-B 第 6 条）。

#### QA-4 仅音频 E2E 与产物校验

- **目标**：HLS（TS/fMP4）、DASH、MSE 三条链路各验证「仅音频」，并回归双轨回退后缀未变。
- **涉及**：新增 `e2e/` 脚本（建议 `v060-audio-only.mjs`）、本地媒体夹具（`e2e/media/samples/` 或生成脚本）；**只新增脚本，不修改任何既有断言**。
- **依赖**：MED-1～MED-4、CORE-6、FE-5。
- **规模**：L。
- **验收**：
  - 网络请求中无视频分片；产物 FFprobe 仅含音频流、可解码。
  - 后缀按 C-E（判定键＝是否产生视频产物）：无视频产物 fMP4 → `<stem>.m4a`、TS → `.audio.ts`、裸 AAC → `.aac`；**有视频产物且音轨另存仍为 `<stem>.audio.m4a` / `.audio.ts` / `.audio.aac`**。
  - **纯音频源用例**：DASH 仅 audio AdaptationSet 且未开 `audioOnly` 时，产物为 `<stem>.m4a`，UI 显示「纯音频源」而非「仅音频已开启」。
  - **基线回归**：`e2e/v025c.mjs` 的 `podcast.audio.m4a` 断言原样通过，未作任何修改（本阶段不设 e2e 例外）。
  - 只产生 1 次原生下载；重启后继续仍为仅音频。
  - 文案与商店描述无 `.mp3` 承诺。

#### QA-5 红线与权限回归

- **目标**：确认阶段 1 未触碰红线。
- **涉及**：`src/manifestPermissions.test.ts`、`scripts/check-dist-manifest.mjs`、全量既有 E2E。
- **依赖**：M1–M3 全部完成。
- **规模**：M。
- **验收**：
  - `manifest.json` 与 `dist/manifest.json` 权限集合与基线一致；版本五处一致。
  - `npm run verify` 全绿；既有 E2E 不退化。
  - **默认要求**：`git diff -- e2e/` 为空。
  - **E-1 例外检查**（存在改动时必须全部满足，否则打回）：
    - `git diff --stat` 中只有 `e2e/` 文件，无 `src/`、`manifest.json`、`dist/`。
    - QA 报告含 E-1 登记表，且与 diff 逐条对应（缺陷编号、文件:行、类型、原值 → 新值、修复前失败证据）；未登记的改动一律视为越界。
    - `git diff -- e2e/` 中无删除的 `expect`、无 `skip`/`only`、无仅靠延长 `waitForTimeout` 掩盖竞态。
    - 夹具未改档位与录制时长语义：free 档并发用例仍以 free 档运行，未通过提档或调大并发绕过。
    - `v025c` 4/4、`v033-direct` 全过、`v034-worker-restart` 15/15。
  - **不受 E-1 覆盖**：`podcast.audio.m4a` 等「按产品口径改变的期望值」仍须与基线逐字一致；若出现此类改动，按红线打回。

#### QA-6 文档、文案与发布门禁

- **目标**：同步功能清单、CHANGELOG、商店文案与权限说明；落实发布版本 **0.6.0** 口径；输出阶段 1 验收记录。
- **涉及**：`README.md`、`CHANGELOG.md`、`package.json`、`manifest.json`、`docs/`（功能与实现方案、本任务书状态列）、商店素材（仓库外）。
- **依赖**：QA-1～QA-5。
- **规模**：S。
- **验收**：
  - **发布版本＝`0.6.0`**：版本文件已是 `0.6.0` 且 `CHANGELOG.md` 尚无 `[0.6.0]` 条目，说明该版本未发布，阶段 1 直接作为 `0.6.0` 内容发布，不跳号。前置检查：若发现 `0.6.0` 已有 tag / GitHub Release / 商店版本，则整体顺延为 `0.7.0`，`package.json`、`manifest.json`、`dist/manifest.json` 与 README 中的版本号、以及新增 e2e 脚本命名（`v060-*` → `v070-*`）同步调整，README 记录顺延原因。
  - `CHANGELOG.md` 新增 `[0.6.0]` 段落，只写已验收内容：跨标签页视图、批量下载、命名规则与目录、并发设置、仅音频（原格式）。语气沿用既有条目（陈述实现与边界，不写营销语），并保留「不绕过 DRM / 不转码」的限制说明。
  - `README.md` 的「当前源码与构建版本」由 `0.5.0` 更新为 `0.6.0`，功能段落补「仅音频（原格式）」并**不出现 `.mp3` 承诺**；Firefox 明确标注「尚未支持，PoC 中」。
  - CHANGELOG 与 README 不得把仅音频写成「音频转换」或「MP3 下载」；不得声称已上架商店（若仍未上架）。
  - 文档中「仅音频（原格式）」口径一致；路线图勾选阶段 1 六项。
  - 验收记录含浏览器版本、夹具、产物哈希与失败项清单；未通过项不得写成已通过。
  - **E-1 登记表**：若本阶段动过 `e2e/` 既有资产，验收报告必须附「测试资产修复（E-1）」表，逐条列出缺陷编号（B-1/B-2/B-3）、文件:行、改动类型、原值 → 新值、修复前失败日志摘要、修复后结果（`v025c` 4/4、`v033-direct` 全过、`v034-worker-restart` 15/15）。表格缺失或与 diff 不符，QA-5 不通过。

## 8. 完成定义（DoD）

一项任务只有在同时满足以下条件时才可标记完成：

1. 代码实现符合本文件契约，未改动红线项。
2. 新增逻辑有单测；新增浏览器行为有 E2E 或既有脚本扩展。
3. `npm run verify` 全绿；涉及 UI 的附弹窗截图或 E2E 证据。
4. 文档与文案同步（`README`、`CHANGELOG`、本任务书状态、上游方案文档）。
5. 无新增权限；无新增三方运行时依赖（如确需，单独走评审）。

## 9. 分派建议

| 顺序 | 可并行组 | 工作项 |
| --- | --- | --- |
| 第 1 批 | A | CORE-1、CORE-2、CORE-3、CORE-5 |
| 第 1 批 | B | MED-1、MED-2、MED-3（参数按 C-E 先行） |
| 第 2 批 | C | FE-1、FE-2、FE-3、FE-4、FE-5、FE-7（依赖第 1 批对应项） |
| 第 3 批 | D | CORE-4、CORE-6、MED-4（依赖 CORE-3 / MED-1～3） |
| 第 3 批 | E | FE-6、QA-1 |
| 第 4 批 | F | QA-2、QA-3、QA-4、QA-5、QA-6 |

> 同一角色同时承接多项时，优先保证「第 1 批 A 组」与「第 1 批 B 组」不被阻塞：CORE-1/2 与 MED-1～3 是后续所有 UI 与验收的前置。
