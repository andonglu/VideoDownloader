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

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void
) => boolean | void;

const env = vi.hoisted(() => {
  const listeners: MessageListener[] = [];
  const tabRemoved: ((tabId: number) => void)[] = [];

  const sendMessage = vi.fn(
    async (_message?: unknown): Promise<unknown> => undefined
  );

  const chromeMock = {
    runtime: {
      sendMessage,
      onMessage: {
        addListener: (listener: MessageListener) => {
          listeners.push(listener);
        },
      },
      getURL: (path: string) =>
        `chrome-extension://test/${path}`,
      getContexts: vi.fn(async () => []),
      ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
    },
    tabs: {
      onRemoved: {
        addListener: (listener: (tabId: number) => void) => {
          tabRemoved.push(listener);
        },
      },
    },
    downloads: {
      onChanged: { addListener: () => {}, removeListener: () => {} },
      download: vi.fn(async () => 1),
    },
    offscreen: {
      Reason: { BLOBS: "BLOBS" },
      createDocument: vi.fn(async () => {}),
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome =
    chromeMock;

  return { listeners, tabRemoved, sendMessage };
});

// 导入 Background 以注册消息监听器并触发启动时的任务恢复
import "./background";
import {
  closeHlsStorage,
  putTask,
  saveSegments,
} from "./services/hlsStorage";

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

/** 向 Background 发送消息并等待其 sendResponse */
function send(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    const handled = listener()(message, {}, (response) =>
      resolve(response)
    );

    if (!handled) resolve(undefined);
  });
}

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

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // 先跑一次查询，确保启动时的恢复已结束，避免与用例数据竞态
  await getDownloadTasks(3);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeHlsStorage();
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
    env.tabRemoved.forEach((listener) => listener(7));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const types = env.sendMessage.mock.calls.map(
      ([message]) => (message as { type?: string })?.type
    );

    // 关闭标签页不等于取消下载：不能清空持久化任务，只让在途任务转入暂停
    expect(types).not.toContain("OFFSCREEN_CANCEL_TASK");
    expect(types).toContain("OFFSCREEN_PAUSE_TASK");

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
  env.sendMessage.mockImplementation(async (message?: unknown) => {
    const type = (message as { type?: string } | undefined)?.type;

    if (type === "OFFSCREEN_PING") return { ok: true };
    if (type === "OFFSCREEN_GET_LIVE_TASKS") {
      return { tasks: options.live ?? [] };
    }
    if (type === "OFFSCREEN_GET_DASH_TASKS") {
      return { tasks: options.dash ?? [] };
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
    const emptyish = await getAllUnifiedTasks({ kinds: ["dash"] });
    expect(emptyish).toEqual([]);
  });
});
