import type { DashByteRange } from "../types/dash";
import { fetchStrictByteRange } from "./hlsDownloader";
import { isTransientMediaHttpStatus, mediaHttpStatus } from "./mediaRequest";
import type { DashTrackPlan } from "./dashPlan";

const MAX_INDEX_BYTES = 1024 * 1024;

function invalid(reason: string): never {
  throw new Error(`DASH SIDX 无效：${reason}`);
}

function validRange(range: DashByteRange, total: number): boolean {
  return Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) &&
    range.start >= 0 && range.start <= range.end && range.end < total;
}

function overlaps(a: DashByteRange, b: DashByteRange): boolean {
  return a.start <= b.end && b.start <= a.end;
}

/** 按完整 ISO BMFF box 边界定位唯一 sidx；返回绝对资源偏移。 */
export function parseDashSidx(
  bytes: ArrayBuffer,
  indexRange: DashByteRange,
  initializationRange: DashByteRange,
  totalLength: number
): { ranges: DashByteRange[]; totalDuration: number } {
  if (!Number.isSafeInteger(totalLength) || !validRange(indexRange, totalLength) ||
      !validRange(initializationRange, totalLength) || overlaps(indexRange, initializationRange) ||
      bytes.byteLength !== indexRange.end - indexRange.start + 1 || bytes.byteLength > MAX_INDEX_BYTES) {
    invalid("初始化段或索引范围不符、重叠或过大");
  }
  const view = new DataView(bytes);
  let sidx: { start: number; end: number } | undefined;
  for (let box = 0; box < view.byteLength;) {
    const remaining = view.byteLength - box;
    if (remaining < 8) invalid("box 头截断");
    const size32 = view.getUint32(box);
    const type = view.getUint32(box + 4);
    let header = 8;
    let size = BigInt(size32);
    if (size32 === 1) {
      if (remaining < 16) invalid("扩展 box 头截断");
      header = 16;
      size = view.getBigUint64(box + 8);
    } else if (size32 === 0) {
      // size=0 直到文件末尾，而不是到任意索引窗口末尾。
      size = BigInt(totalLength - indexRange.start - box);
    }
    if (type === 0x75756964) header += 16; // uuid user type
    if (size < BigInt(header) || size > BigInt(remaining)) invalid("box 大小越界");
    const end = box + Number(size);
    if (type === 0x73696478) {
      if (sidx) invalid("不支持多个 sidx");
      sidx = { start: box + header, end };
    }
    box = end;
  }
  if (!sidx) invalid("未找到 sidx");

  const { start, end } = sidx;
  if (end - start < 24) invalid("sidx 头截断");
  const version = view.getUint8(start);
  if (version !== 0 && version !== 1) invalid(`不支持版本 ${version}`);
  const timescale = view.getUint32(start + 8);
  if (timescale === 0) invalid("timescale 为零");
  const table = start + (version === 0 ? 24 : 32);
  if (table > end) invalid("sidx v1 头截断");
  const firstOffset = version === 0
    ? BigInt(view.getUint32(start + 16))
    : view.getBigUint64(start + 20);
  const count = view.getUint16(table - 2);
  if (count === 0 || table + count * 12 !== end) invalid("引用表数量或长度不符");

  let next = BigInt(indexRange.start) + BigInt(end) + firstOffset;
  let duration = 0;
  const ranges: DashByteRange[] = [];
  for (let i = 0; i < count; i++) {
    const ref = table + i * 12;
    const size = view.getUint32(ref);
    if (size >= 0x80000000) invalid("不支持层级索引");
    if (size === 0) invalid("媒体引用长度为零");
    const last = next + BigInt(size) - 1n;
    if (last >= BigInt(totalLength)) invalid("媒体引用越界或偏移溢出");
    const range = { start: Number(next), end: Number(last) };
    if (overlaps(range, initializationRange) || overlaps(range, indexRange)) {
      invalid("媒体引用与初始化段或索引重叠");
    }
    ranges.push(range);
    duration += view.getUint32(ref + 4);
    next = last + 1n;
  }
  return { ranges, totalDuration: Number((duration / timescale).toFixed(3)) };
}

export async function expandDashTrack(
  track: DashTrackPlan,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  retryDelayMs = 800
): Promise<DashTrackPlan> {
  signal.throwIfAborted();
  const base = track.segmentBase;
  if (!base) return track;
  const { uri, indexRange, initializationRange } = base;
  if (!validRange(indexRange, Number.MAX_SAFE_INTEGER) ||
      !validRange(initializationRange, Number.MAX_SAFE_INTEGER) ||
      overlaps(indexRange, initializationRange) ||
      indexRange.end - indexRange.start + 1 > MAX_INDEX_BYTES) {
    invalid("初始化段或索引范围不符、重叠或过大");
  }
  let index: Awaited<ReturnType<typeof fetchStrictByteRange>>;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      index = await fetchStrictByteRange(uri, indexRange, { signal, fetchImpl });
      break;
    } catch (error) {
      signal.throwIfAborted();
      const status = mediaHttpStatus(error);
      const transient = status !== undefined ? isTransientMediaHttpStatus(status) :
        error instanceof TypeError || (error instanceof DOMException && error.name === "AbortError");
      if (!transient || attempt >= 3) throw error;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, retryDelayMs * (attempt + 1));
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
  const { blob, identity } = index;
  const bytes = await blob.arrayBuffer();
  signal.throwIfAborted();
  const { ranges, totalDuration } = parseDashSidx(bytes, indexRange, initializationRange, identity.totalLength);
  return {
    ...track,
    rangeIdentity: identity,
    segments: ranges.map((range) => ({ uri, range })),
    totalDuration,
  };
}
