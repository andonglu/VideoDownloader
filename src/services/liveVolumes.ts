/**
 * 直播自动分卷的纯逻辑：设置归一化、卷累计 / 封卷判定、强制切卷、
 * 停止收敛裁剪与落盘命名。不触碰 IndexedDB / chrome API，便于单测。
 */
import type { HlsExportState } from "../types/download";
import type { HlsMap } from "../types/hls";
import { identityKey, type HlsLiveSegmentRecord } from "./hlsLiveSegments";

export const LIVE_VOLUME_SETTINGS_KEY = "liveVolumeSettings";

export interface LiveVolumeSettings {
  enabled: boolean;
  maxBytesMiB: number;
  maxDurationMin: number;
}

export type LiveVolumeSealReason =
  | "bytes"
  | "duration"
  | "discontinuity"
  | "init"
  | "stop";

/** 一个分卷：只记录媒体分片（不含初始化段）的累计与导出状态。 */
export interface StoredLiveVolume {
  /** 1 起的卷序号，用于落盘命名 */
  ordinal: number;
  /** 本卷媒体分片的 identityKey（按落库顺序） */
  segmentKeys: string[];
  /** 媒体字节累计（不含初始化段） */
  bytes: number;
  /** 视频分片 EXTINF 时长累计（秒） */
  duration: number;
  /** gap 分片计数：仅记录，不触发切卷 */
  gaps: number;
  /** 存在即表示已封卷 */
  sealReason?: LiveVolumeSealReason;
  /** fMP4 本卷使用的初始化段存储索引；TS 卷为空 */
  initIndex?: string;
  export?: HlsExportState;
}

export function normalizeLiveVolumeSettings(value: unknown): LiveVolumeSettings {
  const raw = (value ?? {}) as Partial<LiveVolumeSettings>;
  const clampInt = (input: unknown, min: number, max: number, fallback: number) => {
    const parsed = typeof input === "number" && Number.isFinite(input) ? Math.round(input) : fallback;
    return Math.min(max, Math.max(min, parsed));
  };
  return {
    enabled: raw.enabled === true,
    maxBytesMiB: clampInt(raw.maxBytesMiB, 64, 8192, 2048),
    maxDurationMin: clampInt(raw.maxDurationMin, 1, 180, 30),
  };
}

export function createLiveVolume(ordinal: number, initIndex?: string): StoredLiveVolume {
  return { ordinal, segmentKeys: [], bytes: 0, duration: 0, gaps: 0, initIndex };
}

export function cloneLiveVolumes(volumes: StoredLiveVolume[]): StoredLiveVolume[] {
  return volumes.map((volume) => ({
    ...volume,
    segmentKeys: [...volume.segmentKeys],
    export: volume.export ? { ...volume.export } : undefined,
  }));
}

/** 累计达到任一阈值即封卷（达标分片归当前卷，超出部分不超过一个分片）。 */
export function liveVolumeSealReason(
  volume: StoredLiveVolume,
  settings: LiveVolumeSettings
): "bytes" | "duration" | undefined {
  if (volume.bytes >= settings.maxBytesMiB * 1024 * 1024) return "bytes";
  if (volume.duration >= settings.maxDurationMin * 60) return "duration";
  return undefined;
}

/** 分卷初始化段按资源和字节范围落库，不覆盖旧卷引用。 */
export function liveVolumeInitIndex(map: HlsMap | undefined): string | undefined {
  if (!map) return undefined;
  const range = map.byteRange;
  if (range && range.offset === undefined) throw new Error("EXT-X-MAP 的 BYTERANGE 缺少已解析的偏移");
  return `map:${JSON.stringify([map.uri, range?.offset ?? null, range?.length ?? null])}`;
}

/** 只用于解释旧版本已落库的卷：当时缺省偏移实际下载的是 0。 */
export function storedLiveVolumeMap(map: HlsMap | undefined): HlsMap | undefined {
  if (!map?.byteRange || map.byteRange.offset !== undefined) return map;
  return { ...map, byteRange: { ...map.byteRange, offset: 0 } };
}

/** discontinuity 序号或 EXT-X-MAP 变化时强制切卷；gap 不切。 */
export function liveVolumeForcedCut(
  previous: HlsLiveSegmentRecord | undefined,
  next: HlsLiveSegmentRecord
): "discontinuity" | "init" | undefined {
  if (!previous) return undefined;
  if (liveVolumeInitIndex(storedLiveVolumeMap(previous.segment.map)) !== liveVolumeInitIndex(next.segment.map)) return "init";
  if (previous.identity.discontinuitySequence !== next.identity.discontinuitySequence) return "discontinuity";
  return undefined;
}

/** 停止 / 结束 / 失败时封住末卷；空的未封末卷直接丢弃。 */
export function sealLiveVolumeTail(volumes: StoredLiveVolume[]): void {
  const tail = volumes[volumes.length - 1];
  if (!tail || tail.sealReason) return;
  if (tail.segmentKeys.length === 0) {
    volumes.pop();
    return;
  }
  tail.sealReason = "stop";
}

/**
 * 停止提交把索引裁剪到真正落库的分片后，同步裁剪各卷并按实际字节 / 时长重算。
 * 已保存（带 export）的空卷保留以维持不可变回执；其余空卷丢弃。
 */
export function trimLiveVolumes(
  volumes: StoredLiveVolume[],
  records: readonly HlsLiveSegmentRecord[],
  saved: ReadonlyMap<string, number>
): StoredLiveVolume[] {
  const byKey = new Map(records.map((record) => [identityKey(record.identity), record]));
  const result: StoredLiveVolume[] = [];
  for (const volume of volumes) {
    const keys = volume.segmentKeys.filter((key) => saved.has(key));
    if (keys.length === 0 && !volume.export) continue;
    let bytes = 0;
    let duration = 0;
    let gaps = 0;
    for (const key of keys) {
      bytes += saved.get(key) ?? 0;
      const record = byKey.get(key);
      if (record) {
        duration += record.segment.duration;
        if (record.segment.gap) gaps += 1;
      }
    }
    result.push({ ...volume, segmentKeys: keys, bytes, duration, gaps });
  }
  sealLiveVolumeTail(result);
  return result;
}

/** 在扩展名前插入 -v{ordinal}，与任务级落盘基名保持一致。 */
export function liveVolumeFilename(base: string, ordinal: number): string {
  const dot = base.lastIndexOf(".");
  return dot > 0
    ? `${base.slice(0, dot)}-v${ordinal}${base.slice(dot)}`
    : `${base}-v${ordinal}`;
}