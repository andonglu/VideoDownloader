import { describe, expect, it } from "vitest";

import type { HlsMediaPlaylist } from "../types/hls";

import { parseHlsPlaylist } from "./hlsParser";
import {
  createHlsLiveSegmentIndex,
  forgetSegment,
  identityKey,
  identityOf,
  ingestSnapshot,
  recordsOf,
  restoreHlsLiveSegmentIndex,
  serializeHlsLiveSegmentIndex,
} from "./hlsLiveSegments";

const BASE = "https://cdn.example.com/live/index.m3u8";

interface SegmentSpec {
  uri: string;
  discontinuity?: boolean;
  byteRange?: string;
  key?: string;
  map?: string;
}

interface PlaylistOptions {
  mediaSequence?: number;
  discontinuitySequence?: number;
  endList?: boolean;
}

function media(
  specs: SegmentSpec[],
  options: PlaylistOptions = {}
): HlsMediaPlaylist {
  const lines = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:4",
    `#EXT-X-MEDIA-SEQUENCE:${options.mediaSequence ?? 0}`,
  ];

  if (options.discontinuitySequence) {
    lines.push(
      `#EXT-X-DISCONTINUITY-SEQUENCE:${options.discontinuitySequence}`
    );
  }

  for (const spec of specs) {
    if (spec.map) {
      lines.push(`#EXT-X-MAP:URI="${spec.map}"`);
    }
    if (spec.key) {
      lines.push(
        `#EXT-X-KEY:METHOD=AES-128,URI="${spec.key}"`
      );
    }
    if (spec.discontinuity) {
      lines.push("#EXT-X-DISCONTINUITY");
    }
    if (spec.byteRange) {
      lines.push(`#EXT-X-BYTERANGE:${spec.byteRange}`);
    }
    lines.push("#EXTINF:4.0,", spec.uri);
  }

  if (options.endList) lines.push("#EXT-X-ENDLIST");

  const parsed = parseHlsPlaylist(
    lines.join("\n") + "\n",
    BASE
  );

  if (parsed.type !== "media") {
    throw new Error("测试夹具不是媒体播放列表");
  }

  return parsed;
}

const seg = (uri: string): SegmentSpec => ({ uri });

describe("分片身份", () => {
  it("四个字段共同决定身份键", () => {
    const base = {
      playlistUrl: BASE,
      trackKey: "",
      discontinuitySequence: 0,
      mediaSequence: 1,
    };

    expect(
      identityKey({ ...base, mediaSequence: 2 })
    ).not.toBe(identityKey(base));
    expect(
      identityKey({ ...base, discontinuitySequence: 1 })
    ).not.toBe(identityKey(base));
    expect(
      identityKey({ ...base, trackKey: "audio" })
    ).not.toBe(identityKey(base));
    expect(
      identityKey({ ...base, playlistUrl: BASE + "?v=2" })
    ).not.toBe(identityKey(base));
    expect(identityKey({ ...base })).toBe(identityKey(base));
  });

  it("身份取自播放列表地址与分片序号，不含 URI", () => {
    const playlist = media([seg("a.ts")], {
      mediaSequence: 7,
      discontinuitySequence: 3,
    });

    expect(
      identityOf(BASE, playlist.segments[0], "video")
    ).toEqual({
      playlistUrl: BASE,
      trackKey: "video",
      discontinuitySequence: 3,
      mediaSequence: 7,
    });
  });
});

describe("增量枚举", () => {
  it("EVENT 只在末尾追加时只返回新分片", () => {
    const index = createHlsLiveSegmentIndex();

    const first = ingestSnapshot(
      index,
      media([seg("a.ts"), seg("b.ts")]),
      100
    );
    const second = ingestSnapshot(
      index,
      media([seg("a.ts"), seg("b.ts"), seg("c.ts")]),
      200
    );

    expect(first.added.map((r) => r.uri)).toEqual([
      "https://cdn.example.com/live/a.ts",
      "https://cdn.example.com/live/b.ts",
    ]);
    expect(second.added.map((r) => r.uri)).toEqual([
      "https://cdn.example.com/live/c.ts",
    ]);
    expect(second.removed).toEqual([]);
    expect(second.all.map((r) => r.uri)).toEqual([
      "https://cdn.example.com/live/a.ts",
      "https://cdn.example.com/live/b.ts",
      "https://cdn.example.com/live/c.ts",
    ]);
    expect(second.all[2].firstSeenAt).toBe(200);
  });

  it("LIVE 窗口滑动时只返回新进窗口的分片，离开窗口仅通知", () => {
    const index = createHlsLiveSegmentIndex();

    ingestSnapshot(
      index,
      media([seg("a.ts"), seg("b.ts"), seg("c.ts")], {
        mediaSequence: 0,
      }),
      100
    );
    const shifted = ingestSnapshot(
      index,
      media([seg("b.ts"), seg("c.ts"), seg("d.ts")], {
        mediaSequence: 1,
      }),
      200
    );

    expect(shifted.added.map((r) => r.uri)).toEqual([
      "https://cdn.example.com/live/d.ts",
    ]);
    expect(shifted.removed.map((id) => id.mediaSequence)).toEqual(
      [0]
    );
    // 离开窗口的分片仍留在索引里，供合并导出使用
    expect(shifted.all).toHaveLength(4);
    expect(shifted.conflicts).toEqual([]);
  });

  it("同一 URI 但 MEDIA-SEQUENCE 前进视为新分片", () => {
    const index = createHlsLiveSegmentIndex();

    ingestSnapshot(index, media([seg("slice.ts")]), 100);
    const next = ingestSnapshot(
      index,
      media([seg("slice.ts")], { mediaSequence: 1 }),
      200
    );

    expect(next.added).toHaveLength(1);
    expect(next.added[0].identity.mediaSequence).toBe(1);
    expect(next.conflicts).toEqual([]);
  });

  it("不连续序号前进后 MEDIA-SEQUENCE 重置，全部视为新分片", () => {
    const index = createHlsLiveSegmentIndex();

    ingestSnapshot(
      index,
      media([seg("a.ts")], {
        mediaSequence: 9,
        discontinuitySequence: 0,
      }),
      100
    );
    const next = ingestSnapshot(
      index,
      media([seg("a.ts")], {
        mediaSequence: 0,
        discontinuitySequence: 1,
      }),
      200
    );

    expect(next.added).toHaveLength(1);
    expect(next.conflicts).toEqual([]);
    expect(next.added[0].identity.discontinuitySequence).toBe(
      1
    );
  });

  it("不同轨道键的同名分片互不干扰", () => {
    const video = createHlsLiveSegmentIndex("video");
    const audio = createHlsLiveSegmentIndex("audio");
    const playlist = media([seg("a.ts")]);

    expect(ingestSnapshot(video, playlist).added).toHaveLength(
      1
    );
    expect(ingestSnapshot(audio, playlist).added).toHaveLength(
      1
    );
    expect(identityKey(recordsOf(video)[0].identity)).not.toBe(
      identityKey(recordsOf(audio)[0].identity)
    );
  });
});

describe("载荷冲突", () => {
  it("同身份 URI 改变 → 记冲突，保留首次记录", () => {
    const index = createHlsLiveSegmentIndex();

    ingestSnapshot(index, media([seg("a.ts")]), 100);
    const next = ingestSnapshot(
      index,
      media([seg("a-new.ts")]),
      200
    );

    expect(next.added).toEqual([]);
    expect(next.conflicts).toHaveLength(1);
    expect(next.conflicts[0].reason).toBe("uri");
    expect(recordsOf(index)[0].uri).toBe(
      "https://cdn.example.com/live/a.ts"
    );
  });

  it("BYTERANGE 改变 → range 冲突", () => {
    const index = createHlsLiveSegmentIndex();

    ingestSnapshot(
      index,
      media([{ uri: "a.ts", byteRange: "100@0" }]),
      100
    );
    const next = ingestSnapshot(
      index,
      media([{ uri: "a.ts", byteRange: "100@100" }]),
      200
    );

    expect(next.conflicts[0].reason).toBe("range");
    expect(next.added).toEqual([]);
  });

  it("密钥 URI 改变 → key 冲突", () => {
    const index = createHlsLiveSegmentIndex();

    ingestSnapshot(
      index,
      media([{ uri: "a.ts", key: "key-v1.bin" }]),
      100
    );
    const next = ingestSnapshot(
      index,
      media([{ uri: "a.ts", key: "key-v2.bin" }]),
      200
    );

    expect(next.conflicts[0].reason).toBe("key");
    expect(next.added).toEqual([]);
  });

  it("初始化段改变 → map 冲突", () => {
    const index = createHlsLiveSegmentIndex();

    ingestSnapshot(
      index,
      media([{ uri: "a.ts", map: "init-v1.mp4" }]),
      100
    );
    const next = ingestSnapshot(
      index,
      media([{ uri: "a.ts", map: "init-v2.mp4" }]),
      200
    );

    expect(next.conflicts[0].reason).toBe("map");
    expect(next.added).toEqual([]);
  });
});

describe("序列化与恢复", () => {
  it("恢复后的索引继续喂入同一列表不会产生重复", () => {
    const index = createHlsLiveSegmentIndex();

    ingestSnapshot(
      index,
      media([seg("a.ts"), seg("b.ts")]),
      100
    );

    const json = JSON.parse(
      JSON.stringify(serializeHlsLiveSegmentIndex(index))
    );
    const restored = restoreHlsLiveSegmentIndex(json);

    const next = ingestSnapshot(
      restored,
      media([seg("a.ts"), seg("b.ts"), seg("c.ts")]),
      300
    );

    expect(next.added.map((r) => r.uri)).toEqual([
      "https://cdn.example.com/live/c.ts",
    ]);
    expect(next.all).toHaveLength(3);
  });

  it("版本不符与重复身份都显式报错", () => {
    expect(() =>
      restoreHlsLiveSegmentIndex({
        version: 2,
        trackKey: "",
        updatedAt: 0,
        records: [],
      } as never)
    ).toThrow("不支持的分片索引版本");

    const index = createHlsLiveSegmentIndex();
    ingestSnapshot(index, media([seg("a.ts")]), 100);
    const data = serializeHlsLiveSegmentIndex(index);

    expect(() =>
      restoreHlsLiveSegmentIndex({
        ...data,
        records: [data.records[0], data.records[0]],
      })
    ).toThrow("存在重复身份");
  });

  it("Master 播放列表不能枚举", () => {
    const master = parseHlsPlaylist(
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n720p.m3u8\n",
      BASE
    );

    expect(() =>
      ingestSnapshot(createHlsLiveSegmentIndex(), master)
    ).toThrow("Master 播放列表");
  });
});

describe("失败分片回退", () => {
  it("移除后下一轮刷新会重新枚举该分片", () => {
    const index = createHlsLiveSegmentIndex();
    const first = ingestSnapshot(index, media([seg("a.ts")]), 100);
    const record = first.added[0];

    forgetSegment(index, record.identity);

    const next = ingestSnapshot(
      index,
      media([seg("a.ts")]),
      200
    );

    expect(next.added).toHaveLength(1);
    expect(next.added[0].firstSeenAt).toBe(200);
  });
});
