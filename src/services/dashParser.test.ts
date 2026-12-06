import { describe, expect, it } from "vitest";

import {
  DashParseError,
  parseDashManifest,
  parseIsoDuration,
} from "./dashParser";

const MPD_URL = "https://cdn.example.com/a/b/manifest.mpd";

function parse(content: string) {
  return parseDashManifest(content, MPD_URL);
}

describe("ISO 8601 时长", () => {
  it("解析时分秒与小数秒", () => {
    expect(parseIsoDuration("PT6S")).toBe(6);
    expect(parseIsoDuration("PT1H2M3.5S")).toBe(3723.5);
    expect(parseIsoDuration("P1DT2H")).toBe(93600);
  });

  it("拒绝无效时长", () => {
    expect(() => parseIsoDuration("P")).toThrow(DashParseError);
    expect(() => parseIsoDuration("PT")).toThrow(DashParseError);
    expect(() => parseIsoDuration("6S")).toThrow(DashParseError);
    expect(() => parseIsoDuration("P1Y")).toThrow(DashParseError);
  });
});

describe("SegmentTemplate + SegmentTimeline", () => {
  const MPD = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT6S">
  <BaseURL>video/</BaseURL>
  <Period>
    <AdaptationSet mimeType="video/mp4" width="640" height="360">
      <SegmentTemplate timescale="1000"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number%05d$.m4s"
        startNumber="1">
        <SegmentTimeline>
          <S t="0" d="2000" r="1"/>
          <S d="2000"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v0" bandwidth="800000"
        codecs="avc1.64001f" frameRate="30000/1001"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  it("展开重复段并补零编号", () => {
    const manifest = parse(MPD);
    const representation =
      manifest.periods[0].adaptations[0].representations[0];

    expect(representation.segments).toHaveLength(3);
    expect(representation.segments.map((s) => s.number)).toEqual([
      1, 2, 3,
    ]);
    expect(representation.segments.map((s) => s.time)).toEqual([
      0, 2, 4,
    ]);
    expect(representation.segments[0].duration).toBe(2);
  });

  it("拼出绝对地址并继承 MPD BaseURL", () => {
    const manifest = parse(MPD);
    const representation =
      manifest.periods[0].adaptations[0].representations[0];

    expect(representation.init?.uri).toBe(
      "https://cdn.example.com/a/b/video/v0/init.mp4"
    );
    expect(representation.segments[2].uri).toBe(
      "https://cdn.example.com/a/b/video/v0/seg-00003.m4s"
    );
  });

  it("保留分辨率、码率与归一化帧率", () => {
    const representation =
      parse(MPD).periods[0].adaptations[0].representations[0];

    expect(representation.width).toBe(640);
    expect(representation.height).toBe(360);
    expect(representation.bandwidth).toBe(800000);
    expect(representation.codecs).toBe("avc1.64001f");
    expect(representation.frameRate).toBe(29.97);
  });
});

describe("SegmentTemplate 按时长推导", () => {
  const MPD = `<MPD mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet mimeType="audio/mp4">
      <SegmentTemplate timescale="48000" duration="96000"
        startNumber="5" media="a/$Number$.m4s"
        initialization="a/init.mp4"/>
      <Representation id="a0" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  it("按 Period 时长算出分片数量", () => {
    const representation =
      parse(MPD).periods[0].adaptations[0].representations[0];

    expect(representation.segments).toHaveLength(5);
    expect(representation.segments.map((s) => s.number)).toEqual([
      5, 6, 7, 8, 9,
    ]);
    expect(representation.segments[4].time).toBe(8);
    expect(representation.segments[0].duration).toBe(2);
    expect(representation.segments[0].uri).toBe(
      "https://cdn.example.com/a/b/a/5.m4s"
    );
  });

  it("Period 时长缺失时明确报错", () => {
    expect(() =>
      parse(MPD.replace(' mediaPresentationDuration="PT10S"', ""))
    ).toThrow(/需要 Period 时长/);
  });
});

describe("$Time$ 与 presentationTimeOffset", () => {
  const MPD = `<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" presentationTimeOffset="10000"
        media="seg-$Time$.m4s" initialization="init.mp4">
        <SegmentTimeline>
          <S t="10000" d="2000" r="1"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v0" bandwidth="1000000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  it("$Time$ 用原始时间值，输出时间扣除 PTO", () => {
    const representation =
      parse(MPD).periods[0].adaptations[0].representations[0];

    expect(representation.segments.map((s) => s.uri)).toEqual([
      "https://cdn.example.com/a/b/seg-10000.m4s",
      "https://cdn.example.com/a/b/seg-12000.m4s",
    ]);
    expect(representation.segments.map((s) => s.time)).toEqual([0, 2]);
  });
});

describe("r = -1 的展开", () => {
  it("重复到下一个 S@t", () => {
    const manifest = parse(`<MPD mediaPresentationDuration="PT6S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" media="s-$Number$.m4s">
        <SegmentTimeline>
          <S t="0" d="2000" r="-1"/>
          <S t="4000" d="2000"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`);

    const segments =
      manifest.periods[0].adaptations[0].representations[0].segments;

    expect(segments).toHaveLength(3);
    expect(segments.map((s) => s.number)).toEqual([1, 2, 3]);
  });

  it("重复到 Period 末尾", () => {
    const manifest = parse(`<MPD mediaPresentationDuration="PT6S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" media="s-$Number$.m4s">
        <SegmentTimeline>
          <S t="0" d="2000" r="-1"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`);

    const segments =
      manifest.periods[0].adaptations[0].representations[0].segments;

    expect(segments).toHaveLength(3);
  });

  it("无 Period 时长且 r=-1 时报错", () => {
    expect(() =>
      parse(`<MPD>
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" media="s-$Number$.m4s">
        <SegmentTimeline>
          <S t="0" d="2000" r="-1"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`)
    ).toThrow(/r=-1 需要 Period 时长/);
  });
});

describe("BaseURL 四级继承", () => {
  it("MPD / Period / AdaptationSet / Representation 逐级拼接", () => {
    const manifest = parse(`<MPD mediaPresentationDuration="PT2S">
  <BaseURL>https://cdn2.example.com/root/</BaseURL>
  <Period>
    <BaseURL>p1/</BaseURL>
    <AdaptationSet mimeType="video/mp4">
      <BaseURL>video/</BaseURL>
      <SegmentTemplate timescale="1000" duration="2000"
        media="s-$Number$.m4s" initialization="init.mp4"/>
      <Representation id="v0" bandwidth="1000">
        <BaseURL>720p/</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`);

    const representation =
      manifest.periods[0].adaptations[0].representations[0];

    expect(representation.baseUrl).toBe(
      "https://cdn2.example.com/root/p1/video/720p/"
    );
    expect(representation.init?.uri).toBe(
      "https://cdn2.example.com/root/p1/video/720p/init.mp4"
    );
    expect(representation.segments[0].uri).toBe(
      "https://cdn2.example.com/root/p1/video/720p/s-1.m4s"
    );
  });
});

describe("SegmentList", () => {
  const MPD = `<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v0" bandwidth="1000">
        <SegmentList timescale="1000" duration="2000">
          <Initialization sourceURL="init.mp4" range="0-799"/>
          <SegmentURL media="s1.m4s" mediaRange="800-1799"/>
          <SegmentURL media="s2.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  it("解析分片与字节范围", () => {
    const representation =
      parse(MPD).periods[0].adaptations[0].representations[0];

    expect(representation.init).toEqual({
      uri: "https://cdn.example.com/a/b/init.mp4",
      byteRange: { start: 0, end: 799 },
    });
    expect(representation.segments).toHaveLength(2);
    expect(representation.segments[0].byteRange).toEqual({
      start: 800,
      end: 1799,
    });
    expect(representation.segments[0].duration).toBe(2);
    expect(representation.segments[1].byteRange).toBeUndefined();
  });

  it("SegmentList 缺少 duration 时用 Period 时长均分", () => {
    const representation =
      parse(
        MPD.replace(' timescale="1000" duration="2000"', ' timescale="1000"')
      ).periods[0].adaptations[0].representations[0];

    expect(representation.segments).toHaveLength(2);
    expect(representation.segments[0].duration).toBe(2);
  });
});

describe("SegmentBase", () => {
  const init = '<Initialization range="0-99"/>';
  const segmentBase = `<SegmentBase indexRange="100-199">${init}</SegmentBase>`;

  function representations(rep: string, adaptation = "", period = "") {
    return parse(`<MPD>
      <BaseURL>media/</BaseURL>
      <Period>
        <BaseURL>p1/</BaseURL>
        ${period}
        <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
          <BaseURL>audio/</BaseURL>
          ${adaptation}
          <Representation id="a0" bandwidth="128000">
            <BaseURL>track.mp4?token=1</BaseURL>
            ${rep}
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`).periods[0].adaptations[0].representations;
  }

  it("保留同一轨道资源的索引和初始化范围，不展开分片", () => {
    const [rep] = representations(segmentBase);
    const uri = "https://cdn.example.com/a/b/media/p1/audio/track.mp4?token=1";
    expect(rep).toMatchObject({
      mimeType: "audio/mp4",
      codecs: "mp4a.40.2",
      baseUrl: uri,
      segmentBase: {
        uri,
        indexRange: { start: 100, end: 199 },
        initializationRange: { start: 0, end: 99 },
      },
      init: { uri, byteRange: { start: 0, end: 99 } },
      segments: [],
    });
  });

  it("按 Period、AdaptationSet、Representation 继承，并允许显式同资源 sourceURL", () => {
    const [rep] = representations(
      '<SegmentBase><Initialization sourceURL="./track.mp4?token=1" range="0-49"/></SegmentBase>',
      '<SegmentBase indexRange="200-299"/>',
      segmentBase,
    );
    expect(rep.segmentBase?.indexRange).toEqual({ start: 200, end: 299 });
    expect(rep.segmentBase?.initializationRange).toEqual({ start: 0, end: 49 });
    expect(representations("", '<SegmentBase indexRange="200-299"/>', segmentBase)[0]
      .segmentBase?.initializationRange).toEqual({ start: 0, end: 99 });
    expect(representations("", "", segmentBase)[0].segmentBase?.indexRange)
      .toEqual({ start: 100, end: 199 });
  });

  it.each([
    [`<SegmentBase>${init}</SegmentBase>`, /缺少 indexRange/],
    ['<SegmentBase indexRange="100-199"/>', /缺少 Initialization@range/],
    [segmentBase.replace("100-199", "199-100"), /无效的 SegmentBase@indexRange/],
    [segmentBase.replace("100-199", "100-9007199254740992"), /无效的 SegmentBase@indexRange/],
    [segmentBase.replace("0-99", ""), /无效的 Initialization@range/],
    [segmentBase.replace("<Initialization", '<Initialization sourceURL="track.mp4?token=2"'), /同一资源/],
    [segmentBase.replace(init, `${init}<RepresentationIndex sourceURL="index.mp4"/>`), /不支持 RepresentationIndex/],
  ])("拒绝无效或不支持的寻址：%s", (xml, error) => {
    expect(() => representations(xml)).toThrow(error);
  });

  it("拒绝同级和跨级寻址冲突", () => {
    expect(() => representations(`${segmentBase}<SegmentTemplate/>`)).toThrow(/寻址冲突/);
    expect(() => representations(segmentBase, "<SegmentTemplate/>")).toThrow(/寻址冲突/);
    expect(() => representations("<SegmentList/>", "", segmentBase)).toThrow(/寻址冲突/);
    expect(() => representations(segmentBase, "", "<SegmentList/>")).toThrow(/寻址冲突/);
  });
});

describe("ContentProtection", () => {
  it("记录 cenc 默认 KID 并识别 DRM 体系", () => {
    const manifest = parse(`<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"
        value="cenc"
        cenc:default_KID="00010203-0405-0607-0809-0a0b0c0d0e0f"/>
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <SegmentTemplate timescale="1000" duration="2000" media="s-$Number$.m4s"/>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`);

    const protection =
      manifest.periods[0].adaptations[0].representations[0]
        .contentProtection;

    expect(protection).toHaveLength(2);
    expect(protection[0].value).toBe("cenc");
    expect(protection[0].defaultKid).toBe(
      "00010203-0405-0607-0809-0a0b0c0d0e0f"
    );
    expect(protection[0].drm).toBe(false);
    expect(protection[1].drm).toBe(true);
  });

  it("明文轨道返回空数组", () => {
    const manifest = parse(`<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" media="s-$Number$.m4s"/>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`);

    expect(
      manifest.periods[0].adaptations[0].representations[0]
        .contentProtection
    ).toEqual([]);
  });
});

describe("明确拒绝的场景", () => {
  const period = `<Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" media="s-$Number$.m4s"/>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`;

  it("动态 MPD", () => {
    expect(() =>
      parse(`<MPD type="dynamic">${period}</MPD>`)
    ).toThrow(/动态 MPD/);
  });

  it("多 Period", () => {
    expect(() =>
      parse(`<MPD mediaPresentationDuration="PT4S">${period}${period}</MPD>`)
    ).toThrow(/多 Period/);
  });

  it("WebM 容器", () => {
    expect(() =>
      parse(`<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/webm">
      <SegmentTemplate timescale="1000" duration="2000" media="s-$Number$.m4s"/>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`)
    ).toThrow(/WebM/);
  });

  it("Representation 没有分片信息", () => {
    expect(() =>
      parse(`<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`)
    ).toThrow(/没有 SegmentTemplate/);
  });

  it("未知模板变量", () => {
    expect(() =>
      parse(`<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" media="s-$SubNumber$.m4s"/>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`)
    ).toThrow(/不支持的模板变量/);
  });

  it("Representation 缺少 @id", () => {
    expect(() =>
      parse(`<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" media="s-$Number$.m4s"/>
      <Representation bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`)
    ).toThrow(/缺少 @id/);
  });

  it("XML 标签不匹配", () => {
    expect(() =>
      parse(`<MPD><Period></MPD></Period>`)
    ).toThrow(DashParseError);
  });

  it("根元素不是 MPD", () => {
    expect(() => parse(`<Manifest/>`)).toThrow(/根元素必须是 MPD/);
  });

  it("空内容", () => {
    expect(() => parse("   ")).toThrow(/内容为空/);
  });
});

describe("SegmentTemplate 属性继承", () => {
  it("AdaptationSet 声明 media，Representation 只覆盖 timescale", () => {
    const manifest = parse(`<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate media="v/$RepresentationID$-$Number$.m4s"
        initialization="v/init.mp4" timescale="1000" duration="2000"
        startNumber="7"/>
      <Representation id="v0" bandwidth="1000">
        <SegmentTemplate timescale="1000" duration="1000"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`);

    const representation =
      manifest.periods[0].adaptations[0].representations[0];

    expect(representation.segments).toHaveLength(4);
    expect(representation.segments[0].number).toBe(7);
    expect(representation.segments[0].uri).toBe(
      "https://cdn.example.com/a/b/v/v0-7.m4s"
    );
    expect(representation.init?.uri).toBe(
      "https://cdn.example.com/a/b/v/init.mp4"
    );
  });
});

/**
 * 真实打包器输出（ffmpeg 9.0.2，`-f dash -use_template 1 -use_timeline 0`）。
 *
 * 与手写样例的差别：SegmentTemplate 挂在 Representation 上、无 BaseURL、
 * timescale 为 1e6、contentType 在 AdaptationSet 上。留作兼容性回归。
 */
describe("真实 ffmpeg DASH 输出", () => {
  const MPD = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
	xmlns="urn:mpeg:dash:schema:mpd:2011"
	xmlns:xlink="http://www.w3.org/1999/xlink"
	xsi:schemaLocation="urn:mpeg:DASH:schema:MPD:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"
	profiles="urn:mpeg:dash:profile:isoff-live:2011"
	type="static"
	mediaPresentationDuration="PT6.0S"
	maxSegmentDuration="PT2.0S"
	minBufferTime="PT4.0S">
	<ProgramInformation>
	</ProgramInformation>
	<ServiceDescription id="0">
	</ServiceDescription>
	<Period id="0" start="PT0.0S">
		<AdaptationSet id="0" contentType="video" startWithSAP="1" segmentAlignment="true" bitstreamSwitching="true" frameRate="25/1" maxWidth="320" maxHeight="180" par="16:9">
			<Representation id="0" mimeType="video/mp4" codecs="avc1.64000c" bandwidth="243484" width="320" height="180" sar="1:1">
				<SegmentTemplate timescale="1000000" duration="2000000" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
				</SegmentTemplate>
			</Representation>
		</AdaptationSet>
		<AdaptationSet id="1" contentType="audio" startWithSAP="1" segmentAlignment="true" bitstreamSwitching="true">
			<Representation id="1" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="64000" audioSamplingRate="48000">
				<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="1" />
				<SegmentTemplate timescale="1000000" duration="2000000" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
				</SegmentTemplate>
			</Representation>
		</AdaptationSet>
	</Period>
</MPD>`;

  it("解析出视频 / 音频两条轨道，各 3 个 2s 分片", () => {
    const manifest = parse(MPD);

    expect(manifest.periods).toHaveLength(1);
    expect(manifest.periods[0].adaptations).toHaveLength(2);

    const [video, audio] = manifest.periods[0].adaptations;

    expect(video.contentType).toBe("video");
    expect(video.frameRate).toBe(25);
    expect(audio.contentType).toBe("audio");

    expect(video.representations[0].segments).toHaveLength(3);
    expect(audio.representations[0].segments).toHaveLength(3);

    expect(video.representations[0].segments[2].uri).toBe(
      "https://cdn.example.com/a/b/chunk-stream0-00003.m4s"
    );
    expect(audio.representations[0].init?.uri).toBe(
      "https://cdn.example.com/a/b/init-stream1.m4s"
    );
    expect(video.representations[0].segments[1].time).toBe(2);
  });
});
