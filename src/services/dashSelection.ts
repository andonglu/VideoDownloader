/**
 * DASH 轨道选择策略（V0.3.1-B）。
 *
 * 供 Popup 展示与后续下载引擎共用，避免两处逻辑分叉。
 * 只处理单 Period（解析器已保证），选择口径与 HLS 的
 * `pickAutoVariant` 保持一致：自动 = 最高带宽。
 */
import type {
  DashAdaptationSet,
  DashManifest,
  DashRepresentation,
} from "../types/dash";

export type DashTrackKind = "video" | "audio";

/** 按 contentType 或 mimeType 前缀判定轨道类型，其它返回 null */
export function trackKind(
  adaptation: DashAdaptationSet
): DashTrackKind | null {
  const contentType = adaptation.contentType?.toLowerCase();

  if (contentType === "video" || contentType === "audio") {
    return contentType;
  }

  const mimeType = adaptation.mimeType?.toLowerCase();

  if (mimeType?.startsWith("video/")) return "video";
  if (mimeType?.startsWith("audio/")) return "audio";

  return null;
}

/** 取第一个指定类型的 AdaptationSet（单 Period 前提） */
export function findTrack(
  manifest: DashManifest,
  kind: DashTrackKind
): DashAdaptationSet | undefined {
  const period = manifest.periods[0];

  if (!period) return undefined;

  return period.adaptations.find(
    (adaptation) => trackKind(adaptation) === kind
  );
}

/** 自动模式目标：最高带宽的 Representation */
export function pickAutoRepresentation(
  adaptation: DashAdaptationSet
): DashRepresentation | undefined {
  const pool = adaptation.representations;

  if (pool.length === 0) return undefined;

  return pool.reduce((best, current) =>
    current.bandwidth > best.bandwidth ? current : best
  );
}

/**
 * 当前生效的 Representation：手动选择优先，找不到（或未选）时回落到自动目标。
 *
 * 选择项以 `@id` 标识，不用数组下标——清单刷新后下标可能变。
 */
export function resolveRepresentation(
  adaptation: DashAdaptationSet,
  selectedId: string | null | undefined
): DashRepresentation | undefined {
  if (selectedId) {
    const selected = adaptation.representations.find(
      (representation) => representation.id === selectedId
    );

    if (selected) return selected;
  }

  return pickAutoRepresentation(adaptation);
}

export interface DashRepresentationSummary {
  /** 分片数量 */
  segments: number;

  /** 累计时长，单位秒 */
  duration: number;

  /** 初始化段地址 */
  initUri?: string;

  /** 是否加密（存在 ContentProtection） */
  encrypted: boolean;
}

/** 汇总单个轨道的分片信息 */
export function summarizeRepresentation(
  representation: DashRepresentation
): DashRepresentationSummary {
  const duration = representation.segments.reduce(
    (total, segment) => total + segment.duration,
    0
  );

  return {
    segments: representation.segments.length,
    duration: Number(duration.toFixed(3)),
    initUri: representation.init?.uri,
    encrypted: representation.contentProtection.length > 0,
  };
}

/** 清单里是否存在加密轨道（任一 Representation 带 ContentProtection） */
export function isEncryptedManifest(manifest: DashManifest): boolean {
  return manifest.periods.some((period) =>
    period.adaptations.some((adaptation) =>
      adaptation.representations.some(
        (representation) =>
          representation.contentProtection.length > 0
      )
    )
  );
}
