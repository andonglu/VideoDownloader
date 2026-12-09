/**
 * HLS 分片规划：把媒体播放列表转成「初始化段 + 媒体分片」下载计划。
 *
 * 负责解析 BYTERANGE：
 * - 显式 offset 时直接使用；
 * - 省略 offset 时，接着同一资源上一段的末尾继续（RFC 8216 4.3.2.2）。
 *
 * 同时把 EXT-X-KEY 的加密信息带到分片上（IV 已归一化），
 * 便于下载阶段直接解密；初始化段（EXT-X-MAP）暂按未加密处理。
 *
 * 只做纯计算，不发起网络请求。
 */
import type {
  HlsByteRange,
  HlsMap,
  HlsMediaPlaylist,
  HlsSegment,
} from "../types/hls";

import { normalizeIv } from "./hlsDecrypt";

/** 已解析的字节范围（含首含尾） */
export interface HlsFragmentRange {
  /** 起始字节（含） */
  start: number;

  /** 结束字节（含） */
  end: number;
}

/** 分片使用的加密信息；仅保留下载阶段解密所需字段 */
export interface HlsFragmentKey {
  /** 加密方式，目前支持 AES-128 与 SAMPLE-AES-CTR */
  method: string;

  /** 密钥地址 */
  uri?: string;

  /** 归一化后的 16 字节 IV（hex）；仅 AES-128 使用 */
  iv?: string;
}

/** 单个待下载片段：可能是整个资源，也可能是其中一个字节范围 */
export interface HlsFragment {
  /** 片段地址 */
  uri: string;

  /** 字节范围；不提供时表示下载整个资源 */
  range?: HlsFragmentRange;

  /** 加密信息；未加密时省略 */
  key?: HlsFragmentKey;
}

/** 可直接下载的加密方式：明文、整段 AES-128、SAMPLE-AES-CTR（CENC） */
const SUPPORTED_KEY_METHODS = new Set([
  "AES-128",
  "SAMPLE-AES-CTR",
]);

/**
 * 拒绝需要按容器还原加密样本、但当前无法处理的加密方式
 * （如 Apple 的 SAMPLE-AES / cbcs 模式加密）。在规划阶段失败，
 * 卡片即可给出明确原因，而不是等到每个分片下载后。
 */
function assertSupportedKey(method: string): void {
  if (SUPPORTED_KEY_METHODS.has(method)) return;

  throw new Error(`暂不支持 ${method} 加密`);
}

function planKey(segment: HlsSegment): HlsFragmentKey | undefined {
  const key = segment.key;

  if (!key || key.method === "NONE") return undefined;

  assertSupportedKey(key.method);

  return {
    method: key.method,
    uri: key.uri,
    iv: normalizeIv(key.iv, segment.sequence),
  };
}

export interface HlsFragmentPlan {
  /** 初始化段（EXT-X-MAP）；播放列表未声明时为 undefined */
  init?: HlsFragment;

  /** 媒体分片，按播放顺序排列 */
  hasTimelineBreaks?: boolean;
  segments: HlsFragment[];
}

function toRange(
  byteRange: HlsByteRange,
  fallbackStart: number
): HlsFragmentRange {
  const start = byteRange.offset ?? fallbackStart;

  return { start, end: start + byteRange.length - 1 };
}

function planSegment(
  segment: HlsSegment,
  nextStartByUri: Map<string, number>
): HlsFragment {
  const key = planKey(segment);
  const byteRange = segment.byteRange;

  if (!byteRange) {
    return key
      ? { uri: segment.uri, key }
      : { uri: segment.uri };
  }

  // 省略 offset 时接着同一资源上一段的末尾继续
  const range = toRange(
    byteRange,
    nextStartByUri.get(segment.uri) ?? 0
  );

  nextStartByUri.set(segment.uri, range.end + 1);

  return key
    ? { uri: segment.uri, range, key }
    : { uri: segment.uri, range };
}

export function planHlsMap(map: HlsMap): HlsFragment {
  const range = map.byteRange;
  if (!range) return { uri: map.uri, range: undefined };
  const start = range.offset;
  if (start === undefined) throw new Error("EXT-X-MAP 的 BYTERANGE 缺少已解析的偏移");
  return { uri: map.uri, range: { start, end: start + (range.length - 1) } };
}

/**
 * 把媒体播放列表规划为初始化段与媒体分片。
 */
export function planHlsFragments(
  playlist: HlsMediaPlaylist
): HlsFragmentPlan {
  const nextStartByUri = new Map<string, number>();

  const segments = playlist.segments.map((segment) =>
    planSegment(segment, nextStartByUri)
  );

  // EXT-X-MAP 会作用到其后的每个分片，取第一个声明了 MAP 的分片即可
  const map = playlist.segments.find(
    (segment) => segment.map
  )?.map;

  const init = map ? planHlsMap(map) : undefined;

  const hasTimelineBreaks = playlist.segments.some((segment, index, all) =>
    segment.gap || (index > 0 && segment.discontinuitySequence !== all[index - 1].discontinuitySequence)
  );
  return hasTimelineBreaks ? { init, segments, hasTimelineBreaks } : { init, segments };
}
