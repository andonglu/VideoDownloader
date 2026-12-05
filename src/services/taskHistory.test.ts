import { describe, expect, it } from "vitest";

import type { DashDownloadTask } from "../types/dash";
import type { HlsDownloadTask } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import type { UnifiedDownloadTask } from "../types/task";

import {
  canBulkClearUnifiedTask,
  canConfirmUnifiedTask,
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

describe("canBulkClearUnifiedTask", () => {
  const saved = { status: "saved", updatedAt: 3 } as const;

  it("直链只允许统一阶段已完成，未知旧状态不放行", () => {
    for (const status of ["completed", "queued", "downloading", "paused", "failed", "canceled", "legacy"] as const) {
      const item = {
        kind: "direct",
        task: { id: "file-1", tabId: 1, sourceUrl: "https://cdn.test/a.mp4", status, bytes: 1, startedAt: 1, updatedAt: 2 },
      } as UnifiedDownloadTask;
      expect(canBulkClearUnifiedTask(item), status).toBe(status === "completed");
    }
  });

  it("三类流媒体结束后仍需主产物确认保存；不改变单删资格", () => {
    for (const make of [hls, dash, live]) {
      expect(canBulkClearUnifiedTask(make({ export: saved }))).toBe(true);
      expect(canDeleteUnifiedTask(make())).toBe(true);
      expect(canBulkClearUnifiedTask(make())).toBe(false);
      for (const status of ["unknown", "failed", "saving"] as const) {
        expect(canBulkClearUnifiedTask(make({ export: { status, updatedAt: 3 } }))).toBe(false);
      }
      for (const status of ["merging", "failed"] as const) {
        expect(canBulkClearUnifiedTask(make({ export: saved, merge: { status, updatedAt: 3 } }))).toBe(false);
      }
      expect(canBulkClearUnifiedTask(make({ status: "failed", export: saved }))).toBe(false);
    }
  });

  it("HLS 点播和直播的独立音轨也要保存，已复用的音轨无需单独保存", () => {
    const audio = {
      groupId: "audio", name: "main", url: "https://cdn.test/audio.m3u8", status: "completed" as const,
      total: 2, completed: 2, bytes: 5, updatedAt: 2,
    };
    type ExportPatch = Pick<HlsDownloadTask, "merge" | "export" | "audioExport">;
    for (const make of [
      (patch: ExportPatch) => hls({ audio, ...patch }),
      (patch: ExportPatch) => live({ hasAudio: true, ...patch }),
    ]) {
      expect(canBulkClearUnifiedTask(make({ export: saved }))).toBe(false);
      expect(canBulkClearUnifiedTask(make({ audioExport: saved }))).toBe(false);
      expect(canBulkClearUnifiedTask(make({ export: saved, audioExport: saved }))).toBe(true);
      for (const status of ["unknown", "failed", "saving"] as const) {
        expect(canBulkClearUnifiedTask(make({ export: saved, audioExport: { status, updatedAt: 3 } }))).toBe(false);
      }
      expect(canBulkClearUnifiedTask(make({
        export: saved, merge: { status: "merged", remuxed: true, updatedAt: 3 },
      }))).toBe(true);
    }
  });
});

describe("canReexportUnifiedTask", () => {
  const merged = { status: "merged" as const, updatedAt: 3 };

  it("HLS 已保存不重复导出，保存失败或待确认仍可处理", () => {
    expect(
      canReexportUnifiedTask(hls({ merge: merged, export: { status: "saved", updatedAt: 4 } }))
    ).toBe(false);
    expect(reexportActionLabel(hls({ merge: merged, export: { status: "saved", updatedAt: 4 } }))).toBeNull();
    expect(
      reexportActionLabel(hls({ merge: merged, export: { status: "failed", updatedAt: 4 } }))
    ).toBe("重试保存");
    const unknown = { status: "unknown" as const, updatedAt: 4 };
    for (const item of [
      hls({ merge: merged, export: unknown }),
      hls({ merge: merged, export: { status: "failed", updatedAt: 3 }, audioExport: unknown }),
      live({ merge: merged, export: unknown, audioExport: { status: "saving", updatedAt: 3 } }),
      dash({ merge: merged, export: unknown }),
    ]) {
      expect(canConfirmUnifiedTask(item)).toBe(true);
      expect(canReexportUnifiedTask(item)).toBe(false);
      expect(reexportActionLabel(item)).toBeNull();
    }
    expect(reexportActionLabel(dash({ merge: merged }))).toBe("重新导出");
    expect(reexportActionLabel(live({ merge: merged }))).toBe("重新导出");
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
