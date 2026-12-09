/**
 * V0.3.3-F3：通过 Offscreen 真实合并 / 导出 / 删除入口验证任务锁。
 *
 * 直接向已注册的消息监听器发送 OFFSCREEN_* 消息（与 Background 相同入口），
 * IndexedDB 使用真实 hlsStorage（fake-indexeddb），只 mock chrome.runtime
 * 与 fetch / 下载回包，从而注入导出延迟或失败。
 */
import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DashDownloadTask } from "./types/dash";
import { recordFromDashTask } from "./types/dashStorage";
import { queuedLiveStorageTask } from "./services/queuedTaskRecords";
import type {
  HlsDownloadTask,
  HlsExportState,
  HlsStorageTask,
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "./types/download";
import type { LiveRecordingTask } from "./types/live";
import type { StoredLiveTask } from "./types/liveStorage";
import { canReexportUnifiedTask } from "./services/taskHistory";
import {
  wrapDashTask,
  wrapHlsTask,
  wrapLiveTask,
} from "./services/taskListView";
import { createRecordingState } from "./services/hlsLive";
import { buildMseManifest } from "./services/mseManifest";
import {
  identityKey,
  type HlsLiveSegmentRecord,
} from "./services/hlsLiveSegments";
import type { HlsSegment } from "./types/hls";

interface SentMessage {
  type?: string;
  task?: HlsDownloadTask | DashDownloadTask | LiveRecordingTask;
  documentId?: string;
}

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void
) => boolean | void;

const env = vi.hoisted(() => {
  const listeners: MessageListener[] = [];
  const sent: SentMessage[] = [];
  const localData: Record<string, unknown> = {};
  const gates = {
    exportResult: { ok: true } as import("./services/exportReconcile").ExportSaveResponse | undefined,
    exportDelayMs: 0,
    beforeExport: undefined as ((message: unknown) => Promise<void>) | undefined,
    reconcileResult: undefined as import("./services/exportReconcile").ReconcileMergedExportResponse | undefined,
    budget: async (): Promise<unknown> => ({ ok: true }),
    mergeDelayMs: 0,
    deleteDelayMs: 0,
    deleteRunThrow: false,
  };

  const sendMessage = vi.fn(async (message: unknown) => {
    sent.push(message as SentMessage);
    const type = (message as { type?: string }).type;
    if (type === "OFFSCREEN_RUNTIME_READY") {
      return { ok: true, documentId: "offscreen-concurrency-test" };
    }
    if (type === "RECONCILE_MERGED_EXPORT") return gates.reconcileResult;
    if (type === "GET_TS_EXPORT_BUDGET") return gates.budget();
    if (type === "EXPORT_MERGED_BLOB") {
      if (gates.beforeExport) await gates.beforeExport(message);
      if (gates.exportDelayMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, gates.exportDelayMs)
        );
      }
      return gates.exportResult;
    }
    return undefined;
  });

  const chromeMock = {
    runtime: {
      sendMessage,
      onMessage: {
        addListener: (listener: MessageListener) => {
          listeners.push(listener);
        },
      },
    },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: localData[key] }),
      },
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome = chromeMock;

  return { listeners, sent, sendMessage, gates, localData };
});

vi.mock("./services/taskIoLock", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./services/taskIoLock")>();
  const lock = actual.createTaskIoLock();
  const originalRun = lock.run.bind(lock);

  lock.run = (taskId, next, fn) => {
    if (env.gates.deleteRunThrow && next === "delete") {
      return originalRun(taskId, next, async () => {
        throw new Error("simulated delete crash");
      });
    }

    if (env.gates.mergeDelayMs > 0 && next === "merge-export") {
      return originalRun(taskId, next, async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, env.gates.mergeDelayMs)
        );
        return fn();
      });
    }

    if (env.gates.deleteDelayMs > 0 && next === "delete") {
      return originalRun(taskId, next, async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, env.gates.deleteDelayMs)
        );
        return fn();
      });
    }

    return originalRun(taskId, next, fn);
  };

  return { ...actual, defaultTaskIoLock: lock };
});

import "./offscreen";
import * as hlsStorage from "./services/hlsStorage";
import * as tsTransmux from "./services/tsTransmux";
import { defaultTaskIoLock } from "./services/taskIoLock";
import { remuxFmp4 } from "./services/mp4Remux";
import {
  closeHlsStorage,
  putLiveTask,
  getLiveTask,
  getTask,
  putTask,
  saveSegments,
} from "./services/hlsStorage";

const BASE = "https://cdn.test";
const SEGMENT_BYTES = 64;

function tsBytes(size: number) {
  const bytes = new Uint8Array(size).fill(0x99);
  bytes[0] = 0x47;
  return bytes;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listener(): MessageListener {
  expect(env.listeners.length).toBeGreaterThan(0);
  return env.listeners[0];
}

function send(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    const handled = listener()(message, {}, (response) => resolve(response));
    if (!handled) resolve(undefined);
  });
}

function resetGates(): void {
  env.gates.exportResult = { ok: true };
  env.gates.exportDelayMs = 0;
  env.gates.beforeExport = undefined;
  env.gates.budget = async () => ({ ok: true });
  env.gates.mergeDelayMs = 0;
  env.gates.deleteDelayMs = 0;
  env.gates.deleteRunThrow = false;
  env.gates.reconcileResult = undefined;
}

function hlsRecord(
  taskId: string,
  patch: Partial<Parameters<typeof putTask>[0]> = {}
) {
  return {
    taskId,
    tabId: 5,
    sourceUrl: `${BASE}/video.m3u8`,
    variantUri: null,
    playlistUrl: `${BASE}/video.m3u8`,
    status: "completed" as const,
    format: "ts" as const,
    totalSegments: 1,
    completedSegments: 1,
    totalBytes: SEGMENT_BYTES,
    createdAt: 1_000,
    updatedAt: 2_000,
    plan: { segments: [{ uri: `${BASE}/s0.ts` }] },
    ...patch,
  };
}

function hlsSegment(
  taskId: string,
  type: StoredHlsSegmentType,
  index: number,
  uri: string,
  size = SEGMENT_BYTES
): StoredHlsSegment {
  return {
    taskId,
    type,
    index,
    uri,
    blob: new Blob([tsBytes(size)]),
    size,
    downloadedAt: Date.now(),
  };
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

async function pendingDispatchIds(): Promise<string[]> {
  const snapshot = await send({ type: "OFFSCREEN_SYNC_TASKS" }) as { pendingDispatchTaskIds: string[] };
  return snapshot.pendingDispatchTaskIds;
}

async function seedHls(taskId: string, restore = true): Promise<void> {
  await putTask(hlsRecord(taskId));
  await saveSegments([hlsSegment(taskId, "media", 0, `${BASE}/s0.ts`)]);
  if (restore) await send({ type: "OFFSCREEN_RESUME_TASK", taskId: "missing-recovery-fixture" });
  env.sent.length = 0;
}

function lastHls(taskId: string): HlsDownloadTask | undefined {
  return env.sent
    .filter(
      (message) =>
        message.type === "HLS_DOWNLOAD_UPDATED" &&
        message.task?.id === taskId
    )
    .map((message) => message.task as HlsDownloadTask)
    .at(-1);
}

function lastDash(taskId: string): DashDownloadTask | undefined {
  return env.sent
    .filter(
      (message) =>
        message.type === "DASH_DOWNLOAD_UPDATED" &&
        message.task?.id === taskId
    )
    .map((message) => message.task as DashDownloadTask)
    .at(-1);
}

function lastLive(taskId: string): LiveRecordingTask | undefined {
  return env.sent
    .filter(
      (message) =>
        message.type === "LIVE_RECORDING_UPDATED" &&
        message.task?.id === taskId
    )
    .map((message) => message.task as LiveRecordingTask)
    .at(-1);
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 4_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error(`条件在 ${timeoutMs} ms 内未满足`);
}

// ---------- DASH 最小夹具（与 dashMerge.test.ts 同类 ISO BMFF 结构） ----------

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  writeU32(out, 0, value);
  return out;
}

function str(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  writeU32(out, 0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function ftyp(): Uint8Array {
  return box("ftyp", concat([str("iso5"), u32(512), str("iso5"), str("iso6")]));
}

function mvhd(nextTrackId: number): Uint8Array {
  const payload = new Uint8Array(100);
  writeU32(payload, 12, 1000);
  writeU32(payload, 96, nextTrackId);
  return box("mvhd", payload);
}

function trak(trackId: number, marker: string): Uint8Array {
  const tkhd = new Uint8Array(84);
  writeU32(tkhd, 12, trackId);
  return box("trak", concat([box("tkhd", tkhd), box("mdia", str(marker))]));
}

function mvex(trackId: number): Uint8Array {
  const trex = new Uint8Array(24);
  writeU32(trex, 4, trackId);
  return box("mvex", box("trex", trex));
}

function initSegment(marker: string): Uint8Array<ArrayBuffer> {
  return concat([
    ftyp(),
    box("moov", concat([mvhd(2), trak(1, marker), mvex(1)])),
  ]);
}

function mediaSegment(marker: string): Uint8Array<ArrayBuffer> {
  const tfhd = new Uint8Array(8);
  writeU32(tfhd, 4, 1);
  const mfhd = new Uint8Array(8);
  writeU32(mfhd, 4, 1);
  return concat([
    box(
      "moof",
      concat([
        box("mfhd", mfhd),
        box("traf", concat([box("tfhd", tfhd), box("trun", str("r"))])),
      ])
    ),
    box("mdat", str(marker)),
  ]);
}

const MINI_MPD = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT1S" minBufferTime="PT1S">
  <Period id="0" duration="PT1S">
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <Representation id="v" bandwidth="1000" width="16" height="16" codecs="avc1.42E01E">
        <BaseURL>${BASE}/dash/</BaseURL>
        <SegmentList timescale="1000" duration="1000">
          <Initialization sourceURL="init.mp4"/>
          <SegmentURL media="seg-0.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

const AUDIO_MPD = MINI_MPD.replace('mimeType="video/mp4" contentType="video"', 'mimeType="audio/mp4" contentType="audio"')
  .replace('id="v" bandwidth="1000" width="16" height="16" codecs="avc1.42E01E"', 'id="a" bandwidth="1000" codecs="mp4a.40.2"')
  .replace('sourceURL="init.mp4"', 'sourceURL="audio-init.mp4"')
  .replace('<SegmentURL media="seg-0.m4s"/>', '<SegmentURL media="audio-0.m4s"/><SegmentURL media="audio-1.m4s"/>');
const NO_VIDEO = { total: 0, completed: 0, bytes: 0, failed: 0 };

function installDashFetch(): void {
  const init = initSegment("v");
  const media = mediaSegment("m0");
  (globalThis as unknown as { fetch: unknown }).fetch = vi.fn(
    async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.includes("manifest.mpd")) {
        return new Response(MINI_MPD, { status: 200 });
      }
      if (url.includes("init.mp4")) {
        return new Response(new Blob([init]), { status: 200 });
      }
      return new Response(new Blob([media]), { status: 200 });
    }
  );
}

async function seedDash(taskId: string, filenameStem?: string): Promise<void> {
  installDashFetch();
  // 启动会自动保存；先让它明确失败，测试再控制下一次派发。
  env.gates.exportResult = { ok: false, error: "fixture initial save failure" };
  env.gates.exportDelayMs = 0;
  send({
    type: "OFFSCREEN_START_DASH_TASK",
    taskId,
    tabId: 5,
    sourceUrl: `${BASE}/dash/manifest.mpd`,
    filenameStem,
  });
  await waitUntil(() => lastDash(taskId)?.status === "completed");
  await waitUntil(
    () => lastDash(taskId)?.merge?.status === "merged" && lastDash(taskId)?.export?.status === "failed"
  );
  env.gates.exportResult = { ok: true };
  env.sent.length = 0;
}

function liveIdentity(sequence: number) {
  return {
    playlistUrl: `${BASE}/live.m3u8`,
    trackKey: "",
    discontinuitySequence: 0,
    mediaSequence: sequence,
  };
}

function liveRecordItem(sequence: number): HlsLiveSegmentRecord {
  const identity = liveIdentity(sequence);
  const segment: HlsSegment = {
    sequence,
    duration: 1,
    title: "",
    uri: `${BASE}/live-seg-${sequence}.ts`,
    discontinuity: false,
    discontinuitySequence: 0,
    gap: false,
  };
  return {
    identity,
    segment,
    fragment: { uri: segment.uri },
    uri: segment.uri,
    firstSeenAt: 0,
  };
}

async function seedLive(taskId: string, restore = true): Promise<void> {
  const records = [liveRecordItem(0), liveRecordItem(1)];
  await saveSegments(
    records.map((item) => ({
      taskId,
      type: "media" as const,
      index: identityKey(item.identity),
      identityKey: identityKey(item.identity),
      uri: item.uri,
      blob: new Blob([tsBytes(SEGMENT_BYTES)]),
      size: SEGMENT_BYTES,
      downloadedAt: Date.now(),
    }))
  );

  const stored: StoredLiveTask = {
    taskId,
    tabId: 5,
    sourceUrl: `${BASE}/live.m3u8`,
    playlistUrl: `${BASE}/live.m3u8`,
    variantUri: null,
    status: "stopped",
    kind: "live",
    recording: createRecordingState(),
    video: {
      label: "视频",
      playlistUrl: `${BASE}/live.m3u8`,
      trackKey: "",
      initType: "init",
      mediaType: "media",
      index: {
        version: 1,
        trackKey: "",
        updatedAt: 0,
        records,
      },
      segments: records.length,
      bytes: SEGMENT_BYTES * records.length,
    },
    segments: records.length,
    audioSegments: 0,
    bytes: SEGMENT_BYTES * records.length,
    lastMediaSequence: 1,
    refreshes: 1,
    retries: 0,
    hasAudio: false,
    stopReason: "user",
    startedAt: 1,
    updatedAt: 2,
  };

  await putLiveTask(stored);
  if (restore) await send({ type: "OFFSCREEN_GET_LIVE_TASKS" });
  env.sent.length = 0;
}

beforeEach(async () => {
  env.sent.length = 0;
  env.sendMessage.mockClear();
  for (const key of Object.keys(env.localData)) delete env.localData[key];
  resetGates();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await send({ type: "OFFSCREEN_RESUME_TASK", taskId: "missing-recovery-fixture" });
  await send({ type: "OFFSCREEN_GET_LIVE_TASKS" });
  env.sent.length = 0;
});

afterEach(async () => {
  resetGates();
  vi.restoreAllMocks();
  await closeHlsStorage();
});

describe("Offscreen 派发 ACK 与冷恢复", () => {
  const baseUri = `${BASE}/dash/base.mp4`;
  const baseInit = initSegment("v");
  const baseMedia = mediaSegment("base");
  const baseIndex = new ArrayBuffer(56);
  const sidx = new DataView(baseIndex);
  sidx.setUint32(0, 56);
  sidx.setUint32(4, 0x73696478);
  sidx.setUint32(16, 1000);
  sidx.setUint16(30, 2);
  for (const position of [32, 44]) {
    sidx.setUint32(position, baseMedia.length);
    sidx.setUint32(position + 4, 1000);
  }
  const first = baseInit.length + baseIndex.byteLength;
  const second = first + baseMedia.length;
  const total = second + baseMedia.length;
  const initRange = `bytes=0-${baseInit.length - 1}`;
  const indexRange = `bytes=${baseInit.length}-${first - 1}`;
  const firstRange = `bytes=${first}-${second - 1}`;
  const secondRange = `bytes=${second}-${total - 1}`;
  const baseMpd = MINI_MPD.replace(/<BaseURL>[\s\S]*?<\/SegmentList>/, `<BaseURL>${baseUri}</BaseURL>
    <SegmentBase indexRange="${indexRange.slice(6)}"><Initialization range="${initRange.slice(6)}"/></SegmentBase>`);
  const etag = '"fixture"';

  function baseReply(range: string | null): Response {
    const bodies = new Map<string, BlobPart>([[initRange, baseInit], [indexRange, baseIndex], [firstRange, baseMedia], [secondRange, baseMedia]]);
    expect(bodies.has(range!)).toBe(true);
    return new Response(new Blob([bodies.get(range!)!]), {
      status: 206, headers: { "Content-Range": `bytes ${range!.slice(6)}/${total}`, ETag: etag },
    });
  }

  it.each(["only-missing", "range-drift", "etag-drift", "template-switch"] as const)("SegmentBase 冷恢复：%s", async (scenario) => {
    const taskId = `dash-segmentbase-${scenario}`;
    const sourceUrl = `${BASE}/dash/cold-base.mpd`;
    const switched = scenario === "template-switch";
    const legacy = MINI_MPD.replace('media="seg-0.m4s"', `media="${baseUri}"`);
    await hlsStorage.putDashTask(recordFromDashTask({
      id: taskId, tabId: 5, sourceUrl, status: "paused", videoRepresentationId: "v",
      video: { total: 3, completed: 2, bytes: 0, failed: 0 }, retries: 0, startedAt: 1, updatedAt: 2,
    }));
    const saved = (type: "init" | "media", index: number, start: number, data: BlobPart) => {
      const blob = new Blob([data]);
      return {
        ...hlsSegment(taskId, type, index, baseUri), blob, size: blob.size,
        dashRange: { representationId: "v", totalLength: total, strongETag: etag, range: { start, end: start + blob.size - 1 } },
      };
    };
    const cached = saved("media", 0, first + (scenario === "range-drift" ? 1 : 0), baseMedia);
    if (scenario === "etag-drift") cached.dashRange.strongETag = '"old"';
    await saveSegments([saved("init", 0, 0, baseInit), cached, saved("media", 2, second, baseMedia)]);
    const ranges: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
      if (String(input) === sourceUrl) return new Response(switched ? legacy : baseMpd);
      const headers = new Headers(options?.headers);
      if (switched && String(input).endsWith("/init.mp4")) return new Response(new Blob([baseInit]));
      const range = headers.get("Range");
      ranges.push(range);
      if (switched) return new Response(new Blob([baseMedia]));
      expect(headers.get("If-Match")).toBe(range === indexRange ? null : etag);
      return baseReply(range);
    });
    expect(await send({ type: "OFFSCREEN_RESUME_DASH_TASK", taskId })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.export?.status === "saved");
    expect(ranges).toEqual(switched ? [null] : scenario === "only-missing"
      ? [indexRange, secondRange] : [indexRange, firstRange, secondRange]);
    expect(lastDash(taskId)?.merge).toMatchObject({ segmentCount: switched ? 1 : 2 });
    const { mergeDashProduct } = await import("./services/dashMerge");
    const cold = await mergeDashProduct(taskId, lastDash(taskId)!.video.total);
    expect(cold.blob.size).toBe(baseInit.length + (switched ? 1 : 2) * baseMedia.length);
  });

  // MSE 任务没有 MPD：清单由探测结果合成并随任务持久化，快照随 start 消息进入任务
  const mseSnapshot = buildMseManifest(baseUri, {
    trackKind: "video",
    codec: "avc1",
    codecString: "avc1.42E01E",
    timescale: 1000,
    durationSeconds: 2,
    indexRange: { start: baseInit.length, end: first - 1 },
    initializationRange: { start: 0, end: baseInit.length - 1 },
  });

  it("MSE 合成清单快照：不请求 sourceUrl，直接按 SegmentBase 取回 sidx、初始化段与分片", async () => {
    const taskId = "dash-mse-snapshot";
    const sourceUrl = `${BASE}/dash/page.m4s`;
    const ranges: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
      // 所有请求都应指向分片地址本身，而不是合成的 sourceUrl 或任何清单
      expect(String(input)).toBe(baseUri);
      const range = new Headers(options?.headers).get("Range");
      ranges.push(range);
      return baseReply(range);
    });
    expect(await send({
      type: "OFFSCREEN_START_DASH_TASK", taskId, tabId: 5, sourceUrl,
      manifestSnapshot: mseSnapshot, pageOrigin: "https://www.test",
    })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.export?.status === "saved");
    expect(ranges[0]).toBe(indexRange);
    expect(ranges).toEqual(expect.arrayContaining([initRange, firstRange, secondRange]));
    expect(ranges).not.toContain(null);
    expect(lastDash(taskId)).toMatchObject({
      status: "completed",
      sourceUrl,
      video: { total: 2 },
      manifestSnapshot: { url: baseUri },
      pageOrigin: "https://www.test",
    });
  });

  it("MSE 任务分片 403：任务失败并提示链接可能过期或需要登录", async () => {
    const taskId = "dash-mse-denied";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, options) => {
      const range = new Headers(options?.headers).get("Range");
      return range === indexRange ? baseReply(range) : new Response("denied", { status: 403 });
    });
    expect(await send({
      type: "OFFSCREEN_START_DASH_TASK", taskId, tabId: 5, sourceUrl: baseUri, manifestSnapshot: mseSnapshot,
    })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.status === "failed");
    expect(lastDash(taskId)?.error).toContain("链接可能已过期或需要登录，请重新播放后再次检测");
  });

  it("SegmentBase 热续传保留索引及已落库分片", async () => {
    const taskId = "dash-segmentbase-hot";
    const sourceUrl = `${BASE}/dash/hot-base.mpd`;
    let hold = true;
    let pending = false;
    const ranges: Array<string | null> = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
      if (String(input) === sourceUrl) return new Response(baseMpd);
      const range = new Headers(options?.headers).get("Range");
      ranges.push(range);
      if (hold && range === secondRange) {
        pending = true;
        const signal = options!.signal!;
        return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return baseReply(range);
    });
    expect(await send({ type: "OFFSCREEN_START_DASH_TASK", taskId, tabId: 5, sourceUrl })).toEqual({ ok: true });
    await waitUntil(() => pending && lastDash(taskId)?.video.bytes === baseInit.length + baseMedia.length);
    expect(await send({ type: "OFFSCREEN_PAUSE_DASH_TASK", taskId })).toEqual({ ok: true });
    expect((await hlsStorage.getSegments(taskId)).map(({ dashRange }) => dashRange?.strongETag)).toEqual([etag, etag]);
    fetch.mockClear();
    ranges.length = 0;
    hold = false;
    expect(await send({ type: "OFFSCREEN_RESUME_DASH_TASK", taskId })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.export?.status === "saved");
    expect(fetch).toHaveBeenCalledOnce();
    expect(ranges).toEqual([secondRange]);
  });

  it.each(["PAUSE", "CANCEL"] as const)("SegmentBase 索引中的 %s 中断同步到请求", async (action) => {
    const taskId = `dash-segmentbase-index-${action}`;
    const sourceUrl = `${BASE}/dash/index-${action}.mpd`;
    let hold = true;
    let indexSignal: AbortSignal | undefined;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
      if (String(input) === sourceUrl) return new Response(baseMpd);
      const range = new Headers(options?.headers).get("Range");
      if (hold && range === indexRange) {
        const signal = options!.signal!;
        indexSignal = signal;
        return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return baseReply(range);
    });
    expect(await send({ type: "OFFSCREEN_START_DASH_TASK", taskId, tabId: 5, sourceUrl })).toEqual({ ok: true });
    await waitUntil(() => !!indexSignal);
    expect(await send({ type: `OFFSCREEN_${action}_DASH_TASK`, taskId })).toEqual({ ok: true });
    expect(indexSignal?.aborted).toBe(true);
    expect(lastDash(taskId)?.status).toBe(action === "PAUSE" ? "paused" : "canceled");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await hlsStorage.getSegments(taskId)).toEqual([]);
    if (action === "PAUSE") {
      hold = false;
      expect(await send({ type: "OFFSCREEN_RESUME_DASH_TASK", taskId })).toEqual({ ok: true });
      await waitUntil(() => lastDash(taskId)?.export?.status === "saved");
      expect(fetch).toHaveBeenCalledTimes(7);
    }
  });
  it.each(["cold", "queued-cache"] as const)("DASH 暂停 %s 恢复原 Representation，跳过已保存分片", async (scenario) => {
    const taskId = `dash-resume-${scenario}`;
    const sourceUrl = `${BASE}/dash/manifest.mpd`;
    const record = recordFromDashTask({
      id: taskId, tabId: 5, sourceUrl, status: "paused", videoRepresentationId: "v",
      video: { total: 0, completed: 0, bytes: 0, failed: 0 },
      retries: 0, startedAt: 1, updatedAt: 2,
    });
    if (scenario === "queued-cache") {
      await hlsStorage.putDashTask({ ...record, status: "queued", videoRepresentationId: "default" });
      await send({ type: "OFFSCREEN_GET_DASH_TASKS" });
      const snapshot = await send({ type: "OFFSCREEN_SYNC_TASKS" }) as Snapshot;
      expect(snapshot.dash.find(({ id }) => id === taskId)?.status).toBe("queued");
    }
    await hlsStorage.putDashTask(record);
    await saveSegments([hlsSegment(taskId, "media", 0, `${BASE}/dash/seg-0.m4s`)]);
    const mpd = MINI_MPD
      .replace("</SegmentList>", '<SegmentURL media="seg-1.m4s"/></SegmentList>')
      .replace("</AdaptationSet>", `<Representation id="default" bandwidth="5000">
        <SegmentList timescale="1000" duration="1000"><Initialization sourceURL="default-init.mp4"/>
        <SegmentURL media="default-0.m4s"/></SegmentList></Representation></AdaptationSet>`);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === sourceUrl) return new Response(mpd);
      return new Response(url.endsWith(".mp4") ? initSegment("v") : mediaSegment(url));
    });

    expect(await send({ type: "OFFSCREEN_RESUME_DASH_TASK", taskId })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.status === "completed");
    expect(lastDash(taskId)).toMatchObject({ videoRepresentationId: "v", video: { completed: 2 } });
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
      sourceUrl, `${BASE}/dash/init.mp4`, `${BASE}/dash/seg-1.m4s`,
    ]);
  });
  it.each(["hot", "cold"] as const)("纯音频 %s 续传不重复请求已保存的片段", async (scenario) => {
    const taskId = `dash-audio-${scenario}`;
    const sourceUrl = `${BASE}/dash/manifest.mpd`;
    const hold = scenario === "hot";
    let pauseLast = hold;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
      const url = String(input);
      if (url === sourceUrl) return new Response(AUDIO_MPD);
      if (url.endsWith("audio-1.m4s") && pauseLast) {
        const signal = options!.signal!;
        return new Promise<Response>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return new Response(url.endsWith(".mp4") ? initSegment("a") : mediaSegment(url));
    });
    if (hold) {
      expect(await send({ type: "OFFSCREEN_START_DASH_TASK", taskId, tabId: 5, sourceUrl })).toEqual({ ok: true });
      const initAndFirst = initSegment("a").byteLength + mediaSegment(`${BASE}/dash/audio-0.m4s`).byteLength;
      await waitUntil(() => lastDash(taskId)?.audio?.bytes === initAndFirst);
      expect(await send({ type: "OFFSCREEN_PAUSE_DASH_TASK", taskId })).toEqual({ ok: true });
      expect(await hlsStorage.getDashTask(taskId)).toMatchObject({ status: "paused", video: NO_VIDEO, audio: { total: 2, completed: 1 } });
      expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
        sourceUrl, `${BASE}/dash/audio-init.mp4`, `${BASE}/dash/audio-0.m4s`, `${BASE}/dash/audio-1.m4s`,
      ]);
      fetch.mockClear();
      pauseLast = false;
    } else {
      await hlsStorage.putDashTask(recordFromDashTask({
        id: taskId, tabId: 5, sourceUrl, status: "downloading", audioRepresentationId: "a",
        video: NO_VIDEO, audio: { total: 2, completed: 1, bytes: 100, failed: 0 },
        retries: 0, startedAt: 1, updatedAt: 2,
      }));
      const blob = new Blob([initSegment("a")]);
      await saveSegments([
        { ...hlsSegment(taskId, "audio-init", 0, `${BASE}/dash/audio-init.mp4`), blob, size: blob.size },
        hlsSegment(taskId, "audio", 0, `${BASE}/dash/audio-0.m4s`),
      ]);
      await send({ type: "OFFSCREEN_GET_DASH_TASKS" });
      expect(lastDash(taskId)?.status).toBe("paused");
    }

    expect(await send({ type: "OFFSCREEN_RESUME_DASH_TASK", taskId })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.export?.status === "saved");
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
      ...(hold ? [] : [sourceUrl]), `${BASE}/dash/audio-1.m4s`,
    ]);
    expect(lastDash(taskId)).toMatchObject({
      status: "completed", video: NO_VIDEO, audio: { total: 2, completed: 2 },
      audioRepresentationId: "a", export: { filename: "VideoDownloader/manifest.audio.m4a" },
    });
    expect((await hlsStorage.getSegments(taskId)).map(({ type }) => type).sort())
      .toEqual(["audio", "audio", "audio-init"]);
  });

  it.each(["audio", "video"] as const)("旧双轨冷恢复拒绝缺失 %s 轨，保留原结构", async (missing) => {
    const taskId = `dash-resume-missing-${missing}`;
    const sourceUrl = `${BASE}/dash/manifest.mpd`;
    const progress = { total: 1, completed: 0, failed: 0, bytes: 0 };
    const record = recordFromDashTask({
      id: taskId, tabId: 5, sourceUrl, status: "paused", videoRepresentationId: "v", audioRepresentationId: "a",
      video: progress, audio: progress, retries: 0, startedAt: 1, updatedAt: 2,
    });
    await hlsStorage.putDashTask(record);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(missing === "video" ? AUDIO_MPD : MINI_MPD));
    expect(await send({ type: "OFFSCREEN_RESUME_DASH_TASK", taskId })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.status === "failed");
    expect(lastDash(taskId)).toMatchObject({ error: expect.stringContaining("轨道结构已变化"), video: progress, audio: progress });
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([sourceUrl]);
    await vi.waitFor(async () => expect(await hlsStorage.getDashTask(taskId)).toMatchObject({ status: "failed", video: progress, audio: progress }));
  });

  it("冷启动重试纯音频保存时重新合并，不请求清单或分片", async () => {
    const taskId = "dash-audio-cold-export";
    const filename = "VideoDownloader/manifest.audio.m4a";
    await hlsStorage.putDashTask(recordFromDashTask({
      id: taskId, tabId: 5, sourceUrl: `${BASE}/dash/manifest.mpd`, status: "completed", audioRepresentationId: "a",
      video: NO_VIDEO, audio: { total: 1, completed: 1, failed: 0, bytes: 100 },
      export: { status: "failed", filename, updatedAt: 2 }, retries: 0, startedAt: 1, updatedAt: 2,
    }));
    const blob = new Blob([initSegment("a")]);
    await saveSegments([
      { ...hlsSegment(taskId, "audio-init", 0, `${BASE}/dash/audio-init.mp4`), blob, size: blob.size },
      hlsSegment(taskId, "audio", 0, `${BASE}/dash/audio-0.m4s`),
    ]);
    const fetch = vi.spyOn(globalThis, "fetch");
    expect(await send({ type: "OFFSCREEN_EXPORT_DASH_TASK", taskId })).toEqual({ ok: true });
    expect(await send({ type: "OFFSCREEN_EXPORT_DASH_TASK", taskId })).toEqual({ ok: true });
    expect(fetch).not.toHaveBeenCalled();
    expect(env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB")).toEqual([
      expect.objectContaining({ filename }),
    ]);
    expect(await hlsStorage.getDashTask(taskId)).toMatchObject({
      video: NO_VIDEO, audio: { total: 1 }, merge: { status: "merged", segmentCount: 1 }, export: { status: "saved", filename },
    });
  });

  it("DASH 网络失败后显式继续沿用原任务和已保存分片", async () => {
    const taskId = "dash-network-retry";
    let offline = true;
    const hits: string[] = [];
    const mpd = MINI_MPD.replace(
      '<SegmentURL media="seg-0.m4s"/>',
      '<SegmentURL media="seg-0.m4s"/><SegmentURL media="seg-1.m4s"/>'
    );
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      hits.push(url);
      if (url.includes("manifest.mpd")) return new Response(mpd);
      if (url.includes("init.mp4")) return new Response(new Blob([initSegment("v")]));
      if (url.includes("seg-1.m4s") && offline) throw new TypeError("network unavailable");
      return new Response(new Blob([mediaSegment(url)]));
    });
    expect(await send({
      type: "OFFSCREEN_START_DASH_TASK", taskId, tabId: 5,
      sourceUrl: `${BASE}/dash/manifest.mpd`,
    })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.status === "failed", 15_000);
    expect(lastDash(taskId)?.video.completed).toBe(1);
    const successfulHits = hits.filter((url) => !url.includes("seg-1.m4s"));
    offline = false;
    expect(await send({ type: "OFFSCREEN_RESUME_DASH_TASK", taskId })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.status === "completed");
    expect(lastDash(taskId)?.video).toMatchObject({ completed: 2, failed: 0 });
    expect(lastDash(taskId)?.error).toBeUndefined();
    expect(hits.filter((url) => !url.includes("seg-1.m4s"))).toEqual(successfulHits);
    expect(await send({ type: "OFFSCREEN_RESUME_DASH_TASK", taskId })).toMatchObject({ ok: false });
  }, 20_000);

  type Snapshot = { ok: true; hls: HlsDownloadTask[]; dash: DashDownloadTask[]; live: LiveRecordingTask[] };

  it("接受三种 start 后，即使清单未返回，快照也能确认派发；重复派发明确拒绝", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await gate;
      return new Response(null, { status: 404 });
    });

    try {
      const starts = [
        ["OFFSCREEN_START_TASK", "ack-hls"],
        ["OFFSCREEN_START_DASH_TASK", "ack-dash"],
        ["OFFSCREEN_START_LIVE", "ack-live"],
      ];
      for (const [type, taskId] of starts) {
        const message = { type, taskId, tabId: 1, sourceUrl: `${BASE}/${taskId}` };
        expect(await send(message)).toEqual({ ok: true });
        expect(await send(message)).toEqual({ ok: false, error: expect.any(String) });
      }
      const count = env.sent.length;
      const { ok, hls, dash, live } = await send({ type: "OFFSCREEN_SYNC_TASKS" }) as Snapshot;
      expect(ok).toBe(true);
      expect(hls.find(({ id }) => id === "ack-hls")?.status).toBe("downloading");
      expect(dash.find(({ id }) => id === "ack-dash")?.status).toBe("downloading");
      expect(live.find(({ id }) => id === "ack-live")?.status).toBe("starting");
      expect(env.sent).toHaveLength(count);
    } finally {
      release();
    }
  });

  it("同步登记 DASH start 和三个 resume，同 ID 的请求分别完成后才移除", async () => {
    const dash = gate();
    const hls = gate();
    const live = gate();
    vi.spyOn(hlsStorage, "listDashTasks").mockImplementationOnce(async () => {
      await dash.wait;
      return [];
    });
    vi.spyOn(hlsStorage, "loadRecoverableTasks").mockImplementationOnce(async () => {
      await hls.wait;
      return [];
    });
    vi.spyOn(hlsStorage, "listLiveTasks").mockImplementationOnce(async () => {
      await live.wait;
      throw new Error("restore failed");
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
    const shared = "pending-shared-task";
    const responses = [
      send({ type: "OFFSCREEN_START_DASH_TASK", taskId: "pending-dash-start", tabId: 5, sourceUrl: `${BASE}/missing.mpd` }),
      send({ type: "OFFSCREEN_RESUME_DASH_TASK", taskId: "pending-dash-resume" }),
      send({ type: "OFFSCREEN_RESUME_TASK", taskId: shared }),
      send({ type: "OFFSCREEN_RESUME_LIVE", taskId: shared }),
    ];
    try {
      expect(await pendingDispatchIds()).toEqual(["pending-dash-start", "pending-dash-resume", shared]);
      live.open();
      expect(await responses[3]).toEqual({ ok: false, error: "直播任务恢复失败：restore failed" });
      expect(await pendingDispatchIds()).toContain(shared);
      hls.open();
      expect(await responses[2]).toMatchObject({ ok: false });
      expect(await pendingDispatchIds()).toEqual(["pending-dash-start", "pending-dash-resume"]);
      dash.open();
      expect(await responses[0]).toEqual({ ok: true });
      expect(await responses[1]).toMatchObject({ ok: false });
      expect(await pendingDispatchIds()).toEqual([]);
    } finally {
      dash.open();
      hls.open();
      live.open();
      await Promise.all(responses);
    }
  });

  it("Live 暂停占位的 START 在恢复期间独立登记 pending，并沿用显式 Variant", async () => {
    const taskId = "live-paused-placeholder";
    const sourceUrl = `${BASE}/master.m3u8`;
    const variantUri = `${BASE}/selected.m3u8`;
    await putLiveTask(queuedLiveStorageTask({ taskId, tabId: 5, sourceUrl, variantUri, startedAt: 1, status: "paused" }));
    const restore = gate();
    const list = hlsStorage.listLiveTasks;
    vi.spyOn(hlsStorage, "listLiveTasks").mockImplementationOnce(async () => {
      await restore.wait;
      return list();
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === sourceUrl) {
        return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\n${variantUri}\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\ndefault.m3u8\n`);
      }
      return new Response(null, { status: 404 });
    });
    const start = send({ type: "OFFSCREEN_START_LIVE", taskId, tabId: 5, sourceUrl, variantUri });
    try {
      expect(await pendingDispatchIds()).toEqual([taskId]);
      expect(fetch).not.toHaveBeenCalled();
      expect((await getLiveTask(taskId))?.status).toBe("paused");
      restore.open();
      expect(await start).toEqual({ ok: true });
      expect(await pendingDispatchIds()).not.toContain(taskId);
      await waitUntil(() => lastLive(taskId)?.status === "failed");
      expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([sourceUrl, variantUri]);
    } finally {
      restore.open();
      await start;
    }
  });

  it("冷恢复的零分片直播不自行抓取；resume 等待恢复并沿用所选清单和未落库索引", async () => {
    await seedLive("cold-live-base");
    const base = (await getLiveTask("cold-live-base"))!;
    const taskId = "cold-live-zero";
    const record: StoredLiveTask = {
      ...base,
      taskId,
      sourceUrl: `${BASE}/master.m3u8`,
      variantUri: "live.m3u8",
      status: "paused",
      kind: "undetermined",
      recording: { ...createRecordingState(), phase: "paused", observations: 1 },
      video: { ...base.video, segments: 0, bytes: 0 },
      segments: 0,
      bytes: 0,
      stopReason: undefined,
    };
    const dormantId = "cold-live-dormant";
    await putLiveTask({ ...record, taskId: dormantId, status: "observing" });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === base.playlistUrl) {
        return new Response("#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:2\n#EXTINF:1,\nlive-seg-2.ts\n");
      }
      return new Response(tsBytes(SEGMENT_BYTES));
    });

    const cold = await send({ type: "OFFSCREEN_GET_LIVE_TASKS" }) as { tasks: LiveRecordingTask[] };
    expect(cold.tasks.find(({ id }) => id === dormantId)?.status).toBe("paused");
    expect((await getLiveTask(dormantId))?.status).toBe("observing");
    expect(lastLive(dormantId)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    await putLiveTask(record);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const list = hlsStorage.listLiveTasks;
    const listSpy = vi.spyOn(hlsStorage, "listLiveTasks").mockImplementationOnce(async () => {
      await gate;
      return list();
    });
    try {
      // 首条业务命令就是继续；错误或迟到的 START 也必须等待同一恢复屏障。
      let settled = false;
      const resume = send({ type: "OFFSCREEN_RESUME_LIVE", taskId }).then((result) => {
        settled = true;
        return result;
      });
      const duplicate = send({
        type: "OFFSCREEN_START_LIVE", taskId, tabId: 5,
        sourceUrl: record.sourceUrl, variantUri: "wrong.m3u8",
      });
      const before = await send({ type: "OFFSCREEN_SYNC_TASKS" }) as Snapshot;
      expect(await pendingDispatchIds()).toContain(taskId);
      expect(before.live.some(({ id }) => id === taskId)).toBe(false);
      expect(settled).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
      expect((await getLiveTask(taskId))?.status).toBe("paused");
      release();
      expect(await resume).toEqual({ ok: true });
      expect(await duplicate).toMatchObject({ ok: false, error: expect.stringContaining("重复派发") });
      expect(await pendingDispatchIds()).not.toContain(taskId);
      const after = await send({ type: "OFFSCREEN_SYNC_TASKS" }) as Snapshot;
      expect(after.live.find(({ id }) => id === taskId)?.status).toMatch(/^(observing|recording)$/);
      await waitUntil(() => lastLive(taskId)?.segments === 3);
      expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
        base.playlistUrl, `${BASE}/live-seg-0.ts`, `${BASE}/live-seg-1.ts`, `${BASE}/live-seg-2.ts`,
      ]);
      expect((await getLiveTask(taskId))?.variantUri).toBe("live.m3u8");
      expect(await send({ type: "OFFSCREEN_RESUME_LIVE", taskId })).toEqual({ ok: false, error: expect.any(String) });
    } finally {
      release();
      listSpy.mockRestore();
      await send({ type: "OFFSCREEN_STOP_LIVE", taskId });
    }
  });
});

describe("Offscreen 媒体请求拒绝", () => {
  it.each([
    ["hls", "manifest", 401],
    ["hls", "init", 403],
    ["dash", "manifest", 403],
    ["dash", "init", 401],
    ["live", "refresh", 401],
    ["live", "segment", 403],
  ] as const)("%s %s 的 HTTP %i 不重试或切换请求上下文", async (kind, stage, status) => {
    const taskId = `${kind}-${stage}-denied`;
    const sourceUrl = `${BASE}/denied.${kind === "dash" ? "mpd" : "m3u8"}`;
    const starts = { hls: "OFFSCREEN_START_TASK", dash: "OFFSCREEN_START_DASH_TASK", live: "OFFSCREEN_START_LIVE" };
    const read = { hls: lastHls, dash: lastDash, live: lastLive }[kind];
    const playlist = `#EXTM3U\n#EXT-X-TARGETDURATION:4\n${stage === "init" ? '#EXT-X-MAP:URI="init.mp4"\n' : ""}#EXTINF:4,\nseg.ts\n`;
    let manifestCalls = 0;
    let deniedCalls = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
      const headers = new Headers(options?.headers);
      expect(headers.has("Referer") || headers.has("Origin")).toBe(false);
      const url = String(input);
      if (url === sourceUrl) {
        manifestCalls++;
        if (stage !== "manifest" && (stage !== "refresh" || manifestCalls <= 2)) {
          return new Response(kind === "dash" ? MINI_MPD : playlist);
        }
      } else if (kind === "dash" && !url.endsWith("/init.mp4")) {
        // DASH may already have sent a sibling request by the time init is denied.
        return new Response("segment");
      }
      deniedCalls++;
      return new Response(null, { status });
    });
    expect(await send({ type: starts[kind], taskId, tabId: 5, sourceUrl })).toEqual({ ok: true });
    await waitUntil(() => read(taskId)?.status === "failed");
    expect(read(taskId)).toMatchObject({ error: expect.stringContaining(`HTTP ${status}`), retries: 0 });
    expect(deniedCalls).toBe(1);
    if (stage === "manifest" || (kind === "hls" && stage === "init")) {
      expect(fetch).toHaveBeenCalledTimes(stage === "manifest" ? 1 : 2);
    }
    expect(env.sent.filter(({ type }) => type === "ENSURE_MEDIA_REFERER" || type === "FETCH_MEDIA_VIA_PAGE")).toEqual([]);
  });
  it("直播刷新 HTTP 503 后重试，并在下一次 HTTP 403 停止", async () => {
    const taskId = "live-refresh-transient";
    const sourceUrl = `${BASE}/refresh.m3u8`;
    const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n";
    const mock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => new Response(playlist))
      .mockImplementationOnce(async () => new Response(playlist))
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementationOnce(async () => new Response(null, { status: 403 }));
    expect(await send({ type: "OFFSCREEN_START_LIVE", taskId, tabId: 5, sourceUrl })).toEqual({ ok: true });
    await waitUntil(() => lastLive(taskId)?.status === "failed");
    expect(lastLive(taskId)).toMatchObject({ error: expect.stringContaining("HTTP 403"), retries: 1 });
    expect(mock.mock.calls.map(([url]) => url)).toEqual(Array(4).fill(sourceUrl));
  });
});

describe("Offscreen 直播停止提交屏障", () => {
  const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1,\nlive-seg-0.ts\n#EXTINF:1,\nlive-seg-1.ts\n";

  function startLive(taskId: string, volumeSettings?: { enabled?: boolean; maxBytesMiB?: number; maxDurationMin?: number }) {
    return send({ type: "OFFSCREEN_START_LIVE", taskId, tabId: 5, sourceUrl: `${BASE}/live.m3u8`, volumeSettings });
  }

  function stopLive(taskId: string) {
    return send({ type: "OFFSCREEN_STOP_LIVE", taskId });
  }

  it("等待在途分片和停止事务，只保留提交成功的分片并共享停止回执", async () => {
    const taskId = "stop-live-segment-barrier";
    // 本用例验证单文件路径的停止屏障；分卷路径另有专门用例。
    const writeEntered = gate();
    const writeRelease = gate();
    const stopEntered = gate();
    const stopRelease = gate();
    const save = hlsStorage.saveSegments;
    const put = hlsStorage.putLiveTask;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).endsWith(".m3u8") ? new Response(playlist) : new Response(tsBytes(SEGMENT_BYTES))
    );
    const write = vi.spyOn(hlsStorage, "saveSegments").mockImplementationOnce(async (segments) => {
      writeEntered.open();
      await writeRelease.wait;
      return save(segments);
    });
    let stopWrites = 0;
    vi.spyOn(hlsStorage, "putLiveTask").mockImplementation(async (record) => {
      if (record.taskId === taskId && record.status === "stopped" && !record.merge) {
        stopWrites += 1;
        stopEntered.open();
        await stopRelease.wait;
      }
      return put(record);
    });

    try {
      expect(await startLive(taskId, { enabled: false })).toEqual({ ok: true });
      await writeEntered.wait;
      const requests = fetch.mock.calls.length;
      let replied = false;
      const first = stopLive(taskId).then((result) => { replied = true; return result; });
      const second = stopLive(taskId);
      expect(await send({ type: "OFFSCREEN_RESUME_LIVE", taskId })).toMatchObject({ ok: false });
      expect(await startLive(taskId)).toMatchObject({ ok: false });
      expect(replied).toBe(false);
      expect(stopWrites).toBe(0);
      expect(lastLive(taskId)?.status).not.toBe("stopped");

      writeRelease.open();
      await stopEntered.wait;
      expect((await getLiveTask(taskId))?.status).not.toBe("stopped");
      expect(lastLive(taskId)?.status).not.toBe("stopped");
      expect(replied).toBe(false);
      expect(write).toHaveBeenCalledTimes(1);
      stopRelease.open();
      expect(await Promise.all([first, second])).toEqual([{ ok: true }, { ok: true }]);
      expect(stopWrites).toBe(1);
      const record = await getLiveTask(taskId);
      expect(record).toMatchObject({ status: "stopped", stopReason: "user", recording: { phase: "stopped", stopReason: "user" }, segments: 1, bytes: SEGMENT_BYTES });
      expect(record?.video.index.records.map(({ identity }) => identity.mediaSequence)).toEqual([0]);
      expect(await hlsStorage.getSegments(taskId)).toHaveLength(1);
      expect(lastLive(taskId)).toMatchObject({ status: "stopped", segments: 1 });
      expect(fetch).toHaveBeenCalledTimes(requests);
      await send({ type: "OFFSCREEN_GET_LIVE_TASKS" });
      expect((await getLiveTask(taskId))?.export).toBeUndefined();
      expect(env.sent.filter((message) => message.type === "EXPORT_MERGED_BLOB")).toEqual([]);
      expect(await send({ type: "OFFSCREEN_MERGE_LIVE_TASK", taskId, outputFormat: "original" })).toEqual({ ok: true });
      await waitUntil(() => lastLive(taskId)?.export?.status === "saved");
    } finally {
      writeRelease.open();
      stopRelease.open();
      await stopLive(taskId);
    }
  });

  it("直播清单自然结束只提交终态，显式选择原格式后才保存", async () => {
    const taskId = "live-ended-await-format";
    let ended = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (!String(url).endsWith(".m3u8")) return new Response(tsBytes(SEGMENT_BYTES));
      const body = playlist.replace("TARGETDURATION:10", "TARGETDURATION:1");
      return new Response(ended ? `${body}#EXT-X-ENDLIST\n` : body);
    });
    try {
      expect(await startLive(taskId, { enabled: false })).toEqual({ ok: true });
      await waitUntil(() => lastLive(taskId)?.segments === 2);
      ended = true;
      await waitUntil(() => lastLive(taskId)?.status === "stopped");
      expect(await getLiveTask(taskId)).toMatchObject({ status: "stopped", segments: 2 });
      expect((await getLiveTask(taskId))?.export).toBeUndefined();
      expect(env.sent.filter((message) => message.type === "EXPORT_MERGED_BLOB")).toEqual([]);
      expect(await send({ type: "OFFSCREEN_MERGE_LIVE_TASK", taskId, outputFormat: "original" })).toEqual({ ok: true });
      expect(lastLive(taskId)).toMatchObject({ outputFormat: "original", export: { status: "saved" } });
      expect(env.sent.filter((message) => message.type === "EXPORT_MERGED_BLOB")).toHaveLength(1);
    } finally {
      await stopLive(taskId);
    }
  });

  it("分卷开启：封卷自动原格式保存，任务级导出被拒，末卷随停止封卷", async () => {
    const taskId = "live-volume-auto-save";
    // 首片 EXTINF 60s 达到 1min 阈值即封卷；次片 1s 留作未封末卷。
    const longPlaylist = "#EXTM3U\n#EXT-X-TARGETDURATION:60\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:60,\nlive-seg-0.ts\n#EXTINF:1,\nlive-seg-1.ts\n";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).endsWith(".m3u8") ? new Response(longPlaylist) : new Response(tsBytes(188))
    );
    const files = new Map<string, Blob>();
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage: { getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        getFileHandle: async (name: string) => {
          let chunks: ArrayBuffer[] = [];
          return {
            createWritable: async () => ({
              write: async (chunk: ArrayBuffer) => { chunks.push(chunk); },
              close: async () => { files.set(name, new Blob(chunks)); },
              abort: async () => { chunks = []; },
            }),
            getFile: async () => new File([files.get(name) ?? new Blob()], name),
          };
        },
        removeEntry: async (name: string) => { files.delete(name); },
      }),
    }) } } });
    try {
      expect(await startLive(taskId, { enabled: true, maxDurationMin: 1 })).toEqual({ ok: true });
      // 已封卷在录制中自动保存，无需用户操作。
      await waitUntil(() => lastLive(taskId)?.volumes?.[0]?.export?.status === "saved");
      expect(lastLive(taskId)?.volumes?.[0]).toMatchObject({ ordinal: 1, sealReason: "duration" });
      expect(await send({ type: "OFFSCREEN_RETRY_LIVE_VOLUME_SAVE", taskId, volumeOrdinal: 0 }))
        .toMatchObject({ ok: false });
      expect(await stopLive(taskId)).toEqual({ ok: true });
      await waitUntil(() => lastLive(taskId)?.volumes?.[1]?.export?.status === "saved" && !defaultTaskIoLock.isHeld(taskId));
      expect(files.size).toBe(0);
      expect(await send({ type: "OFFSCREEN_MERGE_LIVE_TASK", taskId, outputFormat: "original" }))
        .toEqual({ ok: false, error: "已分卷任务请逐卷保存" });
      const record = await getLiveTask(taskId);
      expect(record?.volumes?.map((volume) => volume.sealReason)).toEqual(["duration", "stop"]);
      expect(record?.volumes?.map((volume) => volume.export?.filename)).toEqual([
        expect.stringContaining("-v1.ts"), expect.stringContaining("-v2.ts"),
      ]);
      expect(record?.export).toBeUndefined();
      expect(env.sent.filter((message) => message.type === "EXPORT_MERGED_BLOB")).toHaveLength(2);
    } finally {
      try {
        await stopLive(taskId);
        await waitUntil(() => !defaultTaskIoLock.isHeld(taskId));
      } finally {
        if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
        else Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  }, 10_000);

  it.each([["8@8"], ["8"]])("MAP 范围 %s 与请求、入库内容一致，切回旧 MAP 时复用 init", async (secondRange) => {
    const taskId = `live-volume-map-range-${secondRange}`;
    const mixed = "#EXTM3U\n#EXT-X-TARGETDURATION:10\n" + ["8@0", secondRange, "8@0"].map((range, i) =>
      `#EXT-X-MAP:URI="init.mp4",BYTERANGE="${range}"\n#EXTINF:1,\nmedia-${i}.m4s\n`
    ).join("");
    const ranges: (string | null)[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
      const url = String(input);
      if (url.endsWith(".m3u8")) return new Response(mixed);
      if (url.endsWith("init.mp4")) {
        const range = new Headers(options?.headers).get("Range");
        ranges.push(range);
        const start = range === "bytes=0-7" ? 0 : 8;
        return new Response(new Uint8Array(8).fill(start), { status: 206, headers: { "Content-Range": `bytes ${start}-${start + 7}/16` } });
      }
      return new Response(new Uint8Array(8));
    });
    try {
      expect(await startLive(taskId, { enabled: true })).toEqual({ ok: true });
      await waitUntil(() => lastLive(taskId)?.segments === 3);
      expect(await stopLive(taskId)).toEqual({ ok: true });
      const stored = await getLiveTask(taskId);
      const indexes = stored?.volumes?.map((volume) => volume.initIndex);
      expect(indexes).toEqual([`map:["${BASE}/init.mp4",0,8]`, `map:["${BASE}/init.mp4",8,8]`, `map:["${BASE}/init.mp4",0,8]`]);
      expect(stored?.volumes?.map((volume) => volume.sealReason)).toEqual(["init", "init", "stop"]);
      expect(stored?.bytes).toBe(40);
      expect(ranges).toEqual(["bytes=0-7", "bytes=8-15"]);
      const inits = (await hlsStorage.getSegments(taskId)).filter((item) => item.type === "init");
      expect(inits).toHaveLength(2);
      for (const [i, index] of indexes!.entries()) {
        const init = inits.find((item) => item.index === index)!;
        expect([...new Uint8Array(await init.blob.arrayBuffer())]).toEqual(Array(8).fill(i === 1 ? 8 : 0));
      }
    } finally {
      await stopLive(taskId);
      await waitUntil(() => !defaultTaskIoLock.isHeld(taskId));
    }
  });

  it("等待初始化元数据，即使旧写入失败也尝试提交；终态失败可重试且不放行新工作", async () => {
    const taskId = "stop-live-retry";
    const initialEntered = gate();
    const initialRelease = gate();
    const put = hlsStorage.putLiveTask;
    let stopAttempts = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(playlist));
    vi.spyOn(hlsStorage, "putLiveTask").mockImplementation(async (record) => {
      if (record.taskId === taskId && record.status === "observing") {
        initialEntered.open();
        await initialRelease.wait;
        throw new Error("old write failed");
      }
      if (record.taskId === taskId && record.status === "stopped" && ++stopAttempts === 1) {
        throw new Error("stop write failed");
      }
      return put(record);
    });

    try {
      await startLive(taskId);
      await initialEntered.wait;
      const first = stopLive(taskId);
      await Promise.resolve();
      expect(stopAttempts).toBe(0);
      initialRelease.open();
      expect(await first).toMatchObject({ ok: false, error: expect.stringContaining("stop write failed") });
      expect(lastLive(taskId)).toMatchObject({ status: "observing", error: expect.stringContaining("请重试停止") });
      expect(await getLiveTask(taskId)).toBeUndefined();
      expect(await startLive(taskId)).toMatchObject({ ok: false });
      expect(await send({ type: "OFFSCREEN_PAUSE_LIVE", taskId })).toMatchObject({ ok: false });
      expect(await send({ type: "OFFSCREEN_RESUME_LIVE", taskId })).toMatchObject({ ok: false });
      expect(await stopLive(taskId)).toEqual({ ok: true });
      expect(await getLiveTask(taskId)).toMatchObject({ status: "stopped", stopReason: "user", segments: 0, video: { index: { records: [] } } });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      initialRelease.open();
      await stopLive(taskId);
    }
  });

  it("启动清单未返回时停止会取消请求，且不等待网络或启动下一次抓取", async () => {
    const taskId = "stop-live-starting";
    const fetchRelease = gate();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await fetchRelease.wait;
      return new Response(playlist);
    });
    const variantUri = `${BASE}/selected.m3u8`;
    try {
      expect(await send({ type: "OFFSCREEN_START_LIVE", taskId, tabId: 5, sourceUrl: `${BASE}/live.m3u8`, variantUri })).toEqual({ ok: true });
      expect(lastLive(taskId)?.status).toBe("starting");
      expect(await stopLive(taskId)).toEqual({ ok: true });
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(await getLiveTask(taskId)).toMatchObject({ status: "stopped", stopReason: "user", variantUri, segments: 0 });
      fetchRelease.open();
      await send({ type: "OFFSCREEN_GET_LIVE_TASKS" });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(lastLive(taskId)?.status).toBe("stopped");
    } finally {
      fetchRelease.open();
      await stopLive(taskId);
    }
  });
});

describe("V0.3.4 退出提交屏障", () => {
  const hlsPlaylist = "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:1,\nseg-0.ts\n#EXTINF:1,\nseg-1.ts\n";

  function startHls(taskId: string) {
    return send({
      type: "OFFSCREEN_START_TASK",
      taskId,
      tabId: 5,
      sourceUrl: `${BASE}/video.m3u8`,
    });
  }

  function startDash(taskId: string) {
    return send({
      type: "OFFSCREEN_START_DASH_TASK",
      taskId,
      tabId: 5,
      sourceUrl: `${BASE}/dash/manifest.mpd`,
    });
  }

  function installFetch(): void {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith(".m3u8")) return new Response(hlsPlaylist);
      if (url.includes("manifest.mpd")) return new Response(MINI_MPD);
      if (url.includes("init.mp4")) {
        return new Response(new Blob([initSegment("v")]));
      }
      if (url.endsWith(".ts")) return new Response(tsBytes(SEGMENT_BYTES));
      return new Response(new Blob([mediaSegment(url)]));
    });
  }

  it("HLS 取消等待在途分片写入，回执后不留下孤儿分片", async () => {
    const taskId = "exit-hls-cancel";
    const writeEntered = gate();
    const writeRelease = gate();
    const save = hlsStorage.saveSegments;
    installFetch();
    vi.spyOn(hlsStorage, "saveSegments").mockImplementationOnce(
      async (segments) => {
        writeEntered.open();
        await writeRelease.wait;
        return save(segments);
      }
    );

    try {
      expect(await startHls(taskId)).toEqual({ ok: true });
      await writeEntered.wait;

      let replied = false;
      const canceling = send({
        type: "OFFSCREEN_CANCEL_TASK",
        taskId,
      }).then((result) => {
        replied = true;
        return result;
      });

      await delay(30);
      expect(replied).toBe(false);
      expect(await getTask(taskId)).toMatchObject({ status: "downloading" });

      writeRelease.open();
      expect(await canceling).toEqual({ ok: true });
      expect(await getTask(taskId)).toBeUndefined();
      expect(await hlsStorage.getSegments(taskId)).toHaveLength(0);

      // 回执之后迟到写入不得复活分片
      await delay(50);
      expect(await hlsStorage.getSegments(taskId)).toHaveLength(0);
    } finally {
      writeRelease.open();
    }
  }, 10_000);

  it("HLS 首次元数据提交挂起时暂停，回执等待提交且终态不回跳", async () => {
    const taskId = "exit-hls-pause-commit";
    const commitEntered = gate();
    const commitRelease = gate();
    const put = hlsStorage.putTask;
    let gated = false;

    installFetch();
    vi.spyOn(hlsStorage, "putTask").mockImplementation(async (record) => {
      if (
        record.taskId === taskId &&
        record.status === "downloading" &&
        !gated
      ) {
        gated = true;
        commitEntered.open();
        await commitRelease.wait;
      }
      return put(record);
    });

    try {
      expect(await startHls(taskId)).toEqual({ ok: true });
      await commitEntered.wait;
      const fetchCalls = vi.mocked(globalThis.fetch).mock.calls.length;

      let replied = false;
      const pausing = send({
        type: "OFFSCREEN_PAUSE_TASK",
        taskId,
      }).then((result) => {
        replied = true;
        return result;
      });

      await delay(30);
      expect(replied).toBe(false);

      commitRelease.open();
      expect(await pausing).toEqual({ ok: true });

      // 首次提交期间已暂停：恢复后不得再启动下载
      expect(vi.mocked(globalThis.fetch).mock.calls).toHaveLength(fetchCalls);
      expect(await getTask(taskId)).toMatchObject({ status: "paused" });
      expect(lastHls(taskId)?.status).toBe("paused");

      // 终态不回跳：暂停回执后不再出现新的状态广播
      const events = env.sent.length;
      await delay(50);
      expect(env.sent).toHaveLength(events);
    } finally {
      commitRelease.open();
    }
  }, 10_000);

  it("DASH 暂停等待在途分片与快照写入，确认后不回跳下载中", async () => {
    const taskId = "exit-dash-pause";
    const writeEntered = gate();
    const writeRelease = gate();
    const save = hlsStorage.saveSegments;

    installFetch();
    vi.spyOn(hlsStorage, "saveSegments").mockImplementationOnce(
      async (segments) => {
        writeEntered.open();
        await writeRelease.wait;
        return save(segments);
      }
    );

    try {
      expect(await startDash(taskId)).toEqual({ ok: true });
      await writeEntered.wait;

      let replied = false;
      const pausing = send({
        type: "OFFSCREEN_PAUSE_DASH_TASK",
        taskId,
      }).then((result) => {
        replied = true;
        return result;
      });

      await delay(30);
      expect(replied).toBe(false);

      writeRelease.open();
      expect(await pausing).toEqual({ ok: true });
      expect(lastDash(taskId)?.status).toBe("paused");
      expect(await hlsStorage.getDashTask(taskId)).toMatchObject({
        status: "paused",
      });

      // 旧轮次的进度 / 终态不得在暂停回执后覆盖
      const events = env.sent.length;
      await delay(50);
      expect(env.sent).toHaveLength(events);
      expect(lastDash(taskId)?.status).toBe("paused");
    } finally {
      writeRelease.open();
    }
  }, 10_000);

  it("DASH 取消等待在途分片写入，回执后清理分片并提交取消终态", async () => {
    const taskId = "exit-dash-cancel";
    const writeEntered = gate();
    const writeRelease = gate();
    const save = hlsStorage.saveSegments;

    installFetch();
    vi.spyOn(hlsStorage, "saveSegments").mockImplementationOnce(
      async (segments) => {
        writeEntered.open();
        await writeRelease.wait;
        return save(segments);
      }
    );

    try {
      expect(await startDash(taskId)).toEqual({ ok: true });
      await writeEntered.wait;

      let replied = false;
      const canceling = send({
        type: "OFFSCREEN_CANCEL_DASH_TASK",
        taskId,
      }).then((result) => {
        replied = true;
        return result;
      });

      await delay(30);
      expect(replied).toBe(false);

      writeRelease.open();
      expect(await canceling).toEqual({ ok: true });
      expect(await hlsStorage.getDashTask(taskId)).toMatchObject({
        status: "canceled",
      });
      expect(await hlsStorage.getSegments(taskId)).toHaveLength(0);

      // 回执之后迟到写入不得把分片写回
      await delay(50);
      expect(await hlsStorage.getSegments(taskId)).toHaveLength(0);
    } finally {
      writeRelease.open();
    }
  }, 10_000);
});

describe("V0.3.3-F3 Offscreen 真实入口并发与失败语义", () => {
  it("两个 HLS 合并请求同时到达时只执行一个", async () => {
    const taskId = "f3-hls-merge";
    await seedHls(taskId);
    env.gates.exportDelayMs = 80;

    const [first, second] = await Promise.all([
      send({ type: "OFFSCREEN_MERGE_TASK", taskId }),
      send({ type: "OFFSCREEN_MERGE_TASK", taskId }),
    ]);

    const results = [first, second] as { ok?: boolean; error?: string }[];
    const ok = results.filter((item) => item?.ok === true);
    const rejected = results.filter(
      (item) => item?.ok === false && item?.error === "任务正在合并或导出"
    );
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });

  it("两个 DASH 合并请求同时到达时只执行一个", async () => {
    const taskId = "f3-dash-merge";
    await seedDash(taskId);
    env.gates.exportDelayMs = 80;

    const [first, second] = await Promise.all([
      send({ type: "OFFSCREEN_MERGE_DASH_TASK", taskId }),
      send({ type: "OFFSCREEN_MERGE_DASH_TASK", taskId }),
    ]);

    const results = [first, second] as { ok?: boolean; error?: string }[];
    const ok = results.filter((item) => item?.ok === true);
    const rejected = results.filter(
      (item) => item?.ok === false && item?.error === "任务正在合并或导出"
    );
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });

  it("两个 Live 合并请求同时到达时只执行一个", async () => {
    const taskId = "f3-live-merge";
    await seedLive(taskId);
    env.gates.exportDelayMs = 80;

    const [first, second] = await Promise.all([
      send({ type: "OFFSCREEN_MERGE_LIVE_TASK", taskId, outputFormat: "original" }),
      send({ type: "OFFSCREEN_MERGE_LIVE_TASK", taskId, outputFormat: "original" }),
    ]);

    const results = [first, second] as { ok?: boolean; error?: string }[];
    const ok = results.filter((item) => item?.ok === true);
    const rejected = results.filter(
      (item) => item?.ok === false && item?.error === "任务正在合并或导出"
    );
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });

  it("转封装超过用户输入预算后仍可从缓存保存原始 TS", async () => {
    const taskId = "hls-budget-original-ts";
    await seedHls(taskId);
    await saveSegments([hlsSegment(taskId, "media", 0, `${BASE}/s0.ts`, (Math.floor(1024 * 1024 / 188) + 1) * 188)]);
    env.gates.budget = async () => ({ ok: true, budget: { input: 1 } });
    expect(await send({ type: "OFFSCREEN_MERGE_TASK", taskId, outputFormat: "mp4" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("累计 TS 输入字节上限") });
    expect(env.sent).toContainEqual({ type: "GET_TS_EXPORT_BUDGET", documentId: "offscreen-concurrency-test" });
    expect(env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB")).toHaveLength(0);
    expect(await send({ type: "OFFSCREEN_SAVE_HLS_ORIGINAL_TS", taskId })).toMatchObject({ ok: true });
    expect(await getTask(taskId)).toMatchObject({ outputFormat: "original", export: { status: "saved" } });
  });

  it.each(["hls", "live"] as const)("%s 预算未回包时取消可收尾解锁，晚回包不影响新尝试", async (engine) => {
    const taskId = `${engine}-cancel-blocked-ts`;
    await (engine === "hls" ? seedHls : seedLive)(taskId);
    const read = () => engine === "hls" ? getTask(taskId) : getLiveTask(taskId);
    const before = await read();
    const segments = async () => (await hlsStorage.getSegments(taskId)).map(({ index, size }) => ({ index, size }));
    const beforeSegments = await segments();
    const request = { type: engine === "hls" ? "OFFSCREEN_MERGE_TASK" : "OFFSCREEN_MERGE_LIVE_TASK", taskId, outputFormat: "mp4" };
    const entered = gate();
    const blocked = gate();
    env.gates.budget = async () => {
      entered.open();
      await blocked.wait;
      return { ok: true };
    };
    const current = async () => {
      const snapshot = await send({ type: "OFFSCREEN_SYNC_TASKS" }) as Record<typeof engine, Array<{ id: string; tsExportAttempt?: { id: string; cancellable: boolean } }>>;
      return snapshot[engine].find(task => task.id === taskId)?.tsExportAttempt;
    };
    const exporting = send(request);
    await entered.wait;
    const attempt = await current();
    expect(attempt).toEqual({ id: expect.any(String), cancellable: true });
    const canceledId = attempt!.id;
    const cancel = { type: "OFFSCREEN_CANCEL_TS_EXPORT", engine, taskId, attemptId: canceledId };
    expect(await send({ ...cancel, attemptId: "stale" })).toMatchObject({ ok: false });
    expect(await send({ ...cancel, engine: engine === "hls" ? "live" : "hls" })).toMatchObject({ ok: false });
    expect(await send(cancel)).toEqual({ ok: true });
    expect(await send(cancel)).toMatchObject({ ok: false });
    expect(await exporting).toEqual({ ok: true });
    expect(await current()).toBeUndefined();
    expect((await read())?.merge).toEqual(before?.merge);
    expect((await read())?.export).toEqual(before?.export);
    expect(await segments()).toEqual(beforeSegments);
    expect(env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB")).toHaveLength(0);

    const nextEntered = gate();
    const nextBlocked = gate();
    env.gates.budget = async () => {
      nextEntered.open();
      await nextBlocked.wait;
      throw new Error("第二次尝试的预算回包迟到");
    };
    const next = send(request);
    try {
      await nextEntered.wait;
      const active = await current();
      expect(active).toEqual({ id: expect.any(String), cancellable: true });
      expect(active?.id).not.toBe(canceledId);
      blocked.open();
      expect(await send(cancel)).toMatchObject({ ok: false });
      expect(await current()).toEqual(active);
      expect(await send({ ...cancel, attemptId: active!.id })).toEqual({ ok: true });
      expect(await next).toEqual({ ok: true });
      expect(await current()).toBeUndefined();
      expect((await read())?.merge).toEqual(before?.merge);
      expect((await read())?.export).toEqual(before?.export);
      expect(await segments()).toEqual(beforeSegments);
      env.gates.budget = async () => ({ ok: false, error: "预算读取失败" });
      nextBlocked.open();
      expect(await send(request)).toMatchObject({ ok: false, error: expect.stringContaining("预算读取失败") });
      expect(await current()).toBeUndefined();
    } finally {
      blocked.open();
      nextBlocked.open();
      await next;
    }
    expect(env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB")).toHaveLength(0);
  });

  it.each(["hls", "live"] as const)("%s 最后一片已读时取消仍不派发，转封装退出后才允许重试", async (engine) => {
    const taskId = `${engine}-cancel-after-last-part`;
    await (engine === "hls" ? seedHls : seedLive)(taskId);
    const read = () => engine === "hls" ? getTask(taskId) : getLiveTask(taskId);
    const before = await read();
    const beforeSegments = (await hlsStorage.getSegments(taskId)).map(({ index, size }) => ({ index, size }));
    const current = () => engine === "hls" ? lastHls(taskId) : lastLive(taskId);
    const request = { type: engine === "hls" ? "OFFSCREEN_MERGE_TASK" : "OFFSCREEN_MERGE_LIVE_TASK", taskId, outputFormat: "mp4" };
    const entered = gate();
    const blocked = gate();
    const product = new Blob([concat([initSegment("v"), mediaSegment("v")])], { type: "video/mp4" });
    let partsRead = 0;
    let signal: AbortSignal | undefined;
    const mux = vi.spyOn(tsTransmux, "transmuxTsToMp4").mockImplementationOnce(async (parts, options) => {
      signal = options?.signal;
      for await (const _ of parts) partsRead++;
      entered.open();
      await blocked.wait;
      return product;
    }).mockResolvedValue(product);
    const dispatches = () => env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB");
    const exporting = send(request);
    try {
      await entered.wait;
      expect(partsRead).toBe(beforeSegments.length);
      const cancel = { type: "OFFSCREEN_CANCEL_TS_EXPORT", engine, taskId, attemptId: current()?.tsExportAttempt?.id };
      expect(await send(cancel)).toEqual({ ok: true });
      expect(signal?.aborted).toBe(true);
      expect(current()?.tsExportAttempt?.cancellable).toBe(false);
      expect(await send(cancel)).toMatchObject({ ok: false });
      expect(await send(request)).toMatchObject({ ok: false, error: "任务正在合并或导出" });
      expect(await send({ type: engine === "hls" ? "OFFSCREEN_DELETE_TASK" : "OFFSCREEN_DELETE_LIVE_TASK", taskId }))
        .toMatchObject({ ok: false, error: "任务正在保存或合并，不能删除" });
      expect(dispatches()).toHaveLength(0);
    } finally {
      blocked.open();
      expect(await exporting).toEqual({ ok: true });
    }
    expect(current()?.tsExportAttempt).toBeUndefined();
    expect((await read())?.merge).toEqual(before?.merge);
    expect((await read())?.export).toEqual(before?.export);
    expect((await hlsStorage.getSegments(taskId)).map(({ index, size }) => ({ index, size }))).toEqual(beforeSegments);
    expect(dispatches()).toHaveLength(0);
    expect(await send(request)).toEqual({ ok: true });
    expect(mux).toHaveBeenCalledTimes(2);
    expect(dispatches()).toHaveLength(1);
    expect(await send(request)).toMatchObject({ ok: false });
    expect(dispatches()).toHaveLength(1);
  });

  it.each(["hls", "live"] as const)("%s 仅落库的重试先恢复任务，写入保存意图前关掉取消", async (engine) => {
    const taskId = `${engine}-cold-ts-save-cutoff`;
    const read = engine === "hls" ? getTask : getLiveTask;
    await (engine === "hls" ? seedHls : seedLive)(taskId, false);
    if (engine === "hls") await putTask({ ...(await getTask(taskId))!, outputFormat: "mp4" });
    else await putLiveTask({ ...(await getLiveTask(taskId))!, outputFormat: "mp4" });
    const current = () => engine === "hls" ? lastHls(taskId) : lastLive(taskId);
    const mux = vi.spyOn(tsTransmux, "transmuxTsToMp4").mockResolvedValue(new Blob([concat([initSegment("v"), mediaSegment("v")])], { type: "video/mp4" }));
    const entered = gate();
    const blocked = gate();
    const checkIntent = async (record: Parameters<typeof putTask>[0] | StoredLiveTask) => {
      if (record.taskId === taskId && record.export?.status === "saving") {
        entered.open();
        await blocked.wait;
      }
    };
    const putHls = putTask;
    const putLive = putLiveTask;
    if (engine === "hls") vi.spyOn(hlsStorage, "putTask").mockImplementation(async record => { await checkIntent(record); await putHls(record); });
    else vi.spyOn(hlsStorage, "putLiveTask").mockImplementation(async record => { await checkIntent(record); await putLive(record); });
    const dispatches = () => env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB");
    const request = { type: engine === "hls" ? "OFFSCREEN_EXPORT_TASK" : "OFFSCREEN_EXPORT_LIVE_TASK", taskId };
    const saving = send(request);
    try {
      await entered.wait;
      await waitUntil(() => current()?.tsExportAttempt?.cancellable === false);
      const attempt = current()!.tsExportAttempt!;
      expect((await read(taskId))?.export?.status).not.toBe("saving");
      expect(dispatches()).toHaveLength(0);
      expect(await send({ type: "OFFSCREEN_CANCEL_TS_EXPORT", engine, taskId, attemptId: attempt.id })).toMatchObject({ ok: false });
      expect(await send(request)).toMatchObject({ ok: false, error: "任务正在合并或导出" });
      expect(dispatches()).toHaveLength(0);
      expect(env.sent).toContainEqual(expect.objectContaining({
        documentId: "offscreen-concurrency-test",
        task: expect.objectContaining({ id: taskId, tsExportAttempt: { id: attempt.id, cancellable: true } }),
      }));
    } finally {
      blocked.open();
      expect(await saving).toEqual({ ok: true });
    }
    expect(mux).toHaveBeenCalledTimes(1);
    expect(mux).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ maxInputBytes: tsTransmux.DEFAULT_MAX_INPUT_BYTES, signal: expect.any(AbortSignal) }));
    expect(dispatches()).toHaveLength(1);
    expect((await read(taskId))?.export?.status).toBe("saved");
    expect(current()?.tsExportAttempt).toBeUndefined();
    const updates = env.sent.flatMap(({ task }) => task?.id === taskId ? [task] : []);
    const firstAttempt = updates.findIndex(task => "tsExportAttempt" in task && task.tsExportAttempt?.cancellable);
    expect(firstAttempt).toBeGreaterThanOrEqual(0);
    const times = updates.slice(firstAttempt).map(task => task.updatedAt);
    expect(times.every((time, index) => index === 0 || time > times[index - 1])).toBe(true);
  });

  it.each(["hls", "live"] as const)("%s 只有转封装失败才允许显式保存原始 TS，且不会重复派发", async (kind) => {
    const taskId = `${kind}-original-ts-fallback`;
    if (kind === "hls") await seedHls(taskId);
    else await seedLive(taskId);
    const read = () => kind === "hls" ? getTask(taskId) : getLiveTask(taskId);
    const fallback = { type: kind === "hls" ? "OFFSCREEN_SAVE_HLS_ORIGINAL_TS" : "OFFSCREEN_SAVE_LIVE_ORIGINAL_TS", taskId };
    const merge = { type: kind === "hls" ? "OFFSCREEN_MERGE_TASK" : "OFFSCREEN_MERGE_LIVE_TASK", taskId, outputFormat: "mp4" };
    const dispatches = () => env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB");
    const fetch = vi.spyOn(globalThis, "fetch");
    expect(await send(fallback)).toMatchObject({ ok: false });
    expect(await send(merge)).toMatchObject({ ok: false });
    expect(await read()).toMatchObject({ outputFormat: "mp4", merge: { status: "failed", failureStage: "transmux" } });
    expect(dispatches()).toHaveLength(0);

    // 内存仍是转封装失败，但锁内必须核对持久化的最新保存结果。
    const checkPersistedSave = async <T extends { export?: HlsExportState }>(record: T, write: (patch: T) => Promise<void>) => {
      const states: HlsExportState[] = [
        { status: "unknown", updatedAt: 3, filename: "pending.mp4" },
        { status: "failed", updatedAt: 3, filename: "interrupted.mp4", startedAt: 3 },
        { status: "failed", updatedAt: 3, error: "保存意图写入失败" },
      ];
      for (const state of states) {
        await write({ ...record, export: state });
        expect(await send(fallback)).toMatchObject({ ok: false });
      }
      await write(record);
    };
    if (kind === "hls") await checkPersistedSave((await getTask(taskId))!, putTask);
    else await checkPersistedSave((await getLiveTask(taskId))!, putLiveTask);
    expect(dispatches()).toHaveLength(0);

    env.gates.exportDelayMs = 50;
    const results = await Promise.all([send(fallback), send(fallback)]);
    expect(results.filter((result) => (result as { ok: boolean }).ok)).toHaveLength(1);
    expect(dispatches()).toHaveLength(1);
    expect(await read()).toMatchObject({ outputFormat: "original", export: { status: "saved", filename: expect.stringMatching(/\.ts$/) } });
    expect(await send(fallback)).toMatchObject({ ok: false });
    expect(dispatches()).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["hls", "live"] as const)("%s 保存意图写入失败时不派发，保留分片与已选格式供重试", async (kind) => {
    const taskId = `${kind}-save-intent-write-failure`;
    if (kind === "hls") await seedHls(taskId);
    else await seedLive(taskId);
    const putHls = hlsStorage.putTask;
    const putLive = hlsStorage.putLiveTask;
    const checkIntent = (record: Parameters<typeof putTask>[0] | StoredLiveTask) => {
      if (record.taskId === taskId && record.export?.status === "saving") {
        throw new Error("save intent write failed");
      }
    };
    const writer = kind === "hls"
      ? vi.spyOn(hlsStorage, "putTask").mockImplementation(async (record) => {
          checkIntent(record);
          await putHls(record);
        })
      : vi.spyOn(hlsStorage, "putLiveTask").mockImplementation(async (record) => {
          checkIntent(record);
          await putLive(record);
        });
    const request = {
      type: kind === "hls" ? "OFFSCREEN_MERGE_TASK" : "OFFSCREEN_MERGE_LIVE_TASK",
      taskId,
      outputFormat: "original",
    };
    const read = () => kind === "hls" ? getTask(taskId) : getLiveTask(taskId);
    const dispatches = () => env.sent.filter((message) => message.type === "EXPORT_MERGED_BLOB");
    const segments = await hlsStorage.getSegments(taskId);
    expect(segments.length).toBeGreaterThan(0);
    expect(await send(request)).toMatchObject({ ok: false, error: expect.stringContaining("save intent write failed") });
    expect(dispatches()).toHaveLength(0);
    expect(await read()).toMatchObject({ outputFormat: "original" });
    expect((await read())?.export?.status).not.toBe("saving");
    expect((await hlsStorage.getSegments(taskId)).map(({ index, size }) => ({ index, size })))
      .toEqual(segments.map(({ index, size }) => ({ index, size })));

    writer.mockRestore();
    expect(await send(request)).toEqual({ ok: true });
    expect(dispatches()).toHaveLength(1);
  });

  it("DASH 保存意图未落库时不派发，恢复写入后可重试", async () => {
    const taskId = "dash-save-intent-write-failure";
    await seedDash(taskId, "手改标题");
    const initialExport = (await hlsStorage.getDashTask(taskId))?.export;
    expect(initialExport).toMatchObject({ status: "failed", filename: "VideoDownloader/手改标题.mp4" });
    const put = hlsStorage.putDashTask;
    const writer = vi.spyOn(hlsStorage, "putDashTask").mockImplementation(async (record) => {
      if (record.taskId === taskId && record.export?.status === "saving") throw new Error("save intent write failed");
      await put(record);
    });
    try {
      expect(await send({ type: "OFFSCREEN_MERGE_DASH_TASK", taskId })).toMatchObject({
        ok: false, error: expect.stringContaining("save intent write failed"),
      });
      expect(lastDash(taskId)?.export?.status).toBe("failed");
      expect(env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB")).toHaveLength(0);
    } finally {
      writer.mockRestore();
    }
    expect(await send({ type: "OFFSCREEN_EXPORT_DASH_TASK", taskId })).toEqual({ ok: true });
    const saved = await hlsStorage.getDashTask(taskId);
    expect(saved).toMatchObject({ filenameStem: "手改标题", export: { status: "saved", filename: initialExport?.filename } });
    expect(saved?.export?.attemptUrl).not.toBe(initialExport?.attemptUrl);
    expect(env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB")).toEqual([
      expect.objectContaining({ filename: initialExport?.filename, url: saved?.export?.attemptUrl }),
    ]);
  });

  it.each(["hls", "live", "dash"] as const)("%s 保存完成后写回可信回执，不覆盖请求名", async (kind) => {
    const taskId = `${kind}-receipt-success`;
    const [seed, type, read] = {
      hls: [seedHls, "OFFSCREEN_MERGE_TASK", getTask],
      live: [seedLive, "OFFSCREEN_MERGE_LIVE_TASK", getLiveTask],
      dash: [seedDash, "OFFSCREEN_MERGE_DASH_TASK", hlsStorage.getDashTask],
    }[kind] as [typeof seedHls, string, typeof getTask | typeof getLiveTask | typeof hlsStorage.getDashTask];
    await seed(taskId);
    env.gates.exportResult = { ok: true, chromeDownloadId: 77, actualFilename: "clip (1).mp4" };
    expect(await send({ type, taskId })).toEqual({ ok: true });
    const request = env.sent.find((message) => message.type === "EXPORT_MERGED_BLOB") as (SentMessage & { filename: string }) | undefined;
    expect(request?.filename).toBeTruthy();
    expect((await read(taskId))?.export).toMatchObject({
      status: "saved", filename: request?.filename, chromeDownloadId: 77, actualFilename: "clip (1).mp4",
    });
    const retry = { hls: "OFFSCREEN_EXPORT_TASK", live: "OFFSCREEN_EXPORT_LIVE_TASK", dash: "OFFSCREEN_EXPORT_DASH_TASK" }[kind];
    const confirm = { hls: "OFFSCREEN_CONFIRM_EXPORT_TASK", live: "OFFSCREEN_CONFIRM_EXPORT_LIVE_TASK", dash: "OFFSCREEN_CONFIRM_EXPORT_DASH_TASK" }[kind];
    expect(await send({ type: confirm, taskId })).toEqual({ ok: true });
    expect(await send({ type: retry, taskId })).toEqual({ ok: true });
    expect(env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB")).toHaveLength(1);
    expect(env.sent.filter(({ type }) => type === "RECONCILE_MERGED_EXPORT")).toHaveLength(0);
  });

  it.each([
    ["live", seedLive, "OFFSCREEN_MERGE_LIVE_TASK", "OFFSCREEN_CONFIRM_EXPORT_LIVE_TASK", "OFFSCREEN_EXPORT_LIVE_TASK", getLiveTask],
    ["dash", seedDash, "OFFSCREEN_MERGE_DASH_TASK", "OFFSCREEN_CONFIRM_EXPORT_DASH_TASK", "OFFSCREEN_EXPORT_DASH_TASK", hlsStorage.getDashTask],
  ] as const)("%s 确认失败后必须另行重试保存", async (kind, seed, merge, confirm, retry, read) => {
    const taskId = `${kind}-confirm-before-retry`;
    await seed(taskId);
    env.gates.exportResult = undefined;
    expect(await send({ type: merge, taskId })).toMatchObject({ ok: false });
    expect((await read(taskId))?.export?.status).toBe("unknown");
    env.gates.reconcileResult = { status: "failed", chromeDownloadId: 81, error: "原生下载已中断" };
    const count = (type: string) => env.sent.filter((message) => message.type === type).length;
    expect(await send({ type: retry, taskId })).toEqual({ ok: false, error: "请先确认保存结果" });
    expect(count("RECONCILE_MERGED_EXPORT")).toBe(0);
    expect(await send({ type: confirm, taskId })).toEqual({ ok: true });
    expect((await read(taskId))?.export?.status).toBe("failed");
    expect(count("RECONCILE_MERGED_EXPORT")).toBe(1);
    expect(count("EXPORT_MERGED_BLOB")).toBe(1);
    env.gates.exportResult = { ok: true };
    expect(await send({ type: retry, taskId })).toEqual({ ok: true });
    expect(count("EXPORT_MERGED_BLOB")).toBe(2);
  });

  it("DASH 丢回执或终态写入失败都保持待确认，不重新派发", async () => {
    const taskId = "dash-save-result-write-failure";
    const missingId = "dash-save-receipt-missing";
    await seedDash(taskId);
    await seedDash(missingId);
    env.gates.exportResult = undefined;
    expect(await send({ type: "OFFSCREEN_MERGE_DASH_TASK", taskId: missingId })).toMatchObject({ ok: false });
    expect((await hlsStorage.getDashTask(missingId))?.export?.status).toBe("unknown");

    env.gates.exportResult = { ok: true, chromeDownloadId: 79, actualFilename: "clip (2).mp4" };
    const put = hlsStorage.putDashTask;
    const writer = vi.spyOn(hlsStorage, "putDashTask").mockImplementation(async (record) => {
      if (record.taskId === taskId && record.export?.status === "saved") throw new Error("result write failed");
      await put(record);
    });
    try {
      expect(await send({ type: "OFFSCREEN_MERGE_DASH_TASK", taskId })).toMatchObject({ ok: false });
      expect((await hlsStorage.getDashTask(taskId))?.export).toMatchObject({ status: "unknown", chromeDownloadId: 79 });
      expect(await send({ type: "OFFSCREEN_EXPORT_DASH_TASK", taskId })).toMatchObject({ ok: false });
      expect(env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB")).toHaveLength(2);
    } finally {
      writer.mockRestore();
    }
  });

  it("合并期间请求删除必须被拒绝", async () => {
    const taskId = "f3-del-during-merge";
    await seedHls(taskId);
    env.gates.mergeDelayMs = 80;

    const merging = send({ type: "OFFSCREEN_MERGE_TASK", taskId });
    await delay(15);
    const deleted = (await send({
      type: "OFFSCREEN_DELETE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(deleted).toEqual({
      ok: false,
      error: "任务正在保存或合并，不能删除",
    });
    expect(await merging).toEqual({ ok: true });
    expect(lastHls(taskId)?.merge?.status).toBe("merged");
  });

  it("导出期间请求删除必须被拒绝", async () => {
    const taskId = "f3-del-during-export";
    await seedHls(taskId);
    env.gates.exportResult = { ok: false, error: "retryable save failure" };
    await send({ type: "OFFSCREEN_MERGE_TASK", taskId });
    expect(lastHls(taskId)?.export?.status).toBe("failed");

    env.gates.exportResult = { ok: true };
    env.gates.exportDelayMs = 80;
    const exporting = send({ type: "OFFSCREEN_EXPORT_TASK", taskId });
    await waitUntil(() => lastHls(taskId)?.export?.status === "saving");
    const deleted = (await send({
      type: "OFFSCREEN_DELETE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(deleted).toEqual({
      ok: false,
      error: "任务正在保存或合并，不能删除",
    });
    expect(await exporting).toEqual({ ok: true });
    expect(lastHls(taskId)?.id).toBe(taskId);
  });

  it("删除期间请求导出必须被拒绝", async () => {
    const taskId = "f3-export-during-delete";
    await seedHls(taskId);
    await send({ type: "OFFSCREEN_MERGE_TASK", taskId });

    env.gates.deleteDelayMs = 80;
    const deleting = send({ type: "OFFSCREEN_DELETE_TASK", taskId });
    await delay(15);
    const exported = (await send({
      type: "OFFSCREEN_EXPORT_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(exported).toEqual({
      ok: false,
      error: "任务正在删除，不能合并或导出",
    });
    expect(await deleting).toEqual({ ok: true });
  });

  it("HLS 自动导出失败时合并入口返回失败，保留产物且允许重新导出", async () => {
    const taskId = "f3-hls-export-fail";
    await seedHls(taskId);
    env.gates.exportResult = {
      ok: false,
      error: "模拟浏览器下载失败",
    };

    const result = (await send({
      type: "OFFSCREEN_MERGE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(result).toEqual({
      ok: false,
      error: "模拟浏览器下载失败",
    });

    const task = lastHls(taskId);
    expect(task?.merge?.status).toBe("merged");
    expect(task?.export?.status).toBe("failed");
    expect(canReexportUnifiedTask(wrapHlsTask(task!))).toBe(true);

    env.gates.exportResult = { ok: true };
    const retried = (await send({
      type: "OFFSCREEN_EXPORT_TASK",
      taskId,
    })) as { ok?: boolean };
    expect(retried?.ok).toBe(true);
    expect(lastHls(taskId)?.export?.status).toBe("saved");
  });

  it("DASH 自动导出失败时合并入口返回失败，保留产物且允许重新导出", async () => {
    const taskId = "f3-dash-export-fail";
    await seedDash(taskId);
    env.gates.exportResult = {
      ok: false,
      error: "模拟浏览器下载失败",
    };

    const result = (await send({
      type: "OFFSCREEN_MERGE_DASH_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(result).toEqual({
      ok: false,
      error: "模拟浏览器下载失败",
    });

    const task = lastDash(taskId);
    expect(task?.merge?.status).toBe("merged");
    expect(task?.export?.status).toBe("failed");
    expect(canReexportUnifiedTask(wrapDashTask(task!))).toBe(true);

    env.gates.exportResult = { ok: true };
    const retried = (await send({
      type: "OFFSCREEN_EXPORT_DASH_TASK",
      taskId,
    })) as { ok?: boolean };
    expect(retried?.ok).toBe(true);
    expect(lastDash(taskId)?.export?.status).toBe("saved");
  });

  it("Live 自动导出失败时合并入口返回失败，保留产物且允许重新导出", async () => {
    const taskId = "f3-live-export-fail";
    await seedLive(taskId);
    env.gates.exportResult = {
      ok: false,
      error: "模拟浏览器下载失败",
    };

    const result = (await send({
      type: "OFFSCREEN_MERGE_LIVE_TASK",
      taskId,
      outputFormat: "original",
    })) as { ok?: boolean; error?: string };

    expect(result).toEqual({
      ok: false,
      error: "模拟浏览器下载失败",
    });

    const task = lastLive(taskId);
    expect(task?.merge?.status).toBe("merged");
    expect(task?.export?.status).toBe("failed");
    expect(canReexportUnifiedTask(wrapLiveTask(task!))).toBe(true);

    env.gates.exportResult = { ok: true };
    const retried = (await send({
      type: "OFFSCREEN_EXPORT_LIVE_TASK",
      taskId,
    })) as { ok?: boolean };
    expect(retried?.ok).toBe(true);
    expect(lastLive(taskId)?.export?.status).toBe("saved");
  });

  it("删除函数拒绝时仍通过 sendResponse 返回失败，不会挂起", async () => {
    const taskId = "f3-delete-crash";
    await seedHls(taskId);
    env.gates.deleteRunThrow = true;

    const result = (await Promise.race([
      send({ type: "OFFSCREEN_DELETE_TASK", taskId }),
      delay(1000).then(() => ({ timedOut: true })),
    ])) as { ok?: boolean; error?: string; timedOut?: boolean };

    expect(result.timedOut).toBeUndefined();
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("simulated delete crash");
  });
});

describe("P2 锁内批量清理", () => {
  const clear = (kind: string, taskId: string) => send({ type: "OFFSCREEN_BULK_CLEAR_COMPLETED_TASK", kind, taskId });

  it.each([
    { kind: "hls", id: "p2-hls", seed: seedHls, merge: "OFFSCREEN_MERGE_TASK", read: hlsStorage.getTask },
    { kind: "live", id: "p2-live", seed: seedLive, merge: "OFFSCREEN_MERGE_LIVE_TASK", read: hlsStorage.getLiveTask },
    { kind: "dash", id: "dash-p2", seed: seedDash, merge: "OFFSCREEN_MERGE_DASH_TASK", read: hlsStorage.getDashTask },
  ])("$kind 跳过未保存或保存失败的记录，只原子清理确认保存的记录", async ({ kind, id, seed, merge, read }) => {
    await seed(id);
    expect(await clear(kind, id)).toMatchObject({ ok: false, skipped: true });
    expect(await read(id)).toBeDefined();
    expect(await hlsStorage.getSegments(id)).not.toHaveLength(0);

    env.gates.exportResult = { ok: true };
    expect(await send({ type: merge, taskId: id, outputFormat: "original" })).toMatchObject({ ok: true });
    expect(await clear(kind, id)).toMatchObject({ ok: true, sourceUrl: expect.any(String) });
    expect(await read(id)).toBeUndefined();
    expect(await hlsStorage.getSegments(id)).toEqual([]);
    expect(await clear(kind, id)).toMatchObject({ ok: false, skipped: true });
  });

  it("获取删除锁后才读取存储，保留已有旧内存快照但新状态只有部分保存的直播", async () => {
    const taskId = "p2-live-partial";
    await seedLive(taskId);
    expect(await send({ type: "OFFSCREEN_MERGE_LIVE_TASK", taskId, outputFormat: "original" })).toMatchObject({ ok: true });
    const saved = (await getLiveTask(taskId))!;
    const read = vi.spyOn(hlsStorage, "getLiveTask");
    env.gates.deleteDelayMs = 80;
    const clearing = clear("live", taskId);
    expect(read).not.toHaveBeenCalled();
    await putLiveTask({ ...saved, hasAudio: true, audioExport: { status: "unknown", updatedAt: Date.now() } });

    expect(await clearing).toMatchObject({ ok: false, skipped: true });
    expect(await getLiveTask(taskId)).toMatchObject({ export: { status: "saved" }, audioExport: { status: "unknown" } });
    expect(await hlsStorage.getSegments(taskId)).not.toHaveLength(0);
    // 单删仍允许手动删除终态、未完全保存的任务。
    expect(await send({ type: "OFFSCREEN_DELETE_LIVE_TASK", taskId })).toEqual({ ok: true });
  });

  it("存储读取或原子删除失败时不回退到旧内存快照，也不清除分片", async () => {
    const taskId = "p2-hls-failure";
    await seedHls(taskId);
    expect(await send({ type: "OFFSCREEN_MERGE_TASK", taskId, outputFormat: "original" })).toMatchObject({ ok: true });
    vi.spyOn(hlsStorage, "getTask").mockRejectedValueOnce(new Error("read failed"));
    expect(await clear("hls", taskId)).toEqual({ ok: false, error: "read failed" });
    vi.spyOn(hlsStorage, "deleteTaskData").mockRejectedValueOnce(new Error("atomic delete failed"));
    expect(await clear("hls", taskId)).toMatchObject({ ok: false, error: expect.stringContaining("atomic delete failed") });
    expect(await getTask(taskId)).toMatchObject({ export: { status: "saved" } });
    expect(await hlsStorage.getSegments(taskId)).not.toHaveLength(0);
    expect(await clear("hls", taskId)).toMatchObject({ ok: true });
  });
});

describe("V0.3.3-F4 IndexedDB 删除失败后内存任务仍可立即使用", () => {
  it("HLS 数据库删除失败时返回失败，内存任务无需再次恢复即可导出，随后仍可删除", async () => {
    const taskId = "f4-hls-idb-delete-fail";
    await seedHls(taskId);
    env.gates.exportResult = { ok: false, error: "retryable save failure" };
    const prepared = await send({ type: "OFFSCREEN_MERGE_TASK", taskId, outputFormat: "original" });
    expect(prepared).toMatchObject({ ok: false, error: "retryable save failure" });
    expect(lastHls(taskId)?.export?.status).toBe("failed");
    env.gates.exportResult = { ok: true };

    vi.spyOn(hlsStorage, "deleteTaskData").mockRejectedValueOnce(
      new Error("simulated idb delete failure")
    );

    const failed = (await send({
      type: "OFFSCREEN_DELETE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(failed.ok).toBe(false);
    expect(String(failed.error)).toContain("simulated idb delete failure");

    // 阻止后续入口通过 restoreTasks 从 IndexedDB 把任务捞回来，
    // 以此证明任务仍留在本次调用后的内存里。
    vi.spyOn(hlsStorage, "loadRecoverableTasks").mockResolvedValue([]);

    env.sent.length = 0;
    const synced = (await send({ type: "OFFSCREEN_SYNC_TASKS" })) as {
      ok: boolean;
      hls: HlsDownloadTask[];
    };
    expect(synced?.ok).toBe(true);
    expect(synced.hls.some(({ id }) => id === taskId)).toBe(true);
    expect(env.sent).toEqual([]);

    const exported = (await send({
      type: "OFFSCREEN_EXPORT_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };
    expect(exported?.ok).toBe(true);
    expect(lastHls(taskId)?.export?.status).toBe("saved");

    vi.mocked(hlsStorage.deleteTaskData).mockRestore();

    const deleted = (await send({
      type: "OFFSCREEN_DELETE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };
    expect(deleted?.ok).toBe(true);

    env.sent.length = 0;
    await send({ type: "OFFSCREEN_RESUME_TASK", taskId: "missing-recovery-fixture" });
    expect(lastHls(taskId)).toBeUndefined();
  });

  it("Live 数据库删除失败时返回失败，内存任务无需再次恢复即可使用，随后仍可删除", async () => {
    const taskId = "f4-live-idb-delete-fail";
    await seedLive(taskId);
    const prepared = (await send({
      type: "OFFSCREEN_MERGE_LIVE_TASK",
      taskId,
      outputFormat: "original",
    })) as { ok?: boolean; error?: string };
    expect(prepared?.ok).toBe(true);
    expect(lastLive(taskId)?.export?.status).toBe("saved");

    vi.spyOn(hlsStorage, "deleteLiveTask").mockRejectedValueOnce(
      new Error("simulated live idb delete failure")
    );

    const failed = (await send({
      type: "OFFSCREEN_DELETE_LIVE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(failed.ok).toBe(false);
    expect(String(failed.error)).toContain("simulated live idb delete failure");

    vi.spyOn(hlsStorage, "listLiveTasks").mockResolvedValue([]);

    const listed = (await send({
      type: "OFFSCREEN_GET_LIVE_TASKS",
    })) as { tasks?: Array<{ id?: string }> };
    expect(listed.tasks?.some((task) => task.id === taskId)).toBe(true);

    const exported = (await send({
      type: "OFFSCREEN_EXPORT_LIVE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };
    expect(exported?.ok).toBe(true);
    expect(lastLive(taskId)?.export?.status).toBe("saved");

    vi.mocked(hlsStorage.deleteLiveTask).mockRestore();

    const deleted = (await send({
      type: "OFFSCREEN_DELETE_LIVE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };
    expect(deleted?.ok).toBe(true);

    const after = (await send({
      type: "OFFSCREEN_GET_LIVE_TASKS",
    })) as { tasks?: Array<{ id?: string }> };
    expect(after.tasks?.some((task) => task.id === taskId)).toBe(false);
  });

  it("DASH 数据库删除失败时返回失败，内存任务仍可立即导出，随后仍可删除", async () => {
    const taskId = "f4-dash-idb-delete-fail";
    await seedDash(taskId);

    vi.spyOn(hlsStorage, "deleteDashTask").mockRejectedValueOnce(
      new Error("simulated dash idb delete failure")
    );

    const failed = (await send({
      type: "OFFSCREEN_DELETE_DASH_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(failed.ok).toBe(false);
    expect(String(failed.error)).toContain("simulated dash idb delete failure");

    // 阻止从 IndexedDB 再捞一次，证明失败后内存任务仍在。
    vi.spyOn(hlsStorage, "listDashTasks").mockResolvedValue([]);
    const listed = (await send({
      type: "OFFSCREEN_GET_DASH_TASKS",
    })) as { tasks?: Array<{ id?: string }> };
    expect(listed.tasks?.some((task) => task.id === taskId)).toBe(true);

    const exported = (await send({
      type: "OFFSCREEN_EXPORT_DASH_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };
    expect(exported?.ok).toBe(true);
    expect(lastDash(taskId)?.export?.status).toBe("saved");

    vi.mocked(hlsStorage.deleteDashTask).mockRestore();

    const deleted = (await send({
      type: "OFFSCREEN_DELETE_DASH_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };
    expect(deleted?.ok).toBe(true);

    const after = (await send({
      type: "OFFSCREEN_GET_DASH_TASKS",
    })) as { tasks?: Array<{ id?: string }> };
    expect(after.tasks?.some((task) => task.id === taskId)).toBe(false);
  });
});

describe("Offscreen 删除前自检任务状态", () => {
  it("已暂停的 HLS 不能删除，存储记录仍在", async () => {
    const taskId = "guard-hls-paused";
    await putTask({
      ...hlsRecord(taskId),
      status: "paused",
    });
    await saveSegments([hlsSegment(taskId, "media", 0, `${BASE}/s0.ts`)]);
    await send({ type: "OFFSCREEN_RESUME_TASK", taskId: "missing-recovery-fixture" });

    const deleted = (await send({
      type: "OFFSCREEN_DELETE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(deleted).toEqual({
      ok: false,
      error: "进行中的任务不能删除",
    });
    expect(lastHls(taskId)?.id).toBe(taskId);
    expect(await getTask(taskId)).toBeDefined();
  });

  it("排队中的 HLS 不能删除，存储记录仍在", async () => {
    const taskId = "guard-hls-queued";
    await putTask({
      ...hlsRecord(taskId),
      status: "queued",
      totalSegments: 0,
      completedSegments: 0,
      totalBytes: 0,
      plan: { segments: [] },
    });
    await send({ type: "OFFSCREEN_RESUME_TASK", taskId: "missing-recovery-fixture" });

    const deleted = (await send({
      type: "OFFSCREEN_DELETE_TASK",
      taskId,
    })) as { ok?: boolean; error?: string };
    expect(deleted).toEqual({
      ok: false,
      error: "进行中的任务不能删除",
    });
    expect(await getTask(taskId)).toBeDefined();
  });

  it("录制中的直播不能删除", async () => {
    const taskId = "guard-live-recording";
    await seedLive(taskId);
    // seed 会先恢复终态任务；换一个尚未进入内存的新 ID
    const recordingId = "guard-live-recording-new";
    const existing = await getLiveTask(taskId);
    expect(existing).toBeDefined();
    await putLiveTask({ ...existing!, taskId: recordingId, status: "recording" });
    await send({ type: "OFFSCREEN_GET_LIVE_TASKS" });

    const deleted = (await send({
      type: "OFFSCREEN_DELETE_LIVE_TASK",
      taskId: recordingId,
    })) as { ok?: boolean; error?: string };
    expect(deleted).toEqual({
      ok: false,
      error: "进行中的任务不能删除",
    });
  });
});

describe("Offscreen 流式 TS 导出生命周期", () => {
  const packetBytes = 188;
  const attemptUrl = "blob:chrome-extension://offscreen-test/00000000-0000-4000-8000-000000000001";
  const stream = (taskId: string, engine: "hls" | "live" = "hls") =>
    send({ type: "OFFSCREEN_STREAM_ORIGINAL_TS", taskId, engine });
  const confirm = (taskId: string, engine: "hls" | "live" = "hls") => send({
    type: engine === "hls" ? "OFFSCREEN_CONFIRM_EXPORT_TASK" : "OFFSCREEN_CONFIRM_EXPORT_LIVE_TASK", taskId,
  });
  const messages = (type: string) => env.sent.filter((message) => message.type === type);
  const dispatches = () => messages("EXPORT_MERGED_BLOB");
  const lookups = () => messages("RECONCILE_MERGED_EXPORT");
  const restoreHls = () => send({ type: "OFFSCREEN_RESUME_TASK", taskId: "missing-recovery-fixture" });
  const readHls = (taskId: string) => async () => (await getTask(taskId))?.export;

  async function seedStream(taskId: string, engine: "hls" | "live" = "hls") {
    if (engine === "live") {
      await seedLive(taskId, false);
      const record = (await getLiveTask(taskId))!;
      const bytes = 2 * packetBytes;
      await putLiveTask({ ...record, bytes, video: { ...record.video, bytes } });
      await saveSegments((await hlsStorage.getSegments(taskId)).map((part) => ({
        ...part, size: packetBytes, blob: new Blob([tsBytes(packetBytes)]),
      })));
      await send({ type: "OFFSCREEN_GET_LIVE_TASKS" });
    } else {
      await putTask(hlsRecord(taskId, { totalBytes: packetBytes }));
      await saveSegments([hlsSegment(taskId, "media", 0, `${BASE}/s0.ts`, packetBytes)]);
      await restoreHls();
    }
    env.sent.length = 0;
  }

  function mockDisk(read: () => Promise<HlsExportState | undefined>) {
    const files = new Set<string>();
    const atCreate: (HlsExportState | undefined)[] = [];
    const atRemove: (HlsExportState | undefined)[] = [];
    const atRevoke: Promise<HlsExportState | undefined>[] = [];
    const write = vi.fn(async (_chunk: ArrayBuffer) => {});
    const close = vi.fn(async () => {});
    const abort = vi.fn(async (_reason: unknown) => {});
    const getFileHandle = vi.fn(async (name: string) => {
      atCreate.push(await read());
      files.add(name);
      return {
        createWritable: async () => ({ write, close, abort }),
        getFile: async () => new File(write.mock.calls.map(([chunk]) => chunk), name),
      };
    });
    const removeEntry = vi.fn(async (name: string) => {
      atRemove.push(await read());
      files.delete(name);
    });
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({
      getDirectoryHandle: async () => ({ getFileHandle, removeEntry }),
    }) } });
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue(attemptUrl);
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => { atRevoke.push(read()); });
    return { files, atCreate, atRemove, atRevoke, write, close, abort, getFileHandle, removeEntry, createUrl, revoke };
  }

  afterEach(() => vi.unstubAllGlobals());

  it.each(["hls", "live"] as const)("%s 先落库暂存引用和派发意图；pending 只对账、不清理或重派", async (engine) => {
    const taskId = `stream-order-${engine}`;
    await seedStream(taskId, engine);
    const read = async () => (await (engine === "hls" ? getTask(taskId) : getLiveTask(taskId)))?.export;
    const disk = mockDisk(read);
    const reply = gate();
    const dispatched = gate();
    let atDispatch: HlsExportState | undefined;
    env.gates.exportResult = { ok: false, pending: true };
    env.gates.beforeExport = async () => {
      atDispatch = await read();
      dispatched.open();
      await reply.wait;
    };
    const saving = stream(taskId, engine);
    try {
      await Promise.race([dispatched.wait, saving]);
      const stage = disk.getFileHandle.mock.calls[0]?.[0];
      expect(stage).toEqual(expect.any(String));
      expect(disk.atCreate).toEqual([expect.objectContaining({ status: "saving", streamStage: stage })]);
      expect(disk.atCreate[0]?.attemptUrl).toBeUndefined();
      expect(disk.close).toHaveBeenCalledTimes(1);
      expect(atDispatch).toMatchObject({
        status: "saving", streamStage: stage, attemptUrl, startedAt: expect.any(Number),
        filename: expect.stringMatching(/\.ts$/), bytes: engine === "hls" ? packetBytes : 2 * packetBytes,
      });
      expect(dispatches()).toEqual([expect.objectContaining({ taskId, url: attemptUrl, filename: atDispatch?.filename })]);
      const attempt = (engine === "hls" ? lastHls(taskId) : lastLive(taskId))?.tsExportAttempt;
      expect(attempt).toMatchObject({ mode: "stream", cancellable: false });
      expect(await send({ type: "OFFSCREEN_CANCEL_TS_EXPORT", taskId, engine, attemptId: attempt?.id }))
        .toMatchObject({ ok: false });
      expect(disk.revoke).not.toHaveBeenCalled();
      expect(disk.removeEntry).not.toHaveBeenCalled();
    } finally {
      reply.open();
      await saving;
    }
    expect(await saving).toMatchObject({ ok: false });
    const pending = (await read())!;
    expect(pending).toMatchObject({ status: "unknown", attemptUrl, streamStage: expect.any(String) });
    expect(disk.files.has(pending.streamStage!)).toBe(true);
    expect(await stream(taskId, engine)).toMatchObject({ ok: false });
    expect(lookups()).toHaveLength(0);

    // 没有可信 ID 的旧式回执，以及仍在进行的可信回执，都不能触发清理。
    for (const response of [{ status: "saved" }, { status: "pending", chromeDownloadId: 73 }] as const) {
      env.gates.reconcileResult = response;
      expect(await confirm(taskId, engine)).toEqual({ ok: true });
      expect(await read()).toMatchObject({ status: "unknown", streamStage: pending.streamStage });
      expect(disk.revoke).not.toHaveBeenCalled();
      expect(disk.removeEntry).not.toHaveBeenCalled();
    }
    const lookup = expect.objectContaining({ taskId, attemptUrl, filename: pending.filename, startedAt: pending.startedAt });
    expect(lookups()).toEqual([lookup, lookup]);
    env.gates.reconcileResult = { status: "saved", chromeDownloadId: 73, actualFilename: "clip (1).ts" };
    expect(await confirm(taskId, engine)).toEqual({ ok: true });
    const terminal = expect.objectContaining({ status: "saved", streamStage: pending.streamStage, chromeDownloadId: 73 });
    expect(lookups()).toEqual([lookup, lookup, expect.objectContaining({ attemptUrl, chromeDownloadId: 73 })]);
    expect(disk.atRemove).toEqual([terminal]);
    expect(await Promise.all(disk.atRevoke)).toEqual([terminal]);
    expect(disk.revoke.mock.calls).toEqual([[attemptUrl]]);
    expect(disk.removeEntry.mock.calls).toEqual([[pending.streamStage]]);
    expect(await read()).toMatchObject({ status: "saved", actualFilename: "clip (1).ts", integrity: expect.any(String) });
    expect((await read())?.streamStage).toBeUndefined();
    expect(dispatches()).toHaveLength(1);
  });

  it.each(["stage", "intent"] as const)("%s 写入失败时不越过对应的暂存/派发边界", async (boundary) => {
    const taskId = `stream-journal-${boundary}`;
    await seedStream(taskId);
    const disk = mockDisk(readHls(taskId));
    const put = hlsStorage.putTask;
    vi.spyOn(hlsStorage, "putTask").mockImplementation(async (record) => {
      if (record.taskId === taskId && record.export?.status === "saving" &&
          Boolean(record.export.attemptUrl) === (boundary === "intent")) throw new Error("流式日志写入失败");
      await put(record);
    });
    expect(await stream(taskId)).toMatchObject({ ok: false, error: "流式日志写入失败" });
    expect(dispatches()).toHaveLength(0);
    if (boundary === "stage") {
      expect(disk.getFileHandle).not.toHaveBeenCalled();
      expect(disk.createUrl).not.toHaveBeenCalled();
      expect(disk.removeEntry).not.toHaveBeenCalled();
    } else {
      expect(disk.atRemove).toEqual([expect.objectContaining({ status: "failed", streamStage: expect.any(String) })]);
      expect(disk.revoke.mock.calls).toEqual([[attemptUrl]]);
      await Promise.all(disk.atRevoke);
    }
    expect(disk.files.size).toBe(0);
    expect(await hlsStorage.getSegments(taskId)).toHaveLength(1);
  });

  it("confirm 终态落库失败时保留待确认状态、URL 与暂存，允许再次确认", async () => {
    const taskId = "stream-confirm-write-failure";
    await seedStream(taskId);
    const read = readHls(taskId);
    const disk = mockDisk(read);
    env.gates.exportResult = { pending: true };
    expect(await stream(taskId)).toMatchObject({ ok: false });
    const pending = await read();
    const put = hlsStorage.putTask;
    const writer = vi.spyOn(hlsStorage, "putTask").mockImplementation(async (record) => {
      if (record.taskId === taskId && record.export?.status === "failed") throw new Error("流式终态落库失败");
      await put(record);
    });
    env.gates.reconcileResult = { status: "failed", chromeDownloadId: 74, error: "原生下载中断" };
    expect(await confirm(taskId)).toMatchObject({ ok: false, error: expect.stringContaining("流式终态落库失败") });
    expect(await read()).toEqual(pending);
    expect(disk.revoke).not.toHaveBeenCalled();
    expect(disk.removeEntry).not.toHaveBeenCalled();
    expect(await stream(taskId)).toMatchObject({ ok: false });
    expect(dispatches()).toHaveLength(1);

    writer.mockRestore();
    expect(await confirm(taskId)).toEqual({ ok: true });
    const terminal = expect.objectContaining({ status: "failed", streamStage: pending?.streamStage });
    expect(disk.atRemove).toEqual([terminal]);
    expect(await Promise.all(disk.atRevoke)).toEqual([terminal]);
    expect(await read()).toMatchObject({ status: "failed", error: "原生下载中断" });
    expect((await read())?.streamStage).toBeUndefined();
    expect(dispatches()).toHaveLength(1);
  });

  it.each(["stage-only", "pending", "saved"] as const)("冷恢复 %s：按已落库的精确 URL 对账，终态落库后才清理", async (outcome) => {
    const taskId = `stream-cold-${outcome}`;
    const stage = `${taskId}.ts`;
    const startedAt = 1_000;
    const intent = outcome === "stage-only" ? {} : { attemptUrl, filename: "VideoDownloader/cold.ts", startedAt };
    const disk = mockDisk(readHls(taskId));
    disk.files.add(stage);
    // 使用尚未进入内存的任务，走与文档冷启动相同的 restoreTasks。
    await putTask(hlsRecord(taskId, { export: { status: "saving", streamStage: stage, updatedAt: startedAt, ...intent } }));
    await saveSegments([hlsSegment(taskId, "media", 0, `${BASE}/s0.ts`)]);
    env.gates.reconcileResult = outcome === "saved" ? { status: "saved", chromeDownloadId: 75 } : { status: "pending" };
    await restoreHls();
    expect(lookups()).toEqual(outcome === "stage-only" ? [] : [expect.objectContaining({ taskId, ...intent })]);
    const status = { "stage-only": "failed", pending: "unknown", saved: "saved" }[outcome];
    expect((await getTask(taskId))?.export).toMatchObject({ status, ...intent });
    expect(disk.atRemove).toEqual(outcome === "pending" ? [] : [expect.objectContaining({ status, streamStage: stage })]);
    expect(disk.files.has(stage)).toBe(outcome === "pending");
    expect((await getTask(taskId))?.export?.streamStage).toBe(outcome === "pending" ? stage : undefined);
    expect(disk.revoke).not.toHaveBeenCalled(); // 新文档不拥有旧 Blob URL
    expect(disk.getFileHandle).not.toHaveBeenCalled();
    expect(dispatches()).toHaveLength(0);
    expect(await hlsStorage.getSegments(taskId)).toHaveLength(1);
  });

  it("暂存写入中可取消：中止 writable，终态落库后清理且不派发", async () => {
    const taskId = "stream-cancel-write";
    await seedStream(taskId);
    const disk = mockDisk(readHls(taskId));
    const writing = gate();
    const release = gate();
    disk.write.mockImplementationOnce(async () => { writing.open(); await release.wait; });
    const saving = stream(taskId);
    try {
      await Promise.race([writing.wait, saving]);
      const attempt = lastHls(taskId)?.tsExportAttempt;
      expect(attempt).toMatchObject({ mode: "stream", cancellable: true });
      expect(await send({ type: "OFFSCREEN_CANCEL_TS_EXPORT", taskId, engine: "hls", attemptId: attempt?.id }))
        .toEqual({ ok: true });
    } finally {
      release.open();
      await saving;
    }
    expect(await saving).toEqual({ ok: true });
    expect(disk.abort).toHaveBeenCalledTimes(1);
    expect(disk.close).not.toHaveBeenCalled();
    expect(disk.atRemove).toEqual([expect.objectContaining({ status: "failed", error: expect.stringContaining("已取消") })]);
    expect(disk.files.size).toBe(0);
    expect(disk.createUrl).not.toHaveBeenCalled();
    expect(dispatches()).toHaveLength(0);
    expect(await hlsStorage.getSegments(taskId)).toHaveLength(1);
  });

  it("派发意图正在落库时，已接受的取消不能再触发原生保存", async () => {
    const taskId = "stream-cancel-intent";
    await seedStream(taskId);
    const disk = mockDisk(readHls(taskId));
    const entered = gate();
    const release = gate();
    const put = hlsStorage.putTask;
    vi.spyOn(hlsStorage, "putTask").mockImplementation(async (record) => {
      if (record.taskId === taskId && record.export?.status === "saving" && record.export.attemptUrl) {
        entered.open();
        await release.wait;
      }
      await put(record);
    });
    const saving = stream(taskId);
    let cancelled: unknown;
    try {
      await Promise.race([entered.wait, saving]);
      const attempt = lastHls(taskId)?.tsExportAttempt;
      cancelled = await send({ type: "OFFSCREEN_CANCEL_TS_EXPORT", taskId, engine: "hls", attemptId: attempt?.id });
    } finally {
      release.open();
      await saving;
      await Promise.all(disk.atRevoke);
    }
    expect(cancelled).toEqual({ ok: true });
    expect(await saving).toEqual({ ok: true });
    expect(dispatches()).toHaveLength(0);
    expect(disk.revoke.mock.calls).toEqual([[attemptUrl]]);
    expect(disk.files.size).toBe(0);
    expect((await getTask(taskId))?.export).toMatchObject({ status: "failed", error: expect.stringContaining("已取消") });
  });

  it("流式保存入口不应在冷恢复对账为失败后，于同一次请求中重派", async () => {
    const taskId = "stream-cold-retry";
    const stage = `${taskId}.ts`;
    const disk = mockDisk(readHls(taskId));
    disk.files.add(stage);
    const oldUrl = "blob:chrome-extension://offscreen-test/00000000-0000-4000-8000-000000000002";
    await putTask(hlsRecord(taskId, { totalBytes: packetBytes, export: {
      status: "saving", streamStage: stage, attemptUrl: oldUrl, filename: "VideoDownloader/old.ts", startedAt: 1, updatedAt: 1,
    } }));
    await saveSegments([hlsSegment(taskId, "media", 0, `${BASE}/s0.ts`, packetBytes)]);
    env.gates.reconcileResult = { status: "failed", chromeDownloadId: 76, error: "旧保存已中断" };
    await stream(taskId);
    await Promise.all(disk.atRevoke);
    expect(dispatches()).toHaveLength(0);
  });
});

describe("DASH 单轨流式导出的容器 MIME", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { kind: "audio", mpd: AUDIO_MPD, init: "a", filename: "VideoDownloader/manifest.audio.m4a", mime: "audio/mp4" },
    { kind: "video", mpd: MINI_MPD, init: "v", filename: "VideoDownloader/manifest.mp4", mime: "video/mp4" },
  ])("纯 $kind 轨：Blob 为 $mime，派发文件名 $filename", async ({ kind, mpd, init, filename, mime }) => {
    // Chromium 会按 Blob MIME 校正下载扩展名；纯音频若标成 video/mp4 会落盘为 .mp4。
    const taskId = `dash-stream-mime-${kind}`;
    const sourceUrl = `${BASE}/dash/manifest.mpd`;
    const url = `blob:chrome-extension://offscreen-test/${kind}`;
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((object) => {
      blobs.push(object as Blob);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const files = new Map<string, ArrayBuffer[]>();
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        getFileHandle: async (name: string) => {
          const chunks = files.get(name) ?? [];
          files.set(name, chunks);
          return {
            createWritable: async () => ({
              write: async (chunk: ArrayBuffer) => { chunks.push(chunk); },
              close: async () => {},
              abort: async () => {},
            }),
            getFile: async () => new File(chunks, name),
          };
        },
        removeEntry: async (name: string) => { files.delete(name); },
      }),
    }) } });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target = String(input);
      if (target === sourceUrl) return new Response(mpd);
      return new Response(target.endsWith(".mp4") ? initSegment(init) : mediaSegment(target));
    });
    env.gates.exportResult = { ok: true, chromeDownloadId: 78 };
    expect(await send({ type: "OFFSCREEN_START_DASH_TASK", taskId, tabId: 5, sourceUrl })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.export?.status === "saved");
    expect(env.sent.filter(({ type }) => type === "EXPORT_MERGED_BLOB")).toEqual([
      expect.objectContaining({ taskId, url, filename }),
    ]);
    expect(blobs.map((blob) => blob.type)).toEqual([mime]);
    expect(files.size).toBe(0);
    fetch.mockRestore();
  });
});

const DUAL_MPD = MINI_MPD.replace("  </Period>", `    <AdaptationSet mimeType="audio/mp4" contentType="audio">
      <Representation id="a" bandwidth="1000" codecs="mp4a.40.2">
        <BaseURL>${BASE}/dash/</BaseURL>
        <SegmentList timescale="1000" duration="1000">
          <Initialization sourceURL="audio-init.mp4"/>
          <SegmentURL media="audio-0.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>`);

describe("V0.5 阶段 2：双 fMP4 轨流式复用路由", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** 可捕获写入内容的 OPFS 替身 */
  function stubDisk() {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        getFileHandle: async (name: string) => ({
          createWritable: async () => ({
            write: async (data: ArrayBuffer | ArrayBufferView) => {
              // 拷贝为 ArrayBuffer 支撑的视图，便于 File/Blob 组装
              chunks.push(Uint8Array.from(
                data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              ));
            },
            close: async () => {},
            abort: async () => {},
          }),
          getFile: async () => new File(chunks, name),
        }),
        removeEntry: async () => { chunks.length = 0; },
      }),
    }) } });
    return chunks;
  }

  async function seedHlsDual(taskId: string, audioFormat: "fmp4" | "ts") {
    const vInit = initSegment("v");
    const aInit = initSegment("a");
    const v0 = mediaSegment("m0");
    const a0 = mediaSegment("a0");
    await putTask({
      taskId, tabId: 5, sourceUrl: `${BASE}/index.m3u8`, playlistUrl: `${BASE}/v/index.m3u8`,
      status: "completed", format: "fmp4",
      plan: { init: { uri: `${BASE}/v/init.mp4` }, segments: [{ uri: `${BASE}/v/seg-0.m4s` }] },
      totalSegments: 1, completedSegments: 1, totalBytes: v0.length,
      audio: {
        format: audioFormat, totalSegments: 1, completedSegments: 1, totalBytes: a0.length, url: `${BASE}/a/index.m3u8`,
        plan: {
          init: audioFormat === "fmp4" ? { uri: `${BASE}/a/init.mp4` } : undefined,
          segments: [{ uri: `${BASE}/a/seg-0.${audioFormat === "fmp4" ? "m4s" : "ts"}` }],
        },
      },
    } as HlsStorageTask);
    const stored = (type: StoredHlsSegmentType, index: number, uri: string, data: Uint8Array): StoredHlsSegment => {
      const blob = new Blob([new Uint8Array(data)]);
      return { taskId, type, index, uri, blob, size: blob.size, downloadedAt: 1 };
    };
    await saveSegments([
      stored("init", 0, `${BASE}/v/init.mp4`, vInit),
      stored("media", 0, `${BASE}/v/seg-0.m4s`, v0),
      ...(audioFormat === "fmp4"
        ? [stored("audio-init", 0, `${BASE}/a/init.mp4`, aInit), stored("audio", 0, `${BASE}/a/seg-0.m4s`, a0)]
        : [stored("audio", 0, `${BASE}/a/seg-0.ts`, tsBytes(64))]),
    ]);
    return { expected: remuxFmp4(concat([vInit, v0]), concat([aInit, a0])) };
  }

  /** 捕获派发 Blob 的 URL 替身 */
  function captureBlobs(): Blob[] {
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((object) => {
      blobs.push(object as Blob);
      return "blob:remux";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    return blobs;
  }

  it("DASH 双轨：合并与导出走流式复用，产物与全量 remuxFmp4 逐字节一致", async () => {
    const taskId = "dash-stream-remux";
    const sourceUrl = `${BASE}/dash/manifest.mpd`;
    const written = stubDisk();
    const blobs = captureBlobs();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target = String(input);
      if (target === sourceUrl) return new Response(DUAL_MPD);
      if (target.endsWith("audio-init.mp4")) return new Response(initSegment("a"));
      if (target.endsWith("init.mp4")) return new Response(initSegment("v"));
      if (target.endsWith("seg-0.m4s")) return new Response(mediaSegment("m0"));
      return new Response(mediaSegment("a0"));
    });
    expect(await send({ type: "OFFSCREEN_START_DASH_TASK", taskId, tabId: 5, sourceUrl })).toEqual({ ok: true });
    await waitUntil(() => lastDash(taskId)?.export?.status === "saved");
    const expected = remuxFmp4(
      concat([initSegment("v"), mediaSegment("m0")]),
      concat([initSegment("a"), mediaSegment("a0")]),
    );
    expect(lastDash(taskId)).toMatchObject({
      status: "completed",
      merge: { status: "merged", format: "fmp4", remuxed: true, segmentCount: 2, bytes: expected.length },
      export: { status: "saved", filename: "VideoDownloader/manifest.mp4" },
    });
    expect(Buffer.from(await blobs[0].arrayBuffer()).equals(Buffer.from(expected))).toBe(true);
    // 暂存文件在保存完成后清理
    expect(written.length).toBe(0);
    fetch.mockRestore();
  });

  it("HLS 双 fMP4 轨：显式 remux 导出与全量 remuxFmp4 一致，旧单轨 fMP4 路径拒绝", async () => {
    const taskId = "hls-stream-remux";
    const { expected } = await seedHlsDual(taskId, "fmp4");
    await send({ type: "OFFSCREEN_RESUME_TASK", taskId: "missing-recovery-fixture" });
    const written = stubDisk();
    const blobs = captureBlobs();
    const fetch = vi.spyOn(globalThis, "fetch");

    const stream = (format: string) =>
      send({ type: "OFFSCREEN_STREAM_ORIGINAL_TS", taskId, engine: "hls", format });

    expect(await stream("remux")).toEqual({ ok: true });
    await vi.waitFor(async () => expect((await getTask(taskId))?.export?.status).toBe("saved"));
    expect(await getTask(taskId)).toMatchObject({
      merge: { status: "merged", format: "fmp4", remuxed: true, segmentCount: 2, bytes: expected.length },
      export: { status: "saved", filename: "VideoDownloader/index.mp4" },
    });
    expect(Buffer.from(await blobs[0].arrayBuffer()).equals(Buffer.from(expected))).toBe(true);
    expect(written.length).toBe(0);

    // 旧单轨 fMP4 路径拒绝带独立音轨的任务，避免误产出无音频文件
    const reply = await stream("fmp4");
    expect(reply).toMatchObject({ ok: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("HLS 双轨且音轨为 TS 时拒绝流式复用", async () => {
    const taskId = "hls-stream-remux-ts-audio";
    await seedHlsDual(taskId, "ts");
    await send({ type: "OFFSCREEN_RESUME_TASK", taskId: "missing-recovery-fixture" });
    stubDisk();
    expect(await send({ type: "OFFSCREEN_STREAM_ORIGINAL_TS", taskId, engine: "hls", format: "remux" }))
      .toMatchObject({ ok: false });
    expect((await getTask(taskId))?.merge).toBeUndefined();
  });
});

