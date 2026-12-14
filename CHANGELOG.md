# 更新日志

本项目遵循[语义化版本](https://semver.org/lang/zh-CN/)，版本号同步维护于
[package.json](package.json) 与 [manifest.json](manifest.json)。
后续版本按日期倒序记录。

## [0.6.0] - 2026-12-14

### 新增
- 下载命名规则：支持页面标题、页面地址、站点、日期、清晰度、序号与未知值变量；支持按页面域名/媒体域名匹配模板及下载目录模板；逐段清理非法字符、Windows 保留名与控制字符，规则为空或非法时安全回落。
- 点播并发设置：按许可证档位夹紧（free 1、member 2、premium 3）；未设置时使用档位上限，显式设置不回写存储。
- 跨标签页汇总与批量下载：只读快照按标签页分组；支持跨标签页多选、批量提交、逐条回执与部分失败；同批重复 `url + kind` 自动合并并复用任务。
- 仅音频（原格式）：HLS TS、HLS fMP4、静态 DASH 与 MSE 音频轨只保留音轨，输出 `.audio.ts` 或 `.m4a`；不请求视频分片，不转码；Worker 重启后继续保持仅音频并可继续。
- 导出对账：同名导出按浏览器实际文件名回写并标记已保存，避免覆盖既有产物。

### 修复
- 修复直播录制在未手输文件名时未沿用命名规则模板的问题，录制分卷与点播使用同一套命名/目录规则。
- 修复测试资产中与当前 UI 语言、折叠文件名输入框及 free 档单槽并发不一致的定位与夹具；既有 `v025c`、`v033-direct`、`v034-worker-restart` 恢复通过，未修改产品权限或下载行为。

### 验收与限制（2026-12-14）
- Node.js 24.14.0 / npm 11.9.0：`npm run verify` 64 个测试文件、1189 通过、16 跳过、0 失败；构建与 `dist` 权限清单检查通过。
- Chrome 157.0.8103.38 / Edge 159.0.4402.55：跨标签页与批量 16/16；Chrome 仅音频 29/29；命名/目录/直播命名/对账 12/12；`v025c` 4/4、`v033-direct` 12/12、`v034-worker-restart` 18/18。
- 仅音频保持源格式，不承诺 MP3 输出；不绕过 DRM/CENC；本地夹具验收不代表商店审核或真实站点验证。

## [0.5.0] - 2026-12-09

### 新增
- 符合条件的单轨 fMP4 流式保存及 HLS 点播 / 静态 DASH 双 fMP4 轨增量合并，减少整份媒体在内存中的累积；不转码。
- HLS TS / fMP4 单轨直播自动分卷：默认关闭，录制开始时固定设置（默认 2048 MiB 或 30 分钟），达到任一阈值、时间线断点或初始化段变化时封卷，停止时保存末卷。逐卷记录保存状态，支持失败重试和待确认结果对账；保留源分片。独立音轨直播和旧单文件任务不自动分卷。

### 修复
- fMP4 直播分卷按初始化段 URI 与完整字节范围区分存储索引，避免同地址不同范围的初始化段互相覆盖。兼容清单中省略 `EXT-X-MAP` 范围偏移的写法，仅在同一份清单中紧邻的上一条 MAP 地址相同且范围已知时推算；其余明确拒绝，不跨刷新或媒体分片猜测偏移。这是兼容扩展，不是 RFC 8216 要求省略偏移。
- 对历史已落库且缺少 MAP 偏移的记录保留旧版按偏移 0 下载时的索引解释，不重新解释或修复已经下载的错误字节。
- 直播清单刷新后出现无法在同一份清单内推算偏移的隐式 `EXT-X-MAP` 时，录制立即以明确原因失败并停止，不再指数退避重试或跨刷新猜测偏移；显式 MAP 的刷新不受影响。
- 修复浏览器冷重启后直播「重新合并 / 重试保存」等控制动作因 Offscreen 文档不存在而静默失败的问题：派发到 Offscreen 前统一确保文档已创建，并新增回归单测。

### 验收与限制（2026-12-09）
- 使用 FFmpeg / FFprobe 9.1（`VD_TS_FFMPEG` / `VD_TS_FFPROBE`）的 `npm run verify`：50 个测试文件、920/920 通过、0 跳过；构建与五处版本一致性检查（0.5.0）通过。
- 真实 Chrome 159 / Edge 158 直播分卷专项各 23/23（长录 TS/fMP4、M1–M14、C0–C4、P0 刷新边界显式 / 隐式用例）。逐卷落盘产物 SHA-256 与源分片拼接逐字节一致；M1–M10、C4 另通过 FFmpeg 严格解码。音画同步按「相对源自身偏移的漂移」判据（<80ms）实测为 0ms；源自身的绝对首尾偏移（最大约 195ms）来自 25fps 视频与 AAC 帧间隔不可通约，非扩展引入。
- 0.4.0（tag `8afa932` 干净构建）→ 0.5.0 同 ID 原地升级双端 PASS：扩展 ID 不变，历史直播任务、分片字节与下载历史逐项保全，冷重启后仅通过 UI 完成导出且产物与源逐字节一致，恰好 1 条新增原生下载、媒体请求零重取。这是本地 unpacked 原位升级验证，不是商店更新验证。
- 测试使用本地媒体；未据此宣称真实站点或最大卷容量已通过。分卷不限制整场录制的累计存储占用，也不能补回已离开直播窗口的分片。详见 [README](README.md) 与 `v050-rc-acceptance-report.md`。

## [0.4.0] - 2026-12-07

### 新增
- **V0.4.0 流式保存原始 TS 与最终验收**：点播下载完成或直播录制结束后，符合条件的任务（分片齐全、时间线连续的单轨 MPEG-TS）可「流式保存原始 TS」——直接保存已下载分片，不转封装、不重新下载；不支持 fMP4、独立音轨、缺片或时间线断点。包含 OPFS 暂存与生产清理、保存意图日志与回执对账（「保存结果待确认」不自动重复保存）、Worker / Offscreen / 浏览器重启后的手动恢复。最终验收：`npm run verify` 800/800（44 个测试文件）；Chrome 158.0.8127.108 与 Edge 158.0.4370.45 故障矩阵各 27/27；双端四档容量（100 / 512 / 2048 / 5120 MiB）8/8 通过——5 GiB 档真实完成（输出 5,368,709,232 字节、SHA-256 双端一致、FFmpeg 完整解码 24,696 帧、原生下载恰好 1 次、无孤立暂存、内存与 OPFS 采样率 100%）。新增 `npm run e2e:v034:capacity-summary` 双端汇总审计（关键指标缺失即失败）。详见 `v04-rc-final-acceptance-report.md`。
- **V0.3.4-4 版本一致性校验**：`npm run check:dist-manifest` 由仅校验必要权限扩展为同时比对 `package.json`、源 `manifest.json`、`package-lock.json`（两处）与构建产物 `dist/manifest.json` 的版本，五处均为 `0.3.0` 时才通过，避免旧构建产物与拟发布资产错配。验证：`npm run verify` 通过，36 个文件 / 477 项；459（步骤 1）与 463（步骤 2）为不同阶段历史统计，不冒充本次。未创建 tag/release，`V0.3.4-x` 仍位于 `[未发布]`。
- **V0.3.4-3 最小导出恢复规则**：导出状态新增 `unknown`（已发起保存、结果未确认）与 `startedAt`；HLS / DASH / Live 在调用原生保存前先持久化 `saving` 意图并等待落库，保存回执按成功、待确认、失败三态映射，等待超时或消息异常不再直接判失败。重启恢复时把持久化的 `saving` 统一映射为 `unknown`，由 Background 按文件名（兼容 Chrome ` (1)` 后缀）与发起时间窗查询 `chrome.downloads.search` 对账：已完成归为已保存（优先，避免重复文件），进行中保持待确认，中断或无记录归为可重试失败；主文件与独立音轨分别处理。任务列表与卡片对待确认显示「保存结果待确认，可重试保存」，不自动重复保存，仍可删除或显式重试。验证：新增导出规则与恢复对账单测；`npm run verify` 通过，36 个文件 / 477 项；生命周期脚本 Edge 28/28 通过，Chromium 本轮在 Service Worker 事件检测阶段超时，待环境复核，Node `24.14.0`。
- **V0.3.4-2 退出提交屏障**：HLS / DASH 的暂停、取消与删除改为单任务屏障——先阻断新轮次并中止在途请求，再等待本轮执行、首次元数据提交、分片落库与 DASH 快照链，最后提交 `paused` / `canceled` 或删除；取消后迟到分片直接丢弃，DASH 以 `gen` 区分新旧轮次，删除失败恢复原状态并保留任务。未改动下载与封装核心逻辑。验证：新增 4 项屏障单测；`npm run verify` 通过，35 个文件 / 463 项；生命周期脚本在 Chromium `159.0.8154.6` 与 Edge `158.0.4370.45` 各 28/28，Worker 重启 Chromium 15/15，IndexedDB 删除失败两种浏览器各 5/5，Node `24.14.0`。
- **V0.3.4-1 派发三态与崩溃恢复的真机验收**：新增 `npm run e2e:v034:dispatch-recovery`，在真实浏览器中覆盖三类边界：Direct 原生下载被接受后仅终止 Service Worker（按 `chromeDownloadId` 重连，不产生第二个原生项）；Direct 已发起原生下载但 IndexedDB 未绑定 ID（恢复为「等待确认」，暂停/继续被拒绝，取消只放弃扩展跟踪）；HLS 回执丢失后 Worker 崩溃且本地记录仍为 `queued` 并带 `vdStartFailureIsolation` 标记（按快照接管、不重派、不释放槽位，完成时清除标记）。本项不修改下载逻辑：三态派发、派发前最小意图与 Direct 无原生 ID 拦截已在 `main@2bbe105` 中。验证：Chromium `159.0.8154.6` 与 Edge `158.0.4370.45` 各 30/30 通过；`npm run verify` 通过，35 个文件 / 459 项测试，Node `24.14.0`。
- **V0.3.4-0 版本与文档基线统一、Worker 单独重启验收**：`package.json`、源与构建 `manifest.json`、`package-lock.json` 统一为有效 SemVer `0.3.0`（原 `0.2.6.1` 不是有效 SemVer，lockfile 仍为 `0.2.6`）。架构、审查与路线图文档基线统一到 `2bbe105`，并分别记录审查 SHA、默认分支 SHA 与实测 SHA。新增 `npm run e2e:v034:worker-restart`：只终止扩展 Service Worker、保留 Offscreen 文档与在途下载，断言 Offscreen `documentId` 不变、下载继续写库、恢复后不重抓已存分片、运行槽位不超额、排队任务恰好派发一次。验证：干净环境 `npm ci && npm run verify` 通过，459/459 项测试、35 个文件；Playwright Chromium 与 Edge 上该脚本各 15/15、生命周期脚本各 28/28；Chrome 稳定版因品牌版移除 `--load-extension` 无法加载未打包扩展，未取得实测证据。
- **V0.3.3-H3-F 隔离标记生效与恢复错误收尾**：Manifest 增加 `storage` 权限，构建产物 `dist/manifest.json` 由 `npm run check:dist-manifest`（包含在 `npm run verify` 与 CI 中）断言含有该权限，避免隔离标记因缺少权限而静默失效。`chrome.storage.local` 不可用时，隔离标记读写会抛出明确错误，不再当成空表或写入成功。mark / clear 经同一队列串行化，并发失败不会互相覆盖。DASH 控制入口在 `restoreDashTasks()` 真正失败时返回「DASH 任务恢复失败：…」，不再继续操作或伪装成「任务不存在」。`e2e:v033:h3-restore` 收紧为：继续后必须实际请求所选 DASH 分片，以及必须实际请求直播低码率 Variant。（验证：`npm run verify` 通过，382/382 项测试，35 个文件）
- **V0.3.3-H3 恢复流程收尾**：DASH 的暂停 / 继续 / 取消 / 合并 / 导出 / 删除 / 启动入口在读写内存任务表前，都会先等待 `restoreDashTasks()` 完成，避免浏览器重启后 Offscreen 刚就绪、恢复尚未结束时点「继续」被误判为「任务不存在」。启动失败且 `failed` 状态未能写入 IndexedDB 时，会在 `chrome.storage.local`（键 `vdStartFailureIsolation`）写下隔离标记；hydrate 先检查标记，不再把仍为 `queued` 的记录重新入队或自动开始。IndexedDB 仍是失败状态的主存储：写入成功或稍后成功写成失败 / 取消 / 停止 / 删除后会清掉标记，不伪造 IndexedDB 写入成功。若隔离标记自己也写失败，只记警告，用户看到的仍是原来的持久化错误。README 删除了「DASH 任务只存在于当前会话、不能续传」的过时说明，并改掉 `src/offscreen.ts` 中相应旧注释。新增 `npm run e2e:v033:h3-restore`：真实浏览器关闭后立即继续 DASH，以及直播非默认 Variant 重启后继续。初始 IndexedDB 写入失败仍以真实启动入口的单元测试覆盖，未加容易抖动的浏览器故障注入钩子。（验证：`npm run verify` 通过，378/378 项测试，33 个文件）
- **V0.3.3-H2 恢复启动参数与持久化边界**：浏览器重启后，HLS / 直播会从 IndexedDB 任务记录恢复 `variantUri`，DASH 会恢复清晰度与音轨 ID，点「继续」时仍使用原来的选择，而不是默认轨道。HLS、DASH、直播的初始任务记录必须先成功写入 IndexedDB，才允许申请队列位置或开始下载；写入失败会返回明确错误，并回滚内存中的任务，避免出现重启后无法恢复的排队任务。若启动已经失败，但把状态写成 `failed` 也失败，会向用户返回该持久化错误，内存改为失败并释放槽位，本会话不再显示为排队；不伪造失败状态已落盘。完整重启后，若 IndexedDB 仍为 `queued`（因为失败状态没有写上），这条记录无法与尚未启动的正常排队区分，仍可能被自动拉起。`npm run e2e:v033:queue-persist` 增加 Q3：选择非默认 HLS Variant、排队并暂停、关闭浏览器后继续，断言仍请求原 Variant 且 IndexedDB 保留该 URI。（验证：`npm run verify` 通过，374/374 项测试，33 个文件）
- **V0.3.3-H 排队任务暂停 / 取消 / 停止与启动失败的状态持久化**：从未启动的 HLS / DASH / 直播任务在暂停、取消或停止后会把状态写入 IndexedDB；队列已分配但 Offscreen 派发失败时写入 `failed`。持久化失败则返回失败，内存保持与数据库一致，不会在数据库仍为 queued 时告诉用户操作成功。重启后暂停的任务保持暂停且不占槽、不自动开始，取消 / 停止 / 失败保持终态。新增 `npm run e2e:v033:queue-persist` 用关闭浏览器并复用用户目录验收。IndexedDB 删除失败 e2e 的 I0 把样本检测纳入断言。（验证：`npm run verify` 通过，367/367 项测试，33 个文件）
- **DASH 跨重启恢复、排队任务持久化、Offscreen 删除自检与 IndexedDB 删除失败浏览器验收**：DASH 任务写入独立的 `dashTasks` 存储（库版本 4→5），重启后终态记录仍在，进行中的任务停在「已暂停」不自动续传；尚未启动的 HLS / DASH / 直播排队任务会重新申请槽位。Offscreen 删除在获取锁之后会再检查自身任务状态，进行中的任务返回「进行中的任务不能删除」，且不改存储与内存。新增 `npm run e2e:v033:idb-delete` 验收删除失败后任务仍可操作并在刷新后保留。（验证：`npm run verify` 通过，359/359 项测试，33 个文件）
- **普通文件进入统一任务历史与点播队列（V0.3.3-Direct）**：Direct 仍用 `chrome.downloads` 传输文件，但会创建统一任务，出现在「下载任务（全部）」中，并占用与 HLS / DASH 相同的点播槽（默认 2）。完成 / 失败 / 取消后写入独立的 `directTasks` 存储，弹窗关闭或 Service Worker 重启后仍可看到；若浏览器里下载仍在进行，会按 `chromeDownloadId` 接回进度，不新建重复任务。删除按任务 ID，且先删持久化记录再清内存；不会删除已经保存到本地的文件。Direct 没有合并步骤，不提供「重新导出」。

- **DASH MPD 解析器（V0.3.1-A）**：把静态 MPD 解析为「轨道 + 初始化段 +
  已展开的分片列表」，下游不再处理模板。支持单 Period、fMP4、
  `BaseURL` 四级继承、`SegmentTemplate`（含 `SegmentTimeline` 与
  `r=-1`）、`SegmentList`、`$RepresentationID$` / `$Number$` / `$Time$` /
  `$Bandwidth$` 模板变量；`ContentProtection` 只记录（含 `default_KID`
  与 DRM 体系识别），不解密。
- 动态 MPD、多 Period、`SegmentBase` / `sidx`、WebM 容器、无法确定分片
  数量的模板一律抛 `DashParseError` 明确失败，不做降级。
- **DASH 清晰度选择与分片列表（V0.3.1-B）**：Popup 中 DASH 卡片展示 MPD 面板——
  视频清晰度 / 音轨单选（自动 = 最高码率）、分片列表（前 20 条，含序号 / 起点 /
  时长 / 路径）、初始化段与加密标记。Background 按 Tab + URL 抓取并缓存 MPD
  （12 秒超时、2 MB 上限、跟随重定向，以最终 URL 解析相对路径）。
- DASH 卡片头部改用清单里的分辨率与时长；大小字段标注为「清单」体积，
  不再把 MPD 文件大小当作媒体体积。
- **DASH 双轨分片下载（V0.3.1-C）**：视频轨与音频轨并行下载，复用 HLS 的
  `downloadSegments`（并发 4、重试 3 次、线性退避、暂停即中断在途请求），
  分片按 `[taskId, type, index]` 落 IndexedDB 并在写入后释放 Blob。
  进度按「视频 x/y · 音频 a/b」双轨展示，支持暂停 / 继续 / 取消。
- 新增 `src/services/dashPlan.ts`：把清单展开为「轨道 → 初始化段 + 分片」
  下载计划；加密（CENC）、空分片、纯音频清单一律拒绝，不做降级。
- Offscreen 启动时清理上一轮遗留的 `dash-*` 分片（C 阶段任务只活在内存，
  无任务记录的残留分片不会被任何任务引用）。
- **DASH 合并与导出（V0.3.1-D）**：新增 `src/services/dashMerge.ts`，从 IndexedDB
  读分片按序合并为 fMP4，有音轨时复用 `mp4Remux` 复为单个 MP4；下载完成后自动
  合并并落盘（`VideoDownloader/<清单名>.mp4`），失败可「重新合并 / 重试保存」。
  缺初始化段、缺分片、remux 失败一律明确报错，不产出残缺文件。
- DASH 合并 / 导出状态只挂内存任务，不写 IndexedDB 任务记录——避免 Offscreen
  启动时的 HLS 恢复流程把 MPD 当 M3U8 解析。
- **HLS 动态播放列表识别与录制状态机（V0.3.2-A）**：解析器接受现实 CDN 常用的
  `PLAYLIST-TYPE:LIVE`（其它未知值仍显式报错），新增
  `EXT-X-DISCONTINUITY-SEQUENCE` 与分片级不连续序号——直播分片身份不能只看 URL。
  新增 `src/services/hlsLive.ts`：播放列表分为 `vod / event / live / undetermined`
  四类，录制状态机为 `idle / observing / recording / stopped / failed`；
  无 ENDLIST 且无标签的单份快照诚实判为「识别中」，由后续刷新按序号前进 /
  窗口滑动收敛到 LIVE、按仅追加收敛到 EVENT。本阶段不改下载运行时与 UI。
- **HLS 分片增量枚举与去重（V0.3.2-B）**：新增
  `src/services/hlsLiveSegments.ts`，以
  `(播放列表地址, 轨道键, 不连续序号, Media Sequence)` 为分片身份，
  URI / 字节范围 / 密钥 / 初始化段只作载荷。跨刷新累计索引只返回新分片，
  滑动窗口里离开列表的分片只通知 `removed`、不从索引删除；同身份载荷变化
  记入 `conflicts` 并保留首次记录，不静默覆盖。索引可序列化 / 恢复，
  为崩溃续录留接口。本阶段不改下载运行时与 UI。
- **HLS 直播连续下载与分片持久化（V0.3.2-C）**：新增独立录制任务模型与
  `START / STOP / GET_LIVE_RECORDINGS` 消息链路。Offscreen 按
  `EXT-X-TARGETDURATION` 定时刷新，复用 A 状态机与 B 增量枚举，
  把新分片交给既有 `downloadSegments`（并发 / 重试 / 解密）并落 IndexedDB；
  视频轨与独立音轨各自维护索引，`ENDLIST` 自动停止，用户也可主动停止。
  Popup 对 LIVE / 未明确列表显示「录制直播」按钮与录制进度。
  直播分片用 B 阶段的身份字符串作为主键 —— `StoredHlsSegment.index`
  兼容数字与字符串，**无需升库版本**，旧任务与合并 / 恢复逻辑均适配。
- **HLS 直播韧性（V0.3.2-D）**：新增 `liveTasks` object store（DB v3），
  把录制状态机、B 索引、轨道信息与进度持久化；暂停 / 继续用
  `AbortController` 中断在途请求并重建循环，播放列表抓取失败按
  800ms / 1600ms 指数退避重试 3 次。Offscreen 启动时恢复录制任务，
  非终态自动续录、暂停态保持暂停；已落库分片不重复下载。
  标签页关闭不再把录制任务标记为停止（浏览器重启后标签页 ID 会变化，
  任务查询与进度监听也不再按 tabId 过滤）。
- **HLS 直播录制产物合并导出（V0.3.2-E）**：新增 `src/services/liveMerge.ts`，
  按 B 索引的首次出现顺序合并 live 分片（身份主键是 JSON 字符串，
  不能按字典序排序）。TS 直接拼接，fMP4 还原 CENC 初始化段后拼接，
  双 fMP4 轨复用为单个 MP4；缺片 / 缺初始化段明确报错。
  录制停止后自动合并并导出，合并 / 保存状态写回 `liveTasks` store；
  失败可「重新合并 / 重试保存」。Playwright 下载验收按产物字节定位文件，
  不依赖其 GUID 文件名。
- **HLS 真实直播样本端到端（V0.3.2-F）**：新增 `e2e/v032f.mjs` 与
  `e2e/media/live-verify.mjs`。ffmpeg 实时推送 12 秒 H.264 + AAC fMP4 HLS，
  扩展录制 6 片到 `ENDLIST`，自动合并导出 1.17 MB MP4；ffprobe 确认
  640×360 / 25fps / AAC 48kHz 双声道，完整解码无错误；
  Chrome / Edge 播放均通过（`currentTime` Δ≈0.96s）。
  `archive.mjs` 新增直播报告与第八节汇总。本阶段未修改扩展运行时。
- **HLS 真实直播验收补强（V0.3.2-G）**：新增真实 MPEG-TS HLS 直播端到端
  （`e2e/v032g.mjs`），fMP4 路径回归；`live-verify.mjs` 按分片数量 / 身份、
  EXTINF 总时长与最终媒体时长、音视频轨道完整性、时间戳连续性验收，
  不再只凭 `duration > 0` 判定通过。测试媒体服务器补齐 `HEAD`，
  并增加 Range / 206 / Content-Range / 416 自动化
  （`node e2e/media/server-range.mjs`）。归档汇总区分通过 / 失败 / 未测 /
  不适用 / 启动失败，失败项在「失败与异常」中突出显示。
  本阶段未修改扩展运行时。

### 修复
- **任务锁同类操作并发（V0.3.3-F2）**：同一任务的两个独立合并或导出请求不再允许重叠。HLS / DASH / Live 的合并与导出拆成不抢锁的 Core 函数；外部入口只获取一次锁并覆盖「合并后自动导出」整条链。第二个独立请求立即返回「任务正在合并或导出」，避免重复落盘。新增单元测试与真实浏览器双重点击「重新导出」验收（`e2e/v033f2-export.mjs`）。
- **自动导出失败时合并入口改为返回失败（V0.3.3-F3）**：HLS / DASH / Live 的 `merge*()` 在自动导出失败时不再忽略导出结果而返回成功。调用方会收到失败结果；已合并产物保留，仍可「重新导出」或「重试保存」。
- **Offscreen 删除消息补异常兜底（V0.3.3-F3）**：HLS / Live / DASH 删除入口在删除函数拒绝时也会 `sendResponse({ ok: false, error })`，避免 Background 一直等不到删除响应。
- **E2E 删除拒绝断言收紧（V0.3.3-F4）**：`e2e/v033f3-lock.mjs` 的 L2 / L3 必须拿到真实任务 ID，并校验删除接口返回的互斥错误「进行中的任务不能删除」（浏览器删除入口在保存/合并中由 Background 先拒绝；与 Offscreen 任务锁文案不同），不再把 `missing-task-id` 或超时当成通过。新增 `npm run e2e:v033f3:lock`。
- **IndexedDB 删除失败时立即保留内存任务（V0.3.3-F4）**：HLS / Live / DASH 删除改为先执行数据库删除，成功后再清理 Offscreen 内存。数据库删除失败时调用方仍收到 `{ ok: false, error }`，内存中的任务保持可操作，无需等待下一次恢复流程。
- **播放自检写回后报错**：`playback-browser.mjs --write` 在成功写回后仍引用
  已参数化删除的 `PLAYBACK_JSON` 常量，导致浏览器播放已通过但脚本以
  `ReferenceError` 退出。改为打印当前输入路径 `playbackJson`。
- **直播录制漏掉开头分片**：从页面检测到点击录制、再到 `resolveMediaPlaylist()`
  与首轮刷新之间，M3U8 窗口可能已经滑走；开头几个分片从未进入去重索引。
  现在点击录制那一刻就先把首份快照喂入 B 索引，待下载记录留给首轮刷新一起处理。
  下载失败的分片也从索引移除（新增 `forgetSegment()`），下一轮刷新会重试。
- **首条任务消息可能被静默丢弃**：`chrome.offscreen.createDocument()` 只保证文档
  创建完成，脚本未必已注册消息监听；此时发过去的任务消息被丢弃，而
  `chrome.runtime.sendMessage()` 因 Popup 同为接收方仍正常 resolve，表现为
  「提示已开始下载，实际没有任务」。现改为创建后用 `OFFSCREEN_PING` 轮询确认
  监听就绪（25ms 间隔、3s 上限），超时明确报错。HLS 与 DASH 共用此路径。
- DASH 清单地址导出时去掉 `.mpd` 扩展名，不再产生 `manifest.mpd.mp4`。
- **DASH 真实样本端到端（V0.3.1-E）**：新增 `dash-generate.mjs` /
  `dash-e2e.mjs` / `dash-verify.mjs`，并用 ffmpeg 9.0.2 生成 3 组真实
  fMP4 DASH 样本（SegmentTemplate / SegmentTimeline / 纯视频轨）。
  素材自带 AAC 预卷命名不一致（ffmpeg 写 `seg-1--1024.m4s`，MPD 写 `t=0`），
  生成器按 MPD 改名并记录到清单 `renamedForMpd`。
- `playback-browser.mjs` 支持 `--json` / `--report`，可复用同一套
  `currentTime` 推进判定验收 DASH 产物；`archive.mjs` 纳入三份 DASH 报告。

### 说明

- 单测 342 例（V0.3.3-F3 / F4 入口与删除失败恢复用例计入后的本次 verify 结果；旧文 253 例已过时。V0.3.2-G 新增 3 例：测试服务器 Range / HEAD；V0.3.2-A 新增 19 例：hlsLive 16 + 解析器 3；
  V0.3.2-B 新增 14 例：hlsLiveSegments；C 新增 1 例：forgetSegment；
  D 新增 3 例：PAUSE / RESUME / 终态免疫；E 新增 4 例：liveMerge）；
  `node e2e/v031d.mjs` 5/5（单轨合并、落盘字节、失败路径、
  重新合并入口、双轨复用），`node e2e/v031c.mjs` 4/4、`node e2e/v023a.mjs` 5/5、
  `node e2e/v031b.mjs` 6/6、`node e2e/v022c.mjs` 6/6 无回归。
  `node e2e/v032c.mjs` 4/4：滚动窗口 6 片各下一次、`ENDLIST` 自动停止、
  落库键为身份字符串、主动停止生效；`node e2e/v032d.mjs` 3/3：
  暂停期间零请求、两次 503 后仍续录、浏览器重启后自动继续且旧片不重下。
  `node e2e/v032e.mjs` 3/3：停止后自动合并保存、落盘 84 B 与分片拼接一致、
  liveTasks store 中 merge / export 状态完整。
  `node e2e/v032f.mjs` 3/3、`node e2e/v032g.mjs` 3/3、`live-verify.mjs` 13/13、
  Chrome / Edge 播放 4/4（fMP4 + TS remux 各 2）；
  fMP4 产物 12.101s / 1,228,114 B，TS 产物 12.021s / 1,296,260 B，
  分片身份、EXTINF 时长、时间戳连续性与完整解码均通过。
  `node e2e/media/server-range.mjs` 12/12。
- 真实样本验收：`dash-generate --check` 25/25、`dash-e2e` 3/3、
  `dash-verify`（ffprobe + 完整解码）3/3、Chrome/Edge 播放 6/6（Δ≈0.96s）。
  三组产物时长均与源一致（6.000s），双轨样本保留 H.264 + AAC 两流。

## [0.2.6.1] - 2026-12-01

HLS 加固补丁：不新增加密格式支持，聚焦判定口径与工程化完善。

### 变更

- **CENC 定位与子样本边界加固（V0.2.6.1-A）**：加密样本定位与子样本边界
  校验加固，异常布局明确报错而非静默产出损坏文件。
- **媒体验证判定与三态统计口径（V0.2.6.1-B）**：验证工具收紧后，
  通过 / 不适用 / 失败的统计口径统一。
- **浏览器播放自检判定收紧（V0.2.6.1-C）**：由「触发 `playing` 事件即算通过」
  收紧为「`playing` 且 `currentTime` 在观测窗口内实际推进」，避免时间轴卡住
  （解码后无法前进）的产物被误判为可播。
- **素材生成器在无 GPAC 时优雅降级（V0.2.6.1-D1）**：未找到 GPAC/MP4Box 时
  `generate.mjs` 跳过 s9 并记入 `manifest.skipped`（退出码 0），s1–s8 照常生成；
  显式设置 `MP4BOX` 时只使用该路径、不再回退，使「显式指定」可预期、可测试。
- **样本与清单一致性校验（V0.2.6.1-D2）**：新增 `node e2e/media/generate.mjs --check`，
  逐文件比对存在性与 SHA256，输出「一致 / 缺失 / 损坏 / 多余」四类统计；
  缺失或损坏时退出码 1，多余文件仅提示。
- **归档纳入浏览器播放自检（V0.2.6.1-D3）**：`archive.mjs` 读取
  `reports/playback-browser.json`，结论摘要新增「浏览器播放自检」一行，
  第五节按「样本 × 浏览器」列出自动实测结论。
- **CI 增加 e2e 脚本语法校验（V0.2.6.1-D4）**：构建后对 `e2e/*.mjs` 与
  `e2e/media/*.mjs` 执行 `node --check`；CI 仍不安装 ffmpeg / 浏览器 / GPAC，
  不跑真实媒体。

## [0.2.6] - 2026-12-01

HLS 兼容性加固：把已支持的能力边界显式化，并补齐自动化验收与 CI。

### 新增

- 跨封装器测试样本 s9：GPAC/MP4Box（非 FFmpeg 打包器）封装的 CENC fMP4，
  验证下载端解密对「单 `moof` 双 `traf`」布局的兼容性（V0.2.6-D）。
- 浏览器播放自检工具 `e2e/media/playback-browser.mjs`：用系统 Chrome / Edge
  实测产物可正常解码播放（判定口径见 V0.2.6.1-C），结果可写回播放记录。
- `npm run verify` 聚合校验（类型检查 + 单元测试 + 构建），并接入 GitHub Actions
  轻量 CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)，push 到 `main` 与 PR 触发）（V0.2.6-E）。

### 变更

- **CENC 解密边界显式化（V0.2.6-A）**：`trun.data_offset` 按有符号 int32 解析；
  明确拒绝 `base_data_offset` 定位、constant IV（`per_sample_iv_size = 0`）与非首个
  sample description；样本越出 `mdat` 时明确报错。以上场景由「静默产出损坏文件」
  改为「明确失败」。
- **媒体验证判定收紧（V0.2.6-B）**：比对帧率 / 采样率 / 声道数，时长容差收紧为
  `max(0.3s, 3%)`。
- **跨播放器验收（V0.2.6-C）**：产物另存为真实文件名，VLC / Chrome / Edge / PotPlayer
  四端实测，9 组样本结论一致。

### 文档

- README 增补 V0.2.6 兼容性加固小节、CI 徽章与开发命令。
- `e2e/media/README.md` 补充浏览器播放自检（Chrome / Edge）说明与验收对照。

## [0.2.5] - 2026-11-30

HLS 加密解密、独立音轨复用，以及基于 IndexedDB 的持久化与任务恢复。

### 新增

- EXT-X-KEY / AES-128 整段分片解密（AES-128-CBC + PKCS7），密钥按 URI 拉取（V0.2.5-B）。
- SAMPLE-AES-CTR（CENC / AES-128-CTR）逐样本解密：解析 init 段 `sinf/tenc` 与分片
  `senc`/`trun`，还原加密样本（V0.2.5-B / D3-F）。
- EXT-X-MEDIA:TYPE=AUDIO 独立音轨识别与同步下载，音轨单独导出为 `<name>.audio.m4a`（V0.2.5-A / C）。
- fMP4 音视频复用（remux）为单一 MP4（V0.2.5-C）。
- 分片持久化失败时任务转入 `failed` 并保留断点，可重试（V0.2.5-D1）。
- IndexedDB 作为任务状态唯一事实来源，跨浏览器重启恢复任务（`downloading` / `queued` → `paused`）（V0.2.5-D2）。
- 全局下载任务列表：不依赖当前 Tab ID，浏览器重启后原 Tab 变化仍可继续 / 取消 / 合并 / 导出（V0.2.5-D2.1）。
- 恢复完整性校验：逐轨检查初始化段（EXT-X-MAP）存在且与计划一致、媒体分片索引连续（V0.2.5-D2.1 / D2.2）。
- 真实 HLS 媒体测试集 `e2e/media/`：9 组真实样本（TS / fMP4 / 独立音轨 / AES-128 / SAMPLE-AES-CTR）
  与下载 → 合并 → 导出 → 媒体校验、异常恢复、人工播放的端到端验收（V0.2.5-D3）。

### 修复

- fMP4 复用音轨时修正 `sidx` / `elst` 时基缺陷。

## [0.2.4] - 2026-11-29

分片持久化与合并导出。

### 新增

- 分片增量持久化到 IndexedDB（DB `video-downloader-hls` v2），落库后释放内存分片（V0.2.4-A）。
- TS 拼接合并 / fMP4 组合合并（初始化段先行）（V0.2.4-B）。
- 合并产物导出到下载目录 `VideoDownloader/`（TS → `.ts`，fMP4 视频 → `.mp4`）（V0.2.4-C）。
- 容器完整性校验：TS 校验同步字节 `0x47`，fMP4 校验 `ftyp` box。
- 导出失败可重试保存。

## [0.2.3] - 2026-11-29

HLS 分片下载。

### 新增

- TS 分片下载（V0.2.3-A）。
- fMP4 分片下载（初始化段 + 媒体分片）（V0.2.3-B）。
- BYTERANGE：发送 Range 请求，服务器忽略时本地裁剪兜底。
- 并发下载（默认 4）与失败重试（默认 3 次，线性退避）（V0.2.3-C）。
- 暂停 / 继续 / 取消与失败恢复（只补下未完成分片）。
- 下载在 Offscreen Document 中执行，避免 Service Worker 空闲挂起导致中断。

## [0.2.2] - 2026-11-29

清晰度选择与分片列表。

### 新增

- Master Playlist 清晰度列表与自动选择（最高码率，跳过 I-Frame-only 变体）（V0.2.2-A）。
- 按选中的 Variant 获取子播放列表（V0.2.2-B）。
- 展示分片序号 / 时长 / URI，以及加密信息（EXT-X-KEY）、初始化段（EXT-X-MAP）与字节范围（EXT-X-BYTERANGE）（V0.2.2-C）。

## [0.2.1] - 2026-11-28

HLS 播放列表解析。

### 新增

- M3U8 获取、解析与按 Tab 缓存（V0.2.1-A / B）。
- Master / Media Playlist 区分，解析 EXTINF / EXT-X-TARGETDURATION / MEDIA-SEQUENCE / ENDLIST。
- Popup 展示 HLS 解析结果（V0.2.1-C）。

## [0.1.1] - 2026-11-27

初始版本：MP4 / WebM 直链检测与下载。

### 新增

- 检测 `video` 标签与 Performance API 资源，识别 MP4 / WebM / HLS / DASH 类型并去重。
- 多检测来源合并、分辨率 / 时长识别、按 Tab 隔离资源、SPA 页面切换处理。
- Content Script 实时上报、Popup 实时更新。
- `chrome.downloads` 直链下载（MP4 / WebM）。
