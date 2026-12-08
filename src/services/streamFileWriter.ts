import type { HlsStorageTask, StoredHlsSegmentType } from "../types/download";
import type { StoredDashTask } from "../types/dashStorage";
import type { StoredLiveTask } from "../types/liveStorage";
import { identityKey, type HlsLiveSegmentIdentity } from "./hlsLiveSegments";
import { getSegment, getSegments } from "./hlsStorage";
import { boxType, readU32 } from "./mp4Box";
import { plainInitBlob } from "./hlsMerger";

const PACKET_BYTES = 188;
// 切块边界对齐 TS 包，且每次只读取、写入不超过 4 MiB。
const CHUNK_BYTES = Math.floor((4 * 1024 * 1024) / PACKET_BYTES) * PACKET_BYTES;
// fMP4 没有 188 字节包边界，按固定 4 MiB 切块。
const FMP4_CHUNK_BYTES = 4 * 1024 * 1024;

export interface StreamTsSource {
  readonly expectedBytes: number;
  readonly expectedCount: number;
  readonly parts: AsyncIterable<Blob>;
}

export interface StreamFmp4Source {
  /** 初始化段（已按需去除 CENC 描述） */
  readonly init: Blob;
  readonly expectedBytes: number;
  /** 媒体分片数，不含初始化段 */
  readonly expectedCount: number;
  readonly parts: AsyncIterable<Blob>;
}

type PlannedPart = { index: number | string; uri: string };

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function makeSource(
  taskId: string,
  type: StoredHlsSegmentType,
  plan: readonly PlannedPart[],
  expectedBytes: number,
): StreamTsSource {
  return {
    expectedBytes,
    expectedCount: plan.length,
    parts: {
      async *[Symbol.asyncIterator]() {
        for (const { index, uri } of plan) {
          const part = await getSegment(taskId, type, index);
          if (!part) throw new Error(`缺少 TS 分片（第 ${index} 项）`);
          if (part.taskId !== taskId || part.type !== type || part.index !== index ||
              part.uri !== uri || (typeof index === "string" && part.identityKey !== index)) {
            throw new Error("存储的 TS 分片与计划不符");
          }
          if (!positiveInteger(part.size) || part.blob?.size !== part.size) {
            throw new Error("存储的 TS 分片字节数不符");
          }
          yield part.blob;
        }
      },
    },
  };
}

export async function prepareVodTs(record: HlsStorageTask): Promise<StreamTsSource> {
  const { taskId, plan, totalBytes, totalSegments, completedSegments } = record;
  if (record.status !== "completed" || record.format !== "ts" || record.audio || plan?.init) {
    throw new Error("仅支持已完成、无独立音轨和初始化段的 VOD TS");
  }
  if (plan?.hasTimelineBreaks) throw new Error("VOD 播放列表存在时间线断点");
  if (!plan?.segments.length || plan.segments.length !== totalSegments ||
      totalSegments !== completedSegments || !positiveInteger(totalBytes)) {
    throw new Error("VOD 分片计划与下载进度不一致");
  }
  const parts = plan.segments.map(({ uri }, index) => ({ index, uri }));
  if (await getSegment(taskId, "init", 0)) throw new Error("VOD TS 存在初始化段");
  return makeSource(taskId, "media", parts, totalBytes);
}

export async function prepareLiveTs(record: StoredLiveTask): Promise<StreamTsSource> {
  const { taskId, video, bytes } = record;
  if (record.status !== "stopped" || record.audio || record.hasAudio || record.audioSegments !== 0) {
    throw new Error("仅支持已停止、无独立音轨的直播 TS");
  }
  if (video.segmentConflict) throw new Error("直播索引包含冲突分片");
  const index = video.index;
  if (!index?.records.length || index.records.length !== video.segments ||
      record.segments !== video.segments || bytes !== video.bytes || !positiveInteger(bytes)) {
    throw new Error("直播索引与录制进度不一致");
  }
  let previous: HlsLiveSegmentIdentity | undefined;
  const parts = index.records.map(({ identity, segment, fragment, uri }) => {
    if (segment.map || segment.gap || segment.discontinuity || (previous && (
      identity.playlistUrl !== previous.playlistUrl ||
      identity.discontinuitySequence !== previous.discontinuitySequence ||
      identity.mediaSequence !== previous.mediaSequence + 1
    ))) throw new Error("直播 TS 存在初始化段、跳号或时间线断点");
    if (index.trackKey !== video.trackKey || identity.trackKey !== index.trackKey ||
        !Number.isSafeInteger(identity.mediaSequence) || identity.mediaSequence < 0 ||
        !Number.isSafeInteger(identity.discontinuitySequence) || identity.discontinuitySequence < 0 ||
        identity.mediaSequence !== segment.sequence ||
        identity.discontinuitySequence !== segment.discontinuitySequence ||
        uri !== segment.uri || uri !== fragment.uri) {
      throw new Error("直播分片身份或 URI 与索引不一致");
    }
    previous = identity;
    return { index: identityKey(identity), uri };
  });
  const { initType, mediaType } = video;
  if (await getSegment(taskId, initType, "init")) throw new Error("直播 TS 存在初始化段");
  return makeSource(taskId, mediaType, parts, bytes);
}

function makeFmp4Source(
  taskId: string,
  type: StoredHlsSegmentType,
  plan: readonly PlannedPart[],
  init: Blob,
  expectedBytes: number,
): StreamFmp4Source {
  return {
    init,
    expectedBytes,
    expectedCount: plan.length,
    parts: {
      async *[Symbol.asyncIterator]() {
        for (const { index, uri } of plan) {
          const part = await getSegment(taskId, type, index);
          if (!part) throw new Error(`缺少 fMP4 分片（第 ${index} 项）`);
          if (part.taskId !== taskId || part.type !== type || part.index !== index || part.uri !== uri) {
            throw new Error("存储的 fMP4 分片与计划不符");
          }
          if (!positiveInteger(part.size) || part.blob?.size !== part.size) {
            throw new Error("存储的 fMP4 分片字节数不符");
          }
          yield part.blob;
        }
      },
    },
  };
}

/** HLS fMP4 单轨（EXT-X-MAP init + 顺序媒体分片）的流式保存来源。 */
export async function prepareVodFmp4(record: HlsStorageTask): Promise<StreamFmp4Source> {
  const { taskId, plan, totalBytes, totalSegments, completedSegments } = record;
  if (record.status !== "completed" || record.format !== "fmp4" || record.audio) {
    throw new Error("仅支持已完成、无独立音轨的 HLS fMP4");
  }
  if (!plan?.init) throw new Error("fMP4 缺少初始化段，无法流式保存");
  if (plan.hasTimelineBreaks) throw new Error("VOD 播放列表存在时间线断点");
  if (!plan.segments.length || plan.segments.length !== totalSegments ||
      totalSegments !== completedSegments || !positiveInteger(totalBytes)) {
    throw new Error("VOD 分片计划与下载进度不一致");
  }
  const storedInit = await getSegment(taskId, "init", 0);
  if (!storedInit || storedInit.taskId !== taskId || storedInit.type !== "init" ||
      storedInit.index !== 0 || storedInit.uri !== plan.init.uri) {
    throw new Error("缺少与计划一致的 fMP4 初始化段");
  }
  if (!positiveInteger(storedInit.size) || storedInit.blob?.size !== storedInit.size) {
    throw new Error("存储的 fMP4 初始化段字节数不符");
  }
  const init = await plainInitBlob(storedInit.blob);
  const expectedBytes = totalBytes - storedInit.size + init.size;
  if (!positiveInteger(expectedBytes) || expectedBytes < init.size) {
    throw new Error("fMP4 预期字节数无效");
  }
  const parts = plan.segments.map(({ uri }, index) => ({ index, uri }));
  return makeFmp4Source(taskId, "media", parts, init, expectedBytes);
}

/** DASH 单轨（视频或纯音频）的流式保存来源。 */
export async function prepareDashFmp4(record: StoredDashTask): Promise<StreamFmp4Source> {
  if (record.status !== "completed") throw new Error("仅支持已完成的 DASH 单轨");
  const videoOnly = record.video.total > 0 && (!record.audio || record.audio.total === 0);
  const audioOnly = record.video.total === 0 && !!record.audio && record.audio.total > 0;
  if (!videoOnly && !audioOnly) throw new Error("仅支持单轨 DASH 流式保存");
  const kind = videoOnly ? "video" : "audio";
  const types = kind === "video"
    ? { init: "init" as const, media: "media" as const }
    : { init: "audio-init" as const, media: "audio" as const };
  const total = kind === "video" ? record.video.total : record.audio!.total;
  const bytes = kind === "video" ? record.video.bytes : record.audio!.bytes;
  if (!positiveInteger(bytes)) throw new Error("DASH 单轨字节数无效");
  const segments = await getSegments(record.taskId);
  const storedInit = segments.find((segment) => segment.type === types.init);
  if (!storedInit || storedInit.index !== 0) throw new Error("缺少 DASH 初始化段，无法流式保存");
  if (!positiveInteger(storedInit.size) || storedInit.blob?.size !== storedInit.size) {
    throw new Error("存储的 DASH 初始化段字节数不符");
  }
  const media = segments
    .filter((segment) => segment.type === types.media)
    .sort((a, b) => Number(a.index) - Number(b.index));
  if (media.length !== total) throw new Error("DASH 分片不完整，无法流式保存");
  let mediaBytes = 0;
  media.forEach((segment, index) => {
    if (segment.index !== index) throw new Error("DASH 分片序号不连续，无法流式保存");
    if (!positiveInteger(segment.size) || segment.blob?.size !== segment.size) {
      throw new Error("存储的 DASH 分片字节数不符");
    }
    mediaBytes += segment.size;
  });

  const init = await plainInitBlob(storedInit.blob);
  // 任务记录的 bytes 只是进度计数，可能含重试累加；以实际落库分片为准。
  const expectedBytes = mediaBytes + init.size;
  if (!positiveInteger(expectedBytes) || expectedBytes < init.size) {
    throw new Error("fMP4 预期字节数无效");
  }
  return {
    init,
    expectedBytes,
    expectedCount: total,
    parts: {
      async *[Symbol.asyncIterator]() {
        for (const segment of media) yield segment.blob;
      },
    },
  };
}

/** 扫描块内可见的顶层 box 类型；块尾截断的 box 留给下一块，不视为错误。 */
function fmp4HeadTypes(bytes: Uint8Array): string[] {
  const types: string[] = [];
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const size = readU32(bytes, offset);
    const type = boxType(bytes, offset + 4);
    types.push(type);
    if (size === 0 || size < 8 || offset + size > bytes.length) break;
    offset += size;
    if (types.length >= 8) break;
  }
  return types;
}

function isFmp4InitHead(bytes: Uint8Array): boolean {
  const types = fmp4HeadTypes(bytes);
  return types[0] === "ftyp" || types[0] === "styp";
}

function isFmp4MediaHead(bytes: Uint8Array): boolean {
  const types = fmp4HeadTypes(bytes);
  return types.includes("moof") || types.includes("styp");
}

/** 调用方必须先持久化 stageName，并负责清理失败的临时文件。 */
export async function writeStreamFmp4(
  root: FileSystemDirectoryHandle,
  stageName: string,
  source: StreamFmp4Source,
  signal: AbortSignal,
): Promise<File> {
  signal.throwIfAborted();
  const { init, expectedBytes, expectedCount, parts } = source;
  if (!positiveInteger(expectedBytes) || !positiveInteger(expectedCount) ||
      !init.size || init.size > expectedBytes) {
    throw new Error("fMP4 预期字节数或分片数无效");
  }
  const handle = await root.getFileHandle(stageName, { create: true });
  signal.throwIfAborted();
  const stream = await handle.createWritable({ keepExistingData: false });
  try {
    let count = 0;
    let written = 0;
    const writePart = async (part: Blob, validate: (bytes: Uint8Array) => boolean, label: string) => {
      let first = true;
      for (let offset = 0; offset < part.size; offset += FMP4_CHUNK_BYTES) {
        const end = Math.min(offset + FMP4_CHUNK_BYTES, part.size);
        const chunk = await part.slice(offset, end).arrayBuffer();
        signal.throwIfAborted();
        if (first && !validate(new Uint8Array(chunk))) throw new Error(`${label}容器签名无效`);
        first = false;
        await stream.write(chunk);
        signal.throwIfAborted();
        written += chunk.byteLength;
      }
    };
    signal.throwIfAborted();
    await writePart(init, isFmp4InitHead, "fMP4 初始化段");
    for await (const part of parts) {
      signal.throwIfAborted();
      if (++count > expectedCount || part.size > expectedBytes - written) {
        throw new Error("fMP4 分片数或字节数超出计划");
      }
      if (!part.size) throw new Error("fMP4 分片为空");
      await writePart(part, isFmp4MediaHead, "fMP4 分片");
    }
    signal.throwIfAborted();
    if (count !== expectedCount || written !== expectedBytes) {
      throw new Error("fMP4 分片总数或总字节数与计划不符");
    }
    await stream.close();
    signal.throwIfAborted();
    const file = await handle.getFile();
    signal.throwIfAborted();
    if (file.size !== expectedBytes) throw new Error("fMP4 文件落盘字节数与计划不符");
    return file;
  } catch (error) {
    // 关闭后已无法回滚；即使 abort 失败，也保留原始错误，由调用方删除 stage。
    try {
      await stream.abort(error);
    } catch {
      // 已关闭或已出错的流可能拒绝 abort。
    }
    throw error;
  }
}

/** 调用方必须先持久化 stageName，并负责清理失败的临时文件。 */
export async function writeStreamTs(
  root: FileSystemDirectoryHandle,
  stageName: string,
  source: StreamTsSource,
  signal: AbortSignal,
): Promise<File> {
  signal.throwIfAborted();
  const { expectedBytes, expectedCount, parts } = source;
  if (!positiveInteger(expectedBytes) || !positiveInteger(expectedCount)) {
    throw new Error("TS 预期字节数或分片数无效");
  }
  const handle = await root.getFileHandle(stageName, { create: true });
  signal.throwIfAborted();
  const stream = await handle.createWritable({ keepExistingData: false });
  try {
    let count = 0;
    let written = 0;
    signal.throwIfAborted();
    for await (const part of parts) {
      signal.throwIfAborted();
      if (++count > expectedCount || part.size > expectedBytes - written) {
        throw new Error("TS 分片数或字节数超出计划");
      }
      if (!part.size || part.size % PACKET_BYTES !== 0) {
        throw new Error("TS 分片未按 188 字节对齐");
      }
      for (let offset = 0; offset < part.size; offset += CHUNK_BYTES) {
        const end = Math.min(offset + CHUNK_BYTES, part.size);
        const chunk = await part.slice(offset, end).arrayBuffer();
        signal.throwIfAborted();
        const bytes = new Uint8Array(chunk);
        // 只校验每个 TS 包的同步字节，不解析节目或验证解码兼容性。
        for (let i = 0; i < bytes.length; i += PACKET_BYTES) {
          if (bytes[i] !== 0x47) throw new Error("TS 分片同步字节无效");
        }
        await stream.write(chunk);
        signal.throwIfAborted();
        written += chunk.byteLength;
      }
    }
    signal.throwIfAborted();
    if (count !== expectedCount || written !== expectedBytes) {
      throw new Error("TS 分片总数或总字节数与计划不符");
    }
    await stream.close();
    signal.throwIfAborted();
    const file = await handle.getFile();
    signal.throwIfAborted();
    if (file.size !== expectedBytes) throw new Error("TS 文件落盘字节数与计划不符");
    return file;
  } catch (error) {
    // 关闭后已无法回滚；即使 abort 失败，也保留原始错误，由调用方删除 stage。
    try {
      await stream.abort(error);
    } catch {
      // 已关闭或已出错的流可能拒绝 abort。
    }
    throw error;
  }
}
