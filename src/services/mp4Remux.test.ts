import { describe, expect, it } from "vitest";

import {
  planRemuxHead,
  remuxFmp4,
  rewriteAudioSegment,
  splitVideoSegment,
} from "./mp4Remux";

/** 写入大端 32 位整数 */
function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  writeU32(out, 0, value);
  return out;
}

function str(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);

  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }

  return out;
}

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  writeU32(out, 0, out.length);

  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);

  out.set(payload, 8);
  return out;
}

function ftyp(): Uint8Array {
  return box(
    "ftyp",
    concat([str("iso5"), u32(512), str("iso5"), str("iso6")])
  );
}

function mvhd(nextTrackId: number, timescale = 0): Uint8Array {
  const payload = new Uint8Array(100);
  payload[0] = 0; // version 0
  writeU32(payload, 12, timescale);
  writeU32(payload, 96, nextTrackId);
  return box("mvhd", payload);
}

function tkhd(trackId: number): Uint8Array {
  const payload = new Uint8Array(84);
  payload[0] = 0; // version 0
  writeU32(payload, 12, trackId);
  return box("tkhd", payload);
}

function trak(trackId: number, marker: string): Uint8Array {
  return box(
    "trak",
    concat([tkhd(trackId), box("mdia", str(marker))])
  );
}

function elst(segmentDuration: number): Uint8Array {
  const payload = new Uint8Array(20);
  payload[0] = 0; // version 0
  writeU32(payload, 4, 1); // entry_count
  writeU32(payload, 8, segmentDuration); // segment_duration
  writeU32(payload, 12, 0xffffffff); // media_time = -1（空编辑）
  writeU32(payload, 16, 0x00010000); // media_rate = 1.0
  return box("elst", payload);
}

function edts(segmentDuration: number): Uint8Array {
  return box("edts", elst(segmentDuration));
}

function trakWithEdit(
  trackId: number,
  marker: string,
  segmentDuration: number
): Uint8Array {
  return box(
    "trak",
    concat([
      tkhd(trackId),
      edts(segmentDuration),
      box("mdia", str(marker)),
    ])
  );
}

function sidx(referenceId: number): Uint8Array {
  const payload = new Uint8Array(16);
  payload[0] = 0; // version 0
  writeU32(payload, 4, referenceId);
  return box("sidx", payload);
}

function trex(trackId: number): Uint8Array {
  const payload = new Uint8Array(24);
  payload[0] = 0; // version 0
  writeU32(payload, 4, trackId);
  return box("trex", payload);
}

function mvex(trackIds: number[]): Uint8Array {
  return box("mvex", concat(trackIds.map(trex)));
}

function moov(
  nextTrackId: number,
  traks: Uint8Array[],
  mvexTracks: number[],
  timescale = 0
): Uint8Array {
  return box(
    "moov",
    concat([mvhd(nextTrackId, timescale), ...traks, mvex(mvexTracks)])
  );
}

function tfhd(trackId: number): Uint8Array {
  const payload = new Uint8Array(8);
  payload[0] = 0; // version 0
  writeU32(payload, 4, trackId);
  return box("tfhd", payload);
}

function mfhd(sequence: number): Uint8Array {
  const payload = new Uint8Array(8);
  payload[0] = 0; // version 0
  writeU32(payload, 4, sequence);
  return box("mfhd", payload);
}

function moof(trackId: number, sequence: number): Uint8Array {
  return box(
    "moof",
    concat([
      mfhd(sequence),
      box("traf", concat([tfhd(trackId), box("trun", str("run"))])),
    ])
  );
}

function mdat(marker: string): Uint8Array {
  return box("mdat", str(marker));
}

const VIDEO_INIT = concat([
  ftyp(),
  moov(2, [trak(1, "video")], [1]),
]);

const AUDIO_INIT = concat([
  ftyp(),
  moov(2, [trak(1, "audio")], [1]),
]);

const VIDEO = concat([
  VIDEO_INIT,
  moof(1, 1),
  mdat("v1"),
  moof(1, 2),
  mdat("v2"),
]);

const AUDIO = concat([
  AUDIO_INIT,
  moof(1, 1),
  mdat("a1"),
  moof(1, 2),
  mdat("a2"),
  moof(1, 3),
  mdat("a3"),
]);

describe("fMP4 音视频复用", () => {
  it("把视频与音轨复用为单个 MP4，音轨 track_ID 顺延", () => {
    const expected = concat([
      ftyp(),
      moov(
        3,
        [trak(1, "video"), trak(2, "audio")],
        [1, 2]
      ),
      moof(1, 1),
      mdat("v1"),
      moof(1, 2),
      mdat("v2"),
      moof(2, 1),
      mdat("a1"),
      moof(2, 2),
      mdat("a2"),
      moof(2, 3),
      mdat("a3"),
    ]);

    expect(Buffer.from(remuxFmp4(VIDEO, AUDIO))).toEqual(
      Buffer.from(expected)
    );
  });

  it("输出以视频 ftyp 开头，且不包含音轨自己的 ftyp/moov", () => {
    const out = remuxFmp4(VIDEO, AUDIO);

    expect(String.fromCharCode(...out.slice(4, 8))).toBe("ftyp");

    const ftypCount = (() => {
      let count = 0;
      for (let i = 0; i + 4 <= out.length; i++) {
        if (
          String.fromCharCode(
            out[i],
            out[i + 1],
            out[i + 2],
            out[i + 3]
          ) === "ftyp"
        ) {
          count += 1;
        }
      }
      return count;
    })();

    // 视频初始化段的 ftyp 仅出现一次
    expect(ftypCount).toBe(1);
  });

  it("视频轨编号非 1 时，音轨顺延到其后", () => {
    const video = concat([
      ftyp(),
      moov(4, [trak(3, "video")], [3]),
      moof(3, 1),
      mdat("v1"),
    ]);

    const out = remuxFmp4(video, AUDIO);
    const expected = concat([
      ftyp(),
      moov(5, [trak(3, "video"), trak(4, "audio")], [3, 4]),
      moof(3, 1),
      mdat("v1"),
      moof(4, 1),
      mdat("a1"),
      moof(4, 2),
      mdat("a2"),
      moof(4, 3),
      mdat("a3"),
    ]);

    expect(Buffer.from(out)).toEqual(Buffer.from(expected));
  });

  it("音轨 sidx 的 reference_ID 随 track_ID 重编号", () => {
    const audio = concat([
      AUDIO_INIT,
      sidx(1),
      moof(1, 1),
      mdat("a1"),
    ]);

    const expected = concat([
      ftyp(),
      moov(3, [trak(1, "video"), trak(2, "audio")], [1, 2]),
      moof(1, 1),
      mdat("v1"),
      moof(1, 2),
      mdat("v2"),
      sidx(2),
      moof(2, 1),
      mdat("a1"),
    ]);

    expect(Buffer.from(remuxFmp4(VIDEO, audio))).toEqual(
      Buffer.from(expected)
    );
  });

  it("音轨 elst 的 segment_duration 按音视频 timescale 换算", () => {
    const video = concat([
      ftyp(),
      moov(2, [trak(1, "video")], [1], 1000),
      moof(1, 1),
      mdat("v1"),
    ]);

    const audio = concat([
      ftyp(),
      moov(2, [trakWithEdit(1, "audio", 2880)], [1], 48000),
      moof(1, 1),
      mdat("a1"),
    ]);

    // 2880（音频 movie timescale 48000）× 1000 / 48000 = 60
    const expected = concat([
      ftyp(),
      moov(
        3,
        [trak(1, "video"), trakWithEdit(2, "audio", 60)],
        [1, 2],
        1000
      ),
      moof(1, 1),
      mdat("v1"),
      moof(2, 1),
      mdat("a1"),
    ]);

    expect(Buffer.from(remuxFmp4(video, audio))).toEqual(
      Buffer.from(expected)
    );
  });

  it("缺少 moov 时拒绝复用", () => {
    expect(() => remuxFmp4(ftyp(), AUDIO)).toThrow(
      /缺少 ftyp 或 moov/
    );
  });

  it("音轨没有 trak 时拒绝复用", () => {
    const audioWithoutTrak = concat([ftyp(), moov(2, [], [])]);

    expect(() => remuxFmp4(VIDEO, audioWithoutTrak)).toThrow(
      /缺少视频轨或音轨/
    );
  });

  it("box 长度异常时拒绝复用", () => {
    const broken = new Uint8Array([0, 0, 0, 64, 0x6d, 0x6f, 0x6f, 0x76]);

    expect(() => remuxFmp4(broken, AUDIO)).toThrow(/长度异常/);
  });
});

/** 按流式路径的方式组装：文件头 + 逐视频分片视图 + 逐音频分片改写 */
function streamRemux(
  videoInit: Uint8Array,
  audioInit: Uint8Array,
  videoSegments: Uint8Array[],
  audioSegments: Uint8Array[]
): Uint8Array {
  const { bytes: head, idMap } = planRemuxHead(videoInit, audioInit);

  return concat([
    head,
    ...videoSegments.flatMap(splitVideoSegment),
    ...audioSegments.flatMap((segment) =>
      rewriteAudioSegment(segment, idMap)
    ),
  ]);
}

describe("fMP4 增量复用（阶段 2）", () => {
  it("逐分片组装结果与全量 remuxFmp4 逐字节一致", () => {
    const streamed = streamRemux(
      VIDEO_INIT,
      AUDIO_INIT,
      [concat([moof(1, 1), mdat("v1")]), concat([moof(1, 2), mdat("v2")])],
      [concat([moof(1, 1), mdat("a1")]), concat([moof(1, 2), mdat("a2")]), concat([moof(1, 3), mdat("a3")])]
    );

    expect(Buffer.from(streamed)).toEqual(Buffer.from(remuxFmp4(VIDEO, AUDIO)));
  });

  it("文件头等于全量输出的开头部分", () => {
    const { bytes: head } = planRemuxHead(VIDEO_INIT, AUDIO_INIT);
    const full = remuxFmp4(VIDEO, AUDIO);

    expect(Buffer.from(head)).toEqual(Buffer.from(full.subarray(0, head.length)));
    // 文件头之后紧接着的是视频首个分片的 moof
    expect(String.fromCharCode(...full.subarray(head.length + 4, head.length + 8))).toBe("moof");
  });

  it("非 1 track_ID、sidx/styp/free 与 elst 换算的多分片夹具仍逐字节一致", () => {
    const videoInit = concat([
      ftyp(),
      box("free", str("before")),
      moov(7, [trak(3, "video"), trak(5, "video2")], [3, 5], 1000),
      box("free", str("after")),
    ]);
    const audioInit = concat([
      ftyp(),
      moov(9, [trakWithEdit(2, "audio", 2880), trakWithEdit(8, "audio2", 1440)], [2, 8], 48000),
    ]);

    const videoSegments = [
      concat([box("styp", str("msdh")), moof(3, 1), mdat("v1"), moof(5, 1), mdat("w1")]),
      concat([moof(3, 2), mdat("v2")]),
    ];
    const audioSegments = [
      concat([sidx(2), moof(2, 1), mdat("a1")]),
      concat([box("free", u32(0)), moof(8, 1), mdat("b1"), moof(2, 2), mdat("a2")]),
    ];

    const full = remuxFmp4(
      concat([videoInit, ...videoSegments]),
      concat([audioInit, ...audioSegments])
    );
    const streamed = streamRemux(videoInit, audioInit, videoSegments, audioSegments);

    expect(Buffer.from(streamed)).toEqual(Buffer.from(full));

    // 音轨 track_ID 重编号为视频最大编号 5 之后：2→6、8→7
    const { idMap } = planRemuxHead(videoInit, audioInit);
    expect([...idMap.entries()]).toEqual([
      [2, 6],
      [8, 7],
    ]);
  });

  it("分片尾部截断时拒绝写出的分片", () => {
    const truncated = concat([moof(1, 1), mdat("v1")]).slice(0, 20);

    expect(() => splitVideoSegment(truncated)).toThrow(/视频分片不是完整的 box 序列|长度异常/);
    expect(() => rewriteAudioSegment(truncated, new Map([[1, 2]]))).toThrow(
      /音频分片不是完整的 box 序列|长度异常/
    );
  });

  it("分片末尾残留非 box 字节时拒绝（全量路径会静默忽略）", () => {
    const residue = concat([moof(1, 1), mdat("v1"), new Uint8Array([1, 2, 3])]);

    expect(() => splitVideoSegment(residue)).toThrow(/视频分片不是完整的 box 序列/);
    // 对照：全量路径忽略不足 8 字节的残留
    expect(remuxFmp4(concat([VIDEO_INIT, residue]), AUDIO).length).toBeGreaterThan(0);
  });

  it("空分片拒绝写出", () => {
    expect(() => splitVideoSegment(new Uint8Array())).toThrow(/视频分片不是完整的 box 序列/);
  });

  it("视频分片只返回视图不拷贝，音频仅 moof/sidx 被改写", () => {
    const segment = concat([moof(1, 1), mdat("a1")]);
    const [head, data] = splitVideoSegment(segment);

    expect(head.buffer).toBe(segment.buffer);
    expect(data.buffer).toBe(segment.buffer);

    const [rewrittenMoof, untouched] = rewriteAudioSegment(segment, new Map([[1, 2]]));

    expect(rewrittenMoof.buffer).not.toBe(segment.buffer);
    expect(untouched.buffer).toBe(segment.buffer);
    expect(Buffer.from(rewrittenMoof)).toEqual(Buffer.from(moof(2, 1)));
    expect(String.fromCharCode(...untouched.subarray(4, 8))).toBe("mdat");
  });
});
