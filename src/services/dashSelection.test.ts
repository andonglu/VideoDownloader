import { describe, expect, it } from "vitest";

import { parseDashManifest } from "./dashParser";
import {
  findTrack,
  isEncryptedManifest,
  pickAutoRepresentation,
  resolveRepresentation,
  summarizeRepresentation,
  trackKind,
} from "./dashSelection";

const MPD = `<MPD mediaPresentationDuration="PT6S">
  <Period>
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$-$Number$.m4s"/>
      <Representation id="v360" bandwidth="500000" width="640" height="360"/>
      <Representation id="v720" bandwidth="2500000" width="1280" height="720"/>
      <Representation id="v1080" bandwidth="5000000" width="1920" height="1080"/>
    </AdaptationSet>
    <AdaptationSet id="1" contentType="audio" mimeType="audio/mp4" lang="zh">
      <SegmentTemplate timescale="1000" duration="2000"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$-$Number$.m4s"/>
      <Representation id="a128" bandwidth="128000"/>
    </AdaptationSet>
    <AdaptationSet id="2" contentType="text" mimeType="application/mp4">
      <SegmentTemplate timescale="1000" duration="2000" media="t-$Number$.m4s"/>
      <Representation id="t0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

const manifest = parseDashManifest(
  MPD,
  "https://cdn.example.com/dash/manifest.mpd"
);

describe("trackKind", () => {
  it("按 contentType 判定", () => {
    const [video, audio] = manifest.periods[0].adaptations;

    expect(trackKind(video)).toBe("video");
    expect(trackKind(audio)).toBe("audio");
  });

  it("contentType 缺失时回落到 mimeType", () => {
    expect(
      trackKind({
        mimeType: "audio/mp4",
        representations: [],
      })
    ).toBe("audio");
  });

  it("字幕等其它类型返回 null", () => {
    expect(
      trackKind(manifest.periods[0].adaptations[2])
    ).toBeNull();
  });
});

describe("findTrack", () => {
  it("分别取到视频与音频轨道", () => {
    expect(findTrack(manifest, "video")?.id).toBe("0");
    expect(findTrack(manifest, "audio")?.id).toBe("1");
  });

  it("没有对应轨道时返回 undefined", () => {
    expect(
      findTrack(
        parseDashManifest(
          `<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate timescale="1000" duration="2000" media="a-$Number$.m4s"/>
      <Representation id="a0" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`,
          "https://cdn.example.com/dash/manifest.mpd"
        ),
        "video"
      )
    ).toBeUndefined();
  });
});

describe("pickAutoRepresentation", () => {
  it("选择最高带宽", () => {
    const video = findTrack(manifest, "video");

    expect(video && pickAutoRepresentation(video)?.id).toBe("v1080");
  });

  it("空轨道返回 undefined", () => {
    expect(
      pickAutoRepresentation({ representations: [] })
    ).toBeUndefined();
  });
});

describe("resolveRepresentation", () => {
  const video = findTrack(manifest, "video")!;

  it("手动选择优先", () => {
    expect(resolveRepresentation(video, "v720")?.id).toBe("v720");
  });

  it("未选择时用自动目标", () => {
    expect(resolveRepresentation(video, null)?.id).toBe("v1080");
  });

  it("选择项已失效时回落到自动目标", () => {
    expect(resolveRepresentation(video, "v-missing")?.id).toBe(
      "v1080"
    );
  });
});

describe("summarizeRepresentation", () => {
  it("统计分片数、累计时长与初始化段", () => {
    const video = findTrack(manifest, "video")!;
    const representation = resolveRepresentation(video, "v720")!;
    const summary = summarizeRepresentation(representation);

    expect(summary.segments).toBe(3);
    expect(summary.duration).toBe(6);
    expect(summary.initUri).toBe(
      "https://cdn.example.com/dash/v720/init.mp4"
    );
    expect(summary.encrypted).toBe(false);
  });

  it("带 ContentProtection 的轨道标记为加密", () => {
    const encrypted = parseDashManifest(
      `<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"
        cenc:default_KID="00010203-0405-0607-0809-0a0b0c0d0e0f"/>
      <SegmentTemplate timescale="1000" duration="2000" media="v-$Number$.m4s"/>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`,
      "https://cdn.example.com/dash/manifest.mpd"
    );

    expect(isEncryptedManifest(encrypted)).toBe(true);
    expect(isEncryptedManifest(manifest)).toBe(false);
  });
});
