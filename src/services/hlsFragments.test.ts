import { describe, expect, it } from "vitest";

import type {
  HlsByteRange,
  HlsKey,
  HlsMap,
  HlsMediaPlaylist,
  HlsSegment,
} from "../types/hls";

import { planHlsFragments } from "./hlsFragments";

function segment(
  index: number,
  uri: string,
  byteRange?: HlsByteRange,
  map?: HlsMap,
  key?: HlsKey
): HlsSegment {
  return {
    sequence: index,
    duration: 4,
    title: "",
    uri,
    byteRange,
    map,
    key,
    discontinuity: false,
    discontinuitySequence: 0,
    gap: false,
  };
}

function playlist(segments: HlsSegment[]): HlsMediaPlaylist {
  return {
    type: "media",
    url: "https://cdn.example.com/index.m3u8",
    mediaSequence: 0,
    discontinuitySequence: 0,
    endList: true,
    independentSegments: false,
    segments,
  };
}

describe("HLS 分片规划", () => {
  it("没有 EXT-X-MAP 与 BYTERANGE 时只规划媒体分片", () => {
    const plan = planHlsFragments(
      playlist([
        segment(0, "a.ts"),
        segment(1, "b.ts"),
      ])
    );

    expect(plan.init).toBeUndefined();
    expect(plan.segments).toEqual([
      { uri: "a.ts" },
      { uri: "b.ts" },
    ]);
  });

  it("EXT-X-MAP 无 BYTERANGE 时初始化段为整段资源", () => {
    const map: HlsMap = { uri: "init.mp4" };

    const plan = planHlsFragments(
      playlist([
        segment(0, "seg-1.m4s", undefined, map),
        segment(1, "seg-2.m4s", undefined, map),
      ])
    );

    expect(plan.init).toEqual({ uri: "init.mp4" });
    expect(plan.segments).toHaveLength(2);
  });

  it("EXT-X-MAP 带 BYTERANGE 时解析初始化段范围", () => {
    const map: HlsMap = {
      uri: "all.mp4",
      byteRange: { length: 1024, offset: 0 },
    };

    const plan = planHlsFragments(
      playlist([segment(0, "all.mp4", undefined, map)])
    );

    expect(plan.init).toEqual({
      uri: "all.mp4",
      range: { start: 0, end: 1023 },
    });
  });

  it("BYTERANGE 显式 offset 时直接使用", () => {
    const plan = planHlsFragments(
      playlist([
        segment(0, "all.mp4", {
          length: 2048,
          offset: 4096,
        }),
        segment(1, "all.mp4", {
          length: 2048,
          offset: 8192,
        }),
      ])
    );

    expect(plan.segments).toEqual([
      { uri: "all.mp4", range: { start: 4096, end: 6143 } },
      { uri: "all.mp4", range: { start: 8192, end: 10239 } },
    ]);
  });

  it("省略 offset 时接着同一资源上一段末尾继续", () => {
    const plan = planHlsFragments(
      playlist([
        segment(0, "all.mp4", { length: 1024, offset: 0 }),
        segment(1, "all.mp4", { length: 1024 }),
        segment(2, "all.mp4", { length: 1024 }),
      ])
    );

    expect(plan.segments).toEqual([
      { uri: "all.mp4", range: { start: 0, end: 1023 } },
      { uri: "all.mp4", range: { start: 1024, end: 2047 } },
      { uri: "all.mp4", range: { start: 2048, end: 3071 } },
    ]);
  });

  it("不同资源的 BYTERANGE 偏移互不影响", () => {
    const plan = planHlsFragments(
      playlist([
        segment(0, "a.mp4", { length: 512, offset: 0 }),
        segment(1, "b.mp4", { length: 512 }),
      ])
    );

    expect(plan.segments).toEqual([
      { uri: "a.mp4", range: { start: 0, end: 511 } },
      { uri: "b.mp4", range: { start: 0, end: 511 } },
    ]);
  });
});

describe("HLS 分片加密信息", () => {
  const aes128: HlsKey = {
    method: "AES-128",
    uri: "https://cdn.example.com/key.bin",
    iv: "0x0F1E2D3C4B5A69788796A5B4C3D2E1F0",
  };

  it("EXT-X-KEY 带到分片上并归一化 IV", () => {
    const plan = planHlsFragments(
      playlist([
        segment(0, "a.ts", undefined, undefined, aes128),
      ])
    );

    expect(plan.segments[0].key).toEqual({
      method: "AES-128",
      uri: "https://cdn.example.com/key.bin",
      iv: "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
    });
  });

  it("缺省 IV 时按分片序号推导", () => {
    const plan = planHlsFragments(
      playlist([
        segment(2, "a.ts", undefined, undefined, {
          method: "AES-128",
          uri: "https://cdn.example.com/key.bin",
        }),
        segment(3, "b.ts", undefined, undefined, {
          method: "AES-128",
          uri: "https://cdn.example.com/key.bin",
        }),
      ])
    );

    expect(plan.segments[0].key?.iv).toBe(
      "00000000000000000000000000000002"
    );
    expect(plan.segments[1].key?.iv).toBe(
      "00000000000000000000000000000003"
    );
  });

  it("未加密的分片不携带加密信息", () => {
    const plan = planHlsFragments(
      playlist([
        segment(0, "a.ts"),
        segment(1, "b.ts", undefined, undefined, {
          method: "NONE",
        }),
      ])
    );

    expect(plan.segments[0].key).toBeUndefined();
    expect(plan.segments[1].key).toBeUndefined();
  });

  it("初始化段按未加密处理", () => {
    const map: HlsMap = { uri: "init.mp4" };

    const plan = planHlsFragments(
      playlist([
        segment(0, "seg.m4s", undefined, map, aes128),
      ])
    );

    expect(plan.init).toEqual({ uri: "init.mp4" });
  });

  it("SAMPLE-AES-CTR 被放行并保留密钥地址", () => {
    const plan = planHlsFragments(
      playlist([
        segment(0, "seg.m4s", undefined, undefined, {
          method: "SAMPLE-AES-CTR",
          uri: "https://cdn.example.com/key.bin",
        }),
      ])
    );

    expect(plan.segments[0].key).toEqual({
      method: "SAMPLE-AES-CTR",
      uri: "https://cdn.example.com/key.bin",
      iv: "00000000000000000000000000000000",
    });
  });

  it("不支持的加密方式在规划阶段抛出异常", () => {
    expect(() =>
      planHlsFragments(
        playlist([
          segment(0, "a.ts", undefined, undefined, {
            method: "SAMPLE-AES",
            uri: "https://cdn.example.com/key.bin",
          }),
        ])
      )
    ).toThrow(/暂不支持 SAMPLE-AES 加密/);
  });
});
