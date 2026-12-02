/**
 * V0.3.3-C：速率、剩余时间与错误归一化。
 */
import { describe, expect, it } from "vitest";

import type { DashDownloadTask } from "../types/dash";
import type { HlsDownloadTask } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import type { DirectDownloadTask, UnifiedDownloadTask } from "../types/task";
import {
  computeTaskProgressView,
  estimateEtaSeconds,
  formatEta,
  formatRate,
  formatTaskProgressLine,
  normalizeErrorMessage,
  normalizeTaskError,
  TaskRateTracker,
} from "./taskProgress";

function hlsTask(patch: Partial<HlsDownloadTask> = {}): HlsDownloadTask {
  return {
    id: "dl-hls-1",
    tabId: 3,
    sourceUrl: "https://cdn.test/vod.m3u8",
    url: "https://cdn.test/vod.m3u8",
    status: "downloading",
    total: 10,
    completed: 4,
    failed: 0,
    bytes: 400_000,
    retries: 0,
    startedAt: 1_000,
    updatedAt: 3_000,
    ...patch,
  };
}

function dashTask(patch: Partial<DashDownloadTask> = {}): DashDownloadTask {
  return {
    id: "dash-1",
    tabId: 3,
    sourceUrl: "https://cdn.test/movie.mpd",
    status: "downloading",
    video: { total: 10, completed: 4, failed: 0, bytes: 400_000 },
    audio: { total: 10, completed: 4, failed: 0, bytes: 100_000 },
    retries: 0,
    startedAt: 1_000,
    updatedAt: 3_000,
    ...patch,
  };
}

function liveTask(patch: Partial<LiveRecordingTask> = {}): LiveRecordingTask {
  return {
    id: "live-1",
    tabId: 8,
    sourceUrl: "https://cdn.test/live.m3u8",
    url: "https://cdn.test/live.m3u8",
    status: "recording",
    kind: "live",
    segments: 6,
    audioSegments: 6,
    bytes: 250_000,
    lastMediaSequence: 20,
    refreshes: 3,
    retries: 0,
    hasAudio: true,
    startedAt: 1_000,
    updatedAt: 3_000,
    ...patch,
  };
}

function directTask(
  patch: Partial<DirectDownloadTask> = {}
): DirectDownloadTask {
  return {
    id: "file-1",
    tabId: 1,
    sourceUrl: "https://cdn.test/movie.mp4",
    status: "downloading",
    bytes: 500_000,
    totalBytes: 2_000_000,
    startedAt: 1_000,
    updatedAt: 3_000,
    ...patch,
  };
}

class ThrowingTracker extends TaskRateTracker {
  override observe(): void {
    throw new Error("window boom");
  }
}

describe("TaskRateTracker", () => {
  it("用短窗口样本计算速率，相同快照观察是幂等的", () => {
    const tracker = new TaskRateTracker();
    tracker.observe("hls:dl-1", 1_000, 1_000);
    tracker.observe("hls:dl-1", 1_000, 1_000);
    expect(tracker.bytesPerSecond("hls:dl-1")).toBeUndefined();

    tracker.observe("hls:dl-1", 5_000, 3_000);
    expect(tracker.bytesPerSecond("hls:dl-1")).toBe(2_000);
  });

  it("字节回退时重置窗口，不给出负速率", () => {
    const tracker = new TaskRateTracker();
    tracker.observe("hls:dl-1", 8_000, 1_000);
    tracker.observe("hls:dl-1", 2_000, 3_000);
    expect(tracker.bytesPerSecond("hls:dl-1")).toBeUndefined();
    tracker.observe("hls:dl-1", 4_000, 4_000);
    expect(tracker.bytesPerSecond("hls:dl-1")).toBe(2_000);
  });
});

describe("computeTaskProgressView", () => {
  it("下载中可根据窗口计算速率，并在总数已知时给出剩余时间", () => {
    const tracker = new TaskRateTracker();
    const first: UnifiedDownloadTask = {
      kind: "hls",
      task: hlsTask({ bytes: 200_000, completed: 2, updatedAt: 2_000 }),
    };
    computeTaskProgressView(first, tracker);

    const second: UnifiedDownloadTask = {
      kind: "hls",
      task: hlsTask({ bytes: 400_000, completed: 4, updatedAt: 4_000 }),
    };
    const view = computeTaskProgressView(second, tracker);

    expect(view.bytesPerSecond).toBe(100_000);
    // 已完成 4/10，估算剩余 600_000 字节，ETA = 6 秒
    expect(view.etaSeconds).toBeCloseTo(6, 5);
    expect(second.task.bytes).toBe(400_000);
  });

  it("只有一个样本且已运行满 1 秒时，回退为自 startedAt 以来的平均速率", () => {
    const tracker = new TaskRateTracker();
    const item: UnifiedDownloadTask = {
      kind: "hls",
      task: hlsTask({
        bytes: 400_000,
        completed: 4,
        startedAt: 0,
        updatedAt: 4_000,
      }),
    };
    const view = computeTaskProgressView(item, tracker);
    expect(view.bytesPerSecond).toBe(100_000);
    expect(view.etaSeconds).toBeCloseTo(6, 5);
  });

  it("暂停或已完成不输出速率或剩余时间", () => {
    const tracker = new TaskRateTracker();
    const paused = computeTaskProgressView(
      { kind: "hls", task: hlsTask({ status: "paused", bytes: 400_000 }) },
      tracker
    );
    expect(paused.bytesPerSecond).toBeUndefined();
    expect(paused.etaSeconds).toBeUndefined();

    const done = computeTaskProgressView(
      {
        kind: "dash",
        task: dashTask({
          status: "completed",
          video: { total: 10, completed: 10, failed: 0, bytes: 800_000 },
        }),
      },
      tracker
    );
    expect(done.bytesPerSecond).toBeUndefined();
    expect(done.etaSeconds).toBeUndefined();
  });

  it("缺少总数时不算剩余时间，但仍可有速率", () => {
    const tracker = new TaskRateTracker();
    const item: UnifiedDownloadTask = {
      kind: "hls",
      task: hlsTask({
        total: 0,
        completed: 0,
        bytes: 400_000,
        startedAt: 0,
        updatedAt: 4_000,
      }),
    };
    const view = computeTaskProgressView(item, tracker);
    expect(view.bytesPerSecond).toBe(100_000);
    expect(view.etaSeconds).toBeUndefined();
    expect(
      estimateEtaSeconds({ bytes: 400_000, completed: 2 }, 100_000)
    ).toBeUndefined();
  });

  it("Direct 在 totalBytes 已知时可以估算剩余时间", () => {
    const tracker = new TaskRateTracker();
    const view = computeTaskProgressView(
      {
        kind: "direct",
        task: directTask({
          bytes: 500_000,
          totalBytes: 2_000_000,
          startedAt: 0,
          updatedAt: 5_000,
        }),
      },
      tracker
    );
    expect(view.bytesPerSecond).toBe(100_000);
    expect(view.etaSeconds).toBeCloseTo(15, 5);
  });

  it("Live 即使有速率也不输出剩余时间", () => {
    const tracker = new TaskRateTracker();
    const view = computeTaskProgressView(
      {
        kind: "hls-live",
        task: liveTask({
          bytes: 250_000,
          startedAt: 0,
          updatedAt: 5_000,
        }),
      },
      tracker
    );
    expect(view.bytesPerSecond).toBe(50_000);
    expect(view.etaSeconds).toBeUndefined();
    expect(formatTaskProgressLine("hls-live", view)).toBe("48.8 KB/s");
    expect(formatTaskProgressLine("hls-live", view)).not.toContain("剩余");
  });

  it("计算抛错时不向外抛，返回基础视图，且不修改原任务", () => {
    const task = hlsTask({
      bytes: 123,
      completed: 1,
      total: 10,
      error: "disk full",
    });
    const item: UnifiedDownloadTask = { kind: "hls", task };

    expect(() =>
      computeTaskProgressView(item, new ThrowingTracker())
    ).not.toThrow();

    const view = computeTaskProgressView(item, new ThrowingTracker());
    expect(view.bytes).toBe(123);
    expect(view.completed).toBe(1);
    expect(view.total).toBe(10);
    expect(view.bytesPerSecond).toBeUndefined();
    expect(view.etaSeconds).toBeUndefined();
    expect(view.lastError).toBe("disk full");
    expect(task.status).toBe("downloading");
    expect(task.error).toBe("disk full");
    expect(task.bytes).toBe(123);
  });
});

describe("normalizeTaskError", () => {
  it("按来源加前缀，并整理空白或空值", () => {
    expect(normalizeErrorMessage("  超时  重试  ")).toBe("超时 重试");
    expect(normalizeErrorMessage("")).toBe("未知错误");
    expect(normalizeErrorMessage(null)).toBe("未知错误");
    expect(normalizeErrorMessage({ message: "  boom  " })).toBe("boom");

    expect(
      normalizeTaskError({
        kind: "hls",
        task: hlsTask({ error: "  网络中断  " }),
      })
    ).toBe("下载失败：网络中断");

    expect(
      normalizeTaskError({
        kind: "hls-live",
        task: liveTask({ error: "playlist 404" }),
      })
    ).toBe("录制失败：playlist 404");

    expect(
      normalizeTaskError({
        kind: "dash",
        task: dashTask({
          error: undefined,
          merge: { status: "failed", updatedAt: 1, error: " init 缺失 " },
        }),
      })
    ).toBe("合并失败：init 缺失");

    expect(
      normalizeTaskError({
        kind: "hls",
        task: hlsTask({
          status: "completed",
          merge: { status: "merged", updatedAt: 1 },
          export: { status: "failed", updatedAt: 2, error: "" },
        }),
      })
    ).toBe("保存失败：未知错误");
  });
});

describe("formatters", () => {
  it("格式化速率与剩余时间", () => {
    expect(formatRate(128)).toBe("128 B/s");
    expect(formatRate(12.5 * 1024)).toBe("12.5 KB/s");
    expect(formatRate(1.2 * 1024 * 1024)).toBe("1.20 MB/s");
    expect(formatEta(0.4)).toBe("剩余不足 1 秒");
    expect(formatEta(12)).toBe("剩余约 12 秒");
    expect(formatEta(200)).toBe("剩余约 3 分 20 秒");
    expect(formatEta(3720)).toBe("剩余约 1 小时 2 分");
    expect(
      formatTaskProgressLine("hls", {
        bytes: 1,
        bytesPerSecond: 128 * 1024,
        etaSeconds: 12,
      })
    ).toBe("128.0 KB/s · 剩余约 12 秒");
  });
});
