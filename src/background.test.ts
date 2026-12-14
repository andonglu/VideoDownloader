/**
 * V0.2.5-D2 跨运行环境任务恢复：Background（Service Worker）集成测试。
 *
 * Service Worker 每次唤醒内存 Map 都是空的，本测试验证 Background 以
 * IndexedDB 为准重建任务快照，使 Popup 在 Service Worker 重启 / 浏览器
 * 彻底退出后仍能通过 GET_DOWNLOAD_TASKS 读到任务列表。
 *
 * 覆盖：
 * - D2-2 Service Worker 重启后任务列表恢复；
 * - D2-3 浏览器彻底退出（关闭数据库连接）后重新启动，任务仍然存在；
 * - D2.1-1 浏览器重启后 Tab ID 改变，任务仍能在全局任务列表
 *   （GET_ALL_DOWNLOAD_TASKS）显示。
 */
import "fake-indexeddb/auto";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type {
  HlsDownloadTask,
  HlsStorageTask,
  StoredHlsSegment,
  StoredTrackPlan,
} from "./types/download";
import type { DashDownloadTask } from "./types/dash";
import type { LiveRecordingTask } from "./types/live";
import type { UnifiedDownloadTask } from "./types/task";
import {
  getDefaultTaskQueue,
  resetDefaultTaskQueue,
} from "./services/taskQueue";

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void
) => boolean | void;

const env = vi.hoisted(() => {
  const listeners: MessageListener[] = [];
  const tabRemoved: ((tabId: number) => void)[] = [];
  const tabReplaced: ((added: number, removed: number) => void)[] = [];
  type StorageChangedListener = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string
  ) => void;
  const storageChanged: StorageChangedListener[] = [];
  type NavigationListener = (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void;
  const committed: NavigationListener[] = [];
  const historyUpdated: NavigationListener[] = [];
  const frames = new Map<number, chrome.webNavigation.GetAllFrameResultDetails[]>();
  const getAllFrames = vi.fn(async ({ tabId }: { tabId: number }) => frames.get(tabId) ?? null);
  const sendToDocument = vi.fn(async (_tabId: number, _message: unknown, _options: { documentId: string }): Promise<unknown> => undefined);

  const defaultSendMessage = async (message?: unknown): Promise<unknown> => {
    const type = (message as { type?: string } | undefined)?.type;
    if (type === "OFFSCREEN_PING") return { ok: true };
    if (type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
    return undefined;
  };
  const sendMessage = vi.fn(defaultSendMessage);

  const chromeMock = {
    runtime: {
      id: "test",
      sendMessage,
      onMessage: {
        addListener: (listener: MessageListener) => {
          listeners.push(listener);
        },
      },
      getURL: (path: string) =>
        `chrome-extension://test/${path}`,
      getContexts: vi.fn(async (): Promise<Partial<chrome.runtime.ExtensionContext>[]> => []),
      ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
    },
    webNavigation: {
      getAllFrames,
      onCommitted: { addListener: (listener: NavigationListener) => committed.push(listener) },
      onHistoryStateUpdated: { addListener: (listener: NavigationListener) => historyUpdated.push(listener) },
      onReferenceFragmentUpdated: { addListener: () => {} },
    },
    tabs: {
      sendMessage: sendToDocument,
      get: vi.fn(async (tabId: number) => ({ url: frames.get(tabId)?.[0]?.url, title: "浏览器顶层标题" })),
      onReplaced: { addListener: (listener: (added: number, removed: number) => void) => tabReplaced.push(listener) },
      onRemoved: {
        addListener: (listener: (tabId: number) => void) => {
          tabRemoved.push(listener);
        },
      },
    },
    downloads: {
      onChanged: { addListener: () => {}, removeListener: () => {} },
      download: vi.fn(async () => 1),
      search: vi.fn(async (_query: chrome.downloads.DownloadQuery): Promise<Partial<chrome.downloads.DownloadItem>[]> => []),
    },
    storage: {
      local: {
        _data: {} as Record<string, unknown>,
        async get(key: string | string[]) {
          if (Array.isArray(key)) {
            const result: Record<string, unknown> = {};
            for (const name of key) result[name] = structuredClone(this._data[name]);
            return result;
          }
          return { [key]: structuredClone(this._data[key]) };
        },
        async set(items: Record<string, unknown>) { Object.assign(this._data, items); },
        async remove(key: string) { delete this._data[key]; },
      },
      onChanged: {
        addListener: (listener: StorageChangedListener) => {
          storageChanged.push(listener);
        },
      },
    },
    offscreen: {
      Reason: { BLOBS: "BLOBS" },
      createDocument: vi.fn(async () => {}),
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome =
    chromeMock;

  return { listeners, tabRemoved, tabReplaced, committed, historyUpdated, frames, getAllFrames, sendToDocument, sendMessage, defaultSendMessage, chromeMock, storageChanged };
});

// 导入 Background 以注册消息监听器并触发启动时的任务恢复
import {
  clearNetworkMedia,
  getTabMedia,
  resetDirectDownloadStateForTests,
  resetLicenseStateForTests,
  resetPersistedHydrateStateForTests,
  upsertNetworkMedia,
} from "./background";import { LICENSE_STORAGE_KEY, VOD_CONCURRENCY_STORAGE_KEY } from "./services/license";
import type { DetectedVideo, GetAllTabMediaResponse, VideoQueryResponse } from "./types/video";
import {
  closeHlsStorage,
  deleteDashTask,
  deleteTaskData,
  getDashTask,
  getDirectTask,
  getTask,
  putDirectTask,
  putDashTask,
  putTask,
  saveSegments,
} from "./services/hlsStorage";
import { recordFromDashTask } from "./types/dashStorage";
import { queuedHlsStorageTask } from "./services/queuedTaskRecords";
import { concatBytes, ftyp, sidx, videoMoov } from "./services/fmp4Fixtures";
import { mseRuleId } from "./services/mseHeaders";
import {
  getStartFailureIsolation,
  markStartFailureIsolation,
} from "./services/startFailureIsolation";

const BASE = "https://cdn.test";

function plan(uris: string[]): StoredTrackPlan {
  return { segments: uris.map((uri) => ({ uri })) };
}

function record(
  taskId: string,
  patch: Partial<HlsStorageTask> = {}
): HlsStorageTask {
  return {
    taskId,
    tabId: 3,
    sourceUrl: `${BASE}/video.m3u8`,
    variantUri: null,
    playlistUrl: `${BASE}/video.m3u8`,
    status: "paused",
    format: "ts",
    totalSegments: 0,
    completedSegments: 0,
    totalBytes: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...patch,
  };
}

function segment(
  taskId: string,
  index: number,
  uri: string,
  size = 32
): StoredHlsSegment {
  return {
    taskId,
    type: "media",
    index,
    uri,
    blob: new Blob([new Uint8Array(size)]),
    size,
    downloadedAt: Date.now(),
  };
}

function listener(): MessageListener {
  expect(env.listeners.length).toBeGreaterThan(0);
  return env.listeners[0];
}

const popupSender = { id: "test", url: env.chromeMock.runtime.getURL("index.html") };
const offscreenSender = { id: "test", url: env.chromeMock.runtime.getURL("offscreen.html") };

/** 向 Background 发送消息并等待其 sendResponse */
async function send(message: unknown): Promise<unknown> {
  const type = (message as { type?: string }).type ?? "";
  const progress = ["HLS_DOWNLOAD_UPDATED", "DASH_DOWNLOAD_UPDATED", "LIVE_RECORDING_UPDATED"].includes(type);
  const sender = progress ? { ...offscreenSender, documentId: "fixture-offscreen" }
    : ["EXPORT_MERGED_BLOB", "RECONCILE_MERGED_EXPORT"].includes(type) ? offscreenSender : popupSender;
  if (progress) env.chromeMock.runtime.getContexts.mockResolvedValue([{ documentId: "fixture-offscreen" }]);
  const response = await new Promise((resolve) => {
    const handled = listener()(message, sender, (response) =>
      resolve(response)
    );

    if (!handled) resolve(undefined);
  });
  if (progress) await new Promise((resolve) => setTimeout(resolve, 0));
  return response;
}

describe("TS 转封装消息", () => {
  function budget(documentId: string, sender = offscreenSender) {
    return new Promise((resolve) => {
      if (!listener()({ type: "GET_TS_EXPORT_BUDGET", documentId, key: "ignored" }, sender, resolve)) {
        resolve(undefined);
      }
    });
  }

  it("只为当前代 Offscreen 读取固定键，区分未设置和读取失败", async () => {
    env.chromeMock.runtime.getContexts.mockResolvedValue([{ documentId: "fixture-offscreen" }]);
    const get = vi.spyOn(env.chromeMock.storage.local, "get");
    expect(await budget("fixture-offscreen", popupSender)).toBeUndefined();
    expect(await budget("old-document")).toMatchObject({ ok: false });
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({ tsExportBudgetMiB: { output: 480 } });
    expect(await budget("fixture-offscreen")).toEqual({ ok: true, budget: { output: 480 } });
    expect(get).toHaveBeenCalledWith("tsExportBudgetMiB");
    get.mockResolvedValueOnce({});
    expect(await budget("fixture-offscreen")).toEqual({ ok: true, budget: undefined });
    get.mockRejectedValueOnce(new Error("storage failure"));
    expect(await budget("fixture-offscreen")).toEqual({ ok: false, error: "无法读取 TS 转封装预算。" });
  });

  it("Offscreen 消失后不返回失效的转封装尝试", async () => {
    const task = liveRecord({ status: "stopped", merge: { status: "merging", updatedAt: Date.now() },
      tsExportAttempt: { id: "old-attempt", cancellable: true } });
    await send({ type: "LIVE_RECORDING_UPDATED", task });
    expect((await getAllUnifiedTasks()).find((item) => item.task.id === task.id)?.task)
      .toMatchObject({ tsExportAttempt: { id: "old-attempt" } });
    env.chromeMock.runtime.getContexts.mockResolvedValue([]);
    const exited = (await getAllUnifiedTasks()).find((item) => item.task.id === task.id)?.task;
    expect(exited).toMatchObject({ status: "stopped" });
    expect(exited).not.toHaveProperty("merge.status");
    expect(exited).not.toHaveProperty("tsExportAttempt.id");
  });

  it("取消只转发现存文档，无应答不能当作成功", async () => {
    const message = { type: "CANCEL_TS_EXPORT", taskId: "job", attemptId: "attempt", engine: "hls" };
    expect(await send(message)).toMatchObject({ ok: false });
    expect(env.chromeMock.offscreen.createDocument).not.toHaveBeenCalled();
    expect(env.sendMessage).not.toHaveBeenCalled();
    env.chromeMock.runtime.getContexts.mockResolvedValue([{ documentId: "fixture-offscreen" }]);
    expect(await send(message)).toMatchObject({ ok: false });
    env.sendMessage.mockResolvedValueOnce({ ok: true });
    expect(await send(message)).toEqual({ ok: true });
    expect(env.sendMessage).toHaveBeenLastCalledWith({ ...message, type: "OFFSCREEN_CANCEL_TS_EXPORT" });
  });
});

async function getDownloadTasks(
  tabId: number
): Promise<HlsDownloadTask[]> {
  const response = (await send({
    type: "GET_DOWNLOAD_TASKS",
    tabId,
  })) as { tasks?: HlsDownloadTask[] } | undefined;

  return response?.tasks ?? [];
}

/** 查询全部下载任务（不区分 Tab） */
async function getAllDownloadTasks(): Promise<HlsDownloadTask[]> {
  const response = (await send({
    type: "GET_ALL_DOWNLOAD_TASKS",
  })) as { tasks?: HlsDownloadTask[] } | undefined;

  return response?.tasks ?? [];
}

/** 注入付费档位并让 Background 加载；随后可按指定并发重建队列。 */
async function seedLicenseTier(
  tier: "member" | "premium",
  queueOptions?: { vodConcurrency?: number; liveConcurrency?: number }
): Promise<void> {
  await resetLicenseStateForTests();
  env.chromeMock.storage.local._data[LICENSE_STORAGE_KEY] = {
    key: "VD-TEST-TEST-TEST-TEST",
    tier,
    expiresAt: null,
    lastVerifiedAt: Date.now(),
  };
  await send({ type: "GET_LICENSE_STATE" });
  if (queueOptions) resetDefaultTaskQueue(queueOptions);
}

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  env.sendMessage.mockReset();
  env.sendMessage.mockImplementation(env.defaultSendMessage);
  env.chromeMock.runtime.getContexts.mockResolvedValue([]);
  env.chromeMock.offscreen.createDocument.mockImplementation(async () => {
    env.chromeMock.runtime.getContexts.mockResolvedValue([{ documentId: "fixture-offscreen" }]);
  });
  env.chromeMock.offscreen.createDocument.mockClear();
  await resetPersistedHydrateStateForTests();
  await resetLicenseStateForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeHlsStorage();
});

describe("后台媒体聚合", () => {
  const tabId = 901;
  const mainUrl = "https://main.test/watch";
  const childUrl = "https://child.test/embed";
  const signed = `${BASE}/video.mp4?sig=a%2Fb&exp=10`;
  const main = frame(0, "top", mainUrl);
  const child = frame(3, "child", childUrl, main);
  const nested = frame(5, "nested", "https://nested.test/", child);

  function frame(frameId: number, documentId: string, url: string, parent?: chrome.webNavigation.GetAllFrameResultDetails): chrome.webNavigation.GetAllFrameResultDetails {
    return {
      frameId, documentId, url, processId: 1, parentFrameId: parent?.frameId ?? -1,
      parentDocumentId: parent?.documentId, documentLifecycle: "active", errorOccurred: false,
      frameType: parent ? "sub_frame" : "outermost_frame",
    };
  }

  function video(url: string, patch: Partial<DetectedVideo> = {}): DetectedVideo {
    return { id: url, url, kind: "file", sources: ["performance"], sizeStatus: "unknown", detectedAt: 1, updatedAt: 2, pageTitle: "媒体标题", ...patch };
  }

  function report(f: typeof main, videos: DetectedVideo[], pageTitle = f.documentId, updatedAt = 100): VideoQueryResponse {
    return { type: "VIDEOS_FOUND", videos, pageTitle, pageUrl: f.url, updatedAt };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  function dispatch(message: unknown, sender: unknown = popupSender) {
    return new Promise<unknown>((resolve) => {
      if (!listener()(message, sender, resolve)) resolve(undefined);
    });
  }

  function push(f: typeof main, response: VideoQueryResponse, senderOverride: object = {}) {
    return dispatch({ type: "VIDEOS_UPDATED", response, tabId: 999, frameId: 0 }, {
      id: "test", tab: { id: tabId }, frameId: f.frameId, documentId: f.documentId, documentLifecycle: "active", ...senderOverride,
    });
  }

  function nav(f: typeof main, callbacks = env.committed) {
    callbacks[0]({ ...f, tabId, timeStamp: 100, transitionType: "link", transitionQualifiers: [] });
  }

  const query = async (type = "GET_TAB_MEDIA") => (await dispatch({ type, tabId })) as { response: VideoQueryResponse | null };
  const identity = { tabId, frameId: child.frameId, documentId: child.documentId };

  beforeEach(() => {
    env.frames.set(tabId, [main, child, nested]);
    env.sendMessage.mockResolvedValue(undefined);
    env.sendToDocument.mockReset();
    env.sendToDocument.mockResolvedValue(undefined);
  });

  afterEach(() => {
    env.frames.clear();
    env.tabRemoved[0](tabId);
    env.getAllFrames.mockClear();
    vi.unstubAllGlobals();
  });

  it("按完整签名 URL 合并跨域及嵌套帧，用顶层元数据且不信任消息体身份", async () => {
    await push(main, report(main, [video(signed)], "顶层标题"));
    await push(child, report(child, [video(`${signed}#t=1`, { width: 1920, sizeBytes: 400, sizeStatus: "known", sources: ["video-element"] })]));
    await push(nested, report(nested, [video(`${BASE}/video.mp4?sig=b&exp=10`)]));
    await push(child, report(child, [video(`${BASE}/spoof.mp4`)]), { documentId: undefined });
    await push(child, report(child, [video(`${BASE}/prerender.mp4`)]), { documentLifecycle: "prerender" });

    const { response } = await query();
    expect(response).toMatchObject({ type: "VIDEOS_FOUND", pageUrl: mainUrl, pageTitle: "顶层标题", updatedAt: 100 });
    expect(response?.videos).toMatchObject([
      { url: signed, width: 1920, sizeBytes: 400, sources: ["performance", "video-element"], pageTitle: "顶层标题" },
      { url: `${BASE}/video.mp4?sig=b&exp=10`, pageTitle: "顶层标题" },
    ]);
    expect(await dispatch({ type: "GET_TAB_MEDIA", tabId: 999 })).toEqual({ response: null });
  });

  it("无自身标题的资源统一归属顶层页面标题，含标题冲突与多视频", async () => {
    await push(main, report(main, [video(signed)], "同一页面标题"));
    await push(child, report(child, [video(`${signed}#t=1`)], "同一页面标题"));
    expect((await query()).response?.videos).toMatchObject([{ url: signed, filenamePageTitle: "同一页面标题" }]);

    // 子帧标题不同不再影响归属：始终以顶层标题为准
    await push(child, report(child, [video(signed)], "不同页面标题"));
    expect((await query()).response?.videos[0].filenamePageTitle).toBe("同一页面标题");

    await push(main, report(main, [video(signed, { videoTitle: "顶层视频标题" })], "同一页面标题"));
    expect((await query()).response?.videos[0].videoTitle).toBe("顶层视频标题");
    await push(child, report(child, [video(signed, { videoTitle: "嵌入视频标题" })], "同一页面标题"));
    // 标题冲突（null）同样回退页面标题
    expect((await query()).response?.videos).toMatchObject([{ url: signed, videoTitle: null, filenamePageTitle: "同一页面标题" }]);

    // 同页多视频也逐条归属（先清除子帧自身标题，使两条均无自身标题）
    await push(child, report(child, [video(signed)], "同一页面标题"));
    await push(main, report(main, [video(signed), video(`${BASE}/other.mp4`)], "同一页面标题"));
    expect((await query()).response?.videos.every((entry) => entry.filenamePageTitle === "同一页面标题")).toBe(true);
  });

  it("顶层未报告时用浏览器标签页标题兜底归属", async () => {
    await push(child, report(child, [video(signed)], "子帧标题"));
    expect((await query()).response?.videos).toMatchObject([{ url: signed, filenamePageTitle: "浏览器顶层标题" }]);
  });

  it("VIDEOS_UPDATED 携带的标签页标题可作为命名兜底", async () => {
    await push(child, report(child, [video(signed)], "子帧标题"), { tab: { id: tabId, title: "标签页视频标题" } });
    env.chromeMock.tabs.get.mockResolvedValueOnce({ url: mainUrl, title: "" });
    expect((await query()).response?.videos).toMatchObject([{ url: signed, filenamePageTitle: "标签页视频标题" }]);
  });

  it("直链优先手改名；空值以后台聚合标题回退并保留资源扩展名", async () => {
    const url = `${BASE}/clip.webm?token=a`;
    const downloads = env.chromeMock.downloads;
    mockQueueOffscreen();
    try {
      await push(main, report(main, [video(url, { videoTitle: "聚合标题" })]));
      const cases = [
        { requested: "自定/名称.mp4", url: `${url}#t=1`, expected: "自定_名称.webm" },
        { requested: "", url: `${url}#t=2`, expected: "聚合标题.webm" },
        { requested: undefined, url: `${BASE}/fallback.mov`, expected: "fallback.mov" },
      ];
      for (const [index, entry] of cases.entries()) {
        downloads.download.mockResolvedValueOnce(50 + index);
        downloads.search.mockImplementationOnce(async () => [{
          id: 50 + index, state: "complete", filename: `C:/Downloads/${index} 浏览器编号.webm`,
        }]);
        const result = await send({ type: "DOWNLOAD_VIDEO", tabId, url: entry.url, kind: "file", filenameStem: entry.requested }) as { ok: boolean; taskId: string };
        expect(result.ok).toBe(true);
        expect(downloads.download).toHaveBeenLastCalledWith(expect.objectContaining({
          filename: `VideoDownloader/${entry.expected}`, conflictAction: "uniquify",
        }));
        expect(await getDirectTask(result.taskId)).toMatchObject({
          requestedFilename: entry.expected, filename: `${index} 浏览器编号.webm`,
        });
      }
    } finally {
      await resetDirectDownloadStateForTests();
    }
  });

  it("CORE-4 直链下载使用配置目录，非法目录回落默认目录", async () => {
    const downloads = env.chromeMock.downloads;
    mockQueueOffscreen();
    resetDefaultTaskQueue({ vodConcurrency: 2 });
    try {
      env.chromeMock.storage.local._data.downloadFolder = "Shows/2026";
      downloads.download.mockResolvedValueOnce(70);
      downloads.search.mockResolvedValueOnce([]);
      const first = await send({
        type: "DOWNLOAD_VIDEO",
        tabId,
        url: `${BASE}/folder-clip.mp4`,
        kind: "file",
        filenameStem: "标题",
      }) as { ok: boolean; taskId: string };

      expect(first.ok).toBe(true);
      expect(downloads.download).toHaveBeenLastCalledWith(expect.objectContaining({
        filename: "Shows/2026/标题.mp4",
      }));
      expect(await getDirectTask(first.taskId)).toMatchObject({
        downloadFolder: "Shows/2026",
      });

      env.chromeMock.storage.local._data.downloadFolder = "../escape";
      downloads.download.mockResolvedValueOnce(71);
      downloads.search.mockResolvedValueOnce([]);
      await send({
        type: "DOWNLOAD_VIDEO",
        tabId,
        url: `${BASE}/fallback-clip.mp4`,
        kind: "file",
        filenameStem: "回退",
      });

      expect(downloads.download).toHaveBeenLastCalledWith(expect.objectContaining({
        filename: "VideoDownloader/回退.mp4",
      }));
    } finally {
      delete env.chromeMock.storage.local._data.downloadFolder;
      await resetDirectDownloadStateForTests();
    }
  });

  it("CORE-6 HLS audioOnly 与目录随任务持久化并下发", async () => {
    await seedLicenseTier("member");
    mockQueueOffscreen();
    env.chromeMock.storage.local._data.downloadFolder = "Shows";
    try {
      const response = await send({
        type: "START_HLS_DOWNLOAD",
        tabId: 32,
        url: `${BASE}/audio-only.m3u8`,
        filenameStem: "仅音频",
        audioOnly: true,
      }) as { ok: boolean; task: { id: string; audioOnly?: boolean; downloadFolder?: string } };

      expect(response.ok).toBe(true);
      expect(response.task).toMatchObject({ audioOnly: true, downloadFolder: "Shows" });
      expect(await getTask(response.task.id)).toMatchObject({
        audioOnly: true,
        downloadFolder: "Shows",
      });
      expect(env.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: "OFFSCREEN_START_TASK",
        audioOnly: true,
        downloadFolder: "Shows",
      }));
    } finally {
      delete env.chromeMock.storage.local._data.downloadFolder;
    }
  });

  it("CORE-6 仅音频 HLS 任务重启后仍按 audioOnly 恢复并派发", async () => {
    await seedLicenseTier("member", { vodConcurrency: 1 });
    mockQueueOffscreen();

    const created = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 35,
      url: `${BASE}/audio-only-restart.m3u8`,
      filenameStem: "重启音频",
      audioOnly: true,
    })) as { ok: boolean; task: { id: string } };
    expect(created.ok).toBe(true);
    const taskId = created.task.id;

    // 创建时已写入 HLS 记录（audioOnly 随记录持久化）。
    expect(await getTask(taskId)).toMatchObject({
      audioOnly: true,
      filenameStem: "重启音频",
    });

    // 模拟整机重启：内存态清空、IndexedDB 保留。
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.sendMessage.mockClear();

    const listed = await getAllUnifiedTasks();
    expect(
      listed.find((item) => item.task.id === taskId)?.task
    ).toMatchObject({ audioOnly: true });

    // 重启后继续：恢复出的 audioOnly 必须随 START 派发回 Offscreen，
    // 否则导出会按视频轨命名。
    const resumed = (await send({
      type: "RESUME_HLS_DOWNLOAD",
      taskId,
      tabId: 35,
    })) as { ok: boolean };
    expect(resumed.ok).toBe(true);
    expect(env.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "OFFSCREEN_START_TASK",
      taskId,
      audioOnly: true,
      filenameStem: "重启音频",
    }));
  });

  it("CORE-6 恢复排队中的 audioOnly 记录时沿用目录与仅音频标记", async () => {
    await seedLicenseTier("member", { vodConcurrency: 1 });
    mockQueueOffscreen();

    await putTask(queuedHlsStorageTask({
      taskId: "core6-recover",
      tabId: 33,
      sourceUrl: `${BASE}/core6-recover.m3u8`,
      filenameStem: "恢复音频",
      downloadFolder: "Shows",
      audioOnly: true,
      startedAt: 1,
    }));

    await resetPersistedHydrateStateForTests({ clearIdb: false });
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.sendMessage.mockClear();
    await getAllUnifiedTasks();

    expect(env.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "OFFSCREEN_START_TASK",
      taskId: "core6-recover",
      audioOnly: true,
      downloadFolder: "Shows",
    }));
  });

  it("CORE-6 DASH 启动透传 audioOnly 并持久化目录", async () => {
    await seedLicenseTier("member");
    mockQueueOffscreen();

    const response = await send({
      type: "START_DASH_DOWNLOAD",
      tabId: 34,
      url: `${BASE}/core6-audio.mpd`,
      filenameStem: "DASH 音频",
      audioOnly: true,
    }) as { ok: boolean; taskId: string };

    expect(response.ok).toBe(true);
    expect(await getDashTask(response.taskId)).toMatchObject({
      audioOnly: true,
      downloadFolder: "VideoDownloader",
    });
    expect(env.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "OFFSCREEN_START_DASH_TASK",
      audioOnly: true,
      downloadFolder: "VideoDownloader",
    }));

    // 模拟整机重启后继续：audioOnly 同样不能丢。
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    resetDefaultTaskQueue({ vodConcurrency: 1 });
    env.sendMessage.mockClear();
    await getAllUnifiedTasks();

    const resumed = (await send({
      type: "RESUME_DASH_DOWNLOAD",
      taskId: response.taskId,
      tabId: 34,
    })) as { ok: boolean };
    expect(resumed.ok).toBe(true);
    expect(env.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "OFFSCREEN_START_DASH_TASK",
      taskId: response.taskId,
      audioOnly: true,
    }));
  });

  it("CORE-4 按 pageHost 解析并冻结命名，改设置后重启不重算", async () => {
    await seedLicenseTier("member");
    mockQueueOffscreen();
    const page = frame(0, "yt-doc", "https://www.youtube.com/watch?v=1");
    env.frames.set(tabId, [page]);
    env.chromeMock.storage.local._data.namingRules = [
      { hostname: "www.youtube.com", source: "page-title", folder: "Site/Shows" },
      { hostname: "googlevideo.com", source: "video-title", folder: "CDN" },
    ];
    const media = "https://rr1---sn-xx.googlevideo.com/videoplayback.m3u8";

    try {
      await push(page, report(page, [video(media)], "页面标题 - YouTube"));

      const started = await send({
        type: "START_HLS_DOWNLOAD",
        tabId,
        url: media,
        filenameStem: "",
      }) as { ok: boolean; task: { id: string; filenameStem?: string; downloadFolder?: string } };

      expect(started.ok).toBe(true);
      expect(started.task).toMatchObject({
        filenameStem: "页面标题",
        downloadFolder: "Site/Shows",
      });
      expect(await getTask(started.task.id)).toMatchObject({
        filenameStem: "页面标题",
        downloadFolder: "Site/Shows",
      });

      // 修改规则后暂停/重启：任务记录中的命名不重新匹配。
      env.chromeMock.storage.local._data.namingRules = [
        { hostname: "www.youtube.com", source: "video-title", folder: "Changed" },
      ];
      await send({ type: "PAUSE_HLS_DOWNLOAD", tabId, taskId: started.task.id });

      await resetPersistedHydrateStateForTests({ clearIdb: false });
      resetDefaultTaskQueue({ vodConcurrency: 1 });
      const listed = await send({ type: "GET_ALL_DOWNLOAD_TASKS" }) as {
        tasks?: Array<{ id: string; filenameStem?: string; downloadFolder?: string }>;
      };
      expect(listed.tasks?.find((task) => task.id === started.task.id)).toMatchObject({
        filenameStem: "页面标题",
        downloadFolder: "Site/Shows",
      });
    } finally {
      delete env.chromeMock.storage.local._data.namingRules;
    }
  });

  it("C-B 跨标签页批量逐条按 item.tabId 解析 pageHost", async () => {
    await seedLicenseTier("member", { vodConcurrency: 2 });
    mockQueueOffscreen();

    const tabA = 910;
    const tabB = 911;
    const pageA = frame(0, "a-doc", "https://a-site.test/watch");
    const pageB = frame(0, "b-doc", "https://b-site.test/watch");
    env.frames.set(tabA, [pageA]);
    env.frames.set(tabB, [pageB]);
    env.chromeMock.storage.local._data.namingRules = [
      { hostname: "a-site.test", source: "template", template: "{site}", folder: "A" },
      { hostname: "b-site.test", source: "template", template: "{site}", folder: "B" },
    ];

    try {
      for (const [tab, page, suffix] of [
        [tabA, pageA, "a"],
        [tabB, pageB, "b"],
      ] as const) {
        await upsertNetworkMedia(
          { tabId: tab, frameId: 0, documentId: page.documentId },
          video(`https://cdn-${suffix}.test/${suffix}.m3u8`)
        );
      }

      const response = await send({
        type: "BULK_DOWNLOAD",
        tabId: tabA,
        items: [
          { url: `https://cdn-a.test/a.m3u8`, kind: "hls", filenameStem: "", filenameStemIsSuggested: true, tabId: tabA },
          { url: `https://cdn-b.test/b.m3u8`, kind: "hls", filenameStem: "", filenameStemIsSuggested: true, tabId: tabB },
          // 缺省继承消息级 tabId（tabA）
          { url: `https://cdn-a.test/inherit.m3u8`, kind: "hls", filenameStem: "", filenameStemIsSuggested: true },
        ],
      }) as { ok: boolean; results: Array<{ ok: boolean; taskId?: string }> };

      expect(response.ok).toBe(true);
      expect(response.results.every((item) => item.ok)).toBe(true);

      const listed = await send({ type: "GET_ALL_DOWNLOAD_TASKS" }) as {
        tasks?: Array<{ id: string; filenameStem?: string; downloadFolder?: string }>;
      };
      const byId = new Map((listed.tasks ?? []).map((task) => [task.id, task]));

      const [a, b, inherited] = response.results.map((item) => byId.get(item.taskId!));
      expect(a).toMatchObject({ filenameStem: "a-site.test", downloadFolder: "A" });
      expect(b).toMatchObject({ filenameStem: "b-site.test", downloadFolder: "B" });
      expect(inherited).toMatchObject({ filenameStem: "a-site.test", downloadFolder: "A" });
    } finally {
      delete env.chromeMock.storage.local._data.namingRules;
      env.frames.delete(tabA);
      env.frames.delete(tabB);
      env.tabRemoved[0](tabA);
      env.tabRemoved[0](tabB);
    }
  });

  it("重查时按文档寻址，部分帧不可注入仍返回活动帧结果", async () => {
    env.sendToDocument.mockImplementation(async (_tabId, _message, { documentId }) => {
      if (documentId === child.documentId) return report(child, [video(signed)]);
      throw new Error("不可注入");
    });
    expect((await query()).response).toMatchObject({ pageUrl: mainUrl, pageTitle: "浏览器顶层标题", videos: [{ url: signed }] });
    expect(env.sendToDocument).toHaveBeenCalledWith(tabId, { type: "QUERY_FRAME_MEDIA" }, { documentId: "child" });
  });

  it("清理已移除 iframe、被替换的子树及同文档导航的旧报告", async () => {
    await push(child, report(child, [video(signed)]));
    await push(nested, report(nested, [video(`${BASE}/nested.mp4`)]));
    env.frames.set(tabId, [main, child]);
    expect((await query()).response?.videos.map((item) => item.url)).toEqual([signed]);

    const replacement = frame(3, "replacement", childUrl, main);
    env.frames.set(tabId, [main, replacement, nested]);
    nav(replacement);
    await push(child, report(child, [video(signed)]));
    await push(nested, report(nested, [video(`${BASE}/orphan.mp4`)]));
    expect((await query()).response?.videos).toEqual([]);

    const next = { ...replacement, url: `${childUrl}?page=2` };
    await push(replacement, report(replacement, [video(signed)]));
    env.frames.set(tabId, [main, next]);
    nav(next, env.historyUpdated);
    await push(replacement, report(replacement, [video(signed)]));
    expect((await query()).response?.videos).toEqual([]);
    await push(next, report(next, [video(signed)]));
    expect((await query()).response?.videos).toHaveLength(1);
  });

  it("顶层导航和标签替换清理聚合，忽略异步扫描迟到结果", async () => {
    const scan = deferred<VideoQueryResponse>();
    const scanStarted = deferred<void>();
    env.sendToDocument.mockImplementation(async (_tabId, _message, options) => {
      if (options.documentId !== child.documentId) return undefined;
      scanStarted.resolve();
      return scan.promise;
    });
    await push(child, report(child, [video(signed)]));
    const reading = query();
    await scanStarted.promise;
    const replacement = frame(0, "top-new", `${mainUrl}?next`);
    env.frames.set(tabId, [replacement]);
    nav(replacement);
    scan.resolve(report(child, [video(signed)]));
    expect((await reading).response?.videos ?? []).toEqual([]);
    expect((await query()).response).toMatchObject({ pageUrl: replacement.url, videos: [] });
    await push(replacement, report(replacement, [video(signed)]));
    env.tabReplaced[0](902, tabId);
    expect((await query()).response?.videos).toEqual([]);
  });

  it("网络候选与 DOM 共用聚合，可单独清理并拒绝失效会话写回", async () => {
    await push(main, report(main, [video(signed)]));
    const manifest = video(`${BASE}/playlist?sig=a`, { kind: "hls" });
    expect(await upsertNetworkMedia(identity, manifest)).toBe(true);
    await push(child, report(child, []));
    expect((await getTabMedia(tabId))?.videos.map(({ url }) => url)).toEqual([signed, manifest.url]);
    const pending = upsertNetworkMedia(identity, manifest);
    clearNetworkMedia(tabId);
    expect(await pending).toBe(false);
    expect(await upsertNetworkMedia(identity, manifest, () => false)).toBe(false);
    expect((await query()).response?.videos.map(({ url }) => url)).toEqual([signed]);
  });

  it("拒绝非弹窗探测及旧代拉消息，保留标签页中打开的弹窗入口", async () => {
    const fetcher = vi.fn(async () => new Response(null, { headers: { "Content-Length": "12" } }));
    vi.stubGlobal("fetch", fetcher);
    const probe = { type: "GET_VIDEO_SIZE", tabId, url: signed };
    const pageSender = { id: "test", url: mainUrl, tab: { id: tabId } };
    for (const sender of [{}, pageSender, offscreenSender, { ...popupSender, id: "other" }]) {
      expect(await dispatch(probe, sender)).toBeUndefined();
      expect(await dispatch({ ...probe, type: "GET_HLS_PLAYLIST" }, sender)).toBeUndefined();
    }
    for (const type of ["ENSURE_MEDIA_REFERER", "FETCH_MEDIA_VIA_PAGE"]) {
      expect(await dispatch({ ...probe, type, urls: [signed], kind: "text" }, offscreenSender)).toBeUndefined();
    }
    expect(await dispatch({ type: "EXPORT_MERGED_BLOB", url: "blob:chrome-extension://test/export", filename: "video.mp4" }, pageSender)).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(env.sendToDocument).not.toHaveBeenCalled();
    expect(await dispatch(probe, { ...popupSender, tab: { id: 1000 } })).toMatchObject({ ok: true, sizeBytes: 12 });
  });

  it("同页并发复用大小探测，不共享同 CDN 的跨标签页结果", async () => {
    const otherTab = 902;
    env.frames.set(otherTab, [frame(0, "other-top", "https://other.test/watch?private=1")]);
    const head = deferred<Response>();
    const fetcher = vi.fn()
      .mockReturnValueOnce(head.promise)
      .mockResolvedValueOnce(new Response(null, { headers: { "Content-Length": "22" } }));
    vi.stubGlobal("fetch", fetcher);
    const probe = { type: "GET_VIDEO_SIZE", tabId, url: signed };
    const first = dispatch(probe);
    const duplicate = dispatch({ ...probe, url: `${signed}#t=2` });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(await dispatch({ ...probe, tabId: otherTab })).toMatchObject({ ok: true, sizeBytes: 22 });
    head.resolve(new Response(null, { headers: { "Content-Length": "11" } }));
    for (const result of await Promise.all([first, duplicate, dispatch(probe)])) {
      expect(result).toMatchObject({ ok: true, sizeBytes: 11 });
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetcher.mock.calls) {
      expect(url).toBe(signed);
      expect(init).toMatchObject({ method: "HEAD" });
      expect(init).not.toHaveProperty("headers");
      expect(init).not.toHaveProperty("referrer");
    }
    env.tabRemoved[0](otherTab);
  });

  it.each(["导航", "关闭", "替换"])("大小探测中%s后不发 Range，也不复用旧结果", async (change) => {
    const head = deferred<Response>();
    const fetcher = vi.fn().mockReturnValueOnce(head.promise)
      .mockResolvedValueOnce(new Response(null, { headers: { "Content-Length": "25" } }));
    vi.stubGlobal("fetch", fetcher);
    await push(child, report(child, [video(signed)]));
    const probe = { type: "GET_VIDEO_SIZE", tabId, url: signed };
    const pending = dispatch(probe);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const replacement = frame(0, "new-top", mainUrl);
    if (change === "导航") nav(replacement);
    else if (change === "关闭") env.tabRemoved[0](tabId);
    else env.tabReplaced[0](902, tabId);
    env.frames.set(tabId, [replacement]);
    head.resolve(new Response(null, { status: 405 }));
    expect(await pending).toMatchObject({ ok: false, error: "资源所属页面已变更" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await dispatch(probe)).toMatchObject({ ok: true, sizeBytes: 25 });
  });

  it.each([401, 403])("探测和清单保留 HTTP %i，不再发起代拉或额外请求", async (httpStatus) => {
    const fetcher = vi.fn(async () => new Response(null, { status: httpStatus, headers: { "Content-Length": "99" } }));
    vi.stubGlobal("fetch", fetcher);
    expect(await dispatch({ type: "GET_VIDEO_SIZE", tabId, url: signed })).toMatchObject({ ok: false, httpStatus, sizeStatus: "unknown" });
    for (const type of ["GET_HLS_PLAYLIST", "GET_DASH_MANIFEST"]) {
      expect(await dispatch({ type, tabId, url: signed })).toMatchObject({ ok: false, result: { httpStatus } });
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(env.sendToDocument).not.toHaveBeenCalled();
  });

  it("HEAD 临时失败仍可发 Range，Range 403 不采纳错误页大小", async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new TypeError("network unavailable"))
      .mockResolvedValueOnce(new Response(null, { status: 206, headers: { "Content-Range": "bytes 0-0/31" } }))
      .mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(new Response(null, { status: 403, headers: { "Content-Length": "99" } }));
    vi.stubGlobal("fetch", fetcher);
    const probe = { type: "GET_VIDEO_SIZE", tabId, url: signed };
    expect(await dispatch(probe)).toMatchObject({ ok: true, sizeBytes: 31 });
    expect(await dispatch({ ...probe, url: `${signed}&v=2` })).toMatchObject({ ok: false, httpStatus: 403 });
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[1][1]).toMatchObject({ method: "GET", headers: { Range: "bytes=0-0" } });
    expect(env.sendToDocument).not.toHaveBeenCalled();
  });

  it("同标签页的两个活动文档不共享同 URL 的 HLS 清单", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetcher);
    const message = { type: "HLS_DETECTED", url: `${BASE}/shared.m3u8?sig=1` };
    const sender = (doc: typeof main) => ({ id: "test", tab: { id: tabId }, ...doc });
    expect(await dispatch(message, sender(main))).toMatchObject({ result: { httpStatus: 403 } });
    expect(await dispatch(message, sender(child))).toMatchObject({ result: { httpStatus: 404 } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(["hls", "dash"] as const)("iframe 移除后不回填迟到的 %s，也不复用旧请求", async (kind) => {
    const response = deferred<Response>();
    const started = deferred<void>();
    const fetcher = vi.fn(() => {
      started.resolve();
      return response.promise;
    });
    vi.stubGlobal("fetch", fetcher);
    const url = kind === "hls" ? `${BASE}/media.m3u8?sig=1` : `${BASE}/media.mpd?sig=1`;
    const message = { type: kind === "hls" ? "HLS_DETECTED" : "GET_DASH_MANIFEST", tabId, url };
    const sender = kind === "hls" ? { id: "test", tab: { id: tabId }, ...identity, documentLifecycle: "active" } : popupSender;
    const pending = dispatch(message, sender);
    await started.promise;
    env.frames.set(tabId, [main]);
    const next = kind === "hls" ? { type: "GET_HLS_PLAYLIST", tabId, url } : message;
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await dispatch(next)).toMatchObject({ result: { httpStatus: 404 } });
    response.resolve(new Response(null, { status: 403 }));
    expect(await pending).toMatchObject({ ok: false, error: "资源所属页面已变更" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await dispatch({ type: kind === "hls" ? "GET_TAB_HLS_INFO" : "GET_TAB_DASH_INFO", tabId })).toMatchObject({ results: [{ httpStatus: 404 }] });
    expect(env.sendMessage.mock.calls.some(([item]) => (item as { type?: string }).type === "TAB_HLS_UPDATED")).toBe(false);
  });
});

describe("C-H 单条与直播命名来源标记", () => {
  const rules = [
    { hostname: "cdn.test", source: "url", folder: "规则目录" },
  ];

  beforeEach(async () => {
    await seedLicenseTier("member");
    mockQueueOffscreen();
    env.chromeMock.storage.local._data.namingRules = rules;
  });

  afterEach(() => {
    delete env.chromeMock.storage.local._data.namingRules;
  });

  it("D-1 直播建议名走规则，规则为空时才用建议名兜底", async () => {
    const suggested = (await send({
      type: "START_LIVE_RECORDING",
      tabId: 61,
      url: `${BASE}/live-suggested.m3u8`,
      filenameStem: "直播建议名",
      filenameStemIsSuggested: true,
    })) as { ok?: boolean; task?: { filenameStem?: string; downloadFolder?: string } };

    expect(suggested.ok).toBe(true);
    expect(suggested.task).toMatchObject({
      filenameStem: "live-suggested",
      downloadFolder: "规则目录",
    });

    // 规则命中但产出为空：建议名兜底，目录仍来自规则。
    env.chromeMock.storage.local._data.namingRules = [
      { hostname: "cdn.test", source: "template", template: "", folder: "规则目录" },
    ];
    const fallback = (await send({
      type: "START_LIVE_RECORDING",
      tabId: 61,
      url: `${BASE}/live-fallback.m3u8`,
      filenameStem: "直播建议兜底",
      filenameStemIsSuggested: true,
    })) as { ok?: boolean; task?: { filenameStem?: string; downloadFolder?: string } };

    expect(fallback.task).toMatchObject({
      filenameStem: "直播建议兜底",
      downloadFolder: "规则目录",
    });
  });

  it("D-1 直播手改名不被规则覆盖，规则只提供目录", async () => {
    const manual = (await send({
      type: "START_LIVE_RECORDING",
      tabId: 62,
      url: `${BASE}/live-manual.m3u8`,
      filenameStem: "我的直播",
      filenameStemIsSuggested: false,
    })) as { ok?: boolean; task?: { filenameStem?: string; downloadFolder?: string } };

    expect(manual.task).toMatchObject({
      filenameStem: "我的直播",
      downloadFolder: "规则目录",
    });
  });

  it("D-1 空 stem 忽略标记并按规则解析", async () => {
    for (const [flag, url] of [
      [true, `${BASE}/live-empty-a.m3u8`],
      [false, `${BASE}/live-empty-b.m3u8`],
    ] as const) {
      const started = (await send({
        type: "START_LIVE_RECORDING",
        tabId: 63,
        url,
        filenameStem: "",
        filenameStemIsSuggested: flag,
      })) as { ok?: boolean; task?: { filenameStem?: string; downloadFolder?: string } };

      expect(started.task).toMatchObject({
        filenameStem: url.includes("empty-a") ? "live-empty-a" : "live-empty-b",
        downloadFolder: "规则目录",
      });
    }
  });

  it("D-1 旧调用不传标记时沿用原名，规则只提供目录", async () => {
    const hls = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 64,
      url: `${BASE}/legacy-hls.m3u8`,
      filenameStem: "旧调用 HLS",
    })) as { ok?: boolean; task?: { filenameStem?: string; downloadFolder?: string } };

    expect(hls.task).toMatchObject({
      filenameStem: "旧调用 HLS",
      downloadFolder: "规则目录",
    });

    const dash = (await send({
      type: "START_DASH_DOWNLOAD",
      tabId: 64,
      url: `${BASE}/legacy.mpd`,
      filenameStem: "旧调用 DASH",
    })) as { ok?: boolean; taskId?: string };

    expect(dash.ok).toBe(true);
    expect(await getDashTask(dash.taskId!)).toMatchObject({
      filenameStem: "旧调用 DASH",
      downloadFolder: "规则目录",
    });
  });

  it("单条 HLS / DASH 的建议名同样按规则解析", async () => {
    const hls = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 65,
      url: `${BASE}/suggested-hls.m3u8`,
      filenameStem: "单条建议名",
      filenameStemIsSuggested: true,
    })) as { ok?: boolean; task?: { filenameStem?: string; downloadFolder?: string } };

    expect(hls.task).toMatchObject({
      filenameStem: "suggested-hls",
      downloadFolder: "规则目录",
    });

    const dash = (await send({
      type: "START_DASH_DOWNLOAD",
      tabId: 65,
      url: `${BASE}/suggested.mpd`,
      filenameStem: "单条 DASH 建议名",
      filenameStemIsSuggested: true,
    })) as { ok?: boolean; taskId?: string };

    expect(dash.ok).toBe(true);
    expect(await getDashTask(dash.taskId!)).toMatchObject({
      filenameStem: "suggested",
      downloadFolder: "规则目录",
    });
  });
});

describe("P2 批量清理已完成任务", () => {
  afterEach(resetDirectDownloadStateForTests);
  it("按引擎和 ID 去重，逐项汇总，并且仅广播明确成功的删除", async () => {
    const direct = { taskId: "shared", tabId: 3, sourceUrl: `${BASE}/file.mp4`, bytes: 1, startedAt: 1, updatedAt: 2 };
    await putDirectTask({ ...direct, status: "completed" });
    await putDirectTask({ ...direct, taskId: "failed-direct", status: "failed" });
    const attempts: string[] = [];
    env.sendMessage.mockImplementation(async (message) => {
      const msg = message as { type: string; kind?: string; taskId?: string };
      if (msg.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      if (msg.type === "OFFSCREEN_PING") return { ok: true };
      if (msg.type !== "OFFSCREEN_BULK_CLEAR_COMPLETED_TASK") return undefined;
      attempts.push(`${msg.kind}:${msg.taskId}`);
      if (msg.kind === "dash") throw new Error("通信失败");
      if (msg.taskId === "missing") return { ok: false, skipped: true };
      if (msg.kind === "live") return { ok: true, sourceUrl: `${BASE}/live.m3u8` };
      return undefined;
    });

    const result = await send({ type: "BULK_CLEAR_COMPLETED_TASKS", tasks: [
      { kind: "direct", taskId: "shared" }, { kind: "direct", taskId: "shared" },
      { kind: "hls", taskId: "shared" }, { kind: "hls", taskId: "missing" },
      { kind: "dash", taskId: "failure" }, { kind: "hls-live", taskId: "shared" },
      { kind: "live", taskId: "shared" }, { kind: "direct", taskId: "failed-direct" },
    ] });

    expect(result).toEqual({ ok: true, cleared: 2, skipped: 2, failed: 2 });
    expect(attempts).toEqual(["hls:shared", "hls:missing", "dash:failure", "live:shared"]);
    expect(await getDirectTask("shared")).toBeUndefined();
    expect(await getDirectTask("failed-direct")).toMatchObject({ status: "failed" });
    expect(env.sendMessage.mock.calls.map(([msg]) => msg).filter((msg) =>
      (msg as { type?: string })?.type === "UNIFIED_TASK_DELETED"
    )).toEqual([
      { type: "UNIFIED_TASK_DELETED", kind: "direct", taskId: "shared", sourceUrl: direct.sourceUrl },
      { type: "UNIFIED_TASK_DELETED", kind: "live", taskId: "shared", sourceUrl: `${BASE}/live.m3u8` },
    ]);
    expect(env.chromeMock.downloads.download).not.toHaveBeenCalled();
  });

  it("先验证整个请求，无效载荷不派发任何删除", async () => {
    expect(await send({ type: "BULK_CLEAR_COMPLETED_TASKS", tasks: [
      { kind: "hls", taskId: "valid" }, { kind: "dash", taskId: " " },
    ] })).toMatchObject({ ok: false, error: expect.any(String) });
    expect(await send({ type: "BULK_CLEAR_COMPLETED_TASKS", tasks: [] })).toEqual({ ok: true, cleared: 0, skipped: 0, failed: 0 });
    expect(env.sendMessage).not.toHaveBeenCalled();
  });
});

describe("V0.2.5-D2 跨运行环境恢复（Background）", () => {
  it("D2-2 Service Worker 重启后任务列表恢复", async () => {
    const taskId = "bg-d2-2";

    await putTask(
      record(taskId, {
        tabId: 3,
        status: "paused",
        totalSegments: 2,
        plan: plan([`${BASE}/s0.ts`, `${BASE}/s1.ts`]),
      })
    );

    await saveSegments([
      segment(taskId, 0, `${BASE}/s0.ts`, 10),
    ]);

    const tasks = await getDownloadTasks(3);
    const task = tasks.find((item) => item.id === taskId);

    expect(task).toBeDefined();
    expect(task?.tabId).toBe(3);
    expect(task?.status).toBe("paused");
    expect(task?.total).toBe(2);
    expect(task?.completed).toBe(1);
    expect(task?.bytes).toBe(10);
  });

  it("D2-3 浏览器彻底退出后重新启动，任务仍然存在", async () => {
    const taskId = "bg-d2-3";

    await putTask(
      record(taskId, {
        tabId: 4,
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        totalBytes: 16,
        plan: plan([`${BASE}/s0.ts`]),
      })
    );

    await saveSegments([segment(taskId, 0, `${BASE}/s0.ts`, 16)]);

    // 模拟浏览器彻底退出：关闭数据库连接后重新打开
    await closeHlsStorage();

    const tasks = await getDownloadTasks(4);
    const task = tasks.find((item) => item.id === taskId);

    expect(task).toBeDefined();
    expect(task?.status).toBe("completed");
    expect(task?.completed).toBe(1);
    expect(task?.total).toBe(1);
    expect(task?.bytes).toBe(16);
  });

  it("D2-3 关闭标签页不删除任务，未完成任务转为可恢复状态", async () => {
    const taskId = "bg-tab-close";

    await putTask(
      record(taskId, {
        tabId: 7,
        status: "downloading",
        totalSegments: 2,
        plan: plan([`${BASE}/s0.ts`, `${BASE}/s1.ts`]),
      })
    );

    await saveSegments([segment(taskId, 0, `${BASE}/s0.ts`, 16)]);

    // 模拟正在下载时的实时快照（由 Offscreen 上报）
    await send({
      type: "HLS_DOWNLOAD_UPDATED",
      task: {
        id: taskId,
        tabId: 7,
        sourceUrl: `${BASE}/video.m3u8`,
        url: `${BASE}/video.m3u8`,
        status: "downloading",
        total: 2,
        completed: 1,
        failed: 0,
        bytes: 16,
        retries: 0,
        startedAt: 1_000,
        updatedAt: 3_000,
      },
    });

    env.sendMessage.mockClear();
    env.sendMessage.mockResolvedValueOnce({ ok: true });
    env.tabRemoved.forEach((listener) => listener(7));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const types = env.sendMessage.mock.calls.map(
      ([message]) => (message as { type?: string })?.type
    );

    // 关闭标签页不等于取消下载：不能清空持久化任务，只让在途任务转入暂停
    expect(types).not.toContain("OFFSCREEN_CANCEL_TASK");
    expect(types).toContain("OFFSCREEN_PAUSE_TASK");

    // 单次恢复屏障不会因再次查询重读 IDB；模拟随后发生的 SW 重启。
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    env.chromeMock.runtime.getContexts.mockResolvedValue([]);
    const restored = (await getDownloadTasks(7)).find(
      (item) => item.id === taskId
    );

    expect(restored).toBeDefined();
    expect(restored?.status).toBe("paused");
    expect(restored?.completed).toBe(1);
  });

  it("D2.1-1 原 Tab ID 改变后任务仍能在全局任务列表显示", async () => {
    const taskId = "bg-d21-1";

    await putTask(
      record(taskId, {
        tabId: 42,
        status: "paused",
        totalSegments: 1,
        plan: plan([`${BASE}/s0.ts`]),
      })
    );

    await saveSegments([segment(taskId, 0, `${BASE}/s0.ts`, 12)]);

    // 浏览器重启后标签页 ID 会变化：按（新的）tabId 查询取不到该任务
    const byTab = await getDownloadTasks(99);
    expect(byTab.find((item) => item.id === taskId)).toBeUndefined();

    // 全局列表不依赖 tabId，仍能取到，并保留原始来源信息
    const all = await getAllDownloadTasks();
    const task = all.find((item) => item.id === taskId);

    expect(task).toBeDefined();
    expect(task?.tabId).toBe(42);
    expect(task?.sourceUrl).toBe(`${BASE}/video.m3u8`);
    expect(task?.status).toBe("paused");
    expect(task?.completed).toBe(1);
    expect(task?.total).toBe(1);
  });
});

function liveRecord(
  patch: Partial<LiveRecordingTask> = {}
): LiveRecordingTask {
  return {
    id: "live-unified-1",
    tabId: 8,
    sourceUrl: `${BASE}/live.m3u8`,
    url: `${BASE}/live.m3u8`,
    status: "recording",
    kind: "live",
    segments: 6,
    audioSegments: 0,
    bytes: 250,
    lastMediaSequence: 20,
    refreshes: 3,
    retries: 0,
    hasAudio: false,
    startedAt: 1_000,
    updatedAt: 9_000,
    ...patch,
  };
}

function dashRecord(
  patch: Partial<DashDownloadTask> = {}
): DashDownloadTask {
  return {
    id: "dash-unified-1",
    tabId: 3,
    sourceUrl: `${BASE}/movie.mpd`,
    status: "downloading",
    video: { total: 8, completed: 2, failed: 0, bytes: 40 },
    retries: 0,
    startedAt: 1_100,
    updatedAt: 8_000,
    ...patch,
  };
}

function mockOffscreenTasks(options: {
  live?: LiveRecordingTask[];
  dash?: DashDownloadTask[];
}): void {
  env.chromeMock.runtime.getContexts.mockResolvedValue([{}]);
  env.sendMessage.mockImplementation(async (message?: unknown) => {
    const type = (message as { type?: string } | undefined)?.type;

    if (type === "OFFSCREEN_PING") return { ok: true };
    if (type === "OFFSCREEN_SYNC_TASKS") {
      return { ok: true, hls: [], dash: options.dash ?? [], live: options.live ?? [] };
    }
    return undefined;
  });
}

async function getAllUnifiedTasks(
  extra: Record<string, unknown> = {}
): Promise<UnifiedDownloadTask[]> {
  const response = (await send({
    type: "GET_ALL_UNIFIED_TASKS",
    ...extra,
  })) as { tasks?: UnifiedDownloadTask[] } | undefined;

  return response?.tasks ?? [];
}

describe("V0.3.3-A 统一任务只读读取层", () => {
  it("没有 Offscreen 时仅查询列表不会创建 Offscreen", async () => {
    expect(await getAllUnifiedTasks()).toEqual([]);
    expect(env.chromeMock.offscreen.createDocument).not.toHaveBeenCalled();
    expect(env.sendMessage).not.toHaveBeenCalledWith({ type: "OFFSCREEN_SYNC_TASKS" });
  });
  it("GET_ALL_UNIFIED_TASKS 组合 HLS / Live / DASH，并按 updatedAt 降序", async () => {
    const hlsId = "bg-unified-hls";
    const live = liveRecord({ updatedAt: 30_000 });
    const dash = dashRecord({ updatedAt: 20_000 });

    await putTask(
      record(hlsId, {
        tabId: 3,
        status: "paused",
        totalSegments: 2,
        completedSegments: 1,
        totalBytes: 10,
        plan: plan([`${BASE}/s0.ts`, `${BASE}/s1.ts`]),
        updatedAt: 10_000,
      })
    );
    await saveSegments([segment(hlsId, 0, `${BASE}/s0.ts`, 10)]);

    mockOffscreenTasks({ live: [live], dash: [dash] });

    const tasks = await getAllUnifiedTasks();
    const mine = tasks.filter((item) =>
      [hlsId, live.id, dash.id].includes(item.task.id)
    );

    expect(mine.map((item) => [item.kind, item.task.id])).toEqual([
      ["hls-live", live.id],
      ["dash", dash.id],
      ["hls", hlsId],
    ]);
    expect(mine.find((item) => item.kind === "hls")?.task).toMatchObject({
      id: hlsId,
      status: "paused",
      sourceUrl: `${BASE}/video.m3u8`,
    });
    expect(tasks.some((item) => item.kind === "direct")).toBe(false);
    expect(env.chromeMock.offscreen.createDocument).not.toHaveBeenCalled();
  });

  it("旧查询消息仍返回未包装的原任务形状", async () => {
    const hlsId = "bg-unified-legacy-hls";
    const live = liveRecord({ id: "live-unified-legacy" });
    const dash = dashRecord({ id: "dash-unified-legacy" });

    await putTask(
      record(hlsId, {
        tabId: 5,
        status: "paused",
        totalSegments: 1,
        plan: plan([`${BASE}/s0.ts`]),
      })
    );
    await saveSegments([segment(hlsId, 0, `${BASE}/s0.ts`, 12)]);

    mockOffscreenTasks({ live: [live], dash: [dash] });

    const byTab = await getDownloadTasks(5);
    const hlsByTab = byTab.find((item) => item.id === hlsId);
    expect(hlsByTab).toBeDefined();
    expect(hlsByTab).not.toHaveProperty("kind");
    expect(hlsByTab).not.toHaveProperty("task");
    expect(hlsByTab?.tabId).toBe(5);
    expect(hlsByTab?.url).toBeDefined();

    const otherTab = await getDownloadTasks(99);
    expect(otherTab.find((item) => item.id === hlsId)).toBeUndefined();

    const allHls = await getAllDownloadTasks();
    const hlsAll = allHls.find((item) => item.id === hlsId);
    expect(hlsAll).toBeDefined();
    expect(allHls.every((item) => !("kind" in item) || !("task" in (item as object)))).toBe(true);
    expect(hlsAll).not.toHaveProperty("kind");

    const liveResponse = (await send({
      type: "GET_LIVE_RECORDINGS",
    })) as { tasks?: LiveRecordingTask[] };
    const liveFound = liveResponse.tasks?.find((item) => item.id === live.id);
    expect(liveFound).toEqual(live);
    // Live 任务自身有播放列表类型字段 kind（vod/event/live），
    // 这不是统一层的引擎判别；旧接口不得包成 { kind, task }。
    expect(liveFound).not.toHaveProperty("task");
    expect(liveFound?.kind).toBe("live");
    expect(liveFound?.segments).toBe(live.segments);

    const dashResponse = (await send({
      type: "GET_DASH_DOWNLOAD_TASKS",
    })) as { tasks?: DashDownloadTask[] };
    expect(dashResponse.tasks?.find((item) => item.id === dash.id)).toEqual(
      dash
    );
  });

  it("GET_ALL_UNIFIED_TASKS 支持 kinds 与 tabId 过滤，空引擎不报错", async () => {
    const hlsId = "bg-unified-filter-hls";

    await putTask(
      record(hlsId, {
        tabId: 6,
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        plan: plan([`${BASE}/s0.ts`]),
        updatedAt: 4_000,
      })
    );

    mockOffscreenTasks({
      live: [liveRecord({ id: "live-unified-filter", tabId: 6, updatedAt: 5_000 })],
      dash: [],
    });

    const liveOnly = await getAllUnifiedTasks({ kinds: ["hls-live"] });
    expect(liveOnly.every((item) => item.kind === "hls-live")).toBe(true);
    expect(liveOnly.find((item) => item.task.id === "live-unified-filter")).toBeDefined();
    expect(liveOnly.find((item) => item.task.id === hlsId)).toBeUndefined();

    const tab6 = await getAllUnifiedTasks({ tabId: 6 });
    const mine = tab6.filter((item) =>
      [hlsId, "live-unified-filter"].includes(item.task.id)
    );
    expect(mine).toHaveLength(2);

    mockOffscreenTasks({ live: [], dash: [] });
    await resetPersistedHydrateStateForTests({ clearIdb: false });
    const emptyish = await getAllUnifiedTasks({ kinds: ["dash"] });
    expect(emptyish).toEqual([]);
  });
});

function mockQueueOffscreen() {
  const calls: {
    type: string;
    taskId?: string;
    sourceUrl?: string;
  }[] = [];

  env.sendMessage.mockImplementation(async (message?: unknown) => {
    const msg = message as {
      type?: string;
      taskId?: string;
      sourceUrl?: string;
    };

    if (msg?.type) {
      calls.push({
        type: msg.type,
        taskId: msg.taskId,
        sourceUrl: msg.sourceUrl,
      });
    }

    if (msg?.type === "OFFSCREEN_PING") return { ok: true };
    if (msg?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
    if (msg?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
    if (msg?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };

    return { ok: true };
  });

  return calls;
}

describe.each([
  {
    engine: "HLS 点播",
    merge: "MERGE_HLS_DOWNLOAD",
    offscreenMerge: "OFFSCREEN_MERGE_TASK",
    retry: "EXPORT_HLS_DOWNLOAD",
    offscreenRetry: "OFFSCREEN_EXPORT_TASK",
  },
  {
    engine: "Live",
    merge: "MERGE_LIVE_RECORDING",
    offscreenMerge: "OFFSCREEN_MERGE_LIVE_TASK",
    retry: "EXPORT_LIVE_RECORDING",
    offscreenRetry: "OFFSCREEN_EXPORT_LIVE_TASK",
  },
])("$engine 输出格式转发", ({ merge, offscreenMerge, retry, offscreenRetry }) => {
  const taskId = "bg-merge-output-format";

  beforeEach(async () => {
    mockQueueOffscreen();
    await seedLicenseTier("member");
    if (merge === "MERGE_HLS_DOWNLOAD") {
      await putTask(record(taskId, { status: "completed" }));
    }
  });

  it.each(["original", "mp4"])("合并时原样转发 %s", async (outputFormat) => {
    expect(await send({ type: merge, taskId, outputFormat })).toMatchObject({ ok: true });
    expect(env.sendMessage.mock.lastCall?.[0]).toStrictEqual({
      type: offscreenMerge,
      taskId,
      outputFormat,
    });
  });

  it("合并未指定格式时保持旧消息形状", async () => {
    expect(await send({ type: merge, taskId })).toMatchObject({ ok: true });
    expect(env.sendMessage.mock.lastCall?.[0]).toStrictEqual({ type: offscreenMerge, taskId });
  });

  it("重试保存时不转发格式", async () => {
    expect(await send({ type: retry, taskId, outputFormat: "mp4" })).toMatchObject({ ok: true });
    expect(env.sendMessage.mock.lastCall?.[0]).toStrictEqual({ type: offscreenRetry, taskId });
  });

  it("冷重启无 Offscreen 时合并与重试保存先创建文档再派发", async () => {
    expect(env.chromeMock.offscreen.createDocument).not.toHaveBeenCalled();
    expect(await send({ type: merge, taskId })).toMatchObject({ ok: true });
    expect(env.chromeMock.offscreen.createDocument).toHaveBeenCalledTimes(1);
    env.chromeMock.runtime.getContexts.mockResolvedValue([]);
    env.chromeMock.offscreen.createDocument.mockClear();
    expect(await send({ type: retry, taskId })).toMatchObject({ ok: true });
    expect(env.chromeMock.offscreen.createDocument).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ["CONFIRM_HLS_EXPORT", "OFFSCREEN_CONFIRM_EXPORT_TASK"],
  ["CONFIRM_LIVE_EXPORT", "OFFSCREEN_CONFIRM_EXPORT_LIVE_TASK"],
  ["CONFIRM_DASH_EXPORT", "OFFSCREEN_CONFIRM_EXPORT_DASH_TASK"],
])("%s 仅转发确认消息", async (type, target) => {
  mockQueueOffscreen();
  const taskId = "bg-confirm-export";
  if (type === "CONFIRM_HLS_EXPORT") await putTask(record(taskId, { status: "completed" }));
  expect(await send({ type, taskId, outputFormat: "mp4" })).toMatchObject({ ok: true });
  expect(env.sendMessage.mock.lastCall?.[0]).toStrictEqual({ type: target, taskId });
});

it("合并产物保存保留尝试后缀，对账只匹配该次尝试", async () => {
  const filename = "VideoDownloader/clip-attempt-a1.mp4";
  const url = "blob:chrome-extension://test/export";
  const search = env.chromeMock.downloads.search;

  search.mockResolvedValueOnce([{ id: 1, state: "complete", filename: "C:\\Downloads\\VideoDownloader\\clip-attempt-a1 (1).mp4" }]);
  expect(await send({ type: "EXPORT_MERGED_BLOB", url, filename })).toEqual({
    ok: true, chromeDownloadId: 1, actualFilename: "clip-attempt-a1 (1).mp4",
  });
  expect(env.chromeMock.downloads.download).toHaveBeenLastCalledWith({
    url,
    filename,
    saveAs: false,
    conflictAction: "uniquify",
  });

  search.mockImplementationOnce(async ({ filenameRegex }) => {
    const pattern = new RegExp(filenameRegex ?? "");
    expect(pattern.test(`C:/Downloads/${filename}`)).toBe(true);
    expect(pattern.test("C:/Downloads/VideoDownloader/clip.mp4")).toBe(false);
    expect(pattern.test("C:/Downloads/VideoDownloader/clip-attempt-b2.mp4")).toBe(false);
    const downloads = [
      { id: 2, filename: "C:/Downloads/VideoDownloader/clip-attempt-b2.mp4", state: "complete" },
      { id: 1, filename: "C:/Downloads/VideoDownloader/clip-attempt-a1 (1).mp4", state: "in_progress" },
    ] as const;
    return downloads.filter(({ filename }) => pattern.test(filename));
  });
  expect(await send({ type: "RECONCILE_MERGED_EXPORT", filename, startedAt: Date.now() }))
    .toEqual({ status: "pending" });
});

it("已知下载 ID 只按 ID 对账，找不到时不回退同名", async () => {
  const search = env.chromeMock.downloads.search;
  const message = { type: "RECONCILE_MERGED_EXPORT", filename: "clip.mp4", startedAt: 1, chromeDownloadId: 7 };
  search.mockClear();
  search.mockResolvedValueOnce([{ id: 7, state: "complete", filename: "C:/Downloads/clip (2).mp4" }]);
  expect(await send(message)).toEqual({ status: "saved", chromeDownloadId: 7, actualFilename: "clip (2).mp4" });
  search.mockResolvedValueOnce([]);
  expect(await send(message)).toMatchObject({ status: "pending", chromeDownloadId: 7 });
  expect(search.mock.calls).toEqual([[{ id: 7 }], [{ id: 7 }]]);
});

it("新导出仅确认本扩展唯一的精确尝试 URL，且返回浏览器实际名称", async () => {
  const attemptUrl = "blob:chrome-extension://test/12345678-abcd-4321-9012-123456789abc";
  const search = env.chromeMock.downloads.search;
  const message = { type: "RECONCILE_MERGED_EXPORT", filename: "clip.mp4", startedAt: 1, attemptUrl };
  const match = { id: 8, url: attemptUrl, byExtensionId: "test", state: "complete", filename: "C:/Downloads/clip (2).mp4" } as const;
  const unrelated = [
    { ...match, id: 9, url: `${attemptUrl}0` },
    { ...match, id: 10, byExtensionId: "other" },
    { ...match, id: 11, byExtensionId: undefined },
  ];
  search.mockClear();
  search.mockResolvedValueOnce([...unrelated, match]);
  expect(await send(message)).toEqual({ status: "saved", chromeDownloadId: 8, actualFilename: "clip (2).mp4" });
  search.mockResolvedValueOnce(unrelated).mockResolvedValueOnce([match, { ...match, id: 12 }]);
  for (let i = 0; i < 2; i++) {
    expect(await send(message)).toEqual({ status: "pending", error: expect.any(String) });
  }
  expect(search.mock.calls).toEqual([[{ url: attemptUrl }], [{ url: attemptUrl }], [{ url: attemptUrl }]]);
});

it("畸形尝试 URL 不使用旧名称查询，已知原生 ID 优先", async () => {
  const search = env.chromeMock.downloads.search;
  const message = { type: "RECONCILE_MERGED_EXPORT", filename: "clip.mp4", startedAt: 1 };
  search.mockClear();
  for (const attemptUrl of [null, undefined, 9, "", "blob:chrome-extension://test/not-an-identifier", "blob:chrome-extension://other/12345678-abcd-4321-9012-123456789abc"]) {
    expect(await send({ ...message, attemptUrl })).toEqual({ status: "pending", error: expect.any(String) });
  }
  expect(search).not.toHaveBeenCalled();
  search.mockResolvedValueOnce([]);
  expect(await send({ ...message, attemptUrl: null, chromeDownloadId: 7 })).toMatchObject({ status: "pending", chromeDownloadId: 7 });
  expect(search.mock.calls).toEqual([[{ id: 7 }]]);
});

it("完成事件已确认保存，补查名称失败仍保留 ID 和成功", async () => {
  const downloads = env.chromeMock.downloads;
  const subscribe = vi.spyOn(downloads.onChanged, "addListener");
  let onChange!: (delta: chrome.downloads.DownloadDelta) => void;
  subscribe.mockImplementation(((listener: typeof onChange) => { onChange = listener; }) as typeof downloads.onChanged.addListener);
  try {
    downloads.search.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("search failed"));
    const saving = send({ type: "EXPORT_MERGED_BLOB", url: "blob:chrome-extension://test/export", filename: "clip.mp4" });
    await vi.waitFor(() => expect(onChange).toBeTypeOf("function"));
    onChange({ id: 1, state: { current: "complete" } });
    expect(await saving).toEqual({ ok: true, chromeDownloadId: 1 });
  } finally {
    subscribe.mockRestore();
  }
});

it("HLS、DASH 与直播排队后从持久化记录恢复冻结名称", async () => {
  await seedLicenseTier("member", { vodConcurrency: 0, liveConcurrency: 0 });
  mockQueueOffscreen();
  const starts = [
    { type: "START_HLS_DOWNLOAD", url: `${BASE}/frozen-vod.m3u8`, filenameStem: "点播/标题", command: "OFFSCREEN_START_TASK", expected: "点播_标题" },
    { type: "START_DASH_DOWNLOAD", url: `${BASE}/frozen.mpd`, filenameStem: "DASH 标题", command: "OFFSCREEN_START_DASH_TASK", expected: "DASH 标题" },
    { type: "START_LIVE_RECORDING", url: `${BASE}/frozen-live.m3u8`, filenameStem: "直播标题", command: "OFFSCREEN_START_LIVE", expected: "直播标题" },
  ];
  try {
    for (const { type, url, filenameStem } of starts) {
      expect(await send({ type, url, filenameStem, tabId: 31 })).toMatchObject({ ok: true });
    }
    expect(getDefaultTaskQueue().waiting().map((item) => item.filenameStem)).toEqual(expect.arrayContaining(starts.map(({ expected }) => expected)));

    await resetPersistedHydrateStateForTests({ clearIdb: false });
    resetDefaultTaskQueue();
    env.sendMessage.mockClear();
    await getAllUnifiedTasks();

    for (const { command, url, expected } of starts) {
      expect(env.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: command, sourceUrl: url, filenameStem: expected }));
    }
  } finally {
    resetDefaultTaskQueue();
  }
});

function startTypes(calls: { type: string }[]): string[] {
  return calls
    .map((call) => call.type)
    .filter((type) =>
      [
        "OFFSCREEN_START_TASK",
        "OFFSCREEN_START_DASH_TASK",
        "OFFSCREEN_START_LIVE",
        "OFFSCREEN_RESUME_TASK",
        "OFFSCREEN_RESUME_DASH_TASK",
        "OFFSCREEN_RESUME_LIVE",
        "OFFSCREEN_CANCEL_TASK",
        "OFFSCREEN_CANCEL_DASH_TASK",
        "OFFSCREEN_STOP_LIVE",
      ].includes(type)
    );
}

describe("V0.3.3-D 任务级队列与并发上限", () => {
  beforeEach(() => {
    resetDefaultTaskQueue({
      vodConcurrency: 1,
      liveConcurrency: 1,
    });
  });

  afterEach(() => {
    resetDefaultTaskQueue();
  });

  it("点播满员时新 HLS 进入 queued，且不发 Offscreen 启动消息", async () => {
    const calls = mockQueueOffscreen();

    const first = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 21,
      url: `${BASE}/queue-a.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    const second = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 21,
      url: `${BASE}/queue-b.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.task?.status).toBe("queued");
    expect(second.task?.status).toBe("queued");
    expect(getDefaultTaskQueue().isRunning(first.task!.id)).toBe(true);
    expect(getDefaultTaskQueue().isWaiting(second.task!.id)).toBe(true);

    expect(
      startTypes(calls).filter((type) => type === "OFFSCREEN_START_TASK")
    ).toHaveLength(1);
    expect(
      calls.some(
        (call) =>
          call.type === "OFFSCREEN_START_TASK" &&
          call.taskId === first.task?.id
      )
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.type === "OFFSCREEN_START_TASK" &&
          call.taskId === second.task?.id
      )
    ).toBe(false);

    const listed = await getDownloadTasks(21);
    const waiting = listed.find((task) => task.id === second.task?.id);
    expect(waiting?.status).toBe("queued");
  });

  it("运行中任务完成后启动下一个排队任务", async () => {
    const calls = mockQueueOffscreen();

    const first = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 22,
      url: `${BASE}/queue-done-a.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    const second = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 22,
      url: `${BASE}/queue-done-b.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    expect(getDefaultTaskQueue().isWaiting(second.task!.id)).toBe(true);

    listener()(
      {
        type: "HLS_DOWNLOAD_UPDATED",
        task: {
          ...first.task,
          status: "completed",
          total: 2,
          completed: 2,
          updatedAt: Date.now(),
        },
      },
      { ...offscreenSender, documentId: "fixture-offscreen" },
      () => {}
    );

    await vi.waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.type === "OFFSCREEN_START_TASK" &&
            call.taskId === second.task?.id
        )
      ).toBe(true);
    });

    expect(getDefaultTaskQueue().isRunning(second.task!.id)).toBe(true);
    expect(getDefaultTaskQueue().isWaiting(second.task!.id)).toBe(false);
    expect(getDefaultTaskQueue().isRunning(first.task!.id)).toBe(false);
  });

  it("点播满员时直播仍立即启动；取消尚未启动的排队任务只改本地队列", async () => {
    const calls = mockQueueOffscreen();
    await seedLicenseTier("member", { vodConcurrency: 1, liveConcurrency: 1 });

    const vod = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 23,
      url: `${BASE}/queue-vod.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    const queued = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 23,
      url: `${BASE}/queue-wait.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    const live = (await send({
      type: "START_LIVE_RECORDING",
      tabId: 23,
      url: `${BASE}/queue-live.m3u8`,
    })) as { ok?: boolean; task?: LiveRecordingTask };

    expect(vod.ok).toBe(true);
    expect(queued.task?.status).toBe("queued");
    expect(live.ok).toBe(true);
    expect(live.task?.status).toBe("starting");
    expect(getDefaultTaskQueue().isRunning(live.task!.id)).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.type === "OFFSCREEN_START_LIVE" &&
          call.taskId === live.task?.id
      )
    ).toBe(true);

    const canceled = (await send({
      type: "CANCEL_HLS_DOWNLOAD",
      taskId: queued.task!.id,
      tabId: 23,
    })) as { ok?: boolean };

    expect(canceled.ok).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.type === "OFFSCREEN_CANCEL_TASK" &&
          call.taskId === queued.task?.id
      )
    ).toBe(false);

    const listed = await getDownloadTasks(23);
    expect(
      listed.find((task) => task.id === queued.task?.id)?.status
    ).toBe("canceled");
    expect(getDefaultTaskQueue().isWaiting(queued.task!.id)).toBe(
      false
    );
    expect(getDefaultTaskQueue().isRunning(vod.task!.id)).toBe(true);
  });

  it("继续已暂停任务时若点播池已满则重新入队，不发 resume", async () => {
    const calls = mockQueueOffscreen();

    const first = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 24,
      url: `${BASE}/queue-resume-a.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    const paused = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 24,
      url: `${BASE}/queue-resume-b.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    const pauseQueued = (await send({
      type: "PAUSE_HLS_DOWNLOAD",
      taskId: paused.task!.id,
      tabId: 24,
    })) as { ok?: boolean };

    expect(pauseQueued.ok).toBe(true);
    expect(getDefaultTaskQueue().isWaiting(paused.task!.id)).toBe(
      false
    );

    const resume = (await send({
      type: "RESUME_HLS_DOWNLOAD",
      taskId: paused.task!.id,
      tabId: 24,
    })) as { ok?: boolean };

    expect(resume.ok).toBe(true);
    expect(getDefaultTaskQueue().isWaiting(paused.task!.id)).toBe(true);
    expect(getDefaultTaskQueue().isRunning(paused.task!.id)).toBe(
      false
    );
    expect(
      calls.some(
        (call) =>
          call.type === "OFFSCREEN_RESUME_TASK" &&
          call.taskId === paused.task?.id
      )
    ).toBe(false);

    const still = (await getDownloadTasks(24)).find(
      (task) => task.id === paused.task?.id
    );
    expect(still?.status).toBe("paused");

    listener()(
      {
        type: "HLS_DOWNLOAD_UPDATED",
        task: {
          ...first.task,
          status: "paused",
          updatedAt: Date.now(),
        },
      },
      { ...offscreenSender, documentId: "fixture-offscreen" },
      () => {}
    );

    await vi.waitFor(() => {
      // 这个任务在排队时被暂停，从未发给 Offscreen，因此提升后应是 start
      expect(
        calls.some(
          (call) =>
            call.type === "OFFSCREEN_START_TASK" &&
            call.taskId === paused.task?.id
        )
      ).toBe(true);
    });
    expect(
      calls.some(
        (call) =>
          call.type === "OFFSCREEN_RESUME_TASK" &&
          call.taskId === paused.task?.id
      )
    ).toBe(false);
  });

  it("排队中的 DASH 会出现在统一任务列表，状态为 queued", async () => {
    mockQueueOffscreen();

    await send({
      type: "START_DASH_DOWNLOAD",
      tabId: 25,
      url: `${BASE}/queue-1.mpd`,
    });

    const second = (await send({
      type: "START_DASH_DOWNLOAD",
      tabId: 25,
      url: `${BASE}/queue-2.mpd`,
    })) as { ok?: boolean; taskId?: string };

    expect(second.ok).toBe(true);
    expect(second.taskId).toBeDefined();

    const unified = await getAllUnifiedTasks({ tabId: 25 });
    const queued = unified.find(
      (item) => item.kind === "dash" && item.task.id === second.taskId
    );

    expect(queued).toBeDefined();
    expect(queued?.task.status).toBe("queued");
    expect(getDefaultTaskQueue().isWaiting(second.taskId!)).toBe(true);
  });
});

describe("V0.3.3-E 终态删除保护", () => {
  beforeEach(() => {
    resetDefaultTaskQueue({
      vodConcurrency: 1,
      liveConcurrency: 1,
    });
  });

  afterEach(() => {
    resetDefaultTaskQueue();
  });

  it("拒绝删除进行中的 HLS 任务，且不转发 Offscreen 删除", async () => {
    const calls = mockQueueOffscreen();

    const started = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 31,
      url: `${BASE}/e-running.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    expect(started.ok).toBe(true);
    expect(started.task?.id).toBeTruthy();

    const result = (await send({
      type: "DELETE_HLS_DOWNLOAD",
      taskId: started.task?.id,
    })) as { ok?: boolean; error?: string };

    expect(result.ok).toBe(false);
    expect(result.error).toContain("进行中");
    expect(
      calls.filter((call) => call.type === "OFFSCREEN_DELETE_TASK")
    ).toEqual([]);
  });

  it("拒绝删除排队中的 HLS 任务，且不转发 Offscreen 删除", async () => {
    const calls = mockQueueOffscreen();

    await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 32,
      url: `${BASE}/e-queue-a.m3u8`,
    });

    const queued = (await send({
      type: "START_HLS_DOWNLOAD",
      tabId: 32,
      url: `${BASE}/e-queue-b.m3u8`,
    })) as { ok?: boolean; task?: HlsDownloadTask };

    expect(queued.task?.status).toBe("queued");

    const result = (await send({
      type: "DELETE_HLS_DOWNLOAD",
      taskId: queued.task?.id,
    })) as { ok?: boolean; error?: string };

    expect(result.ok).toBe(false);
    expect(result.error).toContain("进行中");
    expect(
      calls.filter((call) => call.type === "OFFSCREEN_DELETE_TASK")
    ).toEqual([]);
  });

  it("终态 HLS 任务删除时转发 Offscreen 并广播 UNIFIED_TASK_DELETED", async () => {
    const calls = mockQueueOffscreen();
    const taskId = "e-hls-done";

    await putTask(
      record(taskId, {
        tabId: 3,
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        plan: plan([`${BASE}/e-done-0.ts`]),
      })
    );
    await saveSegments([segment(taskId, 0, `${BASE}/e-done-0.ts`)]);
    await getDownloadTasks(3);

    const result = (await send({
      type: "DELETE_HLS_DOWNLOAD",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(result.ok).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.type === "OFFSCREEN_DELETE_TASK" &&
          call.taskId === taskId
      )
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.type === "UNIFIED_TASK_DELETED" &&
          call.taskId === taskId
      )
    ).toBe(true);
  });

  it("独立音轨保存中不可删除 HLS，且不转发 Offscreen 删除", async () => {
    const calls = mockQueueOffscreen();
    const taskId = "e-hls-audio-saving";

    await putTask(
      record(taskId, {
        tabId: 3,
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        plan: plan([`${BASE}/e-audio-0.ts`]),
      })
    );
    await saveSegments([segment(taskId, 0, `${BASE}/e-audio-0.ts`)]);
    const [task] = await getDownloadTasks(3);

    await send({
      type: "HLS_DOWNLOAD_UPDATED",
      task: {
        ...task,
        id: taskId,
        audioExport: { status: "saving", updatedAt: Date.now() },
      },
    });

    const result = (await send({
      type: "DELETE_HLS_DOWNLOAD",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(result.ok).toBe(false);
    expect(result.error).toContain("进行中");
    expect(
      calls.filter((call) => call.type === "OFFSCREEN_DELETE_TASK")
    ).toEqual([]);
    const left = await getDownloadTasks(3);
    expect(left.some((item) => item.id === taskId)).toBe(true);
  });

  it("独立音轨保存中不可删除 Live，且不转发 Offscreen 删除", async () => {
    const calls = mockQueueOffscreen();
    const taskId = "e-live-audio-saving";

    await send({
      type: "LIVE_RECORDING_UPDATED",
      task: {
        id: taskId,
        tabId: 3,
        sourceUrl: `${BASE}/e-live-audio.m3u8`,
        url: `${BASE}/e-live-audio.m3u8`,
        status: "stopped",
        kind: "live",
        segments: 2,
        audioSegments: 2,
        bytes: 10,
        lastMediaSequence: 2,
        refreshes: 1,
        retries: 0,
        hasAudio: true,
        startedAt: 1,
        updatedAt: 2,
        export: { status: "saved", updatedAt: 2 },
        audioExport: { status: "saving", updatedAt: 3 },
      },
    });

    const result = (await send({
      type: "DELETE_LIVE_RECORDING",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(result.ok).toBe(false);
    expect(result.error).toContain("进行中");
    expect(
      calls.filter((call) => call.type === "OFFSCREEN_DELETE_LIVE_TASK")
    ).toEqual([]);
  });

  it("保存中不可删除 DASH，且不转发 Offscreen 删除", async () => {
    const calls = mockQueueOffscreen();
    const taskId = "e-dash-saving";

    await send({
      type: "DASH_DOWNLOAD_UPDATED",
      task: {
        id: taskId,
        tabId: 3,
        sourceUrl: `${BASE}/e-dash.mpd`,
        status: "completed",
        video: { total: 1, completed: 1, failed: 0, bytes: 10 },
        retries: 0,
        startedAt: 1,
        updatedAt: 2,
        merge: { status: "merged", updatedAt: 2 },
        export: { status: "saving", updatedAt: 3 },
      },
    });

    const result = (await send({
      type: "DELETE_DASH_DOWNLOAD",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(result.ok).toBe(false);
    expect(result.error).toContain("进行中");
    expect(
      calls.filter((call) => call.type === "OFFSCREEN_DELETE_DASH_TASK")
    ).toEqual([]);
  });

  it("Offscreen 无明确成功响应时不清理内存、不广播删除", async () => {
    const calls = mockQueueOffscreen();
    env.sendMessage.mockImplementation(async (message?: unknown) => {
      const msg = message as { type?: string; taskId?: string };
      if (msg?.type) {
        calls.push({
          type: msg.type,
          taskId: msg.taskId,
          sourceUrl: (msg as { sourceUrl?: string }).sourceUrl,
        });
      }
      if (msg?.type === "OFFSCREEN_DELETE_TASK") return undefined;
      if (msg?.type === "OFFSCREEN_PING") return { ok: true };
      if (msg?.type === "OFFSCREEN_GET_LIVE_TASKS") return { tasks: [] };
      if (msg?.type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (msg?.type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      return { ok: true };
    });

    const taskId = "e-hls-no-ack";
    await putTask(
      record(taskId, {
        tabId: 3,
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        plan: plan([`${BASE}/e-no-ack-0.ts`]),
      })
    );
    await saveSegments([segment(taskId, 0, `${BASE}/e-no-ack-0.ts`)]);
    await getDownloadTasks(3);

    const result = (await send({
      type: "DELETE_HLS_DOWNLOAD",
      taskId,
    })) as { ok?: boolean; error?: string };

    expect(result.ok).toBe(false);
    expect(result.error).toContain("明确成功");
    expect(
      calls.some((call) => call.type === "UNIFIED_TASK_DELETED")
    ).toBe(false);
    const left = await getDownloadTasks(3);
    expect(left.some((item) => item.id === taskId)).toBe(true);
  });

  it("删除只按任务 ID 清理，同 URL 的另一任务仍保留", async () => {
    const calls = mockQueueOffscreen();
    const url = `${BASE}/same-url.m3u8`;

    await putTask(
      record("e-same-keep", {
        tabId: 3,
        sourceUrl: url,
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        plan: plan([`${BASE}/keep-0.ts`]),
      })
    );
    await putTask(
      record("e-same-gone", {
        tabId: 3,
        sourceUrl: url,
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        plan: plan([`${BASE}/gone-0.ts`]),
      })
    );
    await saveSegments([
      segment("e-same-keep", 0, `${BASE}/keep-0.ts`),
      segment("e-same-gone", 0, `${BASE}/gone-0.ts`),
    ]);
    await getDownloadTasks(3);

    const result = (await send({
      type: "DELETE_HLS_DOWNLOAD",
      taskId: "e-same-gone",
    })) as { ok?: boolean; error?: string };

    expect(result.ok).toBe(true);
    // 单元测试里 Offscreen 是 mock，这里补上真实删除存储，模拟 Offscreen 已成功
    await deleteTaskData("e-same-gone");
    const left = await getAllDownloadTasks();
    expect(left.some((item) => item.id === "e-same-keep")).toBe(true);
    expect(left.some((item) => item.id === "e-same-gone")).toBe(false);
    expect(
      calls.filter((call) => call.type === "UNIFIED_TASK_DELETED")
    ).toEqual([
      expect.objectContaining({
        type: "UNIFIED_TASK_DELETED",
        taskId: "e-same-gone",
      }),
    ]);
  });
});

const DISPATCH_PENDING = "派发结果待确认；未自动重新派发";

describe.each([
  { engine: "hls", requestType: "DELETE_HLS_DOWNLOAD", offscreenType: "OFFSCREEN_DELETE_TASK" },
  { engine: "dash", requestType: "DELETE_DASH_DOWNLOAD", offscreenType: "OFFSCREEN_DELETE_DASH_TASK" },
])("$engine 删除历史任务时清理派发标记", ({ engine, requestType, offscreenType }) => {
  const taskId = `delete-isolation-${engine}`;
  const publishDelete = { type: "UNIFIED_TASK_DELETED", taskId };

  async function prepareDelete(reply?: { ok: boolean; error?: string }) {
    env.sendMessage.mockImplementation(async (message?: unknown) => {
      const msg = message as { type?: string; taskId?: string };
      if (msg.type === "OFFSCREEN_PING") return { ok: true };
      if (msg.type === offscreenType && msg.taskId === taskId) {
        if (reply?.ok === true) {
          if (engine === "hls") await deleteTaskData(taskId);
          else await deleteDashTask(taskId);
        }
        return reply;
      }
      return undefined;
    });

    // hydrate 完成后再写标记，只验证删除路径，不触发其他恢复清理。
    if (engine === "hls") await putTask(record(taskId, { status: "failed" }));
    else await putDashTask(recordFromDashTask(dashRecord({ id: taskId, status: "failed" })));
    expect(await getAllUnifiedTasks()).toContainEqual(
      expect.objectContaining({ kind: engine, task: expect.objectContaining({ id: taskId }) })
    );
    await markStartFailureIsolation(taskId, DISPATCH_PENDING, engine);
    const observed = await getStartFailureIsolation(taskId);
    expect(observed).toMatchObject({ taskId, engine, reason: DISPATCH_PENDING });
    return observed;
  }

  function requestDelete() {
    return send({ type: requestType, taskId });
  }

  it.each([
    { scenario: "事务拒绝", reply: { ok: false, error: "删除事务失败" }, error: "删除事务失败" },
    { scenario: "回执丢失", reply: undefined, error: "删除未得到明确成功响应" },
  ])("$scenario 时保留标记和任务，且不广播删除", async ({ reply, error }) => {
    const observed = await prepareDelete(reply);

    expect(await requestDelete()).toEqual({ ok: false, error });
    expect(env.sendMessage).toHaveBeenCalledWith({ type: offscreenType, taskId });
    expect(await getStartFailureIsolation(taskId)).toEqual(observed);
    expect(env.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining(publishDelete));
    expect(await getAllUnifiedTasks()).toContainEqual(
      expect.objectContaining({ task: expect.objectContaining({ id: taskId }) })
    );
  });

  it("收到明确成功回执后清除匹配标记并广播删除", async () => {
    await prepareDelete({ ok: true });

    expect(await requestDelete()).toEqual({ ok: true });
    expect(env.sendMessage).toHaveBeenCalledWith({ type: offscreenType, taskId });
    expect(await getStartFailureIsolation(taskId)).toBeUndefined();
    expect(env.sendMessage).toHaveBeenCalledWith(expect.objectContaining(publishDelete));
    expect((await getAllUnifiedTasks()).some(({ task }) => task.id === taskId)).toBe(false);
  });

  it("等待 Offscreen 就绪期间重写同内容的标记，迟到的删除成功不清除新标记", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1234);
    const observed = await prepareDelete({ ok: true });
    let releaseEnsure!: (contexts: Partial<chrome.runtime.ExtensionContext>[]) => void;
    const pendingEnsure = new Promise<Partial<chrome.runtime.ExtensionContext>[]>((resolve) => {
      releaseEnsure = resolve;
    });
    const getContexts = env.chromeMock.runtime.getContexts;
    getContexts.mockClear().mockImplementationOnce(() => pendingEnsure);

    const deletion = requestDelete();
    let newer: Awaited<ReturnType<typeof getStartFailureIsolation>>;
    try {
      await vi.waitFor(() => expect(getContexts).toHaveBeenCalledTimes(1));
      expect(env.sendMessage).not.toHaveBeenCalledWith({ type: offscreenType, taskId });
      await markStartFailureIsolation(taskId, DISPATCH_PENDING, engine);
      newer = await getStartFailureIsolation(taskId);
    } finally {
      releaseEnsure([{}]);
    }

    expect(await deletion).toEqual({ ok: true });
    expect(newer?.mutationId).toBeTruthy();
    expect(newer?.mutationId).not.toBe(observed?.mutationId);
    expect(await getStartFailureIsolation(taskId)).toEqual(newer);
    expect(env.sendMessage).toHaveBeenCalledWith(expect.objectContaining(publishDelete));
  });

  it.each([
    { scenario: "引擎不匹配", markerEngine: engine === "hls" ? "dash" : "hls", reason: DISPATCH_PENDING },
    { scenario: "不是待确认派发", markerEngine: engine, reason: "启动失败状态未落盘" },
  ])("删除成功也保留$scenario 的标记", async ({ markerEngine, reason }) => {
    await prepareDelete({ ok: true });
    await markStartFailureIsolation(taskId, reason, markerEngine);
    const observed = await getStartFailureIsolation(taskId);
    expect(observed).toMatchObject({ taskId, engine: markerEngine, reason });

    expect(await requestDelete()).toEqual({ ok: true });
    expect(await getStartFailureIsolation(taskId)).toEqual(observed);
  });

  it("写入标记清理失败不反转删除结果，也不抑制广播", async () => {
    const observed = await prepareDelete({ ok: true });
    const remove = vi.spyOn(env.chromeMock.storage.local, "remove")
      .mockRejectedValueOnce(new Error("清除隔离标记失败"));

    expect(await requestDelete()).toEqual({ ok: true });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await getStartFailureIsolation(taskId)).toEqual(observed);
    expect(env.sendMessage).toHaveBeenCalledWith(expect.objectContaining(publishDelete));
    expect((await getAllUnifiedTasks()).some(({ task }) => task.id === taskId)).toBe(false);
  });
});

describe("V0.4.1 MSE 分片下载", () => {
  const tabId = 950;
  const url = `${BASE}/video.m4s?sign=1`;
  // ftyp + moov + sidx（2 段共 8 s）+ 媒体；资源须大于前缀探测长度，Range 服务器按请求切片
  const resource = concatBytes([
    ftyp(), videoMoov(), sidx([{ size: 34000, duration: 4000 }, { size: 36000, duration: 4000 }]),
    new Uint8Array(70000),
  ]);
  const dispatches: Array<Record<string, unknown>> = [];
  interface DnrRule { condition: Record<string, unknown>; action: { requestHeaders: Array<{ header: string; value: string }> } }
  interface DnrUpdate { addRules?: DnrRule[]; removeRuleIds?: number[] }
  const dnr = { updateSessionRules: vi.fn(async (_update: DnrUpdate) => {}) };
  const updates = (): DnrUpdate[] => dnr.updateSessionRules.mock.calls.map(([update]) => update);

  function installFetch(status: (start: number, end: number) => number) {
    vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("Range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!match) throw new Error(`缺少 Range：${range}`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      const code = status(start, end);
      return new Response(code === 206 ? resource.slice(start, end + 1) : "denied", {
        status: code,
        headers: code === 206
          ? { "content-range": `bytes ${start}-${end}/${resource.length}`, "content-type": "video/mp4" }
          : {},
      });
    }));
  }

  beforeEach(async () => {
    env.frames.set(tabId, [{
      frameId: 0, documentId: "mse-doc", url: "https://www.test/watch", processId: 1, parentFrameId: -1,
      parentDocumentId: undefined, documentLifecycle: "active", errorOccurred: false, frameType: "outermost_frame",
    }]);
    Object.assign(env.chromeMock, { declarativeNetRequest: dnr });
    dnr.updateSessionRules.mockClear();
    dispatches.length = 0;
    installFetch(() => 206);
    env.sendMessage.mockImplementation(async (message?: unknown) => {
      const type = (message as { type?: string } | undefined)?.type;
      if (type === "OFFSCREEN_START_DASH_TASK") dispatches.push(message as Record<string, unknown>);
      if (type === "OFFSCREEN_PING") return { ok: true };
      if (type === "OFFSCREEN_GET_DASH_TASKS") return { tasks: [] };
      if (type === "OFFSCREEN_SYNC_TASKS") return { ok: true, hls: [], dash: [], live: [] };
      return { ok: true };
    });
    // 页面帧由 getTabMedia 刷新，MSE 任务据此取 pageOrigin
    await getTabMedia(tabId);
  });

  afterEach(() => {
    delete (env.chromeMock as unknown as Record<string, unknown>).declarativeNetRequest;
    vi.unstubAllGlobals();
  });

  it("启动：重新探测合成单轨清单，派发时安装补头规则，任务结束后移除", async () => {
    const response = await send({ type: "START_MSE_DOWNLOAD", tabId, url, sizeBytes: resource.length, filenameStem: "MSE 标题" }) as { ok?: boolean; taskId?: string };
    expect(response?.ok).toBe(true);

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      type: "OFFSCREEN_START_DASH_TASK",
      tabId,
      sourceUrl: url,
      filenameStem: "MSE 标题",
      pageOrigin: "https://www.test",
      manifestSnapshot: {
        url,
        periods: [{ adaptations: [{ contentType: "video", mimeType: "video/mp4" }] }],
      },
    });
    const snapshot = (dispatches[0] as { manifestSnapshot: { periods: Array<{ adaptations: Array<{ representations: Array<{ segmentBase: object }> }> }> } }).manifestSnapshot;
    expect(snapshot.periods[0].adaptations[0].representations[0].segmentBase).toMatchObject({
      uri: url, initializationRange: { start: 0 }, indexRange: { start: expect.any(Number) },
    });
    expect(await getDashTask(response!.taskId!)).toMatchObject({ sourceUrl: url, pageOrigin: "https://www.test" });

    // 探测期间短暂安装，派发前再安装一次；规则只作用于扩展自身发往分片域名的 XHR
    const added = updates().flatMap((update) => update.addRules ?? []);
    expect(added.length).toBeGreaterThanOrEqual(2);
    for (const rule of added) {
      expect(rule.condition).toMatchObject({ requestDomains: ["cdn.test"], initiatorDomains: ["test"], resourceTypes: ["xmlhttprequest"] });
      expect(rule.action.requestHeaders.map(({ header, value }) => ({ header, value }))).toEqual(expect.arrayContaining([
        { header: "Referer", value: "https://www.test/" }, { header: "Origin", value: "https://www.test" },
      ]));
    }

    // 快照须比当前任务更新才会被接受
    await send({ type: "DASH_DOWNLOAD_UPDATED", task: { id: response!.taskId!, status: "completed", video: { total: 2, completed: 2, failed: 0, bytes: 1 }, retries: 0, startedAt: 1, updatedAt: Date.now() + 1000 } });
    // 释放是异步的；探测释放一次 + 任务结束释放一次，均移除同一规则 id
    await vi.waitFor(() => {
      const removed = updates().flatMap((update) => update.removeRuleIds ?? []);
      expect(removed).toEqual([mseRuleId("https://www.test|cdn.test"), mseRuleId("https://www.test|cdn.test")]);
    });
  });

  it("探测 403：提示重新播放，不创建任务也不派发", async () => {
    installFetch(() => 403);
    const response = await send({ type: "START_MSE_DOWNLOAD", tabId, url, sizeBytes: resource.length }) as { ok?: boolean; error?: string };
    expect(response).toEqual({ ok: false, error: "链接可能已过期，请重新播放后再次检测" });
    expect(dispatches).toHaveLength(0);
    // 探测期间安装的补头规则在失败后随即移除，不留残留
    const calls = updates();
    expect(calls.filter((call) => call.addRules)).toHaveLength(1);
    expect(calls.at(-1)?.removeRuleIds).toEqual([mseRuleId("https://www.test|cdn.test")]);
  });

  it("DOWNLOAD_VIDEO 拒绝 MSE 候选，要求走分片下载流程", async () => {
    const response = await send({ type: "DOWNLOAD_VIDEO", tabId, url, kind: "mse", filenameStem: "x" }) as { ok?: boolean; error?: string };
    expect(response?.ok).toBe(false);
    expect(response?.error).toContain("该类型请使用分片下载流程");
  });

  it("C-H 建议名标记：规则优先，规则为空时建议名兜底", async () => {
    env.chromeMock.storage.local._data.namingRules = [
      { hostname: "cdn.test", source: "url", folder: "规则目录" },
    ];
    try {
      const response = await send({
        type: "START_MSE_DOWNLOAD",
        tabId,
        url,
        sizeBytes: resource.length,
        filenameStem: "MSE 建议名",
        filenameStemIsSuggested: true,
      }) as { ok?: boolean; taskId?: string };

      expect(response?.ok).toBe(true);
      expect(dispatches.at(-1)).toMatchObject({
        filenameStem: "video",
        downloadFolder: "规则目录",
      });
      expect(await getDashTask(response!.taskId!)).toMatchObject({
        filenameStem: "video",
        downloadFolder: "规则目录",
      });

      // 结束任务并释放补头规则，避免残留影响同组用例。
      await send({
        type: "DASH_DOWNLOAD_UPDATED",
        task: {
          id: response!.taskId!,
          status: "completed",
          video: { total: 2, completed: 2, failed: 0, bytes: 1 },
          retries: 0,
          startedAt: 1,
          updatedAt: Date.now() + 1000,
        },
      });
      await vi.waitFor(() => {
        expect(updates().flatMap((update) => update.removeRuleIds ?? []).length).toBeGreaterThan(0);
      });
    } finally {
      delete env.chromeMock.storage.local._data.namingRules;
    }
  });
});

describe("V0.6.0 会员许可证", () => {
  type LicenseResponse = {
    ok?: boolean;
    error?: string;
    code?: string;
    requiredTier?: string;
    tier?: string;
    state?: { key: string; tier: string; expiresAt: number | null; lastVerifiedAt: number } | null;
  };

  /** 伪造许可证后端；handler 返回 null 模拟网络失败。 */
  function stubLicenseApi(
    handler: (path: string, key: string) => { status: number; body: unknown } | null
  ) {
    const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const key = (JSON.parse(String(init?.body ?? "{}")) as { key?: string }).key ?? "";
      const result = handler(path, key);
      if (!result) throw new Error("network down");
      return { status: result.status, ok: result.status < 400, json: async () => result.body };
    });
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  }

  function successBody(tier: "member" | "premium", expiresAt: number | null = null) {
    return { ok: true, tier, expiresAt, serverTime: Date.now() };
  }

  function storedLicense() {
    return env.chromeMock.storage.local._data[LICENSE_STORAGE_KEY] as
      | { key: string; tier: string; expiresAt: number | null; lastVerifiedAt: number }
      | undefined;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("激活成功：trim 密钥、持久化、应用并发并广播", async () => {
    const fetcher = stubLicenseApi(() => ({ status: 200, body: successBody("premium") }));
    const response = (await send({
      type: "ACTIVATE_LICENSE",
      key: "  VD-AAAA-BBBB-CCCC-DDDD  ",
    })) as LicenseResponse;
    expect(response).toMatchObject({ ok: true, tier: "premium" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0][0])).toContain("/v1/activate");
    expect(JSON.parse(String((fetcher.mock.calls[0][1] as RequestInit).body))).toEqual({
      key: "VD-AAAA-BBBB-CCCC-DDDD",
    });
    expect(storedLicense()).toMatchObject({
      key: "VD-AAAA-BBBB-CCCC-DDDD",
      tier: "premium",
      expiresAt: null,
    });
    expect(getDefaultTaskQueue().cap("vod")).toBe(3);
    expect(env.sendMessage.mock.calls.some(([message]) =>
      (message as { type?: string })?.type === "LICENSE_STATE_CHANGED"
    )).toBe(true);
    expect((await send({ type: "GET_LICENSE_STATE" })) as LicenseResponse).toMatchObject({
      ok: true,
      tier: "premium",
    });
  });

  it.each([
    ["LICENSE_REVOKED", "密钥已被吊销"],
    ["LICENSE_EXPIRED", "密钥已到期"],
    ["LICENSE_NOT_FOUND", "密钥不存在"],
  ])("激活失败（%s）：不落盘，保持 free", async (code, error) => {
    stubLicenseApi(() => ({ status: 403, body: { ok: false, error, code } }));
    const response = (await send({
      type: "ACTIVATE_LICENSE",
      key: "VD-AAAA-BBBB-CCCC-DDDD",
    })) as LicenseResponse;
    expect(response).toMatchObject({ ok: false, error });
    expect(storedLicense()).toBeUndefined();
    expect(((await send({ type: "GET_LICENSE_STATE" })) as LicenseResponse).tier).toBe("free");
    expect(getDefaultTaskQueue().cap("vod")).toBe(1);
  });

  it("激活网络失败：友好报错且不落盘", async () => {
    stubLicenseApi(() => null);
    const response = (await send({
      type: "ACTIVATE_LICENSE",
      key: "VD-AAAA-BBBB-CCCC-DDDD",
    })) as LicenseResponse;
    expect(response?.ok).toBe(false);
    expect(response?.error).toContain("无法连接许可证服务器");
    expect(storedLicense()).toBeUndefined();
  });

  it("登出：清除持久化并把并发降回 free", async () => {
    await seedLicenseTier("premium");
    expect(getDefaultTaskQueue().cap("vod")).toBe(3);
    const response = (await send({ type: "DEACTIVATE_LICENSE" })) as LicenseResponse;
    expect(response).toMatchObject({ ok: true, tier: "free", state: null });
    expect(storedLicense()).toBeUndefined();
    expect(getDefaultTaskQueue().cap("vod")).toBe(1);
  });

  it("刷新：服务端判吊销则删除 state", async () => {
    await seedLicenseTier("member");
    stubLicenseApi(() => ({
      status: 403,
      body: { ok: false, error: "密钥已被吊销", code: "LICENSE_REVOKED" },
    }));
    const response = (await send({ type: "REFRESH_LICENSE" })) as LicenseResponse;
    expect(response).toMatchObject({ ok: false, tier: "free" });
    expect(storedLicense()).toBeUndefined();
    expect(getDefaultTaskQueue().cap("vod")).toBe(1);
  });

  it("刷新：网络失败不动 lastVerifiedAt，档位保留", async () => {
    await seedLicenseTier("member");
    const before = storedLicense()!.lastVerifiedAt;
    stubLicenseApi(() => null);
    const response = (await send({ type: "REFRESH_LICENSE" })) as LicenseResponse;
    expect(response?.ok).toBe(false);
    expect(response?.tier).toBe("member");
    expect(storedLicense()!.lastVerifiedAt).toBe(before);
  });

  it("懒复核：超 24h 触发 verify，判不存在则删除并降并发", async () => {
    await resetLicenseStateForTests();
    const stale = Date.now() - 25 * 60 * 60 * 1000;
    env.chromeMock.storage.local._data[LICENSE_STORAGE_KEY] = {
      key: "VD-AAAA-BBBB-CCCC-DDDD",
      tier: "member",
      expiresAt: null,
      lastVerifiedAt: stale,
    };
    const fetcher = stubLicenseApi((path) => {
      expect(path).toContain("/v1/verify");
      return { status: 404, body: { ok: false, error: "密钥不存在", code: "LICENSE_NOT_FOUND" } };
    });
    const response = (await send({ type: "GET_LICENSE_STATE" })) as LicenseResponse;
    // 门控决策只读缓存，不等网络
    expect(response?.tier).toBe("member");
    await vi.waitFor(() => expect(storedLicense()).toBeUndefined());
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getDefaultTaskQueue().cap("vod")).toBe(1);
  });

  it("懒复核：网络失败保留原 lastVerifiedAt", async () => {
    await resetLicenseStateForTests();
    const stale = Date.now() - 25 * 60 * 60 * 1000;
    env.chromeMock.storage.local._data[LICENSE_STORAGE_KEY] = {
      key: "VD-AAAA-BBBB-CCCC-DDDD",
      tier: "member",
      expiresAt: null,
      lastVerifiedAt: stale,
    };
    const fetcher = stubLicenseApi(() => null);
    await send({ type: "GET_LICENSE_STATE" });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(storedLicense()!.lastVerifiedAt).toBe(stale);
  });

  it("到期许可证离线也判 free：直播录制被拒", async () => {
    await resetLicenseStateForTests();
    env.chromeMock.storage.local._data[LICENSE_STORAGE_KEY] = {
      key: "VD-AAAA-BBBB-CCCC-DDDD",
      tier: "premium",
      expiresAt: Date.now() - 1000,
      lastVerifiedAt: Date.now(),
    };
    expect(((await send({ type: "GET_LICENSE_STATE" })) as LicenseResponse).tier).toBe("free");
    mockQueueOffscreen();
    const response = (await send({
      type: "START_LIVE_RECORDING",
      tabId: 41,
      url: `${BASE}/expired-live.m3u8`,
    })) as LicenseResponse;
    expect(response).toMatchObject({ ok: false, code: "LICENSE_REQUIRED", requiredTier: "member" });
  });

  it("free 直播录制被拒；member 放行；登出后 resume 也被拒", async () => {
    mockQueueOffscreen();
    const denied = (await send({
      type: "START_LIVE_RECORDING",
      tabId: 41,
      url: `${BASE}/gate-live.m3u8`,
    })) as LicenseResponse;
    expect(denied).toMatchObject({ ok: false, code: "LICENSE_REQUIRED", requiredTier: "member" });

    await seedLicenseTier("member");
    const started = (await send({
      type: "START_LIVE_RECORDING",
      tabId: 41,
      url: `${BASE}/gate-live.m3u8`,
    })) as { ok?: boolean; task?: { id: string } };
    expect(started?.ok).toBe(true);
    // 等派发完成（liveTasks 在派发后才写入），再验证登出后的 resume 门控
    await vi.waitFor(() => {
      expect(env.sendMessage.mock.calls.some(([message]) =>
        (message as { type?: string })?.type === "OFFSCREEN_START_LIVE"
      )).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    await send({ type: "DEACTIVATE_LICENSE" });
    const resumed = (await send({
      type: "RESUME_LIVE_RECORDING",
      taskId: started!.task!.id,
    })) as LicenseResponse;
    expect(resumed).toMatchObject({ ok: false, code: "LICENSE_REQUIRED", requiredTier: "member" });
  });

  it("free MP4 合并被拒，原格式放行", async () => {
    mockQueueOffscreen();
    await putTask(record("gate-mp4", { status: "completed" }));
    const denied = (await send({
      type: "MERGE_HLS_DOWNLOAD",
      taskId: "gate-mp4",
      outputFormat: "mp4",
    })) as LicenseResponse;
    expect(denied).toMatchObject({ ok: false, code: "LICENSE_REQUIRED", requiredTier: "member" });
    const allowed = (await send({
      type: "MERGE_HLS_DOWNLOAD",
      taskId: "gate-mp4",
      outputFormat: "original",
    })) as LicenseResponse;
    expect(allowed?.ok).toBe(true);
  });

  it("free 重试保存历史 mp4 任务被拒；已保存的不挡", async () => {
    mockQueueOffscreen();
    await putTask(record("gate-retry", {
      status: "completed",
      outputFormat: "mp4",
      export: { status: "failed", updatedAt: Date.now() },
    }));
    const denied = (await send({
      type: "EXPORT_HLS_DOWNLOAD",
      taskId: "gate-retry",
    })) as LicenseResponse;
    expect(denied).toMatchObject({ ok: false, code: "LICENSE_REQUIRED", requiredTier: "member" });

    await putTask(record("gate-saved", {
      status: "completed",
      outputFormat: "mp4",
      export: { status: "saved", updatedAt: Date.now() },
    }));
    const allowed = (await send({
      type: "EXPORT_HLS_DOWNLOAD",
      taskId: "gate-saved",
    })) as LicenseResponse;
    expect(allowed?.ok).toBe(true);
  });

  it("转封装预算按档位封顶", async () => {
    env.chromeMock.runtime.getContexts.mockResolvedValue([{ documentId: "fixture-offscreen" }]);
    env.chromeMock.storage.local._data.tsExportBudgetMiB = { segment: 128, input: 2048, output: 2048 };
    const budget = () =>
      new Promise((resolve) => {
        if (!listener()({ type: "GET_TS_EXPORT_BUDGET", documentId: "fixture-offscreen" }, offscreenSender, resolve)) {
          resolve(undefined);
        }
      });
    expect(await budget()).toEqual({
      ok: true,
      budget: { segment: 64, input: 512, output: 1024 },
    });
    await seedLicenseTier("member");
    expect(await budget()).toEqual({
      ok: true,
      budget: { segment: 64, input: 512, output: 1024 },
    });
    await seedLicenseTier("premium");
    expect(await budget()).toEqual({
      ok: true,
      budget: { segment: 128, input: 2048, output: 2048 },
    });
  });

  it("自动分卷仅 premium：member 派发时覆写 enabled:false", async () => {
    mockQueueOffscreen();
    env.chromeMock.storage.local._data.liveVolumeSettings = { enabled: true };
    await seedLicenseTier("member");
    await send({ type: "START_LIVE_RECORDING", tabId: 42, url: `${BASE}/vol-member.m3u8` });
    const memberDispatch = env.sendMessage.mock.calls
      .map(([message]) => message as { type?: string; sourceUrl?: string; volumeSettings?: { enabled: boolean } })
      .find((message) => message?.type === "OFFSCREEN_START_LIVE" && message.sourceUrl === `${BASE}/vol-member.m3u8`);
    expect(memberDispatch?.volumeSettings?.enabled).toBe(false);

    await seedLicenseTier("premium");
    await send({ type: "START_LIVE_RECORDING", tabId: 42, url: `${BASE}/vol-premium.m3u8` });
    const premiumDispatch = env.sendMessage.mock.calls
      .map(([message]) => message as { type?: string; sourceUrl?: string; volumeSettings?: { enabled: boolean } })
      .find((message) => message?.type === "OFFSCREEN_START_LIVE" && message.sourceUrl === `${BASE}/vol-premium.m3u8`);
    expect(premiumDispatch?.volumeSettings?.enabled).toBe(true);
  });
});

describe("CORE-1 跨标签页媒体快照", () => {
  const tabA = 930;
  const tabB = 931;

  function mediaFrame(
    frameId: number,
    documentId: string,
    url: string,
    parent?: chrome.webNavigation.GetAllFrameResultDetails
  ): chrome.webNavigation.GetAllFrameResultDetails {
    return {
      frameId,
      documentId,
      url,
      processId: 1,
      parentFrameId: parent?.frameId ?? -1,
      parentDocumentId: parent?.documentId,
      documentLifecycle: "active",
      errorOccurred: false,
      frameType: frameId === 0 ? "outermost_frame" : "sub_frame",
    };
  }

  const topA = mediaFrame(0, "doc-a-top", "https://a.test/watch");
  const childA = mediaFrame(3, "doc-a-child", "https://child.test/embed", topA);
  const topB = mediaFrame(0, "doc-b-top", "https://b.test/watch");

  function video(url: string): DetectedVideo {
    return {
      id: url,
      url,
      kind: "file",
      sources: ["performance"],
      sizeStatus: "unknown",
      detectedAt: 1,
      updatedAt: 2,
      pageTitle: "A 页面",
    };
  }

  function pushReport(
    tabId: number,
    frame: chrome.webNavigation.GetAllFrameResultDetails,
    videos: DetectedVideo[],
    pageTitle: string
  ): Promise<unknown> {
    return new Promise((resolve) => {
      const handled = listener()(
        {
          type: "VIDEOS_UPDATED",
          response: {
            type: "VIDEOS_FOUND",
            videos,
            pageUrl: frame.url,
            pageTitle,
            updatedAt: 100,
          },
        },
        {
          id: "test",
          tab: { id: tabId },
          frameId: frame.frameId,
          documentId: frame.documentId,
          documentLifecycle: "active",
        },
        resolve
      );
      if (!handled) resolve(undefined);
    });
  }

  beforeEach(async () => {
    env.frames.set(tabA, [topA, childA]);
    env.frames.set(tabB, [topB]);
    env.sendToDocument.mockResolvedValue(undefined);
    await pushReport(tabA, topA, [video("https://cdn.test/a-top.mp4")], "A 页面");
    await pushReport(tabA, childA, [video("https://cdn.test/a-child.mp4")], "child");
    await pushReport(tabB, topB, [video("https://cdn.test/b-top.mp4")], "B 页面");
  });

  afterEach(() => {
    env.tabRemoved[0](tabA);
    env.tabRemoved[0](tabB);
    env.frames.delete(tabA);
    env.frames.delete(tabB);
  });

  it("多标签页多帧计数与当前页查询一致", async () => {
    const snapshot = (await send({ type: "GET_ALL_TAB_MEDIA" })) as GetAllTabMediaResponse;
    expect(snapshot.ok).toBe(true);
    expect(snapshot.sessionStartedAt).toBeGreaterThan(0);

    const groupA = snapshot.tabs.find((tab) => tab.tabId === tabA);
    const groupB = snapshot.tabs.find((tab) => tab.tabId === tabB);
    expect(groupA).toMatchObject({ pageTitle: "A 页面", pageUrl: topA.url });
    expect(groupA?.videos).toHaveLength(2);
    expect(groupB?.videos).toHaveLength(1);

    const current = (await send({ type: "GET_TAB_MEDIA", tabId: tabA })) as {
      response: VideoQueryResponse | null;
    };
    expect(current.response?.videos).toHaveLength(groupA?.videos.length ?? -1);
  });

  it("查询只读：不写存储、不派发任务、不发起 Offscreen 消息", () => {
    const setSpy = vi.spyOn(env.chromeMock.storage.local, "set");
    const removeSpy = vi.spyOn(env.chromeMock.storage.local, "remove");
    const setCalls = setSpy.mock.calls.length;
    const removeCalls = removeSpy.mock.calls.length;
    const sendCalls = env.sendMessage.mock.calls.length;

    let snapshot: GetAllTabMediaResponse | undefined;
    listener()({ type: "GET_ALL_TAB_MEDIA" }, popupSender, (response) => {
      snapshot = response as GetAllTabMediaResponse;
    });

    expect(snapshot?.ok).toBe(true);
    expect(setSpy.mock.calls.length).toBe(setCalls);
    expect(removeSpy.mock.calls.length).toBe(removeCalls);
    expect(env.sendMessage.mock.calls.length).toBe(sendCalls);
  });

  it("关闭标签页后不再返回该组，会话标识保持稳定", async () => {
    const first = (await send({ type: "GET_ALL_TAB_MEDIA" })) as GetAllTabMediaResponse;
    expect(first.tabs.some((tab) => tab.tabId === tabA)).toBe(true);

    env.tabRemoved[0](tabA);
    const second = (await send({ type: "GET_ALL_TAB_MEDIA" })) as GetAllTabMediaResponse;
    expect(second.tabs.some((tab) => tab.tabId === tabA)).toBe(false);
    expect(second.tabs.some((tab) => tab.tabId === tabB)).toBe(true);
    expect(second.sessionStartedAt).toBe(first.sessionStartedAt);
  });
});

describe("CORE-2 批量下载编排", () => {
  interface BulkShape {
    ok?: boolean;
    error?: string;
    results: Array<{
      url: string;
      ok: boolean;
      taskId?: string;
      reused?: boolean;
      error?: string;
      code?: string;
    }>;
  }

  beforeEach(() => {
    resetDefaultTaskQueue({ vodConcurrency: 2, liveConcurrency: 2 });
  });

  afterEach(() => {
    resetDefaultTaskQueue();
  });

  it("5 条按 items 顺序逐条回执，点播池不超上限", async () => {
    const calls = mockQueueOffscreen();
    const items = Array.from({ length: 5 }, (_, index) => ({
      url: `${BASE}/bulk-a-${index}.m3u8`,
      kind: "hls",
      filenameStem: `bulk-a-${index}`,
    }));

    const response = (await send({
      type: "BULK_DOWNLOAD",
      tabId: 50,
      items,
    })) as BulkShape;

    expect(response.ok).toBe(true);
    expect(response.results.map((result) => result.url)).toEqual(
      items.map((item) => item.url)
    );
    expect(response.results.every((result) => result.ok)).toBe(true);

    const ids = response.results.map((result) => result.taskId!);
    expect(new Set(ids).size).toBe(5);

    const queue = getDefaultTaskQueue();
    expect(queue.size("vod")).toEqual({ running: 2, waiting: 3, cap: 2 });
    expect(queue.isWaiting(ids[4])).toBe(true);

    const started = calls
      .filter((call) => call.type === "OFFSCREEN_START_TASK")
      .map((call) => call.taskId);
    expect(started).toEqual(ids.slice(0, 2));

    const listed = await getDownloadTasks(50);
    expect(listed).toHaveLength(5);
  });

  it("同批重复项与已有活动任务复用同一 taskId，不产生重复任务", async () => {
    mockQueueOffscreen();
    const item = {
      url: `${BASE}/bulk-dup.m3u8`,
      kind: "hls",
      filenameStem: "dup",
    };

    const first = (await send({
      type: "BULK_DOWNLOAD",
      tabId: 51,
      items: [item, { ...item }],
    })) as BulkShape;
    expect(first.results[0]).toMatchObject({ ok: true });
    expect(first.results[0].reused).toBeUndefined();
    const taskId = first.results[0].taskId;
    expect(first.results[1]).toMatchObject({ ok: true, taskId, reused: true });

    const second = (await send({
      type: "BULK_DOWNLOAD",
      tabId: 51,
      items: [item],
    })) as BulkShape;
    expect(second.results[0]).toMatchObject({ ok: true, taskId, reused: true });

    expect(await getDownloadTasks(51)).toHaveLength(1);
  });

  it("filenameStemIsSuggested 决定规则是否改名，手动名只应用目录", async () => {
    mockQueueOffscreen();
    env.chromeMock.storage.local._data.namingRules = [
      { hostname: "cdn.test", source: "url", folder: "规则目录" },
    ];
    try {
      await send({
        type: "BULK_DOWNLOAD",
        tabId: 56,
        items: [
          {
            url: `${BASE}/suggested-name.m3u8`,
            kind: "hls",
            filenameStem: "建议名",
            filenameStemIsSuggested: true,
          },
          {
            url: `${BASE}/manual-name.m3u8`,
            kind: "hls",
            filenameStem: "手动名",
            filenameStemIsSuggested: false,
          },
        ],
      });

      const listed = await getDownloadTasks(56);
      expect(
        listed.find((task) => task.sourceUrl === `${BASE}/suggested-name.m3u8`)
      ).toMatchObject({ filenameStem: "suggested-name", downloadFolder: "规则目录" });
      expect(
        listed.find((task) => task.sourceUrl === `${BASE}/manual-name.m3u8`)
      ).toMatchObject({ filenameStem: "手动名", downloadFolder: "规则目录" });

      // 规则产出为空时，建议名兜底。
      env.chromeMock.storage.local._data.namingRules = [
        { hostname: "cdn.test", source: "template", template: "", folder: "规则目录" },
      ];
      await send({
        type: "BULK_DOWNLOAD",
        tabId: 56,
        items: [
          {
            url: `${BASE}/empty-rule.m3u8`,
            kind: "hls",
            filenameStem: "建议兜底",
            filenameStemIsSuggested: true,
          },
        ],
      });
      const after = await getDownloadTasks(56);
      expect(
        after.find((task) => task.sourceUrl === `${BASE}/empty-rule.m3u8`)
      ).toMatchObject({ filenameStem: "建议兜底", downloadFolder: "规则目录" });
    } finally {
      delete env.chromeMock.storage.local._data.namingRules;
    }
  });

  it("单条非法或类型不支持只影响该条，已入队任务不回滚", async () => {
    mockQueueOffscreen();

    const response = (await send({
      type: "BULK_DOWNLOAD",
      tabId: 52,
      items: [
        { url: "not-a-url", kind: "hls", filenameStem: "bad" },
        { url: `${BASE}/bulk-ok.m3u8`, kind: "hls", filenameStem: "ok" },
        { url: `${BASE}/bulk-bogus.m3u8`, kind: "bogus", filenameStem: "bogus" },
      ],
    })) as BulkShape;

    expect(response.results[0]).toMatchObject({
      ok: false,
      error: "无效的下载地址",
    });
    expect(response.results[1]).toMatchObject({ ok: true });
    expect(response.results[2]).toMatchObject({
      ok: false,
      error: "不支持的下载类型",
    });

    const listed = await getDownloadTasks(52);
    expect(listed).toHaveLength(1);
    expect(listed[0].sourceUrl).toBe(`${BASE}/bulk-ok.m3u8`);
  });

  it("拒绝无效的整体请求", async () => {
    const response = (await send({
      type: "BULK_DOWNLOAD",
      tabId: -1,
      items: [],
    })) as BulkShape;
    expect(response).toMatchObject({ ok: false });
  });

  it("非会员的直播条目返回 LICENSE_REQUIRED，同批其他条目照常入队", async () => {
    const calls = mockQueueOffscreen();

    const response = (await send({
      type: "BULK_DOWNLOAD",
      tabId: 54,
      items: [
        { url: `${BASE}/bulk-live-gate.m3u8`, kind: "live", filenameStem: "live" },
        { url: `${BASE}/bulk-vod-next.m3u8`, kind: "hls", filenameStem: "vod" },
      ],
    })) as BulkShape;

    expect(response.results[0]).toMatchObject({
      ok: false,
      code: "LICENSE_REQUIRED",
    });
    expect(response.results[0].error).toContain("会员");
    expect(response.results[1]).toMatchObject({ ok: true });

    expect(
      calls.some(
        (call) =>
          call.type === "OFFSCREEN_START_LIVE" &&
          call.sourceUrl === `${BASE}/bulk-live-gate.m3u8`
      )
    ).toBe(false);
    expect(getDefaultTaskQueue().size("live").running).toBe(0);
    expect(await getDownloadTasks(54)).toHaveLength(1);
  });

  it("直播条目占直播池（上限 2）、不占点播槽，audioOnly 被忽略", async () => {
    const calls = mockQueueOffscreen();
    await seedLicenseTier("member");

    const response = (await send({
      type: "BULK_DOWNLOAD",
      tabId: 55,
      items: [
        { url: `${BASE}/bulk-live-a.m3u8`, kind: "live", filenameStem: "la", audioOnly: true },
        { url: `${BASE}/bulk-live-b.m3u8`, kind: "live", filenameStem: "lb" },
        { url: `${BASE}/bulk-live-c.m3u8`, kind: "live", filenameStem: "lc" },
        { url: `${BASE}/bulk-vod-a.m3u8`, kind: "hls", filenameStem: "va" },
      ],
    })) as BulkShape;

    expect(response.results.every((result) => result.ok)).toBe(true);
    const liveIds = response.results.slice(0, 3).map((result) => result.taskId!);

    const queue = getDefaultTaskQueue();
    expect(queue.size("live")).toEqual({ running: 2, waiting: 1, cap: 2 });
    expect(queue.size("vod")).toEqual({ running: 1, waiting: 0, cap: 2 });
    expect(queue.isWaiting(liveIds[2])).toBe(true);

    expect(
      calls
        .filter((call) => call.type === "OFFSCREEN_START_LIVE")
        .map((call) => call.sourceUrl)
    ).toEqual([`${BASE}/bulk-live-a.m3u8`, `${BASE}/bulk-live-b.m3u8`]);

    const liveStart = env.sendMessage.mock.calls
      .map(([message]) => message as Record<string, unknown>)
      .find((message) => message?.type === "OFFSCREEN_START_LIVE");
    expect(liveStart).toBeTruthy();
    expect(liveStart).not.toHaveProperty("audioOnly");
  });

  it("重复提交直播条目复用已有活动任务", async () => {
    const calls = mockQueueOffscreen();
    await seedLicenseTier("member");
    const item = {
      url: `${BASE}/bulk-live-dup.m3u8`,
      kind: "live",
      filenameStem: "ld",
    };

    const first = (await send({
      type: "BULK_DOWNLOAD",
      tabId: 56,
      items: [item],
    })) as BulkShape;
    const second = (await send({
      type: "BULK_DOWNLOAD",
      tabId: 56,
      items: [item],
    })) as BulkShape;

    expect(second.results[0]).toMatchObject({
      ok: true,
      taskId: first.results[0].taskId,
    });
    expect(
      calls.filter(
        (call) =>
          call.type === "OFFSCREEN_START_LIVE" &&
          call.sourceUrl === item.url
      )
    ).toHaveLength(1);
  });
});

describe("CORE-5 并发设置生效", () => {
  async function changeVodConcurrency(value: unknown): Promise<void> {
    const changes = {
      [VOD_CONCURRENCY_STORAGE_KEY]: { newValue: value },
    } as Record<string, chrome.storage.StorageChange>;
    if (value === undefined) {
      delete env.chromeMock.storage.local._data[VOD_CONCURRENCY_STORAGE_KEY];
    } else {
      env.chromeMock.storage.local._data[VOD_CONCURRENCY_STORAGE_KEY] = value;
    }
    for (const listenerFn of env.storageChanged) listenerFn(changes, "local");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  afterEach(async () => {
    delete env.chromeMock.storage.local._data[VOD_CONCURRENCY_STORAGE_KEY];
    await resetLicenseStateForTests();
  });

  it("未设置随档位上限，显式设置只夹紧，删除键恢复默认，直播池保持 2", async () => {
    delete env.chromeMock.storage.local._data[VOD_CONCURRENCY_STORAGE_KEY];
    await resetLicenseStateForTests();
    await send({ type: "GET_LICENSE_STATE" });
    expect(getDefaultTaskQueue().cap("vod")).toBe(1);

    delete env.chromeMock.storage.local._data[VOD_CONCURRENCY_STORAGE_KEY];
    await seedLicenseTier("member");
    expect(getDefaultTaskQueue().cap("vod")).toBe(2);

    delete env.chromeMock.storage.local._data[VOD_CONCURRENCY_STORAGE_KEY];
    await seedLicenseTier("premium");
    expect(getDefaultTaskQueue().cap("vod")).toBe(3);
    expect(getDefaultTaskQueue().cap("live")).toBe(2);

    await changeVodConcurrency(1);
    expect(getDefaultTaskQueue().cap("vod")).toBe(1);
    await changeVodConcurrency(9);
    expect(getDefaultTaskQueue().cap("vod")).toBe(3);

    // 恢复默认 = 删除该键，回到随档位上限。
    await changeVodConcurrency(undefined);
    expect(getDefaultTaskQueue().cap("vod")).toBe(3);
    expect(env.chromeMock.storage.local._data).not.toHaveProperty(
      VOD_CONCURRENCY_STORAGE_KEY
    );
  });

  it("调整不打断在途任务，也不改变等待顺序", async () => {
    mockQueueOffscreen();
    await seedLicenseTier("member");
    await changeVodConcurrency(2);

    const items = Array.from({ length: 4 }, (_, index) => ({
      url: `${BASE}/bulk-conc-${index}.m3u8`,
      kind: "hls",
      filenameStem: `conc-${index}`,
    }));
    const response = (await send({
      type: "BULK_DOWNLOAD",
      tabId: 53,
      items,
    })) as { results: Array<{ ok: boolean; taskId?: string }> };
    const ids = response.results.map((result) => result.taskId!);

    const queue = getDefaultTaskQueue();
    const runningBefore = queue.running("vod").slice().sort();
    const waitingBefore = queue.waiting("vod").map((item) => item.id);
    expect(runningBefore).toHaveLength(2);

    await changeVodConcurrency(1);
    expect(getDefaultTaskQueue().cap("vod")).toBe(1);
    expect(getDefaultTaskQueue().running("vod").slice().sort()).toEqual(runningBefore);
    expect(getDefaultTaskQueue().waiting("vod").map((item) => item.id)).toEqual(
      waitingBefore
    );

    // 档位降级同样只收紧新准入，不打断已运行任务。
    await resetLicenseStateForTests();
    await send({ type: "GET_LICENSE_STATE" });
    expect(getDefaultTaskQueue().cap("vod")).toBe(1);
    expect(getDefaultTaskQueue().running("vod").slice().sort()).toEqual(runningBefore);
    expect(ids[0]).toBeTruthy();
  });
});
