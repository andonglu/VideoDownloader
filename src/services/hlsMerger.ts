/**
 * HLS 分片合并：把 IndexedDB 中已持久化的分片按播放顺序合成一个文件。
 *
 * 负责：
 * - TS：按序直接拼接（HLS 播放器同样如此），输出 MPEG-TS；
 * - fMP4：以初始化段（EXT-X-MAP）开头，再依次拼接媒体分片，
 *   输出 fragmented MP4。
 *
 * 不负责：格式统一（remux 为标准 MP4）、音轨处理、AES-128 解密、文件落盘。
 *
 * 分片来自 hlsStorage 而非内存，因此合并大文件时不需要分片常驻 JS 堆；
 * 合并前会校验分片是否连续完整，缺片时明确报错，避免导出
 * 「看起来完整、实际不可播放」的文件。
 */
import { getSegments, getTask } from "./hlsStorage";
import type {
  HlsStorageTask,
  StoredHlsSegment,
} from "../types/download";

export interface HlsMergeResult {
  /** 所属任务 ID */
  taskId: string;

  /** 输出容器格式：存在初始化段即为 fmp4，否则为 ts */
  format: HlsStorageTask["format"];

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
}

const FMP4_MIME = "video/mp4";
const TS_MIME = "video/mp2t";

/** 媒体分片按序号升序 */
function mediaSegments(
  segments: StoredHlsSegment[]
): StoredHlsSegment[] {
  return segments
    .filter((segment) => segment.type === "media")
    .sort((a, b) => a.index - b.index);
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

/**
 * 合并某个任务的分片。
 *
 * 缺片、缺少初始化段或任务数据不存在时抛出错误，而不是返回残缺文件。
 */
export async function mergeTaskSegments(
  taskId: string
): Promise<HlsMergeResult> {
  const task = await getTask(taskId);

  if (!task) {
    throw new Error("任务数据不存在，可能已被删除");
  }

  const segments = await getSegments(taskId);

  const init = segments.find(
    (segment) => segment.type === "init"
  );
  const media = mediaSegments(segments);

  if (task.format === "fmp4" && !init) {
    throw new Error("缺少初始化段，无法合并为 fMP4");
  }

  const missing = missingIndexes(media, task.totalSegments);

  if (missing.length > 0) {
    const head = missing.slice(0, 10).join("、");
    const tail = missing.length > 10 ? " 等" : "";

    throw new Error(
      `分片不完整，缺少 ${missing.length} 个分片（序号 ${head}${tail}）`
    );
  }

  // 初始化段必须排在最前，其后才是媒体分片
  const parts: Blob[] = [];

  if (init) parts.push(init.blob);

  for (const segment of media) {
    parts.push(segment.blob);
  }

  const mimeType =
    task.format === "fmp4" ? FMP4_MIME : TS_MIME;

  const blob = new Blob(parts, { type: mimeType });

  return {
    taskId,
    format: task.format,
    mimeType,
    blob,
    segmentCount: media.length,
    hasInit: !!init,
    bytes: blob.size,
  };
}
