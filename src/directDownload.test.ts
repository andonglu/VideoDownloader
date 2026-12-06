/**
 * Direct 进入统一历史与点播队列：通过 Background 真实消息入口验收。
 */
import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DirectDownloadTask, UnifiedDownloadTask } from "./types/task";
import {
  closeHlsStorage,
  listDirectTasks,
  putDirectTask,
} from "./services/hlsStorage";
import * as hlsStorage from "./services/hlsStorage";
import { getStartFailureIsolation, markStartFailureIsolation } from "./services/startFailureIsolation";
import { getDefaultTaskQueue, resetDefaultTaskQueue } from "./services/taskQueue";

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void
) => boolean | void;

interface FakeDownload {
  id: number;
  url: string;
  filename: string;
  state: "in_progress" | "complete" | "interrupted";
  paused: boolean;
  bytesReceived: number;
  totalBytes: number;
  error?: string;
}

const env = vi.hoisted(() => {
  const listeners: MessageListener[] = [];
  const changed: Array<(delta: chrome.downloads.DownloadDelta) => void> = [];
  const items = new Map<number, FakeDownload>();
  let nextId = 100;

  const download = vi.fn(
    async (options: { url?: string; filename?: string }) => {
      nextId += 1;
      const id = nextId;
      items.set(id, {
        id,
        url: String(options.url ?? ""),
        filename: String(options.filename ?? "video.mp4"),
        state: "in_progress",
        paused: false,
        bytesReceived: 0,
        totalBytes: 4096,
      });
      return id;
    }
  );

  const search = vi.fn(async (query: { id?: number }) => {
    if (typeof query.id === "number") {
      const item = items.get(query.id);
      return item ? [item] : [];
    }
    return [...items.values()];
  });

  const local: Record<string, unknown> = {};
  const chromeMock = {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: local[key] }),
        set: async (entries: Record<string, unknown>) => Object.assign(local, entries),
      },
    },
    runtime: {
      id: "test",
      sendMessage: vi.fn(async () => undefined),
      onMessage: {
        addListener: (listener: MessageListener) => {
          listeners.push(listener);
        },
      },
      getURL: (path: string) => `chrome-extension://test/${path}`,
      getContexts: vi.fn(async () => []),
      ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
    },
    tabs: {
      onRemoved: { addListener: () => {} },
    },
    downloads: {
      onChanged: {
        addListener: (
          listener: (delta: chrome.downloads.DownloadDelta) => void
        ) => {
          changed.push(listener);
        },
        removeListener: (
          listener: (delta: chrome.downloads.DownloadDelta) => void
        ) => {
          const index = changed.indexOf(listener);
          if (index >= 0) changed.splice(index, 1);
        },
      },
      download,
      search,
      pause: vi.fn(async (id: number) => {
        const item = items.get(id);
        if (item) item.paused = true;
      }),
      resume: vi.fn(async (id: number) => {
        const item = items.get(id);
        if (item) item.paused = false;
      }),
      cancel: vi.fn(async (id: number) => {
        const item = items.get(id);
        if (item) {
          item.state = "interrupted";
          item.error = "USER_CANCELED";
        }
      }),
    },
    offscreen: {
      Reason: { BLOBS: "BLOBS" },
      createDocument: vi.fn(async () => {}),
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome = chromeMock;

  return { listeners, changed, items, download, search, cancel: chromeMock.downloads.cancel };
});

import "./background";
import { resetDirectDownloadStateForTests } from "./background";

vi.setConfig({ testTimeout: 15_000 });

function listener(): MessageListener {
  expect(env.listeners.length).toBeGreaterThan(0);
  return env.listeners[0];
}

function send(message: unknown, sender: unknown = { id: "test", url: "chrome-extension://test/index.html" }): Promise<unknown> {
  return new Promise((resolve) => {
    const handled = listener()(message, sender, (response) =>
      resolve(response)
    );
    if (!handled) resolve(undefined);
  });
}

async function emitDownload(
  id: number,
  patch: Partial<FakeDownload>
): Promise<void> {
  const item = env.items.get(id);
  if (!item) throw new Error(`missing download ${id}`);
  Object.assign(item, patch);
  const delta: chrome.downloads.DownloadDelta = { id };
  if (patch.state) delta.state = { current: patch.state };
  if (patch.paused !== undefined) delta.paused = { current: patch.paused };
  if (patch.error) delta.error = { current: patch.error };
  for (const fn of [...env.changed]) {
    fn(delta);
  }
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(async () => {
  env.download.mockClear();
  env.search.mockClear();
  env.cancel.mockClear();
  env.items.clear();
  resetDefaultTaskQueue({ vodConcurrency: 2 });
  await resetDirectDownloadStateForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetDefaultTaskQueue();
  await closeHlsStorage();
});

describe("Direct 统一历史与点播队列", () => {
  // GET_ALL_UNIFIED_TASKS 会探测 Offscreen，单测里每次约 3 秒后回退。
  it("开始 Direct 下载后出现在统一列表中", async () => {
    const result = (await send({
      type: "DOWNLOAD_VIDEO",
      url: "https://cdn.test/movie.mp4",
      kind: "file",
      tabId: 7,
    })) as { ok?: boolean; taskId?: string; downloadId?: number };

    expect(result.ok).toBe(true);
    expect(result.taskId).toMatch(/^file-/);
    expect(result.downloadId).toBeGreaterThan(0);
    expect(env.download).toHaveBeenCalledTimes(1);

    const listed = (await send({ type: "GET_ALL_UNIFIED_TASKS" })) as {
      tasks: UnifiedDownloadTask[];
    };
    const item = listed.tasks.find((entry) => entry.kind === "direct");
    expect(item?.task.id).toBe(result.taskId);
    expect(item?.task.status).toBe("downloading");
    expect((item?.task as DirectDownloadTask).filename).toBe("movie.mp4");
    expect((item?.task as DirectDownloadTask).sourceUrl).toBe(
      "https://cdn.test/movie.mp4"
    );
  });

  it("点播槽满时推迟 chrome.downloads.download，空位释放后才开始", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });

    const first = (await send({
      type: "DOWNLOAD_VIDEO",
      url: "https://cdn.test/one.mp4",
      kind: "file",
      tabId: 1,
    })) as { ok?: boolean; taskId?: string; downloadId?: number };
    const second = (await send({
      type: "DOWNLOAD_VIDEO",
      url: "https://cdn.test/two.mp4",
      kind: "file",
      tabId: 1,
    })) as { ok?: boolean; taskId?: string; downloadId?: number; queued?: boolean };

    expect(first.downloadId).toBeDefined();
    expect(second.queued).toBe(true);
    expect(second.downloadId).toBeUndefined();
    expect(env.download).toHaveBeenCalledTimes(1);

    const mid = (await send({ type: "GET_ALL_UNIFIED_TASKS" })) as {
      tasks: UnifiedDownloadTask[];
    };
    const waiting = mid.tasks.find((entry) => entry.task.id === second.taskId);
    expect(waiting?.task.status).toBe("queued");

    await emitDownload(first.downloadId!, {
      state: "complete",
      bytesReceived: 4096,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(env.download).toHaveBeenCalledTimes(2);
    const after = (await send({ type: "GET_ALL_UNIFIED_TASKS" })) as {
      tasks: UnifiedDownloadTask[];
    };
    expect(
      after.tasks.find((entry) => entry.task.id === second.taskId)?.task.status
    ).toBe("downloading");
  });

  it("进行中的 Direct 不能删除，完成后可按任务 ID 删除且刷新后不再出现", async () => {
    const started = (await send({
      type: "DOWNLOAD_VIDEO",
      url: "https://cdn.test/keep.mp4",
      kind: "file",
      tabId: 2,
    })) as { taskId?: string; downloadId?: number };

    const denied = (await send({
      type: "DELETE_DIRECT_DOWNLOAD",
      taskId: started.taskId,
    })) as { ok?: boolean; error?: string };
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe("进行中的任务不能删除");

    await emitDownload(started.downloadId!, {
      state: "complete",
      bytesReceived: 4096,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    const deleted = (await send({
      type: "DELETE_DIRECT_DOWNLOAD",
      taskId: started.taskId,
    })) as { ok?: boolean };
    expect(deleted.ok).toBe(true);

    const listed = (await send({ type: "GET_ALL_UNIFIED_TASKS" })) as {
      tasks: UnifiedDownloadTask[];
    };
    expect(
      listed.tasks.some((entry) => entry.task.id === started.taskId)
    ).toBe(false);
    expect(await listDirectTasks()).toEqual([]);
  });

  it("原生调用前已提交尝试；绑定写入失败仍持有原生 ID 和点播槽", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    let persistedAtCall: Awaited<ReturnType<typeof listDirectTasks>>[number] | undefined;
    env.download.mockImplementationOnce(async ({ url }) => {
      [persistedAtCall] = await listDirectTasks();
      env.items.set(88, {
        id: 88, url: url!, filename: "bind.mp4", state: "in_progress",
        paused: false, bytesReceived: 0, totalBytes: 4096,
      });
      return 88;
    });
    const put = putDirectTask;
    vi.spyOn(hlsStorage, "putDirectTask").mockImplementation(async (record) => {
      if (record.chromeDownloadId !== undefined) throw new Error("绑定事务失败");
      await put(record);
    });

    const opened = await send({ type: "DOWNLOAD_VIDEO", url: "https://cdn.test/bind.mp4" }) as {
      ok: boolean; taskId: string; downloadId: number;
    };
    expect(opened).toMatchObject({ ok: true });
    expect(env.items.has(opened.downloadId)).toBe(true);
    expect(persistedAtCall).toMatchObject({ taskId: opened.taskId, status: "queued", startAttemptId: expect.any(String) });
    expect(persistedAtCall?.chromeDownloadId).toBeUndefined();
    expect(await listDirectTasks()).toEqual([persistedAtCall]);
    expect(getDefaultTaskQueue().isRunning(opened.taskId)).toBe(true);
  });

  it("原生调用等待回执时拒绝取消；无有效 ID 的回执不释放槽", async () => {
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    let entered!: () => void;
    const calling = new Promise<void>((resolve) => { entered = resolve; });
    let finish!: (id: number) => void;
    env.download.mockImplementationOnce(() => new Promise<number>((resolve) => {
      finish = resolve;
      entered();
    }));
    const start = send({ type: "DOWNLOAD_VIDEO", url: "https://cdn.test/pending.mp4" });
    await calling;
    const [attempt] = await listDirectTasks();
    expect(attempt?.startAttemptId).toEqual(expect.any(String));
    try {
      expect(await send({ type: "CANCEL_DIRECT_DOWNLOAD", taskId: attempt.taskId })).toMatchObject({
        ok: false, error: expect.stringContaining("稍后"),
      });
    } finally {
      finish(NaN);
    }
    expect(await start).toMatchObject({ ok: false, error: expect.stringContaining("等待确认") });
    expect(getDefaultTaskQueue().isRunning(attempt.taskId)).toBe(true);
    expect(env.cancel).not.toHaveBeenCalled();
  });

  it("派发意图写入失败时不调用 Chrome，明确拒绝时保存失败并释放槽", async () => {
    const put = putDirectTask;
    const spy = vi.spyOn(hlsStorage, "putDirectTask").mockImplementation(async (record) => {
      if (record.status === "queued" && record.startAttemptId) throw new Error("意图事务失败");
      await put(record);
    });
    expect(await send({ type: "DOWNLOAD_VIDEO", url: "https://cdn.test/intent-fail.mp4" })).toMatchObject({
      ok: false, error: expect.stringContaining("意图事务失败"),
    });
    expect(env.download).not.toHaveBeenCalled();
    expect(getDefaultTaskQueue().running("vod")).toEqual([]);
    spy.mockRestore();

    env.download.mockRejectedValueOnce(new Error("原生拒绝"));
    expect(await send({ type: "DOWNLOAD_VIDEO", url: "https://cdn.test/reject.mp4" })).toMatchObject({
      ok: false, error: expect.stringContaining("原生拒绝"),
    });
    expect(getDefaultTaskQueue().running("vod")).toEqual([]);
    expect(await listDirectTasks()).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceUrl: "https://cdn.test/reject.mp4", status: "failed" }),
    ]));
  });

  it.each(["marked", "legacy-queued", "legacy-downloading"] as const)(
    "冷恢复不重派无绑定尝试（%s）；放弃跟踪先提交，再准许安全排队项晋升",
    async (variant) => {
      resetDefaultTaskQueue({ vodConcurrency: 1 });
      const taskId = "file-unconfirmed";
      const url = "https://cdn.test/same.mp4";
      const old = {
        taskId,
        tabId: 1,
        sourceUrl: url,
        status: variant === "legacy-downloading" ? "downloading" as const : "queued" as const,
        bytes: 0,
        startedAt: 1,
        updatedAt: 2,
        ...(variant === "marked" ? { startAttemptId: "attempt-before-worker-exit" } : {}),
      };
      await putDirectTask(old);
      await putDirectTask({ ...old, taskId: "file-safe-queued", status: "queued", sourceUrl: "https://cdn.test/safe.mp4", startAttemptId: null });
      env.items.set(55, { id: 55, url, filename: "same.mp4", state: "in_progress", paused: false, bytesReceived: 0, totalBytes: 4096 });

      const resume = await send({ type: "RESUME_DIRECT_DOWNLOAD", taskId });
      expect(resume).toMatchObject({ ok: false, error: expect.stringContaining("等待确认") });
      expect(env.download).not.toHaveBeenCalled();
      expect(env.search).not.toHaveBeenCalled();
      expect(getDefaultTaskQueue().isRunning(taskId)).toBe(true);
      expect(getDefaultTaskQueue().isWaiting("file-safe-queued")).toBe(true);

      const put = putDirectTask;
      const spy = vi.spyOn(hlsStorage, "putDirectTask").mockRejectedValueOnce(new Error("取消提交失败"));
      expect(await send({ type: "CANCEL_DIRECT_DOWNLOAD", taskId })).toMatchObject({ ok: false });
      expect(getDefaultTaskQueue().isRunning(taskId)).toBe(true);
      expect(env.download).not.toHaveBeenCalled();
      spy.mockRestore();

      let bindingCommitted!: () => void;
      const bound = new Promise<void>((resolve) => { bindingCommitted = resolve; });
      vi.spyOn(hlsStorage, "putDirectTask").mockImplementation(async (record) => {
        await put(record);
        if (record.taskId === "file-safe-queued" && record.chromeDownloadId !== undefined) bindingCommitted();
      });
      expect(await send({ type: "CANCEL_DIRECT_DOWNLOAD", taskId })).toMatchObject({ ok: true });
      await bound;
      expect(env.cancel).not.toHaveBeenCalled();
      expect(env.items.get(55)?.state).toBe("in_progress");
      expect(env.download).toHaveBeenCalledTimes(1);
      expect(env.download).toHaveBeenCalledWith(expect.objectContaining({ url: "https://cdn.test/safe.mp4" }));
      expect(await hlsStorage.getDirectTask(taskId)).toMatchObject({ status: "canceled", error: expect.stringContaining("未被取消") });
    }
  );

  it("旧版无 ID 的排队记录仍可依据已知失败隔离恢复为失败", async () => {
    const taskId = "file-legacy-isolated";
    await putDirectTask({
      taskId, tabId: 1, sourceUrl: "https://cdn.test/isolated.mp4",
      status: "queued", bytes: 0, startedAt: 1, updatedAt: 2,
    });
    await markStartFailureIsolation(taskId, "已知启动失败", "direct");
    await send({ type: "RESUME_DIRECT_DOWNLOAD", taskId });
    expect(await hlsStorage.getDirectTask(taskId)).toMatchObject({ status: "failed", error: "已知启动失败" });
    expect(await getStartFailureIsolation(taskId)).toBeUndefined();
    expect(getDefaultTaskQueue().has(taskId)).toBe(false);
    expect(env.download).not.toHaveBeenCalled();
  });

  it("Service Worker 恢复进行中的下载时按 chromeDownloadId 接回，不新建任务", async () => {
    await putDirectTask({
      taskId: "file-reconnect-1",
      tabId: 9,
      sourceUrl: "https://cdn.test/again.mp4",
      status: "downloading",
      bytes: 512,
      totalBytes: 2048,
      chromeDownloadId: 55,
      filename: "again.mp4",
      startedAt: 1,
      updatedAt: 2,
    });
    env.items.set(55, {
      id: 55,
      url: "https://cdn.test/again.mp4",
      filename: "VideoDownloader/again.mp4",
      state: "in_progress",
      paused: false,
      bytesReceived: 1024,
      totalBytes: 2048,
    });

    const listed = (await send({ type: "GET_ALL_UNIFIED_TASKS" })) as {
      tasks: UnifiedDownloadTask[];
    };
    const matches = listed.tasks.filter(
      (entry) =>
        entry.kind === "direct" &&
        ((entry.task as DirectDownloadTask).chromeDownloadId === 55 ||
          entry.task.id === "file-reconnect-1")
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.task.id).toBe("file-reconnect-1");
    expect(matches[0]?.task.status).toBe("downloading");
    expect((matches[0]?.task as DirectDownloadTask).bytes).toBe(1024);
    expect(env.download).not.toHaveBeenCalled();
  });
});
