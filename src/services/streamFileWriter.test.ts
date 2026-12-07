import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HlsStorageTask, StoredHlsSegment } from "../types/download";
import type { StoredLiveTask } from "../types/liveStorage";
import { identityKey } from "./hlsLiveSegments";
import { getSegment } from "./hlsStorage";
import { prepareLiveTs, prepareVodTs, writeStreamTs } from "./streamFileWriter";

// 不提供批量读取 API：若实现误用 getAll 路径，测试便会失败。
vi.mock("./hlsStorage", () => ({ getSegment: vi.fn() }));
const read = vi.mocked(getSegment);
const packetBytes = 188;
const playlistUrl = "https://example.com/live.m3u8";
const uri = (n: number) => `https://example.com/${n}.ts`;

function ts(packets = 1, tag = 0): Blob {
  const bytes = new Uint8Array(packets * packetBytes);
  for (let i = 0; i < bytes.length; i += packetBytes) {
    bytes[i] = 0x47;
    bytes[i + 1] = tag;
  }
  return new Blob([bytes]);
}

function vod(): HlsStorageTask {
  return {
    taskId: "vod", status: "completed", format: "ts", totalSegments: 2,
    completedSegments: 2, totalBytes: 2 * packetBytes, createdAt: 0, updatedAt: 0,
    plan: { segments: [{ uri: uri(0) }, { uri: uri(1) }] },
  };
}

function live(): StoredLiveTask {
  return {
    taskId: "live", sourceUrl: playlistUrl, playlistUrl, variantUri: null,
    status: "stopped", kind: "live", recording: { phase: "stopped", kind: "live", observations: 1 },
    video: {
      label: "视频", playlistUrl, trackKey: "", initType: "init", mediaType: "media",
      segments: 2, bytes: 2 * packetBytes,
      index: {
        version: 1, trackKey: "", updatedAt: 0,
        records: [9, 10].map((sequence) => ({
          identity: { playlistUrl, trackKey: "", discontinuitySequence: 0, mediaSequence: sequence },
          uri: uri(sequence), firstSeenAt: 0, fragment: { uri: uri(sequence) },
          segment: { sequence, uri: uri(sequence), title: "", duration: 1,
            discontinuity: false, discontinuitySequence: 0, gap: false },
        })),
      },
    },
    segments: 2, audioSegments: 0, bytes: 2 * packetBytes, lastMediaSequence: 9,
    refreshes: 1, retries: 0, hasAudio: false, startedAt: 0, updatedAt: 0,
  };
}

function stored(taskId: string, index: number | string, url: string, blob = ts()): StoredHlsSegment {
  return { taskId, index, uri: url, blob, size: blob.size, type: "media", downloadedAt: 0,
    identityKey: typeof index === "string" ? index : undefined };
}

function disk() {
  const chunks: ArrayBuffer[] = [];
  let closed = false;
  const write = vi.fn(async (chunk: ArrayBuffer) => { chunks.push(chunk); });
  const close = vi.fn(async () => { closed = true; });
  const abort = vi.fn(async (_reason: unknown) => {});
  const getFile = vi.fn(async () => {
    if (!closed) throw new Error("尚未关闭");
    return new File(chunks, "stage.ts");
  });
  const createWritable = vi.fn(async () => ({ write, close, abort }));
  const getFileHandle = vi.fn(async () => ({ createWritable, getFile }));
  const removeEntry = vi.fn();
  return {
    root: { getFileHandle, removeEntry } as unknown as FileSystemDirectoryHandle,
    chunks, write, close, abort, getFile, createWritable, getFileHandle, removeEntry,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => read.mockReset());

describe("streamFileWriter", () => {
  it("固定 VOD 计划，慢写时不读取下一块或下一片，按原字节输出", async () => {
    const record = vod();
    const max = 4 * 1024 * 1024;
    const big = ts(Math.floor(max / packetBytes) + 1, 1);
    const next = ts(1, 2);
    record.totalBytes = big.size + next.size;
    read.mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(stored("vod", 0, uri(0), big))
      .mockResolvedValueOnce(stored("vod", 1, uri(1), next));
    const source = await prepareVodTs(record);
    expect(source).toMatchObject({ expectedCount: 2, expectedBytes: big.size + next.size });
    expect(read.mock.calls).toEqual([["vod", "init", 0]]);
    record.plan!.segments.reverse();
    record.totalBytes = 1;
    const fs = disk();
    const entered = deferred();
    const resume = deferred();
    const slice = vi.spyOn(big, "slice");
    fs.write.mockImplementationOnce(async (chunk) => {
      entered.resolve();
      await resume.promise;
      fs.chunks.push(chunk);
    });
    const writing = writeStreamTs(fs.root, "saved-stage.ts", source, new AbortController().signal);
    await entered.promise;
    expect(slice).toHaveBeenCalledTimes(1);
    expect(read.mock.calls).toEqual([["vod", "init", 0], ["vod", "media", 0]]);
    expect(fs.close).not.toHaveBeenCalled();
    resume.resolve();
    const file = await writing;
    expect(fs.getFileHandle).toHaveBeenCalledWith("saved-stage.ts", { create: true });
    expect(fs.createWritable).toHaveBeenCalledWith({ keepExistingData: false });
    expect(fs.chunks.map((chunk) => chunk.byteLength)).toEqual([
      Math.floor(max / packetBytes) * packetBytes, packetBytes, packetBytes,
    ]);
    const expected = new Blob([big, next]);
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(await expected.arrayBuffer()))).toBe(true);
    expect(read).toHaveBeenLastCalledWith("vod", "media", 1);
    expect(fs.abort).not.toHaveBeenCalled();
  });

  it("按直播索引点读，保留 9→10 的顺序并固定身份和 URI", async () => {
    const record = live();
    const items = record.video.index.records;
    const keys = items.map((item) => identityKey(item.identity));
    read.mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(stored("live", keys[0], uri(9), ts(1, 9)))
      .mockResolvedValueOnce(stored("live", keys[1], uri(10), ts(1, 10)));
    const source = await prepareLiveTs(record);
    expect(read.mock.calls).toEqual([["live", "init", "init"]]);
    items[0].uri = uri(99);
    items[0].identity.mediaSequence = 99;
    items.reverse();
    const fs = disk();
    await writeStreamTs(fs.root, "stage.ts", source, new AbortController().signal);
    expect(read.mock.calls.slice(1)).toEqual(keys.map((key) => ["live", "media", key]));
    expect(fs.chunks.map((chunk) => new Uint8Array(chunk)[1])).toEqual([9, 10]);
  });

  it.each<[string, (record: HlsStorageTask) => void]>([
    ["未完成", (r) => { r.status = undefined; }],
    ["无固定计划", (r) => { r.plan = undefined; }],
    ["数量不符", (r) => { r.completedSegments--; }],
    ["计划有 init", (r) => { r.plan!.init = { uri: uri(3) }; }],
    ["独立音轨", (r) => { r.audio = { format: "ts", totalSegments: 2, completedSegments: 2, totalBytes: 376 }; }],
    ["fMP4", (r) => { r.format = "fmp4"; }],
    ["时间线断点", (r) => { r.plan!.hasTimelineBreaks = true; }],
  ])("拒绝 VOD：%s", async (_label, change) => {
    const record = vod();
    change(record);
    await expect(prepareVodTs(record)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it.each<[string, (record: StoredLiveTask) => void]>([
    ["尚未停止", (r) => { r.status = "recording"; }],
    ["乱序", (r) => { r.video.index.records.reverse(); }],
    ["跳号", (r) => { r.video.index.records[1].identity.mediaSequence++; }],
    ["GAP", (r) => { r.video.index.records[0].segment.gap = true; }],
    ["断点标记", (r) => { r.video.index.records[0].segment.discontinuity = true; }],
    ["断点序号", (r) => { r.video.index.records[1].identity.discontinuitySequence++; }],
    ["MAP", (r) => { r.video.index.records[0].segment.map = { uri: uri(5) }; }],
    ["独立音轨", (r) => { r.audio = r.video; }],
    ["进度数量不符", (r) => { r.video.segments--; }],
    ["进度字节数不符", (r) => { r.bytes++; }],
  ])("拒绝直播：%s", async (_label, change) => {
    const record = live();
    change(record);
    await expect(prepareLiveTs(record)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it("点读拒绝未在计划中标注的持久化初始化段", async () => {
    read.mockResolvedValue(stored("vod", 0, uri(3)));
    await expect(prepareVodTs(vod())).rejects.toThrow("初始化段");
    await expect(prepareLiveTs(live())).rejects.toThrow("初始化段");
    expect(read.mock.calls).toEqual([["vod", "init", 0], ["live", "init", "init"]]);
  });

  it.each<[string, () => StoredHlsSegment | undefined, string]>([
    ["缺片", () => undefined, "缺少 TS 分片"],
    ["URI 不符", () => stored("vod", 0, uri(1)), "与计划不符"],
    ["分片字节数不符", () => ({ ...stored("vod", 0, uri(0)), size: 1 }), "字节数不符"],
    ["未对齐", () => stored("vod", 0, uri(0), new Blob(["not TS"])), "188 字节对齐"],
    ["第二个包非 TS", () => stored("vod", 0, uri(0), new Blob([ts(), new Uint8Array(188)])), "同步字节无效"],
  ])("读取时拒绝 %s 并中止", async (_label, makePart, message) => {
    read.mockResolvedValueOnce(undefined).mockResolvedValueOnce(makePart());
    const fs = disk();
    await expect(writeStreamTs(fs.root, "stage.ts", await prepareVodTs(vod()), new AbortController().signal))
      .rejects.toThrow(message);
    expect(fs.abort).toHaveBeenCalledOnce();
    expect(fs.write).not.toHaveBeenCalled();
    expect(fs.close).not.toHaveBeenCalled();
    expect(fs.removeEntry).not.toHaveBeenCalled();
  });

  it("拒绝直播存储项的 identityKey 与索引不符", async () => {
    const record = live();
    const key = identityKey(record.video.index.records[0].identity);
    read.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ ...stored("live", key, uri(9)), identityKey: "other" });
    const fs = disk();
    await expect(writeStreamTs(fs.root, "stage.ts", await prepareLiveTs(record), new AbortController().signal))
      .rejects.toThrow("与计划不符");
    expect(fs.abort).toHaveBeenCalledOnce();
  });

  it.each([
    [1, 2, 2, "总数"], [1, 1, 2, "总字节数"], [2, 1, 2, "超出"], [2, 2, 1, "超出"],
  ] as const)("核对实际 %i 片、预期 %i 片和 %i 包的总量", async (actual, expectedCount, packets, message) => {
    const fs = disk();
    const parts = { async *[Symbol.asyncIterator]() { for (let i = 0; i < actual; i++) yield ts(); } };
    await expect(writeStreamTs(fs.root, "stage.ts", { parts, expectedCount, expectedBytes: packets * packetBytes },
      new AbortController().signal)).rejects.toThrow(message);
    expect(fs.abort).toHaveBeenCalledOnce();
    expect(fs.close).not.toHaveBeenCalled();
  });

  it("预先取消不创建；慢写期间取消则不再点读且中止，不删除 stage", async () => {
    read.mockResolvedValueOnce(undefined).mockResolvedValueOnce(stored("vod", 0, uri(0)));
    const source = await prepareVodTs(vod());
    const fs = disk();
    const controller = new AbortController();
    const entered = deferred();
    const resume = deferred();
    fs.write.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; });
    const writing = writeStreamTs(fs.root, "stage.ts", source, controller.signal);
    await entered.promise;
    controller.abort();
    resume.resolve();
    await expect(writing).rejects.toMatchObject({ name: "AbortError" });
    expect(read).toHaveBeenCalledTimes(2);
    expect(fs.abort).toHaveBeenCalledWith(controller.signal.reason);
    expect(fs.close).not.toHaveBeenCalled();
    expect(fs.removeEntry).not.toHaveBeenCalled();
    await expect(writeStreamTs(fs.root, "stage.ts", source, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(fs.getFileHandle).toHaveBeenCalledOnce();
  });

  it.each(["write", "close", "getFile"] as const)("%s 失败时保留原始错误并尝试 abort", async (phase) => {
    read.mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(stored("vod", 0, uri(0)))
      .mockResolvedValueOnce(stored("vod", 1, uri(1)));
    const fs = disk();
    const error = new Error(`${phase} failed`);
    fs[phase].mockRejectedValueOnce(error);
    fs.abort.mockRejectedValueOnce(new Error("abort failed"));
    await expect(writeStreamTs(fs.root, "stage.ts", await prepareVodTs(vod()), new AbortController().signal))
      .rejects.toBe(error);
    expect(fs.abort).toHaveBeenCalledWith(error);
    expect(fs.removeEntry).not.toHaveBeenCalled();
    if (phase === "write") expect(read).toHaveBeenCalledTimes(2);
  });

  it("拒绝关闭后大小不符的 File，删除仍由调用方负责", async () => {
    read.mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(stored("vod", 0, uri(0)))
      .mockResolvedValueOnce(stored("vod", 1, uri(1)));
    const fs = disk();
    fs.getFile.mockResolvedValueOnce(new File([], "stage.ts"));
    await expect(writeStreamTs(fs.root, "stage.ts", await prepareVodTs(vod()), new AbortController().signal))
      .rejects.toThrow("落盘字节数与计划不符");
    expect(fs.close).toHaveBeenCalledOnce();
    expect(fs.abort).toHaveBeenCalledOnce();
    expect(fs.removeEntry).not.toHaveBeenCalled();
  });
});
