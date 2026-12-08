import { describe, expect, it, vi } from "vitest";
import { box, concatBytes, ftyp, sampleEntry, sidx, trak, videoMoov } from "./fmp4Fixtures";
import { MSE_PROBE_BYTES, MseProbeError, probeMseTrack, type MseProbeOptions } from "./mseProbe";

interface RecordedRequest {
  range: string;
  credentials?: RequestCredentials;
}

type Responder = (start: number, end: number) => Response;

/** 模拟支持 Range 的服务器：默认按请求范围切片并以 206 返回，可替换响应制造错误 */
function rangeServer(resource: Uint8Array, requests: RecordedRequest[], respond?: Responder) {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("Range") ?? "";
    requests.push({ range, credentials: init?.credentials });
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) throw new Error(`缺少 Range：${range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (respond) return respond(start, end);
    return new Response(resource.slice(start, end + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${resource.length}`, "content-type": "video/mp4" },
    });
  }) as typeof fetch;
}

function harness(resource: Uint8Array, respond?: Responder) {
  const requests: RecordedRequest[] = [];
  const release = vi.fn(async () => {});
  const acquireRules = vi.fn(async () => release);
  const probe = (overrides: Partial<MseProbeOptions> = {}) =>
    probeMseTrack("https://cdn.example.com/video.m4s", {
      expectedTotal: resource.length,
      pageOrigin: "https://www.example.com",
      hostname: "cdn.example.com",
      fetchImpl: rangeServer(resource, requests, respond),
      acquireRules,
      ...overrides,
    });
  return { requests, release, acquireRules, probe };
}

/** ftyp + moov + sidx(2 段共 8 s) + 70,000 字节媒体；headLength 可用 free 填充到指定值 */
function buildResource(headLength?: number) {
  let head = concatBytes([ftyp(), videoMoov()]);
  if (headLength !== undefined) {
    head = concatBytes([head, box("free", new Uint8Array(headLength - head.length - 8))]);
  }
  // 媒体不小于前缀探测长度，与真实候选（≥ 1 MiB）一致
  const sidxBox = sidx([{ size: 34000, duration: 4000 }, { size: 36000, duration: 4000 }]);
  return { resource: concatBytes([head, sidxBox, new Uint8Array(70000)]), headLength: head.length, sidxBox };
}

async function failure(promise: Promise<unknown>): Promise<MseProbeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MseProbeError);
    return error as MseProbeError;
  }
  throw new Error("预期探测失败");
}

describe("probeMseTrack", () => {
  it("视频轨：一次前缀请求识别轨道、时长与范围，结束后释放规则", async () => {
    const { resource, headLength, sidxBox } = buildResource();
    const { requests, release, acquireRules, probe } = harness(resource);

    const result = await probe();

    expect(result.totalLength).toBe(resource.length);
    expect(result.base).toEqual({
      trackKind: "video",
      codec: "avc1",
      codecString: "avc1.4d401e",
      timescale: 1000,
      durationSeconds: 8,
      indexRange: { start: headLength, end: headLength + sidxBox.length - 1 },
      initializationRange: { start: 0, end: headLength - 1 },
    });
    expect(requests).toEqual([{ range: `bytes=0-${MSE_PROBE_BYTES - 1}`, credentials: "include" }]);
    expect(acquireRules).toHaveBeenCalledWith([{ hostname: "cdn.example.com", origin: "https://www.example.com" }]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("sidx 引用表超出前缀时按 box 长度补取一次算出时长", async () => {
    // 让 sidx 头落在前缀内、引用表落在前缀外
    const { resource, headLength, sidxBox } = buildResource(MSE_PROBE_BYTES - 20);
    const { requests, release, probe } = harness(resource);

    const result = await probe();

    expect(result.base.durationSeconds).toBe(8);
    expect(result.base.timescale).toBe(1000);
    expect(requests.map((request) => request.range)).toEqual([
      `bytes=0-${MSE_PROBE_BYTES - 1}`,
      `bytes=${headLength}-${headLength + sidxBox.length - 1}`,
    ]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("403 判定为鉴权失败并释放规则", async () => {
    const { resource } = buildResource();
    const { requests, release, probe } = harness(resource, () => new Response("", { status: 403 }));

    const error = await failure(probe());

    expect(error.reason).toBe("auth");
    expect(error.httpStatus).toBe(403);
    expect(requests).toHaveLength(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("服务器忽略 Range 返回 200 时判定为不支持范围读取", async () => {
    const { resource } = buildResource();
    const { probe } = harness(resource, () => new Response(resource.slice(), { status: 200 }));

    const error = await failure(probe());

    expect(error.reason).toBe("range");
    expect(error.httpStatus).toBe(200);
  });

  it("响应总长与嗅探不一致时判定为范围不符", async () => {
    const { resource } = buildResource();
    const { probe } = harness(resource);

    const error = await failure(probe({ expectedTotal: resource.length + 1 }));

    expect(error.reason).toBe("range");
  });

  it("加密轨道不发布，且不再补取 sidx", async () => {
    const head = concatBytes([ftyp(), box("moov", box("mvex"), trak("vide", sampleEntry("encv")))]);
    const resource = concatBytes([head, sidx([{ size: 70000, duration: 70000 }]), new Uint8Array(70000)]);
    const { requests, release, probe } = harness(resource);

    const error = await failure(probe());

    expect(error.reason).toBe("encrypted");
    expect(requests).toHaveLength(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("规则安装失败时直接抛出，且不发起请求", async () => {
    const { resource } = buildResource();
    const { requests, probe } = harness(resource);

    await expect(probe({ acquireRules: async () => { throw new Error("quota"); } })).rejects.toThrow("quota");

    expect(requests).toHaveLength(0);
  });
});
