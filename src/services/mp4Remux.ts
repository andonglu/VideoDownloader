/**
 * fMP4 音视频复用（remux）：把视频轨与独立音轨的 fMP4 流组装为单个 MP4。
 *
 * 仅处理本身就是 fMP4 的流（视频与音轨都带 EXT-X-MAP 初始化段）；
 * TS 源不做复用，仍分别输出视频与音频文件。
 *
 * 只做 ISO BMFF box 级重组，不转码、不重新编码、不引入 FFmpeg：
 * - 取视频初始化段的 ftyp 与 moov 作为基底；
 * - 从音轨初始化段取出 trak（tkhd）与 mvex 中的 trex，把音轨 track_ID
 *   重编号为视频轨之后的新编号后追加进 moov；
 * - 同步改写音轨媒体分片 moof 中 tfhd 的 track_ID 与 sidx 的 reference_ID；
 * - 按 视频mvhd.timescale / 音轨mvhd.timescale 换算音轨 edts/elst 的
 *   segment_duration（movie timescale 随之切换）；
 * - 输出顺序为 ftyp + moov + 视频分片 + 音轨分片。
 *
 * 每个 moof 与其后的 mdat 保持相邻，且 base-data-offset 以 moof 起始为基准，
 * 因此分片内的相对偏移不受重排影响。
 */

/** 普通 box：4 字节长度 + 4 字节类型 */
const HEADER_SIZE = 8;

/** 大 box：4 字节长度 1 + 4 字节类型 + 8 字节 largesize */
const LARGE_HEADER_SIZE = 16;

/** tkhd 负载（version/flags 之后）中 track_ID 的偏移 */
const TKHD_TRACK_ID_V0 = 12;
const TKHD_TRACK_ID_V1 = 20;

/** mvhd 负载中 timescale 的偏移 */
const MVHD_TIMESCALE_V0 = 12;
const MVHD_TIMESCALE_V1 = 20;

/** mvhd 负载中 next_track_ID 的偏移 */
const MVHD_NEXT_TRACK_ID_V0 = 96;
const MVHD_NEXT_TRACK_ID_V1 = 108;

/** tfhd / trex 负载中 track_ID 的偏移 */
const TRACK_ID_IN_TFHD = 4;
const TRACK_ID_IN_TREX = 4;

/** sidx 负载中 reference_ID 的偏移 */
const SIDX_REFERENCE_ID = 4;

interface Mp4Box {
  type: string;

  /** box 起始偏移（含头部） */
  start: number;

  /** box 总长度（含头部） */
  size: number;

  /** 头部长度：8 或 16 */
  headerSize: number;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readU64(bytes: Uint8Array, offset: number): number {
  return readU32(bytes, offset) * 2 ** 32 + readU32(bytes, offset + 4);
}

function writeU32(
  bytes: Uint8Array,
  offset: number,
  value: number
): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function boxType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

/** 解析 [start, end) 范围内依次排列的 box */
function parseBoxes(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length
): Mp4Box[] {
  const boxes: Mp4Box[] = [];

  let offset = start;

  while (offset + HEADER_SIZE <= end) {
    const size32 = readU32(bytes, offset);
    const type = boxType(bytes, offset + 4);

    let size = size32;
    let headerSize = HEADER_SIZE;

    if (size32 === 1) {
      if (offset + LARGE_HEADER_SIZE > end) {
        throw new Error("MP4 box 头部不完整");
      }

      size = readU64(bytes, offset + 8);
      headerSize = LARGE_HEADER_SIZE;
    } else if (size32 === 0) {
      // 长度为 0 表示延伸到末尾
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) {
      throw new Error(`MP4 box「${type}」长度异常`);
    }

    boxes.push({ type, start: offset, size, headerSize });
    offset += size;
  }

  return boxes;
}

/** 取 box 的原始字节（含头部） */
function sliceBox(bytes: Uint8Array, box: Mp4Box): Uint8Array {
  return bytes.slice(box.start, box.start + box.size);
}

function concatBytes(
  parts: Uint8Array[]
): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);

  const out = new Uint8Array(total);

  let offset = 0;

  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }

  return out;
}

/** 生成一个普通 box */
function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER_SIZE + payload.length);

  writeU32(out, 0, out.length);

  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }

  out.set(payload, HEADER_SIZE);

  return out;
}

/** box 的子 box 列表 */
function childBoxes(bytes: Uint8Array, box: Mp4Box): Mp4Box[] {
  return parseBoxes(
    bytes,
    box.start + box.headerSize,
    box.start + box.size
  );
}

/** 读取 trak 内 tkhd 声明的 track_ID */
function tkhdTrackId(bytes: Uint8Array, trak: Mp4Box): number {
  const tkhd = childBoxes(bytes, trak).find(
    (box) => box.type === "tkhd"
  );

  if (!tkhd) throw new Error("trak 缺少 tkhd");

  const version = bytes[tkhd.start + tkhd.headerSize];

  const rel =
    version === 1 ? TKHD_TRACK_ID_V1 : TKHD_TRACK_ID_V0;

  return readU32(bytes, tkhd.start + tkhd.headerSize + rel);
}

/** 复制 trak 并把 tkhd 的 track_ID 改为 newId */
function retrackedTrak(
  bytes: Uint8Array,
  trak: Mp4Box,
  newId: number
): Uint8Array {
  const copy = sliceBox(bytes, trak);

  const tkhd = parseBoxes(copy, HEADER_SIZE).find(
    (box) => box.type === "tkhd"
  );

  if (!tkhd) throw new Error("trak 缺少 tkhd");

  const version = copy[tkhd.start + tkhd.headerSize];

  const rel =
    version === 1 ? TKHD_TRACK_ID_V1 : TKHD_TRACK_ID_V0;

  writeU32(copy, tkhd.start + tkhd.headerSize + rel, newId);

  return copy;
}

/**
 * 按 timescaleRatio 缩放 trak 内 edts/elst 各编辑段的 segment_duration。
 *
 * segment_duration 以 movie timescale（mvhd.timescale）为单位，media_time
 * 以媒体 timescale（mdhd.timescale）为单位。音轨并入视频 moov 后 movie
 * timescale 变为视频的 mvhd.timescale，故只需重算 segment_duration，
 * media_time 保持不变。
 */
function rescaledTrak(
  trakCopy: Uint8Array,
  timescaleRatio: number
): Uint8Array {
  if (timescaleRatio === 1) return trakCopy;

  const [trak] = parseBoxes(trakCopy, 0);

  const edts = childBoxes(trakCopy, trak).find(
    (box) => box.type === "edts"
  );

  if (!edts) return trakCopy;

  const elst = childBoxes(trakCopy, edts).find(
    (box) => box.type === "elst"
  );

  if (!elst) return trakCopy;

  const version = trakCopy[elst.start + elst.headerSize];

  const entryCount = readU32(
    trakCopy,
    elst.start + elst.headerSize + 4
  );

  const entrySize = version === 1 ? 20 : 12;

  let offset = elst.start + elst.headerSize + 8;

  for (let i = 0; i < entryCount; i++) {
    if (version === 1) {
      const scaled = Math.round(
        readU64(trakCopy, offset) * timescaleRatio
      );

      writeU32(trakCopy, offset, Math.floor(scaled / 2 ** 32));
      writeU32(trakCopy, offset + 4, scaled % 2 ** 32);
    } else {
      const duration = readU32(trakCopy, offset);

      writeU32(
        trakCopy,
        offset,
        Math.round(duration * timescaleRatio)
      );
    }

    offset += entrySize;
  }

  return trakCopy;
}

/** 复制 mvhd 并把 next_track_ID 改为 nextId */
function withNextTrackId(
  mvhdCopy: Uint8Array,
  nextId: number
): Uint8Array {
  const version = mvhdCopy[HEADER_SIZE];

  const rel =
    version === 1 ? MVHD_NEXT_TRACK_ID_V1 : MVHD_NEXT_TRACK_ID_V0;

  writeU32(mvhdCopy, HEADER_SIZE + rel, nextId);

  return mvhdCopy;
}

/** 读取 mvhd 声明的 timescale */
function mvhdTimescale(bytes: Uint8Array, mvhd: Mp4Box): number {
  const version = bytes[mvhd.start + mvhd.headerSize];

  const rel = version === 1 ? MVHD_TIMESCALE_V1 : MVHD_TIMESCALE_V0;

  return readU32(bytes, mvhd.start + mvhd.headerSize + rel);
}

/** 读取 moov 中 mvex 下的 mehd 与全部 trex */
function mvexParts(
  bytes: Uint8Array,
  mvex: Mp4Box | undefined
): { mehd?: Uint8Array; trex: Uint8Array[] } {
  if (!mvex) return { trex: [] };

  const kids = childBoxes(bytes, mvex);

  const mehd = kids.find((box) => box.type === "mehd");

  return {
    mehd: mehd ? sliceBox(bytes, mehd) : undefined,
    trex: kids
      .filter((box) => box.type === "trex")
      .map((box) => sliceBox(bytes, box)),
  };
}

/** 复制 trex 并把 track_ID 重编号 */
function renumberedTrex(
  trexCopy: Uint8Array,
  idMap: Map<number, number>
): Uint8Array {
  const [trex] = parseBoxes(trexCopy, 0);

  const offset = trex.headerSize + TRACK_ID_IN_TREX;
  const newId = idMap.get(readU32(trexCopy, offset));

  if (newId !== undefined) writeU32(trexCopy, offset, newId);

  return trexCopy;
}

/** 复制 moof 并把其中 traf/tfhd 的 track_ID 重编号 */
function renumberedMoof(
  bytes: Uint8Array,
  moof: Mp4Box,
  idMap: Map<number, number>
): Uint8Array {
  const copy = sliceBox(bytes, moof);

  for (const traf of parseBoxes(copy, moof.headerSize)) {
    if (traf.type !== "traf") continue;

    const tfhd = childBoxes(copy, traf).find(
      (box) => box.type === "tfhd"
    );

    if (!tfhd) continue;

    const offset = tfhd.start + tfhd.headerSize + TRACK_ID_IN_TFHD;
    const newId = idMap.get(readU32(copy, offset));

    if (newId !== undefined) writeU32(copy, offset, newId);
  }

  return copy;
}

/** 复制 sidx 并把 reference_ID 经 idMap 重编号 */
function renumberedSidx(
  bytes: Uint8Array,
  sidx: Mp4Box,
  idMap: Map<number, number>
): Uint8Array {
  const copy = sliceBox(bytes, sidx);

  const offset = sidx.headerSize + SIDX_REFERENCE_ID;
  const newId = idMap.get(readU32(copy, offset));

  if (newId !== undefined) writeU32(copy, offset, newId);

  return copy;
}

/**
 * 把视频与音轨两个 fMP4 流复用为单个 MP4。
 *
 * 入参都是「初始化段 + 媒体分片」按序拼接后的字节：
 * 视频初始化段的 ftyp/moov 作为基底，音轨 trak 与 trex 重编号后并入，
 * 音轨分片同步改写 track_ID。
 *
 * 缺少 ftyp / moov / trak 等关键 box 时抛错，避免产出结构不完整的文件。
 */
export function remuxFmp4(
  video: Uint8Array,
  audio: Uint8Array
): Uint8Array<ArrayBuffer> {
  const videoBoxes = parseBoxes(video);
  const audioBoxes = parseBoxes(audio);

  const ftyp = videoBoxes.find((box) => box.type === "ftyp");
  const videoMoov = videoBoxes.find((box) => box.type === "moov");
  const audioMoov = audioBoxes.find((box) => box.type === "moov");

  if (!ftyp || !videoMoov || !audioMoov) {
    throw new Error("fMP4 复用失败：缺少 ftyp 或 moov");
  }

  const videoKids = childBoxes(video, videoMoov);
  const audioKids = childBoxes(audio, audioMoov);

  const videoTraks = videoKids.filter((box) => box.type === "trak");
  const audioTraks = audioKids.filter((box) => box.type === "trak");

  if (videoTraks.length === 0 || audioTraks.length === 0) {
    throw new Error("fMP4 复用失败：缺少视频轨或音轨");
  }

  // 音轨 track_ID 重编号为视频之后，避免两轨编号冲突
  let nextId =
    Math.max(...videoTraks.map((trak) => tkhdTrackId(video, trak))) + 1;

  // 合并后 movie timescale 采用视频 moov 的 mvhd.timescale，
  // 音轨 edts/elst 的 segment_duration 需按 视频ts / 音轨ts 换算
  const videoMvhd = videoKids.find((box) => box.type === "mvhd");
  const audioMvhd = audioKids.find((box) => box.type === "mvhd");

  const videoTimescale = videoMvhd
    ? mvhdTimescale(video, videoMvhd)
    : 0;
  const audioTimescale = audioMvhd
    ? mvhdTimescale(audio, audioMvhd)
    : 0;

  const timescaleRatio =
    videoTimescale > 0 && audioTimescale > 0
      ? videoTimescale / audioTimescale
      : 1;

  const idMap = new Map<number, number>();
  const audioTrakBytes: Uint8Array[] = [];

  for (const trak of audioTraks) {
    const newId = nextId++;

    idMap.set(tkhdTrackId(audio, trak), newId);
    audioTrakBytes.push(
      rescaledTrak(retrackedTrak(audio, trak, newId), timescaleRatio)
    );
  }

  const videoMvex = videoKids.find((box) => box.type === "mvex");
  const audioMvex = audioKids.find((box) => box.type === "mvex");

  const videoMvexParts = mvexParts(video, videoMvex);
  const audioMvexParts = mvexParts(audio, audioMvex);

  const mehd = videoMvexParts.mehd ?? audioMvexParts.mehd;

  const mvex = makeBox(
    "mvex",
    concatBytes([
      ...(mehd ? [mehd] : []),
      ...videoMvexParts.trex,
      ...audioMvexParts.trex.map((trex) =>
        renumberedTrex(trex, idMap)
      ),
    ])
  );

  // 重建 moov：保持视频 moov 的 box 顺序，音轨 trak 紧随视频 trak，
  // mvex 就地替换为合并后的版本（视频缺 mvex 时补在末尾）
  const lastVideoTrak = videoTraks[videoTraks.length - 1];

  const moovKids: Uint8Array[] = [];
  let sawMvex = false;

  for (const kid of videoKids) {
    if (kid.type === "trak") {
      moovKids.push(sliceBox(video, kid));

      if (kid === lastVideoTrak) {
        moovKids.push(...audioTrakBytes);
      }
    } else if (kid.type === "mvex") {
      moovKids.push(mvex);
      sawMvex = true;
    } else if (kid.type === "mvhd") {
      moovKids.push(withNextTrackId(sliceBox(video, kid), nextId));
    } else {
      moovKids.push(sliceBox(video, kid));
    }
  }

  if (!sawMvex) moovKids.push(mvex);

  const parts: Uint8Array[] = [
    sliceBox(video, ftyp),
    makeBox("moov", concatBytes(moovKids)),
  ];

  // 视频分片原样保留
  for (const box of videoBoxes) {
    if (box.type === "ftyp" || box.type === "moov") continue;

    parts.push(sliceBox(video, box));
  }

  // 音轨分片改写 track_ID / sidx reference_ID 后追加
  for (const box of audioBoxes) {
    if (box.type === "ftyp" || box.type === "moov") continue;

    if (box.type === "moof") {
      parts.push(renumberedMoof(audio, box, idMap));
    } else if (box.type === "sidx") {
      parts.push(renumberedSidx(audio, box, idMap));
    } else {
      parts.push(sliceBox(audio, box));
    }
  }

  return concatBytes(parts);
}
