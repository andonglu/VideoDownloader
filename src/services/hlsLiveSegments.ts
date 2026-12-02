/**
 * HLS 直播分片的增量枚举与去重。
 *
 * 每次播放列表刷新都会喂入一份媒体播放列表快照。本模块维护一个累计索引，
 * 只把"从没见过"的分片交给下游下载；离开滑动窗口的分片只通知、不删除。
 *
 * 分片身份是四元组：
 *   (播放列表地址, 轨道键, 不连续序号, Media Sequence)
 * URI / BYTERANGE / KEY / MAP 都是载荷，不参与身份判定。
 *
 * 纯计算：不发请求、不下载、不写 IndexedDB。
 */
import type {
  HlsMediaPlaylist,
  HlsPlaylist,
  HlsSegment,
} from "../types/hls";

import {
  planHlsFragments,
  type HlsFragment,
} from "./hlsFragments";

/** 分片的稳定身份 */
export interface HlsLiveSegmentIdentity {
  /** 媒体播放列表地址（通常是重定向后的最终 URL） */
  playlistUrl: string;

  /**
   * 轨道键。默认空串表示主轨道；独立音轨由调用方传入 rendition URI。
   * 同一条轨的所有快照必须传同一个值。
   */
  trackKey: string;

  /** 分片所属不连续区间序号 */
  discontinuitySequence: number;

  /** 分片在媒体播放列表中的序号 */
  mediaSequence: number;
}

/** 一个已见分片的完整记录 */
export interface HlsLiveSegmentRecord {
  identity: HlsLiveSegmentIdentity;

  /** 解析出的原始分片（含 duration / title / key / map 等） */
  segment: HlsSegment;

  /** 可直接交给下载器的片段（URI + BYTERANGE + KEY） */
  fragment: HlsFragment;

  /** 分片地址，方便 UI 与日志使用 */
  uri: string;

  /** 第一次见到该分片的时间 */
  firstSeenAt: number;
}

/** 同身份载荷冲突的类型 */
export type HlsLiveSegmentConflictReason =
  | "uri"
  | "range"
  | "key"
  | "map";

/** 同一身份在后续刷新里载荷发生变化 */
export interface HlsLiveSegmentConflict {
  identity: HlsLiveSegmentIdentity;
  reason: HlsLiveSegmentConflictReason;
  existing: HlsLiveSegmentRecord;
  incoming: HlsLiveSegmentRecord;
}

/** 跨刷新累计的分片索引 */
export interface HlsLiveSegmentIndex {
  trackKey: string;
  byKey: Map<string, HlsLiveSegmentRecord>;

  /** 按首次出现顺序保存的键；删除记录时只从窗口通知里排除，不真删 */
  order: string[];

  updatedAt: number;
}

/** 一次快照的枚举结果 */
export interface HlsLiveIngestResult {
  /** 本次新发现的分片 */
  added: HlsLiveSegmentRecord[];

  /** 已存在身份但载荷变化的记录；仍保留首次记录 */
  conflicts: HlsLiveSegmentConflict[];

  /** 离开播放列表窗口的分片身份（仅通知，索引里保留） */
  removed: HlsLiveSegmentIdentity[];

  /** 当前索引中全部分片，按首次出现顺序 */
  all: HlsLiveSegmentRecord[];
}

/** 可 JSON 化的索引快照，供崩溃续录使用 */
export interface SerializedHlsLiveSegmentIndex {
  version: 1;
  trackKey: string;
  updatedAt: number;
  records: HlsLiveSegmentRecord[];
}

/** 生成身份的字符串键；数组结构避免字段拼接产生歧义 */
export function identityKey(
  identity: HlsLiveSegmentIdentity
): string {
  return JSON.stringify([
    identity.playlistUrl,
    identity.trackKey,
    identity.discontinuitySequence,
    identity.mediaSequence,
  ]);
}

/** 由播放列表地址 + 分片生成身份 */
export function identityOf(
  playlistUrl: string,
  segment: HlsSegment,
  trackKey = ""
): HlsLiveSegmentIdentity {
  return {
    playlistUrl,
    trackKey,
    discontinuitySequence:
      segment.discontinuitySequence,
    mediaSequence: segment.sequence,
  };
}

export function createHlsLiveSegmentIndex(
  trackKey = ""
): HlsLiveSegmentIndex {
  return {
    trackKey,
    byKey: new Map(),
    order: [],
    updatedAt: 0,
  };
}

/** 按首次出现顺序取出全部已见分片 */
export function recordsOf(
  index: HlsLiveSegmentIndex
): HlsLiveSegmentRecord[] {
  return index.order.map((key) => {
    const record = index.byKey.get(key);

    if (!record) {
      throw new Error("分片索引不一致：键没有对应记录");
    }

    return record;
  });
}

function stableJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/**
 * 比较同一身份的载荷。
 *
 * 优先级 uri → range → key → map，只报告第一个差异：
 * 多个字段同时变化时再列全部只会让上层无从决策。
 */
function conflictOf(
  existing: HlsLiveSegmentRecord,
  incoming: HlsLiveSegmentRecord
): HlsLiveSegmentConflictReason | undefined {
  if (existing.uri !== incoming.uri) return "uri";
  if (
    stableJson(existing.fragment.range) !==
    stableJson(incoming.fragment.range)
  ) {
    return "range";
  }
  if (
    stableJson(existing.fragment.key) !==
    stableJson(incoming.fragment.key)
  ) {
    return "key";
  }
  if (
    stableJson(existing.segment.map) !==
    stableJson(incoming.segment.map)
  ) {
    return "map";
  }

  return undefined;
}

/**
 * 喂入一份媒体播放列表快照。
 *
 * 同一身份重复出现（包括同一份列表里写了两遍）时保留首次记录；
 * 载荷不一致时记入 conflicts，不覆盖、不静默放行。
 */
export function ingestSnapshot(
  index: HlsLiveSegmentIndex,
  playlist: HlsPlaylist,
  fetchedAt = Date.now()
): HlsLiveIngestResult {
  if (playlist.type !== "media") {
    throw new Error("Master 播放列表没有可枚举的分片");
  }

  return ingestMedia(index, playlist, fetchedAt);
}

function ingestMedia(
  index: HlsLiveSegmentIndex,
  playlist: HlsMediaPlaylist,
  fetchedAt: number
): HlsLiveIngestResult {
  const plan = planHlsFragments(playlist);

  if (plan.segments.length !== playlist.segments.length) {
    throw new Error("分片计划与播放列表数量不一致");
  }

  const added: HlsLiveSegmentRecord[] = [];
  const conflicts: HlsLiveSegmentConflict[] = [];
  const currentKeys = new Set<string>();

  playlist.segments.forEach((segment, i) => {
    const identity = identityOf(
      playlist.url,
      segment,
      index.trackKey
    );
    const key = identityKey(identity);
    currentKeys.add(key);

    const incoming: HlsLiveSegmentRecord = {
      identity,
      segment,
      fragment: plan.segments[i],
      uri: segment.uri,
      firstSeenAt: fetchedAt,
    };

    const existing = index.byKey.get(key);

    if (!existing) {
      index.byKey.set(key, incoming);
      index.order.push(key);
      added.push(incoming);
      return;
    }

    const reason = conflictOf(existing, incoming);

    if (reason) {
      conflicts.push({ identity, reason, existing, incoming });
    }
  });

  const removed = index.order
    .filter((key) => !currentKeys.has(key))
    .map((key) => {
      const record = index.byKey.get(key);

      if (!record) {
        throw new Error("分片索引不一致：键没有对应记录");
      }

      return record.identity;
    });

  index.updatedAt = fetchedAt;

  return { added, conflicts, removed, all: recordsOf(index) };
}

/**
 * 把一个分片从索引里移除。
 *
 * 供 C 阶段下载失败时使用：没下成功的分片不该留在索引里，
 * 否则下一轮刷新会被当作已见过而永远不再重试。
 */
export function forgetSegment(
  index: HlsLiveSegmentIndex,
  identity: HlsLiveSegmentIdentity
): void {
  const key = identityKey(identity);

  if (!index.byKey.delete(key)) return;

  index.order = index.order.filter((item) => item !== key);
}

export function serializeHlsLiveSegmentIndex(
  index: HlsLiveSegmentIndex
): SerializedHlsLiveSegmentIndex {
  return {
    version: 1,
    trackKey: index.trackKey,
    updatedAt: index.updatedAt,
    records: recordsOf(index),
  };
}

/** 恢复索引；重复身份或版本不符直接报错，不猜 */
export function restoreHlsLiveSegmentIndex(
  data: SerializedHlsLiveSegmentIndex
): HlsLiveSegmentIndex {
  if (data.version !== 1) {
    throw new Error(`不支持的分片索引版本：${data.version}`);
  }

  const index = createHlsLiveSegmentIndex(data.trackKey);

  for (const record of data.records) {
    const key = identityKey(record.identity);

    if (index.byKey.has(key)) {
      throw new Error("分片索引恢复失败：存在重复身份");
    }

    index.byKey.set(key, record);
    index.order.push(key);
  }

  index.updatedAt = data.updatedAt;

  return index;
}
