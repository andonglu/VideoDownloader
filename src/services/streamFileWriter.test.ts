import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HlsStorageTask, StoredHlsSegment } from "../types/download";
import type { StoredLiveTask } from "../types/liveStorage";
import type { StoredDashTask } from "../types/dashStorage";
import { identityKey } from "./hlsLiveSegments";
import { getSegment, getSegments } from "./hlsStorage";
import {
  prepareDashFmp4, prepareDashRemux, prepareLiveTs, prepareLiveVolumeFmp4, prepareLiveVolumeTs,
  prepareVodFmp4, prepareVodRemux, prepareVodTs,
  writeStreamFmp4, writeStreamTs, type StreamFmp4Part,
} from "./streamFileWriter";
import type { StoredLiveVolume } from "./liveVolumes";
import { remuxFmp4 } from "./mp4Remux";

// 不提供批量读取 API：若实现误用 getAll 路径，测试便会失败。
vi.mock("./hlsStorage", () => ({ getSegment: vi.fn(), getSegments: vi.fn() }));
const read = vi.mocked(getSegment);
const readAll = vi.mocked(getSegments);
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

beforeEach(() => {
  read.mockReset();
  readAll.mockReset();
});

function box(type: string, payload = 8): Blob {
  const bytes = new Uint8Array(8 + payload);
  new DataView(bytes.buffer).setUint32(0, bytes.length);
  for (let i = 0; i < 4; i++) bytes[4 + i] = type.charCodeAt(i);
  return new Blob([bytes]);
}

function fmp4Init(): Blob {
  return new Blob([box("ftyp"), box("moov")]);
}

function fmp4Segment(tag = 0): Blob {
  return new Blob([box("moof", 16), new Uint8Array([tag])]);
}

function fmp4Vod(): HlsStorageTask {
  return {
    taskId: "fmp4", status: "completed", format: "fmp4", totalSegments: 2,
    completedSegments: 2, totalBytes: 0, createdAt: 0, updatedAt: 0,
    plan: { init: { uri: "init.mp4" }, segments: [{ uri: "0.m4s" }, { uri: "1.m4s" }] },
  };
}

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

describe("fMP4 流式保存", () => {
  function segment(taskId: string, type: "init" | "media", index: number, blob: Blob, url = `${index}.m4s`): StoredHlsSegment {
    return { taskId, type, index, uri: url, blob, size: blob.size, downloadedAt: 0 };
  }

  it("HLS fMP4 按 init + 分片顺序写入，不做 188 字节对齐", async () => {
    const record = fmp4Vod();
    const init = fmp4Init();
    const parts = [fmp4Segment(1), fmp4Segment(2)];
    record.totalBytes = init.size + parts.reduce((sum, part) => sum + part.size, 0);
    read.mockResolvedValueOnce(segment("fmp4", "init", 0, init, "init.mp4"))
      .mockResolvedValueOnce(segment("fmp4", "media", 0, parts[0], "0.m4s"))
      .mockResolvedValueOnce(segment("fmp4", "media", 1, parts[1], "1.m4s"));
    const source = await prepareVodFmp4(record);
    expect(source).toMatchObject({ expectedCount: 2, expectedBytes: record.totalBytes });
    const fs = disk();
    const file = await writeStreamFmp4(fs.root, "stage.mp4", source, new AbortController().signal);
    expect(file.size).toBe(record.totalBytes);
    const expected = new Blob([init, ...parts]);
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(await expected.arrayBuffer()))).toBe(true);
    expect(fs.abort).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<HlsStorageTask>]>([
    ["独立音轨", async () => { const r = fmp4Vod(); r.audio = { format: "fmp4", totalSegments: 2, completedSegments: 2, totalBytes: 10 }; return r; }],
    ["缺 init", async () => { const r = fmp4Vod(); r.plan!.init = undefined; return r; }],
    ["TS 源", async () => { const r = fmp4Vod(); r.format = "ts"; return r; }],
  ])("拒绝 HLS %s", async (_label, make) => {
    await expect(prepareVodFmp4(await make())).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it("拒绝初始化段或媒体分片签名无效", async () => {
    const record = fmp4Vod();
    const init = fmp4Init();
    const part = fmp4Segment();
    record.totalBytes = init.size + part.size;
    read.mockResolvedValueOnce(segment("fmp4", "init", 0, new Blob([box("free")]), "init.mp4"))
      .mockResolvedValueOnce(segment("fmp4", "media", 0, part, "0.m4s"))
      .mockResolvedValueOnce(segment("fmp4", "media", 1, part, "1.m4s"));
    const fs = disk();
    await expect(writeStreamFmp4(fs.root, "stage.mp4", await prepareVodFmp4(record), new AbortController().signal))
      .rejects.toThrow("初始化段容器签名无效");
    expect(fs.abort).toHaveBeenCalledOnce();

    read.mockReset();
    read.mockResolvedValueOnce(segment("fmp4", "init", 0, init, "init.mp4"))
      .mockResolvedValueOnce(segment("fmp4", "media", 0, new Blob([box("free")]), "0.m4s"))
      .mockResolvedValueOnce(segment("fmp4", "media", 1, part, "1.m4s"));
    const fs2 = disk();
    await expect(writeStreamFmp4(fs2.root, "stage.mp4", await prepareVodFmp4(record), new AbortController().signal))
      .rejects.toThrow("fMP4 分片容器签名无效");
    expect(fs2.abort).toHaveBeenCalledOnce();
  });

  it("分片总数与总字节数不符时中止", async () => {
    const record = fmp4Vod();
    const init = fmp4Init();
    const part = fmp4Segment();
    record.totalBytes = init.size + part.size * 2;
    read.mockResolvedValueOnce(segment("fmp4", "init", 0, init, "init.mp4"))
      .mockResolvedValueOnce(segment("fmp4", "media", 0, part, "0.m4s"))
      .mockResolvedValueOnce(segment("fmp4", "media", 1, part, "1.m4s"));
    const source = await prepareVodFmp4(record);
    const fs = disk();
    const wrong = { ...source, expectedCount: 1 };
    await expect(writeStreamFmp4(fs.root, "stage.mp4", wrong, new AbortController().signal))
      .rejects.toThrow("超出计划");
    expect(fs.abort).toHaveBeenCalledOnce();
  });

  it("DASH 单轨从 IDB 读取 init 与连续分片", async () => {
    const init = fmp4Init();
    const parts = [fmp4Segment(3), fmp4Segment(4)];
    const record = {
      taskId: "dash-1", id: "dash-1", tabId: 1, sourceUrl: "https://example.com/m.mpd",
      status: "completed", video: { total: 2, completed: 2, failed: 0, bytes: init.size + parts[0].size + parts[1].size },
      retries: 0, startedAt: 0, updatedAt: 0,
    } as StoredDashTask;
    readAll.mockResolvedValueOnce([
      segment("dash-1", "init", 0, init),
      segment("dash-1", "media", 0, parts[0]),
      segment("dash-1", "media", 1, parts[1]),
    ]);
    const source = await prepareDashFmp4(record);
    const fs = disk();
    const file = await writeStreamFmp4(fs.root, "stage.mp4", source, new AbortController().signal);
    expect(file.size).toBe(record.video.bytes);
    expect(readAll).toHaveBeenCalledWith("dash-1");
  });

  it("拒绝 DASH 双轨或分片字节数与记录不符", async () => {
    const dual = {
      taskId: "dash-dual", id: "dash-dual", tabId: 1, sourceUrl: "m.mpd", status: "completed",
      video: { total: 1, completed: 1, failed: 0, bytes: 10 },
      audio: { total: 1, completed: 1, failed: 0, bytes: 10 }, retries: 0, startedAt: 0, updatedAt: 0,
    } as StoredDashTask;
    await expect(prepareDashFmp4(dual)).rejects.toThrow("单轨");
    expect(readAll).not.toHaveBeenCalled();
  });
});

describe("fMP4 双轨流式复用（阶段 2）", () => {
  function u32(value: number): Uint8Array {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, value);
    return out;
  }
  const text = (value: string) => new TextEncoder().encode(value);
  function cat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
  }
  function bmff(type: string, payload: Uint8Array): Uint8Array {
    return cat([u32(8 + payload.length), text(type), payload]);
  }
  /** 合成初始化段：单轨 fMP4（mvhd.timescale、trak/tkhd、mvex/trex） */
  function trackInit(trackId: number, marker: string, timescale: number): Uint8Array {
    const mvhd = new Uint8Array(100); mvhd.set(u32(timescale), 12); mvhd.set(u32(trackId + 1), 96);
    const tkhd = new Uint8Array(84); tkhd.set(u32(trackId), 12);
    const trex = new Uint8Array(24); trex.set(u32(trackId), 4);
    return cat([
      bmff("ftyp", cat([text("iso5"), u32(512)])),
      bmff("moov", cat([
        bmff("mvhd", mvhd),
        bmff("trak", cat([bmff("tkhd", tkhd), bmff("mdia", text(marker))])),
        bmff("mvex", bmff("trex", trex)),
      ])),
    ]);
  }
  /** 合成媒体分片：moof(mfhd + traf(tfhd + trun)) + mdat */
  function trackMedia(trackId: number, tag: string): Uint8Array {
    const tfhd = new Uint8Array(8); tfhd.set(u32(trackId), 4);
    return cat([
      bmff("moof", cat([
        bmff("mfhd", cat([u32(0), u32(1)])),
        bmff("traf", cat([bmff("tfhd", tfhd), bmff("trun", text("run"))])),
      ])),
      bmff("mdat", text(tag)),
    ]);
  }
  function seg(taskId: string, type: StoredHlsSegment["type"], index: number, data: Uint8Array, url = `${index}.m4s`): StoredHlsSegment {
    const blob = new Blob([new Uint8Array(data)]);
    return { taskId, type, index, uri: url, blob, size: blob.size, downloadedAt: 0 };
  }
  const videoInit = trackInit(1, "video", 1000);
  const audioInit = trackInit(1, "audio", 48000);
  const v0 = trackMedia(1, "v0");
  const a0 = trackMedia(1, "a0");
  const a1 = trackMedia(1, "a1");
  const dualVod = (): HlsStorageTask => {
    const record = fmp4Vod();
    record.plan!.segments = [{ uri: "v0.m4s" }];
    record.totalSegments = 1; record.completedSegments = 1;
    record.audio = {
      format: "fmp4", totalSegments: 2, completedSegments: 2, totalBytes: 0,
      plan: { init: { uri: "ainit.mp4" }, segments: [{ uri: "a0.m4s" }, { uri: "a1.m4s" }] },
    };
    return record;
  };

  /** 配置 IDB 读取：两轨初始化段按 key 读取，媒体分片乱序混放 */
  function mockDual(taskId = "fmp4") {
    read.mockResolvedValueOnce(seg(taskId, "init", 0, videoInit, taskId === "fmp4" ? "init.mp4" : undefined))
      .mockResolvedValueOnce(seg(taskId, "audio-init", 0, audioInit, taskId === "fmp4" ? "ainit.mp4" : undefined));
    readAll.mockResolvedValueOnce([
      seg(taskId, "audio", 1, a1, "a1.m4s"),
      seg(taskId, "media", 0, v0, "v0.m4s"),
      seg(taskId, "audio", 0, a0, "a0.m4s"),
    ]);
  }

  it("HLS 双 fMP4 轨：重组头部后逐片写入，产物与全量 remuxFmp4 逐字节一致", async () => {
    mockDual();
    const source = await prepareVodRemux(dualVod());
    const expected = remuxFmp4(cat([videoInit, v0]), cat([audioInit, a0, a1]));
    expect(source.expectedCount).toBe(3);
    // 预期字节数 = 重组头部 + 各分片；头部因并入音轨 trak 而大于视频初始化段
    expect(source.expectedBytes).toBe(expected.length);
    expect(source.expectedBytes - v0.length - a0.length - a1.length).toBeGreaterThan(videoInit.length);

    const fs = disk();
    const file = await writeStreamFmp4(fs.root, "stage.mp4", source, new AbortController().signal);
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(expected))).toBe(true);
    expect(file.size).toBe(source.expectedBytes);
    expect(fs.abort).not.toHaveBeenCalled();
  });

  it("音轨分片被改写为顺延的 track_ID，视频分片原样保留", async () => {
    mockDual();
    const source = await prepareVodRemux(dualVod());
    const written: Uint8Array[] = [];
    for await (const part of source.parts) {
      written.push(...(Array.isArray(part) ? part : [part as Uint8Array]));
    }
    const joined = cat(written);
    expect(joined.length).toBe(v0.length + a0.length + a1.length);
    expect(Buffer.from(joined.subarray(0, v0.length)).equals(Buffer.from(v0))).toBe(true);
    expect(Buffer.from(joined.subarray(v0.length, v0.length + a0.length)).equals(Buffer.from(a0))).toBe(false);
    // moof 头(8) + mfhd(16) + traf 头(8) + tfhd 头(8) + version/flags(4) → track_ID
    expect(joined[v0.length + 44]).toBe(0);
    expect(joined[v0.length + 47]).toBe(2);
  });

  it.each<[string, (record: HlsStorageTask) => void]>([
    ["TS 音轨", (record) => { record.audio!.format = "ts"; }],
    ["音轨缺 init", (record) => { record.audio!.plan!.init = undefined; }],
    ["音轨时间线断点", (record) => { record.audio!.plan!.hasTimelineBreaks = true; }],
    ["音轨未下载完成", (record) => { record.audio!.completedSegments = 1; }],
    ["视频未下载完成", (record) => { record.completedSegments = 0; }],
  ])("拒绝 HLS %s", async (_label, mutate) => {
    const record = dualVod();
    mutate(record);
    await expect(prepareVodRemux(record)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(readAll).not.toHaveBeenCalled();
  });

  it("音轨初始化段缺失或地址不符时拒绝", async () => {
    read.mockResolvedValueOnce(seg("fmp4", "init", 0, videoInit, "init.mp4"))
      .mockResolvedValueOnce(seg("fmp4", "audio-init", 0, audioInit, "other.mp4"));
    await expect(prepareVodRemux(dualVod())).rejects.toThrow("音轨初始化段");
    expect(readAll).not.toHaveBeenCalled();

    read.mockReset();
    read.mockResolvedValueOnce(seg("fmp4", "init", 0, videoInit, "init.mp4"));
    await expect(prepareVodRemux(dualVod())).rejects.toThrow("音轨初始化段");
  });

  it("媒体分片残缺时中止写入并回滚", async () => {
    read.mockResolvedValueOnce(seg("fmp4", "init", 0, videoInit, "init.mp4"))
      .mockResolvedValueOnce(seg("fmp4", "audio-init", 0, audioInit, "ainit.mp4"));
    readAll.mockResolvedValueOnce([
      seg("fmp4", "media", 0, v0.slice(0, v0.length - 3), "v0.m4s"),
      seg("fmp4", "audio", 0, a0, "a0.m4s"),
      seg("fmp4", "audio", 1, a1, "a1.m4s"),
    ]);
    const fs = disk();
    await expect(writeStreamFmp4(fs.root, "stage.mp4", await prepareVodRemux(dualVod()), new AbortController().signal))
      .rejects.toThrow("视频分片不是完整的 box 序列");
    expect(fs.abort).toHaveBeenCalledOnce();
  });

  it("DASH 双轨：init/audio-init 与 media/audio 重组，产物与全量 remuxFmp4 一致", async () => {
    const record = {
      taskId: "dash-dual", id: "dash-dual", tabId: 1, sourceUrl: "https://example.com/m.mpd", status: "completed",
      video: { total: 1, completed: 1, failed: 0, bytes: 999 },
      audio: { total: 2, completed: 2, failed: 0, bytes: 999 }, retries: 0, startedAt: 0, updatedAt: 0,
    } as StoredDashTask;
    readAll.mockResolvedValueOnce([
      seg("dash-dual", "audio-init", 0, audioInit),
      seg("dash-dual", "init", 0, videoInit),
      seg("dash-dual", "audio", 1, a1),
      seg("dash-dual", "media", 0, v0),
      seg("dash-dual", "audio", 0, a0),
    ]);
    const fs = disk();
    const file = await writeStreamFmp4(fs.root, "stage.mp4", await prepareDashRemux(record), new AbortController().signal);
    const expected = remuxFmp4(cat([videoInit, v0]), cat([audioInit, a0, a1]));
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(expected))).toBe(true);
    // 字节数以分片记录为准，不采信可能含重试累加的 video/audio.bytes
    expect(file.size).toBe(expected.length);
    expect(read).not.toHaveBeenCalled();
    expect(readAll).toHaveBeenCalledWith("dash-dual");
  });

  it("拒绝 DASH 单轨或缺音频分片", async () => {
    const single = {
      taskId: "dash-1", id: "dash-1", tabId: 1, sourceUrl: "m.mpd", status: "completed",
      video: { total: 1, completed: 1, failed: 0, bytes: 10 }, retries: 0, startedAt: 0, updatedAt: 0,
    } as StoredDashTask;
    await expect(prepareDashRemux(single)).rejects.toThrow("双轨");
    expect(readAll).not.toHaveBeenCalled();

    const dual = { ...single, taskId: "dash-2", id: "dash-2", audio: { total: 1, completed: 1, failed: 0, bytes: 10 } } as StoredDashTask;
    readAll.mockResolvedValueOnce([seg("dash-2", "init", 0, videoInit), seg("dash-2", "audio-init", 0, audioInit), seg("dash-2", "media", 0, v0)]);
    await expect(prepareDashRemux(dual)).rejects.toThrow("音轨分片不完整");
  });

  it("writeStreamFmp4 接受 Uint8Array 头与视图列表分片", async () => {
    const head = cat([bmff("ftyp", u32(0)), bmff("moov", u32(0))]);
    const parts: StreamFmp4Part[] = [[v0.subarray(0, 20), v0.subarray(20)], a0];
    const source = {
      init: head, expectedBytes: head.length + v0.length + a0.length, expectedCount: parts.length,
      parts: (async function* () { yield* parts; })(),
    };
    const fs = disk();
    const file = await writeStreamFmp4(fs.root, "stage.mp4", source, new AbortController().signal);
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(cat([head, v0, a0])))).toBe(true);
    // 头 1 块 + 视图列表 2 块 + 整片 1 块
    expect(fs.write).toHaveBeenCalledTimes(4);
  });
});

describe("直播分卷流式保存（阶段 3）", () => {
  function volumeOf(record: StoredLiveTask, overrides: Partial<StoredLiveVolume> = {}) {
    const volume: StoredLiveVolume = {
      ordinal: 1,
      segmentKeys: record.video.index.records.map((item) => identityKey(item.identity)),
      bytes: 2 * packetBytes, duration: 2, gaps: 0, sealReason: "bytes",
      ...overrides,
    };
    return volume;
  }

  it("TS 分卷按卷内 key 点读，允许序号洞，录制中且不依赖整任务进度", async () => {
    const record = live();
    // 失败重试造成 9→11 的序号洞；录制仍在进行，整任务进度与卷无关。
    const hole = record.video.index.records[1];
    hole.identity.mediaSequence = 11;
    hole.segment.sequence = 11;
    hole.uri = uri(11);
    hole.segment.uri = uri(11);
    hole.fragment.uri = uri(11);
    record.status = "recording";
    record.segments = 1;
    record.video.segments = 1;
    record.bytes = 1;
    const volume = volumeOf(record);
    read.mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(stored("live", volume.segmentKeys[0], uri(9), ts(1, 9)))
      .mockResolvedValueOnce(stored("live", volume.segmentKeys[1], uri(11), ts(1, 11)));
    const source = await prepareLiveVolumeTs(record, volume);
    expect(source).toMatchObject({ expectedCount: 2, expectedBytes: 2 * packetBytes });
    expect(read.mock.calls).toEqual([["live", "init", "init"]]);
    // 准备后索引被改写也不影响已固定的卷计划。
    record.video.index.records.reverse();
    record.video.index.records[0].uri = uri(99);
    const fs = disk();
    await writeStreamTs(fs.root, "stage.ts", source, new AbortController().signal);
    expect(read.mock.calls.slice(1)).toEqual(volume.segmentKeys.map((key) => ["live", "media", key]));
    expect(fs.chunks.map((chunk) => new Uint8Array(chunk)[1])).toEqual([9, 11]);
  });

  it.each<[string, (record: StoredLiveTask, volume: StoredLiveVolume) => void, string]>([
    ["独立音轨", (r) => { r.audio = r.video; }, "无独立音轨"],
    ["冲突分片", (r) => { r.video.segmentConflict = true; }, "冲突分片"],
    ["空卷", (_r, v) => { v.segmentKeys = []; }, "分卷为空"],
    ["字节数无效", (_r, v) => { v.bytes = 0; }, "字节数无效"],
    ["key 不在索引", (_r, v) => { v.segmentKeys = ["missing"]; }, "与直播索引不一致"],
    ["URI 不符", (r) => { r.video.index.records[0].uri = uri(99); }, "身份或 URI"],
    ["卷内 MAP", (r) => { r.video.index.records[0].segment.map = { uri: "init.mp4" }; }, "TS 分卷存在初始化段"],
  ])("拒绝 TS 分卷：%s", async (_label, change, message) => {
    const record = live();
    const volume = volumeOf(record);
    change(record, volume);
    await expect(prepareLiveVolumeTs(record, volume)).rejects.toThrow(message);
    expect(read).not.toHaveBeenCalled();
  });

  it("TS 分卷拒绝持久化初始化段", async () => {
    const record = live();
    read.mockResolvedValue(stored("live", "init", "init.mp4"));
    await expect(prepareLiveVolumeTs(record, volumeOf(record))).rejects.toThrow("直播 TS 存在初始化段");
    expect(read.mock.calls).toEqual([["live", "init", "init"]]);
  });

  function fmp4Live() {
    const record = live();
    for (const item of record.video.index.records) item.segment.map = { uri: "init.mp4" };
    return record;
  }

  function initStored(init: Blob, index = "init"): StoredHlsSegment {
    return { taskId: "live", index, uri: "init.mp4", blob: init, size: init.size,
      type: "init", downloadedAt: 0, identityKey: index };
  }

  it("fMP4 分卷按 initIndex 点查 init，预期字节 = 卷字节 + init，产物逐字节一致", async () => {
    const record = fmp4Live();
    const init = fmp4Init();
    const parts = [fmp4Segment(1), fmp4Segment(2)];
    const volume = volumeOf(record, {
      initIndex: "init", bytes: parts[0].size + parts[1].size, sealReason: "duration",
    });
    read.mockResolvedValueOnce(initStored(init))
      .mockResolvedValueOnce(stored("live", volume.segmentKeys[0], uri(9), parts[0]))
      .mockResolvedValueOnce(stored("live", volume.segmentKeys[1], uri(10), parts[1]));
    const source = await prepareLiveVolumeFmp4(record, volume);
    expect(source).toMatchObject({ expectedCount: 2, expectedBytes: volume.bytes + init.size });
    expect(read.mock.calls[0]).toEqual(["live", "init", "init"]);
    const fs = disk();
    const file = await writeStreamFmp4(fs.root, "stage.mp4", source, new AbortController().signal);
    const expected = new Blob([init, ...parts]);
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(await expected.arrayBuffer()))).toBe(true);
    expect(read.mock.calls.slice(1)).toEqual(volume.segmentKeys.map((key) => ["live", "media", key]));
  });

  it("fMP4 分卷缺少 initIndex 时拒绝", async () => {
    const record = fmp4Live();
    await expect(prepareLiveVolumeFmp4(record, volumeOf(record))).rejects.toThrow("缺少初始化段");
    expect(read).not.toHaveBeenCalled();
  });

  it("旧任务中缺省偏移的卷仍按原存储索引导出，不改写历史引用", async () => {
    const record = fmp4Live();
    const init = fmp4Init();
    for (const item of record.video.index.records) item.segment.map!.byteRange = { length: init.size };
    const index = `map:["init.mp4",0,${init.size}]`;
    read.mockResolvedValueOnce(initStored(init, index));
    const source = await prepareLiveVolumeFmp4(record, volumeOf(record, { initIndex: index }));
    expect(read).toHaveBeenCalledWith("live", "init", index);
    expect(source.init).toBe(init);
    expect(record.video.index.records[0].segment.map?.byteRange?.offset).toBeUndefined();
  });

  it("fMP4 分卷拒绝同 URI 但范围与卷引用不一致的 MAP", async () => {
    const record = fmp4Live();
    for (const item of record.video.index.records) item.segment.map!.byteRange = { offset: 16, length: 8 };
    const volume = volumeOf(record, { initIndex: 'map:["init.mp4",0,8]' });
    await expect(prepareLiveVolumeFmp4(record, volume)).rejects.toThrow("初始化段引用与播放列表不一致");
    expect(read).not.toHaveBeenCalled();
  });

  it.each<[string, () => StoredHlsSegment | undefined, string]>([
    ["init 缺失", () => undefined, "缺少与分卷一致的 fMP4 初始化段"],
    ["init 索引不符", () => initStored(fmp4Init(), "other"), "缺少与分卷一致的 fMP4 初始化段"],
    ["init 字节数不符", () => ({ ...initStored(fmp4Init()), size: 1 }), "字节数不符"],
  ])("fMP4 分卷拒绝 %s", async (_label, makeInit, message) => {
    const record = fmp4Live();
    read.mockResolvedValueOnce(makeInit());
    await expect(prepareLiveVolumeFmp4(record, volumeOf(record, { initIndex: "init" })))
      .rejects.toThrow(message);
  });
});
