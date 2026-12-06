/**
 * V0.2.5-D2 跨运行环境任务恢复：Offscreen 集成测试。
 *
 * 直接驱动 Offscreen 的真实恢复入口（restoreTasks / resumeTask /
 * mergeTask / exportTask），IndexedDB 使用真实的 hlsStorage（only
 * fake-indexeddb 提供底层实现），只 mock chrome.runtime 与全局 fetch。
 *
 * 覆盖：
 * - D2-1 Offscreen 重建后读取已有分片并校正进度；
 * - D2-4 未完成任务继续下载时跳过已保存分片；
 * - D2-5 已完成任务直接合并，不重新下载；
 * - D2-7 恢复逻辑重复执行不会产生重复任务；
 * - D2-10 导出失败后重试导出不会重复下载分片。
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
  StoredHlsSegmentType,
  StoredTrackPlan,
} from "./types/download";
import type { LiveRecordingTask } from "./types/live";

interface SentMessage {
  type?: string;
  task?: HlsDownloadTask | LiveRecordingTask;
}

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void
) => boolean | void;

/** chrome 替身；必须在导入 offscreen 之前就位 */
const env = vi.hoisted(() => {
  const listeners: MessageListener[] = [];
  const sent: SentMessage[] = [];
  const readyEvents: Array<{ message: unknown; listenerCount: number }> = [];

  const sendMessage = vi.fn(async (message: unknown): Promise<unknown> => {
    sent.push(message as SentMessage);
    if ((message as SentMessage).type === "OFFSCREEN_RUNTIME_READY") {
      readyEvents.push({ message, listenerCount: listeners.length });
      // Background 在 READY 响应中下发本文档令牌
      return { ok: true, documentId: "offscreen-recovery-fixture" };
    }
    if ((message as SentMessage).type === "EXPORT_MERGED_BLOB") {
      return { ok: false, error: "原生保存失败" };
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
  };

  (globalThis as unknown as { chrome: unknown }).chrome =
    chromeMock;

  return { listeners, sent, sendMessage, readyEvents };
});

// 导入 Offscreen 以注册消息监听器（使用真实 hlsStorage）
import "./offscreen";
import {
  closeHlsStorage,
  getTask,
  putLiveTask,
  putTask,
  saveSegments,
} from "./services/hlsStorage";
import { queuedLiveStorageTask } from "./services/queuedTaskRecords";

const BASE = "https://cdn.test";
const SEGMENT_BYTES = 64;

/** 以 TS 同步字节 0x47 开头的分片内容，便于合并 / 导出校验通过 */
function tsBytes(size: number) {
  const bytes = new Uint8Array(size).fill(0x99);
  bytes[0] = 0x47;
  return bytes;
}

let fetched: string[] = [];

function installFetch(): void {
  (globalThis as unknown as { fetch: unknown }).fetch = vi.fn(
    async (input: unknown): Promise<Response> => {
      fetched.push(String(input));
      return new Response(new Blob([tsBytes(SEGMENT_BYTES)]), {
        status: 200,
      });
    }
  );
}

function plan(uris: string[]): StoredTrackPlan {
  return { segments: uris.map((uri) => ({ uri })) };
}

function record(
  taskId: string,
  patch: Partial<HlsStorageTask> = {}
): HlsStorageTask {
  return {
    taskId,
    tabId: 5,
    sourceUrl: `${BASE}/video.m3u8`,
    variantUri: null,
    playlistUrl: `${BASE}/video.m3u8`,
    status: "downloading",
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

function listener(): MessageListener {
  expect(env.listeners.length).toBeGreaterThan(0);
  return env.listeners[0];
}

/** 向 Offscreen 发送消息并等待其 sendResponse（异步处理时也会等待） */
function send(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    const handled = listener()(message, {}, (response) =>
      resolve(response)
    );

    if (!handled) resolve(undefined);
  });
}

function restoreHls(): Promise<unknown> {
  return send({ type: "OFFSCREEN_RESUME_TASK", taskId: "missing-recovery-fixture" });
}

function syncTasks() {
  const response = vi.fn();
  expect(listener()({ type: "OFFSCREEN_SYNC_TASKS" }, {}, response)).toBe(false);
  expect(response).toHaveBeenCalledTimes(1);
  return response.mock.calls[0][0] as { ok: true; hls: HlsDownloadTask[] };
}

function broadcasts(taskId: string): HlsDownloadTask[] {
  return env.sent
    .filter(
      (message) =>
        message.type === "HLS_DOWNLOAD_UPDATED" &&
        message.task?.id === taskId
    )
    .map((message) => message.task as HlsDownloadTask);
}

const TERMINAL = ["completed", "failed", "canceled"];

async function waitForTerminal(
  taskId: string,
  fromIndex = 0,
  timeoutMs = 4_000
): Promise<HlsDownloadTask> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const updates = broadcasts(taskId);

    for (let i = fromIndex; i < updates.length; i++) {
      if (TERMINAL.includes(updates[i].status)) {
        return updates[i];
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  throw new Error(
    `任务 ${taskId} 未在 ${timeoutMs} ms 内进入终态`
  );
}

/** 等待若干宏任务，让 Offscreen 内部的异步收尾（如导出）执行完毕 */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}


/** 让 Background 对账消息返回指定结论，用完恢复默认实现 */
async function withReconcile<T>(
  response: unknown,
  fn: () => Promise<T>
): Promise<T> {
  env.sendMessage.mockImplementation(async (message: unknown) => {
    env.sent.push(message as SentMessage);
    if ((message as { type?: string }).type === "RECONCILE_MERGED_EXPORT") {
      return response;
    }
    return undefined;
  });
  try {
    return await fn();
  } finally {
    env.sendMessage.mockImplementation(async (message: unknown) => {
      env.sent.push(message as SentMessage);
      return undefined;
    });
  }
}

/** 合并入口在自动导出成功后才返回 ok；这两个用例只关心合并本身 */
async function withSuccessfulExport<T>(fn: () => Promise<T>): Promise<T> {
  env.sendMessage.mockImplementation(async (message: unknown) => {
    env.sent.push(message as SentMessage);
    if ((message as { type?: string }).type === "EXPORT_MERGED_BLOB") {
      return { ok: true };
    }
    return undefined;
  });
  try {
    return await fn();
  } finally {
    env.sendMessage.mockImplementation(async (message: unknown) => {
      env.sent.push(message as SentMessage);
      return undefined;
    });
  }
}

beforeEach(async () => {
  env.sent.length = 0;
  fetched = [];
  env.sendMessage.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});

  installFetch();

  // 清掉可能仍在途的首次恢复，避免与用例写入的数据竞态
  await restoreHls();
  env.sent.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeHlsStorage();
});

describe("V0.2.5-D2 跨运行环境恢复（Offscreen）", () => {
  it("监听器注册后只发送一次单向就绪通知", () => {
    syncTasks();
    expect(env.readyEvents).toEqual([{
      message: { type: "OFFSCREEN_RUNTIME_READY" }, listenerCount: 1,
    }]);
  });

  it("快照不触发持久化恢复，也不发送事件", async () => {
    const taskId = "d2-sync-memory-only";
    await putTask(record(taskId, { status: "downloading", plan: plan([`${BASE}/s0.ts`]) }));
    expect(syncTasks().hls.some((task) => task.id === taskId)).toBe(false);
    expect(env.sent).toEqual([]);
    await restoreHls();
    expect(syncTasks().hls.find((task) => task.id === taskId)?.status).toBe("paused");
  });
  it("D2-1 Offscreen 重建后读取已有分片并校正进度", async () => {
    const taskId = "d2-1";

    await putTask(
      record(taskId, {
        status: "downloading",
        totalSegments: 3,
        completedSegments: 3,
        totalBytes: 9_999,
        plan: plan(["s0.ts", "s1.ts", "s2.ts"]),
      })
    );

    await saveSegments([
      segment(taskId, "media", 0, `${BASE}/s0.ts`, 10),
      segment(taskId, "media", 1, `${BASE}/s1.ts`, 20),
    ]);

    await restoreHls();

    const last = broadcasts(taskId).at(-1);

    expect(last).toBeDefined();
    // 「下载中」在重建后转为可续传的「已暂停」
    expect(last?.status).toBe("paused");
    // 以实际落库的分片为准，而非摘要
    expect(last?.total).toBe(3);
    expect(last?.completed).toBe(2);
    expect(last?.bytes).toBe(30);
  });

  it("D2-1 / D2-5 控制消息先于恢复完成到达时仍能作用到恢复出的任务", async () => {
    const taskId = "d2-race";

    await putTask(
      record(taskId, {
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        totalBytes: SEGMENT_BYTES,
        plan: plan([`${BASE}/s0.ts`]),
      })
    );

    await saveSegments([
      segment(taskId, "media", 0, `${BASE}/s0.ts`),
    ]);

    // 不等待恢复结束就发起合并：模拟 Offscreen 文档刚创建、恢复尚未
    // 完成时控制消息已经到达。若控制入口不等待恢复，会把已落库的
    // 任务误判为「任务不存在」。
    void restoreHls();

    const response = (await withSuccessfulExport(() =>
      send({
        type: "OFFSCREEN_MERGE_TASK",
        taskId,
      })
    )) as { ok?: boolean } | undefined;

    expect(response?.ok).toBe(true);
    expect(fetched).toHaveLength(0);
  });

  it("D2-4 未完成任务继续下载时跳过已保存分片", async () => {
    const taskId = "d2-4";

    await putTask(
      record(taskId, {
        status: "downloading",
        totalSegments: 3,
        plan: plan([
          `${BASE}/s0.ts`,
          `${BASE}/s1.ts`,
          `${BASE}/s2.ts`,
        ]),
      })
    );

    await saveSegments([
      segment(taskId, "media", 0, `${BASE}/s0.ts`),
      segment(taskId, "media", 1, `${BASE}/s1.ts`),
    ]);

    await restoreHls();

    const before = broadcasts(taskId).length;

    await send({ type: "OFFSCREEN_RESUME_TASK", taskId });

    const task = await waitForTerminal(taskId, before);

    expect(task.status).toBe("completed");

    // 只重新下载缺失的分片
    expect(fetched).toEqual([`${BASE}/s2.ts`]);
  });

  it("D2-5 已完成任务直接合并，不重新下载", async () => {
    const taskId = "d2-5";

    await putTask(
      record(taskId, {
        status: "completed",
        totalSegments: 2,
        completedSegments: 2,
        totalBytes: SEGMENT_BYTES * 2,
        plan: plan([`${BASE}/s0.ts`, `${BASE}/s1.ts`]),
      })
    );

    await saveSegments([
      segment(taskId, "media", 0, `${BASE}/s0.ts`),
      segment(taskId, "media", 1, `${BASE}/s1.ts`),
    ]);

    await restoreHls();

    const response = (await withSuccessfulExport(() =>
      send({
        type: "OFFSCREEN_MERGE_TASK",
        taskId,
      })
    )) as { ok?: boolean } | undefined;

    await flush();

    expect(response?.ok).toBe(true);

    // 合并只读 IndexedDB，不产生任何分片请求
    expect(fetched).toHaveLength(0);

    const last = broadcasts(taskId).at(-1);
    expect(last?.merge?.status).toBe("merged");
    expect(last?.merge?.segmentCount).toBe(2);
  });

  it("D2-7 恢复逻辑重复执行不会产生重复任务", async () => {
    await putTask(
      record("d2-7-a", {
        status: "paused",
        totalSegments: 1,
        plan: plan([`${BASE}/a0.ts`]),
      })
    );
    await putTask(
      record("d2-7-b", {
        status: "paused",
        totalSegments: 1,
        plan: plan([`${BASE}/b0.ts`]),
      })
    );

    await saveSegments([
      segment("d2-7-a", "media", 0, `${BASE}/a0.ts`),
      segment("d2-7-b", "media", 0, `${BASE}/b0.ts`),
    ]);

    const recoveredCount = () =>
      env.sent.filter(
        (m) =>
          m.task?.id === "d2-7-a" || m.task?.id === "d2-7-b"
      ).length;

    await restoreHls();
    expect(recoveredCount()).toBe(2);

    await restoreHls();
    expect(recoveredCount()).toBe(2);

    const snapshot = syncTasks();
    expect(snapshot.ok).toBe(true);
    expect(snapshot.hls.filter((task) => task.id.startsWith("d2-7-")).map((task) => task.id).sort())
      .toEqual(["d2-7-a", "d2-7-b"]);
    expect(recoveredCount()).toBe(2);
  });

  it("D2-10 导出失败后重试导出不会重复下载分片", async () => {
    const taskId = "d2-10";

    await putTask(
      record(taskId, {
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        totalBytes: SEGMENT_BYTES,
        plan: plan([`${BASE}/s0.ts`]),
      })
    );

    await saveSegments([
      segment(taskId, "media", 0, `${BASE}/s0.ts`),
    ]);

    await restoreHls();

    // 第一次导出：Background 返回失败
    await send({ type: "OFFSCREEN_EXPORT_TASK", taskId });
    await flush();

    const first = broadcasts(taskId).at(-1);
    expect(first?.export?.status).toBe("failed");

    const countBeforeRetry = fetched.length;

    // 重试导出：产物已合并，直接从 IndexedDB 复用，不重新下载分片
    await send({ type: "OFFSCREEN_EXPORT_TASK", taskId });
    await flush();

    expect(fetched.length).toBe(countBeforeRetry);
    expect(fetched).toHaveLength(0);

    const second = broadcasts(taskId).at(-1);
    expect(second?.export?.status).toBe("failed");
  });
});

describe("V0.3.4 导出恢复对账（Offscreen）", () => {
  // 模拟落库后、文档销毁前，Background 收到的「保存中」任务级时间戳。
  const publishedSavingAt = 3_200;

  function expectFreshBroadcastWithoutExport(task: SentMessage["task"]) {
    expect(task?.updatedAt).toBeGreaterThan(publishedSavingAt);
    expect(env.sent.some((message) => message.type === "EXPORT_MERGED_BLOB")).toBe(false);
  }

  /** 造一条「已合并、保存已发起但结果未确认」的持久化记录 */
  async function seedPendingExport(
    taskId: string,
    patch: Partial<HlsStorageTask> = {}
  ): Promise<void> {
    await putTask(
      record(taskId, {
        status: "completed",
        totalSegments: 1,
        completedSegments: 1,
        totalBytes: SEGMENT_BYTES,
        plan: plan([`${BASE}/s0.ts`]),
        merge: { status: "merged", updatedAt: 2_000 },
        export: {
          status: "saving",
          filename: "VideoDownloader/a.mp4",
          startedAt: 3_000,
          updatedAt: 3_000,
        },
        audioExport: {
          status: "saving",
          filename: "VideoDownloader/a.m4a",
          startedAt: 3_100,
          updatedAt: 3_100,
        },
        ...patch,
      })
    );

    await saveSegments([segment(taskId, "media", 0, `${BASE}/s0.ts`)]);
  }

  function reconcileMessages() {
    return env.sent.filter(
      (message) => message.type === "RECONCILE_MERGED_EXPORT"
    ) as unknown as Array<{
      filename?: string;
      startedAt?: number;
      chromeDownloadId?: number;
    }>;
  }

  it("原生下载已完成时恢复为已保存，不误判失败", async () => {
    const taskId = "v034-reconcile-saved";
    await seedPendingExport(taskId, {
      export: {
        status: "saving", filename: "VideoDownloader/a.mp4", chromeDownloadId: 41,
        startedAt: 3_000, updatedAt: 3_000,
      },
    });

    // 视频有可信 ID；旧音轨即使收到同名记录的信息也不能用于定位。
    await withReconcile({ status: "saved", chromeDownloadId: 41, actualFilename: "a (1).mp4" }, restoreHls);

    const last = broadcasts(taskId).at(-1);
    const expected = { status: "saved", filename: "VideoDownloader/a.mp4", chromeDownloadId: 41, actualFilename: "a (1).mp4" };
    expect(last?.export).toMatchObject(expected);
    expect((await getTask(taskId))?.export).toMatchObject(expected);
    expect(last?.export?.error).toBeUndefined();
    expect(last?.audioExport?.status).toBe("saved");
    expect(last?.audioExport?.chromeDownloadId).toBeUndefined();
    expect(last?.audioExport?.actualFilename).toBeUndefined();
    expectFreshBroadcastWithoutExport(last);

    const queries = reconcileMessages();
    expect(queries.map((item) => item.filename).sort()).toEqual([
      "VideoDownloader/a.m4a",
      "VideoDownloader/a.mp4",
    ]);
    // 查询时间窗使用发起保存的时间，而不是恢复时间
    expect(queries.find((item) => item.filename?.endsWith(".mp4"))).toMatchObject({
      startedAt: 3_000, chromeDownloadId: 41,
    });
  });

  it("丢失回执时发出持久化 Blob URL，采用原生 ID 和实际去重名称但不再派发", async () => {
    const taskId = "reconcile-attempt-url";
    const attemptUrl = "blob:chrome-extension://test-extension/current";
    const filename = "VideoDownloader/视频标题.ts";
    await seedPendingExport(taskId, {
      filenameStem: "视频标题",
      export: { status: "saving", filename, attemptUrl, startedAt: 3_000, updatedAt: 3_000 },
      audioExport: undefined,
    });
    await withReconcile({ status: "saved", chromeDownloadId: 43, actualFilename: "视频标题 (2).ts" }, restoreHls);

    expect(reconcileMessages()).toMatchObject([{ filename, attemptUrl, startedAt: 3_000 }]);
    const expected = { status: "saved", filename, attemptUrl, actualFilename: "视频标题 (2).ts", chromeDownloadId: 43 };
    expect(await getTask(taskId)).toMatchObject({ filenameStem: "视频标题", export: expected });
    const last = broadcasts(taskId).at(-1);
    expect(last).toMatchObject({ filenameStem: "视频标题", export: expected });
    expectFreshBroadcastWithoutExport(last);
  });

  it("新尝试不能使用未附原生 ID 的按名结果", async () => {
    const taskId = "reconcile-attempt-legacy-response";
    const attemptUrl = "blob:chrome-extension://test-extension/current";
    await seedPendingExport(taskId, {
      export: { status: "saving", filename: "VideoDownloader/同名.ts", attemptUrl, updatedAt: 3_000 },
      audioExport: undefined,
    });
    await withReconcile({ status: "saved" }, restoreHls);

    const last = broadcasts(taskId).at(-1);
    expect(last?.export).toMatchObject({ status: "unknown", attemptUrl });
    expectFreshBroadcastWithoutExport(last);
  });

  it("保存中的独立音轨用自己的下载 ID 恢复，不改已保存的视频回执", async () => {
    const taskId = "v034-reconcile-audio-receipt";
    const video = { status: "saved" as const, filename: "VideoDownloader/a.mp4", actualFilename: "a (1).mp4", chromeDownloadId: 41, updatedAt: 3_000 };
    await seedPendingExport(taskId, {
      export: video,
      audioExport: {
        status: "saving", filename: "VideoDownloader/a.m4a", chromeDownloadId: 42,
        startedAt: 3_100, updatedAt: 3_100,
      },
    });
    await withReconcile({ status: "saved", chromeDownloadId: 42, actualFilename: "a (2).m4a" }, restoreHls);

    const saved = await getTask(taskId);
    expect(saved?.export).toEqual(video);
    expect(saved?.audioExport).toMatchObject({ status: "saved", filename: "VideoDownloader/a.m4a", actualFilename: "a (2).m4a", chromeDownloadId: 42 });
    expect(reconcileMessages()).toMatchObject([{ chromeDownloadId: 42 }]);
  });

  it("原生下载仍在进行时保持待确认", async () => {
    const taskId = "v034-reconcile-pending";
    await seedPendingExport(taskId);

    await withReconcile({ status: "pending" }, restoreHls);

    const last = broadcasts(taskId).at(-1);
    expect(last?.export?.status).toBe("unknown");
    expect(last?.audioExport?.status).toBe("unknown");
    expectFreshBroadcastWithoutExport(last);
  });

  it.each([
    { status: "saved", expected: "saved" },
    { status: "pending", expected: "unknown" },
  ])("直播冷恢复发布更新的保存状态（原生对账：$status）", async ({ status, expected }) => {
    const taskId = `v034-live-reconcile-${status}`;
    await putLiveTask({
      ...queuedLiveStorageTask({
        taskId,
        tabId: 5,
        sourceUrl: `${BASE}/live.m3u8`,
        startedAt: 1_000,
        updatedAt: 2_000,
        status: "stopped",
      }),
      merge: { status: "merged", updatedAt: 2_000 },
      export: {
        status: "saving",
        filename: `VideoDownloader/${taskId}.mp4`,
        startedAt: 3_000,
        updatedAt: 3_000,
      },
    });

    await withReconcile({ status }, () => send({ type: "OFFSCREEN_GET_LIVE_TASKS" }));

    const last = env.sent.filter(
      (message) => message.type === "LIVE_RECORDING_UPDATED" && message.task?.id === taskId
    ).at(-1)?.task;
    expect(last?.export?.status).toBe(expected);
    expectFreshBroadcastWithoutExport(last);
  });

  it.each(["video", "audio"] as const)("只确认待确认的 %s 轨，不保存失败的另一轨；状态更新后重复确认也不保存", async (kind) => {
    const taskId = `confirm-mixed-${kind}`;
    const unknown = { status: "unknown" as const, filename: `VideoDownloader/${kind}.mp4`, startedAt: 3_000, updatedAt: 3_000 };
    const failed = { status: "failed" as const, updatedAt: 3_100 };
    await seedPendingExport(taskId, {
      export: kind === "video" ? unknown : failed,
      audioExport: kind === "audio" ? unknown : failed,
    });
    const retry = { type: "OFFSCREEN_EXPORT_TASK", taskId };
    const confirm = { type: "OFFSCREEN_CONFIRM_EXPORT_TASK", taskId };

    expect(await send(retry)).toEqual({ ok: false, error: "请先确认保存结果" });
    expect(reconcileMessages()).toEqual([]);
    expect(await withReconcile({ status: "failed", error: "原生下载已中断" }, () => send(confirm))).toEqual({ ok: true });
    expect(reconcileMessages()).toMatchObject([{ filename: unknown.filename }]);
    const stored = await getTask(taskId);
    expect(stored?.export?.status).toBe("failed");
    expect(stored?.audioExport?.status).toBe("failed");
    expect(kind === "video" ? stored?.audioExport : stored?.export).toEqual(failed);

    expect(await send(confirm)).toEqual({ ok: true });
    expect(reconcileMessages()).toHaveLength(1);
    expect(env.sent.filter((message) => message.type === "EXPORT_MERGED_BLOB")).toEqual([]);
  });

  it("对账无结论时保持待确认，等待用户再次确认", async () => {
    const taskId = "v034-reconcile-unknown";
    await seedPendingExport(taskId);

    // 默认 sendMessage 返回 undefined，模拟 Background 尚未就绪
    await restoreHls();

    const last = broadcasts(taskId).at(-1);
    expect(last?.export?.status).toBe("unknown");
  });
});
