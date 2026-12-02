# V0.2.5-D3 真实 HLS 媒体测试集

本目录提供一套**可重复执行**的真实 HLS 测试环境，用于验证下载、分片持久化、合并、
解密、音视频复用与恢复等能力。只包含测试素材生成、测试服务与验证工具，
**不修改下载引擎核心逻辑**。

FFmpeg / ffprobe 仅作开发与测试验证工具，**不进入扩展运行时依赖**。

> 本目录脚本已在根 `package.json` 封装为 `npm run e2e:media*` 命令
> （`e2e:media:generate` / `e2e:media:verify` / `e2e:media` / `e2e:media:recovery` /
> `e2e:media:playback` / `e2e:media:playback:browser` / `e2e:media:archive`），详见根
> [README](../../README.md) 的「开发」一节。

## 1. 目录结构

```
e2e/media/
  generate.mjs        用 FFmpeg 从 lavfi 生成 9 组真实样本（幂等，--force 重建；s9 另需 GPAC）
  server.mjs          只读媒体测试服务器（Range / MIME / 计数 / 故障注入 / AES 密钥）
  verify.mjs          ffprobe + ffmpeg 验证工具（样本自检 / 源与产物对比）
  e2e.mjs             端到端主干闭环（真实素材 → 扩展下载 → 合并 → 导出 → 媒体校验）
  e2e-recovery.mjs    异常与恢复闭环（故障注入 → 重试 / 超时 / 续传 / 重启恢复）
  playback.mjs        人工播放辅助（产物另存为真实文件名 + 待填播放记录）
  playback-browser.mjs 浏览器播放自检（Chrome / Edge 实测产物可播，可写回 playback.json）
  live-harness.mjs    真实直播验收脚手架（ffmpeg 推流、分片采集、资源回收）
  live-verify.mjs     直播产物完整性校验（分片身份 / EXTINF / 时间戳 / 解码）
  server-range.mjs    测试服务器 Range / HEAD / 416 自动化
  archive.mjs         验收报告归档（汇总 reports/ 为 reports-summary.md，入库）
  manifest.json       样本清单：编码参数、媒体属性、每个文件 SHA256（入库）
  README.md           本文档
  report-template.md  测试报告模板
  samples/            生成的样本（**不入库**，见 .gitignore）
  reports/            验证与测试报告（**不入库**）
  reports-summary.md  验收报告归档汇总（`archive.mjs` 生成，**入库**）
```

## 1.1 真实 HLS 直播验收（V0.3.2-F / G）

在 VOD 样本之外，直播验收用 ffmpeg 实时推送 H.264 + AAC HLS（滚动窗口 +
`delete_segments`），经真实浏览器扩展录制到 `ENDLIST` 后自动合并导出：

```powershell
node e2e/v032f.mjs              # 真实 fMP4 HLS
node e2e/v032g.mjs              # 真实 MPEG-TS HLS
node e2e/media/live-verify.mjs  # 完整性 / ffprobe / 完整解码
node e2e/media/playback-browser.mjs --json e2e/media/reports/live-playback.json --report live-playback-browser --write
node e2e/media/server-range.mjs # 测试服务器 Range / HEAD / 416
node e2e/media/archive.mjs
```

TS 官方产物是扩展导出的 `.ts`。Chrome / Edge 无 MPEG-TS 解复用器，浏览器播放
验收使用 `live-verify.mjs` 测试侧 `stream-copy` 复用出的 MP4，不改扩展运行时。

## 2. 前置依赖

- Node.js 18+（使用 `node:crypto`、`fetch`、顶层 `await`）
- `ffmpeg` 与 `ffprobe` 在 PATH 中，需包含 `libx264`、`aac` 编码器与 `hls` 封装器
- （仅 s9 需要，**可选**）**GPAC/MP4Box**：非 FFmpeg 封装器，用于生成跨封装器 CENC fMP4 样本。
  可通过 PATH 或环境变量 `MP4BOX` 指定其可执行文件；**未找到时仅跳过 s9，其余样本照常生成**。
  显式设置 `MP4BOX` 时只使用该路径（不再回退到 PATH / 默认位置）。本阶段实测 `GPAC 26.07`。

本阶段实测环境：`ffmpeg version 9.0.2-full_build-www.gyan.dev`。

## 3. 测试素材（9 组）

统一编码参数：H.264 High / 640x360 / 25fps / GOP 50，AAC-LC 96k / 48kHz / 2ch，
时长 6s，目标分片 2s。素材由 FFmpeg lavfi（`testsrc2` + `sine`）合成为**真实可解码**媒体。

| 编号 | 形态 | 容器 | 加密 | 入口播放列表 | 分片后缀 |
| --- | --- | --- | --- | --- | --- |
| s1-ts | H.264 + AAC | MPEG-TS | 无 | `s1-ts/index.m3u8` | `.ts` |
| s2-fmp4 | H.264 + AAC | fMP4 | 无 | `s2-fmp4/index.m3u8` | `.m4s` + `init.mp4` |
| s3-fmp4-audio | fMP4 视频 + 独立 AAC 音轨 | fMP4 | 无 | `s3-fmp4-audio/master.m3u8` | `.m4s` + `init-0/1.mp4` |
| s4-ts-audio | TS 视频 + 独立 AAC 音轨 | MPEG-TS | 无 | `s4-ts-audio/master.m3u8` | `.ts` |
| s5-ts-aes | H.264 + AAC | MPEG-TS | AES-128 | `s5-ts-aes/index.m3u8` | `.ts` |
| s6-fmp4-aes | H.264 + AAC | fMP4 | AES-128 | `s6-fmp4-aes/index.m3u8` | `.m4s` + `init.mp4` |
| s7-fmp4-byterange | H.264 + AAC，单文件 | fMP4 | 无 | `s7-fmp4-byterange/index.m3u8` | `media.m4s` + `EXT-X-BYTERANGE` |
| s8-fmp4-cenc | H.264 + AAC | fMP4 | SAMPLE-AES-CTR（CENC） | `s8-fmp4-cenc/index.m3u8` | `.m4s` + `init.mp4` |
| s9-fmp4-cenc-gpac | H.264 + AAC | fMP4 | SAMPLE-AES-CTR（CENC，GPAC 封装） | `s9-fmp4-cenc-gpac/index.m3u8` | `.m4s` + `init.mp4` |

要点：

- **独立音轨（s3 / s4）**：用 `-var_stream_map "v:0,agroup:aud a:0,agroup:aud"` 生成，
  master 以 `EXT-X-MEDIA:TYPE=AUDIO` 声明音轨组，视频分片只含视频、音频单独成播放列表。
- **加密（s5 / s6 / s8 / s9）**：key = `000102030405060708090a0b0c0d0e0f`，
  IV = `00000000000000000000000000000001`，KID = `000102030405060708090a0b0c0d0e0f`
  （**仅用于本地测试**，明文记录于 `manifest.json` 与样本目录内的 `keyinfo.txt` / `key.bin`）。
  - s5 由 FFmpeg 原生加密（`-hls_key_info_file`），播放列表带显式 IV。
  - s6 因 **FFmpeg 的 HLS 封装器不支持加密 fMP4**（`Encrypted fmp4 not yet supported`），
    改为先生成明文 fMP4，再由 `generate.mjs` 按 RFC 8216 对每个媒体分片做整段
    AES-128-CBC + PKCS7 加密（`init.mp4` / `EXT-X-MAP` 不加密），
    与下载端 [hlsDecrypt.ts](../../src/services/hlsDecrypt.ts) 的实现完全一致。
  - s8 用 FFmpeg 的 mp4 封装器 **CENC** 加密（`-encryption_scheme cenc-aes-ctr`），
    生成单文件加密 fMP4（moov 为 `encv`/`enca` + `sinf/tenc`，moof 含 `senc`/`saiz`），
    再由 `cencSplitFmp4()` 拆为 `init.mp4` + 每对 `moof+mdat` 一片，播放列表声明
    `EXT-X-KEY:METHOD=SAMPLE-AES-CTR`。与下载端
    [cencDecrypt.ts](../../src/services/cencDecrypt.ts) 的逐样本 AES-128-CTR 解密对应。
  - s9 与 s8 同为 SAMPLE-AES-CTR（CENC），但**加密与分片全部由 GPAC/MP4Box 完成**
    （FFmpeg 只负责编码 + 普通 MP4 封装），产物布局因此由**非 FFmpeg 打包器**决定：
    先 `-crypt` 以 CENC 加密单文件 MP4，再 `-dash` 分片为 `init.mp4` + `segNNN.m4s`
    （含 `sidx` / `styp` / `saiz` / `saio`）。与 s8（FFmpeg `+separate_moof`）不同，
    MP4Box 把视频与音频写入**同一个 `moof`**（两个 `traf`、各自 `data_offset`），
    用于验证[下载端](../../src/services/cencDecrypt.ts)对跨封装器产物的兼容性。
- **BYTERANGE（s7）**：`-hls_flags single_file`，播放列表用 `EXT-X-BYTERANGE`
  在同一个 `media.m4s` 上分段，`EXT-X-MAP` 也带 BYTERANGE。

## 4. 生成素材

```
node e2e/media/generate.mjs            # 已存在则跳过（无 GPAC 时跳过 s9）
node e2e/media/generate.mjs --force    # 强制重建
node e2e/media/generate.mjs --check    # 只校验磁盘样本与 manifest.json 是否一致
```

未找到 GPAC/MP4Box 时**只跳过 s9**（记入 `manifest.json` 的 `skipped`），其余样本正常生成，
脚本退出码仍为 0，便于在无 GPAC 的 CI / 新开发机使用。

生成后写入 `manifest.json`，逐样本记录：编码参数、每个播放列表的媒体属性
（`format_name` / `duration` / `size` / 视频 codec、宽高、帧率 / 音频 codec、采样率 /
`start_time` / `time_base`）以及每个文件的 SHA256。

`--check` 只读校验**当前磁盘样本**与清单是否一致：逐文件比对存在性与 SHA256，
并列出 `samples/` 下清单外多余的文件；**存在缺失或 SHA256 不一致时退出码为 1**
（多余文件仅提示、不判失败）。

## 5. 测试服务器

```
node e2e/media/server.mjs [port]      # 默认 8099
```

- URL 空间：`/samples/<samples 下的相对路径>`，例如
  `http://localhost:8099/samples/s5-ts-aes/index.m3u8`。
- MIME：`.m3u8` → `application/vnd.apple.mpegurl`，`.ts` → `video/mp2t`，
  `.m4s` / `.mp4` → `video/mp4`，`.bin` / `.key` → `application/octet-stream`。
- Range：所有响应带 `Accept-Ranges: bytes`；合法 Range 返回 `206` + `Content-Range`；
  非法 Range 返回 `416` + `Content-Range: bytes */<size>`。
- 控制端点：
  - `GET /__stats`：请求总数、逐路径命中次数、故障触发次数（用于断言「恢复 / 合并 /
    导出不会重复下载分片」）。
  - `POST /__reset`：计数清零。
  - `GET /__health`：存活探测。
- 故障注入：作为模块启动时传入 `faults`，键为 URL（`"*"` 表示全部路径），规则字段
  `{ fail, status, hang, delayMs }`：`fail` 前 N 次返回 `status`（默认 503），
  `hang` 前 N 次不响应（模拟超时），`delayMs` 每次响应前延迟。

  ```js
  import { startMediaServer } from "./e2e/media/server.mjs";

  const { server, stats, close } = await startMediaServer({
    port: 8099,
    faults: {
      "/samples/s1-ts/seg001.ts": { fail: 2, status: 500 }, // 前 2 次失败
      "/samples/s1-ts/seg002.ts": { hang: 1 },              // 第 1 次挂起
    },
  });
  ```

服务器为**只读**：不写入、不修改 `samples/` 下任何文件。
它与 [e2e/lib.mjs](../lib.mjs) 中用于合成素材的静态服务器相互独立，互不影响。

## 6. 验证工具

```
node e2e/media/verify.mjs samples                              # 校验 9 组样本自身
node e2e/media/verify.mjs probe <file>                         # 打印单个文件属性
node e2e/media/verify.mjs compare <source> <output> [--label id]  # 对比源与下载产物
```

- `samples`：对每个样本的每个播放列表执行 ffprobe 属性读取与 ffmpeg 完整解码检查，
  结果写入 `reports/selfcheck.{json,md}`。
- `compare`：对「源播放列表」与「下载（合并后）产物」比较，检查项包括
  源/产物可读取、视频轨存在、音频轨存在、视频编码一致、视频分辨率一致、视频帧率一致、
  **视频平均帧率一致**、**视频帧数一致**、
  音频编码一致、音频采样率一致、音频声道数一致、
  时长合理（容差 3% 或 0.3s）、音视频时间轴正常（起播偏移 ≤ 1s）、产物可完整解码，
  结果写入 `reports/compare-<label>.{json,md}`。
- **检查项三态（V0.2.6.1-B）**：每项结果为 `通过` / `失败` / `跳过`。
  `跳过` 表示前提不满足（如源本身无音频）或取不到数据而**未真正校验**，
  **不计入通过数**、也不导致整体失败；整体 `ok` 仅由 `失败` 决定。
- **帧数一致**：以 `ffprobe -count_frames` 实际解码计数（`nb_read_frames`）比较源与产物，
  容差 `max(1, 源帧数 1%)`（V0.2.6.1-B 实测源 = 产物 = 150 帧）。
- **不复用整文件 SHA256 比较**：HLS 的 TS / fMP4 分片合并后的容器与源文件本就不同，
  只能比较媒体流属性与解码结果。

验证能力也以函数形式导出（`probeMedia` / `decodeCheck` / `compareMedia` /
`countVideoFrames` / `checksMarkdown` / `summarizeChecks`），可直接被后续端到端脚本复用。

## 7. 端到端全形态闭环（D3-B / D3-C）

```
node e2e/media/e2e.mjs          # 全部 9 组样本，Playwright 自带 Google Chrome for Testing
node e2e/media/e2e.mjs msedge   # 系统 Microsoft Edge
node e2e/media/e2e.mjs --only s1-ts,s4-ts-audio   # 只跑指定样本
```

D3-B 先跑通主干形态（**s1 / s2**），D3-C 扩到全部样本，覆盖独立音轨的复用 / 分别导出、
AES-128 解密、`EXT-X-BYTERANGE`、SAMPLE-AES-CTR（CENC）逐样本解密，以及
**非 FFmpeg 打包器（GPAC/MP4Box）产物的跨封装器兼容性**（s9）。`e2e.mjs` 会：

1. 启动只读媒体服务（8099）与测试页静态服务（8088），加载 `dist/` 未打包扩展；
2. 让测试页以 `no-cors` 请求真实播放列表，触发扩展检测并出现在 Popup；
3. 点击下载 → 等待 `data-task-status=completed`（独立音轨另等 `data-audio-status`）；
4. 点击合并 → 等待 `data-export-status=saved`（独立音轨另等 `data-audio-export-status`）；
5. 经 `chrome.downloads.search()` 取产物**绝对路径**（按内容区分视频 / 音轨产物）；
6. 调用 `verify.mjs` 的 `compareMedia()` 校验视频产物，独立音轨产物走专用校验
   （只比音频编码 / 采样率 / 声道与时长，且断言产物不含视频轨）。

同时用 `GET /__stats` 的逐路径命中计数断言「下载 / 合并 / 导出不会重复下载分片」。
结果写入 `reports/d3b.json` 与 `reports/d3b.md`（含逐样本素材信息、原始播放列表、
命中次数、ffprobe 结果、检查项与「遗留项」），截图写入 `e2e/artifacts/`。

> 本阶段只做**验证**：真实媒体若暴露下载 / 合并 / 解密缺陷，**先只记录，不改引擎**，
> 写入报告与遗留项，修复另开阶段。异常与恢复（故障注入、重试 / 超时 / 续传 / 重启恢复）
> 见第 8 节。

## 8. 异常与恢复闭环（D3-D）

```
node e2e/media/e2e-recovery.mjs          # Playwright 自带 Google Chrome for Testing
node e2e/media/e2e-recovery.mjs msedge   # 系统 Microsoft Edge
```

在主干闭环之上，用测试服务器的**故障注入**验证下载引擎的异常处理与恢复能力。
每个场景使用不同样本，保证 Popup 中「当前页面卡片」与「下载任务（全部）」的 URL 唯一：

| 场景 | 样本 | 注入 | 断言 |
| --- | --- | --- | --- |
| R1 瞬时失败重试 | s1-ts | 分片前 2 次返回 500 | 自动重试后完成，卡片显示「已重试」，故障分片命中 = 3 |
| R2 请求超时重试 | s2-fmp4 | 分片首次请求挂起 | 引擎单分片超时（默认 20s）后自动重试成功，故障分片命中 = 2 |
| R3 失败后手动续传 | s5-ts-aes | 分片持续 500 直至重试耗尽 | 任务先转为 `failed`；手动「重试」后只补缺片完成 |
| R4 浏览器重启恢复 | s6-fmp4-aes | 分片持续挂起 | 下载中关闭浏览器 → 重启后归一化为「已暂停」并保留已完成分片 → 点「继续」补齐 |

1. 每个场景先清空 `GET /__stats` 计数，再注入故障，然后检测 → 点击下载；
2. R3 / R4 依据逐路径命中计数断言：**已完成分片不重复下载**，只对缺失分片补下载；
3. R4 用同一 `userDataDir` 关闭并重启持久化上下文，模拟浏览器彻底退出后再打开；
4. 结果写入 `reports/d3d.json` 与 `reports/d3d.md`（含逐场景状态、卡片文案、命中对比表与
   「遗留项」），截图写入 `e2e/artifacts/d3d-*.png`。

> 与 D3-B/C 一致：只做**验证**，引擎异常处理缺陷**先只记录，不改引擎**，修复另开阶段。

## 9. 报告归档与人工播放（D3-E）

D3-E 为收尾验收：**报告归档** + **人工播放**。

### 9.1 人工播放辅助

```
node e2e/media/playback.mjs          # 全部 9 组样本
node e2e/media/playback.mjs msedge   # 系统 Microsoft Edge
node e2e/media/playback.mjs --only s1-ts,s3-fmp4-audio
```

复用 D3-B/C 的闭环，把每个样本「下载 → 合并 → 导出」的产物**另存为带真实扩展名**
的文件（Playwright 接管下载后落盘的是 GUID 无扩展名临时文件，脚本按内容用 ffprobe
区分视频 / 音轨，再按扩展侧 `data-export-filename` 命名）：

- 产物：`e2e/artifacts/playback/<样本>/<导出名>`（**不入库**），
- 记录：`reports/playback.json`（机器可读，含待填 `results`）与 `reports/playback.md`。

重跑会**保留 `reports/playback.json` 中已填写的人工结果**（按样本 id 合并），
便于新增样本（如 s8 / s9 SAMPLE-AES-CTR）或修正产物时不清空既有结论。

用 VLC / Chrome / Edge 播放产物后，把结论填入 `reports/playback.json` 每个记录的
`results`（`vlc` / `chrome` / `edge`，取值 `通过` / `失败` / `不适用` / `未测`）与 `notes`，
再运行归档脚本并入汇总。脚本**只做辅助、不做断言**。

### 9.2 浏览器播放自检（Chrome / Edge）

```
node e2e/media/playback-browser.mjs                    # Chrome + Edge
node e2e/media/playback-browser.mjs --browser chrome   # 只测 Chrome
node e2e/media/playback-browser.mjs --write            # 结果写回 reports/playback.json
```

自动完成「用 Chrome / Edge 播放产物」这一步：读取 `reports/playback.json` 中另存的产物，
经本地 HTTP 逐个加载并调用 `play()`，判定**是否真正解码播放**（而不仅是返回 200）。
判定口径为 **`playing` 事件触发且 `currentTime` 在观测窗口（1s）内实际推进**：

- `playing` 且 `currentTime` 推进（位移 > 0.1s）→ `通过`；
- 不可播且为 MPEG-TS（`.ts`）→ `不适用`（Chromium 内核无 MPEG-TS 解复用器，需 VLC/PotPlayer）；
- 其余（含 `playing` 但 `currentTime` 未推进的「卡住」情形）→ `失败`。

仅触发 `playing` 而时间轴未前进（解码后无法播放）会判为 `失败`，避免「能触发事件」被误当成「能播放」。

结果写入 `reports/playback-browser.{json,md}`（含逐产物时长 / 分辨率 / 推进位移 / 事件 / 错误）；
`--write` 会把结果合并进 `reports/playback.json` 的 `chrome` / `edge` 字段。
未安装的浏览器会自动跳过。**仍属辅助**：VLC / PotPlayer 等桌面播放器仍由人工完成。

### 9.3 报告归档

```
node e2e/media/archive.mjs
```

把 `reports/` 下的 `selfcheck` / `compare-*` / `d3b` / `d3d` / `playback` /
`playback-browser` 汇总为一份**可入库**的验收报告
[reports-summary.md](./reports-summary.md)（原始报告与产物仍不入库），
含结论摘要、各阶段明细、人工播放结果、**浏览器播放自检结果**与「遗留项汇总」。
缺失的报告标注「未生成」，可只归档已有部分。

> 人工播放记录中的 `vlc` / `potplayer` 由人工填写，`chrome` / `edge` 可由
> `playback-browser.mjs` 自动实测；其余阶段均为自动化结果。归档第五节附
> 「浏览器播放自检（Chrome / Edge）」子小节，按「样本 × 浏览器」列出实测结论
> （判定口径同 §9.2）。

## 10. 已知差异与限制

1. **加密播放列表需要 `-allowed_extensions ALL`**：FFmpeg 9 的 HLS demuxer 默认按
   扩展名拦截非媒体文件，`key.bin` 会被拒绝，读取加密样本时必须显式放行。
   `verify.mjs` 已对 `.m3u8` 输入自动附加该参数。
   扩展自身通过 `fetch` 下载密钥，**不受此限制影响**。
2. **s6 的加密由脚本完成**（FFmpeg 不支持加密 fMP4），实现遵循 RFC 8216：
   整段 AES-128-CBC + PKCS7，显式 IV，`init.mp4` 保持明文。
3. **s3 / s4 的 master 中音频会多出一条 STREAM-INF**：FFmpeg 除 `EXT-X-MEDIA` 音轨外，
   还会把音频单独列为一条带宽更低的变体。自动选择仍会取视频变体
   （`pickAutoVariant` 取最高带宽），但该条目会出现在可选列表里。
4. **人工播放结果**：`playback.mjs` 另存产物并生成待填记录；`chrome` / `edge` 两列可由
   `playback-browser.mjs --write` 自动实测填写，`vlc` / `potplayer` 仍需人工（按
   [report-template.md](./report-template.md) 的「八、人工播放结果」），再经
   `archive.mjs` 并入汇总。
5. **Playwright 会接管下载路径**：`chrome.downloads.search()` 返回的产物绝对路径落在
   Playwright 的临时产物目录（文件名是 GUID、无扩展名），而非 `VideoDownloader/index.ts`。
   扩展侧的实际导出名以卡片 `data-export-filename` 为准；ffprobe 按内容识别格式，
   媒体校验不受影响。
6. **FFmpeg 多轨 CENC 的单 moof 限制（s8 素材已规避）**：FFmpeg 的 mp4 CENC 封装器
   把视频与音频样本写入**同一个 `moof`** 时，音频轨的 `senc` 子样本划分存在缺陷，
   任何解密器（含 FFmpeg 自身的 `-decryption_key`）都无法还原音频。故 s8 生成时加
   `+separate_moof`，令每轨独立 moof；此后下载端解密与 `ffmpeg -decryption_key`
   均 video / audio 零错误。该限制只影响**素材生成**，不影响下载引擎。
7. **跨封装器（非 FFmpeg 打包器）产物**（s9，GPAC/MP4Box）：MP4Box `-dash` 会把视频与
   音频写入**同一个 `moof`（两个 `traf`）**，并输出 `sidx` / `styp` / `saiz` / `saio`
   等 FFmpeg 产物中不常见的 box。每个 `trun` **带 `data_offset`**、`tfhd` 置
   `default-base-is-moof`，下载端 [cencDecrypt.ts](../../src/services/cencDecrypt.ts)
   的「以 moof 起始为基准 + `trun.data_offset`」样本定位逻辑可直接处理，无需改动引擎。
   s9 用于持续回归该跨封装器兼容性。

## 11. 验收对照

| 验收标准 | 落地方式 |
| --- | --- |
| 1. 所有样本可通过本地 HTTP 服务访问 | `server.mjs`（`/samples/<相对路径>`） |
| 2. 所有样本有原始信息与校验记录 | `manifest.json`（媒体属性 + SHA256） |
| 3. 测试服务器支持 Range | 206 + `Content-Range` + `Accept-Ranges`，非法 Range 416 |
| 4. ffprobe 能读取原始样本信息 | `verify.mjs samples` 11/11 通过 |
| 5. 能对下载产物执行自动化媒体检查 | `verify.mjs compare <源> <产物>` |
| 6. 生成 D3-A 测试说明文档 | 本文档与 `report-template.md` |
| 7. `npm test` / `typecheck` / `build` 继续通过 | 本目录不参与扩展构建 |
| D3-B：真实媒体主干闭环 | `e2e.mjs` 覆盖 s1 / s2，下载→合并→导出→媒体校验 10/10 通过 |
| D3-C：全形态扩样闭环 | `e2e.mjs` 覆盖 s1–s9（含独立音轨、AES-128、`EXT-X-BYTERANGE`、SAMPLE-AES-CTR/CENC、跨封装器 GPAC/MP4Box），下载→合并→导出→媒体校验 46/46 通过 |
| D3-D：异常与恢复闭环 | `e2e-recovery.mjs` 覆盖 R1–R4（瞬时失败重试 / 超时重试 / 失败后手动续传 / 浏览器重启恢复），11/11 通过 |
| D3-E：报告归档与人工播放 | `archive.mjs` 汇总为 [reports-summary.md](./reports-summary.md)；`playback.mjs` 另存 9 组样本产物（含 s8 / s9 SAMPLE-AES-CTR）供 VLC / Chrome / Edge 人工播放，18/18 产物另存通过；`playback-browser.mjs` 实测 Chrome / Edge 对 6 组 fMP4 产物（含 s8 / s9 CENC）可正常解码播放，4 组 MPEG-TS 标注「不适用」 |
