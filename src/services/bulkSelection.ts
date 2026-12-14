/**
 * 批量选择与回执汇总的纯逻辑（阶段 1，C-B / FE-2 / FE-6）。
 *
 * 不触碰 chrome API、不写存储：只把卡片与当前选择状态折算成
 * `BULK_DOWNLOAD` 的 items，并把逐条回执归一成汇总结果，便于单测。
 */
import type { BulkDownloadItem, BulkDownloadResult } from "../types/task";
import type { DetectedVideo } from "../types/video";
import { suggestedFilenameStem } from "../types/video";
import type { HlsFetchResult, HlsMediaPlaylist } from "../types/hls";
import { pickAutoVariant } from "./hlsSelection";
import { t } from "./uiI18n";

export type BulkKind = BulkDownloadItem["kind"];

/** 卡片的选择身份：同一 URL 在不同标签页互不影响。 */
export function selectionKey(tabId: number, url: string): string {
  return `${tabId}:${url}`;
}

export interface BulkDraft {
  tabId: number;
  video: DetectedVideo;
  kind: BulkKind;
}

export interface BulkFailure {
  key: string;
  tabId: number;
  url: string;
  kind: BulkKind;
  /** 保留完整条目，重试时按原参数逐条重发。 */
  item: BulkDownloadItem;
  error: string;
  code?: "LICENSE_REQUIRED";
}

export interface BulkOutcome {
  /** 新建成功的任务数（不含复用）。 */
  created: number;
  /** 命中已有活动任务、复用同一 taskId 的条数。 */
  reused: number;
  failed: BulkFailure[];
  /** 提交前按 `url + kind` 折叠掉的重复选择数。 */
  merged: number;
}

export interface BulkItemContext {
  hlsResults: ReadonlyMap<string, HlsFetchResult>;
  filenameDrafts: ReadonlyMap<string, string>;
  selectedVariants: ReadonlyMap<string, string>;
  selectedRepresentations: ReadonlyMap<string, string>;
  /** 用户开启了「仅音频（原格式）」的资源 URL（C-E）。 */
  audioOnlyUrls?: ReadonlySet<string>;
}

/** 卡片展示层的直播判定窗口：最后一个分片的节目时间落在 10 分钟内。 */
const LIVE_WINDOW_MS = 10 * 60 * 1000;

/**
 * 媒体清单是否按直播呈现。规则与 VideoCard 的展示判定一致：
 * ENDLIST / 显式 VOD 一律点播；有近期 PROGRAM-DATE-TIME 才算直播。
 */
export function isLiveHlsPlaylist(playlist: HlsMediaPlaylist): boolean {
  if (playlist.endList || playlist.playlistType === "VOD") return false;
  const lastProgramDateTime =
    playlist.segments[playlist.segments.length - 1]?.programDateTime;
  if (!lastProgramDateTime) return false;
  const time = Date.parse(lastProgramDateTime);
  return Number.isFinite(time) && Date.now() - time <= LIVE_WINDOW_MS;
}

/** 所选 / 自动变体对应的媒体清单。 */
function effectiveMediaPlaylist(
  url: string,
  hlsResults: ReadonlyMap<string, HlsFetchResult>,
  selectedVariants: ReadonlyMap<string, string>
): HlsMediaPlaylist | undefined {
  const playlist = hlsResults.get(url)?.playlist;
  if (!playlist) return undefined;
  if (playlist.type === "media") return playlist;

  const variantUri = selectedVariants.get(url) ?? pickAutoVariant(playlist)?.uri;
  const variant = variantUri ? hlsResults.get(variantUri)?.playlist : undefined;
  return variant?.type === "media" ? variant : undefined;
}

/** 批量提交时 HLS 直播必须走直播池（C-B 第 2 条）。 */
export function isLiveHlsVideo(
  video: Pick<DetectedVideo, "url" | "kind"> | undefined,
  hlsResults: ReadonlyMap<string, HlsFetchResult>,
  selectedVariants: ReadonlyMap<string, string> = new Map()
): boolean {
  if (!video || video.kind !== "hls") return false;
  const playlist = effectiveMediaPlaylist(video.url, hlsResults, selectedVariants);
  return playlist ? isLiveHlsPlaylist(playlist) : false;
}

/** 卡片的批量类型：HLS 直播归为 `live`，其余沿用检测类型。 */
export function bulkKindFor(
  video: DetectedVideo,
  hlsResults: ReadonlyMap<string, HlsFetchResult>,
  selectedVariants: ReadonlyMap<string, string> = new Map()
): BulkKind {
  return isLiveHlsVideo(video, hlsResults, selectedVariants)
    ? "live"
    : video.kind;
}

export function createBulkDraft(
  tabId: number,
  video: DetectedVideo,
  hlsResults: ReadonlyMap<string, HlsFetchResult>,
  selectedVariants: ReadonlyMap<string, string> = new Map()
): BulkDraft {
  return {
    tabId,
    video,
    kind: bulkKindFor(video, hlsResults, selectedVariants),
  };
}

/** 把选择项折算成 C-B 请求条目；`live` 忽略 `audioOnly`（C-E 第 3 条）。 */
export function bulkItemFromDraft(
  draft: BulkDraft,
  context: BulkItemContext
): BulkDownloadItem {
  const { video } = draft;
  const kind = draft.kind;
  const requestedStem = context.filenameDrafts.get(video.url)?.trim() ?? "";
  const filenameStem = requestedStem || suggestedFilenameStem(video);
  // 用户手改过（草稿非空）→ 手动名，规则只提供目录；否则标记为前端建议名，
  // 由后台按 C-D 规则解析文件名（C-B 第 6 条）。
  const suggested = !requestedStem;
  const audioOnly =
    kind !== "live" && context.audioOnlyUrls?.has(video.url) === true;

  if (kind === "hls" || kind === "live") {
    const selected = context.selectedVariants.get(video.url);
    const playlist = context.hlsResults.get(video.url)?.playlist;
    const autoUri =
      playlist?.type === "master" ? pickAutoVariant(playlist)?.uri : undefined;
    return {
      url: video.url,
      kind,
      filenameStem,
      filenameStemIsSuggested: suggested,
      tabId: draft.tabId,
      // 直播沿用卡片行为带上自动变体；普通 HLS 沿用单条下载的 null（后台自动）。
      // 仅音频时变体不再参与，显式置空交由 EXT-X-MEDIA 音轨决定。
      variantUri: audioOnly
        ? null
        : kind === "live"
          ? selected ?? autoUri ?? null
          : selected ?? null,
      ...(audioOnly ? { audioOnly: true } : {}),
    };
  }

  if (kind === "dash") {
    return {
      url: video.url,
      kind: "dash",
      filenameStem,
      filenameStemIsSuggested: suggested,
      tabId: draft.tabId,
      videoRepresentationId: audioOnly
        ? null
        : context.selectedRepresentations.get(`${video.url}|video`) ?? null,
      audioRepresentationId:
        context.selectedRepresentations.get(`${video.url}|audio`) ?? null,
      ...(audioOnly ? { audioOnly: true } : {}),
    };
  }

  if (kind === "mse") {
    return {
      url: video.url,
      kind: "mse",
      filenameStem,
      filenameStemIsSuggested: suggested,
      tabId: draft.tabId,
      ...(audioOnly ? { audioOnly: true } : {}),
    };
  }

  return {
    url: video.url,
    kind,
    filenameStem,
    filenameStemIsSuggested: suggested,
    tabId: draft.tabId,
  };
}

/** 按标签页拆批，保持同批内的选择顺序；两池先后由后台决定。 */
export function groupDraftsByTab(
  drafts: readonly BulkDraft[]
): Map<number, BulkDraft[]> {
  const groups = new Map<number, BulkDraft[]>();
  for (const draft of drafts) {
    const list = groups.get(draft.tabId);
    if (list) list.push(draft);
    else groups.set(draft.tabId, [draft]);
  }
  return groups;
}

export interface BulkResponseLike {
  ok?: boolean;
  error?: string;
  results?: BulkDownloadResult[];
}

export interface FoldedDrafts {
  /** 按 `url + kind` 折叠后的条目，保留首次出现的顺序与标签页归属。 */
  drafts: BulkDraft[];
  /** 折叠掉的重复选择数。 */
  mergedCount: number;
  /** 每个选择键 → 折叠后保留条目的选择键；未折叠时指向自身。 */
  primaryKeyByKey: Map<string, string>;
}

/**
 * 提交前按 `url + kind` 折叠跨标签页的重复选择（C-B 第 7 条 / FE-2）。
 *
 * 同一媒体在两个标签页各选一次只应产生 1 个任务；后台也会去重/复用，
 * 但前端先折叠才能让「已选 N 条」与回执计数一致。
 */
export function foldDuplicateDrafts(drafts: readonly BulkDraft[]): FoldedDrafts {
  const primaryByIdentity = new Map<string, BulkDraft>();
  const primaryKeyByKey = new Map<string, string>();
  const folded: BulkDraft[] = [];

  for (const draft of drafts) {
    const key = selectionKey(draft.tabId, draft.video.url);
    const identity = `${draft.video.url}|${draft.kind}`;
    const primary = primaryByIdentity.get(identity);
    if (primary) {
      primaryKeyByKey.set(key, selectionKey(primary.tabId, primary.video.url));
      continue;
    }
    primaryByIdentity.set(identity, draft);
    primaryKeyByKey.set(key, key);
    folded.push(draft);
  }

  return { drafts: folded, mergedCount: drafts.length - folded.length, primaryKeyByKey };
}

export interface BulkSummary {
  /** 新建任务数（不含复用）。 */
  created: number;
  /** 命中已有任务而复用的条数。 */
  reused: number;
  failed: BulkFailure[];
  /** 成功（含复用）条目的选择键，用于从选择集合中移除。 */
  succeededKeys: string[];
}

/**
 * 按请求顺序解释逐条回执。整批失败或缺失回执时，把该批全部计为失败，
 * 不做任何「静默成功」推断；`reused` 不计入新建。
 */
export function summarizeBulkResponse(
  drafts: readonly BulkDraft[],
  items: readonly BulkDownloadItem[],
  response: BulkResponseLike | undefined
): BulkSummary {
  const results = Array.isArray(response?.results) ? response.results : [];
  const summary: BulkSummary = { created: 0, reused: 0, failed: [], succeededKeys: [] };

  drafts.forEach((draft, index) => {
    const item = items[index];
    const key = selectionKey(draft.tabId, draft.video.url);
    const result = results[index];

    if (result?.ok === true) {
      if (result.reused === true) summary.reused += 1;
      else summary.created += 1;
      summary.succeededKeys.push(key);
      return;
    }

    const fallback = response?.ok === false
      ? response.error || t("批量请求未被后台接受")
      : t("未收到该条回执");
    summary.failed.push({
      key,
      tabId: draft.tabId,
      url: item?.url ?? draft.video.url,
      kind: item?.kind ?? draft.kind,
      item: item ?? { url: draft.video.url, kind: draft.kind, filenameStem: "" },
      error: result?.ok === false ? result.error : fallback,
      ...(result?.ok === false && result.code ? { code: result.code } : {}),
    });
  });

  return summary;
}

export function countDraftsByPool(drafts: readonly BulkDraft[]): {
  vod: number;
  live: number;
} {
  let live = 0;
  for (const draft of drafts) {
    if (draft.kind === "live") live += 1;
  }
  return { vod: drafts.length - live, live };
}
