# V0.2.5-D3 真实 HLS 媒体兼容性验收报告（归档）

- 归档时间：2026-11-30T09:28:28.867Z
- 扩展版本：V0.2.5
- 数据来源：`e2e/media/reports/`（原始报告与产物不入库，本汇总入库）
- 生成方式：`node e2e/media/archive.mjs`

## 〇、结论摘要

| 阶段 | 内容 | 结果 | 生成时间 |
| --- | --- | --- | --- |
| D3-A | 样本自检（ffprobe + 解码） | 9/9 通过 | 2026-11-30T08:10:25.101Z |
| D3-A | 源 / 产物对比（工具抽查） | 见第二节（2 份） | 2026-11-30T08:08:50.978Z |
| D3-B/C | 全形态端到端闭环 | 35/36 通过 | 2026-11-30T08:59:57.883Z |
| D3-D | 异常与恢复 | 11/11 通过 | 2026-11-30T09:13:13.252Z |
| D3-E | 人工播放（VLC / Chrome / Edge） | 0/7 已填（共 7 组产物） | 2026-11-30T09:28:03.722Z |

## 一、D3-A 样本自检

- FFmpeg：ffmpeg version 9.0.2-full_build-www.gyan.dev Copyright (c) 2000-2026 the FFmpeg developers
- 结果：9/9 通过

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

## 二、D3-A 源 / 产物对比

> 由 `verify.mjs compare` 生成的抽查记录（含用于验证校验能力的有意负例），非验收项；
> 全样本的源 / 产物对比见第三节。

### negative

- 源：`e2e/media/samples/s1-ts/index.m3u8`
- 产物：`e2e/media/reports/_smoke-video.ts`
- 结果：**存在失败项**

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 源媒体可读取 | 通过 | ok |
| 产物可读取 | 通过 | ok |
| 视频轨存在 | 通过 | h264 640x360 |
| 音频轨存在 | **失败** | 产物无音频轨，源含音频 |
| 视频编码一致 | 通过 | 源 h264 / 产物 h264 |
| 视频分辨率一致 | 通过 | 源 640x360 / 产物 640x360 |
| 时长合理 | 通过 | 源 6.00s / 产物 6.00s（容差 1.00s） |
| 产物可完整解码 | 通过 | ffmpeg 解码无错误 |

### s1-ts-smoke

- 源：`e2e/media/samples/s1-ts/index.m3u8`
- 产物：`e2e/media/reports/_smoke.ts`
- 结果：通过

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 源媒体可读取 | 通过 | ok |
| 产物可读取 | 通过 | ok |
| 视频轨存在 | 通过 | h264 640x360 |
| 音频轨存在 | 通过 | aac 48000Hz |
| 视频编码一致 | 通过 | 源 h264 / 产物 h264 |
| 视频分辨率一致 | 通过 | 源 640x360 / 产物 640x360 |
| 音频编码一致 | 通过 | 源 aac / 产物 aac |
| 时长合理 | 通过 | 源 6.00s / 产物 6.02s（容差 1.00s） |
| 音视频时间轴正常 | 通过 | 起播偏移 0.021s（阈值 1s） |
| 产物可完整解码 | 通过 | ffmpeg 解码无错误 |

## 三、D3-B/C 全形态端到端闭环

- 浏览器：chromium(playwright)
- 检查结果：35/36 通过

| 样本 | 形态 / 处理 | 下载 | 合并导出 | 产物媒体校验 | 音轨产物校验 |
| --- | --- | --- | --- | --- | --- |
| s1-ts | in-band | 通过 | 通过 | 通过 | — |
| s2-fmp4 | in-band | 通过 | 通过 | 通过 | — |
| s3-fmp4-audio | remux | 通过 | 通过 | **失败** | — |
| s4-ts-audio | separate | 通过 | 通过 | 通过 | 通过 |
| s5-ts-aes | in-band | 通过 | 通过 | 通过 | — |
| s6-fmp4-aes | in-band | 通过 | 通过 | 通过 | — |
| s7-fmp4-byterange | in-band | 通过 | 通过 | 通过 | — |

> D3-B/C 失败项（详见第六节），按「先只记录，不改引擎」登记：
> - `s3-fmp4-audio 产物媒体校验` 复用产物媒体属性与视频源一致、含音轨，且可完整解码：{"output":"C:\\Users\\lu\\AppData\\Local\\Temp\\playwright-artifacts-LsXWa4\\b33fee0c-1cef-461c-aa69-cce121466e4e","size":609041,"remuxHasAudio":true,"checks":["源媒体可读取:ok","产物可读取:ok","视频轨存在:ok","音频轨存在:ok","视频编码一致:ok","视频分辨率一致:ok","时长合理:FAIL","音视频时间轴正常:FAIL","产物可完整解码:ok"]}

## 四、D3-D 异常与恢复

- 浏览器：chromium(playwright)
- 检查结果：11/11 通过

| 场景 | 说明 | 结果 |
| --- | --- | --- |
| R1-瞬时失败重试 | 分片前 2 次返回 500，自动重试后成功 | 通过 |
| R2-超时重试 | 分片首次请求挂起，超时后自动重试成功 | 通过 |
| R3-失败后手动续传 | 分片重试耗尽→任务失败，手动「重试」只补缺片 | 通过 |
| R4-浏览器重启恢复 | 下载中关闭浏览器，重启后停在已暂停，点继续补齐 | 通过 |

## 五、D3-E 人工播放（VLC / Chrome / Edge）

- 产物来源浏览器：chromium(playwright)
- 产物目录：`e2e/artifacts/playback/<样本>/`

> 人工播放结果来自 `reports/playback.json` 的 `results` 字段；空值显示为「未测」。

| 样本 | 产物 | VLC | Chrome | Edge | 说明 |
| --- | --- | --- | --- | --- | --- |
| s1-ts | `index.ts` | 未测 | 未测 | 未测 |  |
| s2-fmp4 | `index.mp4` | 未测 | 未测 | 未测 |  |
| s3-fmp4-audio | `master.mp4` | 未测 | 未测 | 未测 |  |
| s4-ts-audio | `master.ts` | 未测 | 未测 | 未测 |  |
| s4-ts-audio | `master.audio.ts`（音轨） | 未测 | 未测 | 未测 | |
| s5-ts-aes | `index.ts` | 未测 | 未测 | 未测 |  |
| s6-fmp4-aes | `index.mp4` | 未测 | 未测 | 未测 |  |
| s7-fmp4-byterange | `index.mp4` | 未测 | 未测 | 未测 |  |

## 六、遗留项汇总

以下失败项按「先只记录，不改引擎」原则登记，修复另开阶段：

- D3-B/C `s3-fmp4-audio 产物媒体校验` 复用产物媒体属性与视频源一致、含音轨，且可完整解码：{"output":"C:\\Users\\lu\\AppData\\Local\\Temp\\playwright-artifacts-LsXWa4\\b33fee0c-1cef-461c-aa69-cce121466e4e","size":609041,"remuxHasAudio":true,"checks":["源媒体可读取:ok","产物可读取:ok","视频轨存在:ok","音频轨存在:ok","视频编码一致:ok","视频分辨率一致:ok","时长合理:FAIL","音视频时间轴正常:FAIL","产物可完整解码:ok"]}

