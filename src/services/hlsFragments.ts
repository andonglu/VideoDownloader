/**
 * HLS 分片规划：把媒体播放列表转成「初始化段 + 媒体分片」下载计划。
 *
 * 负责解析 BYTERANGE：
 * - 显式 offset 时直接使用；
 * - 省略 offset 时，接着同一资源上一段的末尾继续（RFC 8216 4.3.2.2）。
 *
 * 只做纯计算，不发起网络请求。
 */
import type {
  HlsByteRange,
  HlsMediaPlaylist,
  HlsSegment,
} from "../types/hls";

/** 已解析的字节范围（含首含尾） */
export interface HlsFragmentRange {
  /** 起始字节（含） */
  start: number;

  /** 结束字节（含） */
  end: number;
}

/** 单个待下载片段：可能是整个资源，也可能是其中一个字节范围 */
export interface HlsFragment {
  /** 片段地址 */
  uri: string;

  /** 字节范围；不提供时表示下载整个资源 */
  range?: HlsFragmentRange;
}

export interface HlsFragmentPlan {
  /** 初始化段（EXT-X-MAP）；播放列表未声明时为 undefined */
  init?: HlsFragment;

  /** 媒体分片，按播放顺序排列 */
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
  const byteRange = segment.byteRange;

  if (!byteRange) {
    return { uri: segment.uri };
  }

  // 省略 offset 时接着同一资源上一段的末尾继续
  const range = toRange(
    byteRange,
    nextStartByUri.get(segment.uri) ?? 0
  );

  nextStartByUri.set(segment.uri, range.end + 1);

  return { uri: segment.uri, range };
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

  const init: HlsFragment | undefined = map
    ? {
        uri: map.uri,
        range: map.byteRange
          ? toRange(map.byteRange, 0)
          : undefined,
      }
    : undefined;

  return { init, segments };
}
