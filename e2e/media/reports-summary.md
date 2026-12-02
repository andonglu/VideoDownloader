# V0.2.6.1 真实媒体兼容性验收报告（归档）

- 归档时间：2026-12-02T07:22:31.260Z
- 扩展版本：V0.2.6.1
- 覆盖范围：HLS 点播（D3-A～E）+ DASH（V0.3.1-E）+ HLS 直播（V0.3.2-F / G）
- 数据来源：`e2e/media/reports/`（原始报告与产物不入库，本汇总入库）
- 生成方式：`node e2e/media/archive.mjs`

## 〇、结论摘要

| 阶段 | 内容 | 结果 | 生成时间 |
| --- | --- | --- | --- |
| D3-A | 样本自检（ffprobe + 解码） | 11/11 通过 | 2026-12-01T03:40:33.902Z |
| D3-A | 源 / 产物对比（工具抽查） | 见第二节（4 份） | 2026-12-01T03:15:57.051Z |
| D3-B/C | 全形态端到端闭环 | 46/46 通过 | 2026-12-01T03:42:10.365Z |
| D3-D | 异常与恢复 | 11/11 通过 | 2026-11-30T09:13:13.252Z |
| D3-E | 人工播放（VLC / Chrome / Edge / PotPlayer） | 9/9 已测 | 2026-12-01T01:40:11.654Z |
| V0.2.6.1-C | 浏览器播放自检（Chrome / Edge，自动实测） | Chrome 6 通过 / 3 不适用 · Edge 6 通过 / 3 不适用 | 2026-12-02T03:46:55.501Z |
| V0.3.1-E | DASH 真实样本下载 / 合并 / 导出 | 3/3 通过 | - |
| V0.3.1-E | DASH 产物 ffprobe + 解码 | 3/3 通过 | 2026-12-02T03:44:31.424Z |
| V0.3.1-E | DASH 产物浏览器播放（Chrome / Edge） | Chrome 3 通过 · Edge 3 通过 | 2026-12-02T03:44:50.710Z |
| V0.3.2-F/G | HLS 直播录制 / 合并 / 导出 | 6/6 通过 | 2026-12-02T07:20:42.208Z |
| V0.3.2-F/G | 直播产物完整性 / ffprobe / 解码 | 13/13 通过 | 2026-12-02T07:21:34.416Z |
| V0.3.2-F/G | 直播产物浏览器播放（Chrome / Edge） | Chrome 2 通过 · Edge 2 通过 | 2026-12-02T07:22:25.030Z |

### 失败与异常（突出显示）

- 无失败项，无浏览器启动失败。

## 一、D3-A 样本自检

- FFmpeg：ffmpeg version 9.0.2-full_build-www.gyan.dev Copyright (c) 2000-2026 the FFmpeg developers
- 结果：11/11 通过

| 样本 | 轨道 | 播放列表 | 媒体属性 | 解码 |
| --- | --- | --- | --- | --- |
| s1-ts | video+audio | `samples/s1-ts/index.m3u8` | h264 640x360 25/1 / aac 48000Hz 2ch | 通过 |
| s2-fmp4 | video+audio | `samples/s2-fmp4/index.m3u8` | h264 640x360 25/1 / aac 48000Hz 2ch | 通过 |
| s3-fmp4-audio | video | `samples/s3-fmp4-audio/0/index.m3u8` | h264 640x360 25/1 / 无音频 | 通过 |
| s3-fmp4-audio | audio | `samples/s3-fmp4-audio/1/index.m3u8` | 无视频 / aac 48000Hz 2ch | 通过 |
| s4-ts-audio | video | `samples/s4-ts-audio/0/index.m3u8` | h264 640x360 25/1 / 无音频 | 通过 |
| s4-ts-audio | audio | `samples/s4-ts-audio/1/index.m3u8` | 无视频 / aac 48000Hz 2ch | 通过 |
| s5-ts-aes | video+audio | `samples/s5-ts-aes/index.m3u8` | h264 640x360 25/1 / aac 48000Hz 2ch | 通过 |
| s6-fmp4-aes | video+audio | `samples/s6-fmp4-aes/index.m3u8` | h264 640x360 25/1 / aac 48000Hz 2ch | 通过 |
| s7-fmp4-byterange | video+audio | `samples/s7-fmp4-byterange/index.m3u8` | h264 640x360 25/1 / aac 48000Hz 2ch | 通过 |
| s8-fmp4-cenc | video+audio | `samples/s8-fmp4-cenc/index.m3u8` | h264 640x360 25/1 / aac 48000Hz 2ch | 通过 |
| s9-fmp4-cenc-gpac | video+audio | `samples/s9-fmp4-cenc-gpac/index.m3u8` | h264 640x360 25/1 / aac 48000Hz 2ch | 通过 |

## 二、D3-A 源 / 产物对比

> 由 `verify.mjs compare` 生成的抽查记录（含用于验证校验能力的有意负例），非验收项；
> 全样本的源 / 产物对比见第三节。

### negative

- 源：`e2e/media/samples/s1-ts/index.m3u8`
- 产物：`C:\Users\lu\AppData\Local\Temp\s1-videoonly.ts`
- 结果：**存在失败项**

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 源媒体可读取 | 通过 | ok |
| 产物可读取 | 通过 | ok |
| 视频轨存在 | 通过 | h264 640x360 |
| 音频轨存在 | **失败** | 产物无音频轨，源含音频 |
| 视频编码一致 | 通过 | 源 h264 / 产物 h264 |
| 视频分辨率一致 | 通过 | 源 640x360 / 产物 640x360 |
| 视频帧率一致 | 通过 | 源 25/1 / 产物 25/1 |
| 视频平均帧率一致 | 通过 | 源 25/1 / 产物 25/1 |
| 时长合理 | 通过 | 源 6.00s / 产物 6.00s（容差 0.30s） |
| 视频帧数一致 | 通过 | 源 150 帧 / 产物 150 帧（容差 2） |
| 产物可完整解码 | 通过 | ffmpeg 解码无错误 |

### s1-ts-b0

- 源：`e2e/media/samples/s1-ts/index.m3u8`
- 产物：`C:\Users\lu\AppData\Local\Temp\vd-b0\s1.ts`
- 结果：**存在失败项**

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 源媒体可读取 | 通过 | ok |
| 产物可读取 | 通过 | ok |
| 视频轨存在 | 通过 | h264 640x360 |
| 音频轨存在 | 通过 | aac 0Hz |
| 视频编码一致 | 通过 | 源 h264 / 产物 h264 |
| 视频分辨率一致 | 通过 | 源 640x360 / 产物 640x360 |
| 视频帧率一致 | 通过 | 源 25/1 / 产物 25/1 |
| 视频平均帧率一致 | 通过 | 源 25/1 / 产物 25/1 |
| 音频编码一致 | 通过 | 源 aac / 产物 aac |
| 音频采样率一致 | **失败** | 源 48000Hz / 产物 0Hz |
| 音频声道数一致 | **失败** | 源 2ch / 产物 3ch |
| 时长合理 | 通过 | 源 6.00s / 产物 6.02s（容差 0.30s） |
| 音视频时间轴正常 | 通过 | 起播偏移 0.021s（阈值 1s） |
| 视频帧数一致 | 通过 | 源 150 帧 / 产物 150 帧（容差 2） |
| 产物可完整解码 | **失败** | [aac @ 00000121f9051e80] Reserved bit set. | [aac @ 00000121f9051e80] Number of bands (55) exceeds limit (39). | [aac @ 00000121f9051e80] Reserved bit set. |

### s1-ts-missing-seg

- 源：`e2e/media/samples/s1-ts/index.m3u8`
- 产物：`C:\Users\lu\AppData\Local\Temp\s1-short.ts`
- 结果：**存在失败项**

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 源媒体可读取 | 通过 | ok |
| 产物可读取 | 通过 | ok |
| 视频轨存在 | 通过 | h264 640x360 |
| 音频轨存在 | 通过 | aac 48000Hz |
| 视频编码一致 | 通过 | 源 h264 / 产物 h264 |
| 视频分辨率一致 | 通过 | 源 640x360 / 产物 640x360 |
| 视频帧率一致 | 通过 | 源 25/1 / 产物 25/1 |
| 视频平均帧率一致 | 通过 | 源 25/1 / 产物 25/1 |
| 音频编码一致 | 通过 | 源 aac / 产物 aac |
| 音频采样率一致 | 通过 | 源 48000Hz / 产物 48000Hz |
| 音频声道数一致 | 通过 | 源 2ch / 产物 2ch |
| 时长合理 | **失败** | 源 6.00s / 产物 4.02s（容差 0.30s） |
| 音视频时间轴正常 | 通过 | 起播偏移 0.021s（阈值 1s） |
| 视频帧数一致 | **失败** | 源 150 帧 / 产物 100 帧（容差 2） |
| 产物可完整解码 | 通过 | ffmpeg 解码无错误 |

### s1-ts-smoke

- 源：`e2e/media/samples/s1-ts/index.m3u8`
- 产物：`C:\Users\lu\AppData\Local\Temp\s1-full.ts`
- 结果：通过

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 源媒体可读取 | 通过 | ok |
| 产物可读取 | 通过 | ok |
| 视频轨存在 | 通过 | h264 640x360 |
| 音频轨存在 | 通过 | aac 48000Hz |
| 视频编码一致 | 通过 | 源 h264 / 产物 h264 |
| 视频分辨率一致 | 通过 | 源 640x360 / 产物 640x360 |
| 视频帧率一致 | 通过 | 源 25/1 / 产物 25/1 |
| 视频平均帧率一致 | 通过 | 源 25/1 / 产物 25/1 |
| 音频编码一致 | 通过 | 源 aac / 产物 aac |
| 音频采样率一致 | 通过 | 源 48000Hz / 产物 48000Hz |
| 音频声道数一致 | 通过 | 源 2ch / 产物 2ch |
| 时长合理 | 通过 | 源 6.00s / 产物 6.02s（容差 0.30s） |
| 音视频时间轴正常 | 通过 | 起播偏移 0.021s（阈值 1s） |
| 视频帧数一致 | 通过 | 源 150 帧 / 产物 150 帧（容差 2） |
| 产物可完整解码 | 通过 | ffmpeg 解码无错误 |

## 三、D3-B/C 全形态端到端闭环

- 浏览器：chromium(playwright)
- 检查结果：46/46 通过

| 样本 | 形态 / 处理 | 下载 | 合并导出 | 产物媒体校验 | 音轨产物校验 |
| --- | --- | --- | --- | --- | --- |
| s1-ts | in-band | 通过 | 通过 | 通过 | — |
| s2-fmp4 | in-band | 通过 | 通过 | 通过 | — |
| s3-fmp4-audio | remux | 通过 | 通过 | 通过 | — |
| s4-ts-audio | separate | 通过 | 通过 | 通过 | 通过 |
| s5-ts-aes | in-band | 通过 | 通过 | 通过 | — |
| s6-fmp4-aes | in-band | 通过 | 通过 | 通过 | — |
| s7-fmp4-byterange | in-band | 通过 | 通过 | 通过 | — |
| s8-fmp4-cenc | in-band | 通过 | 通过 | 通过 | — |
| s9-fmp4-cenc-gpac | in-band | 通过 | 通过 | 通过 | — |

## 四、D3-D 异常与恢复

- 浏览器：chromium(playwright)
- 检查结果：11/11 通过

| 场景 | 说明 | 结果 |
| --- | --- | --- |
| R1-瞬时失败重试 | 分片前 2 次返回 500，自动重试后成功 | 通过 |
| R2-超时重试 | 分片首次请求挂起，超时后自动重试成功 | 通过 |
| R3-失败后手动续传 | 分片重试耗尽→任务失败，手动「重试」只补缺片 | 通过 |
| R4-浏览器重启恢复 | 下载中关闭浏览器，重启后停在已暂停，点继续补齐 | 通过 |

## 五、D3-E 人工播放（VLC / Chrome / Edge / PotPlayer）

- 产物来源浏览器：chromium(playwright)
- 产物目录：`e2e/artifacts/playback/<样本>/`

> 人工播放结果来自 `reports/playback.json` 的 `results` 字段；空值显示为「未测」。

| 样本 | 产物 | VLC | Chrome | Edge | PotPlayer | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| s1-ts | `index.ts` | 通过 | 不适用 | 不适用 | 通过 | 浏览器不支持 MPEG-TS，需用 VLC/PotPlayer |
| s2-fmp4 | `index.mp4` | 通过 | 通过 | 通过 | 通过 |  |
| s3-fmp4-audio | `master.mp4` | 通过 | 通过 | 通过 | 通过 |  |
| s4-ts-audio | `master.ts` | 通过 | 不适用 | 不适用 | 通过 | 浏览器不支持 MPEG-TS，需用 VLC/PotPlayer |
| s4-ts-audio | `master.audio.ts`（音轨） | 通过 | 不适用 | 不适用 | 通过 | |
| s5-ts-aes | `index.ts` | 通过 | 不适用 | 不适用 | 通过 | 浏览器不支持 MPEG-TS，需用 VLC/PotPlayer |
| s6-fmp4-aes | `index.mp4` | 通过 | 通过 | 通过 | 通过 |  |
| s7-fmp4-byterange | `index.mp4` | 通过 | 通过 | 通过 | 通过 |  |
| s8-fmp4-cenc | `index.mp4` | 通过 | 通过 | 通过 | 通过 |  |
| s9-fmp4-cenc-gpac | `index.mp4` | 通过 | 通过 | 通过 | 通过 |  |

### 浏览器播放自检（Chrome / Edge，自动实测）

> 判定口径：`playing` 事件触发**且** `currentTime` 在观测窗口（1s）内实际推进（> 0.1s）→ `通过`；
> MPEG-TS（`.ts`）在 Chromium 内核（Chrome / Edge）无解复用器 → `不适用`；其余（含仅触发 `playing` 但时间轴未前进）→ `失败`。
> 结果来自 `reports/playback-browser.json`。

| 样本 | 产物 | Chrome | Edge |
| --- | --- | --- | --- |
| s1-ts | `index.ts` | 不适用 | 不适用 |
| s2-fmp4 | `index.mp4` | 通过 | 通过 |
| s3-fmp4-audio | `master.mp4` | 通过 | 通过 |
| s4-ts-audio | `master.ts` | 不适用 | 不适用 |
| s5-ts-aes | `index.ts` | 不适用 | 不适用 |
| s6-fmp4-aes | `index.mp4` | 通过 | 通过 |
| s7-fmp4-byterange | `index.mp4` | 通过 | 通过 |
| s8-fmp4-cenc | `index.mp4` | 通过 | 通过 |
| s9-fmp4-cenc-gpac | `index.mp4` | 通过 | 通过 |

## 六、遗留项汇总

- 无（自动化检查全部通过；人工播放结论见第五节）

## 七、V0.3.1-E DASH 真实样本端到端

- 素材：ffmpeg 9.0.2 生成的真实 fMP4 DASH（SegmentTemplate / SegmentTimeline / 纯视频轨），清单 `dash-manifest.json`。
- 判定：扩展下载 → 自动合并导出 → ffprobe 流属性比对 + 完整解码 → Chrome / Edge 播放（`playing` 且 `currentTime` 实际推进）。

| 样本 | 下载 / 导出 | ffprobe + 解码 | Chrome | Edge |
| --- | --- | --- | --- | --- |
| d1-template | 通过 | 通过 | 通过 | 通过 |
| d2-timeline | 通过 | 通过 | 通过 | 通过 |
| d3-video-only | 通过 | 通过 | 通过 | 通过 |

- 无失败项。

## 八、V0.3.2-F / G HLS 真实直播样本端到端

- 素材：ffmpeg 实时推送的 H.264 + AAC HLS，滚动窗口 3 片，12 秒后 ENDLIST。G 阶段在 F 的 fMP4 路径之外补齐真实 MPEG-TS HLS。
- 判定：扩展录制到 ENDLIST → 自动合并导出 → 分片身份 / EXTINF 时长 / 时间戳连续性 + ffprobe 流属性 + 完整解码 → Chrome / Edge 播放（`playing` 且 `currentTime` 实际推进）。
- TS 官方产物为扩展导出的 `.ts`；浏览器播放使用测试侧 stream-copy 复用的 MP4（Chromium 无 MPEG-TS 解复用器），不改扩展运行时。

| 样本 | 录制 / 导出 | 完整性 / ffprobe / 解码 | Chrome | Edge |
| --- | --- | --- | --- | --- |
| live-fmp4 | 通过 | 通过 | 通过 | 通过 |
| live-ts | 通过 | 通过 | 通过 | 通过 |

- 无失败项。

