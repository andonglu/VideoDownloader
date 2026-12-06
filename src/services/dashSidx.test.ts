import { describe, expect, it, vi } from "vitest";
import { expandDashTrack, parseDashSidx } from "./dashSidx";
import type { DashTrackPlan } from "./dashPlan";
import { downloadSegments, fetchStrictByteRange } from "./hlsDownloader";

function fixture(version: 0 | 1, firstOffset = 0n) {
  const leading = 8;
  const table = leading + (version === 0 ? 32 : 40);
  const bytes = new ArrayBuffer(table + 24);
  const view = new DataView(bytes);
  view.setUint32(0, leading);
  view.setUint32(4, 0x66726565); // free
  view.setUint32(leading, bytes.byteLength - leading);
  view.setUint32(leading + 4, 0x73696478); // sidx
  view.setUint8(leading + 8, version);
  view.setUint32(leading + 16, 1000);
  if (version === 0) view.setUint32(leading + 24, Number(firstOffset));
  else view.setBigUint64(leading + 28, firstOffset);
  view.setUint16(table - 2, 2);
  view.setUint32(table, 10);
  view.setUint32(table + 4, 2000);
  view.setUint32(table + 12, 20);
  view.setUint32(table + 16, 500);
  return { bytes, view, table };
}

const init = { start: 0, end: 99 };
const indexRange = (bytes: ArrayBuffer) => ({ start: 100, end: 99 + bytes.byteLength });

describe("SegmentBase SIDX", () => {
  it.each([0, 1] as const)("读取 v%s、非零 first_offset，并以 sidx box 末尾为基准", (version) => {
    const { bytes } = fixture(version, 13n);
    const window = new ArrayBuffer(bytes.byteLength + 8);
    new Uint8Array(window).set(new Uint8Array(bytes));
    new DataView(window).setUint32(bytes.byteLength, 8);
    new DataView(window).setUint32(bytes.byteLength + 4, 0x66726565);
    const mediaStart = 100 + bytes.byteLength + 13;
    expect(parseDashSidx(window, indexRange(window), init, 500)).toEqual({
      ranges: [{ start: mediaStart, end: mediaStart + 9 }, { start: mediaStart + 10, end: mediaStart + 29 }],
      totalDuration: 2.5,
    });
  });

  it.each([
    ["层级", (view: DataView, table: number) => view.setUint32(table, 0x80000001)],
    ["截断", (view: DataView) => view.setUint32(8, 255)],
    ["越界", (view: DataView, table: number) => view.setUint32(table, 400)],
    ["零长", (view: DataView, table: number) => view.setUint32(table, 0)],
  ] as const)("拒绝%s引用或 box", (_, mutate) => {
    const { bytes, view, table } = fixture(0);
    mutate(view, table);
    expect(() => parseDashSidx(bytes, indexRange(bytes), init, 500)).toThrow(/SIDX/);
  });

  it("拒绝超安全整数偏移及与初始化段重叠", () => {
    const { bytes } = fixture(1, 2n ** 63n);
    expect(() => parseDashSidx(bytes, indexRange(bytes), init, Number.MAX_SAFE_INTEGER)).toThrow(/溢出/);
    const normal = fixture(0).bytes;
    expect(() => parseDashSidx(normal, indexRange(normal), { start: 164, end: 169 }, 500)).toThrow(/重叠/);
  });
});

const uri = "https://cdn.test/track.mp4";
const range = { start: 40, end: 43 };
const identity = { totalLength: 200, strongETag: '"stable"' };
const response = (status = 206, contentRange = "bytes 40-43/200", etag = '"stable"', bytes = 4) =>
  new Response(new Uint8Array(bytes), { status, headers: { "Content-Range": contentRange, ETag: etag } });

describe("SegmentBase 严格 Range", () => {
  it.each([
    [() => response(200), /HTTP 200/],
    [() => response(416), /HTTP 416/],
    [() => response(206, "bytes 41-44/200"), /Content-Range/],
    [() => response(206, "bytes 40-43/*"), /Content-Range/],
    [() => response(206, "bytes 40-43/201"), /总长度/],
    [() => response(206, undefined, 'W/"stable"'), /ETag/],
    [() => response(206, undefined, '"other"'), /ETag/],
    [() => response(206, undefined, undefined, 3), /正文长度/],
    [() => response(206, undefined, undefined, 5), /正文长度/],
  ] as const)("拒绝不可信响应 %#", async (create, error) => {
    const fetchImpl = vi.fn(async () => create());
    await expect(fetchStrictByteRange(uri, range, { fetchImpl, identity })).rejects.toThrow(error);
  });

  it("没有 Content-Length 时，逐块超过请求长度即取消响应流", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    const fetchImpl = vi.fn(async () => new Response(body, {
      status: 206, headers: { "Content-Range": "bytes 40-43/200" },
    }));
    await expect(fetchStrictByteRange(uri, range, { fetchImpl })).rejects.toThrow(/正文长度超出/);
    expect(cancel).toHaveBeenCalledOnce();
  });

  const bytes = fixture(0).bytes;
  const index = indexRange(bytes);
  const track: DashTrackPlan = {
    kind: "video", representationId: "video", segments: [], totalDuration: 0,
    segmentBase: { uri, indexRange: index, initializationRange: init },
  };

  it.each([401, 403])("索引 HTTP %i 保留状态且只请求一次", async (status) => {
    const fetchImpl = vi.fn(async () => new Response(null, { status }));
    await expect(expandDashTrack(track, new AbortController().signal, fetchImpl, 0))
      .rejects.toMatchObject({ httpStatus: status });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("索引临时 HTTP 503 后按原 Range 重试并解析", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(bytes, {
        status: 206, headers: { "Content-Range": `bytes ${index.start}-${index.end}/500` },
      }));
    const parsed = await expandDashTrack(track, new AbortController().signal, fetchImpl, 0);
    expect(parsed.segments).toHaveLength(2);
    expect(fetchImpl.mock.calls.map(([, options]) => new Headers(options?.headers).get("Range")))
      .toEqual([`bytes=${index.start}-${index.end}`, `bytes=${index.start}-${index.end}`]);
  });

  it.each([401, 403])("严格 Range 媒体段 HTTP %i 不重试", async (status) => {
    const fetchImpl = vi.fn(async () => response(status));
    const [result] = await downloadSegments([{ uri, range, strictRange: identity }], { fetchImpl, retryDelayMs: 0 });
    expect(result).toMatchObject({ outcome: "failed", httpStatus: status, retries: 0 });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("发送 Range 及 If-Match；索引只记录强 ETag", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response())
      .mockResolvedValueOnce(response(206, undefined, 'W/"stable"'));
    const [result] = await downloadSegments([{ uri, range, strictRange: identity }], { fetchImpl, maxRetries: 0 });
    expect(result).toMatchObject({ ok: true, bytes: 4 });
    expect(fetchImpl.mock.calls[0][1]?.headers).toEqual({ Range: "bytes=40-43", "If-Match": '"stable"' });
    expect((await fetchStrictByteRange(uri, range, { fetchImpl })).identity).toEqual({ totalLength: 200 });
  });
});
