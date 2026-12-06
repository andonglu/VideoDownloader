/**
 * DASH 分片合并：把 C 阶段落进 IndexedDB 的分片按播放顺序合成一个文件。
 *
 * 分片总数由调用方传入：DASH 从 MPD 推导，恢复时从独立的 DASH 任务快照读取。
 *
 * 只做「读分片 → 排序 → 校验 → 拼接」，容器层面的音视频复用交给
 * `mp4Remux.remuxFmp4`（纯 ISO BMFF 结构操作，与来源无关）。
 *
 * 不负责：解密（CENC 在计划阶段已拒绝）、落盘、任务状态。
 */
import { compareSegmentIndex, getSegments } from "./hlsStorage";
import { remuxFmp4 } from "./mp4Remux";
import { plainInitBlob } from "./hlsMerger";
import type {
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "../types/download";

/** DASH 合并的是哪个轨道 */
export type DashMergeKind = "video" | "audio";

export interface DashMergeResult {
  /** 所属任务 ID */
  taskId: string;

  /** 本次合并的轨道（复用后为视频轨，remuxed 标记是否含音轨） */
  kind: DashMergeKind;

  /** 输出容器格式：DASH 首期只支持 fMP4 */
  format: "fmp4";

  /** 输出 MIME 类型 */
  mimeType: string;

  /** 合并后的完整文件 */
  blob: Blob;

  /** 参与合并的媒体分片数（复用后为两轨之和） */
  segmentCount: number;

  /** 是否包含初始化段 */
  hasInit: boolean;

  /** 合并后字节数 */
  bytes: number;

  /** 是否把视频与音轨复用为了单个 MP4 */
  remuxed?: boolean;
}

/**
 * 分片类型映射，必须与 C 阶段落库时一致：
 * 视频写 `init` / `media`，音轨写 `audio-init` / `audio`。
 */
const TRACK_TYPES: Record<
  DashMergeKind,
  { init: StoredHlsSegmentType; media: StoredHlsSegmentType }
> = {
  video: { init: "init", media: "media" },
  audio: { init: "audio-init", media: "audio" },
};

const FMP4_MIME = "video/mp4";
const AUDIO_MIME = "audio/mp4";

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

/** 轨道的中文名，用于错误文案 */
function kindName(kind: DashMergeKind): string {
  return kind === "video" ? "视频轨" : "音频轨";
}

/**
 * 合并 DASH 的单个轨道。
 *
 * `total` 来自下载计划（MPD 推导出的分片数）。缺初始化段、缺分片、
 * 或存储里根本没有该轨分片时抛错，而不是返回残缺文件。
 */
export async function mergeDashTrack(
  taskId: string,
  kind: DashMergeKind,
  total: number
): Promise<DashMergeResult> {
  const types = TRACK_TYPES[kind];
  const segments = await getSegments(taskId);

  const init = segments.find((segment) => segment.type === types.init && segment.index === 0)
    ?? segments.find((segment) => segment.type === types.init && !segment.dashRange);
  const media = mediaSegments(segments, types.media).filter(
    ({ index }) => typeof index === "number" && Number.isInteger(index) && index >= 0 && index < total
  );

  if (media.length === 0) {
    throw new Error(`没有可合并的${kindName(kind)}分片`);
  }

  // DASH 首期只支持 fMP4：初始化段是必需项，缺失即无法播放
  if (!init) {
    throw new Error(`缺少${kindName(kind)}初始化段，无法合并为 fMP4`);
  }

  const missing = missingIndexes(media, total);

  if (missing.length > 0) {
    const head = missing.slice(0, 10).join("、");
    const tail = missing.length > 10 ? " 等" : "";

    throw new Error(
      `${kindName(kind)}分片不完整，缺少 ${missing.length} 个分片` +
        `（序号 ${head}${tail}）`
    );
  }

  const parts: Blob[] = [await plainInitBlob(init.blob)];

  for (const segment of media) {
    parts.push(segment.blob);
  }

  const mimeType = kind === "audio" ? AUDIO_MIME : FMP4_MIME;
  const blob = new Blob(parts, { type: mimeType });

  return {
    taskId,
    kind,
    format: "fmp4",
    mimeType,
    blob,
    segmentCount: media.length,
    hasInit: true,
    bytes: blob.size,
  };
}

/**
 * 合并任务产物：纯音频和纯视频直接合并单轨，双轨复用为单个 MP4。
 *
 * 复用失败不降级为「只导出视频」——那会静默丢掉音轨，用户拿到的是
 * 一个没有声音的文件，比报错更糟。
 */
export async function mergeDashProduct(
  taskId: string,
  videoTotal: number,
  audioTotal?: number
): Promise<DashMergeResult> {
  if (videoTotal === 0) {
    if (!audioTotal) {
      throw new Error("任务缺少可合并的音视频轨信息");
    }
    return mergeDashTrack(taskId, "audio", audioTotal);
  }

  const video = await mergeDashTrack(taskId, "video", videoTotal);

  if (audioTotal === undefined) return video;

  const audio = await mergeDashTrack(taskId, "audio", audioTotal);

  const bytes = remuxFmp4(
    new Uint8Array(await video.blob.arrayBuffer()),
    new Uint8Array(await audio.blob.arrayBuffer())
  );

  const blob = new Blob([bytes], { type: FMP4_MIME });

  return {
    taskId,
    kind: "video",
    format: "fmp4",
    mimeType: FMP4_MIME,
    blob,
    segmentCount: video.segmentCount + audio.segmentCount,
    hasInit: true,
    bytes: blob.size,
    remuxed: true,
  };
}
