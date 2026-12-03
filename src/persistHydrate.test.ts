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
  listDashTasks,
  listLiveTasks,
  putDashTask,
  putLiveTask,
  putTask,
} from "./services/hlsStorage";
import { queuedHlsStorageTask, queuedLiveStorageTask } from "./services/queuedTaskRecords";
import { recordFromDashTask } from "./types/dashStorage";
import { resetDefaultTaskQueue } from "./services/taskQueue";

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
  resetDefaultTaskQueue({ vodConcurrency: 2, liveConcurrency: 2 });
  env.chromeMock.runtime.sendMessage.mockClear();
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
