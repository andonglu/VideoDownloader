/**
 * DASH 下载计划（V0.3.1-C）。
 *
 * 把解析后的 MPD 收敛成视频单轨、音频单轨或双轨的确定分片列表，
 * 供下载器直接消费。纯函数，不发请求、不写存储。
 */
import type {
  DashAdaptationSet,
  DashByteRange,
  DashManifest,
  DashRepresentation,
} from "../types/dash";
import { findTrack, resolveRepresentation } from "./dashSelection";
import type { StrictRangeIdentity } from "./hlsDownloader";

type DashSegmentBaseDescriptor = NonNullable<DashRepresentation["segmentBase"]>;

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

  /** SegmentBase 尚待展开；展开后保留描述及经 Range 验证的身份。 */
  segmentBase?: DashSegmentBaseDescriptor;
  rangeIdentity?: StrictRangeIdentity;

  /** 初始化段；清单未声明时缺省 */
  init?: DashPlannedSegment;

  segments: DashPlannedSegment[];

  /** 分片累计时长，单位秒 */
  totalDuration: number;
}

export interface DashDownloadPlan {
  /** 纯音频清单没有视频计划 */
  video?: DashTrackPlan;

  /** 清单没有独立音轨时缺省（音频复用封装在视频轨内的情况暂不支持） */
  audio?: DashTrackPlan;
}

export interface DashPlanOptions {
  /**
   * 仅音频：只规划音频 Representation，绝不把视频轨当作降级目标。
   *
   * 清单没有可用音轨、音轨不是 fMP4 或缺少初始化段时直接报错。
   */
  audioOnly?: boolean;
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

  const { segmentBase } = representation;
  if (segmentBase) {
    return {
      kind,
      representationId: representation.id,
      segmentBase,
      init: { uri: segmentBase.uri, range: segmentBase.initializationRange },
      segments: [],
      totalDuration: 0,
    };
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
 * 规划唯一的音频轨（纯音频清单或仅音频下载）。
 *
 * 导出必须是 fMP4（初始化段 + 分片），否则无法合并为 `.m4a`。
 */
function planAudioOnly(
  audioTrack: DashAdaptationSet | undefined,
  audioRepresentationId?: string | null
): DashTrackPlan {
  const representation = audioTrack && resolveRepresentation(audioTrack, audioRepresentationId);

  if (!representation) {
    throw new DashPlanError("音频轨道没有可用的 Representation");
  }

  const audio = planTrack("audio", representation);

  if (!audio.init) {
    throw new DashPlanError("纯音频 DASH 缺少初始化段，无法合并为 fMP4");
  }

  const mimeType = (representation.mimeType ?? audioTrack?.mimeType)
    ?.split(";")[0].trim().toLowerCase();

  if (mimeType && mimeType !== "audio/mp4" && mimeType !== "application/mp4") {
    throw new DashPlanError(`纯音频 DASH 不支持 ${mimeType}，仅支持 fMP4`);
  }

  return audio;
}

/**
 * 生成下载计划。
 *
 * 只有清单不存在视频轨时才允许生成纯音频计划；
 * `options.audioOnly` 则主动跳过视频轨，仅规划音频 Representation。
 */
export function buildDashPlan(
  manifest: DashManifest,
  videoRepresentationId?: string | null,
  audioRepresentationId?: string | null,
  options?: DashPlanOptions
): DashDownloadPlan {
  const audioTrack = findTrack(manifest, "audio");

  if (options?.audioOnly) {
    if (!audioTrack) {
      throw new DashPlanError("清单中没有音频轨，无法仅下载音频（不会降级下载视频）");
    }

    return { audio: planAudioOnly(audioTrack, audioRepresentationId) };
  }

  const videoTrack = findTrack(manifest, "video");

  if (!videoTrack) {
    // 选轨按 AdaptationSet 分类；仅在 Representation 声明的视频也不能被静默丢弃。
    if (manifest.periods[0]?.adaptations.some((adaptation) =>
      adaptation.representations.some((rep) => /^video\//i.test(rep.mimeType ?? ""))
    )) {
      throw new DashPlanError("清单中存在无法识别的视频轨道，不能降级为纯音频");
    }

    if (!audioTrack) {
      throw new DashPlanError("清单中没有可用的音视频轨道");
    }

    return { audio: planAudioOnly(audioTrack, audioRepresentationId) };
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
