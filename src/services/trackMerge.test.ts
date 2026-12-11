import { describe, expect, it } from "vitest";

import type { DetectedVideo } from "../types/video";
import { pickTrackMergePair } from "./trackMerge";

function makeVideo(overrides: Partial<DetectedVideo> = {}): DetectedVideo {
  return {
    id: "v1",
    url: "https://media.example/video.m4s",
    kind: "mse",
    sources: ["network"],
    sizeStatus: "known",
    pageTitle: "示例页面",
    detectedAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe("pickTrackMergePair", () => {
  it("视频轨与音频轨同时存在时返回这一对", () => {
    const video = makeVideo({ id: "v", url: "https://media.example/v.m4s", mseTrack: "video" });
    const audio = makeVideo({ id: "a", url: "https://media.example/a.m4s", mseTrack: "audio" });

    expect(pickTrackMergePair([video, audio])).toEqual({ video, audio });
  });

  it("缺少任意一条轨道时返回 null", () => {
    const video = makeVideo({ id: "v", mseTrack: "video" });

    expect(pickTrackMergePair([video])).toBeNull();
    expect(
      pickTrackMergePair([makeVideo({ id: "a", mseTrack: "audio" })])
    ).toBeNull();
    expect(pickTrackMergePair([])).toBeNull();
  });

  it("跳过探测失败或非 MSE 的资源", () => {
    const video = makeVideo({ id: "v", mseTrack: "video" });
    const audio = makeVideo({ id: "a", mseTrack: "audio" });

    expect(
      pickTrackMergePair([{ ...audio, mseError: "探测失败" }, video])
    ).toBeNull();
    expect(
      pickTrackMergePair([{ ...audio, kind: "dash" }, video])
    ).toBeNull();
  });

  it("各取第一条可用轨道", () => {
    const video1 = makeVideo({ id: "v1", mseTrack: "video" });
    const video2 = makeVideo({ id: "v2", mseTrack: "video" });
    const audio = makeVideo({ id: "a", mseTrack: "audio" });

    expect(pickTrackMergePair([video1, video2, audio])?.video).toBe(video1);
  });
});