import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import type { HlsSegment } from "../types/hls";
import type {
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "../types/download";
import type {
  StoredLiveTrack,
} from "../types/liveStorage";

import { saveSegments } from "./hlsStorage";
import { mergeLiveProduct, mergeLiveTrack } from "./liveMerge";
import {
  identityKey,
  type HlsLiveSegmentRecord,
} from "./hlsLiveSegments";

const PLAYLIST = "https://cdn.example.com/live.m3u8";

function record(
  sequence: number,
  options: {
    trackKey?: string;
    discontinuitySequence?: number;
    map?: boolean;
  } = {}
): HlsLiveSegmentRecord {
  const trackKey = options.trackKey ?? "";
  const discontinuitySequence =
    options.discontinuitySequence ?? 0;
  const identity = {
    playlistUrl: PLAYLIST,
    trackKey,
    discontinuitySequence,
    mediaSequence: sequence,
  };
  const segment: HlsSegment = {
    sequence,
    duration: 1,
    title: "",
    uri: `${PLAYLIST.replace(/\/[^/]+$/, "/")}seg-${sequence}.ts`,
    discontinuity: false,
    discontinuitySequence,
    gap: false,
    ...(options.map
      ? {
          map: {
            uri: PLAYLIST.replace(/\/[^/]+$/, "/") + "init.mp4",
          },
        }
      : {}),
  };

  return {
    identity,
    segment,
    fragment: { uri: segment.uri },
    uri: segment.uri,
    firstSeenAt: 0,
  };
}

function track(
  records: HlsLiveSegmentRecord[],
  kind: "video" | "audio" = "video"
): StoredLiveTrack {
  return {
    label: kind === "video" ? "视频" : "音轨",
    playlistUrl: PLAYLIST,
    trackKey: kind === "video" ? "" : "audio",
    initType: kind === "video" ? "init" : "audio-init",
    mediaType: kind === "video" ? "media" : "audio",
    index: {
      version: 1,
      trackKey: kind === "video" ? "" : "audio",
      updatedAt: 0,
      records,
    },
    segments: records.length,
    bytes: 0,
  };
}

async function store(
  taskId: string,
  records: HlsLiveSegmentRecord[],
  bodies: Uint8Array<ArrayBuffer>[],
  type: StoredHlsSegmentType
): Promise<void> {
  const segments: StoredHlsSegment[] = records.map(
    (item, i) => {
      const blob = new Blob([bodies[i]]);

      return {
        taskId,
        type,
        index: identityKey(item.identity),
        identityKey: identityKey(item.identity),
        uri: item.uri,
        blob,
        size: blob.size,
        downloadedAt: 0,
      };
    }
  );

  // 故意倒序写入，验证合并顺序来自索引而不是存储顺序
  await saveSegments([...segments].reverse());
}

// ---------- ISO BMFF 夹具 ----------

function writeU32(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0)
  );
  let offset = 0;

  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }

  return out;
}

function box(type: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(8 + payload.length);
  writeU32(out, 0, out.length);

  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);

  out.set(payload, 8);

  return out;
}

function ftyp(): Uint8Array<ArrayBuffer> {
  return box(
    "ftyp",
    new TextEncoder().encode("iso5")
  );
}

function initSegment(marker: string): Uint8Array<ArrayBuffer> {
  const tkhd = new Uint8Array(84);
  writeU32(tkhd, 12, 1);
  const mvhd = new Uint8Array(100);
  writeU32(mvhd, 96, 2);
  const trex = new Uint8Array(24);
  writeU32(trex, 4, 1);

  return concat([
    ftyp(),
    box(
      "moov",
      concat([
        box("mvhd", mvhd),
        box(
          "trak",
          concat([
            box("tkhd", tkhd),
            box("mdia", new TextEncoder().encode(marker)),
          ])
        ),
        box("mvex", box("trex", trex)),
      ])
    ),
  ]);
}

function mediaSegment(marker: string): Uint8Array<ArrayBuffer> {
  return box(
    "mdat",
    new TextEncoder().encode(marker)
  );
}

describe("直播分片合并", () => {
  it("顺序来自 B 索引，不受存储顺序与身份字符串字典序影响", async () => {
    const taskId = "live-ts-order";
    const records = Array.from({ length: 12 }, (_, i) =>
      record(i)
    );
    const bodies = records.map((_, i) =>
      new TextEncoder().encode(`seg-${i};`)
    );

    await store(taskId, records, bodies, "media");

    const result = await mergeLiveTrack(
      taskId,
      track(records)
    );
    const text = await result.blob.text();

    expect(text).toBe(
      records.map((_, i) => `seg-${i};`).join("")
    );
    expect(result.format).toBe("ts");
    expect(result.segmentCount).toBe(12);
  });

  it("缺少任意已记录分片时明确报错", async () => {
    const taskId = "live-missing";
    const records = [record(0), record(1), record(2)];
    const bodies = [
      new TextEncoder().encode("a"),
      new TextEncoder().encode("b"),
      new TextEncoder().encode("c"),
    ];

    await saveSegments(
      records.slice(0, 2).map((item, i) => ({
        taskId,
        type: "media" as const,
        index: identityKey(item.identity),
        identityKey: identityKey(item.identity),
        uri: item.uri,
        blob: new Blob([bodies[i]]),
        size: bodies[i].length,
        downloadedAt: 0,
      }))
    );

    await expect(
      mergeLiveTrack(taskId, track(records))
    ).rejects.toThrow("缺少分片");
  });

  it("fMP4 初始化段在最前，随后按索引顺序拼接媒体分片", async () => {
    const taskId = "live-fmp4-single";
    const records = [
      record(0, { map: true }),
      record(1, { map: true }),
    ];
    const init = initSegment("video");
    const media = [
      mediaSegment("v0"),
      mediaSegment("v1"),
    ];

    await saveSegments([
      {
        taskId,
        type: "init",
        index: "init",
        identityKey: "init",
        uri: "init.mp4",
        blob: new Blob([init]),
        size: init.length,
        downloadedAt: 0,
      },
    ]);
    await store(taskId, records, media, "media");

    const result = await mergeLiveTrack(
      taskId,
      track(records)
    );
    const bytes = new Uint8Array(await result.blob.arrayBuffer());
    const expected = concat([init, ...media]);

    expect(result.format).toBe("fmp4");
    expect(Array.from(bytes)).toEqual(Array.from(expected));
  });

  it("双 fMP4 轨道复用为单个 MP4", async () => {
    const taskId = "live-fmp4-remux";
    const videoRecords = [
      record(0, { map: true }),
      record(1, { map: true }),
    ];
    const audioRecords = [
      record(0, { trackKey: "audio", map: true }),
      record(1, { trackKey: "audio", map: true }),
    ];

    await saveSegments([
      {
        taskId,
        type: "init",
        index: "init",
        uri: "init-video.mp4",
        blob: new Blob([initSegment("video")]),
        size: initSegment("video").length,
        downloadedAt: 0,
      },
      {
        taskId,
        type: "audio-init",
        index: "init",
        uri: "init-audio.mp4",
        blob: new Blob([initSegment("audio")]),
        size: initSegment("audio").length,
        downloadedAt: 0,
      },
    ]);
    await store(
      taskId,
      videoRecords,
      [mediaSegment("v0"), mediaSegment("v1")],
      "media"
    );
    await store(
      taskId,
      audioRecords,
      [mediaSegment("a0"), mediaSegment("a1")],
      "audio"
    );

    const result = await mergeLiveProduct(
      taskId,
      track(videoRecords, "video"),
      track(audioRecords, "audio")
    );

    expect(result.remuxed).toBe(true);
    expect(result.segmentCount).toBe(4);
    expect(result.blob.size).toBeGreaterThan(0);
  });
});
