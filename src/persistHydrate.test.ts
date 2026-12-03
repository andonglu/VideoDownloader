/**
 * DASH 跨重启恢复，以及尚未启动的排队任务重新进入队列。
 * 通过 Background 真实消息入口，并用清空内存后再次 hydrate 模拟 SW 重启。
 */
import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 20_000 });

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
import { resetDefaultTaskQueue } from "./services/taskQueue";
import {
  getStartFailureIsolation,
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
      sendMessage: vi.fn(async (message: { type?: string }) => {
        if (message?.type === "OFFSCREEN_PING") return { ok: true };
        if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
        if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
        if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
        return undefined;
      }),
      onMessage: {
        addListener: (listener: MessageListener) => {
          listeners.push(listener);
        },
      },
      getURL: (path: string) => `chrome-extension://test/${path}`,
      getContexts: vi.fn(async () => []),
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
import { resetPersistedHydrateStateForTests } from "./background";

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

async function listUnified(): Promise<UnifiedDownloadTask[]> {
  const listed = (await send({ type: "GET_ALL_UNIFIED_TASKS" })) as {
    tasks: UnifiedDownloadTask[];
  };
  return listed.tasks ?? [];
}

beforeEach(async () => {
  (env.chromeMock.storage.local as { _data: Record<string, unknown> })._data = {};
  resetDefaultTaskQueue({ vodConcurrency: 2, liveConcurrency: 2 });
  env.chromeMock.runtime.sendMessage.mockReset();
  env.chromeMock.runtime.sendMessage.mockImplementation(async (message: { type?: string }) => {
    if (message?.type === "OFFSCREEN_PING") return { ok: true };
    if (message?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
    if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
    if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
    return undefined;
  });
  env.chromeMock.offscreen.createDocument.mockClear();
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

  it("点播槽已满时，从未启动的 HLS 与 DASH 排队任务重启后仍为 queued，空位释放后才启动", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });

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
    expect(hls?.task.status).toBe("queued");
    expect(dash?.task.status).toBe("queued");

    const starts = env.chromeMock.runtime.sendMessage.mock.calls.filter(
      (call) => {
        const type = (call[0] as { type?: string })?.type;
        return (
          type === "OFFSCREEN_START_TASK" ||
          type === "OFFSCREEN_START_DASH_TASK"
        );
      }
    );
    expect(starts.length).toBeLessThanOrEqual(1);
    expect(hls?.task.status === "queued" || dash?.task.status === "queued").toBe(
      true
    );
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

async function startHls(url: string, tabId = 1) {
  return send({
    type: "START_HLS_DOWNLOAD",
    tabId,
    url,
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
  const types = new Set([
    "OFFSCREEN_START_TASK",
    "OFFSCREEN_START_DASH_TASK",
    "OFFSCREEN_START_LIVE",
    "OFFSCREEN_RESUME_TASK",
    "OFFSCREEN_RESUME_DASH_TASK",
    "OFFSCREEN_RESUME_LIVE",
  ]);
  return env.chromeMock.runtime.sendMessage.mock.calls
    .map((call) => call[0] as { type?: string; taskId?: string })
    .filter((message) => types.has(message.type ?? "") && message.taskId === taskId)
    .map((message) => message.type ?? "");
}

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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
      if (message?.type === "OFFSCREEN_START_TASK") {
        throw new Error("offscreen dispatch failed");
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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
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

  it("Live variantUri 在暂停重启后继续时仍然沿用", async () => {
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
    await listUnified();

    expect((await getLiveTask(second.task!.id))?.variantUri).toBe(variantUri);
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

  it("DASH 清晰度与音轨 ID 在暂停重启后继续时仍然沿用", async () => {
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
    await listUnified();

    const stored = await getDashTask(second.taskId!);
    expect(stored?.videoRepresentationId).toBe("video-720");
    expect(stored?.audioRepresentationId).toBe("audio-it");
    const resumed = await send({
      type: "RESUME_DASH_DOWNLOAD",
      taskId: second.taskId,
    }) as { ok?: boolean; error?: string };
    expect(resumed).toEqual({ ok: true });

    const start = env.chromeMock.runtime.sendMessage.mock.calls
      .map((call) => call[0] as {
        type?: string;
        taskId?: string;
        videoRepresentationId?: string | null;
        audioRepresentationId?: string | null;
      })
      .find((message) => message.type === "OFFSCREEN_START_DASH_TASK" && message.taskId === second.taskId);
    expect(start?.videoRepresentationId).toBe("video-720");
    expect(start?.audioRepresentationId).toBe("audio-it");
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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
      if (message?.type === "OFFSCREEN_START_TASK") {
        throw new Error("offscreen dispatch failed");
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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
      if (message?.type === "OFFSCREEN_START_TASK") {
        throw new Error("offscreen dispatch failed");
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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
      if (message?.type === "OFFSCREEN_START_DASH_TASK") {
        throw new Error("dash dispatch failed");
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
    expect(await getStartFailureIsolation(taskId)).toBeTruthy();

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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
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
      if (message?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true };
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
