/**
 * HLS 分片合并：把 IndexedDB 中已持久化的分片按播放顺序合成一个文件。
 *
 * 负责：
 * - TS：按序直接拼接（HLS 播放器同样如此），输出 MPEG-TS；
 * - fMP4：以初始化段（EXT-X-MAP）开头，再依次拼接媒体分片，
 *   输出 fragmented MP4。
 *
 * 视频轨与独立音轨（AUDIO rendition）默认分别合并为两个文件；当两个轨道
 * 都是 fMP4 时，由 mergeTaskProduct 进一步复用为单个 MP4。
 *
 * 不负责：格式统一（remux 的具体实现见 mp4Remux.ts）、AES-128 解密、
 * 文件落盘。
 *
 * 分片来自 hlsStorage 而非内存，因此合并大文件时不需要分片常驻 JS 堆；
 * 合并前会校验分片是否连续完整，缺片时明确报错，避免导出
 * 「看起来完整、实际不可播放」的文件。
 */
import {
  compareSegmentIndex,
  getSegment,
  getSegments,
  getTask,
} from "./hlsStorage";
import { remuxFmp4 } from "./mp4Remux";
import { stripCencFromInit } from "./cencDecrypt";
import type {
  HlsStorageTask,
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "../types/download";

export interface HlsMergeResult {
  /** 所属任务 ID */
  taskId: string;

  /** 输出容器格式：存在初始化段即为 fmp4，否则为 ts */
  format: "ts" | "fmp4";

  /** 输出 MIME 类型 */
  mimeType: string;

  /** 合并后的完整文件 */
  blob: Blob;

  /** 参与合并的媒体分片数 */
  segmentCount: number;

  /** 是否包含初始化段 */
  hasInit: boolean;

  /** 合并后字节数 */
  bytes: number;

  /** 是否把视频与音轨复用为了单个 MP4（仅 fMP4 源可能出现） */
  remuxed?: boolean;
}

/** 合并哪个轨道：视频轨或独立音轨 */
export type HlsMergeKind = "video" | "audio";

interface TrackTypes {
  init: StoredHlsSegmentType;
  media: StoredHlsSegmentType;
}

const TRACK_TYPES: Record<HlsMergeKind, TrackTypes> = {
  video: { init: "init", media: "media" },
  audio: { init: "audio-init", media: "audio" },
};

const FMP4_MIME = "video/mp4";
const TS_MIME = "video/mp2t";

/**
 * 合并前把初始化段的加密样本入口还原为明文（encv/enca → frma 声明的
 * 原始格式，并去掉 sinf）。分片在下载阶段已解密，若保留加密描述，
 * 播放器会再次按加密流处理。未声明 CENC 时原样返回，可无脑调用。
 *
 * HLS 与 DASH 两个合并器共用：DASH 在计划阶段已拒绝 CENC，这里属于防御。
 */
export async function plainInitBlob(blob: Blob): Promise<Blob> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const plain = stripCencFromInit(bytes);

  return plain.length === bytes.length
    ? blob
    : new Blob([plain], { type: blob.type });
}

/** 媒体分片按序号升序 */
function mediaSegments(
  segments: StoredHlsSegment[],
  type: StoredHlsSegmentType
): StoredHlsSegment[] {
  return segments
    .filter((segment) => segment.type === type)
    .sort((a, b) => compareSegmentIndex(a.index, b.index));
}

/** 找出 0..total-1 中缺失的分片序号 */
function missingIndexes(
  media: StoredHlsSegment[],
  total: number
): number[] {
  const present = new Set(media.map((segment) => segment.index));

  const missing: number[] = [];

  for (let index = 0; index < total; index++) {
    if (!present.has(index)) missing.push(index);
  }

  return missing;
}

/** 读取指定轨道的容器格式与分片总数 */
function trackDescriptor(
  task: HlsStorageTask,
  kind: HlsMergeKind
): { format: "ts" | "fmp4"; total: number } {
  if (kind === "audio") {
    if (!task.audio) {
      throw new Error("该任务没有独立音轨");
    }

    return {
      format: task.audio.format,
      total: task.audio.totalSegments,
    };
  }

  return { format: task.format, total: task.totalSegments };
}

/**
 * 合并某个任务的一个轨道。
 *
 * 缺片、缺少初始化段或任务数据不存在时抛出错误，而不是返回残缺文件。
 */
export async function mergeTaskSegments(
  taskId: string,
  kind: HlsMergeKind = "video"
): Promise<HlsMergeResult> {
  const task = await getTask(taskId);

  if (!task) {
    throw new Error("任务数据不存在，可能已被删除");
  }

  const { format, total } = trackDescriptor(task, kind);
  const types = TRACK_TYPES[kind];

  const segments = await getSegments(taskId);

  const init = segments.find(
    (segment) => segment.type === types.init
  );
  const media = mediaSegments(segments, types.media);

  if (format === "fmp4" && !init) {
    throw new Error("缺少初始化段，无法合并为 fMP4");
  }

  const missing = missingIndexes(media, total);

  if (missing.length > 0) {
    const head = missing.slice(0, 10).join("、");
    const tail = missing.length > 10 ? " 等" : "";

    throw new Error(
      `分片不完整，缺少 ${missing.length} 个分片（序号 ${head}${tail}）`
    );
  }

  // 初始化段必须排在最前，其后才是媒体分片
  const parts: Blob[] = [];

  if (init) parts.push(await plainInitBlob(init.blob));

  for (const segment of media) {
    parts.push(segment.blob);
  }

  const mimeType =
    format === "fmp4"
      ? kind === "audio"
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
    hasInit: !!init,
    bytes: blob.size,
  };
}

export async function* readVodTsParts(taskId: string, task: HlsStorageTask): AsyncGenerator<Blob> {
  if (task.audio || task.format !== "ts" || task.plan?.init || await getSegment(taskId, "init", 0)) {
    throw new Error("仅支持无独立音轨的 TS 转 MP4，请保存原格式");
  }
  if (task.plan?.hasTimelineBreaks) throw new Error("播放列表存在时间线断点，请保存原格式");
  const total = task.plan?.segments.length ?? task.totalSegments;
  if (total <= 0) throw new Error("没有可转换的分片");
  for (let index = 0; index < total; index++) {
    const part = await getSegment(taskId, "media", index);
    const expected = task.plan?.segments[index];
    if (!part?.blob?.size || part.blob.size !== part.size || (expected && expected.uri !== part.uri)) {
      throw new Error(`缺少或损坏的 TS 分片（序号 ${index}）`);
    }
    yield part.blob;
  }
}

/**
 * 合并任务产物：视频与音轨都是 fMP4 时复用为单个 MP4，
 * 否则只合并视频轨（音轨由调用方按需用 mergeTaskSegments 单独合并）。
 *
 * 复用失败（例如流不是可解析的 fMP4）时抛出错误，不做静默降级，
 * 避免落盘一个「号称已复用、实际结构不完整」的文件。
 */
export async function mergeTaskProduct(
  taskId: string
): Promise<HlsMergeResult> {
  const task = await getTask(taskId);

  if (!task) {
    throw new Error("任务数据不存在，可能已被删除");
  }

  const video = await mergeTaskSegments(taskId, "video");

  const canRemux =
    video.format === "fmp4" && task.audio?.format === "fmp4";

  if (!canRemux) return video;

  const audio = await mergeTaskSegments(taskId, "audio");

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
