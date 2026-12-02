# Video Downloader

[![CI](https://github.com/andonglu/VideoDownloader/actions/workflows/ci.yml/badge.svg)](https://github.com/andonglu/VideoDownloader/actions/workflows/ci.yml)

基于 TypeScript + React + Vite + CRXJS 的
Manifest V3 浏览器视频下载扩展。

支持 Chrome / Edge。

## 当前版本

V0.2.6.1 —— 在 V0.2.6 的 HLS 兼容性加固之上做判定口径与工程化完善：
CENC 子样本边界加固、媒体验证三态统计口径修正、浏览器播放自检加入
currentTime 实际推进判定、CI / 素材生成器 / 归档完善。
更新历史见 [CHANGELOG.md](CHANGELOG.md)。

## 功能

### 资源检测（V0.1.1）

- [x] 检测 video 标签
- [x] Performance API 资源检测
- [x] MP4 / WebM / HLS / DASH 类型识别
- [x] URL 标准化和资源去重
- [x] 多检测来源合并
- [x] 视频分辨率识别
- [x] 视频时长识别
- [x] Performance API 文件大小估算
- [x] HEAD / Range 文件大小查询
- [x] 按 Tab 隔离资源
- [x] SPA 页面切换处理
- [x] Content Script 实时上报
- [x] Popup 实时更新
- [x] chrome.downloads 直链下载（MP4 / WebM）

### HLS 播放列表解析（V0.2.1）

- [x] M3U8 获取、解析与按 Tab 缓存
- [x] Master / Media Playlist 区分
- [x] EXTINF / EXT-X-TARGETDURATION / MEDIA-SEQUENCE / ENDLIST

### 清晰度选择与分片列表（V0.2.2）

- [x] Master Playlist 清晰度列表与自动选择（最高码率，
      跳过 I-Frame-only 变体）
- [x] 按选中的 Variant 获取子播放列表
- [x] 展示分片序号、时长、URI
- [x] 展示加密信息（EXT-X-KEY）与初始化段（EXT-X-MAP）
- [x] 展示字节范围（EXT-X-BYTERANGE）

### 分片下载（V0.2.3）

- [x] TS 分片下载
- [x] fMP4 分片下载（初始化段 + 媒体分片）
- [x] BYTERANGE：发送 Range 请求，服务器忽略时本地裁剪兜底
- [x] 并发下载（默认 4）与失败重试（默认 3 次，线性退避）
- [x] 下载进度、字节数与重试次数展示
- [x] 暂停 / 继续 / 取消
- [x] 失败恢复（只补下未完成分片）
- [x] 任务在 Offscreen Document 中执行，
      避免 Service Worker 空闲挂起导致下载中断

### 分片持久化与合并导出（V0.2.4）

- [x] 分片增量持久化到 IndexedDB（DB `video-downloader-hls` v2），
      落库后释放内存分片
- [x] TS 拼接合并 / fMP4 组合合并（初始化段先行）
- [x] 合并产物导出到下载目录 `VideoDownloader/`
      （TS → `.ts`，fMP4 视频 → `.mp4`）
- [x] 容器完整性校验：TS 校验同步字节 `0x47`，fMP4 校验 `ftyp` box
- [x] 导出失败可重试保存

### 加密分片（V0.2.5-B）

- [x] EXT-X-KEY / AES-128 整段分片解密（AES-128-CBC + PKCS7），
      密钥按 URI 拉取
- [x] SAMPLE-AES-CTR（CENC / AES-128-CTR）逐样本解密：解析 init 段
      `sinf/tenc` 与分片 `senc`/`trun`，还原加密样本
- [ ] Apple SAMPLE-AES（cbcs 模式）未实现

### 独立音轨与复用（V0.2.5-A / C）

- [x] EXT-X-MEDIA:TYPE=AUDIO 独立音轨识别与同步下载
- [x] 音轨单独导出为 `<name>.audio.m4a`
- [x] fMP4 音视频复用（remux）为单一 MP4

### 持久化失败与任务恢复（V0.2.5-D1 / D2 / D2.1）

- [x] 分片持久化失败时任务转入 `failed` 并保留断点，可重试
- [x] IndexedDB 作为任务状态唯一事实来源；重启后
      `downloading` / `queued` 统一转为 `paused`
- [x] 已完成任务可直接从 IndexedDB 重新合并导出，无需重复下载分片
- [x] 恢复完整性校验：逐轨检查初始化段（EXT-X-MAP）存在且 URI 与计划一致、
      媒体分片索引连续且 URI 匹配；缺任一必需数据不判 `completed`，
      降级为 `paused` 并提示缺失原因
- [x] 首次任务摘要写入失败即中止下载，避免产生无法关联任务的分片
- [x] 全局下载任务列表：不依赖当前 Tab ID，浏览器重启后原 Tab ID 变化
      仍可继续 / 取消 / 合并 / 导出（任务保留 `sourceUrl` 与原始 Tab ID 作来源信息）

### HLS 兼容性加固（V0.2.6）

- [x] CENC 解密边界显式化（V0.2.6-A）：`trun.data_offset` 按有符号 int32 处理，
      拒绝 `base_data_offset` / constant IV / 非首个 sample description，
      样本越界 `mdat` 时明确报错（不再静默产出损坏文件）
- [x] 媒体验证判定收紧（V0.2.6-B）：比对帧率 / 采样率 / 声道数，
      时长容差收紧为 `max(0.3s, 3%)`
- [x] 跨播放器验收（V0.2.6-C）：产物另存为真实文件名，人工播放记录覆盖 9 组样本
- [x] 跨封装器兼容性（V0.2.6-D）：新增 GPAC/MP4Box（非 FFmpeg 打包器）封装的
      CENC fMP4 样本 s9，确认下载端解密对「单 moof 双 traf」布局兼容
- [x] 测试自动化 / CI（V0.2.6-E）：`npm run verify` 聚合校验 + GitHub Actions 轻量 CI

### DASH 下载（V0.3.1，进行中）

- [x] MPD 解析（A）：静态单 Period MPD → 轨道 / 初始化段 / 展开后的分片列表；
      `BaseURL` 四级继承、`SegmentTemplate`（含 `SegmentTimeline` 与 `r=-1`）、
      `SegmentList`、`$RepresentationID$` / `$Number$` / `$Time$` / `$Bandwidth$`
      模板变量；动态 MPD、多 Period、`SegmentBase`、WebM 一律明确报错
- [x] 清晰度与音轨选择（B）：MPD 面板展示轨道单选（自动 = 最高码率）、
      分片列表、初始化段与加密标记
- [x] 双轨分片下载（C）：视频轨 + 音频轨并行，复用 HLS 的并发 / 重试 /
      暂停继续 / 分片落库；CENC 清单直接拒绝
- [x] 合并导出（D）：分片按序合并、音视频 remux 为单个 MP4、
      完整性校验后落盘；合并失败明确报错并给「重新合并」入口
- [x] 真实样本端到端（E）：ffmpeg 9.0.2 生成 3 组真实 DASH 样本
      （SegmentTemplate / SegmentTimeline / 纯视频轨），扩展下载合并导出后
      经 ffprobe + 完整解码 + Chrome/Edge 播放验收（3 样本 × 2 浏览器全通过）

### 下载引擎可靠性（V0.3.1-D 附带修复）

- [x] Offscreen 文档创建后确认监听已就绪（`OFFSCREEN_PING` 轮询，3 秒上限）。
      `createDocument()` 只保证文档创建完成，脚本可能尚未注册监听，
      此时首条任务消息会被静默丢弃——且 `sendMessage` 不报错（Popup 同为
      接收方，忽略后仍正常 resolve）。修复前表现为「提示已开始下载，实际没有任务」

## 已知限制

- 加密支持整段 AES-128（AES-128-CBC + PKCS7）与 SAMPLE-AES-CTR
  （CENC / AES-128-CTR）；Apple SAMPLE-AES（cbcs 模式）未实现。
- 不绕过 DRM 或访问控制。
- DASH 目前只到「分片下载 + 合并导出」：加密 DASH（CENC）直接拒绝，
  动态 MPD（直播）、多 Period、`SegmentBase`、WebM 容器不支持；
  任务只活在内存，浏览器重启后不续传（遗留分片启动时清理）。

## 文件大小说明

- known：通过 HTTP HEAD / Range 获得可靠总大小
- estimated：Performance API 估算
- unknown：无法获取

## 开发

```powershell
npm install
npm run typecheck     # tsc --noEmit
npm test              # vitest 单元测试
npm run build         # vite build
npm run verify        # 类型检查 + 单元测试 + 构建（与 CI 同款）
```

CI（GitHub Actions）在 push 到 `main` 及 PR 时运行 `npm run typecheck` / `npm test` / `npm run build`，
并对 `e2e/*.mjs`、`e2e/media/*.mjs` 执行 `node --check` 语法校验；
配置见 [.github/workflows/ci.yml](.github/workflows/ci.yml)；轻量校验不含真实媒体 E2E。

真实媒体端到端验收位于 `e2e/media/`（需先 `npm run build`）。封装脚本：

```powershell
npm run e2e:media:generate   # 生成 9 组真实样本（无 GPAC/MP4Box 时跳过 s9）
npm run e2e:media:verify     # 样本自检（ffprobe + 完整解码）
npm run e2e:media             # 全形态端到端闭环（下载 → 合并 → 导出 → 媒体校验）
npm run e2e:media:recovery   # 异常与恢复闭环（重试 / 超时 / 续传 / 重启恢复）
npm run e2e:media:playback   # 另存人工播放产物并生成待填记录
npm run e2e:media:playback:browser  # 浏览器（Chrome / Edge）自动播放自检
npm run e2e:media:archive    # 归档汇总为 reports-summary.md
```

`node e2e/media/generate.mjs --check` 可校验磁盘样本与 `manifest.json` 是否一致
（存在性 + SHA256），不一致时退出码非 0。

前置依赖、样本形态与验收细节见 [e2e/media/README.md](e2e/media/README.md)。

历史回归脚本仍位于 `e2e/`，需先 `npm run build`，再运行：

```powershell
node e2e/v025d21.mjs          # 浏览器重启后全局任务列表（Chrome for Testing）
node e2e/v025d21.mjs msedge   # 同上，改用系统 Microsoft Edge
node e2e/v025d.mjs            # D2 恢复回归（D2-1 ~ D2-5）
```

> 自 Chrome 137 起，品牌版 Google Chrome 已移除 `--load-extension`，
> 无法再用命令行加载未打包扩展；因此 Chrome 侧验收统一使用 Playwright
> 自带的「Google Chrome for Testing」。

## 安装

1. 打开 chrome://extensions 或 edge://extensions
2. 开启开发者模式
3. 加载 dist 文件夹

修改代码后重新构建，并重新加载扩展。
品牌版 Chrome 需手动「加载已解压的扩展」（无法通过命令行加载）。

## 路线图

### 已完成

- V0.2.5（D3）：真实 HLS 媒体兼容性验证 —— 使用真实可播放样本
  （TS H.264+AAC、fMP4、独立音轨、AES-128、SAMPLE-AES-CTR/CENC），以 ffprobe 校验
  轨道 / 编码 / 时长 / 时间戳，并在 VLC / Chrome / Edge 实际播放。
- V0.2.6：HLS 兼容性加固 —— CENC 解密边界显式化（V0.2.6-A）、媒体验证判定收紧
  （V0.2.6-B）、跨播放器验收（V0.2.6-C）、跨封装器兼容性（GPAC/MP4Box，V0.2.6-D）、
  测试自动化 / CI / 文档收尾（V0.2.6-E）。
- V0.2.6.1：CENC 定位与子样本边界加固、三态统计口径修正、
  浏览器播放自检加入 currentTime 实际推进判定、CI / 素材生成器 / 归档完善。

### V0.3（规划中，已经过评审）

- **V0.3.1 DASH VOD 下载（第一优先级）**

  DASH 是基于 MPD 清单的流媒体传输体系，常见媒体容器为 fMP4，
  但分片寻址与 HLS 差异明显，不能简单视为「fMP4 + XML」。
  CENC 解密、IndexedDB 持久化与 remux 合并管线可部分复用；
  但密钥获取与加密兼容性不等于 HLS 的既有支持，分两步走：
  先明文跑通全链路，再验证非 DRM 且可合法取得密钥的 CENC 素材。

  - 首期范围：静态 MPD（VOD）、单 Period、fMP4，
    SegmentTemplate + SegmentTimeline + SegmentList、视频 / 音频分轨下载、
    清晰度与音轨选择、明文合并导出
  - 暂不支持：动态 MPD（直播）、多 Period、SegmentBase / sidx、
    WebM 容器、DRM（Widevine / PlayReady）、未验证的 CENC 变体
  - 阶段拆分：A MPD 解析器 → B 清晰度选择与分片列表 →
    C 分片下载（复用并发 / 重试）→ D 合并导出（复用 remux）→
    E 真实样本端到端（GPAC/MP4Box 测试集 + ffprobe + 多播放器验收）
  - 进度：**A / B / C / D 已完成**。A 为 MPD 解析器（`src/services/dashParser.ts`，28 用例，
    含 ffmpeg 9.0.2 真实输出回归）；B 为轨道选择与分片列表
    （`src/services/dashSelection.ts` + Popup 面板，`node e2e/v031b.mjs` 6/6）；
    C 为双轨分片下载（`src/services/dashPlan.ts` + Offscreen 运行时，
    复用 `downloadSegments` 的并发 / 重试，`node e2e/v031c.mjs` 4/4）；
    D 为合并导出（`src/services/dashMerge.ts`，复用 `mp4Remux` 做音视频复用，
    `node e2e/v031d.mjs` 5/5）；E 为真实样本端到端
    （`e2e/media/dash-*.mjs`，ffprobe + 双浏览器播放，全部通过）。
    **V0.3.1 全部完成**
- **V0.3.2 HLS 直播录制**

  直播 playlist 无 ENDLIST、滚动窗口，需新增增量枚举能力。三个设计要点：
  区分播放列表类型（VOD / EVENT / LIVE / 未明确，不只看 ENDLIST）；
  分片身份不只看 URL（结合播放列表地址、Media Sequence、
  Discontinuity Sequence、轨道信息去重）；
  继承 V0.2.5 持久化并记录录制状态（最近 Media Sequence、已下分片、
  密钥与初始化段状态、起止时间），保证浏览器崩溃后可续录。
  明确不做 LL-HLS。

  - 阶段拆分：A 动态播放列表识别与状态机 → B 分片增量枚举与去重 →
    C 连续下载与分片持久化 → D 暂停 / 停止 / 断流重试 / 崩溃恢复
    （核心能力，非附加）→ E 模拟直播端到端 → F 真实直播样本 → G 验收补强
  - 进度：**A / B / C / D / E / F / G 已完成**。A 在解析器层接受 `PLAYLIST-TYPE:LIVE`、解析
    `EXT-X-DISCONTINUITY-SEQUENCE` 并标注分片级不连续序号；新增
    `src/services/hlsLive.ts`（16 用例）以 `vod / event / live / undetermined`
    四类与 `idle / observing / recording / stopped / failed` 状态机表达录制意图。
    单份无标签快照诚实判为「识别中」，后续刷新再收敛。
    B 新增 `src/services/hlsLiveSegments.ts`（14 用例）：以
    `(播放列表地址, 轨道键, 不连续序号, Media Sequence)` 为分片身份，
    跨刷新只枚举新分片；同身份载荷变化记冲突、首次记录不被覆盖，
    `removed` 只通知不删记录，索引可序列化供崩溃续录。
    C 接入连续下载与持久化：Offscreen 按 `TARGETDURATION` 定时刷新，
    LIVE / 未明确列表出现「录制直播」按钮，分片按稳定身份字符串落 IndexedDB，
    `ENDLIST` 自动停止（`node e2e/v032c.mjs` 4/4）。
    D 完成暂停 / 继续、断流重试（3 次指数退避）与崩溃续录：新增 `liveTasks` store，
    任务状态与 B 索引落库，浏览器重启后自动继续且旧分片不重下
    （`node e2e/v032d.mjs` 3/3）。
    E 完成录制产物合并导出：按 B 索引顺序合并 live 分片，TS 直接拼接、
    fMP4 音视频复用为 MP4；停止后自动合并并保存
    （`node e2e/v032e.mjs` 3/3）。
    F 用 ffmpeg 实时推送 12 秒 fMP4 HLS，扩展录制 6 片并导出 1.17 MB MP4；
    ffprobe 确认 H.264 640×360 / AAC 48kHz 双声道，完整解码无错，
    Chrome / Edge 播放均通过（Δ≈0.96s）。归档汇总新增第八节。
    G 补齐真实 TS HLS 直播录制，并增强分片身份 / EXTINF 时长 / 时间戳连续性
    校验；测试服务器补齐 Range / HEAD 自动化，汇总报告区分未测与启动失败。
    详见 [docs/v0.3.2-g-live-acceptance.md](docs/v0.3.2-g-live-acceptance.md)。
- **V0.3.3 下载管理器完善**

  DASH 与直播加入后任务种类明显增多：多任务队列与优先级、
  下载速度 / 剩余时间 / 分片进度展示、历史记录与重新导出、
  磁盘空间监控、异常恢复。轻量实现即可，避免过度设计。
- **V0.3.4 发布准备（v1.0）**

  权限最小化审查（重点核查宽泛的 host_permissions）、
  隐私声明（无数据收集）、Chrome / Edge 双端安装包实测、
  商店材料（图标 / 截图 / 文案 / 隐私政策）、商店提交与回滚方案。
  发布条件：商店审核通过 + 核心功能验收 + 稳定性测试完成。

### 暂缓清单

| 方向 | 决策 | 原因 |
|---|---|---|
| Apple SAMPLE-AES（cbcs） | 暂缓，独立评估 | 网页端加密流以 cenc 为主 |
| DRM 解密 | 不做 | 不绕过 DRM 或访问控制 |
| LL-HLS | 暂缓 | 先做好传统直播录制 |
| DASH 动态直播 | 暂缓 | 先把静态 MPD 做稳定 |
| WebM DASH | 暂缓 | 先聚焦 fMP4 |
| 视频格式转码 | 暂缓 | 浏览器端资源与架构复杂度高 |
