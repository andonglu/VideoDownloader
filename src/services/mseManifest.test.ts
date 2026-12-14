import { describe, expect, it } from "vitest";
import { buildDashPlan } from "./dashPlan";
import { expandDashTrack } from "./dashSidx";
import { audioMoov, box, concatBytes, ftyp, sidx, u32, videoMoov } from "./fmp4Fixtures";
import { locateSegmentBase, probeFmp4Prefix } from "./fmp4Probe";
import { MSE_REPRESENTATION_ID, buildMseManifest } from "./mseManifest";

/** 模拟支持 Range 的服务器：按请求范围切片并以 206 返回 */
function rangeServer(resource: Uint8Array, requests: string[]) {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("Range") ?? "";
    requests.push(range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) throw new Error(`缺少 Range：${range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    return new Response(resource.slice(start, end + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${resource.length}`, "content-type": "video/mp4" },
    });
  }) as typeof fetch;
}

describe("buildMseManifest", () => {
  it("探测 → 合成 → 规划 → 按 sidx 展开，媒体范围跳过 sidx 后的填充字节", async () => {
    const head = concatBytes([ftyp(), box("free"), videoMoov()]);
    // sidx 之后、媒体之前的填充字节：first_offset 必须等于这段长度
    const padding = box("styp", u32(0), u32(0));
    const sidxBox = sidx([{ size: 300, duration: 4000 }, { size: 500, duration: 4000 }], 1000, padding.length);
    const media = new Uint8Array(800).fill(7);
    const resource = concatBytes([head, sidxBox, padding, media]);

    const located = locateSegmentBase(probeFmp4Prefix(resource));
    expect(located.ok).toBe(true);
    if (!located.ok) return;
    const manifest = buildMseManifest("https://cdn.example.com/video.m4s", located.base);
    expect(manifest.mediaPresentationDuration).toBe(8);
    expect(manifest.periods[0].adaptations[0]).toMatchObject({ contentType: "video", mimeType: "video/mp4", codecs: "avc1.4d401e" });

    const plan = buildDashPlan(manifest);
    expect(plan.audio).toBeUndefined();
    expect(plan.video).toMatchObject({
      representationId: MSE_REPRESENTATION_ID.video,
      init: { uri: "https://cdn.example.com/video.m4s", range: { start: 0, end: head.length - 1 } },
      segments: [],
    });

    const requests: string[] = [];
    const expanded = await expandDashTrack(plan.video!, new AbortController().signal, rangeServer(resource, requests));
    expect(requests).toEqual([`bytes=${head.length}-${head.length + sidxBox.length - 1}`]);
    const mediaStart = head.length + sidxBox.length + padding.length;
    expect(expanded.segments.map((segment) => segment.range)).toEqual([
      { start: mediaStart, end: mediaStart + 299 },
      { start: mediaStart + 300, end: mediaStart + 799 },
    ]);
    expect(expanded.totalDuration).toBe(8);
    expect(expanded.rangeIdentity?.totalLength).toBe(resource.length);
  });

  it("音频轨合成 audio/mp4 清单，可直接生成纯音频计划", () => {
    const located = locateSegmentBase(probeFmp4Prefix(concatBytes([ftyp(), audioMoov(), sidx([{ size: 100, duration: 3000 }])])));
    expect(located.ok).toBe(true);
    if (!located.ok) return;
    const plan = buildDashPlan(buildMseManifest("https://cdn.example.com/audio.m4s", located.base));
    expect(plan.video).toBeUndefined();
    expect(plan.audio).toMatchObject({
      representationId: MSE_REPRESENTATION_ID.audio,
      init: { range: { start: 0, end: ftyp().length + audioMoov().length - 1 } },
    });
    expect(plan.audio?.segmentBase).toBeDefined();
  });

  it("audioOnly 只保留音频轨，不会走双轨复用", () => {
    const located = locateSegmentBase(probeFmp4Prefix(concatBytes([ftyp(), audioMoov(), sidx([{ size: 100, duration: 3000 }])])));
    expect(located.ok).toBe(true);
    if (!located.ok) return;
    const manifest = buildMseManifest("https://cdn.example.com/audio.m4s", located.base);
    // MSE 任务把轨道 id 放在视频参数位，仅音频模式下也不再依赖它
    const plan = buildDashPlan(manifest, MSE_REPRESENTATION_ID.audio, null, { audioOnly: true });
    expect(plan.video).toBeUndefined();
    expect(plan.audio).toMatchObject({
      representationId: MSE_REPRESENTATION_ID.audio,
      kind: "audio",
    });
    expect(plan.audio?.segmentBase).toBeDefined();
  });

  it("audioOnly 遇到纯视频 MSE 分片时明确拒绝，不放宽探测规则", () => {
    const located = locateSegmentBase(probeFmp4Prefix(concatBytes([ftyp(), videoMoov(), sidx([{ size: 100, duration: 3000 }])])));
    expect(located.ok).toBe(true);
    if (!located.ok) return;
    const manifest = buildMseManifest("https://cdn.example.com/video.m4s", located.base);

    expect(() =>
      buildDashPlan(manifest, MSE_REPRESENTATION_ID.video, null, { audioOnly: true })
    ).toThrow(/没有音频轨/);
  });
});
