/**
 * V0.3.4 导出恢复规则：状态归一化、文件名匹配与原生下载对账。
 */
import { describe, expect, it } from "vitest";

import {
  classifyReconcileDownloads,
  exportFilenamePattern,
  reconcileExportAttempt,
  resolveSaveOutcome,
  toPendingExportState,
} from "./exportReconcile";
import { dashTaskFromRecord } from "../types/dashStorage";
import { liveTaskFromRecord, type StoredLiveTask } from "../types/liveStorage";

describe("toPendingExportState", () => {
  it("把「保存中」归一化为「结果待确认」并保留对账时间", () => {
    const state = toPendingExportState({
      status: "saving" as const,
      filename: "VideoDownloader/a.mp4",
      startedAt: 100,
      updatedAt: 100,
    });

    expect(state?.status).toBe("unknown");
    expect(state?.startedAt).toBe(100);
    expect(state?.filename).toBe("VideoDownloader/a.mp4");
  });

  it("终态原样返回，缺省仍为缺省", () => {
    expect(
      toPendingExportState({
        status: "saved" as const,
        updatedAt: 1,
      })?.status
    ).toBe("saved");
    expect(toPendingExportState(undefined)).toBeUndefined();
  });

  it("DASH 与 Live 记录读取时同样把「保存中」转为待确认", () => {
    const dash = dashTaskFromRecord({
      taskId: "dash-1",
      id: "dash-1",
      tabId: 1,
      sourceUrl: "https://cdn.test/a.mpd",
      status: "completed",
      video: { total: 1, completed: 1, failed: 0, bytes: 1 },
      retries: 0,
      startedAt: 1,
      updatedAt: 2,
      export: {
        status: "saving",
        filename: "VideoDownloader/a.mp4",
        startedAt: 3,
        updatedAt: 3,
      },
    });

    expect(dash.export?.status).toBe("unknown");
    expect(dash.export?.error).toContain("未确认");

    const live = liveTaskFromRecord({
      taskId: "live-1",
      sourceUrl: "https://cdn.test/a.m3u8",
      playlistUrl: "https://cdn.test/a.m3u8",
      status: "stopped",
      kind: "live",
      segments: 1,
      audioSegments: 0,
      bytes: 1,
      lastMediaSequence: 1,
      refreshes: 0,
      retries: 0,
      startedAt: 1,
      updatedAt: 2,
      export: {
        status: "saving",
        filename: "VideoDownloader/a.mp4",
        startedAt: 3,
        updatedAt: 3,
      },
      audioExport: {
        status: "saving",
        filename: "VideoDownloader/a.m4a",
        startedAt: 4,
        updatedAt: 4,
      },
    } as unknown as StoredLiveTask);

    expect(live.export?.status).toBe("unknown");
    expect(live.audioExport?.status).toBe("unknown");
  });
});

describe("resolveSaveOutcome", () => {
  it("成功回执为已保存", () => {
    expect(resolveSaveOutcome({ ok: true })).toEqual({
      status: "saved",
    });
  });

  it("pending 回执为待确认，不当作失败", () => {
    const outcome = resolveSaveOutcome({
      ok: false,
      pending: true,
      error: "保存超时，结果未确认",
    });

    expect(outcome.status).toBe("unknown");
    expect(outcome.error).toBe("保存超时，结果未确认");
  });

  it("只有明确失败可重试，缺失或无结论的回执须对账", () => {
    expect(resolveSaveOutcome({ ok: false, error: "网络错误" })).toEqual(
      { status: "failed", error: "网络错误" }
    );
    expect(resolveSaveOutcome(undefined).status).toBe("unknown");
    expect(resolveSaveOutcome({}).status).toBe("unknown");
    expect(resolveSaveOutcome({ pending: true, chromeDownloadId: 0 })).toMatchObject({
      status: "unknown", chromeDownloadId: 0,
    });
  });
});

describe("exportFilenamePattern", () => {
  it("匹配声明文件名与 Chrome 去重后缀", () => {
    const pattern = new RegExp(
      exportFilenamePattern("VideoDownloader/movie.mp4")
    );

    expect(pattern.test("VideoDownloader/movie.mp4")).toBe(true);
    expect(pattern.test("VideoDownloader/movie (1).mp4")).toBe(true);
    expect(pattern.test("C:\\Downloads\\VideoDownloader\\movie (12).mp4")).toBe(
      true
    );
    expect(pattern.test("VideoDownloader/movie.mp4.part")).toBe(false);
    expect(pattern.test("VideoDownloader/other.mp4")).toBe(false);
  });

  it("转义正则元字符", () => {
    const pattern = new RegExp(
      exportFilenamePattern("VideoDownloader/a+b (2024).mp4")
    );

    expect(pattern.test("VideoDownloader/a+b (2024).mp4")).toBe(true);
    expect(pattern.test("VideoDownloader/aab (2024).mp4")).toBe(false);
  });
});

describe("reconcileExportAttempt", () => {
  const extensionId = "test-extension";
  const attemptUrl = `blob:chrome-extension://${extensionId}/this-attempt`;
  const item = { id: 41, state: "complete" as const, url: attemptUrl, byExtensionId: extensionId,
    filename: "C:\\Downloads\\同名 (2).mp4" };

  it("只采用原始 URL 完全匹配且由本扩展发起的唯一记录", () => {
    expect(reconcileExportAttempt([
      { ...item, id: 40, url: `${attemptUrl}-previous` },
      { ...item, id: 42, byExtensionId: "other-extension" },
      item,
    ], attemptUrl, extensionId)).toEqual({
      status: "saved", chromeDownloadId: 41, actualFilename: "同名 (2).mp4",
    });
  });

  it("没有记录、多条匹配或来源不可信时都保持待确认", () => {
    for (const records of [[], [{ ...item, url: `${attemptUrl}/` }], [{ ...item, byExtensionId: undefined }],
      [item, { ...item, id: 42 }], [{ ...item, id: undefined }]]) {
      expect(reconcileExportAttempt(records, attemptUrl, extensionId).status).toBe("pending");
    }
  });

  it("匹配到进行中或中断的尝试时仍返回其可信下载 ID", () => {
    expect(reconcileExportAttempt([{ ...item, state: "in_progress" }], attemptUrl, extensionId))
      .toEqual({ status: "pending", chromeDownloadId: 41 });
    expect(reconcileExportAttempt([{ ...item, state: "interrupted" }], attemptUrl, extensionId))
      .toMatchObject({ status: "failed", chromeDownloadId: 41 });
  });
});

describe("classifyReconcileDownloads", () => {
  it("已完成优先判定为已保存，避免重复保存", () => {
    expect(
      classifyReconcileDownloads([
        { id: 2, state: "in_progress" },
        { id: 1, state: "complete" },
      ])
    ).toEqual({ status: "saved" });
  });

  it("仍在下载时保持待确认", () => {
    expect(
      classifyReconcileDownloads([{ id: 3, state: "in_progress" }])
    ).toEqual({ status: "pending" });
  });

  it("中断或无记录判定为可重试失败", () => {
    expect(
      classifyReconcileDownloads([
        { id: 4, state: "interrupted", error: "NETWORK_FAILED" },
      ])
    ).toEqual({
      status: "failed",
      error: "NETWORK_FAILED",
    });

    expect(classifyReconcileDownloads([])).toEqual({
      status: "failed",
      error: "未找到保存记录，可重试保存",
    });
  });
});