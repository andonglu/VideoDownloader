# Video Downloader

在 Chrome 或 Edge 中检测并下载网页里的视频资源。打开扩展弹窗后，可以下载 MP4 / WebM 直链、HLS 点播，以及常见的静态 DASH 清单；符合条件的 HLS 直播还可以录制。

## 安装

本扩展目前以未打包方式加载，需要先在本机生成 `dist` 目录。当前源码与构建版本为 `0.6.0`，阶段 1 验收见 `docs/qa-phase1-report.md`；尚未上架商店，也未创建 tag 或 GitHub Release。

1. 在项目目录执行：

   ```
   npm install
   npm run build
   ```

2. 在 Chrome 打开 `chrome://extensions`，或在 Edge 打开 `edge://extensions`。
3. 开启「开发者模式」。
4. 选择「加载已解压的扩展程序」，并指向项目里的 `dist` 文件夹。

之后如果重新构建了代码，请到扩展管理页点击重新加载。

## 打开扩展

1. 在浏览器中打开要下载的网页，并等待页面加载完成。
2. 点击工具栏中的 **Video Downloader** 图标，打开弹窗。
3. 弹窗顶部会显示当前网站，并列出「检测到 N 个资源」。检测会随页面变化自动更新；也可以点击右上角的 ⟳（重新检测）再扫一次。

如果提示「当前页面暂不支持检测，请确认页面已加载完成」或「找不到当前标签页」，请确认页面已经打开并加载完成，然后在该标签页重新打开弹窗。

## 下载视频

每条资源卡片会标明类型（「MP4/WebM」「HLS 流媒体」「DASH 流媒体」或「未知类型」）、来源（网页视频 / 网络资源），以及分辨率、时长、大小等信息。大小若为估算值，卡片上会注明「文件大小为估算值」。HLS 和 DASH 还可以在卡片里选择清晰度或音轨；未手动选择时，会使用码率最高的可用轨道。

### 直链（MP4 / WebM 等）

点击「下载」。文件仍由浏览器的下载功能保存到 `VideoDownloader` 文件夹，但会在下方「下载任务（全部）」中显示为「文件」任务，包含文件名、进度、速率和剩余时间（浏览器提供相应数据时）。若当前点播下载已满（与 HLS / DASH 共用，默认同时 2 个），会先排队，有空位后再开始。可暂停、继续或取消（由浏览器下载接口提供支持时）。完成后任务会留在列表中，关闭弹窗或扩展后台重启后仍可看到；若当时下载还在进行，会接回原下载而不会复制一条任务。删除只移除扩展里的这条记录，不会删除已经保存到磁盘上的文件。直链没有合并步骤，因此没有「重新导出」。

### HLS 点播

点击「下载」开始分片下载，状态栏会提示「已开始下载 HLS 分片…」。

- 下载中或排队时：可「暂停」或「取消」。排队时会显示「准备下载分片…」。
- 已暂停：可「继续」或「取消」。
- 失败：可「重试」或「取消」。
- 分片全部完成后：点击「合并」。合并成功后会自动保存到本地。若合并失败，按钮会变为「重新合并」。保存失败时会出现「重试保存」；保存成功后可「重新导出」（不会重新下载分片）。
- 下载过程中会显示进度、速率，以及可估算时的剩余时间。

如果流里带有独立音轨，下载时会一并获取。能够合成单一文件时，会复用为一个 MP4；否则音轨会另外保存。

#### 流式保存原始 TS

点播下载完成或直播录制结束后，可对符合条件的任务选择「流式保存原始 TS」：直接保存已下载的分片，不转封装，也不重新下载。仅支持分片齐全、时间线连续的单轨 MPEG-TS（同一轨可内含音视频）；不支持 fMP4、独立音轨、缺片或时间线断点。此限制只适用于流式保存，不改变普通导出支持的格式。

若显示「保存结果待确认」，先点「确认保存结果」核对浏览器下载记录；待确认期间不会重新保存或自动回退。明确失败后，源分片仍保留，可手动重试流式保存，或在界面提供时改用普通「保存原格式」。MP4 转封装明确失败时，仍可选择「保存原始 TS（无需重新下载）」。

### DASH

点击「下载」开始分片下载，状态栏会提示「已开始下载 DASH 分片…」。暂停、继续、取消与 HLS 类似。下载完成后会自动合并并保存。若合并失败，可点「重新合并」；保存失败可「重试保存」，保存成功后可「重新导出」。

静态、单 Period 的 MP4 DASH 支持普通分片（如 SegmentTemplate、SegmentList）和部分 SegmentBase（单层 SIDX，服务器须按请求返回匹配的 `206` / `Content-Range`）。支持视频与独立音轨，不能合并时可分别保存。

目前不支持：加密的 DASH（CENC）、动态 MPD（DASH 直播）、多 Period 清单、嵌套 SIDX，以及 WebM 容器的 DASH。本轮也验证了本地纯音频 MP4 DASH 样本，不代表支持其他纯音频容器。

## 录制 HLS 直播

当某条 HLS 资源不是点播（例如播放列表没有结束标记，卡片上可能显示「动态列表 · 可能为直播」）时，会出现「录制直播」按钮。

- 点击「录制直播」开始，成功后提示「已开始录制直播…」。
- 录制中：可「暂停」或「停止录制」。任务上会显示分片数量、体积和速率（直播不显示剩余时间）。
- 已暂停：可「继续」或「停止录制」。
- 若正在排队，会显示「等待录制空位…」，此时可「停止录制」。
- 未启用分卷时，沿用单文件流程。合并失败可「重新合并」；之后同样可以使用「重新导出」或「重试保存」。

### 直播自动分卷

**默认关闭。** 在扩展弹窗展开「高级：直播自动分卷」，勾选「启用直播自动分卷」并保存设置，从下一次录制生效；此前已显式保存的开关选择会保留。仅支持无独立音轨的 HLS TS／fMP4 直播（同一轨可含音视频）。有独立音轨的直播和原有单文件任务仍走单文件流程；点播、直链和 DASH 不适用。

- 默认累计到 **2048 MiB 或 30 分钟**即封卷，任一阈值先到即触发。可分别设置为 64–8192 MiB 和 1–180 分钟。字节阈值只统计媒体分片，时长累计自清单中的分片时长；达到阈值的分片留在当前卷，因此阈值不是最终文件大小或时长的硬上限。
- 时间线不连续，或 fMP4 初始化段的地址、字节范围发生变化时，会在新分片之前切卷；停止录制或清单结束时保存最后一个非空卷。各卷按原格式流式保存，不转封装，文件名如 `名称-v1.ts` 或 `名称-v1.mp4`。
- 若某卷显示「保存结果待确认」，先点「确认卷 N 保存结果」核对浏览器下载记录；待确认期间不会自动重存。明确失败后，点「重试保存卷 N」仅重新保存该卷，无需重新下载分片。
- 封卷保存后不会自动删除已下载的源分片。长录仍需为浏览器存储中的分片、流式保存的暂存文件和下载目录中的产物预留空间；单卷阈值不是整场录制的磁盘占用上限。暂停、重启或网络中断期间已被源站移出直播窗口的分片无法补回。
- fMP4 初始化段的 `EXT-X-MAP` 若使用 `BYTERANGE`，建议写明偏移。兼容省略偏移仅限同一份媒体清单里紧邻的上一条 `EXT-X-MAP` 指向同一解析后地址且范围已知；其他情况明确报错，不跨清单刷新推算。此修复不会改写旧任务已经下载的初始化段。

## 下载任务（全部）

弹窗下方的「下载任务（全部）」会列出本扩展里的 HLS、DASH、直播和普通文件（Direct）任务，与当前打开的是哪一个标签页无关。每条任务会标明类型（HLS、DASH、直播或文件）和地址，操作按钮与上方卡片里的一致。

浏览器重启后：

- HLS 点播任务仍会出现在列表中。若重启前正在下载或排队，会停在「已暂停」，需要手动点「继续」。手动选择的清晰度（Variant）在继续时仍会沿用，不会退回默认轨道。
- 直播任务在重启后仍会保留在列表中，可以继续查看和操作。手动选择的直播 Variant 在继续时同样会沿用。
- 普通文件（Direct）任务仍会出现在列表中。若浏览器里下载还在进行，会接回进度；已完成、失败或取消的记录会保留。排队中尚未开始的文件任务会重新申请点播空位。
- DASH 任务仍会出现在列表中。若重启前正在下载或已暂停，会停在「已暂停」，需要手动点「继续」；已完成、失败或取消的记录会保留，已保存的文件不会自动再导一次。手动选择的清晰度和音轨在继续时仍会沿用。
- 尚未开始的排队任务（HLS、DASH、直播、普通文件）重启后仍会留在列表中，并在对应队列有空位时自动开始，不必再点一次下载。若排队期间已被暂停、取消或停止，重启后保持该状态，不会自动开始。

## 文件保存在哪里

文件保存在浏览器下载目录下的 `VideoDownloader` 文件夹中。

- 直链：按来源地址生成文件名，例如 `VideoDownloader/movie.mp4`。
- HLS / DASH / 直播的合并结果：TS 保存为 `.ts`，fMP4 视频保存为 `.mp4`。未与视频合成的独立音轨会另存为同名的 `.audio.ts` 或 `.audio.m4a`。

如果目标文件名已经存在，浏览器会自动改用一个不冲突的名字。

## 使用时请注意

- 排队、下载、录制、暂停、合并或保存过程中不能删除任务。保存尚未结束时，界面也不会提供可点的「删除」。
- 如果任务的首次记录无法写入本地存储，下载或录制不会开始或进入队列，并会显示错误。如果任务已经启动失败，且失败状态也未能写入本地存储，会另外留下隔离标记；浏览器重启后不会把这条记录当成普通排队任务再次自动开始。
- 连续点击「重新导出」不会启动第二次导出，也不会再生成一份重复文件。请等到本次保存结束后，如需再导出可再点一次。
- 「重新导出」和「重试保存」都不会重新下载分片。
- 本扩展不会绕过 DRM 或网站的访问控制。HLS / DASH 清单与直链的扩展端请求不替换 `Referer` / `Origin`；不依赖这些页源头且源站允许访问的跨域资源仍可使用。MSE 分片（`.m4s` 等 fMP4 单文件轨）的探测与下载期间，扩展会临时为自身发出的该域名分片请求补上来源页的 `Referer` / `Origin`，任务结束、取消或删除后规则随之移除，不影响页面自身请求。依赖登录态或已过期签名的分片仍可能无法下载，此时请重新播放后再检测。扩展端分片或媒体探测收到 `401` / `403` 时，不会为该拒绝自动重试，也不会把拒绝响应当作媒体。浏览器原生直链下载的状态由浏览器报告；`503` 等临时错误按相应分片请求的有限重试策略处理。
- HLS 支持 MPEG-TS / fMP4，以及有权直接获取密钥的常见整段 AES-128 和 SAMPLE-AES-CTR（CENC）。Apple SAMPLE-AES（cbcs）暂不支持；直播刷新不能补回源站已移出窗口的分片。
- 将 TS 转封装为 MP4（不转码）只适用于没有独立音轨、没有时间线断点且编码受支持的 TS。高级设置可调整下次转封装的预算；默认单分片 64 MiB、累计输入 512 MiB、累计输出 1024 MiB。超限会终止转封装；预算是数据量上限，不是浏览器总内存上限。
- 在开始提交保存前可点「取消转封装」。取消只停止本次 TS → MP4，不会清除分片或已有保存记录。等待取消完成后，可再次保存 MP4，或保存原始 TS；若转封装失败，可用「保存原始 TS（无需重新下载）」回退。开始提交保存后，转封装取消不再可用。

## 扩展权限与旧版迁移

| 权限 | 用途 |
| --- | --- |
| `activeTab`、`tabs`、`webNavigation` | 识别当前标签页、跟踪页面导航与资源归属。 |
| `downloads` | 保存文件，接收浏览器下载状态并控制原生下载。 |
| `offscreen`、`storage` | 后台处理媒体与导出，保存扩展设置。 |
| HTTP / HTTPS 主机权限与内容脚本 | 检测页面媒体并向媒体源发起下载请求。 |
| 可选 `webRequest` | 点击「开启网络识别」并授权后，补充观察对应标签页的网络媒体请求，不修改请求头。关闭识别会停止该页监听，不会撤销浏览器已授予的权限。 |
| `declarativeNetRequest` | MSE 分片下载期间，仅为扩展自身发往分片域名的请求补 `Referer` / `Origin`（会话规则，任务结束即移除）。不需要主机权限。 |

旧版本曾用会话规则改写页面媒体请求头，现已移除。若未公开发布过含旧 DNR 规则的版本，无须发布过渡包或增加用户升级步骤；仅在确认确有受影响用户时，才为同一扩展 ID 考虑先部署清理过渡包，本地重载验证不代表商店实际升级验证。V0.5.0 相对 0.4.0 新增的 `declarativeNetRequest` 权限只用于上述 MSE 场景，升级时浏览器会提示一次权限变更。


## 开发与测试

在项目目录执行：

```
npm install
npm run build
npm run typecheck
npm test
npm run verify
```

`npm run verify` 依次执行 TypeScript 检查、Vitest、Vite 构建和 `dist` 权限清单检查，不运行浏览器。`node --check` 也只检查脚本语法。

### V0.6.0：命名、批量与仅音频

- 下载命名规则：支持 `{title}`、`{pageTitle}`、`{site}`、`{date}`、`{quality}`、`{index}`、`{unknown}` 变量，可按页面域名或媒体域名选择模板，并可配置下载目录模板；文件名/目录逐段清理非法字符、Windows 保留名与控制字符，规则为空或非法时回落到安全默认名，不阻断下载。
- 点播并发设置：按许可证档位夹紧（free 1、member 2、premium 3），未设置时使用档位上限；显式设置只夹紧到 `[1, 档位上限]`，不写回存储。
- 跨标签页与批量：弹窗可只读汇总所有标签页的检测结果，按标签页分组展示；支持跨标签页多选、批量提交、逐条回执与部分失败；同一批内相同 `url + kind` 自动合并并复用任务。
- 仅音频（原格式）：HLS（TS / fMP4）、静态 DASH、MSE 单音频轨均可只保留音轨；输出保持源音频格式（`.audio.ts` 或 `.m4a`），网络只请求音频清单/分片，不请求视频分片；Worker 重启后任务保持 `audioOnly` 并可从暂停处继续。
- 导出对账：同名导出按浏览器实际文件名（如 ` (1)`）回写任务记录，`exportReconcile` 标记为已保存；删除/重试不会覆盖既有文件。

2026-12-14 的阶段 1 验收（Node.js 24.14.0 / npm 11.9.0）：`npm run verify` 为 64 个测试文件、1189 项通过、16 项跳过；Chrome 157 / Edge 159 跨标签页与批量 16/16；Chrome 仅音频 29/29；命名/目录/直播命名/对账 12/12；既有 `v025c` 4/4、`v033-direct` 12/12、`v034-worker-restart` 18/18（free 单槽按序执行）。上述为本地 unpacked 与本地媒体夹具验收，不代表商店审核、真实站点或 DRM 内容已验证；仅音频不转码、不承诺 MP3 输出。

### V0.5.0：直播分卷验收

在项目根目录运行，需安装系统版 Chrome / Edge，并将带 H.264 / AAC 编码能力的 FFmpeg、FFprobe 加入 `PATH`，或分别用 `FFMPEG`、`FFPROBE` 指定可执行文件路径。全量测试不带场景参数；若曾设置 `VD_LIVE_ONLY` 或 `VD_RC_DIST`，先清除以免过滤用例或使用其他构建。

```powershell
npm run build
$env:E2E_CHANNEL = 'chrome'
node e2e/v05-live-volume.mjs
$env:E2E_CHANNEL = 'msedge'
node e2e/v05-live-volume.mjs
```

2026-12-09 的 `0.5.0` 发布验收：带 FFmpeg / FFprobe 9.1（`VD_TS_FFMPEG` / `VD_TS_FFPROBE`）的 `npm run verify` 为 50 个测试文件、920 项通过、0 跳过；Chrome 159、Edge 158 专项各 23/23，覆盖本地 TS/fMP4 长录、分卷与故障矩阵 M1–M14、兼容场景 C0–C4 及 P0 清单刷新边界（隐式 MAP 拒绝 + 显式刷新对照）。逐卷落盘产物 SHA-256 与源分片拼接逐字节一致，M1–M10、C4 另通过 FFmpeg 严格解码；音画同步相对源自身偏移的漂移为 0ms。另以 `v0.4.0` tag 干净构建为基线完成双端同 ID 原地升级验收（`node e2e/v050-rc-upgrade.mjs <基线 dist>`）：历史任务与分片字节保全、冷重启后纯 UI 导出与源逐字节一致、零媒体重取。默认报告位于 `e2e/media/reports/live-volume-summary-*.json`，完整结论见 `v050-rc-acceptance-report.md`。这些是本地样本验收，不代表真实站点、最大卷容量或商店升级已验证；原地升级为本地 unpacked 验证，不是商店更新验证。

### V0.3.1 RC 浏览器复测

先运行 `npm run build`，再用已安装的 Chrome / Edge 运行以下命令；测试使用隔离配置和本地媒体，不需要真实网站账号。DNR 测试会另建临时包，不覆盖 `dist`。

```sh
npm run e2e:v031:concurrency -- --browser chrome
npm run e2e:v031:concurrency -- --browser msedge
npm run e2e:v031:dnr-transition -- chrome
npm run e2e:v031:dnr-transition -- msedge
```

Windows（build 26300）、Node.js 24.14.0、npm 11.9.0；Chrome 158.0.8127.38 和 Edge 158.0.4370.45 上述两套 E2E 均通过。并发测试验证了真实双标签导航/关闭隔离、401/403 原样失败（零重试、零字节）、Worker 重启后失败任务仍可查询，以及无 Referer 的跨域分片 `503 → 200` 恰好重试一次。额外的 `npm run e2e:v034:worker-restart` 在两端均为 15/15，覆盖运行中任务保留、已落库分片不重抓、排队任务只派发一次。DNR 测试中的版本升级和清理错误为本地测试条件，不代表商店发布或升级。

本地媒体回归在 Chrome / Edge 各通过 84 项断言：MP4/WebM 原生直链 13 项，HLS TS/fMP4、独立音轨和 AES-128 点播 31 项，HLS TS/fMP4 直播刷新及产物验证 25 项，DASH 普通分片、独立音视频、SIDX 严格 Range 及产物验证 15 项。直链验证了落盘字节；流媒体校验包括完整解码。直播夹具的首轮运行有浏览器通道配置问题，修正夹具后在系统 Chrome / Edge 重跑通过。未验证特定站点，也未在本轮复测 HLS BYTERANGE 或 SAMPLE-AES-CTR。复跑媒体用例时，将 `ffmpeg` / `ffprobe` 加入 `PATH`，以 `VD_BROWSER_CHANNEL` 选 `chrome` / `msedge`；普通文件测试使用 `E2E_CHANNEL`，可用 `VD_DIRECT_WEBM` 指向自备或生成的 WebM 样本。

使用 FFmpeg / FFprobe 9.1（通过 `VD_TS_FFMPEG` / `VD_TS_FFPROBE` 指定）运行修复后的 `npm run verify`：43 个测试文件、745 项全通过，构建及权限清单检查通过。2023-02-13 版 FFprobe 在 `s4-audio` 导出首个音频包未报告时长，该环境的原断言仍失败。

### TS 预算与取消专项（Windows PowerShell）

在仓库根目录运行。先安装系统版 Chrome 和 Edge，并把带 `libx264`、AAC 编码器的 `ffmpeg.exe` 和 `ffprobe.exe` 放入 `PATH`（本轮使用 9.1）；也可以用 `FFMPEG`、`FFPROBE` 分别指定可执行文件的绝对路径。脚本通过 Playwright 的 `chrome` / `msedge` 通道定位系统浏览器，无须另装 Playwright Chromium；也不使用自己的日常浏览器配置。

```powershell
# 清除可能从旧测试继承的产物与模式设置。
'VD_RC_DIST', 'VD_TS_LARGE_PLAYLIST', 'VD_MP4_ONLY', 'VD_EXPORT_WORKER_ONLY', 'VD_MP4_VIA_MESSAGE' |
  ForEach-Object { Remove-Item "Env:$_" -ErrorAction SilentlyContinue }

npm ci
npm run build

$env:E2E_CHANNEL = 'chrome'
$env:VD_E2E_PORT = '8097'
npm run e2e:v031:ts-budget-cancel

$env:E2E_CHANNEL = 'msedge'
$env:VD_E2E_PORT = '8098'
npm run e2e:v031:ts-budget-cancel
```

专项默认读取本次 `dist`；如果需要验证解压后的候选包，可设置 `VD_RC_DIST` 为含 `manifest.json` 的绝对路径。测试使用仓库中的 `e2e/media/samples/s1-ts` 夹具，并由 FFmpeg 在内存生成小型 TS 夹具来触发 1 MiB 输出限额。测试由本地 HTTP 服务提供媒体，写入独立临时下载目录，不需要网络账号或另外准备媒体。并行启动两端须使用不同端口。复测常规专项前，应清除旧会话中设置的 `VD_RC_DIST`、`VD_TS_LARGE_PLAYLIST`、`VD_MP4_ONLY`、`VD_EXPORT_WORKER_ONLY` 和 `VD_MP4_VIA_MESSAGE`，避免切换产物或测试范围。旧入口 `VD_TS_BUDGET_CANCEL_ONLY=1` 仍可用于直接执行同一脚本。

`VD_TS_LARGE_PLAYLIST` 是额外的大文件模式，会替代常规专项；它需要外置的本地 M3U8 和与之同目录的相对 `.ts` 分片（默认读取首 31 片，可用 `VD_TS_LARGE_SEGMENTS` 指定）。夹具必须能产生超过 480 MiB 的 MP4，同时满足测试的 TS 输入和单片预算，否则不能用于验证 480 MiB 输出拒绝场景。

基于 `f199085` 的最终 RC 工作区复测：Chrome 158.0.8127.38、Edge 158.0.4370.45 各通过 **7/7**。覆盖点播和直播的 1 MiB 输入限制、1 MiB 输出限制、取消后重导 MP4、点播和直播取消后保存原始 TS、Worker 重启后继续取消同一次尝试，以及 Offscreen 重建后的手动恢复。超限和取消不产生新文件；显式重试只触发一次原生保存，不重新请求分片。原始 TS 与源分片拼接逐字节一致；MP4 通过解码、播放和跳转检查。同一工作区干净安装后，完整 `npm run verify` 使用 FFmpeg / FFprobe 9.1，43 个测试文件、748 项通过，无跳过。正式构建不再包含源码映射，扩展版本仍为 `0.3.0`。
### V0.3.4 流式 TS 专项验收

在要验收的工作树根目录准备依赖、夹具和构建。基础用例读取 `e2e/media/samples/s1-ts/index.m3u8` 及同目录 TS 分片；若缺少夹具，将 `ffmpeg` 和 `ffprobe` 加入 `PATH` 后运行 `npm run e2e:media:generate`。夹具已具备时，基础验收本身不需要 FFmpeg。

在 PowerShell 中依次运行（需已安装 Chrome 和 Edge）：

```powershell
npm install
# 缺少夹具时：npm run e2e:media:generate
npm run build
$env:E2E_CHANNEL = 'chrome'
npm run e2e:v034:stream-ts
$env:E2E_CHANNEL = 'msedge'
npm run e2e:v034:stream-ts
```

基础用例覆盖点播、直播手动停止、保存回执丢失后对账，以及暂存中断后手动重试；检查只落盘一份 TS、字节与分片顺序一致，且保留源分片、不重新请求。

可在执行双浏览器命令前按需设置以下 PowerShell 环境变量：

| 变量 | 用途 |
| --- | --- |
| `VD_TS_LARGE_PLAYLIST` | 追加大文件点播用例，例如 `$env:VD_TS_LARGE_PLAYLIST = 'D:/fixtures/large-ts/index.m3u8'`。使用含 `#EXT-X-ENDLIST` 的连续 TS 媒体清单，至少两片，直接引用同目录的 `.ts` 文件名。 |
| `VD_TS_LARGE_SEGMENTS` | 只取大清单开头的连续分片，例如 `$env:VD_TS_LARGE_SEGMENTS = '31'`；默认取全部，取值至少为 2 且不超过清单分片数。 |
| `FFMPEG` | 可选，指定 `ffmpeg.exe` 的绝对路径；仅在追加大文件用例时用于对落盘 TS 进行完整解码检查，不是夹具生成器的配置。 |
| `VD_E2E_PORT` | 本地夹具服务器端口，默认 `8097`；端口被占用时可另设。 |
| `VD_RC_DIST` | 含 `manifest.json` 的已解压扩展绝对路径；未设置时使用当前工作树的 `dist`。 |

### V0.4.0 RC 容量验收流程（流式 TS）

容量验收在基础异常矩阵之外，逐级验证 100 / 512 / 2048 / 5120 MiB 四档大文件在 Chrome 和 Edge 的真实保存。每档每次运行都会生成独立报告，不覆盖历史记录。

1. 准备夹具：每档需要一个含 `#EXT-X-ENDLIST` 的本地 M3U8 和同目录连续 `.ts` 分片，总字节数达到对应档位（允许略大），且能被 FFmpeg 完整解码。可用 FFmpeg 生成大 TS 后切片，或复用既有大夹具并用 `VD_TS_LARGE_SEGMENTS` 截取。夹具与报告目录所在磁盘须有至少 `4×档位+2 GiB` 余量，脚本启动时会检查。
2. 设置公共环境变量（PowerShell）：

   ```powershell
   $env:VD_TS_CAPACITY_ROOT = 'D:/vd-capacity-reports'   # 报告与采样数据目录，自行选择
   $env:VD_TS_LARGE_PLAYLIST = 'D:/fixtures/large-ts/index.m3u8'
   $env:FFMPEG = 'D:/tools/ffmpeg/bin/ffmpeg.exe'        # 用于落盘文件完整解码
   ```

3. 逐级运行（先 100，再 512、2048，最后 5120；每档都跑两端）：

   ```powershell
   $env:E2E_CHANNEL = 'chrome'
   node e2e/v033f2-export.mjs --stream-ts-capacity 100
   node e2e/v033f2-export.mjs --stream-ts-capacity 512
   node e2e/v033f2-export.mjs --stream-ts-capacity 2048
   node e2e/v033f2-export.mjs --stream-ts-capacity 5120
   $env:E2E_CHANNEL = 'msedge'
   node e2e/v033f2-export.mjs --stream-ts-capacity 100
   node e2e/v033f2-export.mjs --stream-ts-capacity 512
   node e2e/v033f2-export.mjs --stream-ts-capacity 2048
   node e2e/v033f2-export.mjs --stream-ts-capacity 5120
   ```

   基础异常矩阵也写入同一目录：`$env:VD_TS_CAPACITY_ROOT` 设置后运行 `npm run e2e:v034:stream-ts`（两端各一次）。

4. 汇总判定：

   ```powershell
   npm run e2e:v034:capacity-summary -- D:/vd-capacity-reports
   ```

   汇总脚本读取目录内最新的 `capacity-*.json` 与 `matrix-*.json`，输出双端汇总、四档对比、内存/OPFS 峰值对比和失败/缺失清单，并写入唯一的 `summary-*.json` / `summary-*.md`。任何关键指标缺失都会使汇总以退出码 1 结束。

产物与判据：

- 每档生成 `capacity-<档位>-<浏览器>-<运行ID>.json`（结果与全部关键指标）、`samples-*.ndjson`（逐秒采样明细）；矩阵生成 `matrix-<浏览器>-<运行ID>.json`。
- 内存采样硬判据：每个阶段（baseline/fetch/source-check/export/verify）必须有有效浏览器进程样本和 Offscreen Heap 样本，成功率均不低于 95%；export 阶段另需有效 OPFS 样本。采样不完整时该档直接判为测量失败，不会静默通过。
- 通过判据：输入/输出字节一致、SHA-256 与源分片拼接一致、FFmpeg 完整解码、只产生一次原生下载、源分片各只请求一次且保留、OPFS 峰值/最终占用与配额已记录、无孤立暂存文件、暂存创建/关闭/清理时间齐全。
- Working Set / Private Bytes 是浏览器整个进程树峰值，不是扩展专属内存；Heap / Backing Storage 是 Offscreen 文档的 V8 指标；存储占用来自 `navigator.storage.estimate()`（含 IDB 源分片与 OPFS）。
- 本机无法完成某一档（如 5 GiB）时，必须如实记录缺失，不得用较小档位推断通过。

### TS 大文件验收与已知问题

- Chrome / Edge 均将 502.28 MiB TS 转封装为 491.36 MiB MP4；515.86 MiB 输入在第 38 片被拒绝，未落盘 MP4。回退保存 TS 时未重新请求分片，落盘哈希与源分片拼接一致。
- 两端 MP4 从开头和约 71 秒处均可播放，完整解码后的音视频哈希与源 TS 一致。逐包时间戳共同平移，保留原始 21.333 ms 音画起始差。成功导出时浏览器进程树工作集／私有字节采样峰值：Chrome 约 1500／1262 MiB，Edge 约 1523／1266 MiB；不是扩展专属内存或瞬时峰值。
- **自定义预算**：设置由 Service Worker 读取。Chrome / Edge 均验证了 480 MiB 输出限额会拒绝原本为 491.36 MiB 的产物，不新增 MP4 下载；仍可保存原始 TS，无需重新请求分片。默认 1024 MiB 输出和 64 MiB 单片边界有底层检查，但尚未以浏览器真实大文件触发。
- **取消转封装**：可在开始提交保存前取消本次 TS → MP4。取消保留源分片，可重新保存；正在同步处理的分片要到下一个检查点才会停止。进入原生保存流程后不再接受转封装取消。Chrome / Edge 各通过 5 项专项验收，覆盖点播与直播的预算、取消和重试，以及 Worker 重启后仍可取消和 Offscreen 重建后可重新导出。

其他浏览器验收：删除与合并/导出互斥 `npm run e2e:v033f3:lock`，普通文件统一列表 `npm run e2e:v033:direct`，IndexedDB 删除失败 `npm run e2e:v033:idb-delete`。
