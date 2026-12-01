/**
 * ISO BMFF（MP4）box 解析与生成的公共原语。
 *
 * 只做字节级读写与 box 遍历，不含业务语义，供：
 * - fMP4 音视频复用（mp4Remux.ts）；
 * - SAMPLE-AES / CENC 样本级解密（cencDecrypt.ts）
 * 共用，避免重复实现同一套 box 解析。
 */

/** 普通 box：4 字节长度 + 4 字节类型 */
export const HEADER_SIZE = 8;

/** 大 box：4 字节长度 1 + 4 字节类型 + 8 字节 largesize */
export const LARGE_HEADER_SIZE = 16;

export interface Mp4Box {
  type: string;

  /** box 起始偏移（含头部） */
  start: number;

  /** box 总长度（含头部） */
  size: number;

  /** 头部长度：8 或 16 */
  headerSize: number;
}

export function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

export function readU64(bytes: Uint8Array, offset: number): number {
  return readU32(bytes, offset) * 2 ** 32 + readU32(bytes, offset + 4);
}

/** 读取 4 字节大端有符号整数（如 trun.data_offset 是有符号 int(32)） */
export function readI32(bytes: Uint8Array, offset: number): number {
  return readU32(bytes, offset) | 0;
}

export function readU16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

export function writeU32(
  bytes: Uint8Array,
  offset: number,
  value: number
): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

export function writeU16(
  bytes: Uint8Array,
  offset: number,
  value: number
): void {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

/** 写入 4 字节 box 类型 */
export function writeType(
  bytes: Uint8Array,
  offset: number,
  type: string
): void {
  for (let i = 0; i < 4; i++) {
    bytes[offset + i] = type.charCodeAt(i);
  }
}

export function boxType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

/** 解析 [start, end) 范围内依次排列的 box */
export function parseBoxes(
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
export function sliceBox(bytes: Uint8Array, box: Mp4Box): Uint8Array {
  return bytes.slice(box.start, box.start + box.size);
}

export function concatBytes(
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
export function makeBox(
  type: string,
  payload: Uint8Array
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HEADER_SIZE + payload.length);

  writeU32(out, 0, out.length);
  writeType(out, 4, type);
  out.set(payload, HEADER_SIZE);

  return out;
}

/** box 的子 box 列表 */
export function childBoxes(
  bytes: Uint8Array,
  box: Mp4Box
): Mp4Box[] {
  return parseBoxes(
    bytes,
    box.start + box.headerSize,
    box.start + box.size
  );
}
