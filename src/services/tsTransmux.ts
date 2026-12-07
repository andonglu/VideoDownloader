import { mp4 } from "mux.js";
import { childBoxes, parseBoxes, readU32, readU64, type Mp4Box } from "./mp4Box";

const TS_PACKET_SIZE = 188;
const CLOCK = 90_000;
const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const MiB = 1024 * 1024;

type Bytes = Uint8Array<ArrayBuffer>;
type TrackKind = "video" | "audio";
type TimedData = { data: Bytes; dts: number; pts: number };
type Sample = { dts: number; pts: number };
type Track = { pid: number; kind: TrackKind };
type SegmentEvent = { initSegment: Bytes; data: Bytes };
type DecodeTime = { offset: number; value: number; scale: number; wide: boolean };
type Muxer = {
  setupTsPipeline(): void;
  transmuxPipeline_: {
    h264Stream: { on(event: "data", listener: (nal: TimedData) => void): void };
    adtsStream: { push(pes: TimedData & { type: string }): void };
  };
  push(bytes: Bytes): void;
  flush(): void;
  dispose(): void;
  on(event: "data", listener: (segment: SegmentEvent) => void): void;
};

export const TS_EXPORT_BUDGET_KEY = "tsExportBudgetMiB";
export const TS_EXPORT_MAX_MIB = { segment: 128, input: 2048, output: 2048 } as const;
export const TS_EXPORT_DEFAULT_MIB = { segment: 64, input: 512, output: 1024 } as const;

export const DEFAULT_MAX_SEGMENT_BYTES = TS_EXPORT_DEFAULT_MIB.segment * MiB;
export const DEFAULT_MAX_INPUT_BYTES = TS_EXPORT_DEFAULT_MIB.input * MiB;
export const DEFAULT_MAX_OUTPUT_BYTES = TS_EXPORT_DEFAULT_MIB.output * MiB;
export const DEFAULT_MAX_SEGMENTS = 10_000;

export function normalizeTsExportBudget(value: unknown) {
  const saved = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const read = (key: keyof typeof TS_EXPORT_MAX_MIB) => {
    const n = saved[key];
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= TS_EXPORT_MAX_MIB[key]
      ? n : TS_EXPORT_DEFAULT_MIB[key];
  };
  return { segment: read("segment"), input: read("input"), output: read("output") };
}

export function tsExportBudget(value: unknown): TsTransmuxOptions {
  const { segment, input, output } = normalizeTsExportBudget(value);
  return { maxSegmentBytes: segment * MiB, maxInputBytes: input * MiB, maxOutputBytes: output * MiB };
}

export interface TsTransmuxOptions {
  maxSegmentBytes?: number;
  /** 输入和输出预算不是浏览器的内存上限。 */
  maxInputBytes?: number;
  maxOutputBytes?: number;
  /** 最多接受的分片数，默认 10,000。 */
  maxSegments?: number;
  signal?: AbortSignal;
}

function limit(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) throw new RangeError(`${label} 必须为正安全整数`);
  return result;
}

function requireMedia(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** 只接受单节目、每片自带 PAT/PMT 的 188 字节 TS。mux.js 只保留每种类型的一个 PID。 */
function inspectTs(bytes: Bytes): Track[] {
  let pmtPid: number | undefined;
  let tracks: Track[] | undefined;
  const counters = new Map<number, number>();
  const pes = new Map<number, { size: number; expected: number }>();
  const checkPes = (pid: number) => {
    const pending = pes.get(pid);
    requireMedia(!pending || !pending.expected || pending.size === pending.expected, `TS PID ${pid} 的 PES 长度不匹配`);
  };
  for (let i = 0; i < bytes.length; i += TS_PACKET_SIZE) {
    requireMedia(bytes[i] === 0x47 && !(bytes[i + 1] & 0x80), "TS 同步字节或传输错误标记异常");
    const end = i + TS_PACKET_SIZE;
    const header = bytes[i + 3];
    const pid = ((bytes[i + 1] & 0x1f) << 8) | bytes[i + 2];
    const start = !!(bytes[i + 1] & 0x40);
    requireMedia(!(header & 0xc0) && (header & 0x30), "TS 加密或包头无效");
    let pos = i + 4;
    let discontinuity = false;
    if (header & 0x20) {
      const adaptationLength = bytes[pos];
      // discontinuity_indicator：合法的 MPEG-TS 不连续，允许 continuity_counter 跳变。
      if (adaptationLength > 0) discontinuity = !!(bytes[pos + 1] & 0x80);
      pos += 1 + adaptationLength;
    }
    requireMedia(pos <= end && (!(header & 0x10) || pos < end), "TS 适配字段不完整");
    if (discontinuity) {
      counters.delete(pid);
      pes.delete(pid);
    }
    if (!(header & 0x10) || pid === 0x1fff) continue;
    const counter = header & 15;
    const last = counters.get(pid);
    requireMedia(last === undefined || ((last + 1) & 15) === counter, `TS PID ${pid} 连续计数异常`);
    counters.set(pid, counter);
    if (pid !== 0 && pid !== pmtPid) {
      const track = tracks?.find(t => t.pid === pid);
      if (track) {
        if (start) {
          checkPes(pid);
          requireMedia(pos + 9 <= end && bytes[pos] === 0 && bytes[pos + 1] === 0 && bytes[pos + 2] === 1 &&
            pos + 9 + bytes[pos + 8] <= end, `TS PID ${pid} 的 PES 头无效或跨包`);
          const headerLength = bytes[pos + 8];
          const timestampFlags = bytes[pos + 7] >>> 6;
          const validTimestamp = (at: number, prefix: number) => (bytes[at] >>> 4) === prefix &&
            (bytes[at] & bytes[at + 2] & bytes[at + 4] & 1) === 1;
          requireMedia((bytes[pos + 6] & 0xc0) === 0x80 &&
            ((timestampFlags === 2 && headerLength >= 5 && validTimestamp(pos + 9, 2)) ||
              (timestampFlags === 3 && headerLength >= 10 && validTimestamp(pos + 9, 3) && validTimestamp(pos + 14, 1))),
          `TS PID ${pid} 的 PES 时间戳字段无效`);
          const length = (bytes[pos + 4] << 8) | bytes[pos + 5];
          requireMedia(length || track.kind === "video", "AAC PES 缺少长度");
          requireMedia(!length || length > 3 + headerLength, `TS PID ${pid} 的 PES 长度不匹配`);
          pes.set(pid, { size: 0, expected: length ? length + 6 : 0 });
        }
        const pending = pes.get(pid);
        requireMedia(pending, `TS PID ${pid} 从不完整的 PES 开始`);
        pending.size += end - pos;
      }
      continue;
    }
    requireMedia(start, "不支持跨包的 PAT/PMT");
    pos += 1 + bytes[pos];
    const sectionEnd = pos + 3 + (((bytes[pos + 1] & 15) << 8) | bytes[pos + 2]) - 4;
    requireMedia(pos + (pid === 0 ? 8 : 12) <= sectionEnd && sectionEnd + 4 <= end &&
      bytes[pos] === (pid === 0 ? 0 : 2) && (bytes[pos + 5] & 1) && bytes[pos + 6] === 0 && bytes[pos + 7] === 0,
    "PAT/PMT 无效或跨包");
    if (pid === 0) {
      const programs: number[] = [];
      for (let e = pos + 8; e + 4 <= sectionEnd; e += 4) {
        if (bytes[e] || bytes[e + 1]) programs.push(((bytes[e + 2] & 31) << 8) | bytes[e + 3]);
      }
      requireMedia(programs.length === 1 && programs[0] > 0 && programs[0] < 0x1fff &&
        (pmtPid === undefined || pmtPid === programs[0]), "只支持稳定的单节目 TS");
      pmtPid = programs[0];
    } else {
      const next: Track[] = [];
      let e = pos + 12 + (((bytes[pos + 10] & 15) << 8) | bytes[pos + 11]);
      while (e + 5 <= sectionEnd) {
        const kind = bytes[e] === 0x1b ? "video" : bytes[e] === 0x0f ? "audio" : undefined;
        const trackPid = ((bytes[e + 1] & 31) << 8) | bytes[e + 2];
        requireMedia(kind && trackPid > 0 && trackPid !== pmtPid && trackPid < 0x1fff &&
          !next.some(t => t.kind === kind || t.pid === trackPid), "只支持单 H.264 和/或单 AAC (ADTS) 轨");
        requireMedia(!counters.has(trackPid) || tracks?.some(t => t.pid === trackPid), "媒体包早于 PMT");
        next.push({ pid: trackPid, kind });
        e += 5 + (((bytes[e + 3] & 15) << 8) | bytes[e + 4]);
      }
      requireMedia(e === sectionEnd && next.length && (!tracks || sameTracks(tracks, next)), "PMT 无效或轨道发生变化");
      tracks = next;
    }
  }
  requireMedia(tracks, "TS 缺少 PAT/PMT");
  for (const track of tracks) checkPes(track.pid);
  return tracks;
}

function sameTracks(a: Track[], b: Track[]): boolean {
  return a.length === b.length && a.every(t => b.some(s => s.pid === t.pid && s.kind === t.kind));
}

function validateFragment(
  bytes: Bytes, tracks: Track[], samples: Record<TrackKind, Sample[]>, sampleRate: number,
  previousEnd: Map<number, number>,
): DecodeTime[] {
  const decodeTimes: DecodeTime[] = [];
  const boxes = parseBoxes(bytes);
  const seen = new Set<number>();
  const child = (parent: Mp4Box, type: string) => {
    const box = childBoxes(bytes, parent).find(b => b.type === type);
    requireMedia(box, `mux.js 输出缺少 ${type}`);
    return box.start + box.headerSize;
  };
  requireMedia(boxes.length === tracks.length * 2 && boxes.at(-1)!.start + boxes.at(-1)!.size === bytes.length,
    "mux.js 输出的分片结构异常");
  for (let i = 0; i < boxes.length; i += 2) {
    requireMedia(boxes[i].type === "moof" && boxes[i + 1].type === "mdat", "mux.js 输出不是 moof/mdat 对");
    const traf = childBoxes(bytes, boxes[i]).find(b => b.type === "traf");
    requireMedia(traf, "mux.js 输出缺少 traf");
    const pid = readU32(bytes, child(traf, "tfhd") + 4);
    const track = tracks.find(t => t.pid === pid);
    requireMedia(track && !seen.has(pid), "mux.js 输出轨道不匹配");
    seen.add(pid);
    const video = track.kind === "video";
    const expected = samples[track.kind];
    const tfdt = child(traf, "tfdt");
    const trun = child(traf, "trun");
    const count = readU32(bytes, trun + 4);
    requireMedia(count > 0 && count === expected.length, `${track.kind} 样本数变化（${expected.length} → ${count}）`);
    // mux.js 6.3.0 writes duration/size for both tracks and flags/CTS for video.
    requireMedia(readU32(bytes, trun) === (video ? 0x000f01 : 0x000301), "mux.js 输出的 trun 格式异常");
    const scale = video ? CLOCK : sampleRate;
    const wide = bytes[tfdt] === 1;
    let dts = wide ? readU64(bytes, tfdt + 4) : readU32(bytes, tfdt + 4);
    decodeTimes.push({ offset: tfdt + 4, value: dts, scale, wide });
    const last = previousEnd.get(pid);
    requireMedia(last === undefined || Math.abs(dts - last) <= (video ? 0 : 1), `${track.kind} 解码时间线不连续`);
    let dataLength = 0;
    const stride = video ? 16 : 8;
    for (let j = 0; j < count; j++) {
      const at = trun + 12 + j * stride;
      const duration = readU32(bytes, at);
      const size = readU32(bytes, at + 4);
      const cts = video ? readU32(bytes, at + 12) : 0;
      const source = expected[j];
      const tolerance = video ? 0 : 1.5;
      requireMedia(duration > 0 && size > 0 &&
        Math.abs(dts - source.dts * scale / CLOCK) <= tolerance &&
        Math.abs(dts + cts - source.pts * scale / CLOCK) <= tolerance,
      `${track.kind} 样本时序发生变化`);
      dataLength += size;
      dts += duration;
    }
    requireMedia(dataLength === boxes[i + 1].size - boxes[i + 1].headerSize, "mux.js 输出的样本长度异常");
    previousEnd.set(pid, dts);
  }
  return decodeTimes;
}

/**
 * 按播放顺序读取已解密、连续且可独立解码的完整 TS 分片（每个 Blob 一片），输出单个 fMP4 Blob。
 * 支持单 H.264（AUD、分片以 IDR 起始）和/或单 AAC（每个 PES 内为完整 ADTS 帧）；不合并外置轨道。
 * 将双轨 PTS/DTS 按同一原点平移，保留轨道间和样本间时差，不补音或裁音；轨道、编码配置或时间线变化时拒绝。
 * 中止在 I/O 前后及分片之间检查，不能打断正在同步执行的 mux.js；输出 Blob 的数据仍需占用存储/内存。
 */
export async function transmuxTsToMp4(segments: AsyncIterable<Blob>, options: TsTransmuxOptions = {}): Promise<Blob> {
  const maxSegment = limit(options.maxSegmentBytes, DEFAULT_MAX_SEGMENT_BYTES, "maxSegmentBytes");
  const maxInput = limit(options.maxInputBytes, DEFAULT_MAX_INPUT_BYTES, "maxInputBytes");
  const maxOutput = limit(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes");
  const maxSegments = limit(options.maxSegments, DEFAULT_MAX_SEGMENTS, "maxSegments");
  const { signal } = options;
  signal?.throwIfAborted();
  // 6.3.0: original timestamps disable trimming against video DTS. Leaving
  // setAudioAppendStart untouched keeps the silence padding path disabled.
  const mux = new mp4.Transmuxer({ keepOriginalTimestamps: true }) as Muxer;
  const parts: Blob[] = [];
  const previousEnd = new Map<number, number>();
  const parameterSets = new Map<number, Bytes>();
  let audioConfig: number | undefined;
  let sampleRate = 0;
  let tracks: Track[] | undefined;
  let init: Bytes | undefined;
  let originSeconds: number | undefined;
  let result: SegmentEvent | undefined;
  let samples: Record<TrackKind, Sample[]>;
  let accessUnit: Sample | undefined;
  let hasVcl = false;
  let inputBytes = 0;
  let outputBytes = 0;
  let index = 0;
  try {
    // Pinned private streams expose pre-remux timing. Verify the generated
    // samples against these, rather than assuming a nonempty MP4 is lossless.
    mux.setupTsPipeline();
    const { h264Stream, adtsStream } = mux.transmuxPipeline_;
    h264Stream.on("data", ({ data, dts, pts }) => {
      requireMedia(data.length && Number.isSafeInteger(dts) && dts >= 0 &&
        Number.isSafeInteger(pts) && pts >= 0, "H.264 NAL 或时间戳无效");
      // Reordered PTS is fine (B-frames); mux.js 6.3.0 emits only unsigned trun v0 CTS.
      requireMedia(pts >= dts, "H.264 负合成偏移（PTS < DTS）不受当前 MP4 转封装支持，请保存原格式");
      const nalType = data[0] & 31;
      if (nalType === 9) {
        requireMedia(!accessUnit || hasVcl, "H.264 access unit 缺少图像");
        requireMedia(!accessUnit || dts > accessUnit.dts, "H.264 DTS 非递增");
        accessUnit = { dts, pts };
        samples.video.push(accessUnit);
        hasVcl = false;
      } else {
        requireMedia(accessUnit, "H.264 分片必须从 AUD 开始");
        if (nalType === 7 || nalType === 8) {
          const original = parameterSets.get(nalType);
          requireMedia(!original || equalBytes(original, data), "H.264 SPS/PPS 发生变化");
          if (!original) parameterSets.set(nalType, data.slice());
        }
        if (nalType >= 1 && nalType <= 5) {
          requireMedia(samples.video.length > 1 || nalType === 5, "H.264 分片必须以 IDR 起始");
          hasVcl = true;
        }
      }
    });
    const pushAdts = adtsStream.push.bind(adtsStream);
    adtsStream.push = (pes) => {
      if (pes.type === "audio") {
        const { data, dts, pts } = pes;
        requireMedia(Number.isSafeInteger(dts) && dts >= 0 && dts === pts && data.length, "AAC PES 缺少有效时戳或负载");
        for (let i = 0, frame = 0; i < data.length; frame++) {
          requireMedia(i + 7 <= data.length && data[i] === 0xff && (data[i + 1] & 0xf6) === 0xf0, "AAC ADTS 头部无效");
          const freq = (data[i + 2] >>> 2) & 15;
          const channels = ((data[i + 2] & 1) << 2) | (data[i + 3] >>> 6);
          const config = (data[i + 2] << 2) | (data[i + 3] >>> 6);
          const size = ((data[i + 3] & 3) << 11) | (data[i + 4] << 3) | (data[i + 5] >>> 5);
          requireMedia(SAMPLE_RATES[freq] && channels && (data[i + 6] & 3) === 0 &&
            size > ((data[i + 1] & 1) ? 7 : 9) && i + size <= data.length, "AAC ADTS 帧不完整或不支持");
          requireMedia(audioConfig === undefined || audioConfig === config, "AAC 配置发生变化");
          audioConfig = config;
          sampleRate = SAMPLE_RATES[freq];
          const ts = dts + frame * 1024 * CLOCK / sampleRate;
          samples.audio.push({ dts: ts, pts: ts });
          i += size;
        }
      }
      pushAdts(pes);
    };
    mux.on("data", (segment) => {
      requireMedia(!result, "mux.js 对一个 TS 分片返回多次输出");
      result = segment;
    });
    for await (const blob of segments) {
      index++;
      signal?.throwIfAborted();
      requireMedia(index <= maxSegments, "超过 TS 分片数量上限");
      requireMedia(blob instanceof Blob && blob.size > 0 && blob.size % TS_PACKET_SIZE === 0, "需要非空且整包对齐的 TS Blob");
      requireMedia(blob.size <= maxSegment, "超过单个 TS 分片的输入字节上限");
      requireMedia(blob.size <= maxInput - inputBytes, "超过累计 TS 输入字节上限");
      inputBytes += blob.size;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      signal?.throwIfAborted();
      const current = inspectTs(bytes);
      requireMedia(!tracks || sameTracks(tracks, current), "TS 分片之间轨道发生变化");
      tracks ??= current;
      samples = { video: [], audio: [] };
      accessUnit = undefined;
      hasVcl = false;
      result = undefined;
      mux.push(bytes);
      mux.flush();
      const fragment = result as SegmentEvent | undefined; // mux.js emits synchronously during flush()
      requireMedia(fragment?.data.length && fragment.initSegment.length, "TS 分片未生成 MP4 样本");
      requireMedia(!accessUnit || (hasVcl && parameterSets.size === 2), "H.264 缺少完整图像或参数集");
      const decodeTimes = validateFragment(fragment.data, tracks, samples, sampleRate, previousEnd);
      // Remove only the source clock origin. Earliest DTS keeps B-frame preroll
      // nonnegative; subtracting the same time across tracks preserves A/V sync.
      originSeconds ??= Math.min(...decodeTimes.map(({ value, scale }) => value / scale));
      const view = new DataView(fragment.data.buffer, fragment.data.byteOffset, fragment.data.byteLength);
      for (const { offset, value, scale, wide } of decodeTimes) {
        const rebased = value - Math.round(originSeconds * scale);
        if (wide) view.setBigUint64(offset, BigInt(rebased));
        else view.setUint32(offset, rebased);
      }
      requireMedia(!init || equalBytes(init, fragment.initSegment), "MP4 初始化段发生变化");
      const newBytes = fragment.data.length + (init ? 0 : fragment.initSegment.length);
      requireMedia(newBytes <= maxOutput - outputBytes, "超过 MP4 输出字节上限");
      outputBytes += newBytes;
      if (!init) {
        init = fragment.initSegment;
        parts.push(new Blob([init]));
      }
      parts.push(new Blob([fragment.data]));
      if (signal) {
        // 即使下一片已在内存中，也让消息事件有机会在读取下一片前中止。
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        signal.throwIfAborted();
      }
    }
    signal?.throwIfAborted();
    requireMedia(init && tracks, "未收到 TS 分片");
    return new Blob(parts, { type: tracks.some(t => t.kind === "video") ? "video/mp4" : "audio/mp4" });
  } catch (cause) {
    signal?.throwIfAborted();
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`TS 转封装${index ? `（分片 ${index}）` : ""}失败：${message}`, { cause });
  } finally {
    mux.dispose();
  }
}
