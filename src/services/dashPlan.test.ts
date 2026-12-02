import { describe, expect, it } from "vitest";

import { parseDashManifest } from "./dashParser";
import { buildDashPlan, DashPlanError } from "./dashPlan";

const MPD_URL = "https://cdn.example.com/dash/manifest.mpd";

const MPD = `<MPD mediaPresentationDuration="PT6S">
  <Period>
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number%05d$.m4s"/>
      <Representation id="v360" bandwidth="500000" width="640" height="360"/>
      <Representation id="v1080" bandwidth="5000000" width="1920" height="1080"/>
    </AdaptationSet>
    <AdaptationSet id="1" contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number%05d$.m4s"/>
      <Representation id="a128" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

const manifest = parseDashManifest(MPD, MPD_URL);

describe("buildDashPlan", () => {
  it("默认选最高码率，双轨各 3 个分片", () => {
    const plan = buildDashPlan(manifest);

    expect(plan.video.representationId).toBe("v1080");
    expect(plan.video.segments).toHaveLength(3);
    expect(plan.video.totalDuration).toBe(6);
    expect(plan.video.init?.uri).toBe(
      "https://cdn.example.com/dash/v1080/init.mp4"
    );
    expect(plan.video.segments[2].uri).toBe(
      "https://cdn.example.com/dash/v1080/seg-00003.m4s"
    );

    expect(plan.audio?.representationId).toBe("a128");
    expect(plan.audio?.segments).toHaveLength(3);
  });

  it("尊重手动选择", () => {
    const plan = buildDashPlan(manifest, "v360", null);

    expect(plan.video.representationId).toBe("v360");
    expect(plan.video.segments[0].uri).toBe(
      "https://cdn.example.com/dash/v360/seg-00001.m4s"
    );
  });

  it("没有音频轨时 audio 缺省", () => {
    const videoOnly = parseDashManifest(
      `<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" media="v-$Number$.m4s"/>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`,
      MPD_URL
    );

    const plan = buildDashPlan(videoOnly);

    expect(plan.video.segments).toHaveLength(2);
    expect(plan.audio).toBeUndefined();
  });

  it("没有视频轨时报错（暂不支持纯音频）", () => {
    const audioOnly = parseDashManifest(
      `<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate timescale="1000" duration="2000" media="a-$Number$.m4s"/>
      <Representation id="a0" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`,
      MPD_URL
    );

    expect(() => buildDashPlan(audioOnly)).toThrow(DashPlanError);
    expect(() => buildDashPlan(audioOnly)).toThrow(/纯音频/);
  });

  it("加密轨道直接拒绝，不试探性下载", () => {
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
      MPD_URL
    );

    expect(() => buildDashPlan(encrypted)).toThrow(/已加密/);
  });

  it("分片为空时报错", () => {
    expect(() =>
      buildDashPlan({
        url: MPD_URL,
        type: "static",
        periods: [
          {
            adaptations: [
              {
                contentType: "video",
                representations: [
                  {
                    id: "v0",
                    bandwidth: 1000,
                    baseUrl: "https://cdn.example.com/dash/",
                    segments: [],
                    contentProtection: [],
                  },
                ],
              },
            ],
          },
        ],
      })
    ).toThrow(/没有可用分片/);
  });
});
