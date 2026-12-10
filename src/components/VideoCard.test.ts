import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DashDownloadTask, DashFetchResult } from "../types/dash";
import type { HlsDownloadTask, HlsExportState } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import type { DirectDownloadTask } from "../types/task";
import type { LicenseTier } from "../types/license";
import {
  DashDownloadStatus,
  DirectDownloadStatus,
  HlsDownloadStatus,
  LiveRecordingStatus,
  PendingTsExportCancels,
  StreamOriginalTs,
  VideoCard,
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

const renderVod = (task: HlsDownloadTask, licenseTier: LicenseTier = "member") =>
  renderToStaticMarkup(createElement(HlsDownloadStatus, { task, onAction: noop, licenseTier }));
const renderLive = (task: LiveRecordingTask, licenseTier: LicenseTier = "member") =>
  renderToStaticMarkup(createElement(LiveRecordingStatus, { task, onAction: noop, licenseTier }));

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

describe("HLS Popup 取消转封装", () => {
  const attempt = { id: "attempt-1", cancellable: true };
  const rows = [
    { engine: "hls", task: vod, render: (changes: Partial<HlsDownloadTask>, pending = new Map<string, string>()) =>
      renderToStaticMarkup(createElement(PendingTsExportCancels.Provider, { value: pending },
        createElement(HlsDownloadStatus, { task: { ...vod, ...changes }, onAction: noop, licenseTier: "member" }))) },
    { engine: "live", task: live, render: (changes: Partial<LiveRecordingTask>, pending = new Map<string, string>()) =>
      renderToStaticMarkup(createElement(PendingTsExportCancels.Provider, { value: pending },
        createElement(LiveRecordingStatus, { task: { ...live, ...changes }, onAction: noop, licenseTier: "member" }))) },
  ];

  it.each(rows)("$engine 只在运行时允许取消时显示按钮，且收尾前不提供其他任务操作", ({ render }) => {
    expect(render({ merge: { status: "merging", updatedAt: 3 } })).not.toContain("取消转封装");
    const merged = { status: "merged", updatedAt: 3 } as const;
    const active = render({ tsExportAttempt: attempt, merge: merged });
    expect(active).toContain('hls-download-cancel-ts-export">取消转封装</button>');
    expect(active).not.toMatch(/hls-download-(merge|delete|export|retry-save|save-original-ts)/);

    const closing = render({ tsExportAttempt: { ...attempt, cancellable: false }, merge: merged });
    expect(closing).not.toContain("hls-download-actions");
    expect(render({ outputFormat: "mp4" })).toContain("保存 MP4");
  });

  it.each(rows)("$engine 有待完成的取消时，仅禁用同一引擎、任务和尝试的取消按钮", ({ engine, task, render }) => {
    const pending = new Map([[`${engine}:${task.id}`, attempt.id]]);
    expect(render({ tsExportAttempt: attempt }, pending))
      .toContain('hls-download-cancel-ts-export" disabled="">正在取消转封装…</button>');
    expect(render({ tsExportAttempt: { ...attempt, id: "attempt-2" } }, pending))
      .toContain('hls-download-cancel-ts-export">取消转封装</button>');
    const other = new Map([[`${engine === "hls" ? "live" : "hls"}:${task.id}`, attempt.id], [`${engine}:other`, attempt.id]]);
    expect(render({ tsExportAttempt: attempt }, other))
      .toContain('hls-download-cancel-ts-export">取消转封装</button>');
    expect(render({ tsExportAttempt: { ...attempt, cancellable: false } }, pending))
      .not.toContain("hls-download-actions");
    expect(render({ outputFormat: "mp4" }, pending)).toContain("保存 MP4");
  });

  it.each(rows)("$engine 明确的转封装失败仍显示错误和原始 TS 兜底", ({ render }) => {
    const markup = render({
      outputFormat: "mp4",
      merge: { status: "failed", failureStage: "transmux", updatedAt: 3, error: "超出输出预算" },
    });
    expect(markup).toContain("合并失败：超出输出预算");
    expect(markup).toContain("保存原始 TS（无需重新下载）");
    expect(markup).not.toContain("取消转封装");
  });
});

describe("流式保存原始 TS", () => {
  const streamButton = 'hls-download-stream-original-ts">流式保存原始 TS</button>';
  const rows = [
    {
      engine: "hls", id: vod.id,
      render: (changes: Partial<HlsDownloadTask>) => createElement(HlsDownloadStatus, { task: { ...vod, ...changes }, onAction: noop, licenseTier: "member" }),
      ineligible: ([
        { status: "downloading" }, { completed: 0 },
        { audio: { groupId: "audio", name: "Audio", url: vod.url, status: "completed", total: 1, completed: 1, bytes: 10, updatedAt: 2 } },
      ] satisfies Partial<HlsDownloadTask>[]).map((changes) => createElement(HlsDownloadStatus, { task: { ...vod, ...changes }, onAction: noop, licenseTier: "member" })),
    },
    {
      engine: "live", id: live.id,
      render: (changes: Partial<LiveRecordingTask>) => createElement(LiveRecordingStatus, { task: { ...live, ...changes }, onAction: noop, licenseTier: "member" }),
      ineligible: ([
        { status: "recording" }, { segments: 0 }, { hasAudio: true },
      ] satisfies Partial<LiveRecordingTask>[]).map((changes) => createElement(LiveRecordingStatus, { task: { ...live, ...changes }, onAction: noop, licenseTier: "member" })),
    },
  ];
  const renderControls = (child: ReturnType<(typeof rows)[number]["render"]>, pending = new Set<string>(), cancels = new Map<string, string>()) =>
    renderToStaticMarkup(createElement(StreamOriginalTs.Provider, { value: { onStart: noop, pending } },
      createElement(PendingTsExportCancels.Provider, { value: cancels }, child)));

  it.each(rows)("$engine 预筛任务并保留普通保存和转封装失败兜底", ({ render, ineligible }) => {
    const ready = renderControls(render({}));
    expect(ready).toContain(streamButton);
    expect(ready).toContain("仅限单轨 TS（可含音视频）；不支持 fMP4、独立音轨、缺片或断点。");
    expect(ready).toContain("保存原格式");
    const fallback = renderControls(render({
      outputFormat: "mp4", merge: { status: "failed", failureStage: "transmux", updatedAt: 3 },
    }));
    expect(fallback).toContain(streamButton);
    expect(fallback).toContain("保存原始 TS（无需重新下载）");
    for (const child of [...ineligible, render({ sourceFormat: "fmp4" }), render({ sourceFormat: undefined }), render({ bytes: 0 })]) {
      expect(renderControls(child)).not.toContain(streamButton);
    }
    expect(renderControls(render({ merge: { status: "merging", updatedAt: 3 } }))).not.toContain(streamButton);
  });

  it.each(rows)("$engine 复用保存结果，失败允许手动重试，未知保留确认入口", ({ render }) => {
    for (const status of ["saving", "saved", "unknown", "failed"] as const) {
      const markup = renderControls(render({ export: { status, startedAt: 3, filename: "original.ts", updatedAt: 4, error: "写入失败" } }));
      expect(markup).toContain(`data-save-status="${status}"`);
      if (status === "failed") {
        expect(markup).toContain("保存失败：写入失败");
        expect(markup).toContain(streamButton);
      } else {
        expect(markup).not.toContain(streamButton);
      }
      if (status === "unknown") expect(markup).toContain("确认保存结果");
    }
  });

  it.each(rows)("$engine 等待和收尾不暴露旧操作，取消只针对当前流式尝试", ({ engine, id, render }) => {
    const key = `${engine}:${id}`;
    const pending = new Set([key]);
    const waiting = renderControls(render({}), pending);
    expect(waiting).toContain("正在处理流式保存请求");
    expect(waiting).not.toContain("hls-download-actions");
    expect(renderControls(render({}), new Set([`other:${id}`]))).toContain(streamButton);

    const attempt = { id: "stream-attempt", mode: "stream", cancellable: true } as const;
    const active = render({ tsExportAttempt: attempt });
    const working = renderControls(active, pending);
    expect(working).toContain("正在流式保存原始 TS");
    expect(working).toContain('hls-download-cancel-ts-export">取消流式保存</button>');
    expect(working).not.toMatch(/hls-download-(merge|delete|export|retry-save|save-original-ts|stream-original-ts)|取消转封装/);
    expect(renderControls(active, pending, new Map([[key, attempt.id]])))
      .toContain('hls-download-cancel-ts-export" disabled="">正在取消流式保存…</button>');

    const closing = renderControls(render({ tsExportAttempt: { ...attempt, cancellable: false } }));
    expect(closing).toContain("流式保存正在收尾");
    expect(closing).not.toContain("hls-download-actions");
  });
});

describe("免费版功能提示", () => {
  it("free 时 MP4 选项禁用，历史 MP4 重试按钮禁用并提示", () => {
    const markup = renderVod(vod, "free");
    expect(markup).toContain('<option value="mp4" disabled="">MP4（转封装，需会员）</option>');
    expect(markup).toContain("保存原格式");
    const failed = { ...vod, outputFormat: "mp4" as const, merge: { status: "failed" as const, updatedAt: 3 } };
    const retry = renderVod(failed, "free");
    expect(retry).toContain('hls-download-merge" disabled="">重试保存 MP4</button>');
    expect(retry).toContain("MP4 转封装需会员，请在「会员」面板激活密钥。");
    expect(renderVod(failed, "member")).toContain('hls-download-merge">重试保存 MP4</button>');
    expect(renderVod(vod, "premium")).toContain('<option value="mp4">MP4（转封装）</option>');
  });

  it("free 时点播与直播的历史 MP4 重新导出/重试保存禁用", () => {
    const exportFailed = { status: "failed" as const, chromeDownloadId: 9, updatedAt: 4 };
    const changes = { outputFormat: "mp4" as const, merge: { status: "merged" as const, updatedAt: 3 }, export: exportFailed };
    expect(renderVod({ ...vod, ...changes }, "free")).toContain('hls-download-export" disabled="" title="MP4 转封装需会员"');
    expect(renderLive({ ...live, ...changes }, "free")).toContain('hls-download-retry-save" disabled="" title="MP4 转封装需会员"');
    expect(renderVod({ ...vod, ...changes }, "member")).toContain('hls-download-export">');
    expect(renderLive({ ...live, ...changes }, "member")).toContain('hls-download-retry-save">');
  });
});

describe("纯音频 DASH", () => {
  const url = "https://example.test/stream.mpd";
  const audioRep = {
    id: "audio-1", bandwidth: 128_000, baseUrl: url, mimeType: "audio/mp4",
    segments: [{ number: 1, time: 0, duration: 4, uri: "https://example.test/audio-1.m4s" }],
    contentProtection: [],
  };
  const manifest = {
    url, type: "static" as const, mediaPresentationDuration: 4,
    periods: [{ adaptations: [{ contentType: "audio", representations: [audioRep] }] }],
  };
  const audioTask: DashDownloadTask = {
    ...common, id: "dash-audio-1", sourceUrl: url, status: "downloading",
    video: { total: 0, completed: 0, failed: 0, bytes: 0 },
    audio: { total: 4, completed: 1, failed: 0, bytes: 188 },
  };
  const renderDash = (task: DashDownloadTask) =>
    renderToStaticMarkup(createElement(DashDownloadStatus, { task, onAction: noop }));
  const renderCard = (dashResult?: DashFetchResult, dashTask?: DashDownloadTask, filenameDraft?: string) =>
    renderToStaticMarkup(createElement(VideoCard, {
      video: {
        id: url, url, kind: "dash", sizeStatus: "unknown", sources: ["performance"],
        pageTitle: "DASH", videoTitle: "推荐标题", detectedAt: 1, updatedAt: 2,
      },
      filenameDraft, onFilenameDraftChange: noop,
      downloading: false, onDownload: noop, hlsResults: new Map(), selectedVariantUri: null,
      onSelectVariant: noop, onRequestPlaylist: noop, dashResult, dashTask, onDashTaskAction: noop,
      selectedRepresentations: new Map([[`${url}|audio`, audioRep.id]]), onSelectRepresentation: noop,
      onTaskAction: noop, onLiveRecord: noop, onLiveAction: noop, licenseTier: "member",
    }));

  it("显示推荐基名或手改名，清空时仍显示推荐提示", () => {
    const defaultMarkup = renderCard();
    expect(defaultMarkup).toContain("文件名（不含扩展名）");
    expect(defaultMarkup).toContain('value="推荐标题"');
    expect(defaultMarkup).not.toContain("恢复推荐名");

    const editedMarkup = renderCard(undefined, undefined, "手动命名");
    expect(editedMarkup).toContain('value="手动命名"');
    expect(editedMarkup).toContain("恢复推荐名");

    const clearedMarkup = renderCard(undefined, undefined, "");
    expect(clearedMarkup).toContain('value=""');
    expect(clearedMarkup).toContain('placeholder="推荐标题"');
  });

  it("纯音频卡片保留 DASH 与音轨选择，不显示视频轨或分辨率", () => {
    const markup = renderCard({ ok: true, url, fetchedAt: 2, manifest });
    expect(markup).toContain('class="video-kind">DASH');
    expect(markup).toContain('class="video-meta">纯音频');
    expect(markup).toContain('data-dash-track="audio" data-representation-id="__auto__"');
    expect(markup).toContain('class="dash-track is-selected" data-dash-track="audio" data-representation-id="audio-1"');
    expect(markup).not.toMatch(/分辨率未知|视频 0|没有视频轨道|data-dash-track="video"/);
  });

  it.each(["audio", "video"])("%s SegmentBase 轨道仍渲染轨道行，不再展示分片明细", (kind) => {
    const uri = "https://example.test/track.mp4";
    const initializationRange = { start: 0, end: 99 };
    const pendingManifest = {
      ...manifest,
      periods: [{ adaptations: [{
        contentType: kind,
        representations: [{
          ...audioRep, mimeType: `${kind}/mp4`, segments: [],
          init: { uri, byteRange: initializationRange },
          segmentBase: { uri, indexRange: { start: 100, end: 199 }, initializationRange },
        }],
      }] }],
    };
    const markup = renderCard({ ok: true, url, fetchedAt: 2, manifest: pendingManifest });
    expect(markup).toContain(`data-dash-track="${kind}"`);
    expect(markup).not.toMatch(/个分片|待解析索引|分片（/);
  });

  it("没有清单时仍可从持久化任务显示纯音频和音轨进度", () => {
    const markup = renderCard(undefined, audioTask);
    expect(markup).toContain('class="video-meta">纯音频');
    expect(markup).toContain("音频 1/4");
    expect(markup).not.toMatch(/分辨率未知|视频 0\/0/);
  });

  it("共用状态按音轨计算进度，并保留 M4A 保存反馈和定位入口", () => {
    const progress = renderDash(audioTask);
    expect(progress).toContain("音频 1/4");
    expect(progress).toContain('style="width:25%"');
    expect(progress).not.toContain("视频 0/0");

    const completed: DashDownloadTask = {
      ...audioTask, status: "completed", audio: { ...audioTask.audio!, completed: 4 },
      merge: { status: "merged", updatedAt: 3, segmentCount: 4 },
    };
    const saved = renderDash({
      ...completed, export: { status: "saved", actualFilename: "stream (1).m4a", chromeDownloadId: 21, updatedAt: 4 },
    });
    expect(saved).toContain("· M4A · 已保存");
    expect(saved).toContain('data-save-product="audio" data-save-status="saved"');
    expect(saved).toContain('音频文件：<span data-save-actual-filename="true">stream (1).m4a');
    expect(saved).toContain("在文件夹中显示");
    expect(saved).not.toMatch(/视频文件|· MP4/);
    expect(renderDash({ ...completed, export: { status: "unknown", updatedAt: 4 } }))
      .toContain("保存结果待确认");
  });

  it("正常视频卡片仍显示清晰度，双轨和纯视频任务保留各自进度", () => {
    const withVideo = {
      ...manifest,
      periods: [{ adaptations: [...manifest.periods[0].adaptations, {
        contentType: "video", representations: [{ ...audioRep, id: "video-1", mimeType: "video/mp4", width: 1920, height: 1080 }],
      }] }],
    };
    const markup = renderCard({ ok: true, url, fetchedAt: 2, manifest: withVideo });
    expect(markup).toContain('class="video-meta">1920×1080');
    expect(markup).toContain('data-dash-track="video"');
    expect(markup).not.toContain("纯音频");

    const dual = { ...audioTask, video: { total: 4, completed: 2, failed: 0, bytes: 256 } };
    expect(renderDash(dual)).toContain("视频 2/4 · 音频 1/4");
    const videoOnly = renderDash({ ...dual, audio: undefined });
    expect(videoOnly).toContain("视频 2/4");
    expect(videoOnly).not.toContain("音频");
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
