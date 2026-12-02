/**
 * DASH 下载计划（V0.3.1-C）。
 *
 * 把解析后的 MPD 收敛成「视频轨 + 可选音频轨」的确定分片列表，
 * 供下载器直接消费。纯函数，不发请求、不写存储。
 */
import type {
  DashByteRange,
  DashManifest,
  DashRepresentation,
} from "../types/dash";
import { findTrack, resolveRepresentation } from "./dashSelection";

export class DashPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DashPlanError";
  }
}

export interface DashPlannedSegment {
  uri: string;
  range?: DashByteRange;
}

export interface DashTrackPlan {
  kind: "video" | "audio";

  representationId: string;

  /** 初始化段；清单未声明时缺省 */
  init?: DashPlannedSegment;

  segments: DashPlannedSegment[];

  /** 分片累计时长，单位秒 */
  totalDuration: number;
}

export interface DashDownloadPlan {
  video: DashTrackPlan;

  /** 清单没有独立音轨时缺省（音频复用封装在视频轨内的情况暂不支持） */
  audio?: DashTrackPlan;
}

function planTrack(
  kind: "video" | "audio",
  representation: DashRepresentation
): DashTrackPlan {
  if (representation.contentProtection.length > 0) {
    throw new DashPlanError(
      `DASH 轨道 ${representation.id} 已加密（CENC），本版本不支持加密 DASH 下载`
    );
  }

  if (representation.segments.length === 0) {
    throw new DashPlanError(
      `DASH 轨道 ${representation.id} 没有可用分片`
    );
  }

  const totalDuration = representation.segments.reduce(
    (total, segment) => total + segment.duration,
    0
  );

  return {
    kind,
    representationId: representation.id,
    init: representation.init
      ? {
          uri: representation.init.uri,
          range: representation.init.byteRange,
        }
      : undefined,
    segments: representation.segments.map((segment) => ({
      uri: segment.uri,
      range: segment.byteRange,
    })),
    totalDuration: Number(totalDuration.toFixed(3)),
  };
}

/**
 * 生成下载计划。
 *
 * 视频轨必需（纯音频 DASH 很少见，等真实需求再支持）；
 * 音频轨存在就一并下载——只下视频会得到无声产物。
 */
export function buildDashPlan(
  manifest: DashManifest,
  videoRepresentationId?: string | null,
  audioRepresentationId?: string | null
): DashDownloadPlan {
  const videoTrack = findTrack(manifest, "video");
  const audioTrack = findTrack(manifest, "audio");

  if (!videoTrack) {
    throw new DashPlanError(
      "清单中没有视频轨道，暂不支持纯音频 DASH"
    );
  }

  const videoRepresentation = resolveRepresentation(
    videoTrack,
    videoRepresentationId ?? null
  );

  if (!videoRepresentation) {
    throw new DashPlanError("视频轨道没有可用的 Representation");
  }

  const audioRepresentation = audioTrack
    ? resolveRepresentation(audioTrack, audioRepresentationId ?? null)
    : undefined;

  return {
    video: planTrack("video", videoRepresentation),
    audio: audioRepresentation
      ? planTrack("audio", audioRepresentation)
      : undefined,
  };
}
