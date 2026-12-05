/**
 * HLS 直播录制产物合并。
 *
 * 与 VOD 合并最大的不同：顺序来自 B 索引的 records 数组，
 * 绝不能对 identityKey 字符串做字典序排序。
 */
import type { StoredLiveTrack } from "../types/liveStorage";

import { getSegment, getSegments } from "./hlsStorage";
import {
  plainInitBlob,
  type HlsMergeResult,
} from "./hlsMerger";
import { identityKey } from "./hlsLiveSegments";
import { remuxFmp4 } from "./mp4Remux";

const FMP4_MIME = "video/mp4";
const TS_MIME = "video/mp2t";

export async function* readLiveTsParts(
  taskId: string, track: StoredLiveTrack, audio?: StoredLiveTrack
): AsyncGenerator<Blob> {
  const records = track.index.records;
  if (audio || records.some((item) => item.segment.map) || await getSegment(taskId, track.initType, "init")) {
    throw new Error("仅支持无独立音轨的 TS 转 MP4，请保存原格式");
  }
  if (!records.length || records.length !== track.segments) throw new Error("直播索引与已录制分片不一致");
  let previous: (typeof records)[number] | undefined;
  for (const record of records) {
    if (record.segment.gap || (previous && (
      record.identity.discontinuitySequence !== previous.identity.discontinuitySequence ||
      record.identity.mediaSequence !== previous.identity.mediaSequence + 1
    ))) throw new Error("直播录制存在时间线断点，请保存原格式");
    const part = await getSegment(taskId, track.mediaType, identityKey(record.identity));
    if (!part?.blob?.size || part.blob.size !== part.size) {
      throw new Error(`缺少或损坏的 TS 分片（Media Sequence ${record.identity.mediaSequence}）`);
    }
    previous = record;
    yield part.blob;
  }
}

/** 按 B 索引的首次出现顺序合并一条 live 轨道 */
export async function mergeLiveTrack(
  taskId: string,
  track: StoredLiveTrack
): Promise<HlsMergeResult> {
  const records = track.index.records;

  if (records.length === 0) {
    throw new Error(`${track.label}没有可合并的分片`);
  }

  if (records.length !== track.segments) {
    throw new Error(
      `${track.label}索引与进度不一致（${records.length} / ${track.segments}）`
    );
  }

  const stored = await getSegments(taskId);
  const byKey = new Map<string, (typeof stored)[number]>();

  for (const segment of stored) {
    if (segment.type === track.mediaType) {
      byKey.set(String(segment.index), segment);
    }
  }

  const media = records.map((record) => {
    const key = identityKey(record.identity);
    const segment = byKey.get(key);

    if (!segment) {
      throw new Error(
        `${track.label}缺少分片（Media Sequence ${record.identity.mediaSequence}，不连续序号 ${record.identity.discontinuitySequence}）`
      );
    }

    return segment;
  });

  const init = stored.find(
    (segment) => segment.type === track.initType
  );
  const expectsInit = records.some((record) =>
    Boolean(record.segment.map)
  );

  if (expectsInit && !init) {
    throw new Error(`${track.label}缺少初始化段，无法合并为 fMP4`);
  }

  const parts: Blob[] = [];

  if (init) parts.push(await plainInitBlob(init.blob));

  for (const segment of media) parts.push(segment.blob);

  const format: "ts" | "fmp4" = init ? "fmp4" : "ts";
  const mimeType =
    format === "fmp4"
      ? track.mediaType === "audio"
        ? "audio/mp4"
        : FMP4_MIME
      : TS_MIME;

  const blob = new Blob(parts, { type: mimeType });

  return {
    taskId,
    format,
    mimeType,
    blob,
    segmentCount: media.length,
    hasInit: Boolean(init),
    bytes: blob.size,
  };
}

/**
 * 合并直播产物：视频必出；独立音轨与视频都是 fMP4 时复用为单个 MP4。
 * 不满足复用条件时只返回视频产物，音轨由导出器单独保存，不静默丢弃。
 */
export async function mergeLiveProduct(
  taskId: string,
  videoTrack: StoredLiveTrack,
  audioTrack?: StoredLiveTrack
): Promise<HlsMergeResult> {
  const video = await mergeLiveTrack(taskId, videoTrack);

  if (!audioTrack) return video;

  const audio = await mergeLiveTrack(taskId, audioTrack);

  if (video.format !== "fmp4" || audio.format !== "fmp4") {
    return video;
  }

  const bytes = remuxFmp4(
    new Uint8Array(await video.blob.arrayBuffer()),
    new Uint8Array(await audio.blob.arrayBuffer())
  );

  const blob = new Blob([bytes], { type: FMP4_MIME });

  return {
    taskId,
    format: "fmp4",
    mimeType: FMP4_MIME,
    blob,
    segmentCount: video.segmentCount + audio.segmentCount,
    hasInit: true,
    bytes: blob.size,
    remuxed: true,
  };
}
