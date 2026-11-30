import { describe, expect, it } from "vitest";

import { pickAudioRendition } from "./hlsAudio";
import type {
  HlsMasterPlaylist,
  HlsRendition,
  HlsVariant,
} from "../types/hls";

function rendition(
  overrides: Partial<HlsRendition>
): HlsRendition {
  return {
    type: "AUDIO",
    groupId: "audio",
    name: "音频",
    isDefault: false,
    autoselect: false,
    forced: false,
    attributes: {},
    ...overrides,
  };
}

function variant(
  overrides: Partial<HlsVariant> = {}
): HlsVariant {
  return {
    uri: "v720.m3u8",
    bandwidth: 2_000_000,
    iframeOnly: false,
    audioGroup: "audio",
    attributes: {},
    ...overrides,
  };
}

function master(
  renditions: HlsRendition[]
): HlsMasterPlaylist {
  return {
    type: "master",
    url: "master.m3u8",
    independentSegments: false,
    variants: [variant()],
    renditions,
    sessionKeys: [],
  };
}

describe("HLS 独立音轨选择", () => {
  it("优先返回 DEFAULT 音轨", () => {
    const list = master([
      rendition({ name: "en", uri: "en.m3u8" }),
      rendition({
        name: "zh",
        uri: "zh.m3u8",
        isDefault: true,
      }),
    ]);

    expect(pickAudioRendition(list, variant())?.uri).toBe(
      "zh.m3u8"
    );
  });

  it("无 DEFAULT 时回落到 AUTOSELECT", () => {
    const list = master([
      rendition({ name: "en", uri: "en.m3u8" }),
      rendition({
        name: "zh",
        uri: "zh.m3u8",
        autoselect: true,
      }),
    ]);

    expect(pickAudioRendition(list, variant())?.uri).toBe(
      "zh.m3u8"
    );
  });

  it("都没有时取第一个带 URI 的音轨", () => {
    const list = master([
      rendition({ name: "en", uri: "en.m3u8" }),
      rendition({ name: "zh", uri: "zh.m3u8" }),
    ]);

    expect(pickAudioRendition(list, variant())?.uri).toBe(
      "en.m3u8"
    );
  });

  it("跳过没有 URI 的音轨（音频内嵌于视频）", () => {
    const list = master([
      rendition({ name: "en" }),
      rendition({ name: "zh", uri: "zh.m3u8" }),
    ]);

    expect(pickAudioRendition(list, variant())?.uri).toBe(
      "zh.m3u8"
    );
  });

  it("变体未声明 AUDIO 组时返回 undefined", () => {
    const list = master([
      rendition({ name: "zh", uri: "zh.m3u8" }),
    ]);

    expect(
      pickAudioRendition(list, variant({ audioGroup: undefined }))
    ).toBeUndefined();
  });

  it("音轨组 ID 不匹配时返回 undefined", () => {
    const list = master([
      rendition({
        groupId: "other",
        name: "zh",
        uri: "zh.m3u8",
      }),
    ]);

    expect(pickAudioRendition(list, variant())).toBeUndefined();
  });

  it("忽略 SUBTITLES 等非 AUDIO 轨", () => {
    const list = master([
      rendition({
        type: "SUBTITLES",
        name: "zh",
        uri: "sub.m3u8",
        isDefault: true,
      }),
    ]);

    expect(pickAudioRendition(list, variant())).toBeUndefined();
  });
});
