import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DashDownloadTask } from "../types/dash";
import type { HlsDownloadTask, HlsExportState } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import type { DirectDownloadTask } from "../types/task";
import {
  DashDownloadStatus,
  DirectDownloadStatus,
  HlsDownloadStatus,
  LiveRecordingStatus,
  hlsOutputAction,
  showSavedDownload,
} from "./VideoCard";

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
      expect(hlsOutputAction(task)).toEqual({
        format: "original", originalLabel: "原格式（TS）", canChoose: true, retry: false, offerOriginalTs: false,
      });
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
    expect(hlsOutputAction(failed, true)).toMatchObject({ format: "mp4", canChoose: true, retry: true, offerOriginalTs: false });
    expect(renderVod(failed)).toContain("重试保存 MP4");
    expect(hlsOutputAction({
      ...task,
      merge: { status: "merged", updatedAt: 3 },
      export: { status: "failed", updatedAt: 3 },
    }, true)).toMatchObject({ format: "mp4", canChoose: true, retry: true, offerOriginalTs: false });
    expect(hlsOutputAction({ ...task, merge: { status: "merging", updatedAt: 3 } }, true)).toBeNull();
  });

  it("点播和直播只在明确的 TS 转封装失败后提供独立兜底", () => {
    const fallback = "保存原始 TS（无需重新下载）";
    const mp4 = { outputFormat: "mp4" as const };
    const failure = { status: "failed" as const, updatedAt: 3, failureStage: "transmux" as const };
    for (const task of [vod, live]) {
      expect(hlsOutputAction({ ...task, ...mp4, merge: failure })).toMatchObject({
        offerOriginalTs: true, canChoose: false, format: "mp4",
      });
      expect(hlsOutputAction({ ...task, ...mp4, export: failure })?.offerOriginalTs).toBe(true);
      expect(hlsOutputAction({ ...task, ...mp4, sourceFormat: "fmp4", merge: failure })?.offerOriginalTs).toBe(false);
      expect(hlsOutputAction({ ...task, ...mp4, merge: failure, export: { status: "failed", updatedAt: 4 } })?.offerOriginalTs).toBe(false);
      expect(hlsOutputAction({ ...task, ...mp4, merge: failure, export: { ...failure, chromeDownloadId: 77 } })).toBeNull();
    }
    expect(renderVod({ ...vod, ...mp4, merge: failure })).toContain(fallback);
    expect(renderLive({ ...live, ...mp4, merge: failure })).toContain(fallback);
    expect(renderLive({ ...live, ...mp4, merge: failure, hasAudio: true })).not.toContain(fallback);
    expect(renderVod({ ...vod, sourceFormat: "fmp4" })).not.toContain("原格式（TS）");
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
    expect(markup).toContain("确认保存结果");
    expect(markup).toContain("hls-download-confirm-save");
    expect(markup).not.toContain("hls-download-export");
    expect(markup).not.toContain("hls-download-merge");
  });
});

describe("保存产物", () => {
  const videoReceipt: HlsExportState = {
    status: "saved", filename: "VideoDownloader/video.ts", actualFilename: "video (1).ts",
    chromeDownloadId: 17, updatedAt: 3,
  };
  const audioReceipt: HlsExportState = {
    status: "saved", filename: "VideoDownloader/audio.aac", actualFilename: "audio (2).aac",
    chromeDownloadId: 18, updatedAt: 3,
  };

  it("HLS 点播和直播独立展示视频、音轨的实际名称及定位入口", () => {
    for (const markup of [
      renderVod({ ...vod, export: videoReceipt, audioExport: audioReceipt }),
      renderLive({ ...live, hasAudio: true, export: videoReceipt, audioExport: audioReceipt }),
    ]) {
      expect(markup).toContain('data-save-product="video" data-save-status="saved"');
      expect(markup).toContain('data-save-product="audio" data-save-status="saved"');
      expect(markup).toMatch(/data-save-actual-filename="true">video \(1\)\.ts/);
      expect(markup).toMatch(/data-save-actual-filename="true">audio \(2\)\.aac/);
      expect(markup).not.toContain("data-save-requested-filename");
      expect(markup.match(/在文件夹中显示/g)).toHaveLength(2);
    }
  });

  it("旧 DASH 记录只标请求名且不能定位；待确认音轨不借用视频的 ID", () => {
    const task: DashDownloadTask = {
      ...common, id: "dash-1", status: "completed",
      video: { completed: 1, total: 1, failed: 0, bytes: 188 },
      export: { status: "saved", filename: "VideoDownloader/legacy.mp4", updatedAt: 3 },
    };
    const legacy = renderToStaticMarkup(createElement(DashDownloadStatus, { task, onAction: noop }));
    expect(legacy).toContain("已保存");
    expect(legacy).toContain('视频文件（请求名）：<span data-save-requested-filename="true">VideoDownloader/legacy.mp4');
    expect(legacy).not.toContain("data-save-actual-filename");
    expect(legacy).not.toContain("在文件夹中显示");

    const mixed = renderLive({
      ...live, export: videoReceipt, audioExport: { ...audioReceipt, status: "unknown" },
    });
    expect(mixed).toContain('data-save-product="audio" data-save-status="unknown"');
    expect(mixed.match(/在文件夹中显示/g)).toHaveLength(1);
  });

  it("直链复用已完成任务的实际名称和下载 ID", () => {
    const task: DirectDownloadTask = {
      ...common, id: "file-1", status: "completed", filename: "movie (1).mp4", chromeDownloadId: 19,
    };
    const markup = renderToStaticMarkup(createElement(DirectDownloadStatus, { task, onAction: noop }));
    expect(markup).toContain('data-direct-task="file-1"');
    expect(markup).toContain('data-chrome-download-id="19"');
    expect(markup).toContain('data-save-product="direct" data-save-status="saved"');
    expect(markup).toContain('data-save-actual-filename="true">movie (1).mp4');
    expect(markup).toContain("在文件夹中显示");
  });
});

describe("按下载 ID 定位", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("分别查询和打开视频、音轨各自的下载 ID", async () => {
    const search = vi.fn(async ({ id }) => [{ id, state: "complete", exists: true }]);
    const show = vi.fn();
    vi.stubGlobal("chrome", { downloads: { search, show } });

    expect(await showSavedDownload(17)).toBe(true);
    expect(await showSavedDownload(18)).toBe(true);
    expect(search.mock.calls).toEqual([[{ id: 17 }], [{ id: 18 }]]);
    expect(show.mock.calls).toEqual([[17], [18]]);
  });

  it.each([
    [],
    [{ id: 17, state: "complete", exists: false }],
    [{ id: 17, state: "interrupted", exists: true }],
    [{ id: 18, state: "complete", exists: true, filename: "video (1).ts" }],
  ].map((items) => ({ items })))("记录不可定位时不调用 show：$items", async ({ items }) => {
    const search = vi.fn().mockResolvedValue(items);
    const show = vi.fn();
    vi.stubGlobal("chrome", { downloads: { search, show } });

    expect(await showSavedDownload(17)).toBe(false);
    expect(search.mock.calls).toEqual([[{ id: 17 }]]);
    expect(show).not.toHaveBeenCalled();
  });

  it("原生查询或定位异常时返回无法定位", async () => {
    const search = vi.fn()
      .mockRejectedValueOnce(new Error("search failed"))
      .mockResolvedValueOnce([{ id: 17, state: "complete", exists: true }]);
    const show = vi.fn(() => { throw new Error("show failed"); });
    vi.stubGlobal("chrome", { downloads: { search, show } });

    expect(await showSavedDownload(17)).toBe(false);
    expect(show).not.toHaveBeenCalled();
    expect(await showSavedDownload(17)).toBe(false);
    expect(show.mock.calls).toEqual([[17]]);
  });
});
