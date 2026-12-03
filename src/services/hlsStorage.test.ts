/**
 * HLS 分片持久化存储测试（A1–A8）。
 *
 * 使用 fake-indexeddb 在 Node 环境提供 IndexedDB 实现。
 */
import "fake-indexeddb/auto";

import { describe, expect, it } from "vitest";

import type {
  HlsStorageTask,
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "../types/download";
import type { StoredLiveTask } from "../types/liveStorage";

import {
  closeHlsStorage,
  countSegments,
  deleteDirectTask,
  deleteLiveTask,
  deleteTaskData,
  getDirectTask,
  getLiveTask,
  getSegments,
  getStoredBytes,
  getTask,
  listDirectTasks,
  listTasks,
  putDashTask,
  putDirectTask,
  putLiveTask,
  putTask,
  listDashTasks,
  getDashTask,
  deleteDashTask,
  saveSegments,
} from "./hlsStorage";

function segment(
  taskId: string,
  type: StoredHlsSegmentType,
  index: number,
  uri: string,
  size: number
): StoredHlsSegment {
  return {
    taskId,
    type,
    index,
    uri,
    blob: new Blob([new Uint8Array(size)]),
    size,
    downloadedAt: Date.now(),
  };
}

function task(
  taskId: string,
  patch: Partial<HlsStorageTask> = {}
): HlsStorageTask {
  return {
    taskId,
    format: "ts",
    totalSegments: 1,
    completedSegments: 1,
    totalBytes: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...patch,
  };
}


function liveRecord(
  taskId: string,
  patch: Partial<StoredLiveTask> = {}
): StoredLiveTask {
  return {
    taskId,
    sourceUrl: "https://cdn.test/live.m3u8",
    playlistUrl: "https://cdn.test/live.m3u8",
    variantUri: null,
    status: "stopped",
    kind: "live",
    recording: {} as StoredLiveTask["recording"],
    video: {
      label: "video",
      playlistUrl: "https://cdn.test/live.m3u8",
      trackKey: "v",
      initType: "init",
      mediaType: "media",
      index: {} as StoredLiveTask["video"]["index"],
      segments: 2,
      bytes: 20,
    },
    segments: 2,
    audioSegments: 0,
    bytes: 20,
    lastMediaSequence: 0,
    refreshes: 0,
    retries: 0,
    hasAudio: false,
    startedAt: 1,
    updatedAt: 2,
    ...patch,
  };
}

function directRecord(taskId: string, status: "queued" | "completed" = "completed") {
  return {
    taskId,
    tabId: 1,
    sourceUrl: "https://cdn.test/clip.mp4",
    status,
    bytes: status === "completed" ? 64 : 0,
    totalBytes: 64,
    chromeDownloadId: status === "completed" ? 9 : undefined,
    filename: "clip.mp4",
    startedAt: 1,
    updatedAt: 2,
  };
}

describe("hlsStorage", () => {
  it("A1 下载完成的分片可以写入并读回", async () => {
    const taskId = "a1";

    await saveSegments([
      segment(taskId, "media", 0, "s0.ts", 100),
      segment(taskId, "media", 1, "s1.ts", 200),
    ]);

    const stored = await getSegments(taskId);

    expect(stored).toHaveLength(2);
    expect(stored[0].uri).toBe("s0.ts");
    expect(stored[0].size).toBe(100);
    expect(stored[1].uri).toBe("s1.ts");
    expect(stored[1].size).toBe(200);
  });

  it("A2 按初始化段在前、媒体分片按序号读取", async () => {
    const taskId = "a2";

    // 故意乱序写入
    await saveSegments([
      segment(taskId, "media", 2, "s2.m4s", 10),
      segment(taskId, "init", 0, "init.mp4", 10),
      segment(taskId, "media", 0, "s0.m4s", 10),
      segment(taskId, "media", 1, "s1.m4s", 10),
    ]);

    const stored = await getSegments(taskId);

    expect(
      stored.map((item) => `${item.type}:${item.index}`)
    ).toEqual([
      "init:0",
      "media:0",
      "media:1",
      "media:2",
    ]);
  });

  it("A3 同一分片重复写入只保留一条记录并更新内容", async () => {
    const taskId = "a3";

    await saveSegments([
      segment(taskId, "media", 0, "old.ts", 10),
    ]);

    await saveSegments([
      segment(taskId, "media", 0, "new.ts", 20),
    ]);

    expect(await countSegments(taskId)).toBe(1);

    const stored = await getSegments(taskId);

    expect(stored[0].uri).toBe("new.ts");
    expect(stored[0].size).toBe(20);
  });

  it("A4 关闭连接后数据仍然存在", async () => {
    const taskId = "a4";

    await saveSegments([
      segment(taskId, "media", 0, "s0.ts", 10),
    ]);

    await closeHlsStorage();

    expect(await countSegments(taskId)).toBe(1);
  });

  it("A5 重新打开数据库后能读取已保存的分片与任务", async () => {
    const taskId = "a5";

    await saveSegments([
      segment(taskId, "init", 0, "init.mp4", 5),
      segment(taskId, "media", 0, "s0.m4s", 7),
    ]);

    await putTask(
      task(taskId, {
        format: "fmp4",
        totalSegments: 1,
        completedSegments: 1,
        totalBytes: 12,
      })
    );

    await closeHlsStorage();

    const restored = await getTask(taskId);

    expect(restored?.format).toBe("fmp4");
    expect(restored?.totalBytes).toBe(12);
    expect(await getStoredBytes(taskId)).toBe(12);
    expect(await countSegments(taskId)).toBe(2);
  });

  it("A6 删除任务时清理其全部分片与任务记录", async () => {
    const taskId = "a6";

    await saveSegments([
      segment(taskId, "init", 0, "init.mp4", 5),
      segment(taskId, "media", 0, "s0.m4s", 5),
      segment(taskId, "media", 1, "s1.m4s", 5),
    ]);
    await putTask(task(taskId, { format: "fmp4" }));

    await deleteTaskData(taskId);

    expect(await countSegments(taskId)).toBe(0);
    expect(await getTask(taskId)).toBeUndefined();
  });

  it("A7 多个任务并行存储不会串数据", async () => {
    await saveSegments([
      segment("a7-1", "media", 0, "one-0.ts", 10),
      segment("a7-1", "media", 1, "one-1.ts", 10),
      segment("a7-2", "media", 0, "two-0.ts", 30),
    ]);

    await putTask(task("a7-1", { totalSegments: 2 }));
    await putTask(task("a7-2", { totalSegments: 1 }));

    const first = await getSegments("a7-1");
    const second = await getSegments("a7-2");

    expect(first.map((item) => item.uri)).toEqual([
      "one-0.ts",
      "one-1.ts",
    ]);
    expect(second.map((item) => item.uri)).toEqual([
      "two-0.ts",
    ]);
    expect(await getStoredBytes("a7-1")).toBe(20);
    expect(await getStoredBytes("a7-2")).toBe(30);

    const tasks = await listTasks();
    const ids = tasks.map((item) => item.taskId);

    expect(ids).toContain("a7-1");
    expect(ids).toContain("a7-2");
  });

  it("A8 统计字节数与分片实际大小一致", async () => {
    const taskId = "a8";
    const sizes = [100, 200, 300];

    await saveSegments(
      sizes.map((size, index) =>
        segment(taskId, "media", index, `s${index}.ts`, size)
      )
    );

    await putTask(
      task(taskId, {
        totalSegments: 3,
        completedSegments: 3,
        totalBytes: 600,
      })
    );

    expect(await getStoredBytes(taskId)).toBe(600);

    const stored = await getSegments(taskId);
    const actual = stored.reduce(
      (sum, item) => sum + item.blob.size,
      0
    );

    expect(actual).toBe(600);
    expect((await getTask(taskId))?.totalBytes).toBe(600);
  });

  it("E2 删除直播任务时同时清理其分片与 liveTasks 记录", async () => {
    const taskId = "e2-live";
    const otherId = "e2-other";

    await saveSegments([
      segment(taskId, "media", 0, "live-0.ts", 10),
      segment(taskId, "media", 1, "live-1.ts", 10),
      segment(otherId, "media", 0, "other-0.ts", 10),
    ]);
    await putLiveTask(liveRecord(taskId));

    await deleteLiveTask(taskId);

    expect(await countSegments(taskId)).toBe(0);
    expect(await getLiveTask(taskId)).toBeUndefined();
    expect(await countSegments(otherId)).toBe(1);
  });

  it("Direct 任务可写入、列出，并按任务 ID 删除且不影响其它记录", async () => {
    const taskId = "direct-keep";
    const otherId = "direct-other";
    const hlsId = "direct-hls-neighbor";

    await putTask(task(hlsId, { totalBytes: 10 }));
    await putDirectTask(directRecord(taskId));
    await putDirectTask(directRecord(otherId, "queued"));

    const listed = await listDirectTasks();
    const ids = listed.map((item) => item.taskId).sort();
    expect(ids).toEqual([otherId, taskId].sort());
    expect(await getDirectTask(taskId)).toMatchObject({
      taskId,
      status: "completed",
      filename: "clip.mp4",
    });

    await deleteDirectTask(taskId);

    expect(await getDirectTask(taskId)).toBeUndefined();
    expect((await listDirectTasks()).map((item) => item.taskId)).toEqual([
      otherId,
    ]);
    expect(await getTask(hlsId)).toBeDefined();
  });

  it("DASH 任务可写入独立 store，删除记录时清分片且不影响 HLS", async () => {
    const taskId = "dash-store-1";
    const hlsId = "dash-store-hls";
    await putTask(task(hlsId, { totalBytes: 10 }));
    await putDashTask({
      taskId,
      id: taskId,
      tabId: 1,
      sourceUrl: "https://cdn.test/a.mpd",
      status: "completed",
      video: { total: 1, completed: 1, failed: 0, bytes: 8 },
      retries: 0,
      startedAt: 1,
      updatedAt: 2,
    });
    await saveSegments([segment(taskId, "media", 0, "v0.m4s", 8)]);

    expect((await listDashTasks()).map((item) => item.taskId)).toEqual([taskId]);
    expect((await getDashTask(taskId))?.status).toBe("completed");

    await deleteDashTask(taskId);
    expect(await getDashTask(taskId)).toBeUndefined();
    expect(await countSegments(taskId)).toBe(0);
    expect(await getTask(hlsId)).toBeDefined();
  });
});
