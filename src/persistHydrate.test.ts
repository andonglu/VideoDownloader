/**
 * DASH 跨重启恢复，以及尚未启动的排队任务重新进入队列。
 * 通过 Background 真实消息入口，并用清空内存后再次 hydrate 模拟 SW 重启。
 */
import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 20_000 });

import type { HlsDownloadTask } from "./types/download";
import type { LiveRecordingTask } from "./types/live";
import type { UnifiedDownloadTask } from "./types/task";
import {
  closeHlsStorage,
  getDashTask,
  getLiveTask,
  getTask,
  listDashTasks,
  listLiveTasks,
  putDashTask,
  putLiveTask,
  putTask,
} from "./services/hlsStorage";
import * as hlsStorage from "./services/hlsStorage";
import { queuedHlsStorageTask, queuedLiveStorageTask } from "./services/queuedTaskRecords";
import { recordFromDashTask } from "./types/dashStorage";
import { getDefaultTaskQueue, resetDefaultTaskQueue } from "./services/taskQueue";
import {
  getStartFailureIsolation,
  markStartFailureIsolation,
} from "./services/startFailureIsolation";

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void
) => boolean | void;

const env = vi.hoisted(() => {
  const listeners: MessageListener[] = [];
  const chromeMock = {
    runtime: {
      id: "test",
      sendMessage: vi.fn(async (_message: OffscreenMessage): Promise<unknown> => undefined),
      onMessage: {
        addListener: (listener: MessageListener) => {
          listeners.push(listener);
        },
      },
      getURL: (path: string) => `chrome-extension://test/${path}`,
      getContexts: vi.fn(async (): Promise<Partial<chrome.runtime.ExtensionContext>[]> => []),
      ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
    },
    tabs: { onRemoved: { addListener: () => {} } },
    downloads: {
      onChanged: { addListener: () => {}, removeListener: () => {} },
      download: vi.fn(),
      search: vi.fn(async () => []),
    },
    offscreen: {
      Reason: { BLOBS: "BLOBS" },
      createDocument: vi.fn(async () => {}),
    },
    storage: {
      local: {
        _data: {} as Record<string, unknown>,
        async get(key: string) {
          return { [key]: this._data[key] };
        },
        async set(items: Record<string, unknown>) {
          Object.assign(this._data, items);
        },
        async remove(key: string) {
          delete this._data[key];
        },
      },
    },
  };
  (globalThis as unknown as { chrome: unknown }).chrome = chromeMock;
  return { listeners, chromeMock };
});

import "./background";
import { resetLicenseStateForTests, resetPersistedHydrateStateForTests } from "./background";

function listener(): MessageListener {
  expect(env.listeners.length).toBeGreaterThan(0);
  return env.listeners[0];
}

function send(message: unknown, sender: Partial<chrome.runtime.MessageSender> = { url: env.chromeMock.runtime.getURL("index.html") }): Promise<unknown> {
  return new Promise((resolve) => {
    const handled = listener()(message, { id: env.chromeMock.runtime.id, ...sender }, (response) => resolve(response));
    if (!handled) resolve(undefined);
  });
}

async function listUnified(): Promise<UnifiedDownloadTask[]> {
  const listed = (await send({ type: "GET_ALL_UNIFIED_TASKS" })) as {
    tasks: UnifiedDownloadTask[];
  };
  return listed.tasks ?? [];
}

type OffscreenMessage = { type?: string; taskId?: string; tabId?: number; sourceUrl?: string };

const offscreenStartTypes = new Set([
  "OFFSCREEN_START_TASK",
  "OFFSCREEN_START_DASH_TASK",
  "OFFSCREEN_START_LIVE",
  "OFFSCREEN_RESUME_TASK",
  "OFFSCREEN_RESUME_DASH_TASK",
  "OFFSCREEN_RESUME_LIVE",
]);

function happyOffscreenResponse(message: OffscreenMessage): unknown {
  const type = message?.type;
  if (type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
  if (type === "OFFSCREEN_GET_DASH_TASKS" || type === "OFFSCREEN_GET_LIVE_TASKS") {
    return { tasks: [] };
  }
  if (type === "OFFSCREEN_PING" || offscreenStartTypes.has(type ?? "")) return { ok: true };
  return undefined;
}

beforeEach(async () => {
  (env.chromeMock.storage.local as { _data: Record<string, unknown> })._data = {};
  // 会员分级门控：本文件验证恢复/派发机制，统一注入 member 放行直播录制
  await resetLicenseStateForTests({
    key: "VD-TEST-TEST-TEST-TEST",
    tier: "member",
    expiresAt: null,
    lastVerifiedAt: Date.now(),
  });
  resetDefaultTaskQueue({ vodConcurrency: 2, liveConcurrency: 2 });
  env.chromeMock.runtime.sendMessage.mockReset();
  env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => happyOffscreenResponse(message));
  env.chromeMock.runtime.getContexts.mockReset();
  env.chromeMock.runtime.getContexts.mockResolvedValue([]);
  env.chromeMock.offscreen.createDocument.mockReset().mockResolvedValue(undefined);
  await resetPersistedHydrateStateForTests();
});

afterEach(async () => {
  resetDefaultTaskQueue();
  await resetPersistedHydrateStateForTests();
  await closeHlsStorage();
});

describe("DASH 与排队任务跨重启恢复", () => {
  it("已完成的 DASH 任务在模拟重启后仍出现在统一列表", async () => {
    await putDashTask(
      recordFromDashTask({
        id: "dash-done-1",
        tabId: 3,
        sourceUrl: "https://cdn.test/done.mpd",
        status: "completed",
        video: { total: 2, completed: 2, failed: 0, bytes: 80 },
        retries: 0,
        merge: { status: "merged", format: "fmp4", segmentCount: 2, bytes: 80, updatedAt: 2 },
        export: { status: "saved", filename: "done.mp4", bytes: 80, updatedAt: 3 },
        startedAt: 1,
        updatedAt: 3,
      })
    );

    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const tasks = await listUnified();
    const item = tasks.find((entry) => entry.task.id === "dash-done-1");
    expect(item?.kind).toBe("dash");
    expect(item?.task.status).toBe("completed");
    if (item?.kind !== "dash") throw new Error("expected dash task");
    expect(item.task.export?.status).toBe("saved");
    expect(await listDashTasks()).toHaveLength(1);
  });

  it("下载中的 DASH 重启后停在已暂停，且不会自动开始下载", async () => {
    await putDashTask(
      recordFromDashTask({
        id: "dash-run-1",
        tabId: 3,
        sourceUrl: "https://cdn.test/run.mpd",
        status: "downloading",
        video: { total: 4, completed: 1, failed: 0, bytes: 10 },
        retries: 0,
        startedAt: 1,
        updatedAt: 2,
      })
    );

    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const tasks = await listUnified();
    const item = tasks.find((entry) => entry.task.id === "dash-run-1");
    expect(item?.kind).toBe("dash");
    expect(item?.task.status).toBe("paused");
    expect(
      env.chromeMock.runtime.sendMessage.mock.calls.some(
        (call) => (call[0] as { type?: string })?.type === "OFFSCREEN_START_DASH_TASK"
      )
    ).toBe(false);
  });

  it("恢复从未启动的 HLS 与 DASH 时只提升最早入队的任务，空位释放后再启动下一个", async () => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });

    await putTask(
      queuedHlsStorageTask({
        taskId: "dl-wait-hls",
        tabId: 1,
        sourceUrl: "https://cdn.test/wait.m3u8",
        variantUri: null,
        startedAt: 1,
      })
    );
    await putDashTask(
      recordFromDashTask({
        id: "dash-wait-1",
        tabId: 1,
        sourceUrl: "https://cdn.test/wait.mpd",
        status: "queued",
        video: { total: 0, completed: 0, failed: 0, bytes: 0 },
        retries: 0,
        startedAt: 2,
        updatedAt: 2,
      })
    );

    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const mid = await listUnified();
    const hls = mid.find((entry) => entry.task.id === "dl-wait-hls");
    const dash = mid.find((entry) => entry.task.id === "dash-wait-1");
    expect(hls?.kind).toBe("hls");
    expect(dash?.task.status).toBe("queued");
    expect(queue.isRunning("dl-wait-hls")).toBe(true);
    expect(queue.isWaiting("dash-wait-1")).toBe(true);
    expect(startedOffscreenFor("dl-wait-hls")).toEqual(["OFFSCREEN_START_TASK"]);
    expect(startedOffscreenFor("dash-wait-1")).toEqual([]);

    presentOffscreen("fixture");
    await send({
      type: "HLS_DOWNLOAD_UPDATED",
      task: { ...hls?.task, status: "completed", updatedAt: Date.now() },
    }, offscreenSender("fixture"));
    await vi.waitFor(() => {
      expect(startedOffscreenFor("dash-wait-1")).toEqual(["OFFSCREEN_START_DASH_TASK"]);
    });
  });

  it("先同步并接管超出上限的直播，再等运行数低于上限才提升排队任务", async () => {
    const queue = resetDefaultTaskQueue({ liveConcurrency: 1 });
    const waitingId = "live-recovery-waiting";
    const sourceUrl = "https://cdn.test/live/recovery-waiting.m3u8";
    await putLiveTask(queuedLiveStorageTask({
      taskId: waitingId, tabId: 8, sourceUrl, variantUri: null, startedAt: 1,
    }));
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    presentOffscreen("live-fixture");

    let running: LiveRecordingTask[] = ["live-recovery-a", "live-recovery-b"].map((id) => {
      const url = `https://cdn.test/live/${id}.m3u8`;
      return {
        id, tabId: 8, sourceUrl: url, url, status: "recording", kind: "live",
        segments: 1, audioSegments: 0, bytes: 20, lastMediaSequence: 1,
        refreshes: 1, retries: 0, hasAudio: false, startedAt: 2, updatedAt: 3,
      };
    });
    const recovered = [...running];
    let finishSync!: () => void;
    const syncGate = new Promise<void>((resolve) => { finishSync = resolve; });
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === "OFFSCREEN_SYNC_TASKS") {
        await syncGate;
        return { ok: true, hls: [], dash: [], live: running };
      }
      return happyOffscreenResponse(message);
    });

    const listing = listUnified();
    try {
      await vi.waitFor(() => {
        expect(env.chromeMock.runtime.sendMessage).toHaveBeenCalledWith({ type: "OFFSCREEN_SYNC_TASKS" });
      });
      expect(startedOffscreenFor(waitingId)).toEqual([]);
    } finally {
      finishSync();
      await listing;
    }
    expect(queue.running("live").sort()).toEqual(recovered.map(({ id }) => id).sort());
    expect(queue.isWaiting(waitingId)).toBe(true);
    expect(env.chromeMock.offscreen.createDocument).not.toHaveBeenCalled();
    for (const { id } of recovered) expect(startedOffscreenFor(id)).toEqual([]);

    for (const task of recovered) {
      running = running.filter(({ id }) => id !== task.id);
      await send({ type: "LIVE_RECORDING_UPDATED", task: { ...task, status: "stopped", updatedAt: 4 } }, offscreenSender("live-fixture"));
      await vi.waitFor(() => expect(queue.isRunning(task.id)).toBe(false));
      if (running.length === 1) {
        expect(queue.size("live")).toEqual({ running: 1, waiting: 1, cap: 1 });
        expect(startedOffscreenFor(waitingId)).toEqual([]);
      }
    }
    await vi.waitFor(() => {
      expect(startedOffscreenFor(waitingId)).toEqual(["OFFSCREEN_START_LIVE"]);
    });
    expect(queue.running("live")).toEqual([waitingId]);
  });

  it("从未启动的直播排队任务重启后会回到直播队列", async () => {
    await putLiveTask(
      queuedLiveStorageTask({
        taskId: "live-wait-1",
        tabId: 8,
        sourceUrl: "https://cdn.test/live.m3u8",
        variantUri: null,
        startedAt: 1,
      })
    );

    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const tasks = await listUnified();
    const item = tasks.find((entry) => entry.task.id === "live-wait-1");
    expect(item?.kind).toBe("hls-live");
    // 直播池有空位时会立即申请启动，状态变为 starting；槽满则保持 queued。
    expect(["queued", "starting"]).toContain(item?.task.status);
    expect((await listLiveTasks()).map((row) => row.taskId)).toContain(
      "live-wait-1"
    );
  });
});

async function startHls(url: string, tabId = 1, priority = 0) {
  return send({
    type: "START_HLS_DOWNLOAD",
    tabId,
    url,
    priority,
    variantUri: null,
  }) as Promise<{ ok?: boolean; task?: { id: string; status: string }; error?: string }>;
}

async function startDash(url: string, tabId = 1) {
  return send({
    type: "START_DASH_DOWNLOAD",
    tabId,
    url,
  }) as Promise<{ ok?: boolean; taskId?: string; error?: string }>;
}

async function startLive(url: string, tabId = 8) {
  return send({
    type: "START_LIVE_RECORDING",
    tabId,
    url,
    variantUri: null,
  }) as Promise<{ ok?: boolean; task?: { id: string; status: string }; error?: string }>;
}

function startedOffscreenFor(taskId: string): string[] {
  return env.chromeMock.runtime.sendMessage.mock.calls
    .map(([message]) => message)
    .filter((message) => offscreenStartTypes.has(message.type ?? "") && message.taskId === taskId)
    .map((message) => message.type ?? "");
}

describe("Offscreen 消息代际校验", () => {
  it("缺少文档令牌的状态回传被拒绝，不释放队列槽位", async () => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    presentOffscreen("doc-current");
    const first = await startDash("https://cdn.test/dash/no-token-a.mpd");
    const second = await startDash("https://cdn.test/dash/no-token-b.mpd");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(queue.isRunning(first.taskId!)).toBe(true);
    expect(queue.isWaiting(second.taskId!)).toBe(true);

    const running = await getDashTask(first.taskId!);
    if (!running) throw new Error("expected dash task");
    // 真实 Chromium/Edge 的 Offscreen 消息只有 url，没有 sender.documentId；
    // 未携带握手令牌的迟到消息不得被接受。
    await send(
      {
        type: "DASH_DOWNLOAD_UPDATED",
        task: { ...running, status: "completed", updatedAt: Date.now() + 1000 },
      },
      { url: env.chromeMock.runtime.getURL("offscreen.html") }
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queue.isRunning(first.taskId!)).toBe(true);
    expect(startedOffscreenFor(second.taskId!)).toEqual([]);
  });

  it("携带当前文档令牌的状态回传被接受并释放队列槽位", async () => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    presentOffscreen("doc-current");
    const first = await startDash("https://cdn.test/dash/token-a.mpd");
    const second = await startDash("https://cdn.test/dash/token-b.mpd");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(queue.isRunning(first.taskId!)).toBe(true);
    expect(queue.isWaiting(second.taskId!)).toBe(true);

    const running = await getDashTask(first.taskId!);
    if (!running) throw new Error("expected dash task");
    await send(
      {
        type: "DASH_DOWNLOAD_UPDATED",
        documentId: "doc-current",
        task: { ...running, status: "completed", updatedAt: Date.now() + 1000 },
      },
      { url: env.chromeMock.runtime.getURL("offscreen.html") }
    );

    await vi.waitFor(() => expect(queue.isRunning(first.taskId!)).toBe(false));
    await vi.waitFor(() => {
      expect(startedOffscreenFor(second.taskId!)).toEqual(["OFFSCREEN_START_DASH_TASK"]);
    });
    const merged = (await listUnified()).find(({ task }) => task.id === first.taskId);
    expect(merged?.task.status).toBe("completed");
  });

  it("携带旧代文档令牌的状态回传被拒绝", async () => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    presentOffscreen("doc-current");
    const first = await startDash("https://cdn.test/dash/stale-token.mpd");
    expect(first.ok).toBe(true);
    expect(queue.isRunning(first.taskId!)).toBe(true);

    const running = await getDashTask(first.taskId!);
    if (!running) throw new Error("expected dash task");
    await send(
      {
        type: "DASH_DOWNLOAD_UPDATED",
        documentId: "doc-previous",
        task: { ...running, status: "completed", updatedAt: Date.now() + 1000 },
      },
      { url: env.chromeMock.runtime.getURL("offscreen.html") }
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queue.isRunning(first.taskId!)).toBe(true);
  });
});

describe("Offscreen 派发回执", () => {
  it.each([
    { label: "明确拒绝", ack: { ok: false, error: "offscreen rejected start" } },
    { label: "没有回执且未接管", ack: undefined },
  ])("$label 时记录失败、释放槽位且重启不重发", async ({ ack }) => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.chromeMock.runtime.getContexts.mockResolvedValue([{}]);
    const url = "https://cdn.test/hls/no-ack.m3u8";
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === "OFFSCREEN_START_TASK" && message.sourceUrl === url) return ack;
      return happyOffscreenResponse(message);
    });

    const started = await startHls(url);
    expect(started.ok).toBe(false);
    expect(started.error).toBeTruthy();
    if (ack) expect(started.error).toContain(ack.error);
    const rows = await hlsStorage.listTasks();
    expect(rows).toHaveLength(1);
    const taskId = rows[0]!.taskId;
    expect(rows[0]).toMatchObject({ sourceUrl: url, status: "failed" });
    expect(getDefaultTaskQueue().isRunning(taskId)).toBe(false);
    expect(startedOffscreenFor(taskId)).toEqual(["OFFSCREEN_START_TASK"]);

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    expect((await listUnified()).find(({ task }) => task.id === taskId)?.task.status).toBe("failed");
    expect(startedOffscreenFor(taskId)).toEqual([]);
  });

  it("回执丢失但同步快照确认已接管时，不标记失败、不重发并保留槽位", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.chromeMock.runtime.getContexts.mockResolvedValue([{}]);
    const url = "https://cdn.test/hls/accepted-without-ack.m3u8";
    let accepted: HlsDownloadTask | undefined;
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === "OFFSCREEN_START_TASK" && message.sourceUrl === url) {
        accepted = {
          id: message.taskId!, tabId: 1, sourceUrl: url, url, status: "downloading",
          total: 4, completed: 1, failed: 0, bytes: 20, retries: 0,
          startedAt: Date.now(), updatedAt: Date.now(),
        };
        return undefined;
      }
      if (message.type === "OFFSCREEN_SYNC_TASKS" && accepted) {
        return { ok: true, hls: [accepted], dash: [], live: [] };
      }
      return happyOffscreenResponse(message);
    });

    expect(await startHls(url)).toMatchObject({ ok: true });
    expect(env.chromeMock.offscreen.createDocument).not.toHaveBeenCalled();
    expect(accepted).toBeDefined();
    const taskId = accepted!.id;
    expect((await getTask(taskId))?.status).not.toBe("failed");
    // 引擎快照只证明当前接管，不能证明其 IndexedDB 状态已提交。
    expect(await getStartFailureIsolation(taskId)).toMatchObject({ reason: expect.stringContaining("待确认") });
    expect(getDefaultTaskQueue().isRunning(taskId)).toBe(true);
    expect((await listUnified()).find(({ task }) => task.id === taskId)?.task.status).toBe("downloading");
    expect(startedOffscreenFor(taskId)).toEqual(["OFFSCREEN_START_TASK"]);

    const next = await startHls("https://cdn.test/hls/behind-accepted.m3u8");
    expect(next.task?.status).toBe("queued");
    expect(startedOffscreenFor(next.task!.id)).toEqual([]);
  });
  it("派发回执与快照同时失效时保留执行槽，直到对账确认结束", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.chromeMock.runtime.getContexts.mockResolvedValue([{}]);
    const url = "https://cdn.test/hls/double-fault.m3u8";
    let remote: HlsDownloadTask | undefined;
    let syncFails = false;
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === "OFFSCREEN_START_TASK" && message.sourceUrl === url) {
        remote = {
          id: message.taskId!, tabId: 1, sourceUrl: url, url, status: "downloading",
          total: 4, completed: 1, failed: 0, bytes: 20, retries: 0,
          startedAt: Date.now(), updatedAt: Date.now(),
        };
        syncFails = true;
        throw new Error("ack lost");
      }
      if (message.type === "OFFSCREEN_SYNC_TASKS" && remote) {
        if (syncFails) throw new Error("sync lost");
        return { ok: true, hls: [remote], dash: [], live: [] };
      }
      return happyOffscreenResponse(message);
    });

    expect(await startHls(url)).toMatchObject({ ok: false, error: expect.stringContaining("待确认") });
    const taskId = remote!.id;
    expect(await getTask(taskId)).toMatchObject({ status: "queued" });
    expect(getDefaultTaskQueue().isRunning(taskId)).toBe(true);
    const next = await startHls("https://cdn.test/hls/after-double-fault.m3u8");
    expect(next.task?.status).toBe("queued");
    expect(startedOffscreenFor(next.task!.id)).toEqual([]);
    expect(await send({ type: "RESUME_HLS_DOWNLOAD", taskId, tabId: 1 })).toMatchObject({ ok: false });
    expect(startedOffscreenFor(taskId)).toEqual(["OFFSCREEN_START_TASK"]);

    syncFails = false;
    expect((await listUnified()).find(({ task }) => task.id === taskId)?.task.status).toBe("downloading");
    expect(getDefaultTaskQueue().isRunning(taskId)).toBe(true);
    remote = { ...remote!, status: "completed", updatedAt: Date.now() + 1 };
    await listUnified();
    await vi.waitFor(() => expect(startedOffscreenFor(next.task!.id)).toEqual(["OFFSCREEN_START_TASK"]));
    expect(startedOffscreenFor(taskId)).toEqual(["OFFSCREEN_START_TASK"]);
  });

  it.each(["HLS", "DASH"] as const)("%s 继续被拒后保留历史，重试仍继续且取消交给引擎", async (engine) => {
    const taskId = `retry-${engine.toLowerCase()}`;
    const hls = engine === "HLS";
    const sourceUrl = `https://cdn.test/${taskId}.${hls ? "m3u8" : "mpd"}`;
    if (hls) {
      await putTask({
        ...queuedHlsStorageTask({ taskId, tabId: 1, sourceUrl, status: "paused", startedAt: 1 }),
        totalSegments: 4,
        completedSegments: 1,
        totalBytes: 20,
      });
    } else {
      await putDashTask(recordFromDashTask({
        id: taskId, tabId: 1, sourceUrl, status: "paused",
        video: { total: 4, completed: 1, failed: 0, bytes: 20 },
        retries: 0, startedAt: 1, updatedAt: 2,
      }));
    }
    await listUnified();
    if (!hls) {
      const task = await getDashTask(taskId);
      presentOffscreen("dash-fixture");
      await send({ type: "DASH_DOWNLOAD_UPDATED", task }, offscreenSender("dash-fixture"));
      await vi.waitFor(() => expect(startedOffscreenFor(taskId)).toEqual([]));
    }
    env.chromeMock.runtime.getContexts.mockResolvedValue([{}]);
    const resumeWire = hls ? "OFFSCREEN_RESUME_TASK" : "OFFSCREEN_RESUME_DASH_TASK";
    const cancelWire = hls ? "OFFSCREEN_CANCEL_TASK" : "OFFSCREEN_CANCEL_DASH_TASK";
    const reject = { ok: false, error: "恢复读取失败" };
    let rejectFirst!: (response: typeof reject) => void;
    const firstReply = new Promise<typeof reject>((resolve) => { rejectFirst = resolve; });
    let resumes = 0;
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.taskId === taskId && message.type === resumeWire) {
        return ++resumes === 1 ? firstReply : reject;
      }
      if (message.taskId === taskId && message.type === cancelWire) return { ok: true };
      return happyOffscreenResponse(message);
    });

    const command = { type: `RESUME_${engine}_DOWNLOAD`, taskId, tabId: 1 };
    const first = send(command);
    try {
      await vi.waitFor(() => expect(startedOffscreenFor(taskId)).toEqual([resumeWire]));
      expect(getDefaultTaskQueue().isRunning(taskId)).toBe(true);
    } finally {
      rejectFirst(reject);
      await first;
    }
    expect(await first).toMatchObject({ ok: false, error: expect.stringContaining(reject.error) });
    expect(getDefaultTaskQueue().isRunning(taskId)).toBe(false);

    const retry = await send(command);
    expect(startedOffscreenFor(taskId)).toEqual([resumeWire, resumeWire]);
    expect(retry).toMatchObject({ ok: false, error: expect.stringContaining(reject.error) });
    expect(getDefaultTaskQueue().isRunning(taskId)).toBe(false);
    expect(await send({ type: `CANCEL_${engine}_DOWNLOAD`, taskId, tabId: 1 })).toMatchObject({ ok: true });
    expect(env.chromeMock.runtime.sendMessage).toHaveBeenCalledWith({ type: cancelWire, taskId });
    if (hls) expect(await getTask(taskId)).toMatchObject({ status: "paused", totalSegments: 4, completedSegments: 1 });
    else expect(await getDashTask(taskId)).toMatchObject({ status: "paused", video: { total: 4, completed: 1 } });
  });

  it.each([
    ["PAUSE_HLS_DOWNLOAD", "OFFSCREEN_PAUSE_TASK", "paused"],
    ["CANCEL_HLS_DOWNLOAD", "OFFSCREEN_CANCEL_TASK", "canceled"],
  ] as const)("%s 无回执时不放行，随后使用引擎终态对账", async (command, wire, terminal) => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.chromeMock.runtime.getContexts.mockResolvedValue([{}]);
    const url = "https://cdn.test/hls/exit-ack.m3u8";
    let remote: HlsDownloadTask | undefined;
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === "OFFSCREEN_START_TASK" && message.sourceUrl === url) {
        remote = {
          id: message.taskId!, tabId: 1, sourceUrl: url, url, status: "downloading",
          total: 4, completed: 1, failed: 0, bytes: 20, retries: 0,
          startedAt: Date.now(), updatedAt: Date.now(),
        };
      }
      if (message.type === wire) return undefined;
      if (message.type === "OFFSCREEN_SYNC_TASKS" && remote) return { ok: true, hls: [remote], dash: [], live: [] };
      return happyOffscreenResponse(message);
    });
    const first = await startHls(url);
    const taskId = first.task!.id;
    const next = await startHls("https://cdn.test/hls/after-exit.m3u8");
    expect(await send({ type: command, taskId, tabId: 1 })).toMatchObject({ ok: false, error: expect.stringContaining("待确认") });
    expect(getDefaultTaskQueue().isRunning(taskId)).toBe(true);
    expect(startedOffscreenFor(next.task!.id)).toEqual([]);
    remote = { ...remote!, status: terminal, updatedAt: Date.now() + 1 };
    expect(await send({ type: command, taskId, tabId: 1 })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(startedOffscreenFor(next.task!.id)).toEqual(["OFFSCREEN_START_TASK"]));
  });
});

const dispatchPendingReason = "派发结果待确认；未自动重新派发";

function offscreenSender(documentId: string): Partial<chrome.runtime.MessageSender> {
  return { documentId, url: env.chromeMock.runtime.getURL("offscreen.html") };
}

function presentOffscreen(documentId: string) {
  env.chromeMock.runtime.getContexts.mockResolvedValue([{
    documentId,
    documentUrl: offscreenSender(documentId).url,
  }]);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function queueBehindUncertainHls() {
  const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
  const sender = offscreenSender("old-offscreen");
  presentOffscreen(sender.documentId!);
  await send({ type: "OFFSCREEN_RUNTIME_READY" }, sender);
  const sourceUrl = "https://cdn.test/hls/uncertain-a.m3u8";
  const lostAck = deferred<undefined>();
  const ackRequested = deferred<string>();
  const syncRequested = deferred<void>();
  const lostSync = deferred<undefined>();
  const { sendMessage } = env.chromeMock.runtime;
  sendMessage.mockImplementation(async (message) => {
    if (message.type === "OFFSCREEN_START_TASK" && message.sourceUrl === sourceUrl) {
      ackRequested.resolve(message.taskId!);
      return lostAck.promise;
    }
    return happyOffscreenResponse(message);
  });

  const starting = startHls(sourceUrl);
  const a = await ackRequested.promise;
  sendMessage.mockImplementation(async (message) => {
    if (message.type === "OFFSCREEN_SYNC_TASKS") {
      syncRequested.resolve();
      return lostSync.promise;
    }
    return happyOffscreenResponse(message);
  });
  lostAck.resolve(undefined);
  await syncRequested.promise;
  lostSync.resolve(undefined);
  expect(await starting).toMatchObject({ ok: false, error: expect.stringContaining("待确认") });
  expect(await getTask(a)).toMatchObject({ status: "queued" });
  expect(await getStartFailureIsolation(a)).toMatchObject({ taskId: a, engine: "hls", reason: dispatchPendingReason });
  const next = await startHls("https://cdn.test/hls/uncertain-b.m3u8");
  expect(next).toMatchObject({ ok: true, task: { status: "queued" } });
  const b = next.task!.id;
  expect(queue.running("vod")).toEqual([a]);
  expect(queue.isWaiting(b)).toBe(true);
  expect(startedOffscreenFor(b)).toEqual([]);
  return { queue, a, b };
}

describe("Offscreen 文档换代", () => {
  it("并发首次枚举均为 C 时保留合法进度，迟到 A 枚举不得回退", async () => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    const started = await startHls("https://cdn.test/concurrent-context.m3u8");
    const id = started.task!.id;
    const current = (await listUnified()).find(({ task }) => task.id === id)!.task;
    const first = deferred<Partial<chrome.runtime.ExtensionContext>[]>();
    const second = deferred<Partial<chrome.runtime.ExtensionContext>[]>();
    const old = deferred<Partial<chrome.runtime.ExtensionContext>[]>();
    env.chromeMock.runtime.getContexts.mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise).mockImplementationOnce(() => old.promise);
    const wire = { type: "HLS_DOWNLOAD_UPDATED", task: { ...current, status: "completed", updatedAt: current.updatedAt + 1000 } };
    // READY 现在会等待 Background 完成上下文枚举并回传令牌，
    // 因此这里不逐个 await，先让三次枚举并发挂起，再统一放行。
    const readyC = send({ type: "OFFSCREEN_RUNTIME_READY" }, offscreenSender("C"));
    await send(wire, offscreenSender("C"));
    const readyA = send({ type: "OFFSCREEN_RUNTIME_READY" }, offscreenSender("A"));
    presentOffscreen("C");
    first.resolve([{ documentId: "C" }]);
    second.resolve([{ documentId: "C" }]);
    old.resolve([{ documentId: "A" }]);
    await Promise.all([readyC, readyA]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queue.isRunning(id)).toBe(false);
    expect((await listUnified()).find(({ task }) => task.id === id)?.task.status).toBe("completed");
  });

  it("ABC：B 的迟到 hydrate 不得在 C 清槽后接管", async () => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    presentOffscreen("A");
    await listUnified();
    const entered = deferred<void>();
    const late = deferred<unknown>();
    const stale: HlsDownloadTask = {
      id: "stale-B", tabId: 1, url: "https://cdn.test/b.m3u8", sourceUrl: "https://cdn.test/b.m3u8",
      status: "downloading", total: 2, completed: 1, failed: 0, bytes: 3,
      retries: 0, startedAt: 1, updatedAt: 2,
    };
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === "OFFSCREEN_SYNC_TASKS") {
        entered.resolve();
        return late.promise;
      }
      return happyOffscreenResponse(message);
    });
    presentOffscreen("B");
    const readyB = send({ type: "OFFSCREEN_RUNTIME_READY" }, offscreenSender("B"));
    await entered.promise;
    presentOffscreen("C");
    const readyC = send({ type: "OFFSCREEN_RUNTIME_READY" }, offscreenSender("C"));
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => happyOffscreenResponse(message));
    late.resolve({ ok: true, hls: [stale], dash: [], live: [] });
    await Promise.all([readyB, readyC]);
    const tasks = await listUnified();
    expect(queue.isRunning(stale.id)).toBe(false);
    expect(tasks.find(({ task }) => task.id === stale.id)).toBeUndefined();
  });

  it("实际新 context 早于 READY 且启动 ACK 丢失仍归属新代", async () => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    presentOffscreen("A");
    await listUnified();
    presentOffscreen("C");
    let remote: HlsDownloadTask | undefined;
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === "OFFSCREEN_START_TASK") {
        remote = {
          id: message.taskId!, tabId: 1, sourceUrl: message.sourceUrl!, url: message.sourceUrl!,
          status: "downloading", total: 2, completed: 1, failed: 0, bytes: 3,
          retries: 0, startedAt: 1, updatedAt: Date.now(),
        };
        return undefined;
      }
      if (message.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: remote ? [remote] : [], dash: [], live: [] };
      return happyOffscreenResponse(message);
    });
    const result = await startHls("https://cdn.test/context-before-ready.m3u8");
    expect(result.ok).toBe(true);
    expect(queue.isRunning(result.task!.id)).toBe(true);
    const slot = queue.get(result.task!.id);
    await send({ type: "OFFSCREEN_RUNTIME_READY" }, offscreenSender("C"));
    await listUnified();
    expect(queue.get(result.task!.id)).toBe(slot);
    expect(startedOffscreenFor(result.task!.id)).toEqual(["OFFSCREEN_START_TASK"]);
  });

  it("hydrate 读库失败保持暂停，下次列表重试恢复", async () => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    await putTask(queuedHlsStorageTask({ taskId: "retry-hydrate", tabId: 1, sourceUrl: "https://cdn.test/retry.m3u8", startedAt: 1 }));
    const reads = vi.spyOn(hlsStorage, "loadRecoverableTasks").mockRejectedValueOnce(new Error("hydrate read failed"));
    try {
      await send({ type: "GET_ALL_UNIFIED_TASKS" });
      expect(queue.running("vod")).toEqual([]);
      expect(startedOffscreenFor("retry-hydrate")).toEqual([]);
      await listUnified();
      expect(queue.isRunning("retry-hydrate")).toBe(true);
      expect(startedOffscreenFor("retry-hydrate")).toEqual(["OFFSCREEN_START_TASK"]);
    } finally {
      reads.mockRestore();
    }
  });

  it.each(["failed", "late"] as const)("退出恢复 %s 读取不覆盖新状态", async (mode) => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    presentOffscreen("A");
    const id = (await startHls("https://cdn.test/exit-read.m3u8")).task!.id;
    const record = { ...(await getTask(id))!, status: "downloading" as const, totalSegments: 2, completedSegments: 1 };
    await putTask(record);
    const entered = deferred<void>();
    const late = deferred<typeof record | undefined>();
    const reads = vi.spyOn(hlsStorage, "getTask").mockImplementationOnce(async () => {
      entered.resolve();
      return late.promise;
    });
    try {
      env.chromeMock.runtime.getContexts.mockResolvedValue([]);
      const listing = listUnified();
      await entered.promise;
      presentOffscreen("C");
      await send({ type: "RESUME_HLS_DOWNLOAD", taskId: id });
      const completed = { ...(await listUnified()).find(({task}) => task.id === id)!.task, status: "completed" as const, updatedAt: Date.now() + 1000 };
      await send({ type: "HLS_DOWNLOAD_UPDATED", task: completed }, offscreenSender("C"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await vi.waitFor(async () => expect((await listUnified()).find(({task}) => task.id === id)?.task.status).toBe("completed"));
      if (mode === "failed") late.reject(new Error("exit read failed"));
      else late.resolve(record);
      await listing;
      expect(queue.isRunning(id)).toBe(false);
      expect((await listUnified()).find(({task}) => task.id === id)?.task.status).toBe("completed");
      expect(await getTask(id)).toEqual(record);
    } finally {
      reads.mockRestore();
    }
  });

  it.each(["hls", "dash"] as const)("%s 已 ACK 执行者退出保留原 ID/记录/分片且多等待仅晋升一次", async (engine) => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    presentOffscreen("A");
    if (engine === "hls") {
      env.chromeMock.runtime.getContexts.mockResolvedValue([]);
      env.chromeMock.offscreen.createDocument.mockImplementationOnce(async () => { presentOffscreen("A"); });
    }
    const result = engine === "hls" ? await startHls("https://cdn.test/acked.m3u8") : await startDash("https://cdn.test/acked.mpd");
    const id = (result as { taskId?: string }).taskId ?? (result as { task: { id: string } }).task.id;
    const fragment = { taskId: id, type: "media" as const, index: 0, uri: "https://cdn.test/0.ts", blob: new Blob(["abc"]), size: 3, downloadedAt: 1 };
    if (engine === "hls") {
      await putTask({ ...(await getTask(id))!, status: "downloading", totalSegments: 2, completedSegments: 1, totalBytes: 3 });
      await hlsStorage.saveSegments([fragment]);
    } else {
      await putDashTask({ ...(await getDashTask(id))!, status: "downloading", video: { total: 2, completed: 1, failed: 0, bytes: 3 } });
      await hlsStorage.saveSegments([fragment]);
    }
    const saved = engine === "hls" ? await getTask(id) : await getDashTask(id);
    const b = (await startHls("https://cdn.test/wait-b.m3u8", 1, 1)).task!.id;
    const c = (await startHls("https://cdn.test/wait-c.m3u8", 0)).task!.id;
    env.chromeMock.runtime.getContexts.mockResolvedValue([]);
    env.chromeMock.offscreen.createDocument.mockImplementationOnce(async () => { presentOffscreen("B"); });
    await Promise.all([listUnified(), listUnified()]);
    await vi.waitFor(() => expect({ starts: startedOffscreenFor(b), running: queue.running("vod"), waiting: queue.waiting("vod").map(({id}) => id) }).toEqual({ starts: ["OFFSCREEN_START_TASK"], running: [b], waiting: [c] }));
    expect(queue.isRunning(id)).toBe(false);
    expect(queue.isWaiting(c)).toBe(true);
    expect((await listUnified()).find(({ task }) => task.id === id)?.task.status).toBe("paused");
    expect(engine === "hls" ? await getTask(id) : await getDashTask(id)).toEqual(saved);
    expect(await hlsStorage.getSegments(id)).toEqual([fragment]);
    expect(startedOffscreenFor(id)).toHaveLength(1);
    expect(startedOffscreenFor(b)).toHaveLength(1);
    expect(startedOffscreenFor(c)).toEqual([]);
  });

  it.each(["hls", "dash", "hls-live"] as const)("%s 拒绝旧 READY 和同 ID 旧文档等时/更晚终态", async (engine) => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1, liveConcurrency: 1 });
    presentOffscreen("A");
    await send({ type: "OFFSCREEN_RUNTIME_READY" }, offscreenSender("A"));
    await listUnified();
    presentOffscreen("C");
    await send({ type: "OFFSCREEN_RUNTIME_READY" }, offscreenSender("C"));
    await listUnified();
    const started = engine === "hls" ? await startHls("https://cdn.test/c.m3u8") :
      engine === "dash" ? await startDash("https://cdn.test/c.mpd") : await startLive("https://cdn.test/live/c.m3u8");
    const id = (started as { taskId?: string; task?: { id: string } }).taskId ?? (started as { task: { id: string } }).task.id;
    const current = (await listUnified()).find(({ task }) => task.id === id)!.task;
    const slot = queue.get(id);
    const wire = engine === "hls" ? "HLS_DOWNLOAD_UPDATED" : engine === "dash" ? "DASH_DOWNLOAD_UPDATED" : "LIVE_RECORDING_UPDATED";
    await send({ type: "OFFSCREEN_RUNTIME_READY" }, offscreenSender("A"));
    for (const updatedAt of [current.updatedAt, current.updatedAt + 1000]) {
      await send({ type: wire, task: { ...current, status: engine === "hls-live" ? "stopped" : "completed", updatedAt } }, offscreenSender("A"));
      expect(queue.get(id)).toBe(slot);
      expect(queue.isRunning(id)).toBe(true);
    }
    const waiting = engine === "hls-live" ? await startLive("https://cdn.test/live/next.m3u8") : await startHls("https://cdn.test/next.m3u8");
    const nextId = (waiting as { taskId?: string }).taskId ?? (waiting as { task: { id: string } }).task.id;
    expect(queue.isWaiting(nextId)).toBe(true);
    const terminal = { ...current, status: engine === "hls-live" ? "stopped" : "completed", updatedAt: current.updatedAt + 2000 };
    await send({ type: wire, task: terminal }, offscreenSender("C"));
    await vi.waitFor(() => expect(queue.isRunning(nextId)).toBe(true));
    await send({ type: wire, task: terminal }, offscreenSender("C"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queue.isRunning(id)).toBe(false);
    expect(startedOffscreenFor(nextId)).toEqual([engine === "hls-live" ? "OFFSCREEN_START_LIVE" : "OFFSCREEN_START_TASK"]);
  });
});

describe("Offscreen 未知派发的退出凭证", () => {
  it("成功枚举为空时只释放 A 的槽，B 仅晋升一次，保留 A 的持久记录和分片", async () => {
    const { queue, a, b } = await queueBehindUncertainHls();
    const before = (await getTask(a))!;
    const mark = await getStartFailureIsolation(a);
    const fragment = { uri: "https://cdn.test/hls/a-0.ts" };
    const saved = {
      ...before, status: "downloading" as const, plan: { segments: [fragment, { uri: "https://cdn.test/hls/a-1.ts" }] },
      totalSegments: 2, completedSegments: 1, totalBytes: 3,
    };
    await putTask(saved);
    await hlsStorage.saveSegments([{
      taskId: a, type: "media", index: 0, ...fragment,
      blob: new Blob(["abc"]), size: 3, downloadedAt: 1,
    }]);
    const puts = vi.spyOn(hlsStorage, "putTask");
    try {
      env.chromeMock.runtime.getContexts.mockResolvedValue([]);
      await Promise.all([listUnified(), listUnified()]);
      await vi.waitFor(() => expect(startedOffscreenFor(b)).toEqual(["OFFSCREEN_START_TASK"]));
      expect(queue.running("vod")).toEqual([b]);
      expect(queue.get(a)).toBeUndefined();
      await listUnified();
      expect(startedOffscreenFor(a)).toEqual(["OFFSCREEN_START_TASK"]);
      expect(startedOffscreenFor(b)).toEqual(["OFFSCREEN_START_TASK"]);
      expect(puts.mock.calls.some(([row]) => row.taskId === a)).toBe(false);
      expect(await getTask(a)).toEqual(saved);
      const segments = await hlsStorage.getSegments(a);
      expect(segments).toEqual([expect.objectContaining({ ...fragment, index: 0, size: 3 })]);
      expect(await segments[0]!.blob.text()).toBe("abc");
      expect(await getStartFailureIsolation(a)).toEqual(mark);
    } finally {
      puts.mockRestore();
    }
  });

  it.each(["枚举报错", "同代快照仍 pending", "同代快照无效"] as const)("%s 时保留 A 的槽和 B 的队列位置", async (evidence) => {
    const { queue, a, b } = await queueBehindUncertainHls();
    const slot = queue.get(a);
    const before = await getTask(a);
    const mark = await getStartFailureIsolation(a);
    if (evidence === "枚举报错") {
      env.chromeMock.runtime.getContexts.mockRejectedValue(new Error("context enumeration failed"));
    } else {
      env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
        if (message.type === "OFFSCREEN_SYNC_TASKS") {
          return evidence === "同代快照仍 pending"
            ? { ok: true, hls: [], dash: [], live: [], pendingDispatchTaskIds: [a] }
            : { ok: true, hls: [], dash: [] };
        }
        return happyOffscreenResponse(message);
      });
    }

    await listUnified();
    expect(queue.running("vod")).toEqual([a]);
    expect(queue.get(a)).toBe(slot);
    expect(queue.isWaiting(b)).toBe(true);
    expect(startedOffscreenFor(a)).toEqual(["OFFSCREEN_START_TASK"]);
    expect(startedOffscreenFor(b)).toEqual([]);
    expect(await getTask(a)).toEqual(before);
    expect(await getStartFailureIsolation(a)).toEqual(mark);
  });

  it("旧枚举的空结果晚于 READY 换代和 B 晋升时，不释放新文档中 B 的未知派发", async () => {
    const { queue, a, b } = await queueBehindUncertainHls();
    const c = (await send({
      type: "START_HLS_DOWNLOAD", tabId: 1, url: "https://cdn.test/hls/uncertain-c.m3u8",
      variantUri: null, priority: -1,
    }) as Awaited<ReturnType<typeof startHls>>).task!.id;
    expect(queue.waiting("vod").map(({ id }) => id)).toEqual([b, c]);
    const { getContexts, sendMessage } = env.chromeMock.runtime;
    const oldEnumerationStarted = deferred<void>();
    const oldEnumeration = deferred<[]>();
    getContexts.mockImplementationOnce(() => {
      oldEnumerationStarted.resolve();
      return oldEnumeration.promise;
    });
    const oldList = listUnified();
    await oldEnumerationStarted.promise;
    const before = await getTask(a);
    let bDispatched = false;
    sendMessage.mockImplementation(async (message) => {
      if (message.type === "OFFSCREEN_START_TASK" && message.taskId === b) {
        bDispatched = true;
        return undefined;
      }
      if (message.type === "OFFSCREEN_SYNC_TASKS" && bDispatched) return undefined;
      return happyOffscreenResponse(message);
    });

    try {
      const replacement = offscreenSender("new-offscreen");
      presentOffscreen(replacement.documentId!);
      await send({ type: "OFFSCREEN_RUNTIME_READY" }, replacement);
      // 列表会等待 READY 触发的 hydrate，包括 B 的派发及缺失回执对账。
      await listUnified();
      expect(startedOffscreenFor(b)).toEqual(["OFFSCREEN_START_TASK"]);
      const replacementSlot = queue.get(b);
      expect(queue.running("vod")).toEqual([b]);
      expect(queue.isWaiting(c)).toBe(true);
      oldEnumeration.resolve([]);
      await oldList;
      expect(queue.running("vod")).toEqual([b]);
      expect(queue.get(b)).toBe(replacementSlot);
      expect(queue.isWaiting(c)).toBe(true);
      expect(startedOffscreenFor(a)).toEqual(["OFFSCREEN_START_TASK"]);
      expect(startedOffscreenFor(b)).toEqual(["OFFSCREEN_START_TASK"]);
      expect(startedOffscreenFor(c)).toEqual([]);
      expect(await getTask(a)).toEqual(before);
    } finally {
      oldEnumeration.resolve([]);
      await oldList;
    }
  });
});

describe("HLS／DASH 派发待确认标记的持久化凭证", () => {
  it.each(["hls", "dash"] as const)("%s 的启动 ACK、内存完成和完成写入失败都不足以清标记", async (engine) => {
    const sender = offscreenSender("completion-offscreen");
    presentOffscreen(sender.documentId!);
    await send({ type: "OFFSCREEN_RUNTIME_READY" }, sender);
    const sourceUrl = `https://cdn.test/${engine}/pending-completion.${engine === "hls" ? "m3u8" : "mpd"}`;
    const started = engine === "hls"
      ? await startHls(sourceUrl).then(({ ok, task }) => ({ ok, taskId: task?.id }))
      : await startDash(sourceUrl);
    expect(started).toMatchObject({ ok: true, taskId: expect.any(String) });
    const taskId = started.taskId!;
    const mark = await getStartFailureIsolation(taskId);
    expect(mark).toMatchObject({ taskId, engine, reason: dispatchPendingReason });

    const previous = (await listUnified()).find(({ task }) => task.id === taskId);
    expect(previous?.kind).toBe(engine);
    const completed = { ...previous!.task, status: "completed", updatedAt: Date.now() + 1 };
    const wire = engine === "hls" ? "HLS_DOWNLOAD_UPDATED" : "DASH_DOWNLOAD_UPDATED";
    await send({ type: wire, task: completed }, sender);

    const readRaw = () => engine === "hls" ? getTask(taskId) : getDashTask(taskId);
    const before = (await readRaw())!;
    expect(before.status).toBe("queued");
    const putCompleted = async () => {
      if (engine === "hls") {
        await hlsStorage.putTask({ ...(await getTask(taskId))!, status: "completed" });
      } else {
        await hlsStorage.putDashTask({ ...(await getDashTask(taskId))!, status: "completed" });
      }
    };
    const rejectedWrite = new Error("completion write failed");
    const writes = engine === "hls" ? vi.spyOn(hlsStorage, "putTask") : vi.spyOn(hlsStorage, "putDashTask");
    try {
      writes.mockRejectedValueOnce(rejectedWrite);
      await expect(putCompleted()).rejects.toThrow(rejectedWrite);
      expect((await listUnified()).find(({ task }) => task.id === taskId)?.task.status).toBe("completed");
      expect(await readRaw()).toEqual(before);
      expect(await getStartFailureIsolation(taskId)).toEqual(mark);
    } finally {
      writes.mockRestore();
    }

    await putCompleted();
    expect((await readRaw())?.status).toBe("completed");
    const failedRead = vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(() => {
      throw new Error("completion read failed");
    });
    const failedGet = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(() => {
      throw new Error("completion read failed");
    });
    try {
      await listUnified();
      expect(failedRead.mock.calls.length + failedGet.mock.calls.length).toBeGreaterThan(0);
      expect(await getStartFailureIsolation(taskId)).toEqual(mark);
    } finally {
      failedRead.mockRestore();
      failedGet.mockRestore();
    }
    await listUnified();
    expect(await getStartFailureIsolation(taskId)).toBeUndefined();
    expect(startedOffscreenFor(taskId)).toEqual([engine === "hls" ? "OFFSCREEN_START_TASK" : "OFFSCREEN_START_DASH_TASK"]);
  });

  it.each(["hls", "dash"] as const)("%s 重启后对 queued 保留隔离且不写库，已持久完成则清理标记", async (engine) => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    const taskId = `${engine}-queued-pending`;
    const completedId = `${engine}-completed-pending`;
    const sourceUrl = `https://cdn.test/${engine}/hydrate-pending.${engine === "hls" ? "m3u8" : "mpd"}`;
    for (const [id, status] of [[taskId, "queued"], [completedId, "completed"]] as const) {
      if (engine === "hls") {
        await putTask({ ...queuedHlsStorageTask({ taskId: id, tabId: 1, sourceUrl, startedAt: 1 }), status });
      } else {
        await putDashTask(recordFromDashTask({
          id, tabId: 1, sourceUrl, status,
          video: { total: 0, completed: 0, failed: 0, bytes: 0 }, retries: 0, startedAt: 1, updatedAt: 2,
        }));
      }
      await markStartFailureIsolation(id, dispatchPendingReason, engine);
    }
    const mark = await getStartFailureIsolation(taskId);
    const before = engine === "hls" ? await getTask(taskId) : await getDashTask(taskId);
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    const writes = engine === "hls" ? vi.spyOn(hlsStorage, "putTask") : vi.spyOn(hlsStorage, "putDashTask");
    try {
      await listUnified();
      expect(writes).not.toHaveBeenCalled();
      expect(queue.get(taskId)).toBeUndefined();
      expect(startedOffscreenFor(taskId)).toEqual([]);
      expect(engine === "hls" ? await getTask(taskId) : await getDashTask(taskId)).toEqual(before);
      expect(await getStartFailureIsolation(taskId)).toEqual(mark);
      expect(await getStartFailureIsolation(completedId)).toBeUndefined();
    } finally {
      writes.mockRestore();
    }
  });
});

describe("排队任务暂停 / 取消 / 停止后跨重启保持状态", () => {
  it("HLS 排队后暂停，重启保持暂停且不自动开始", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    const first = await startHls("https://cdn.test/hls-hold.m3u8");
    const second = await startHls("https://cdn.test/hls-pause.m3u8");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.task?.status).toBe("queued");

    const paused = await send({
      type: "PAUSE_HLS_DOWNLOAD",
      taskId: second.task?.id,
      tabId: 1,
    }) as { ok?: boolean; error?: string };
    expect(paused).toEqual({ ok: true });
    expect((await getTask(second.task!.id))?.status).toBe("paused");

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const item = (await listUnified()).find((entry) => entry.task.id === second.task?.id);
    expect(item?.kind).toBe("hls");
    expect(item?.task.status).toBe("paused");
    expect((await getTask(second.task!.id))?.status).toBe("paused");
    expect(startedOffscreenFor(second.task!.id)).toHaveLength(0);
  });

  it("HLS 排队后取消，重启保持取消且不自动开始", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    await startHls("https://cdn.test/hls-hold-cancel.m3u8");
    const second = await startHls("https://cdn.test/hls-cancel.m3u8");
    expect(second.task?.status).toBe("queued");

    const canceled = await send({
      type: "CANCEL_HLS_DOWNLOAD",
      taskId: second.task?.id,
      tabId: 1,
    }) as { ok?: boolean };
    expect(canceled).toEqual({ ok: true });
    expect((await getTask(second.task!.id))?.status).toBe("canceled");

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const item = (await listUnified()).find((entry) => entry.task.id === second.task?.id);
    expect(item?.kind).toBe("hls");
    expect(item?.task.status).toBe("canceled");
    expect((await getTask(second.task!.id))?.status).toBe("canceled");
    expect(startedOffscreenFor(second.task!.id)).toHaveLength(0);
  });

  it("DASH 排队后暂停，重启保持暂停且不自动开始", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    const first = await startDash("https://cdn.test/dash-hold.mpd");
    const second = await startDash("https://cdn.test/dash-pause.mpd");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);

    const queued = await getDashTask(second.taskId!);
    expect(queued?.status).toBe("queued");

    const paused = await send({
      type: "PAUSE_DASH_DOWNLOAD",
      taskId: second.taskId,
    }) as { ok?: boolean };
    expect(paused).toEqual({ ok: true });
    expect((await getDashTask(second.taskId!))?.status).toBe("paused");

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const item = (await listUnified()).find((entry) => entry.task.id === second.taskId);
    expect(item?.kind).toBe("dash");
    expect(item?.task.status).toBe("paused");
    expect((await getDashTask(second.taskId!))?.status).toBe("paused");
    expect(startedOffscreenFor(second.taskId!)).toHaveLength(0);
  });

  it("DASH 排队后取消，重启保持取消且不自动开始", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    await startDash("https://cdn.test/dash-hold-cancel.mpd");
    const second = await startDash("https://cdn.test/dash-cancel.mpd");
    expect((await getDashTask(second.taskId!))?.status).toBe("queued");

    const canceled = await send({
      type: "CANCEL_DASH_DOWNLOAD",
      taskId: second.taskId,
    }) as { ok?: boolean };
    expect(canceled).toEqual({ ok: true });
    expect((await getDashTask(second.taskId!))?.status).toBe("canceled");

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const item = (await listUnified()).find((entry) => entry.task.id === second.taskId);
    expect(item?.kind).toBe("dash");
    expect(item?.task.status).toBe("canceled");
    expect((await getDashTask(second.taskId!))?.status).toBe("canceled");
    expect(startedOffscreenFor(second.taskId!)).toHaveLength(0);
  });

  it("Live 排队后暂停，重启保持暂停且不自动开始", async () => {
    resetDefaultTaskQueue({ liveConcurrency: 1 });
    const first = await startLive("https://cdn.test/live-hold.m3u8");
    const second = await startLive("https://cdn.test/live-pause.m3u8");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.task?.status).toBe("queued");

    const paused = await send({
      type: "PAUSE_LIVE_RECORDING",
      taskId: second.task?.id,
    }) as { ok?: boolean };
    expect(paused).toEqual({ ok: true });
    expect((await getLiveTask(second.task!.id))?.status).toBe("paused");

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const item = (await listUnified()).find((entry) => entry.task.id === second.task?.id);
    expect(item?.kind).toBe("hls-live");
    expect(item?.task.status).toBe("paused");
    expect((await getLiveTask(second.task!.id))?.status).toBe("paused");
    expect(startedOffscreenFor(second.task!.id)).toHaveLength(0);
  });

  it("Live 排队后停止，重启保持停止且不自动开始", async () => {
    resetDefaultTaskQueue({ liveConcurrency: 1 });
    await startLive("https://cdn.test/live-hold-stop.m3u8");
    const second = await startLive("https://cdn.test/live-stop.m3u8");
    expect(second.task?.status).toBe("queued");

    const stopped = await send({
      type: "STOP_LIVE_RECORDING",
      taskId: second.task?.id,
    }) as { ok?: boolean };
    expect(stopped).toEqual({ ok: true });
    expect((await getLiveTask(second.task!.id))?.status).toBe("stopped");

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const item = (await listUnified()).find((entry) => entry.task.id === second.task?.id);
    expect(item?.kind).toBe("hls-live");
    expect(item?.task.status).toBe("stopped");
    expect((await getLiveTask(second.task!.id))?.status).toBe("stopped");
    expect(startedOffscreenFor(second.task!.id)).toHaveLength(0);
  });

  it("队列已分配但派发失败时写入 failed，重启后不会再启动", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      if (message?.type === "OFFSCREEN_START_TASK") {
        return { ok: false, error: "offscreen dispatch failed" };
      }
      return undefined;
    });

    const started = await startHls("https://cdn.test/hls-dispatch-fail.m3u8");
    expect(started.ok).toBe(false);

    const rows = await hlsStorage.listTasks();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("failed");
    const taskId = rows[0]!.taskId;

    env.chromeMock.runtime.sendMessage.mockClear();
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      return undefined;
    });
    await resetPersistedHydrateStateForTests({ clearIdb: false });

    const item = (await listUnified()).find((entry) => entry.task.id === taskId);
    expect(item?.kind).toBe("hls");
    expect(item?.task.status).toBe("failed");
    expect((await getTask(taskId))?.status).toBe("failed");
    expect(startedOffscreenFor(taskId)).toHaveLength(0);
  });

  it("排队暂停写入 IndexedDB 失败时返回失败，内存与数据库仍为 queued", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    await startHls("https://cdn.test/hls-hold-persist-fail.m3u8");
    const second = await startHls("https://cdn.test/hls-persist-fail.m3u8");
    expect(second.task?.status).toBe("queued");

    const spy = vi.spyOn(hlsStorage, "putTask").mockRejectedValueOnce(
      new Error("idb write failed")
    );
    const paused = await send({
      type: "PAUSE_HLS_DOWNLOAD",
      taskId: second.task?.id,
      tabId: 1,
    }) as { ok?: boolean; error?: string };
    spy.mockRestore();

    expect(paused.ok).toBe(false);
    expect(String(paused.error ?? "")).toContain("idb write failed");
    expect((await getTask(second.task!.id))?.status).toBe("queued");

    const item = (await listUnified()).find((entry) => entry.task.id === second.task?.id);
    expect(item?.task.status).toBe("queued");
  });
});

describe("V0.3.3-H2 启动参数恢复与持久化边界", () => {
  it("HLS 非默认 Variant 排队暂停后，重启继续仍使用原 Variant URI", async () => {
    // 并发为 0 时任务只会入队、不会被派发，便于单独验证重启后继续。
    resetDefaultTaskQueue({ vodConcurrency: 0 });
    const variantUri = "https://cdn.test/hls/720p.m3u8";
    const second = await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 1,
      url: "https://cdn.test/hls/master.m3u8",
      variantUri,
    }) as { ok?: boolean; task?: { id: string; status: string } };
    expect(second.ok).toBe(true);
    expect(second.task?.status).toBe("queued");

    const paused = await send({
      type: "PAUSE_HLS_DOWNLOAD",
      taskId: second.task?.id,
      tabId: 1,
    }) as { ok?: boolean };
    expect(paused).toEqual({ ok: true });
    expect((await getTask(second.task!.id))?.variantUri).toBe(variantUri);

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    await listUnified();

    expect((await getTask(second.task!.id))?.variantUri).toBe(variantUri);
    const resumed = await send({
      type: "RESUME_HLS_DOWNLOAD",
      taskId: second.task?.id,
      tabId: 1,
    }) as { ok?: boolean; error?: string };
    expect(resumed).toEqual({ ok: true });

    const start = env.chromeMock.runtime.sendMessage.mock.calls
      .map((call) => call[0] as { type?: string; taskId?: string; variantUri?: string | null })
      .find((message) => message.type === "OFFSCREEN_START_TASK" && message.taskId === second.task?.id);
    expect(start?.variantUri).toBe(variantUri);
  });

  it("Live 暂停占位是冷启动首条继续命令时，仍用原 Variant 首次启动", async () => {
    resetDefaultTaskQueue({ liveConcurrency: 0 });
    const variantUri = "https://cdn.test/live/720p.m3u8";
    const second = await send({
      type: "START_LIVE_RECORDING",
      tabId: 8,
      url: "https://cdn.test/live/master.m3u8",
      variantUri,
    }) as { ok?: boolean; task?: { id: string; status: string } };
    expect(second.ok).toBe(true);
    expect(second.task?.status).toBe("queued");

    expect((await send({
      type: "PAUSE_LIVE_RECORDING",
      taskId: second.task?.id,
    }) as { ok?: boolean }).ok).toBe(true);
    expect((await getLiveTask(second.task!.id))?.variantUri).toBe(variantUri);

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    resetDefaultTaskQueue({ liveConcurrency: 1 });
    const placeholder = (await getLiveTask(second.task!.id))!;
    expect(placeholder.variantUri).toBe(variantUri);
    presentOffscreen("live-placeholder");
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) =>
      message.type === "OFFSCREEN_SYNC_TASKS"
        ? { ok: true, hls: [], dash: [], live: [{ ...second.task, status: "paused", updatedAt: placeholder.updatedAt }] }
        : happyOffscreenResponse(message)
    );
    const resumed = await send({
      type: "RESUME_LIVE_RECORDING",
      taskId: second.task?.id,
    }) as { ok?: boolean; error?: string };
    expect(resumed).toEqual({ ok: true });

    const start = env.chromeMock.runtime.sendMessage.mock.calls
      .map((call) => call[0] as { type?: string; taskId?: string; variantUri?: string | null })
      .find((message) => message.type === "OFFSCREEN_START_LIVE" && message.taskId === second.task?.id);
    expect(start?.variantUri).toBe(variantUri);
  });

  it("Live 持久暂停零分片直接继续；待确认时不二次派发且保留执行槽", async () => {
    const queue = resetDefaultTaskQueue({ liveConcurrency: 1 });
    const taskId = "live-paused-observed";
    const variantUri = "https://cdn.test/live/720p.m3u8";
    const placeholder = queuedLiveStorageTask({
      taskId, tabId: 8, sourceUrl: "https://cdn.test/live/master.m3u8", variantUri,
      startedAt: 1, status: "paused",
    });
    const record = {
      ...placeholder,
      playlistUrl: variantUri,
      recording: { ...placeholder.recording, observations: 1 },
    };
    await putLiveTask(record);
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    presentOffscreen("live-resume-pending");
    let pending = false;
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.taskId === taskId && offscreenStartTypes.has(message.type ?? "")) {
        pending = true;
        throw new Error("ack lost");
      }
      if (message.type === "OFFSCREEN_SYNC_TASKS" && pending) {
        return { ok: true, hls: [], dash: [], live: [], pendingDispatchTaskIds: [taskId] };
      }
      return happyOffscreenResponse(message);
    });

    const resume = { type: "RESUME_LIVE_RECORDING", taskId };
    for (let i = 0; i < 2; i += 1) {
      expect(await send(resume)).toMatchObject({ ok: false, error: expect.stringContaining("待确认") });
    }
    expect(startedOffscreenFor(taskId)).toEqual(["OFFSCREEN_RESUME_LIVE"]);
    expect(queue.isRunning(taskId)).toBe(true);
    expect(await getLiveTask(taskId)).toEqual(record);
  });

  it("DASH 暂停占位冷启动直接走 RESUME，清晰度与音轨保留在原任务", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 0 });
    const second = await send({
      type: "START_DASH_DOWNLOAD",
      tabId: 1,
      url: "https://cdn.test/dash/movie.mpd",
      videoRepresentationId: "video-720",
      audioRepresentationId: "audio-it",
    }) as { ok?: boolean; taskId?: string };
    expect(second.ok).toBe(true);
    expect((await getDashTask(second.taskId!))?.videoRepresentationId).toBe("video-720");
    expect((await getDashTask(second.taskId!))?.audioRepresentationId).toBe("audio-it");

    expect((await send({
      type: "PAUSE_DASH_DOWNLOAD",
      taskId: second.taskId,
    }) as { ok?: boolean }).ok).toBe(true);

    env.chromeMock.runtime.sendMessage.mockClear();
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    resetDefaultTaskQueue({ vodConcurrency: 1 });

    const stored = await getDashTask(second.taskId!);
    expect(stored?.videoRepresentationId).toBe("video-720");
    expect(stored?.audioRepresentationId).toBe("audio-it");
    const resumed = await send({
      type: "RESUME_DASH_DOWNLOAD",
      taskId: second.taskId,
    }) as { ok?: boolean; error?: string };
    expect(resumed).toEqual({ ok: true });

    expect(startedOffscreenFor(second.taskId!)).toEqual(["OFFSCREEN_RESUME_DASH_TASK"]);
  });

  it("HLS 初始写入失败时不入队，返回错误，重启也不会发明任务", async () => {
    const spy = vi.spyOn(hlsStorage, "putTask").mockRejectedValueOnce(
      new Error("idb unavailable")
    );
    const started = await startHls("https://cdn.test/hls/put-fail.m3u8");
    spy.mockRestore();

    expect(started.ok).toBe(false);
    expect(String(started.error ?? "")).toContain("任务记录写入失败");
    expect(String(started.error ?? "")).toContain("idb unavailable");
    expect(await hlsStorage.listTasks()).toHaveLength(0);

    await resetPersistedHydrateStateForTests({ clearIdb: false });
    const tasks = await listUnified();
    expect(tasks.some((entry) => (entry.task.sourceUrl ?? "").includes("put-fail.m3u8"))).toBe(false);
  });

  it("DASH 初始写入失败时不入队，返回错误，重启也不会发明任务", async () => {
    const spy = vi.spyOn(hlsStorage, "putDashTask").mockRejectedValueOnce(
      new Error("idb unavailable")
    );
    const started = await startDash("https://cdn.test/dash/put-fail.mpd");
    spy.mockRestore();

    expect(started.ok).toBe(false);
    expect(String(started.error ?? "")).toContain("任务记录写入失败");
    expect(await hlsStorage.listDashTasks()).toHaveLength(0);

    await resetPersistedHydrateStateForTests({ clearIdb: false });
    const tasks = await listUnified();
    expect(tasks.some((entry) => (entry.task.sourceUrl ?? "").includes("dash/put-fail.mpd"))).toBe(false);
  });

  it("Live 初始写入失败时不入队，返回错误，重启也不会发明任务", async () => {
    const spy = vi.spyOn(hlsStorage, "putLiveTask").mockRejectedValueOnce(
      new Error("idb unavailable")
    );
    const started = await startLive("https://cdn.test/live/put-fail.m3u8");
    spy.mockRestore();

    expect(started.ok).toBe(false);
    expect(String(started.error ?? "")).toContain("任务记录写入失败");
    expect(await hlsStorage.listLiveTasks()).toHaveLength(0);

    await resetPersistedHydrateStateForTests({ clearIdb: false });
    const tasks = await listUnified();
    expect(tasks.some((entry) => (entry.task.sourceUrl ?? "").includes("live/put-fail.m3u8"))).toBe(false);
  });

  it("启动派发失败且 failed 状态写入也失败时，本会话显示失败并返回持久化错误，IDB 仍为 queued", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      if (message?.type === "OFFSCREEN_START_TASK") {
        return { ok: false, error: "offscreen dispatch failed" };
      }
      return undefined;
    });

    const realPutTask = hlsStorage.putTask;
    const spy = vi.spyOn(hlsStorage, "putTask").mockImplementation(async (record) => {
      if (record.status === "failed") {
        throw new Error("idb write failed");
      }
      return realPutTask(record);
    });

    const started = await startHls("https://cdn.test/hls/fail-persist-failed.m3u8");
    spy.mockRestore();

    expect(started.ok).toBe(false);
    expect(String(started.error ?? "")).toContain("offscreen dispatch failed");
    expect(String(started.error ?? "")).toContain("失败状态未能保存");
    expect(String(started.error ?? "")).toContain("idb write failed");

    const rows = await hlsStorage.listTasks();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("queued");
    const taskId = rows[0]!.taskId;

    const item = (await listUnified()).find((entry) => entry.task.id === taskId);
    expect(item?.task.status).toBe("failed");

    const mark = await getStartFailureIsolation(taskId);
    expect(mark?.taskId).toBe(taskId);
    expect(String(mark?.reason ?? "")).toContain("idb write failed");

    // 完整重启后内存清空，IDB 仍是 queued，但隔离标记仍在，
    // hydrate 不得把该任务重新入队或自动启动。
    // 这里继续让 failed 状态写盘失败，以覆盖「标记在、IDB 仍 queued」这条路径；
    // 写盘后来成功并清标记，由后面的 H3 用例覆盖。
    const realPutAfter = hlsStorage.putTask;
    const persistSpy = vi.spyOn(hlsStorage, "putTask").mockImplementation(async (record) => {
      if (record.status === "failed") {
        throw new Error("idb write failed");
      }
      return realPutAfter(record);
    });
    env.chromeMock.runtime.sendMessage.mockClear();
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      if (message?.type === "OFFSCREEN_START_TASK") {
        throw new Error("should not auto-start isolated task");
      }
      return undefined;
    });
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    const afterRestart = (await listUnified()).find((entry) => entry.task.id === taskId);
    expect(afterRestart?.task.status).toBe("failed");
    expect((await getTask(taskId))?.status).toBe("queued");
    expect(startedOffscreenFor(taskId)).toHaveLength(0);
    expect(await getStartFailureIsolation(taskId)).toBeTruthy();
    persistSpy.mockRestore();
  });
});

describe("V0.3.3-H3 启动失败隔离标记", () => {
  it("hydrate 时若 failed 状态最终写成功，会清除隔离标记", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      if (message?.type === "OFFSCREEN_START_TASK") {
        return { ok: false, error: "offscreen dispatch failed" };
      }
      return undefined;
    });

    const realPutTask = hlsStorage.putTask;
    const spy = vi.spyOn(hlsStorage, "putTask").mockImplementation(async (record) => {
      if (record.status === "failed") {
        throw new Error("idb write failed");
      }
      return realPutTask(record);
    });
    const started = await startHls("https://cdn.test/hls/iso-clear.m3u8");
    spy.mockRestore();
    expect(started.ok).toBe(false);
    const taskId = (await hlsStorage.listTasks())[0]!.taskId;
    expect(await getStartFailureIsolation(taskId)).toBeTruthy();
    expect((await getTask(taskId))?.status).toBe("queued");

    env.chromeMock.runtime.sendMessage.mockClear();
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      return undefined;
    });
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    const after = (await listUnified()).find((entry) => entry.task.id === taskId);
    expect(after?.task.status).toBe("failed");
    expect((await getTask(taskId))?.status).toBe("failed");
    expect(await getStartFailureIsolation(taskId)).toBeUndefined();
    expect(startedOffscreenFor(taskId)).toHaveLength(0);
  });

  it("DASH 失败状态写入失败时写入隔离标记，重启后不会自动开始", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      if (message?.type === "OFFSCREEN_START_DASH_TASK") {
        return { ok: false, error: "dash dispatch failed" };
      }
      return undefined;
    });
    const realPut = hlsStorage.putDashTask;
    const spy = vi.spyOn(hlsStorage, "putDashTask").mockImplementation(async (record) => {
      if (record.status === "failed") throw new Error("idb write failed");
      return realPut(record);
    });
    const started = await startDash("https://cdn.test/dash/iso-fail.mpd");
    spy.mockRestore();
    expect(started.ok).toBe(false);
    const taskId = (await hlsStorage.listDashTasks())[0]!.taskId;
    expect(await getStartFailureIsolation(taskId)).toMatchObject({ reason: expect.stringContaining("idb write failed") });

    const realPutAfter = hlsStorage.putDashTask;
    const persistSpy = vi.spyOn(hlsStorage, "putDashTask").mockImplementation(async (record) => {
      if (record.status === "failed") throw new Error("idb write failed");
      return realPutAfter(record);
    });
    env.chromeMock.runtime.sendMessage.mockClear();
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      if (message?.type === "OFFSCREEN_START_DASH_TASK") {
        throw new Error("should not auto-start isolated dash task");
      }
      return undefined;
    });
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    const after = (await listUnified()).find((entry) => entry.task.id === taskId);
    expect(after?.task.status).toBe("failed");
    expect((await getDashTask(taskId))?.status).toBe("queued");
    expect(startedOffscreenFor(taskId)).toHaveLength(0);
    expect(await getStartFailureIsolation(taskId)).toBeTruthy();
    persistSpy.mockRestore();
  });

  it("Live 失败状态写入失败时写入隔离标记，重启后不会自动开始", async () => {
    resetDefaultTaskQueue({ liveConcurrency: 1 });
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      if (message?.type === "OFFSCREEN_START_LIVE") {
        throw new Error("live dispatch failed");
      }
      return undefined;
    });
    const realPut = hlsStorage.putLiveTask;
    const spy = vi.spyOn(hlsStorage, "putLiveTask").mockImplementation(async (record) => {
      if (record.status === "failed") throw new Error("idb write failed");
      return realPut(record);
    });
    const started = await startLive("https://cdn.test/live/iso-fail.m3u8");
    spy.mockRestore();
    expect(started.ok).toBe(false);
    const taskId = (await hlsStorage.listLiveTasks())[0]!.taskId;
    expect(await getStartFailureIsolation(taskId)).toBeTruthy();

    const realPutAfter = hlsStorage.putLiveTask;
    const persistSpy = vi.spyOn(hlsStorage, "putLiveTask").mockImplementation(async (record) => {
      if (record.status === "failed") throw new Error("idb write failed");
      return realPutAfter(record);
    });
    env.chromeMock.runtime.sendMessage.mockClear();
    env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
      if (message?.type === "OFFSCREEN_PING") return { ok: true };
      if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      if (message?.type === "OFFSCREEN_START_LIVE") {
        throw new Error("should not auto-start isolated live task");
      }
      return undefined;
    });
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    const after = (await listUnified()).find((entry) => entry.task.id === taskId);
    expect(after?.task.status).toBe("failed");
    expect((await getLiveTask(taskId))?.status).toBe("queued");
    expect(startedOffscreenFor(taskId)).toHaveLength(0);
    expect(await getStartFailureIsolation(taskId)).toBeTruthy();
    persistSpy.mockRestore();
  });
});
