import type { DashByteRange } from "../types/dash";

/**
 * fMP4 前缀探测：只用文件开头的几十 KiB 判定轨道类型、编码、是否加密以及 sidx 位置。
 * 由原型 e2e/proto/mse-sniffing/boxprobe.js 移植；不追求完整解析，遇到不认识的 box 直接跳过。
 */

export interface Fmp4SampleEntry {
  type: string;
  size: number;
  /** 仅 avc1/avc3 由 avcC 得到，例如 avc1.4d401e */
  codecString?: string;
}

export interface Fmp4ProbeTrack {
  timescale: number;
  duration: number;
  handler: string | null;
  stsd: Fmp4SampleEntry[];
  encrypted: boolean;
  /** SampleEntry fourcc，例如 avc1 / hvc1 / mp4a */
  codec: string | null;
  codecString: string | null;
  kind: "video" | "audio" | "unknown";
  durationSeconds: number | null;
}

export interface Fmp4SidxReference {
  referenceType: 0 | 1;
  size: number;
  duration: number;
}

export interface Fmp4SidxProbe {
  boxStart: number;
  boxSize: number;
  version: number;
  timescale: number;
  firstOffset: number;
  referenceCount: number;
  /** empty_moov 的分片文件里 mdhd.duration 恒为 0，轨道时长只能从引用表累加 */
  durationSeconds: number | null;
  references: Fmp4SidxReference[];
  referencedSize: number;
  complete: boolean;
}

export interface Fmp4ProbeBox {
  type: string;
  start: number;
  size: number;
  complete: boolean;
}

export interface Fmp4PrefixProbe {
  prefixBytes: number;
  ftypBrand: string | null;
  boxes: Fmp4ProbeBox[];
  tracks: Fmp4ProbeTrack[];
  sidx: Fmp4SidxProbe | null;
  fragmented: boolean;
  encrypted: boolean;
  moofSeen: boolean;
}

/** 合成 SegmentBase 所需的全部信息（均为资源内绝对偏移） */
export interface Fmp4SegmentBase {
  trackKind: "video" | "audio";
  /** SampleEntry fourcc，例如 avc1 / hvc1 / mp4a */
  codec: string;
  codecString?: string;
  timescale: number;
  durationSeconds?: number;
  indexRange: DashByteRange;
  /** sidx 之前的全部字节（ftyp + moov 等） */
  initializationRange: DashByteRange;
}

function fourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function u32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/** 读取 box 头，size 已处理 64 位扩展与「到末尾」两种情况 */
function readBoxHeader(view: DataView, bytes: Uint8Array, offset: number): { size: number; headerSize: number } {
  let size = view.getUint32(offset);
  let headerSize = 8;
  if (size === 1) {
    size = Number(view.getBigUint64(offset + 8));
    headerSize = 16;
  } else if (size === 0) {
    size = bytes.length - offset;
  }
  return { size, headerSize };
}

function parseMdhd(bytes: Uint8Array, view: DataView, start: number): { timescale: number; duration: number } {
  const version = bytes[start];
  if (version === 1) {
    return { timescale: view.getUint32(start + 20), duration: Number(view.getBigUint64(start + 24)) };
  }
  return { timescale: view.getUint32(start + 12), duration: view.getUint32(start + 16) };
}

function parseStsd(bytes: Uint8Array, start: number, end: number): Fmp4SampleEntry[] {
  const entryCount = u32(bytes, start + 4);
  const entries: Fmp4SampleEntry[] = [];
  // version/flags(4) + entry_count(4)，随后是 SampleEntry；fourcc 即编码
  let cursor = start + 8;
  for (let i = 0; i < entryCount && cursor + 8 <= end; i++) {
    const size = u32(bytes, cursor);
    if (size < 8) break;
    const type = fourcc(bytes, cursor + 4);
    const entry: Fmp4SampleEntry = { type, size };
    // 视频 SampleEntry 内含 avcC：profile/compat/level 三字节即 codec 字符串
    if (type === "avc1" || type === "avc3") {
      for (let scan = cursor + 8; scan + 12 <= Math.min(cursor + size, end); scan++) {
        if (fourcc(bytes, scan + 4) === "avcC") {
          entry.codecString = `avc1.${[0, 1, 2].map((k) => (bytes[scan + 9 + k] ?? 0).toString(16).padStart(2, "0")).join("")}`;
          break;
        }
      }
    }
    entries.push(entry);
    cursor += size;
  }
  return entries;
}

type BoxVisitor = (type: string, body: number, boxEnd: number) => void;

function walkContainer(bytes: Uint8Array, view: DataView, start: number, end: number, visit: BoxVisitor): void {
  let offset = start;
  while (offset + 8 <= end) {
    const { size, headerSize } = readBoxHeader(view, bytes, offset);
    if (size < headerSize) break;
    visit(fourcc(bytes, offset + 4), offset + headerSize, Math.min(offset + size, end));
    offset += size;
  }
}

/** 递归遍历容器 box，找到 mdhd / hdlr / stsd / sinf */
function walkMdia(bytes: Uint8Array, view: DataView, start: number, end: number, track: Partial<Fmp4ProbeTrack>): void {
  let offset = start;
  while (offset + 8 <= end) {
    const { size, headerSize } = readBoxHeader(view, bytes, offset);
    if (size < headerSize) break;
    const type = fourcc(bytes, offset + 4);
    const body = offset + headerSize;
    const boxEnd = Math.min(offset + size, end);
    if (type === "mdhd") {
      Object.assign(track, parseMdhd(bytes, view, body));
    } else if (type === "hdlr") {
      // version/flags(4) + pre_defined(4) + handler_type(4)
      track.handler = fourcc(bytes, body + 8);
    } else if (type === "minf") {
      walkContainer(bytes, view, body, boxEnd, (t, b, e) => {
        if (t !== "stbl") return;
        walkContainer(bytes, view, b, e, (t2, b2, e2) => {
          if (t2 === "stsd") track.stsd = parseStsd(bytes, b2, e2);
          if (t2 === "sinf") track.encrypted = true;
        });
      });
    } else if (type === "sinf") {
      track.encrypted = true;
    }
    offset += size;
  }
}

function parseMoov(bytes: Uint8Array, view: DataView, start: number, end: number, out: Fmp4PrefixProbe): void {
  walkContainer(bytes, view, start, end, (type, body, boxEnd) => {
    if (type === "trak") {
      const track: Partial<Fmp4ProbeTrack> = {};
      walkContainer(bytes, view, body, boxEnd, (t, b, e) => {
        if (t === "mdia") walkMdia(bytes, view, b, e, track);
      });
      out.tracks.push(track as Fmp4ProbeTrack);
    } else if (type === "mvex") {
      out.fragmented = true;
    }
  });
}

/** 解析位于 boxStart 处的 sidx box；boxStart 用于换算引用的绝对偏移 */
export function parseFmp4Sidx(bytes: Uint8Array, view: DataView, body: number, boxStart: number, boxSize: number, complete: boolean): Fmp4SidxProbe {
  const version = bytes[body];
  const timescale = u32(bytes, body + 8);
  let cursor = body + 12;
  let firstOffset: number;
  if (version === 1) {
    firstOffset = Number(view.getBigUint64(cursor + 8));
    cursor += 16;
  } else {
    firstOffset = u32(bytes, cursor + 4);
    cursor += 8;
  }
  cursor += 2; // reserved
  const referenceCount = (bytes[cursor] << 8) | bytes[cursor + 1];
  cursor += 2;
  const references: Fmp4SidxReference[] = [];
  // 前缀可能在 sidx 中间被截断：只能读取实际存在的字节
  const availableEnd = Math.min(boxStart + boxSize, bytes.length);
  for (let i = 0; i < referenceCount && cursor + 12 <= availableEnd; i++) {
    const typeAndSize = u32(bytes, cursor);
    references.push({
      referenceType: ((typeAndSize >>> 31) & 1) as 0 | 1,
      size: typeAndSize & 0x7fffffff,
      duration: u32(bytes, cursor + 4),
    });
    cursor += 12;
  }
  // empty_moov 的分片文件里 mdhd.duration 为 0，轨道时长只能从 sidx 引用表累加
  const durationSeconds = timescale ? references.reduce((sum, r) => sum + r.duration, 0) / timescale : null;
  return {
    boxStart,
    boxSize,
    version,
    timescale,
    firstOffset,
    referenceCount,
    durationSeconds,
    references,
    referencedSize: references.reduce((sum, r) => sum + r.size, 0),
    complete: complete && references.length === referenceCount,
  };
}

/** 探测前缀字节（从资源偏移 0 开始） */
export function probeFmp4Prefix(input: Uint8Array | ArrayBuffer): Fmp4PrefixProbe {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Fmp4PrefixProbe = {
    prefixBytes: bytes.length,
    ftypBrand: null,
    boxes: [],
    tracks: [],
    sidx: null,
    fragmented: false,
    encrypted: false,
    moofSeen: false,
  };
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const { size, headerSize } = readBoxHeader(view, bytes, offset);
    if (size < headerSize) break;
    const type = fourcc(bytes, offset + 4);
    const complete = offset + size <= bytes.length;
    out.boxes.push({ type, start: offset, size, complete });
    const body = offset + headerSize;
    const boxEnd = Math.min(offset + size, bytes.length);
    if (type === "ftyp" && body + 8 <= bytes.length) out.ftypBrand = fourcc(bytes, body);
    if (type === "moov") parseMoov(bytes, view, body, boxEnd, out);
    if (type === "moof") out.moofSeen = true;
    if (type === "sidx") {
      // sidx 可能超出前缀：引用表不完整时 references 数量会少于 referenceCount
      out.sidx = parseFmp4Sidx(bytes, view, body, offset, size, complete);
    }
    if (!complete) break;
    offset += size;
  }
  for (const track of out.tracks) {
    const codec = track.stsd?.[0]?.type ?? null;
    track.codec = codec;
    track.codecString = track.stsd?.[0]?.codecString ?? null;
    track.kind = track.handler === "vide" ? "video" : track.handler === "soun" ? "audio" : "unknown";
    track.durationSeconds = track.timescale ? track.duration / track.timescale : null;
    if (track.encrypted || codec === "encv" || codec === "enca") out.encrypted = true;
  }
  return out;
}

/** 从 Content-Range 头解析总长度：bytes 0-65535/1234567 → 1234567 */
export function totalFromContentRange(value: string | null | undefined): number | null {
  const match = /\/(\d+|\*)\s*$/.exec(value ?? "");
  if (!match || match[1] === "*") return null;
  return Number(match[1]);
}

export type Fmp4SegmentBaseResult = { ok: true; base: Fmp4SegmentBase } | { ok: false; reason: "encrypted" | "unsupported" };

/**
 * 由前缀探测结果定位 SegmentBase：
 * 要求 moov 完整且位于 sidx 之前、恰有一条视频或音频轨、未加密。
 * sidx 本身可以超出前缀（boxStart/boxSize 来自 box 头），但此时拿不到时长。
 */
export function locateSegmentBase(probe: Fmp4PrefixProbe): Fmp4SegmentBaseResult {
  if (probe.encrypted) return { ok: false, reason: "encrypted" };
  const moov = probe.boxes.find((box) => box.type === "moov");
  const sidx = probe.sidx;
  if (!moov || !moov.complete || !sidx || sidx.boxStart < 1 || sidx.boxStart < moov.start + moov.size) {
    return { ok: false, reason: "unsupported" };
  }
  const moof = probe.boxes.find((box) => box.type === "moof");
  if (moof && moof.start < sidx.boxStart) return { ok: false, reason: "unsupported" };
  const tracks = probe.tracks.filter((candidate) => candidate.kind !== "unknown");
  const [track] = tracks;
  if (tracks.length !== 1 || !track || track.kind === "unknown" || !track.codec) {
    return { ok: false, reason: "unsupported" };
  }
  const indexRange = { start: sidx.boxStart, end: sidx.boxStart + sidx.boxSize - 1 };
  const base: Fmp4SegmentBase = {
    trackKind: track.kind,
    codec: track.codec,
    timescale: sidx.timescale,
    indexRange,
    initializationRange: { start: 0, end: sidx.boxStart - 1 },
  };
  if (track.codecString) base.codecString = track.codecString;
  if (sidx.complete && sidx.durationSeconds !== null) base.durationSeconds = sidx.durationSeconds;
  return { ok: true, base };
}
