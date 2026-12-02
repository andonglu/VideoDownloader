/**
 * V0.3.2-G：真实 TS HLS 直播样本端到端
 *
 * ffmpeg 实时推送 H.264 + AAC MPEG-TS HLS（滚动窗口 + delete_segments）
 * → 真实浏览器扩展录制到 ENDLIST → 自动合并导出 →
 * 产物另存稳定路径，交给 live-verify.mjs 做完整性 / ffprobe / 解码 / 播放验收。
 */
import path from "node:path";

import { ROOT, ARTIFACTS, runLiveRecording } from "./media/live-harness.mjs";

const failed = await runLiveRecording({
  id: "live-ts",
  port: 8095,
  segmentType: "mpegts",
  pagePath: path.join(ROOT, "e2e", "v032g-test.html"),
  productName: "product.ts",
  streamDir: path.join(ARTIFACTS, "live-stream-ts"),
  liveDir: path.join(ARTIFACTS, "live"),
  profilePrefix: "vd-e2e-g",
  screenshotName: "v032g-saved.png",
  checks: {
    record: {
      id: "T1",
      name: "真实 TS HLS 直播录制到 ENDLIST 并自动合并导出",
    },
    source: {
      id: "T2",
      name: "源流是真实 MPEG-TS HLS 且以 ENDLIST 正常收尾",
    },
    liveRate: {
      id: "T5",
      name: "录制中可见速率且不显示剩余时间",
    },
    globalList: {
      id: "T4",
      name: "全局任务列表可见本次直播录制（含引擎标记与 data-live-status）",
    },
    exported: {
      id: "T3",
      name: "导出产物已另存到稳定路径",
    },
  },
  sourceReady: (text) =>
    text.includes("#EXTINF") &&
    !text.includes("#EXT-X-MAP") &&
    /\.ts(\?|$)/m.test(text),
  sourcePass: (initial, final, ffmpegResult) =>
    !initial.includes("#EXT-X-MAP") &&
    final.includes("#EXT-X-ENDLIST") &&
    /\.ts(\?|$)/m.test(final) &&
    ffmpegResult.code === 0,
});

process.exit(failed ? 1 : 0);
