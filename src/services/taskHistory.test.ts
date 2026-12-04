import { describe, expect, it } from "vitest";

import type { DashDownloadTask } from "../types/dash";
import type { HlsDownloadTask } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import type { UnifiedDownloadTask } from "../types/task";

import {
  canDeleteUnifiedTask,
  canReexportUnifiedTask,
  reexportActionLabel,
  removeTaskById,
} from "./taskHistory";

function hls(
  patch: Partial<HlsDownloadTask> = {}
): UnifiedDownloadTask {
  return {
    kind: "hls",
    task: {
      id: "dl-1",
      tabId: 1,
      sourceUrl: "https://cdn.test/a.m3u8",
      url: "https://cdn.test/a.m3u8",
      status: "completed",
      total: 2,
      completed: 2,
      failed: 0,
      bytes: 10,
      retries: 0,
      startedAt: 1,
      updatedAt: 2,
      ...patch,
    },
  };
}

function dash(
  patch: Partial<DashDownloadTask> = {}
): UnifiedDownloadTask {
  return {
    kind: "dash",
    task: {
      id: "dash-1",
      tabId: 1,
      sourceUrl: "https://cdn.test/a.mpd",
      status: "completed",
      video: { total: 2, completed: 2, failed: 0, bytes: 10 },
      retries: 0,
      startedAt: 1,
      updatedAt: 2,
      ...patch,
    },
  };
}

function live(
  patch: Partial<LiveRecordingTask> = {}
): UnifiedDownloadTask {
  return {
    kind: "hls-live",
    task: {
      id: "live-1",
      tabId: 1,
      sourceUrl: "https://cdn.test/live.m3u8",
      url: "https://cdn.test/live.m3u8",
      status: "stopped",
      kind: "live",
      segments: 6,
      audioSegments: 0,
      bytes: 10,
      lastMediaSequence: 6,
      refreshes: 1,
      retries: 0,
      hasAudio: false,
      startedAt: 1,
      updatedAt: 2,
      ...patch,
    },
  };
}

describe("canDeleteUnifiedTask", () => {
  it("允许删除已完成 / 失败 / 已取消的 HLS 与 DASH，以及已停止 / 失败的 Live", () => {
    expect(canDeleteUnifiedTask(hls({ status: "completed" }))).toBe(true);
    expect(canDeleteUnifiedTask(hls({ status: "failed" }))).toBe(true);
    expect(canDeleteUnifiedTask(hls({ status: "canceled" }))).toBe(true);
    expect(canDeleteUnifiedTask(dash({ status: "completed" }))).toBe(true);
    expect(canDeleteUnifiedTask(dash({ status: "failed" }))).toBe(true);
    expect(canDeleteUnifiedTask(dash({ status: "canceled" }))).toBe(true);
    expect(canDeleteUnifiedTask(live({ status: "stopped" }))).toBe(true);
    expect(canDeleteUnifiedTask(live({ status: "failed" }))).toBe(true);
  });

  it("拒绝删除排队、下载/录制、暂停、合并中、保存中的任务", () => {
    expect(canDeleteUnifiedTask(hls({ status: "queued" }))).toBe(false);
    expect(canDeleteUnifiedTask(hls({ status: "downloading" }))).toBe(false);
    expect(canDeleteUnifiedTask(hls({ status: "paused" }))).toBe(false);
    expect(canDeleteUnifiedTask(live({ status: "queued" }))).toBe(false);
    expect(canDeleteUnifiedTask(live({ status: "starting" }))).toBe(false);
    expect(canDeleteUnifiedTask(live({ status: "observing" }))).toBe(false);
    expect(canDeleteUnifiedTask(live({ status: "recording" }))).toBe(false);
    expect(canDeleteUnifiedTask(live({ status: "paused" }))).toBe(false);

    expect(
      canDeleteUnifiedTask(
        hls({
          status: "completed",
          merge: { status: "merging", updatedAt: 3 },
        })
      )
    ).toBe(false);

    expect(
      canDeleteUnifiedTask(
        live({
          status: "stopped",
          export: { status: "saving", updatedAt: 3 },
        })
      )
    ).toBe(false);

    expect(
      canDeleteUnifiedTask(
        hls({
          status: "completed",
          export: { status: "saved", updatedAt: 3 },
          audioExport: { status: "saving", updatedAt: 4 },
        })
      )
    ).toBe(false);

    expect(
      canDeleteUnifiedTask(
        live({
          status: "stopped",
          export: { status: "saved", updatedAt: 3 },
          audioExport: { status: "saving", updatedAt: 4 },
        })
      )
    ).toBe(false);

    expect(
      canDeleteUnifiedTask(
        hls({
          status: "completed",
          export: { status: "unknown", updatedAt: 3 },
        })
      )
    ).toBe(true);

    expect(
      canDeleteUnifiedTask(
        dash({
          status: "completed",
          export: { status: "saving", updatedAt: 3 },
        })
      )
    ).toBe(false);
  });

  it("Direct 终态可删除，进行中不可删除", () => {
    const base = {
      id: "file-1",
      tabId: 1,
      sourceUrl: "https://cdn.test/a.mp4",
      bytes: 1,
      startedAt: 1,
      updatedAt: 2,
    };
    expect(
      canDeleteUnifiedTask({
        kind: "direct",
        task: { ...base, status: "completed" },
      })
    ).toBe(true);
    expect(
      canDeleteUnifiedTask({
        kind: "direct",
        task: { ...base, status: "failed" },
      })
    ).toBe(true);
    expect(
      canDeleteUnifiedTask({
        kind: "direct",
        task: { ...base, status: "canceled" },
      })
    ).toBe(true);
    expect(
      canDeleteUnifiedTask({
        kind: "direct",
        task: { ...base, status: "downloading" },
      })
    ).toBe(false);
    expect(
      canDeleteUnifiedTask({
        kind: "direct",
        task: { ...base, status: "queued" },
      })
    ).toBe(false);
    expect(
      canDeleteUnifiedTask({
        kind: "direct",
        task: { ...base, status: "paused" },
      })
    ).toBe(false);
  });
});

describe("canReexportUnifiedTask", () => {
  const merged = { status: "merged" as const, updatedAt: 3 };

  it("已合并且未在保存中的任务可重新导出", () => {
    expect(
      canReexportUnifiedTask(hls({ merge: merged, export: { status: "saved", updatedAt: 4 } }))
    ).toBe(true);
    expect(reexportActionLabel(hls({ merge: merged, export: { status: "saved", updatedAt: 4 } }))).toBe(
      "重新导出"
    );
    expect(
      reexportActionLabel(hls({ merge: merged, export: { status: "failed", updatedAt: 4 } }))
    ).toBe("重试保存");
    // 保存结果待确认：不自动重试，但允许用户显式重试
    expect(
      canReexportUnifiedTask(
        hls({ merge: merged, export: { status: "unknown", updatedAt: 4 } })
      )
    ).toBe(true);
    expect(
      reexportActionLabel(hls({ merge: merged, export: { status: "unknown", updatedAt: 4 } }))
    ).toBe("重试保存");
    expect(
      reexportActionLabel(
        hls({
          merge: merged,
          export: { status: "saved", updatedAt: 4 },
          audioExport: { status: "unknown", updatedAt: 5 },
        })
      )
    ).toBe("重试保存");
    expect(canReexportUnifiedTask(dash({ merge: merged }))).toBe(true);
    expect(canReexportUnifiedTask(live({ merge: merged }))).toBe(true);
  });

  it("未合并或正在保存时不可重新导出", () => {
    expect(canReexportUnifiedTask(hls())).toBe(false);
    expect(
      canReexportUnifiedTask(
        hls({ merge: merged, export: { status: "saving", updatedAt: 4 } })
      )
    ).toBe(false);
    expect(
      canReexportUnifiedTask(
        hls({
          merge: merged,
          audioExport: { status: "saving", updatedAt: 4 },
        })
      )
    ).toBe(false);
    expect(reexportActionLabel(hls())).toBeNull();
  });
});

describe("removeTaskById", () => {
  it("只按任务 ID 删除，同 URL 的另一条任务保留", () => {
    const tasks = new Map([
      ["https://cdn.test/a.m3u8", { id: "keep", label: "b" }],
    ]);
    const next = removeTaskById(tasks, "gone");
    expect(next.get("https://cdn.test/a.m3u8")?.id).toBe("keep");
    expect(removeTaskById(tasks, "keep").size).toBe(0);
  });
});
