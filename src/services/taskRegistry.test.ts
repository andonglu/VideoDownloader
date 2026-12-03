/**
 * V0.3.3-A：统一任务包装与只读列表组合。
 *
 * 验证判别联合不复制原对象、排序与过滤、空引擎、脏记录跳过，
 * 以及 Direct 从独立源进入统一列表。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DashDownloadTask } from "../types/dash";
import type { HlsDownloadTask } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import {
  toTaskListPhase,
  toTaskProgressView,
  unifiedTaskBytes,
  unifiedTaskId,
  type DirectDownloadTask,
  type UnifiedDownloadTask,
} from "../types/task";
import { collectUnifiedTasks } from "./taskRegistry";

function hlsTask(
  patch: Partial<HlsDownloadTask> = {}
): HlsDownloadTask {
  return {
    id: "dl-hls-1",
    tabId: 3,
    sourceUrl: "https://cdn.test/vod.m3u8",
    url: "https://cdn.test/vod.m3u8",
    status: "downloading",
    total: 4,
    completed: 1,
    failed: 0,
    bytes: 100,
    retries: 0,
    startedAt: 1_000,
    updatedAt: 2_000,
    ...patch,
  };
}

function dashTask(
  patch: Partial<DashDownloadTask> = {}
): DashDownloadTask {
  return {
    id: "dash-1",
    tabId: 3,
    sourceUrl: "https://cdn.test/movie.mpd",
    status: "paused",
    video: { total: 10, completed: 4, failed: 0, bytes: 40 },
    audio: { total: 10, completed: 3, failed: 0, bytes: 15 },
    retries: 0,
    startedAt: 1_100,
    updatedAt: 3_000,
    ...patch,
  };
}

function liveTask(
  patch: Partial<LiveRecordingTask> = {}
): LiveRecordingTask {
  return {
    id: "live-1",
    tabId: 8,
    sourceUrl: "https://cdn.test/live.m3u8",
    url: "https://cdn.test/live.m3u8",
    status: "recording",
    kind: "live",
    segments: 6,
    audioSegments: 6,
    bytes: 250,
    lastMediaSequence: 20,
    refreshes: 3,
    retries: 0,
    hasAudio: true,
    startedAt: 900,
    updatedAt: 4_000,
    ...patch,
  };
}

describe("collectUnifiedTasks", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("用判别联合包装原对象，不复制字段", () => {
    const hls = hlsTask();
    const dash = dashTask();
    const live = liveTask();

    const tasks = collectUnifiedTasks({ hls: [hls], dash: [dash], live: [live] });

    expect(tasks).toHaveLength(3);

    const byKind = Object.fromEntries(
      tasks.map((item) => [item.kind, item])
    ) as Record<UnifiedDownloadTask["kind"], UnifiedDownloadTask>;

    expect(byKind.hls.kind).toBe("hls");
    expect(byKind.dash.kind).toBe("dash");
    expect(byKind["hls-live"].kind).toBe("hls-live");

    if (byKind.hls.kind !== "hls") throw new Error("expected hls");
    if (byKind.dash.kind !== "dash") throw new Error("expected dash");
    if (byKind["hls-live"].kind !== "hls-live") {
      throw new Error("expected hls-live");
    }

    expect(byKind.hls.task).toBe(hls);
    expect(byKind.dash.task).toBe(dash);
    expect(byKind["hls-live"].task).toBe(live);
    expect(tasks.some((item) => item.kind === "direct")).toBe(false);
  });

  it("默认按 updatedAt 降序，相同时按 id 升序", () => {
    const older = hlsTask({ id: "dl-older", updatedAt: 10 });
    const newer = liveTask({ id: "live-newer", updatedAt: 30 });
    const midA = dashTask({ id: "dash-a", updatedAt: 20 });
    const midB = dashTask({ id: "dash-b", updatedAt: 20 });

    const tasks = collectUnifiedTasks({
      hls: [older],
      dash: [midB, midA],
      live: [newer],
    });

    expect(tasks.map((item) => unifiedTaskId(item))).toEqual([
      "live-newer",
      "dash-a",
      "dash-b",
      "dl-older",
    ]);
  });

  it("某个引擎为空时仍返回其余任务", () => {
    const onlyHls = collectUnifiedTasks({
      hls: [hlsTask()],
      dash: [],
      live: [],
    });
    expect(onlyHls).toHaveLength(1);
    expect(onlyHls[0]?.kind).toBe("hls");

    const onlyLive = collectUnifiedTasks({
      live: [liveTask()],
    });
    expect(onlyLive).toHaveLength(1);
    expect(onlyLive[0]?.kind).toBe("hls-live");
  });

  it("三个引擎都为空时返回空数组", () => {
    expect(collectUnifiedTasks()).toEqual([]);
    expect(collectUnifiedTasks({ hls: [], dash: [], live: [] })).toEqual(
      []
    );
  });

  it("按 tabId 过滤全部引擎", () => {
    const tasks = collectUnifiedTasks(
      {
        hls: [hlsTask({ tabId: 3 }), hlsTask({ id: "dl-other", tabId: 9 })],
        dash: [dashTask({ tabId: 3 })],
        live: [liveTask({ tabId: 8 })],
      },
      { tabId: 3 }
    );

    expect(tasks.map((item) => unifiedTaskId(item))).toEqual([
      "dash-1",
      "dl-hls-1",
    ]);
  });

  it("按 kinds 过滤，忽略未知种类；请求 direct 时仍为空", () => {
    const sources = {
      hls: [hlsTask()],
      dash: [dashTask()],
      live: [liveTask()],
    };

    const liveOnly = collectUnifiedTasks(sources, {
      kinds: ["hls-live"],
    });
    expect(liveOnly).toHaveLength(1);
    expect(liveOnly[0]?.kind).toBe("hls-live");

    const none = collectUnifiedTasks(sources, {
      kinds: ["direct"],
    });
    expect(none).toEqual([]);

    const ignoredUnknown = collectUnifiedTasks(sources, {
      kinds: ["web" as never],
    });
    expect(ignoredUnknown).toEqual([]);
  });

  it("跳过没有 id 的脏记录，并保留其余条目", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const good = hlsTask({ id: "dl-good", updatedAt: 5 });

    const tasks = collectUnifiedTasks({
      hls: [good, { sourceUrl: "bad" }, null, "nope"],
      dash: [{ tabId: 1 }],
      live: [liveTask({ id: "live-good", updatedAt: 9 })],
    });

    expect(tasks.map((item) => unifiedTaskId(item))).toEqual([
      "live-good",
      "dl-good",
    ]);
    expect(warn).toHaveBeenCalled();
  });

  it("从 direct 源采集条目，并按 updatedAt 参与排序", () => {
    const direct: DirectDownloadTask = {
      id: "file-1",
      tabId: 3,
      sourceUrl: "https://cdn.test/file.mp4",
      status: "downloading",
      bytes: 10,
      startedAt: 1,
      updatedAt: 99,
    };

    const tasks = collectUnifiedTasks({
      hls: [hlsTask({ id: "dl-hls-1", updatedAt: 10 })],
      direct: [direct],
    });

    expect(tasks[0]).toEqual({ kind: "direct", task: direct });
    expect(tasks.some((item) => item.kind === "direct")).toBe(true);
    expect(tasks.map((item) => item.kind)).toEqual(["direct", "hls"]);
  });
});

describe("统一访问器与展示态", () => {
  it("DASH 字节数为视频轨加音轨", () => {
    const item: UnifiedDownloadTask = {
      kind: "dash",
      task: dashTask(),
    };
    expect(unifiedTaskBytes(item)).toBe(55);
  });

  it("HLS 合并中映射为 merging，导出中映射为 exporting", () => {
    const merging = toTaskListPhase({
      kind: "hls",
      task: hlsTask({
        status: "completed",
        merge: { status: "merging", updatedAt: 1 },
      }),
    });
    expect(merging).toBe("merging");

    const exporting = toTaskListPhase({
      kind: "hls",
      task: hlsTask({
        status: "completed",
        merge: { status: "merged", updatedAt: 1 },
        export: { status: "saving", updatedAt: 2 },
      }),
    });
    expect(exporting).toBe("exporting");
  });

  it("独立音轨保存中映射为 exporting（HLS / Live）", () => {
    expect(
      toTaskListPhase({
        kind: "hls",
        task: hlsTask({
          status: "completed",
          merge: { status: "merged", updatedAt: 1 },
          export: { status: "saved", updatedAt: 2 },
          audioExport: { status: "saving", updatedAt: 3 },
        }),
      })
    ).toBe("exporting");

    expect(
      toTaskListPhase({
        kind: "hls-live",
        task: liveTask({
          status: "stopped",
          export: { status: "saved", updatedAt: 2 },
          audioExport: { status: "saving", updatedAt: 3 },
        }),
      })
    ).toBe("exporting");
  });

  it("Live starting/observing/recording 为 running，stopped 为 completed", () => {
    expect(
      toTaskListPhase({
        kind: "hls-live",
        task: liveTask({ status: "starting" }),
      })
    ).toBe("running");
    expect(
      toTaskListPhase({
        kind: "hls-live",
        task: liveTask({ status: "observing" }),
      })
    ).toBe("running");
    expect(
      toTaskListPhase({
        kind: "hls-live",
        task: liveTask({ status: "recording" }),
      })
    ).toBe("running");
    expect(
      toTaskListPhase({
        kind: "hls-live",
        task: liveTask({ status: "stopped" }),
      })
    ).toBe("completed");
    expect(
      toTaskListPhase({
        kind: "hls-live",
        task: liveTask({ status: "paused" }),
      })
    ).toBe("paused");
  });

  it("进度视图只暴露已有字段，不填写速率或剩余时间", () => {
    const hls = toTaskProgressView({
      kind: "hls",
      task: hlsTask({ bytes: 100, completed: 1, total: 4, error: "x" }),
    });
    expect(hls).toEqual({
      bytes: 100,
      completed: 1,
      total: 4,
      lastError: "x",
    });
    expect(hls.bytesPerSecond).toBeUndefined();
    expect(hls.etaSeconds).toBeUndefined();

    const live = toTaskProgressView({
      kind: "hls-live",
      task: liveTask(),
    });
    expect(live.completed).toBe(12);
    expect(live.total).toBeUndefined();
    expect(live.etaSeconds).toBeUndefined();
  });
});
