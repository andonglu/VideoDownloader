import { describe, expect, it } from "vitest";

import type { HlsFetchResult, HlsMasterPlaylist, HlsMediaPlaylist } from "../types/hls";
import type { DetectedVideo } from "../types/video";
import {
  bulkItemFromDraft,
  bulkKindFor,
  countDraftsByPool,
  createBulkDraft,
  foldDuplicateDrafts,
  groupDraftsByTab,
  isLiveHlsPlaylist,
  selectionKey,
  summarizeBulkResponse,
  type BulkItemContext,
} from "./bulkSelection";

function video(patch: Partial<DetectedVideo> = {}): DetectedVideo {
  return {
    id: "v-1",
    url: "https://cdn.test/live/index.m3u8",
    kind: "hls",
    sources: ["network"],
    pageTitle: "",
    detectedAt: 1,
    updatedAt: 1,
    sizeStatus: "unknown",
    ...patch,
  };
}

function mediaPlaylist(patch: Partial<HlsMediaPlaylist> = {}): HlsMediaPlaylist {
  return {
    type: "media",
    url: "https://cdn.test/live/720p.m3u8",
    mediaSequence: 10,
    discontinuitySequence: 0,
    endList: false,
    independentSegments: false,
    segments: [
      {
        sequence: 10,
        duration: 6,
        title: "",
        uri: "seg10.ts",
        discontinuity: false,
        discontinuitySequence: 0,
        gap: false,
      },
    ],
    ...patch,
  };
}

function masterPlaylist(variantUri: string): HlsMasterPlaylist {
  return {
    type: "master",
    url: "https://cdn.test/live/index.m3u8",
    independentSegments: false,
    renditions: [],
    sessionKeys: [],
    variants: [
      { uri: "https://cdn.test/live/low.m3u8", bandwidth: 400_000, iframeOnly: false, attributes: {} },
      {
        uri: variantUri,
        bandwidth: 2_000_000,
        resolution: { width: 1280, height: 720 },
        iframeOnly: false,
        attributes: {},
      },
    ],
  };
}

function fetchResult(url: string, playlist: HlsFetchResult["playlist"]): HlsFetchResult {
  return { ok: true, url, playlist, fetchedAt: 1 };
}

function context(patch: Partial<BulkItemContext> = {}): BulkItemContext {
  return {
    hlsResults: new Map(),
    filenameDrafts: new Map(),
    selectedVariants: new Map(),
    selectedRepresentations: new Map(),
    ...patch,
  };
}

describe("bulkSelection 直播判定", () => {
  it("近期 PROGRAM-DATE-TIME 且无 ENDLIST 视为直播", () => {
    const playlist = mediaPlaylist({
      segments: [{
        sequence: 10,
        duration: 6,
        title: "",
        uri: "seg10.ts",
        discontinuity: false,
        discontinuitySequence: 0,
        gap: false,
        programDateTime: new Date(Date.now() - 60_000).toISOString(),
      }],
    });
    expect(isLiveHlsPlaylist(playlist)).toBe(true);
  });

  it("ENDLIST、显式 VOD 或过旧节目时间都按点播处理", () => {
    expect(isLiveHlsPlaylist(mediaPlaylist({ endList: true, playlistType: "VOD" }))).toBe(false);
    expect(isLiveHlsPlaylist(mediaPlaylist({ playlistType: "VOD" }))).toBe(false);
    expect(isLiveHlsPlaylist(mediaPlaylist({
      segments: [{
        sequence: 1,
        duration: 6,
        title: "",
        uri: "seg1.ts",
        discontinuity: false,
        discontinuitySequence: 0,
        gap: false,
        programDateTime: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      }],
    }))).toBe(false);
  });

  it("Master 清单按自动（或已选）变体判定，而不是主清单本身", () => {
    const result = new Map<string, HlsFetchResult>([
      ["https://cdn.test/live/index.m3u8", fetchResult("https://cdn.test/live/index.m3u8", masterPlaylist("https://cdn.test/live/720p.m3u8"))],
      ["https://cdn.test/live/720p.m3u8", fetchResult("https://cdn.test/live/720p.m3u8", mediaPlaylist({
        segments: [{
          sequence: 20,
          duration: 6,
          title: "",
          uri: "seg20.ts",
          discontinuity: false,
          discontinuitySequence: 0,
          gap: false,
          programDateTime: new Date(Date.now() - 30_000).toISOString(),
        }],
      }))],
    ]);

    expect(bulkKindFor(video(), result)).toBe("live");
    expect(bulkKindFor(video(), new Map())).toBe("hls");
  });
});

describe("bulkSelection 请求条目", () => {
  it("普通文件与 DASH 带上各自参数", () => {
    const file = createBulkDraft(5, video({ url: "https://cdn.test/a.mp4", kind: "file" }), new Map());
    expect(bulkItemFromDraft(file, context())).toEqual({
      url: "https://cdn.test/a.mp4",
      kind: "file",
      filenameStem: "a",
      filenameStemIsSuggested: true,
      tabId: 5,
    });

    const dashVideo = video({ url: "https://cdn.test/movie.mpd", kind: "dash" });
    const dash = createBulkDraft(5, dashVideo, new Map());
    expect(bulkItemFromDraft(dash, context({
      selectedRepresentations: new Map([
        [`${dashVideo.url}|video`, "v-720"],
        [`${dashVideo.url}|audio`, "a-128"],
      ]),
    }))).toEqual({
      url: dashVideo.url,
      kind: "dash",
      filenameStem: "movie",
      filenameStemIsSuggested: true,
      tabId: 5,
      videoRepresentationId: "v-720",
      audioRepresentationId: "a-128",
    });
  });

  it("HLS 使用所选变体，直播回落到自动变体", () => {
    const hlsVideo = video();
    const results = new Map<string, HlsFetchResult>([
      [hlsVideo.url, fetchResult(hlsVideo.url, masterPlaylist("https://cdn.test/live/720p.m3u8"))],
    ]);
    const draft = createBulkDraft(1, hlsVideo, results);

    expect(bulkItemFromDraft(draft, context({ hlsResults: results }))).toMatchObject({
      kind: "hls",
      variantUri: null,
    });

    expect(bulkItemFromDraft(draft, context({
      hlsResults: results,
      selectedVariants: new Map([[hlsVideo.url, "https://cdn.test/live/low.m3u8"]]),
    }))).toMatchObject({ kind: "hls", variantUri: "https://cdn.test/live/low.m3u8" });

    expect(bulkItemFromDraft({ ...draft, kind: "live" }, context({ hlsResults: results })))
      .toMatchObject({ kind: "live", variantUri: "https://cdn.test/live/720p.m3u8" });
  });

  it("文件名草稿优先于推荐名，并标记为手动名", () => {
    const file = createBulkDraft(1, video({ url: "https://cdn.test/a.mp4", kind: "file" }), new Map());
    const item = bulkItemFromDraft(file, context({
      filenameDrafts: new Map([["https://cdn.test/a.mp4", "  自定义名  "]]),
    }));
    expect(item.filenameStem).toBe("自定义名");
    expect(item.filenameStemIsSuggested).toBe(false);

    const blankDraft = bulkItemFromDraft(file, context({
      filenameDrafts: new Map([["https://cdn.test/a.mp4", "   "]]),
    }));
    expect(blankDraft.filenameStemIsSuggested).toBe(true);
  });

  it("仅音频（原格式）只对 hls / dash / mse 生效，live 与直链忽略", () => {
    const hlsVideo = video();
    const hlsDraft = createBulkDraft(1, hlsVideo, new Map());
    expect(bulkItemFromDraft(hlsDraft, context({
      audioOnlyUrls: new Set([hlsVideo.url]),
    }))).toMatchObject({ kind: "hls", audioOnly: true, variantUri: null });

    const dashVideo = video({ url: "https://cdn.test/movie.mpd", kind: "dash" });
    const dashDraft = createBulkDraft(1, dashVideo, new Map());
    expect(bulkItemFromDraft(dashDraft, context({
      audioOnlyUrls: new Set([dashVideo.url]),
      selectedRepresentations: new Map([
        [`${dashVideo.url}|video`, "v-720"],
        [`${dashVideo.url}|audio`, "a-128"],
      ]),
    }))).toMatchObject({
      kind: "dash",
      audioOnly: true,
      videoRepresentationId: null,
      audioRepresentationId: "a-128",
    });

    const mseVideo = video({ url: "https://cdn.test/mse.m4s", kind: "mse" });
    const mseDraft = createBulkDraft(1, mseVideo, new Map());
    expect(bulkItemFromDraft(mseDraft, context({
      audioOnlyUrls: new Set([mseVideo.url]),
    }))).toMatchObject({ kind: "mse", audioOnly: true });

    const liveDraft = { ...createBulkDraft(2, video({ url: "https://cdn.test/live.m3u8" }), new Map()), kind: "live" as const };
    expect(bulkItemFromDraft(liveDraft, context({
      audioOnlyUrls: new Set([liveDraft.video.url]),
    })).audioOnly).toBeUndefined();

    const fileDraft = createBulkDraft(1, video({ url: "https://cdn.test/a.mp4", kind: "file" }), new Map());
    expect(bulkItemFromDraft(fileDraft, context({
      audioOnlyUrls: new Set([fileDraft.video.url]),
    })).audioOnly).toBeUndefined();
  });
});

describe("bulkSelection 分池与回执", () => {
  const vod = createBulkDraft(1, video({ url: "https://cdn.test/a.m3u8" }), new Map());
  const live = { ...createBulkDraft(2, video({ url: "https://cdn.test/live.m3u8" }), new Map()), kind: "live" as const };
  const file = createBulkDraft(1, video({ url: "https://cdn.test/b.mp4", kind: "file" }), new Map());

  it("按标签页拆批并保留顺序", () => {
    const groups = groupDraftsByTab([vod, live, file]);
    expect([...groups.keys()]).toEqual([1, 2]);
    expect(groups.get(1)?.map((draft) => draft.video.url)).toEqual([vod.video.url, file.video.url]);
    expect(countDraftsByPool([vod, live, file])).toEqual({ vod: 2, live: 1 });
  });

  it("逐条回执保留顺序、失败原因与许可证码", () => {
    const drafts = [vod, live];
    const items = drafts.map((draft) => bulkItemFromDraft(draft, context()));
    const summary = summarizeBulkResponse(drafts, items, {
      ok: true,
      results: [
        { url: vod.video.url, ok: true, taskId: "hls-1" },
        { url: live.video.url, ok: false, error: "该功能需要会员", code: "LICENSE_REQUIRED" },
      ],
    });

    expect(summary.created).toBe(1);
    expect(summary.reused).toBe(0);
    expect(summary.succeededKeys).toEqual([selectionKey(1, vod.video.url)]);
    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0]).toMatchObject({
      tabId: 2,
      url: live.video.url,
      kind: "live",
      error: "该功能需要会员",
      code: "LICENSE_REQUIRED",
    });
  });

  it("复用回执计入「已存在」而不是新建", () => {
    const drafts = [vod, file];
    const items = drafts.map((draft) => bulkItemFromDraft(draft, context()));
    const summary = summarizeBulkResponse(drafts, items, {
      ok: true,
      results: [
        { url: vod.video.url, ok: true, taskId: "hls-1", reused: true },
        { url: file.video.url, ok: true, taskId: "direct-2" },
      ],
    });

    expect(summary).toMatchObject({ created: 1, reused: 1 });
    expect(summary.succeededKeys).toHaveLength(2);
  });

  it("整批拒绝或缺失回执时不推断成功", () => {
    const drafts = [vod];
    const items = drafts.map((draft) => bulkItemFromDraft(draft, context()));
    const rejected = summarizeBulkResponse(drafts, items, { ok: false, error: "无效的批量下载参数" });
    expect(rejected.created).toBe(0);
    expect(rejected.reused).toBe(0);
    expect(rejected.failed[0].error).toBe("无效的批量下载参数");

    const missing = summarizeBulkResponse(drafts, items, { ok: true, results: [] });
    expect(missing.failed[0].error).toBe("未收到该条回执");
  });
});

describe("bulkSelection 提交前去重", () => {
  it("按 url + kind 折叠跨标签页重复，保留首次出现并记录主键", () => {
    const same = video({ url: "https://cdn.test/a.mp4", kind: "file" });
    const first = createBulkDraft(1, same, new Map());
    const second = createBulkDraft(2, same, new Map());
    const other = createBulkDraft(2, video({ url: "https://cdn.test/b.mp4", kind: "file" }), new Map());
    // 同 URL 不同类型不算重复（kind 参与判定）。
    const hlsSameUrl = createBulkDraft(1, video({ url: "https://cdn.test/a.mp4", kind: "hls" }), new Map());

    const folded = foldDuplicateDrafts([first, second, other, hlsSameUrl]);

    expect(folded.drafts.map((draft) => `${draft.tabId}:${draft.video.url}|${draft.kind}`)).toEqual([
      "1:https://cdn.test/a.mp4|file",
      "2:https://cdn.test/b.mp4|file",
      "1:https://cdn.test/a.mp4|hls",
    ]);
    expect(folded.mergedCount).toBe(1);
    expect(folded.primaryKeyByKey.get(selectionKey(2, same.url))).toBe(selectionKey(1, same.url));
    expect(folded.primaryKeyByKey.get(selectionKey(1, same.url))).toBe(selectionKey(1, same.url));
  });

  it("没有重复时不改变顺序", () => {
    const drafts = [
      createBulkDraft(1, video({ url: "https://cdn.test/a.mp4", kind: "file" }), new Map()),
      createBulkDraft(2, video({ url: "https://cdn.test/b.m3u8" }), new Map()),
    ];
    const folded = foldDuplicateDrafts(drafts);
    expect(folded.drafts).toEqual(drafts);
    expect(folded.mergedCount).toBe(0);
  });
});
