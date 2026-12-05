import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { HlsDownloadTask, HlsExportState } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import { HlsDownloadStatus, LiveRecordingStatus, hlsOutputAction } from "./VideoCard";

const common = {
  id: "hls-1",
  tabId: 1,
  sourceUrl: "https://example.test/stream.m3u8",
  url: "https://example.test/stream.m3u8",
  bytes: 188,
  retries: 0,
  startedAt: 1,
  updatedAt: 2,
} as const;

const vod: HlsDownloadTask = {
  ...common, status: "completed", sourceFormat: "ts", total: 1, completed: 1, failed: 0,
};
const live: LiveRecordingTask = {
  ...common, id: "live-1", status: "stopped", sourceFormat: "ts", kind: "live",
  segments: 1, audioSegments: 0, lastMediaSequence: 4, refreshes: 1, hasAudio: false,
};

const noop = () => {};

const renderVod = (task: HlsDownloadTask) =>
  renderToStaticMarkup(createElement(HlsDownloadStatus, { task, onAction: noop }));
const renderLive = (task: LiveRecordingTask) =>
  renderToStaticMarkup(createElement(LiveRecordingStatus, { task, onAction: noop }));

describe("HLS Popup 输出格式", () => {
  it("只在点播完成或有分片的直播结束后提供输出选择", () => {
    for (const task of [vod, live, { ...live, stopReason: "endlist" as const }]) {
      expect(hlsOutputAction(task)).toEqual({ format: "original", canChoose: true, retry: false });
    }
    expect(renderVod(vod)).toContain("保存原格式");
    expect(renderVod(vod)).toContain("MP4（转封装）");
    expect(renderLive({ ...live, stopReason: "user" })).toContain("保存原格式");
    expect(renderLive({ ...live, stopReason: "endlist" })).toContain("保存原格式");
    expect(renderLive({ ...live, segments: 0 })).not.toContain("hls-download-merge");
    expect(hlsOutputAction({ ...live, status: "recording" }, true)).toBeNull();
    expect(hlsOutputAction({ ...vod, status: "downloading" }, true)).toBeNull();
  });

  it("不为 fMP4、未知来源或带独立音轨的任务提供 MP4 选择", () => {
    expect(hlsOutputAction({ ...vod, sourceFormat: "fmp4" }, true)?.canChoose).toBe(false);
    expect(hlsOutputAction({ ...live, sourceFormat: undefined }, true)?.canChoose).toBe(false);
    expect(hlsOutputAction({ ...live, hasAudio: true }, true)?.canChoose).toBe(false);
    expect(hlsOutputAction({
      ...vod,
      audio: {
        groupId: "audio", name: "Audio", url: vod.url, status: "completed",
        total: 1, completed: 1, bytes: 10, updatedAt: 2,
      },
    }, true)?.canChoose).toBe(false);
  });

  it("恢复已选择的格式，并允许生成失败或派发前失败后重试", () => {
    const task = { ...vod, outputFormat: "mp4" as const };
    const failed = { ...task, merge: { status: "failed" as const, updatedAt: 3 } };
    expect(hlsOutputAction(failed, true)).toEqual({ format: "mp4", canChoose: true, retry: true });
    expect(renderVod(failed)).toContain("重试保存 MP4");
    expect(hlsOutputAction({
      ...task,
      merge: { status: "merged", updatedAt: 3 },
      export: { status: "failed", updatedAt: 3 },
    }, true)).toEqual({ format: "mp4", canChoose: true, retry: true });
    expect(hlsOutputAction({ ...task, merge: { status: "merging", updatedAt: 3 } }, true)).toBeNull();
  });

  it("派发后不允许改选，包括旧版仅保存文件名的失败记录", () => {
    const exports: HlsExportState[] = [
      { status: "saving", updatedAt: 3 },
      { status: "unknown", updatedAt: 3 },
      { status: "saved", updatedAt: 3 },
      { status: "failed", startedAt: 3, updatedAt: 3 },
      { status: "failed", filename: "legacy.ts", updatedAt: 3 },
    ];
    for (const state of exports) {
      expect(hlsOutputAction({ ...vod, export: state }, true)).toBeNull();
      expect(hlsOutputAction({ ...live, audioExport: state }, true)).toBeNull();
    }
    const markup = renderLive({
      ...live, merge: { status: "merged", updatedAt: 3 }, export: exports[1],
    });
    expect(markup).toContain("保存结果待确认");
    expect(markup).toContain("hls-download-retry-save");
    expect(markup).not.toContain("hls-download-merge");
  });
});
