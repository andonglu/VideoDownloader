import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import { mergeDashProduct, mergeDashTrack } from "./dashMerge";
import { saveSegments } from "./hlsStorage";
import type {
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "../types/download";

let seq = 0;

function nextTaskId(label: string): string {
  seq += 1;
  return `dash-m-${label}-${seq}`;
}

// ---------- ISO BMFF 夹具（只需结构合法，能过 remux 的 box 解析） ----------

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

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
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

function mvhd(nextTrackId: number): Uint8Array {
  const payload = new Uint8Array(100);
  writeU32(payload, 12, 1000); // timescale
  writeU32(payload, 96, nextTrackId);
  return box("mvhd", payload);
}

function trak(trackId: number, marker: string): Uint8Array {
  const tkhd = new Uint8Array(84);
  writeU32(tkhd, 12, trackId);

  return box(
    "trak",
    concat([box("tkhd", tkhd), box("mdia", str(marker))])
  );
}

function mvex(trackId: number): Uint8Array {
  const trex = new Uint8Array(24);
  writeU32(trex, 4, trackId);

  return box("mvex", box("trex", trex));
}

/** 初始化段：ftyp + moov（单 trak + mvex） */
function initSegment(marker: string): Uint8Array<ArrayBuffer> {
  return concat([
    ftyp(),
    box("moov", concat([mvhd(2), trak(1, marker), mvex(1)])),
  ]);
}

/** 媒体分片：moof(tfhd+trun) + mdat */
function mediaSegment(marker: string): Uint8Array<ArrayBuffer> {
  const tfhd = new Uint8Array(8);
  writeU32(tfhd, 4, 1);

  const mfhd = new Uint8Array(8);
  writeU32(mfhd, 4, 1);

  return concat([
    box(
      "moof",
      concat([
        box("mfhd", mfhd),
        box("traf", concat([box("tfhd", tfhd), box("trun", str("r"))])),
      ])
    ),
    box("mdat", str(marker)),
  ]);
}

// ---------- 存储夹具 ----------

function segment(
  taskId: string,
  type: StoredHlsSegmentType,
  index: number,
  bytes: Uint8Array<ArrayBuffer>
): StoredHlsSegment {
  const blob = new Blob([bytes]);

  return {
    taskId,
    type,
    index,
    uri: `${type}-${index}.m4s`,
    blob,
    size: blob.size,
    downloadedAt: 0,
  };
}

/** 造一条视频轨（+ 可选音轨），返回任务 ID */
async function seed(
  taskId: string,
  options: { video: number; audio?: number }
): Promise<string> {
  const segments: StoredHlsSegment[] = [
    segment(taskId, "init", 0, initSegment("video")),
  ];

  for (let i = 0; i < options.video; i++) {
    segments.push(segment(taskId, "media", i, mediaSegment(`v${i}`)));
  }

  if (options.audio !== undefined) {
    segments.push(segment(taskId, "audio-init", 0, initSegment("audio")));

    for (let i = 0; i < options.audio; i++) {
      segments.push(
        segment(taskId, "audio", i, mediaSegment(`a${i}`))
      );
    }
  }

  await saveSegments(segments);

  return taskId;
}

// ---------- 用例 ----------

describe("DASH 分片合并", () => {
  it("单视频轨：初始化段在前，媒体分片按序拼接", async () => {
    const taskId = await seed(nextTaskId("single"), { video: 3 });

    const result = await mergeDashTrack(taskId, "video", 3);

    const bytes = new Uint8Array(await result.blob.arrayBuffer());
    const expected = concat([
      initSegment("video"),
      mediaSegment("v0"),
      mediaSegment("v1"),
      mediaSegment("v2"),
    ]);

    expect(result.format).toBe("fmp4");
    expect(result.segmentCount).toBe(3);
    expect(result.hasInit).toBe(true);
    expect(result.remuxed).toBeUndefined();
    expect(bytes).toEqual(expected);
  });

  it("纯音频：仅拼接音频初始化段和媒体分片，保持原轨道字节", async () => {
    const taskId = nextTaskId("audio-only");
    const init = initSegment("audio");
    const first = mediaSegment("a0");
    const last = mediaSegment("a1");
    await saveSegments([
      segment(taskId, "audio", 1, last),
      segment(taskId, "audio-init", 0, init),
      segment(taskId, "audio", 0, first),
    ]);
    const result = await mergeDashProduct(taskId, 0, 2);
    expect(result).toMatchObject({ kind: "audio", mimeType: "audio/mp4", segmentCount: 2 });
    expect(result.remuxed).toBeUndefined();
    expect(result.blob.type).toBe("audio/mp4");
    expect(new Uint8Array(await result.blob.arrayBuffer())).toEqual(concat([init, first, last]));
    await expect(mergeDashProduct(taskId, 0, 3)).rejects.toThrow(/音频轨分片不完整/);
    await expect(mergeDashProduct(taskId, 0)).rejects.toThrow(/缺少可合并的音视频轨信息/);
  });

  it("双轨：复用为单个 MP4，分片数为两轨之和", async () => {
    const taskId = await seed(nextTaskId("dual"), {
      video: 2,
      audio: 3,
    });

    const result = await mergeDashProduct(taskId, 2, 3);

    expect(result.remuxed).toBe(true);
    expect(result.segmentCount).toBe(5);
    expect(result.mimeType).toBe("video/mp4");
    // 复用后应当只剩一个 moov，但里面有两个 trak
    const bytes = new Uint8Array(await result.blob.arrayBuffer());
    const text = new TextDecoder("latin1").decode(bytes);

    expect(text.split("moov").length - 1).toBe(1);
    expect(text.split("trak").length - 1).toBe(2);
  });

  it("未给音轨总数时只合并视频轨", async () => {
    const taskId = await seed(nextTaskId("noaudio"), { video: 2 });

    const result = await mergeDashProduct(taskId, 2);

    expect(result.remuxed).toBeUndefined();
    expect(result.segmentCount).toBe(2);
  });

  it("缺初始化段时明确报错", async () => {
    const taskId = nextTaskId("noinit");

    await saveSegments([
      segment(taskId, "media", 0, mediaSegment("v0")),
    ]);

    await expect(
      mergeDashTrack(taskId, "video", 1)
    ).rejects.toThrow(/缺少视频轨初始化段/);
  });

  it("分片不连续时列出缺失序号", async () => {
    const taskId = nextTaskId("gap");

    await saveSegments([
      segment(taskId, "init", 0, initSegment("video")),
      segment(taskId, "media", 0, mediaSegment("v0")),
      segment(taskId, "media", 2, mediaSegment("v2")),
    ]);

    await expect(
      mergeDashTrack(taskId, "video", 3)
    ).rejects.toThrow(/缺少 1 个分片（序号 1）/);
  });

  it("音轨分片缺失时不静默只导出视频", async () => {
    const taskId = await seed(nextTaskId("noaudio-seg"), {
      video: 2,
    });

    await expect(
      mergeDashProduct(taskId, 2, 2)
    ).rejects.toThrow(/没有可合并的音频轨分片/);
  });

  it("没有分片时明确报错，不返回空文件", async () => {
    const taskId = nextTaskId("empty");

    await expect(
      mergeDashTrack(taskId, "video", 1)
    ).rejects.toThrow(/没有可合并的视频轨分片/);
  });
});
