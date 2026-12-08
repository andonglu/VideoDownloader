import type { DashManifest } from "../types/dash";
import type { Fmp4SegmentBase } from "./fmp4Probe";

/** 合成清单里的 Representation id */
export const MSE_REPRESENTATION_ID = {
  video: "mse-video",
  audio: "mse-audio",
} as const;

/**
 * 由探测结果合成单轨 SegmentBase 清单，供现有 DASH 下载链路（buildDashPlan → expandDashTrack）直接使用。
 * MIME 按轨道类型写入：纯音频链路要求 audio/mp4；响应头里的类型不可靠（常见 octet-stream）。
 */
export function buildMseManifest(url: string, base: Fmp4SegmentBase): DashManifest {
  const codecs = base.codecString;
  const representation = {
    id: MSE_REPRESENTATION_ID[base.trackKind],
    bandwidth: 0,
    mimeType: base.trackKind === "audio" ? "audio/mp4" : "video/mp4",
    ...(codecs ? { codecs } : {}),
    baseUrl: url,
    segmentBase: {
      uri: url,
      indexRange: base.indexRange,
      initializationRange: base.initializationRange,
    },
    segments: [],
    contentProtection: [],
  };
  return {
    url,
    type: "static",
    ...(base.durationSeconds !== undefined ? { mediaPresentationDuration: Number(base.durationSeconds.toFixed(3)) } : {}),
    periods: [{
      duration: base.durationSeconds !== undefined ? Number(base.durationSeconds.toFixed(3)) : undefined,
      adaptations: [{
        contentType: base.trackKind,
        mimeType: representation.mimeType,
        ...(codecs ? { codecs } : {}),
        representations: [representation],
      }],
    }],
  };
}
