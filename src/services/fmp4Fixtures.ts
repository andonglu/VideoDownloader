/**
 * 测试夹具：手工拼装 fMP4 字节（ftyp / moov / sidx / moof），供 fmp4Probe 与 mseManifest 单元测试共用。
 * 不参与生产构建。
 */

const enc = new TextEncoder();

export function u32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}
export function u16(n: number): Uint8Array {
  return new Uint8Array([(n >>> 8) & 255, n & 255]);
}
export function u8(n: number): Uint8Array {
  return new Uint8Array([n & 255]);
}
export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
export function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = concatBytes(parts);
  return concatBytes([u32(8 + body.length), enc.encode(type), body]);
}
export function mdhd(timescale: number, duration = 0): Uint8Array {
  return box("mdhd", u32(0), u32(0), u32(0), u32(timescale), u32(duration));
}
export function hdlr(handler: string): Uint8Array {
  return box("hdlr", u32(0), u32(0), enc.encode(handler), u32(0), u32(0), u32(0), u8(0));
}
export function sampleEntry(type: string, ...extra: Uint8Array[]): Uint8Array {
  // reserved(6) + data_reference_index(2)
  const body = concatBytes([u8(0), u8(0), u8(0), u8(0), u8(0), u8(0), u16(1), ...extra]);
  return concatBytes([u32(8 + body.length), enc.encode(type), body]);
}
export function stsd(...entries: Uint8Array[]): Uint8Array {
  return box("stsd", u32(0), u32(entries.length), ...entries);
}
export function avcC(): Uint8Array {
  // configurationVersion + profile/compat/level + 其余字段
  return box("avcC", u8(1), u8(0x4d), u8(0x40), u8(0x1e), u8(0xff), u8(0xe1), u16(0));
}
export function trak(handler: string, entry: Uint8Array, stblExtra: Uint8Array[] = []): Uint8Array {
  return box("trak", box("tkhd", u32(0)), box("mdia", mdhd(12800), hdlr(handler), box("minf", box("stbl", stsd(entry), ...stblExtra))));
}
export function sidx(refs: { size: number; duration: number }[], timescale = 1000, firstOffset = 0): Uint8Array {
  return box("sidx", u32(0), u32(1), u32(timescale), u32(0), u32(firstOffset), u16(0), u16(refs.length),
    // 引用项：reference_type+referenced_size(4) + subsegment_duration(4) + starts_with_SAP/SAP(4)
    ...refs.flatMap((ref) => [u32(ref.size), u32(ref.duration), u32(0x80000000)]));
}
export function ftyp(): Uint8Array {
  return box("ftyp", enc.encode("iso6"), u32(0), enc.encode("iso6mp41"));
}
export function videoMoov(): Uint8Array {
  return box("moov", box("mvex"), trak("vide", sampleEntry("avc1", avcC())));
}
export function audioMoov(): Uint8Array {
  return box("moov", box("mvex"), trak("soun", sampleEntry("mp4a")));
}
