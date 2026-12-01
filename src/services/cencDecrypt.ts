/**
 * HLS SAMPLE-AES-CTR（CENC/AES-CTR）样本级解密。
 *
 * 仅支持 fMP4（EXT-X-MAP）容器、ISO 23001-7 的 `cenc` 方案（AES-128-CTR）：
 *
 * - 初始化段 moov 的样本入口为 `encv`/`enca`，其 `sinf` 给出原始格式
 *   （frma）、加密方案（schm）与每样本 IV 长度（schi/tenc）；解密后需把
 *   样本入口还原为原始格式，否则播放器会再次按加密流处理；
 * - 媒体分片的 `moof/traf` 中：`tfhd` 给出 track_ID 与样本入口序号，`trun`
 *   给出样本布局（data_offset 为有符号 int(32)），`senc` 给出每个样本的 IV
 *   与（可选的）子样本划分；
 * - 每个样本用 AES-128-CTR 解密：计数器由样本 IV 补齐到 16 字节（不足补 0）
 *   得到，样本之间各自从 0 计数；样本内含子样本时只解密 protected 段，
 *   且密钥流在各 protected 段之间连续（等价于把 protected 段拼接后整体解密）。
 *
 * 支持的布局：`cenc` 方案、`senc` 内嵌 IV（8/16 字节）、以 moof 起始为基准的
 * 样本定位（首个 traf 默认基准，或任一 traf 声明 `default-base-is-moof`）、
 * 首个 sample description、有无子样本两种样本布局。
 *
 * 不支持（会明确抛错，不会静默产出损坏数据）：`cbcs` 等其它方案、constant IV
 * （per_sample_iv_size=0）、以 `base_data_offset` 定位的分片、非首个 sample
 * description、非首个 traf 且未声明 `default-base-is-moof` 的样本定位、
 * 子样本长度与样本大小不一致、`senc` box 越界/截断、`saiz/saio`/`seig`
 * 驱动的辅助加密信息。
 *
 * 不负责：密钥拉取、分片下载、合并与落盘。
 */
import {
  HEADER_SIZE,
  boxType,
  childBoxes,
  concatBytes,
  parseBoxes,
  readI32,
  readU16,
  readU32,
  readU64,
  sliceBox,
  writeType,
  writeU32,
  type Mp4Box,
} from "./mp4Box";

/** 每个样本 IV 的字节数 */
export interface TrackEncryption {
  ivSize: number;
}

/** 样本入口（encv / enca）固定头部长度：跳过后才是子 box */
const VISUAL_SAMPLE_ENTRY_FIXED = 78;
const AUDIO_SAMPLE_ENTRY_FIXED = 28;

/** tkhd 负载（version/flags 之后）中 track_ID 的偏移 */
const TKHD_TRACK_ID_V0 = 12;
const TKHD_TRACK_ID_V1 = 20;

/** tfhd 的 flags 位 */
const TFHD_BASE_DATA_OFFSET = 0x000001;
const TFHD_SAMPLE_DESCRIPTION_INDEX = 0x000002;
const TFHD_DEFAULT_SAMPLE_DURATION = 0x000008;
const TFHD_DEFAULT_SAMPLE_SIZE = 0x000010;
/** 声明样本定位以所在 moof 起始为基准 */
const TFHD_DEFAULT_BASE_IS_MOOF = 0x020000;

/** trun 的 flags 位 */
const TRUN_DATA_OFFSET = 0x000001;
const TRUN_FIRST_SAMPLE_FLAGS = 0x000004;
const TRUN_SAMPLE_DURATION = 0x000100;
const TRUN_SAMPLE_SIZE = 0x000200;
const TRUN_SAMPLE_FLAGS = 0x000400;
const TRUN_SAMPLE_COMPOSITION_TIME_OFFSET = 0x000800;

/** senc 的 flags：是否携带子样本划分 */
const SENC_SUBSAMPLES = 0x000002;

/** CENC 仅 `cenc` 方案用整段 AES-CTR；`cbcs` 等模式加密暂不支持 */
const SUPPORTED_SCHEME = "cenc";

interface SampleEntryEncryption {
  /** 原始样本格式（sinf/frma），如 avc1 / mp4a */
  format: string;

  /** 加密方案（sinf/schm），如 cenc / cbcs */
  scheme: string;

  /** 每样本 IV 字节数（sinf/schi/tenc） */
  ivSize: number;
}

interface EncryptedTrack {
  trackId: number;
  trak: Mp4Box;
  entry: Mp4Box;
  fixed: number;
  encryption: SampleEntryEncryption;
}

interface Subsample {
  clear: number;
  protected: number;
}

interface SampleEncryption {
  iv: Uint8Array;
  subsamples?: Subsample[];
}

function mustChild(
  bytes: Uint8Array,
  box: Mp4Box,
  type: string
): Mp4Box {
  const found = childBoxes(bytes, box).find(
    (child) => child.type === type
  );

  if (!found) throw new Error(`MP4 结构缺少 ${type} box`);

  return found;
}

function optionalChild(
  bytes: Uint8Array,
  box: Mp4Box,
  type: string
): Mp4Box | undefined {
  return childBoxes(bytes, box).find(
    (child) => child.type === type
  );
}

/** 读取 trak 内 tkhd 声明的 track_ID */
function tkhdTrackId(bytes: Uint8Array, trak: Mp4Box): number {
  const tkhd = mustChild(bytes, trak, "tkhd");

  const version = bytes[tkhd.start + tkhd.headerSize];

  const rel = version === 1 ? TKHD_TRACK_ID_V1 : TKHD_TRACK_ID_V0;

  return readU32(bytes, tkhd.start + tkhd.headerSize + rel);
}

/** 读取样本入口 encv/enca 内嵌 sinf 的加密参数；非加密入口返回 undefined */
function sampleEntryEncryption(
  bytes: Uint8Array,
  entry: Mp4Box
): SampleEntryEncryption | undefined {
  if (entry.type !== "encv" && entry.type !== "enca") {
    return undefined;
  }

  const fixed =
    entry.type === "encv"
      ? VISUAL_SAMPLE_ENTRY_FIXED
      : AUDIO_SAMPLE_ENTRY_FIXED;

  const kidsStart = entry.start + entry.headerSize + fixed;
  const entryEnd = entry.start + entry.size;

  if (kidsStart > entryEnd) return undefined;

  const sinf = parseBoxes(bytes, kidsStart, entryEnd).find(
    (box) => box.type === "sinf"
  );

  if (!sinf) return undefined;

  const frma = optionalChild(bytes, sinf, "frma");
  const schi = optionalChild(bytes, sinf, "schi");

  if (!frma || !schi) return undefined;

  const tenc = optionalChild(bytes, schi, "tenc");

  if (!tenc) return undefined;

  const schm = optionalChild(bytes, sinf, "schm");

  // tenc 负载：ver/flags(4) + reserved(1) + reserved 或 crypt/skip(1)
  // + isProtected(1) + per_sample_iv_size(1) + KID(16)
  const tencPayload = tenc.start + tenc.headerSize;

  return {
    format: boxType(bytes, frma.start + frma.headerSize),
    // schm 是 full box：ver/flags(4) 之后才是 scheme_type
    scheme: schm ? boxType(bytes, schm.start + schm.headerSize + 4) : "",
    ivSize: bytes[tencPayload + 7],
  };
}

/** moov.stbl.stsd 中第一个样本入口（加密入口位于此处） */
function firstSampleEntry(
  bytes: Uint8Array,
  trak: Mp4Box
): Mp4Box | undefined {
  const mdia = optionalChild(bytes, trak, "mdia");
  if (!mdia) return undefined;

  const minf = optionalChild(bytes, mdia, "minf");
  if (!minf) return undefined;

  const stbl = optionalChild(bytes, minf, "stbl");
  if (!stbl) return undefined;

  const stsd = optionalChild(bytes, stbl, "stsd");
  if (!stsd) return undefined;

  // stsd 负载：ver/flags(4) + entry_count(4)，其后才是样本入口
  const entries = parseBoxes(
    bytes,
    stsd.start + stsd.headerSize + 8,
    stsd.start + stsd.size
  );

  return entries[0];
}

/** 列出初始化段中所有带 sinf 的加密轨 */
function encryptedTracks(init: Uint8Array): EncryptedTrack[] {
  const moov = parseBoxes(init).find((box) => box.type === "moov");

  if (!moov) return [];

  const tracks: EncryptedTrack[] = [];

  for (const trak of childBoxes(init, moov)) {
    if (trak.type !== "trak") continue;

    const entry = firstSampleEntry(init, trak);
    if (!entry) continue;

    const encryption = sampleEntryEncryption(init, entry);
    if (!encryption) continue;

    tracks.push({
      trackId: tkhdTrackId(init, trak),
      trak,
      entry,
      fixed:
        entry.type === "encv"
          ? VISUAL_SAMPLE_ENTRY_FIXED
          : AUDIO_SAMPLE_ENTRY_FIXED,
      encryption,
    });
  }

  return tracks;
}

/**
 * 解析初始化段，返回各轨道的加密参数（按 track_ID）。
 *
 * 只收录 CENC `cenc` 方案（AES-CTR）的轨道；`cbcs` 等模式加密不在此列。
 */
export function readTrackEncryption(
  init: Uint8Array
): Map<number, TrackEncryption> {
  const result = new Map<number, TrackEncryption>();

  for (const track of encryptedTracks(init)) {
    if (track.encryption.scheme !== SUPPORTED_SCHEME) continue;

    result.set(track.trackId, {
      ivSize: track.encryption.ivSize,
    });
  }

  return result;
}

/** 初始化段是否声明了 CENC `cenc` 加密 */
export function hasCencInit(init: Uint8Array): boolean {
  return encryptedTracks(init).some(
    (track) => track.encryption.scheme === SUPPORTED_SCHEME
  );
}

/**
 * 容器的子 box 列表。
 *
 * stsd 是 full box，头部后有 8 字节固定前缀（ver/flags + entry_count），
 * 子 box 紧随其后；其余容器的子 box 紧邻头部。
 */
function containerChildren(
  bytes: Uint8Array,
  box: Mp4Box
): Mp4Box[] {
  const prefix = box.type === "stsd" ? 8 : 0;

  return parseBoxes(
    bytes,
    box.start + box.headerSize + prefix,
    box.start + box.size
  );
}

/** 用新的子 box 重建容器 box（保留其固定前缀，如 stsd 的 entry_count） */
function rebuildContainer(
  bytes: Uint8Array,
  box: Mp4Box,
  children: Uint8Array[]
): Uint8Array {
  const kids = containerChildren(bytes, box);

  const prefixEnd =
    kids.length > 0 ? kids[0].start : box.start + box.size;

  const prefix = bytes.slice(
    box.start + box.headerSize,
    prefixEnd
  );

  const payload = concatBytes([prefix, ...children]);

  const header = bytes.slice(
    box.start,
    box.start + box.headerSize
  );

  writeU32(header, 0, header.length + payload.length);

  return concatBytes([header, payload]);
}

/** 把样本入口 encv/enca 还原为原始格式，并去掉 sinf */
function plainSampleEntry(
  bytes: Uint8Array,
  entry: Mp4Box,
  fixed: number,
  format: string
): Uint8Array {
  const fixedStart = entry.start + entry.headerSize;

  const fixedBytes = bytes.slice(fixedStart, fixedStart + fixed);

  const kept = parseBoxes(
    bytes,
    fixedStart + fixed,
    entry.start + entry.size
  )
    .filter((box) => box.type !== "sinf")
    .map((box) => sliceBox(bytes, box));

  const payload = concatBytes([fixedBytes, ...kept]);

  const header = new Uint8Array(HEADER_SIZE);

  writeU32(header, 0, HEADER_SIZE + payload.length);
  writeType(header, 4, format);

  return concatBytes([header, payload]);
}

/**
 * 还原初始化段的加密样本入口：encv/enca → frma 声明的原始格式，
 * 并去掉 sinf（及其中 tenc 等加密描述）。
 *
 * 未声明 CENC 加密时原样返回入参，便于调用方无脑调用。
 */
export function stripCencFromInit(
  init: Uint8Array<ArrayBuffer>
): Uint8Array<ArrayBuffer> {
  const tracks = encryptedTracks(init);

  if (tracks.length === 0) return init;

  const topBoxes = parseBoxes(init);
  const moov = topBoxes.find((box) => box.type === "moov");

  if (!moov) return init;

  // 按起始偏移匹配：childBoxes 每次都会重新解析出新的对象，
  // 不能用对象身份比较。
  const byStart = new Map(
    tracks.map((track) => [track.trak.start, track])
  );

  const moovKids = childBoxes(init, moov).map((kid) => {
    const track = byStart.get(kid.start);
    return track ? rebuiltTrak(init, track) : sliceBox(init, kid);
  });

  const newMoov = rebuildContainer(init, moov, moovKids);

  return concatBytes(
    topBoxes.map((box) =>
      box.start === moov.start ? newMoov : sliceBox(init, box)
    )
  );
}

/** 自上而下重建 trak，仅替换其 stsd 中的加密样本入口 */
function rebuiltTrak(
  bytes: Uint8Array,
  track: EncryptedTrack
): Uint8Array {
  const { trak, entry, fixed, encryption } = track;

  const mdia = mustChild(bytes, trak, "mdia");
  const minf = mustChild(bytes, mdia, "minf");
  const stbl = mustChild(bytes, minf, "stbl");
  const stsd = mustChild(bytes, stbl, "stsd");

  const newEntry = plainSampleEntry(
    bytes,
    entry,
    fixed,
    encryption.format
  );

  const entries = parseBoxes(
    bytes,
    stsd.start + stsd.headerSize + 8,
    stsd.start + stsd.size
  ).map((box) =>
    box.start === entry.start
      ? newEntry
      : sliceBox(bytes, box)
  );

  const newStsd = rebuildContainer(bytes, stsd, entries);

  const newStbl = replaceChild(bytes, stbl, stsd, newStsd);
  const newMinf = replaceChild(bytes, minf, stbl, newStbl);
  const newMdia = replaceChild(bytes, mdia, minf, newMinf);

  return replaceChild(bytes, trak, mdia, newMdia);
}

/** 把 parent 下名为 target 的直接子 box 替换为 replacement */
function replaceChild(
  bytes: Uint8Array,
  parent: Mp4Box,
  target: Mp4Box,
  replacement: Uint8Array
): Uint8Array {
  return rebuildContainer(
    bytes,
    parent,
    containerChildren(bytes, parent).map((box) =>
      box.start === target.start
        ? replacement
        : sliceBox(bytes, box)
    )
  );
}

interface TfhdInfo {
  trackId: number;
  flags: number;
  baseDataOffset?: number;
  /** 该 traf 使用的样本入口序号（stsd 内 1 起）；缺省为 1 */
  sampleDescriptionIndex: number;
  defaultSampleSize?: number;
}

function parseTfhd(bytes: Uint8Array, tfhd: Mp4Box): TfhdInfo {
  const payload = tfhd.start + tfhd.headerSize;

  const flags = readU32(bytes, payload) & 0xffffff;

  let offset = payload + 4;
  const trackId = readU32(bytes, offset);
  offset += 4;

  let baseDataOffset: number | undefined;

  if (flags & TFHD_BASE_DATA_OFFSET) {
    baseDataOffset = readU64(bytes, offset);
    offset += 8;
  }

  let sampleDescriptionIndex = 1;

  if (flags & TFHD_SAMPLE_DESCRIPTION_INDEX) {
    sampleDescriptionIndex = readU32(bytes, offset);
    offset += 4;
  }

  if (flags & TFHD_DEFAULT_SAMPLE_DURATION) offset += 4;

  let defaultSampleSize: number | undefined;

  if (flags & TFHD_DEFAULT_SAMPLE_SIZE) {
    defaultSampleSize = readU32(bytes, offset);
    offset += 4;
  }

  return {
    trackId,
    flags,
    baseDataOffset,
    sampleDescriptionIndex,
    defaultSampleSize,
  };
}

interface TrunInfo {
  sampleCount: number;
  dataOffset?: number;
  /** 每个样本的字节数；未在 trun 中出现时为空数组，回退到 tfhd 默认值 */
  sampleSizes: number[];
}

function parseTrun(bytes: Uint8Array, trun: Mp4Box): TrunInfo {
  const payload = trun.start + trun.headerSize;

  const flags = readU32(bytes, payload) & 0xffffff;

  let offset = payload + 4;
  const sampleCount = readU32(bytes, offset);
  offset += 4;

  let dataOffset: number | undefined;

  if (flags & TRUN_DATA_OFFSET) {
    // data_offset 在 ISO 14496-12 中是有符号 int(32)
    dataOffset = readI32(bytes, offset);
    offset += 4;
  }

  if (flags & TRUN_FIRST_SAMPLE_FLAGS) offset += 4;

  const hasDuration = (flags & TRUN_SAMPLE_DURATION) !== 0;
  const hasSize = (flags & TRUN_SAMPLE_SIZE) !== 0;
  const hasFlags = (flags & TRUN_SAMPLE_FLAGS) !== 0;
  const hasCto =
    (flags & TRUN_SAMPLE_COMPOSITION_TIME_OFFSET) !== 0;

  const sampleSizes: number[] = [];

  for (let i = 0; i < sampleCount; i++) {
    if (hasDuration) offset += 4;

    if (hasSize) {
      sampleSizes.push(readU32(bytes, offset));
      offset += 4;
    }

    if (hasFlags) offset += 4;
    if (hasCto) offset += 4;
  }

  return { sampleCount, dataOffset, sampleSizes };
}

/** senc box 越界 / 截断时的统一报错文案 */
const SENC_TRUNCATED = "senc box 越界或被截断";

/**
 * 解析 senc：按每样本 IV 长度依次取出 IV 与子样本划分。
 *
 * 每次读取前都检查是否仍落在 senc box 内；`slice` 越界会静默截断、
 * `readU16/readU32` 越界会静默读 0，因此边界必须在此显式判断，
 * 不能依赖它们的越界行为。
 */
function parseSenc(
  bytes: Uint8Array,
  senc: Mp4Box,
  ivSize: number
): SampleEncryption[] {
  const sencEnd = senc.start + senc.size;

  const payload = senc.start + senc.headerSize;

  // flags(4) + sample_count(4)
  if (payload + 8 > sencEnd) throw new Error(SENC_TRUNCATED);

  const flags = readU32(bytes, payload) & 0xffffff;
  const count = readU32(bytes, payload + 4);

  let offset = payload + 8;

  const need = (n: number): void => {
    if (offset + n > sencEnd) throw new Error(SENC_TRUNCATED);
  };

  const hasSubsamples = (flags & SENC_SUBSAMPLES) !== 0;
  const samples: SampleEncryption[] = [];

  for (let i = 0; i < count; i++) {
    need(ivSize);

    const iv = bytes.slice(offset, offset + ivSize);
    offset += ivSize;

    if (!hasSubsamples) {
      samples.push({ iv });
      continue;
    }

    need(2);

    const subsampleCount = readU16(bytes, offset);
    offset += 2;

    const subsamples: Subsample[] = [];

    for (let j = 0; j < subsampleCount; j++) {
      need(6);

      subsamples.push({
        clear: readU16(bytes, offset),
        protected: readU32(bytes, offset + 2),
      });
      offset += 6;
    }

    samples.push({ iv, subsamples });
  }

  // 解析必须恰好消耗 senc box，多出尾随字节视为布局异常
  if (offset !== sencEnd) {
    throw new Error("senc box 解析长度不符");
  }

  return samples;
}

/** 由样本 IV 得到 AES-CTR 计数器（补足 16 字节） */
function ctrCounter(iv: Uint8Array): Uint8Array<ArrayBuffer> {
  const counter = new Uint8Array(16);
  counter.set(iv.subarray(0, 16));
  return counter;
}

/**
 * 解密一个样本：无子样本时整段解密；有子样本时只解密 protected 段，
 * 且把各 protected 段拼接后整体解密（密钥流在段间连续）。
 */
async function decryptSample(
  out: Uint8Array,
  start: number,
  size: number,
  sample: SampleEncryption,
  cryptoKey: CryptoKey
): Promise<void> {
  const ranges: Array<[number, number]> = [];

  if (sample.subsamples && sample.subsamples.length > 0) {
    // 子样本划分必须恰好覆盖整个样本（Σ(clear+protected) === size），
    // 否则解密范围与样本边界不一致
    const covered = sample.subsamples.reduce(
      (sum, sub) => sum + sub.clear + sub.protected,
      0
    );

    if (covered !== size) {
      throw new Error(
        `CENC 子样本长度与样本大小不一致（covered=${covered}, size=${size}）`
      );
    }

    let pos = start;

    for (const sub of sample.subsamples) {
      pos += sub.clear;

      if (sub.protected > 0) {
        // 每段必须落在当前样本区间内；subarray 越界会静默截断，不能依赖
        if (pos < start || pos + sub.protected > start + size) {
          throw new Error(
            `CENC 子样本长度与样本大小不一致（covered=${covered}, size=${size}）`
          );
        }

        ranges.push([pos, pos + sub.protected]);
      }

      pos += sub.protected;
    }
  } else {
    ranges.push([start, start + size]);
  }

  const total = ranges.reduce(
    (sum, [from, to]) => sum + (to - from),
    0
  );

  if (total === 0) return;

  const cipher = new Uint8Array(total);

  let written = 0;

  for (const [from, to] of ranges) {
    cipher.set(out.subarray(from, to), written);
    written += to - from;
  }

  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: "AES-CTR",
        counter: ctrCounter(sample.iv),
        // CENC 的计数器为整个 128 位大端整数，与 FFmpeg 一致
        length: 128,
      },
      cryptoKey,
      cipher
    )
  );

  written = 0;

  for (const [from, to] of ranges) {
    out.set(plain.subarray(written, written + (to - from)), from);
    written += to - from;
  }
}

/**
 * 按 CENC(AES-128-CTR) 解密一个媒体分片（moof + mdat），返回明文分片。
 *
 * senc/saiz 等加密辅助 box 保持原样：去掉样本入口的加密描述后播放器
 * 不会再按加密流处理，保留它们不影响解码，也避免改动分片内偏移。
 */
export async function decryptCencFragment(
  fragment: Uint8Array<ArrayBuffer>,
  key: Uint8Array<ArrayBuffer>,
  tracks: Map<number, TrackEncryption>
): Promise<Uint8Array<ArrayBuffer>> {
  const boxes = parseBoxes(fragment);

  const moof = boxes.find((box) => box.type === "moof");

  if (!moof) {
    throw new Error("SAMPLE-AES 分片缺少 moof box");
  }

  const mdat = boxes.find((box) => box.type === "mdat");

  if (!mdat) {
    throw new Error("SAMPLE-AES 分片缺少 mdat box");
  }

  const dataStart = mdat.start + mdat.headerSize;
  const dataEnd = mdat.start + mdat.size;

  const out = fragment.slice();

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "AES-CTR" },
    false,
    ["decrypt"]
  );

  let trafIndex = 0;

  for (const traf of childBoxes(fragment, moof)) {
    if (traf.type !== "traf") continue;

    const trafPosition = trafIndex;
    trafIndex += 1;

    const tfhdBox = optionalChild(fragment, traf, "tfhd");
    const sencBox = optionalChild(fragment, traf, "senc");

    if (!tfhdBox) throw new Error("加密分片缺少 tfhd box");
    if (!sencBox) throw new Error("加密分片缺少 senc box");

    const tfhd = parseTfhd(fragment, tfhdBox);

    // base_data_offset 是原文件内绝对偏移，分片是独立字节段，无法据此定位
    // （CMAF 禁止 base-data-offset-present）
    if (tfhd.baseDataOffset !== undefined) {
      throw new Error("暂不支持以 base_data_offset 定位的分片");
    }

    // 定位基准规则（ISO 14496-12 §8.8.7 / §8.8.8）：
    // - 声明了 default-base-is-moof → 基准为 moof 起始；
    // - 未声明但为 moof 内首个 traf → 规范默认基准同为 moof 起始；
    // - 未声明且非首个 traf → 规范默认基准是前一个 traf 数据末尾，本项目不支持，
    //   明确拒绝而非猜测偏移。
    const defaultBaseIsMoof =
      (tfhd.flags & TFHD_DEFAULT_BASE_IS_MOOF) !== 0;

    if (!defaultBaseIsMoof && trafPosition > 0) {
      throw new Error(
        "暂不支持：非首个 traf 未声明 default-base-is-moof 的样本定位"
      );
    }

    if (tfhd.sampleDescriptionIndex !== 1) {
      throw new Error(
        `暂不支持非首个 sample description（index=${tfhd.sampleDescriptionIndex}）`
      );
    }

    const track = tracks.get(tfhd.trackId);

    if (!track) {
      throw new Error(
        `未找到 track ${tfhd.trackId} 的 CENC 加密参数`
      );
    }

    const { ivSize } = track;

    if (ivSize === 0) {
      throw new Error(
        "暂不支持 constant IV（per_sample_iv_size=0）"
      );
    }

    if (ivSize !== 8 && ivSize !== 16) {
      throw new Error(`暂不支持每样本 IV 长度：${ivSize}`);
    }

    const samples = parseSenc(fragment, sencBox, ivSize);

    // 定位基准：此处只可能在「已声明 default-base-is-moof」或「首个 traf」
    // 两种规范允许的情形下到达（其余已在上面拒绝），基准均为 moof 起始。
    const base = moof.start;

    let offset = base;
    let sampleIndex = 0;

    for (const trunBox of childBoxes(fragment, traf)) {
      if (trunBox.type !== "trun") continue;

      const trun = parseTrun(fragment, trunBox);

      if (trun.dataOffset !== undefined) {
        offset = base + trun.dataOffset;
      }

      for (let i = 0; i < trun.sampleCount; i++) {
        const sample = samples[sampleIndex];

        if (!sample) {
          throw new Error("senc 样本数与 trun 不一致");
        }

        const size =
          trun.sampleSizes[i] ?? tfhd.defaultSampleSize ?? 0;

        if (size <= 0) {
          throw new Error("无法确定样本字节数");
        }

        // 样本区间必须完全落在 mdat 数据区内，避免 subarray 静默截断
        if (offset < dataStart || offset + size > dataEnd) {
          throw new Error("样本数据越出 mdat 范围");
        }

        await decryptSample(
          out,
          offset,
          size,
          sample,
          cryptoKey
        );

        offset += size;
        sampleIndex += 1;
      }
    }

    if (sampleIndex !== samples.length) {
      throw new Error("senc 样本数与 trun 不一致");
    }
  }

  return out;
}
