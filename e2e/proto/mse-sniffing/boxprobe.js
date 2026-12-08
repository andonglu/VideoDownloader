/**
 * 原型专用：fMP4 前缀 box 探测（SW 与 Node 共用，纯 ES Module，无平台依赖）。
 *
 * 目标是验证「只取 64 KiB 前缀能否判定轨道类型、时长、编码、是否加密、sidx 位置」，
 * 不追求完整解析；遇到不认识的 box 直接跳过。
 */

function fourcc(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

/** 读取 box 头：返回 { size, headerSize }，size 已处理 64 位与到末尾两种扩展 */
function readBoxHeader(dv, bytes, offset) {
  let size = dv.getUint32(offset);
  let headerSize = 8;
  if (size === 1) {
    size = Number(dv.getBigUint64(offset + 8));
    headerSize = 16;
  } else if (size === 0) {
    size = bytes.length - offset;
  }
  return { size, headerSize };
}

function parseMdhd(bytes, dv, start) {
  const version = bytes[start];
  if (version === 1) {
    return { timescale: dv.getUint32(start + 20), duration: Number(dv.getBigUint64(start + 24)) };
  }
  return { timescale: dv.getUint32(start + 12), duration: dv.getUint32(start + 16) };
}

function parseStsd(bytes, start, end) {
  const entryCount = bytesToU32(bytes, start + 4);
  const entries = [];
  // version/flags(4) + entry_count(4)，随后是 SampleEntry；fourcc 即编码
  let cursor = start + 8;
  for (let i = 0; i < entryCount && cursor + 8 <= end; i++) {
    const size = bytesToU32(bytes, cursor);
    if (size < 8) break;
    const type = fourcc(bytes, cursor + 4);
    const entry = { type, size };
    // 视频 SampleEntry 内含 avcC：profile/compat/level 三字节即 MSE 的 codec 字符串
    if (type === "avc1" || type === "avc3") {
      for (let scan = cursor + 8; scan + 12 <= Math.min(cursor + size, end); scan++) {
        if (fourcc(bytes, scan + 4) === "avcC") {
          entry.codecString = `avc1.${[0, 1, 2].map((k) => (bytes[scan + 8 + 1 + k] ?? 0).toString(16).padStart(2, "0")).join("")}`;
          break;
        }
      }
    }
    entries.push(entry);
    cursor += size;
  }
  return entries;
}

function bytesToU32(bytes, o) {
  return (bytes[o] << 24 | bytes[o + 1] << 16 | bytes[o + 2] << 8 | bytes[o + 3]) >>> 0;
}

/** 递归遍历容器 box，找到 mdhd / hdlr / stsd / sinf */
function walkMdia(bytes, dv, start, end, track) {
  let offset = start;
  while (offset + 8 <= end) {
    const { size, headerSize } = readBoxHeader(dv, bytes, offset);
    if (size < headerSize) break;
    const type = fourcc(bytes, offset + 4);
    const body = offset + headerSize;
    const boxEnd = Math.min(offset + size, end);
    if (type === "mdhd") {
      Object.assign(track, parseMdhd(bytes, dv, body));
    } else if (type === "hdlr") {
      // version/flags(4) + pre_defined(4) + handler_type(4)
      track.handler = fourcc(bytes, body + 8);
    } else if (type === "minf") {
      walkContainer(bytes, dv, body, boxEnd, (t, b, e) => {
        if (t === "stbl") walkContainer(bytes, dv, b, e, (t2, b2, e2) => {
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

function walkContainer(bytes, dv, start, end, visit) {
  let offset = start;
  while (offset + 8 <= end) {
    const { size, headerSize } = readBoxHeader(dv, bytes, offset);
    if (size < headerSize) break;
    visit(fourcc(bytes, offset + 4), offset + headerSize, Math.min(offset + size, end));
    offset += size;
  }
}

function parseMoov(bytes, dv, start, end, out) {
  walkContainer(bytes, dv, start, end, (type, body, boxEnd) => {
    if (type === "trak") {
      const track = {};
      walkContainer(bytes, dv, body, boxEnd, (t, b, e) => {
        if (t === "mdia") walkMdia(bytes, dv, b, e, track);
      });
      out.tracks.push(track);
    } else if (type === "mvex") {
      out.fragmented = true;
    }
  });
}

function parseSidx(bytes, dv, body, boxStart, boxSize) {
  const version = bytes[body];
  const timescale = bytesToU32(bytes, body + 8);
  let cursor = body + 12;
  let earliestPresentationTime;
  let firstOffset;
  if (version === 1) {
    earliestPresentationTime = Number(dv.getBigUint64(cursor));
    firstOffset = Number(dv.getBigUint64(cursor + 8));
    cursor += 16;
  } else {
    earliestPresentationTime = bytesToU32(bytes, cursor);
    firstOffset = bytesToU32(bytes, cursor + 4);
    cursor += 8;
  }
  cursor += 2; // reserved
  const referenceCount = (bytes[cursor] << 8) | bytes[cursor + 1];
  cursor += 2;
  const references = [];
  for (let i = 0; i < referenceCount && cursor + 12 <= boxStart + boxSize; i++) {
    const typeAndSize = bytesToU32(bytes, cursor);
    references.push({
      type: (typeAndSize >>> 31) & 1,
      size: typeAndSize & 0x7fffffff,
      duration: bytesToU32(bytes, cursor + 4),
    });
    cursor += 12;
  }
  const referencedSize = references.reduce((sum, r) => sum + r.size, 0);
  // empty_moov 的分片文件里 mdhd.duration 为 0，轨道时长只能从 sidx 引用表累加
  const durationSeconds = timescale ? references.reduce((sum, r) => sum + r.duration, 0) / timescale : null;
  // first_offset 相对于 sidx box 结束处
  const anchor = boxStart + boxSize + firstOffset;
  let rangeStart = anchor;
  for (const reference of references) {
    reference.range = { start: rangeStart, end: rangeStart + reference.size - 1 };
    rangeStart += reference.size;
  }
  return {
    boxStart,
    boxSize,
    version,
    timescale,
    earliestPresentationTime,
    firstOffset,
    referenceCount,
    durationSeconds,
    references,
    referencedSize,
    mediaRange: references.length ? { start: anchor, end: anchor + referencedSize - 1 } : null,
  };
}

/**
 * 探测前缀字节。返回值可直接 JSON 序列化。
 */
export function probeBoxes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = {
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
    const { size, headerSize } = readBoxHeader(dv, bytes, offset);
    if (size < headerSize) break;
    const type = fourcc(bytes, offset + 4);
    const complete = offset + size <= bytes.length;
    out.boxes.push({ type, start: offset, size, complete });
    const body = offset + headerSize;
    const boxEnd = Math.min(offset + size, bytes.length);
    if (type === "ftyp" && body + 8 <= bytes.length) out.ftypBrand = fourcc(bytes, body);
    if (type === "moov") parseMoov(bytes, dv, body, boxEnd, out);
    if (type === "moof") out.moofSeen = true;
    if (type === "sidx") {
      // sidx 可能超出前缀：引用表不完整时 references 数量会少于 referenceCount
      out.sidx = parseSidx(bytes, dv, body, offset, size);
      out.sidx.complete = complete;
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
export function totalFromContentRange(value) {
  const match = /\/(\d+|\*)\s*$/.exec(value ?? "");
  if (!match || match[1] === "*") return null;
  return Number(match[1]);
}
