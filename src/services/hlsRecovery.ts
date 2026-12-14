/**
 * 跨运行环境任务恢复：把 IndexedDB 中的任务记录与分片还原为
 * 「对外任务快照」与「可续传的运行期数据」。
 *
 * 职责：
 * - 校正进度：以实际持久化的分片为准重算完成数与字节数；
 * - 状态归一化：把「下载中」转换为可恢复的「已暂停」；
 * - 重建分片计划：还原初始化段（EXT-X-MAP）与含 BYTERANGE 的媒体分片，
 *   并给出已落库分片对应的下载结果，供续传跳过。
 *
 * 纯函数，不触碰网络与 IndexedDB，便于 Background 与 Offscreen 共用，
 * 从根上避免两个内存 Map 出现状态分叉。
 */
import type {
  HlsAudioTrackState,
  HlsDownloadStatus,
  HlsDownloadTask,
  HlsExportState,
  HlsMergeState,
  HlsStorageTask,
  StoredAudioRendition,
  StoredHlsSegment,
  StoredHlsSegmentType,
  StoredTrackPlan,
} from "../types/download";
import type { HlsRendition } from "../types/hls";
import type { SegmentDownloadResult } from "./hlsDownloader";
import type { HlsFragmentPlan } from "./hlsFragments";
import { toPendingExportState } from "./exportReconcile";

const VIDEO_INIT = "init";
const VIDEO_MEDIA = "media";
const AUDIO_INIT = "audio-init";
const AUDIO_MEDIA = "audio";

/** 恢复出的运行期数据；Offscreen 据此重建 TaskRuntime */
export interface RecoveredRuntimeData {
  /** 实际下载分片的媒体播放列表地址 */
  playlistUrl: string;

  /** 用户手动选择的 Variant URI */
  variantUri: string | null;

  /** 视频轨分片计划 */
  plan: HlsFragmentPlan;

  /** 已落库的视频初始化段 */
  init?: SegmentDownloadResult;

  /** 视频媒体分片结果（续传时作为 previous） */
  results: SegmentDownloadResult[];

  /** 独立音轨媒体播放列表地址 */
  audioUrl?: string;

  /** 独立音轨分片计划 */
  audioPlan?: HlsFragmentPlan;

  /** 独立音轨元信息 */
  audioRendition?: HlsRendition;

  /** 已落库的音轨初始化段 */
  audioInit?: SegmentDownloadResult;

  /** 音轨媒体分片结果（续传时作为 previous） */
  audioResults: SegmentDownloadResult[];
}

/** 某类分片在存储中出现的数量 */
function countType(
  segments: StoredHlsSegment[],
  type: StoredHlsSegmentType
): number {
  return segments.filter((segment) => segment.type === type)
    .length;
}

/** 某几类分片的字节总数 */
function sumBytes(
  segments: StoredHlsSegment[],
  types: StoredHlsSegmentType[]
): number {
  const wanted = new Set(types);

  return segments.reduce(
    (sum, segment) =>
      wanted.has(segment.type) ? sum + segment.size : sum,
    0
  );
}

/**
 * 判断持久化分片是否携带有效 Blob。
 *
 * 空引用（记录损坏）、0 字节 Blob、以及 Blob 实际字节数与记录 size
 * 不一致，都视为无效数据，不能当作已下载。
 */
function hasValidBlob(segment: StoredHlsSegment): boolean {
  const blob = segment.blob;

  if (!blob || typeof blob.size !== "number" || blob.size <= 0) {
    return false;
  }

  return segment.size === blob.size;
}

/** 视频轨分片总数：优先以计划为准，旧记录回退到摘要 */
function videoTotal(record: HlsStorageTask): number {
  return record.plan?.segments.length ?? record.totalSegments;
}

/** 音轨分片总数；没有独立音轨时为 0 */
function audioTotal(record: HlsStorageTask): number {
  if (!record.audio) return 0;

  return (
    record.audio.plan?.segments.length ??
    record.audio.totalSegments
  );
}

/** 恢复完整性评估结果 */
export interface RecoveryAssessment {
  /** 该任务的必需数据是否都已持久化 */
  complete: boolean;

  /** 不可完整恢复时的缺失原因（用于提示用户） */
  reason?: string;
}

/**
 * 校验单个轨道（视频 / 独立音轨）的持久化完整性，返回缺失原因。
 *
 * 检查项：
 * - 计划含初始化段（EXT-X-MAP）时必须存在对应类型的初始化段记录，
 *   其 URI 必须与计划一致，且记录必须携带有效 Blob
 *   （与 rebuildInit() 判定保持一致）；
 * - 媒体分片下标必须从 0 连续覆盖到计划总数；
 * - 已落库分片的 URI 必须与计划一致（避免把过期分片当作已下载）。
 *
 * 完整时返回 undefined。旧记录没有计划时只能退化为「按分片数 + 下标连续」
 * 判定，URI 一致性无法校验。
 */
function assessTrack(
  segments: StoredHlsSegment[],
  mediaType: StoredHlsSegmentType,
  initType: StoredHlsSegmentType,
  plan: StoredTrackPlan | undefined,
  total: number,
  label: string
): string | undefined {
  if (plan?.init) {
    const initSegment = segments.find((item) => item.type === initType);

    if (!initSegment) {
      return `${label}缺少初始化段（EXT-X-MAP）`;
    }

    // 与 rebuildInit() 保持一致：地址与计划不符说明是过期数据，
    // 不能被当作已下载，必须重新下载。
    if (
      plan.init.uri &&
      initSegment.uri &&
      initSegment.uri !== plan.init.uri
    ) {
      return `${label}初始化段地址与计划不一致（EXT-X-MAP）`;
    }

    // 记录存在但数据损坏（空 Blob / 大小不符）同样不能当作有效初始化段
    if (!hasValidBlob(initSegment)) {
      return `${label}初始化段数据无效（EXT-X-MAP）`;
    }
  }

  const expected = plan?.segments.length ?? total;

  if (expected === 0) return undefined;

  const stored = new Map<number | string, StoredHlsSegment>();

  for (const segment of segments) {
    if (segment.type === mediaType) {
      stored.set(segment.index, segment);
    }
  }

  for (let index = 0; index < expected; index++) {
    const segment = stored.get(index);

    if (!segment) {
      return `${label}分片不连续：缺少第 ${index + 1} 个分片`;
    }

    const planned = plan?.segments[index];

    if (planned && planned.uri !== segment.uri) {
      return `${label}分片地址与计划不一致：第 ${index + 1} 个分片`;
    }
  }

  return undefined;
}

/**
 * 评估任务能否从持久化数据完整恢复。
 *
 * 只要任意一条轨道缺少必需数据（初始化段 / 分片不连续 / URI 不匹配），
 * 就不能判定为「已完成」，避免把不完整任务当成可合并对象。
 */
export function assessRecovery(
  record: HlsStorageTask,
  segments: StoredHlsSegment[]
): RecoveryAssessment {
  const videoReason = assessTrack(
    segments,
    VIDEO_MEDIA,
    VIDEO_INIT,
    record.plan,
    videoTotal(record),
    "视频轨"
  );

  if (videoReason) return { complete: false, reason: videoReason };

  if (record.audio) {
    const audioReason = assessTrack(
      segments,
      AUDIO_MEDIA,
      AUDIO_INIT,
      record.audio.plan,
      audioTotal(record),
      "音轨"
    );

    if (audioReason) {
      return { complete: false, reason: audioReason };
    }
  }

  return { complete: true };
}

/**
 * 归一化任务状态。
 *
 * 「下载中」在重启后无法自动继续，统一转为「已暂停」等待用户操作；
 * 已取消保留原样（由调用方决定是否跳过）；缺片 / 缺初始化段的任务即使
 * 曾标记完成也会降级为「已暂停」，避免把不完整任务当成可合并对象。
 */
export function normalizeStatus(
  record: HlsStorageTask,
  segments: StoredHlsSegment[]
): HlsDownloadStatus {
  const raw = record.status;

  if (raw === "canceled") return "canceled";
  if (raw === "queued") return "queued";

  const { complete } = assessRecovery(record, segments);

  switch (raw) {
    case "failed":
      return "failed";
    case "paused":
      return "paused";
    case "downloading":
      return "paused";
    case "completed":
      return complete ? "completed" : "paused";
    default:
      // 旧记录没有状态字段：按分片完整度推断
      return complete ? "completed" : "paused";
  }
}

/** 由存储的分片与计划还原媒体分片下载结果 */
function rebuildResults(
  segments: StoredHlsSegment[],
  mediaType: StoredHlsSegmentType,
  plan: HlsFragmentPlan
): SegmentDownloadResult[] {
  const stored = new Map<number | string, StoredHlsSegment>();

  for (const segment of segments) {
    if (segment.type === mediaType) {
      stored.set(segment.index, segment);
    }
  }

  return plan.segments.map((fragment, index) => {
    const segment = stored.get(index);

    if (segment && segment.uri === fragment.uri) {
      // 已落库且与计划一致：标记成功，续传时跳过；Blob 从存储按需读取
      return {
        uri: segment.uri,
        range: fragment.range,
        ok: true,
        bytes: segment.size,
        retries: 0,
        outcome: "success" as const,
      };
    }

    // 缺失或地址与计划不一致：不能当作已下载，必须重新下载
    return {
      uri: fragment.uri,
      range: fragment.range,
      ok: false,
      bytes: 0,
      retries: 0,
      outcome: "pending" as const,
    };
  });
}

/** 由存储的初始化段还原下载结果 */
function rebuildInit(
  segments: StoredHlsSegment[],
  initType: StoredHlsSegmentType,
  plannedUri?: string
): SegmentDownloadResult | undefined {
  const segment = segments.find(
    (item) => item.type === initType
  );

  if (!segment) return undefined;

  // 计划中记录了初始化段地址时，地址不一致说明是过期数据，需重新下载
  if (plannedUri && segment.uri && segment.uri !== plannedUri) {
    return undefined;
  }

  // 与 assessTrack() 保持一致：数据损坏（空 Blob / 大小不符）不能标记成功，
  // 否则续传会跳过下载、合并时缺失正确的初始化段
  if (!hasValidBlob(segment)) return undefined;

  return {
    uri: segment.uri || plannedUri || "",
    ok: true,
    bytes: segment.size,
    retries: 0,
    outcome: "success",
  };
}

/** 由持久化元信息还原 HlsRendition */
function toRendition(
  rendition?: StoredAudioRendition
): HlsRendition | undefined {
  if (!rendition) return undefined;

  return {
    type: "AUDIO",
    groupId: rendition.groupId,
    name: rendition.name,
    language: rendition.language,
    isDefault: false,
    autoselect: false,
    forced: false,
    attributes: {},
  };
}

/** 构造音轨状态快照 */
function rebuildAudioState(
  record: HlsStorageTask,
  segments: StoredHlsSegment[],
  taskStatus: HlsDownloadStatus
): HlsAudioTrackState | undefined {
  const audio = record.audio;

  if (!audio) return undefined;

  const total = audioTotal(record);
  const completed = Math.min(
    countType(segments, AUDIO_MEDIA),
    total
  );

  const status: HlsAudioTrackState["status"] =
    total > 0 && completed >= total
      ? "completed"
      : taskStatus === "failed"
        ? "failed"
        : "downloading";

  return {
    groupId: audio.rendition?.groupId ?? "",
    name: audio.rendition?.name ?? "音轨",
    language: audio.rendition?.language,
    url: audio.url ?? "",
    status,
    total,
    completed,
    bytes: sumBytes(segments, [AUDIO_INIT, AUDIO_MEDIA]),
    format: audio.format,
    updatedAt: record.updatedAt,
  };
}

/** 由持久化记录还原合并状态；瞬态的「合并中」重启后视为未合并 */
function toMergeState(
  merge?: HlsMergeState
): HlsMergeState | undefined {
  if (!merge || merge.status === "merging") return undefined;

  return merge;
}

/**
 * 由持久化记录还原导出状态；
 * 瞬态的「保存中」重启后转为「结果待确认」，由原生下载记录对账。
 */
function toExportState(
  state?: HlsExportState
): HlsExportState | undefined {
  if (!state) return undefined;

  return toPendingExportState({
    ...state,
    error:
      state.status === "saving"
        ? state.error ?? "上次保存结果未确认，可重试"
        : state.error,
  });
}

/**
 * 由持久化记录与分片重建对外任务快照。
 *
 * 进度以实际落库的分片为准，因此即使摘要与实际不一致也能校正。
 * 已完成任务缺少必需数据时降级为「已暂停」，并把缺失原因写入 error，
 * 供 Popup 提示用户（例如「视频轨缺少初始化段（EXT-X-MAP）」）。
 */
export function rebuildTaskSnapshot(
  record: HlsStorageTask,
  segments: StoredHlsSegment[]
): HlsDownloadTask {
  const assessment = assessRecovery(record, segments);
  const status = normalizeStatus(record, segments);
  const total = videoTotal(record);

  // 曾标记完成、但缺少必需数据而被降级：提示缺失原因，便于用户重试
  const downgraded =
    record.status === "completed" && status !== "completed";

  return {
    id: record.taskId,
    tabId: record.tabId ?? -1,
    sourceUrl: record.sourceUrl ?? record.playlistUrl ?? "",
    filenameStem: record.filenameStem,
    ...(record.audioOnly ? { audioOnly: true } : {}),
    ...(record.downloadFolder ? { downloadFolder: record.downloadFolder } : {}),
    url: record.playlistUrl ?? record.sourceUrl ?? "",
    status,
    total,
    completed: Math.min(
      countType(segments, VIDEO_MEDIA),
      total
    ),
    failed: 0,
    bytes: sumBytes(segments, [VIDEO_INIT, VIDEO_MEDIA]),
    retries: 0,
    error:
      downgraded && assessment.reason
        ? assessment.reason
        : record.error,
    sourceFormat: record.format,
    outputFormat: record.outputFormat,
    merge: toMergeState(record.merge),
    export: toExportState(record.export),
    audioExport: toExportState(record.audioExport),
    audio: rebuildAudioState(record, segments, status),
    startedAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * 由持久化记录重建可续传的运行期数据。
 *
 * 记录缺少分片计划（旧版本数据）时返回 null，
 * 此时任务仍可合并 / 导出，但无法继续下载。
 */
export function rebuildRuntimeData(
  record: HlsStorageTask,
  segments: StoredHlsSegment[]
): RecoveredRuntimeData | null {
  const plan = record.plan;

  if (!plan || plan.segments.length === 0) return null;

  const data: RecoveredRuntimeData = {
    playlistUrl:
      record.playlistUrl ?? record.sourceUrl ?? "",
    variantUri: record.variantUri ?? null,
    plan,
    init: rebuildInit(segments, VIDEO_INIT, plan.init?.uri),
    results: rebuildResults(segments, VIDEO_MEDIA, plan),
    audioResults: [],
  };

  if (record.audio?.plan) {
    data.audioUrl = record.audio.url;
    data.audioPlan = record.audio.plan;
    data.audioRendition = toRendition(record.audio.rendition);
    data.audioInit = rebuildInit(
      segments,
      AUDIO_INIT,
      record.audio.plan.init?.uri
    );
    data.audioResults = rebuildResults(
      segments,
      AUDIO_MEDIA,
      record.audio.plan
    );
  }

  return data;
}
