import type { HlsStorageTask, StoredHlsSegmentType } from "../types/download";
import type { StoredLiveTask } from "../types/liveStorage";
import { identityKey, type HlsLiveSegmentIdentity } from "./hlsLiveSegments";
import { getSegment } from "./hlsStorage";

const PACKET_BYTES = 188;
// 切块边界对齐 TS 包，且每次只读取、写入不超过 4 MiB。
const CHUNK_BYTES = Math.floor((4 * 1024 * 1024) / PACKET_BYTES) * PACKET_BYTES;

export interface StreamTsSource {
  readonly expectedBytes: number;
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
