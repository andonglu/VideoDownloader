import { describe, expect, it } from "vitest";

import { parseDashManifest } from "./dashParser";
import { buildDashPlan } from "./dashPlan";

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
const AUDIO_MPD = MPD.replace(/<AdaptationSet id="0"[\s\S]*?<\/AdaptationSet>/, "");

describe("buildDashPlan", () => {
  it("默认选最高码率，双轨各 3 个分片", () => {
    const plan = buildDashPlan(manifest);

    expect(plan.video?.representationId).toBe("v1080");
    expect(plan.video?.segments).toHaveLength(3);
    expect(plan.video?.totalDuration).toBe(6);
    expect(plan.video?.init?.uri).toBe(
      "https://cdn.example.com/dash/v1080/init.mp4"
    );
    expect(plan.video?.segments[2].uri).toBe(
      "https://cdn.example.com/dash/v1080/seg-00003.m4s"
    );

    expect(plan.audio?.representationId).toBe("a128");
    expect(plan.audio?.segments).toHaveLength(3);
  });

  it("尊重手动选择", () => {
    const plan = buildDashPlan(manifest, "v360", null);

    expect(plan.video?.representationId).toBe("v360");
    expect(plan.video?.segments[0].uri).toBe(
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

    expect(plan.video?.segments).toHaveLength(2);
    expect(plan.audio).toBeUndefined();
  });

  it("纯音频复用自动选轨和手动选择，视频计划缺省", () => {
    const audioOnly = parseDashManifest(AUDIO_MPD.replace(
      '</AdaptationSet>', '<Representation id="a256" bandwidth="256000"/></AdaptationSet>'
    ), MPD_URL);
    expect(buildDashPlan(audioOnly).audio?.representationId).toBe("a256");
    const plan = buildDashPlan(audioOnly, undefined, "a128");
    expect(plan.video).toBeUndefined();
    expect(plan.audio).toMatchObject({
      representationId: "a128", kind: "audio", totalDuration: 6,
      init: { uri: "https://cdn.example.com/dash/a128/init.mp4" },
    });
    expect(plan.audio?.segments).toHaveLength(3);
  });

  it.each([
    [AUDIO_MPD.replace(/initialization="[^"]*"/, ""), /缺少初始化段/],
    [AUDIO_MPD.replace("audio/mp4", "audio/ogg"), /仅支持 fMP4/],
    [AUDIO_MPD.replace('<Representation id="a128" bandwidth="128000"/>',
      '<Representation id="a128" bandwidth="128000"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/></Representation>'), /已加密/],
  ])("拒绝无效纯音频", (mpd, error) => {
    expect(() => buildDashPlan(parseDashManifest(mpd, MPD_URL))).toThrow(error);
  });

  it("无 MIME 声明时不因缺省而拒绝，有视频轨但不可用时不降级", () => {
    const audioOnly = parseDashManifest(AUDIO_MPD.replace(' mimeType="audio/mp4"', ""), MPD_URL);
    expect(buildDashPlan(audioOnly).audio?.segments).toHaveLength(3);
    audioOnly.periods[0].adaptations[0].representations[0].segments = [];
    expect(() => buildDashPlan(audioOnly)).toThrow(/没有可用分片/);

    const dual = parseDashManifest(MPD, MPD_URL);
    dual.periods[0].adaptations[0].representations = [];
    expect(() => buildDashPlan(dual)).toThrow(/视频轨道没有可用/);
  });

  it("不能把仅在 Representation 声明视频类型的双轨清单误当作纯音频", () => {
    const dual = MPD.replace(' contentType="video" mimeType="video/mp4"', "")
      .replace('<Representation id="v360"', '<Representation mimeType="video/mp4" id="v360"');
    expect(() => buildDashPlan(parseDashManifest(dual, MPD_URL))).toThrow(/不能降级/);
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

describe("buildDashPlan 仅音频", () => {
  const options = { audioOnly: true };

  it("双轨清单只规划音频轨，跳过视频 Representation", () => {
    const plan = buildDashPlan(manifest, null, null, options);

    expect(plan.video).toBeUndefined();
    expect(plan.audio?.representationId).toBe("a128");
    expect(plan.audio?.segments).toHaveLength(3);
    expect(plan.audio?.init?.uri).toBe(
      "https://cdn.example.com/dash/a128/init.mp4"
    );
  });

  it("尊重手动选择的音频 Representation", () => {
    const dual = parseDashManifest(
      AUDIO_MPD.replace(
        "</AdaptationSet>",
        '<Representation id="a256" bandwidth="256000"/></AdaptationSet>'
      ),
      MPD_URL
    );

    expect(
      buildDashPlan(dual, "v1080", "a128", options).audio?.representationId
    ).toBe("a128");
    expect(buildDashPlan(dual, null, null, options).audio?.representationId)
      .toBe("a256");
  });

  it("没有音频轨时明确报错，不降级下载视频", () => {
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

    expect(() => buildDashPlan(videoOnly, "v0", null, options)).toThrow(
      /没有音频轨/
    );
  });

  it("音频轨不可用时沿用既有拒绝规则（缺初始化段 / 非 fMP4 / 已加密）", () => {
    expect(() =>
      buildDashPlan(
        parseDashManifest(
          AUDIO_MPD.replace(/initialization="[^"]*"/, ""),
          MPD_URL
        ),
        null,
        null,
        options
      )
    ).toThrow(/缺少初始化段/);

    expect(() =>
      buildDashPlan(
        parseDashManifest(
          AUDIO_MPD.replace("audio/mp4", "audio/ogg"),
          MPD_URL
        ),
        null,
        null,
        options
      )
    ).toThrow(/仅支持 fMP4/);

    expect(() =>
      buildDashPlan(
        parseDashManifest(
          AUDIO_MPD.replace(
            '<Representation id="a128" bandwidth="128000"/>',
            '<Representation id="a128" bandwidth="128000"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/></Representation>'
          ),
          MPD_URL
        ),
        null,
        null,
        options
      )
    ).toThrow(/已加密/);
  });

  it("缺省不加该选项时保持双轨计划", () => {
    expect(buildDashPlan(manifest).video).toBeDefined();
    expect(buildDashPlan(manifest, null, null, {}).video).toBeDefined();
  });
});
