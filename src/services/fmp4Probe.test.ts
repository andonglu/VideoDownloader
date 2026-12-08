import { describe, expect, it } from "vitest";
import { audioMoov, box, concatBytes, ftyp, sidx, sampleEntry, trak, videoMoov } from "./fmp4Fixtures";
import { locateSegmentBase, probeFmp4Prefix, totalFromContentRange } from "./fmp4Probe";

describe("probeFmp4Prefix", () => {
  it("识别视频轨、avcC 编码串与 sidx 时长", () => {
    const probe = probeFmp4Prefix(concatBytes([ftyp(), box("free"), videoMoov(), sidx([{ size: 1000, duration: 4000 }, { size: 2000, duration: 4000 }])]));
    expect(probe.ftypBrand).toBe("iso6");
    expect(probe.fragmented).toBe(true);
    expect(probe.encrypted).toBe(false);
    expect(probe.tracks).toHaveLength(1);
    expect(probe.tracks[0]).toMatchObject({ kind: "video", codec: "avc1", codecString: "avc1.4d401e", durationSeconds: 0 });
    expect(probe.sidx).toMatchObject({ version: 0, timescale: 1000, referenceCount: 2, durationSeconds: 8, complete: true });
  });

  it("识别音频轨", () => {
    const probe = probeFmp4Prefix(concatBytes([ftyp(), audioMoov(), sidx([{ size: 500, duration: 8000 }])]));
    expect(probe.tracks[0]).toMatchObject({ kind: "audio", codec: "mp4a", codecString: null });
    expect(probe.sidx?.durationSeconds).toBe(8);
  });

  it("stbl 内出现 sinf 即判加密", () => {
    const encrypted = box("moov", box("mvex"), trak("vide", sampleEntry("encv"), [box("sinf")]));
    expect(probeFmp4Prefix(concatBytes([ftyp(), encrypted, sidx([{ size: 10, duration: 10 }])])).encrypted).toBe(true);
  });

  it("sidx 超出前缀时保留 box 位置但引用表不完整", () => {
    const head = concatBytes([ftyp(), videoMoov()]);
    const whole = concatBytes([head, sidx([{ size: 10, duration: 10 }, { size: 20, duration: 20 }])]);
    const probe = probeFmp4Prefix(whole.slice(0, head.length + 40));
    expect(probe.sidx).toMatchObject({ boxStart: head.length, boxSize: whole.length - head.length, referenceCount: 2, complete: false });
    expect(probe.sidx?.references.length).toBe(0);
    const located = locateSegmentBase(probe);
    expect(located.ok).toBe(true);
    if (located.ok) {
      expect(located.base.indexRange).toEqual({ start: head.length, end: whole.length - 1 });
      expect(located.base.durationSeconds).toBeUndefined();
    }
  });
});

describe("locateSegmentBase", () => {
  it("视频轨：初始化段为 sidx 之前的全部字节", () => {
    const head = concatBytes([ftyp(), box("free"), videoMoov()]);
    const sidxBox = sidx([{ size: 100, duration: 2000 }]);
    expect(locateSegmentBase(probeFmp4Prefix(concatBytes([head, sidxBox])))).toEqual({
      ok: true,
      base: {
        trackKind: "video",
        codec: "avc1",
        codecString: "avc1.4d401e",
        timescale: 1000,
        durationSeconds: 2,
        indexRange: { start: head.length, end: head.length + sidxBox.length - 1 },
        initializationRange: { start: 0, end: head.length - 1 },
      },
    });
  });

  it("moov 不完整、缺失或位于 sidx 之后时判不支持", () => {
    const whole = concatBytes([ftyp(), videoMoov(), sidx([{ size: 10, duration: 10 }])]);
    expect(locateSegmentBase(probeFmp4Prefix(whole.slice(0, 60))).ok).toBe(false);
    expect(locateSegmentBase(probeFmp4Prefix(concatBytes([ftyp(), sidx([{ size: 10, duration: 10 }])]))).ok).toBe(false);
    expect(locateSegmentBase(probeFmp4Prefix(concatBytes([ftyp(), box("moof"), videoMoov(), sidx([{ size: 10, duration: 10 }])]))).ok).toBe(false);
  });

  it("多条轨道或未知 handler 判不支持", () => {
    const twoTracks = box("moov", box("mvex"), trak("vide", sampleEntry("avc1")), trak("soun", sampleEntry("mp4a")));
    expect(locateSegmentBase(probeFmp4Prefix(concatBytes([ftyp(), twoTracks, sidx([{ size: 10, duration: 10 }])]))).ok).toBe(false);
    const unknown = box("moov", trak("text", sampleEntry("tx3g")));
    expect(locateSegmentBase(probeFmp4Prefix(concatBytes([ftyp(), unknown, sidx([{ size: 10, duration: 10 }])]))).ok).toBe(false);
  });

  it("加密轨道返回 encrypted", () => {
    const encrypted = box("moov", trak("soun", sampleEntry("enca")));
    expect(locateSegmentBase(probeFmp4Prefix(concatBytes([ftyp(), encrypted, sidx([{ size: 10, duration: 10 }])])))).toEqual({ ok: false, reason: "encrypted" });
  });
});

describe("totalFromContentRange", () => {
  it("解析总长度，未知总长返回 null", () => {
    expect(totalFromContentRange("bytes 0-65535/1234567")).toBe(1234567);
    expect(totalFromContentRange("bytes 100-199/*")).toBeNull();
    expect(totalFromContentRange(undefined)).toBeNull();
  });
});
