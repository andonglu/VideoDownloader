/**
 * V0.3.2-F / G：真实 fMP4 HLS 直播样本端到端
 *
 * ffmpeg 实时推送 fMP4 HLS → 扩展录制到 ENDLIST → 自动合并导出 →
 * 产物另存稳定路径，交给 live-verify.mjs 做完整性 / ffprobe / 解码 / 播放验收。
 *
 * G 阶段改为复用 live-harness：补充分片身份采集与失败路径资源回收，
 * 检查项仍为 F1–F3，供 fMP4 回归与归档兼容。
 */
import path from "node:path";

import { ROOT, ARTIFACTS, runLiveRecording } from "./media/live-harness.mjs";

const failed = await runLiveRecording({
  id: "live-fmp4",
  port: 8094,
  segmentType: "fmp4",
  pagePath: path.join(ROOT, "e2e", "v032f-test.html"),
  productName: "product.mp4",
  streamDir: path.join(ARTIFACTS, "live-stream"),
  liveDir: path.join(ARTIFACTS, "live"),
  profilePrefix: "vd-e2e-f",
  screenshotName: "v032f-saved.png",
  checks: {
    record: {
      id: "F1",
      name: "真实直播录制到 ENDLIST 并自动合并导出",
    },
    source: {
      id: "F2",
      name: "源流是真实 fMP4 HLS 且以 ENDLIST 正常收尾",
    },
    liveRate: {
      id: "F5",
      name: "录制中可见速率且不显示剩余时间",
    },
    globalList: {
      id: "F4",
      name: "全局任务列表可见本次直播录制（含引擎标记与 data-live-status）",
    },
    exported: {
      id: "F3",
      name: "导出产物已另存到稳定路径",
    },
  },
  sourceReady: (text) =>
    text.includes("#EXTINF") && text.includes("#EXT-X-MAP"),
  sourcePass: (initial, final, ffmpegResult) =>
    initial.includes("#EXT-X-MAP") &&
    final.includes("#EXT-X-ENDLIST") &&
    ffmpegResult.code === 0,
});

process.exit(failed ? 1 : 0);
