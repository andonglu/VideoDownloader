import { describe, expect, it } from "vitest";

import type { DirectDownloadTask } from "../types/task";
import {
  applyChromeItemToTask,
  isDirectFreeStatus,
  isDirectTerminalStatus,
  mapChromeDownloadStatus,
} from "./directChrome";

function task(
  patch: Partial<DirectDownloadTask> = {}
): DirectDownloadTask {
  return {
    id: "file-1",
    tabId: 4,
    sourceUrl: "https://cdn.test/a.mp4",
    status: "downloading",
    bytes: 10,
    startedAt: 1,
    updatedAt: 2,
    ...patch,
  };
}

describe("mapChromeDownloadStatus", () => {
  it("把浏览器下载状态映射为 Direct 任务状态", () => {
    expect(mapChromeDownloadStatus({ state: "in_progress" })).toBe(
      "downloading"
    );
    expect(
      mapChromeDownloadStatus({ state: "in_progress", paused: true })
    ).toBe("paused");
    expect(mapChromeDownloadStatus({ state: "complete" })).toBe(
      "completed"
    );
    expect(
      mapChromeDownloadStatus({
        state: "interrupted",
        error: "USER_CANCELED",
      })
    ).toBe("canceled");
    expect(
      mapChromeDownloadStatus({
        state: "interrupted",
        error: "NETWORK_FAILED",
      })
    ).toBe("failed");
  });
});

describe("applyChromeItemToTask", () => {
  it("写入进度、文件名，并在完成后清除错误", () => {
    const updated = applyChromeItemToTask(
      task({ error: "临时错误", filename: "old.mp4" }),
      {
        id: 88,
        state: "complete",
        bytesReceived: 2048,
        totalBytes: 2048,
        filename: "C:\\\\Users\\\\lu\\\\Downloads\\\\VideoDownloader\\\\a.mp4",
      },
      99
    );

    expect(updated).toMatchObject({
      chromeDownloadId: 88,
      status: "completed",
      bytes: 2048,
      totalBytes: 2048,
      filename: "a.mp4",
      error: undefined,
      updatedAt: 99,
    });
  });
});

describe("Direct 槽位释放状态", () => {
  it("暂停与终态会让出点播槽，下载中和排队不会", () => {
    expect(isDirectFreeStatus("paused")).toBe(true);
    expect(isDirectTerminalStatus("completed")).toBe(true);
    expect(isDirectFreeStatus("downloading")).toBe(false);
    expect(isDirectFreeStatus("queued")).toBe(false);
  });
});
