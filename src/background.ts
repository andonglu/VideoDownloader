import {
  cleanFilenameStem,
  fileNameFromUrl,
  stableId,
  suggestedFilenameStem,
  type DetectedVideo,
  type GetAllTabMediaResponse,
  type VideoQueryResponse,
  type VideoSizeResponse,
} from "./types/video";

import { parseHlsPlaylist } from "./services/hlsParser";
import { parseDashManifest } from "./services/dashParser";
import {
  registerNetworkMediaDetection,
  manifestLikeKindFromUrl,
  type NetworkMediaCandidate,
} from "./services/networkMediaDetection";
import { MseProbeError, mseProbeErrorMessage, probeMseTrack, type MseProbeResult } from "./services/mseProbe";
import { acquireMseHeaderRules, type ReleaseMseHeaderRules } from "./services/mseHeaders";
import { buildMseManifest, MSE_REPRESENTATION_ID } from "./services/mseManifest";
import { isMediaAccessDenied, sizeFromHeaders } from "./services/mediaRequest";
import { TS_EXPORT_BUDGET_KEY } from "./services/tsTransmux";
import { LIVE_VOLUME_SETTINGS_KEY, normalizeLiveVolumeSettings } from "./services/liveVolumes";
import {
  LICENSE_STORAGE_KEY,
  LICENSE_REVERIFY_TTL_MS,
  VOD_CONCURRENCY_STORAGE_KEY,
  clampVodConcurrency,
  effectiveTier,
  licenseApiBase,
  licenseGateError,
  meetsTier,
  normalizeLicenseState,
  parseLicenseVerifySuccess,
  tierBudgetCeiling,
  trackMergeLimitBytes,
} from "./services/license";
import type {
  LicenseGateError,
  LicenseState,
  LicenseTier,
  PaidLicenseTier,
} from "./types/license";
import {
  deleteDashTask,
  deleteDirectTask,
  deleteLiveTask,
  deleteTaskData,
  listDashTasks,
  listDirectTasks,
  listLiveTasks,
  listTasks,
  getDashTask,
  getDirectTask,
  getLiveTask,
  getSegments,
  getTask,
  loadRecoverableTasks,
  putDashTask,
  putDirectTask,
  putLiveTask,
  putTask,
} from "./services/hlsStorage";
import {
  dashTaskFromRecord,
  recordFromDashTask,
} from "./types/dashStorage";
import { hasLiveRecordingContext, liveTaskFromRecord } from "./types/liveStorage";
import {
  queuedDashStorageTask,
  queuedHlsStorageTask,
  queuedLiveStorageTask,
} from "./services/queuedTaskRecords";
import {
  applyChromeItemToTask,
  isDirectFreeStatus,
} from "./services/directChrome";
import {
  directTaskFromRecord,
  recordFromDirectTask,
} from "./types/directStorage";
import {
  DEFAULT_DOWNLOAD_FOLDER,
  DOWNLOAD_FOLDER_STORAGE_KEY,
  NAMING_RULES_STORAGE_KEY,
  resolveNamingDetails,
} from "./services/namingRules";
import { buildDownloadPath } from "./services/downloadPath";
import {
  rebuildTaskSnapshot,
} from "./services/hlsRecovery";
import {
  classifyReconcileDownloads,
  downloadBasename,
  exportFilenamePattern,
  isChromeDownloadId,
  reconcileExportAttempt,
  type ExportSaveResponse,
  type ReconcileMergedExportResponse,
} from "./services/exportReconcile";

import type {
  HlsFetchResult,
} from "./types/hls";

import type { DashFetchResult, DashDownloadTask, DashManifest } from "./types/dash";

import type { HlsDownloadTask, HlsOutputFormat } from "./types/download";
import type { LiveRecordingTask } from "./types/live";
import { collectUnifiedTasks } from "./services/taskRegistry";
import { canBulkClearUnifiedTask, canDeleteUnifiedTask } from "./services/taskHistory";
import { wrapDirectTask } from "./services/taskListView";
import { createTaskIoLock } from "./services/taskIoLock";
import {
  getDefaultTaskQueue,
  type TaskQueueItem,
} from "./services/taskQueue";
import {
  clearStartFailureIsolation,
  getStartFailureIsolation,
  loadStartFailureIsolationMap,
  type IsolatedStartFailure,
  markStartFailureIsolation,
  resetStartFailureIsolationForTests,
} from "./services/startFailureIsolation";
import type {
  BulkDownloadItem,
  BulkDownloadResponse,
  BulkDownloadResult,
  DirectDownloadTask,
  DownloadEngineKind,
  UnifiedDownloadTask,
} from "./types/task";

export interface MediaDocumentIdentity {
  tabId: number;
  frameId: number;
  documentId: string;
}

type ActiveFrame = chrome.webNavigation.GetAllFrameResultDetails;

interface TabMediaState {
  revision: number;
  networkRevision: number;
  tabId: number;
  frames: Map<number, ActiveFrame>;
  reports: Map<number, VideoQueryResponse>;
  network: Map<number, Map<string, DetectedVideo>>;
  sizes: Map<string, VideoSizeProbeResult>;
  sizeInFlight: Map<string, Promise<VideoSizeProbeResult>>;
  readingFrames?: Promise<TabMediaState | null>;
  /** 最近一次已知的标签页标题；纯网络嗅探条目用它兜底命名。 */
  lastTabTitle?: string;
}

const tabMedia = new Map<number, TabMediaState>();
let mediaRevision = 0;

/** 本会话 Background 启动时间；Worker 重启后随模块重新求值（C-A）。 */
const sessionStartedAt = Date.now();

// HLS 分片下载任务（按任务 ID）
const downloadTasks = new Map<string, HlsDownloadTask>();

// HLS 直播录制任务（按任务 ID，与 HLS VOD 任务分开）
const liveTasks = new Map<string, LiveRecordingTask>();

// DASH 任务内存快照，含尚未交给 Offscreen 的排队占位
const dashTasks = new Map<string, DashDownloadTask>();

// Direct 文件下载任务（chrome.downloads + 扩展历史）
const directTasks = new Map<string, DirectDownloadTask>();

// Offscreen Document 路径
const OFFSCREEN_PATH = "offscreen.html";

let offscreenCreating: Promise<void> | null = null;

type VideoSizeProbeResult = VideoSizeResponse & { httpStatus?: number };
const SIZE_MAX_CACHE_PER_DOCUMENT = 100;
const SIZE_TIMEOUT_MS = 12_000;

// 每个 Tab 独立保存 HLS 解析结果
const tabHls = new Map<
  number,
  Map<string, HlsFetchResult>
>();

// 相同 Tab + URL 的请求只执行一次
const hlsInFlight = new Map<
  string,
  Promise<HlsFetchResult>
>();

const HLS_MAX_BYTES = 2 * 1024 * 1024;
const HLS_TIMEOUT_MS = 12_000;
const HLS_MAX_CACHE_PER_TAB = 100;

// 每个 Tab 独立保存 DASH（MPD）解析结果
const tabDash = new Map<
  number,
  Map<string, DashFetchResult>
>();

// 相同 Tab + URL 的 MPD 请求只执行一次
const dashInFlight = new Map<
  string,
  Promise<DashFetchResult>
>();

const DASH_MAX_BYTES = 2 * 1024 * 1024;
const DASH_TIMEOUT_MS = 12_000;
const DASH_MAX_CACHE_PER_TAB = 50;

function isDashCacheFresh(result: DashFetchResult): boolean {
  const age = Date.now() - result.fetchedAt;

  // 失败结果短暂缓存，避免同一个坏地址被反复重试
  if (!result.ok) return age < 10_000;

  // 静态 MPD 不会变化（动态 MPD 在解析阶段已明确拒绝）
  return age < 5 * 60_000;
}

function saveDashCache(tabId: number, cacheKey: string, result: DashFetchResult) {
  let cache = tabDash.get(tabId);

  if (!cache) {
    cache = new Map();
    tabDash.set(tabId, cache);
  }

  cache.set(cacheKey, result);

  if (cache.size > DASH_MAX_CACHE_PER_TAB) {
    const oldest = [...cache.entries()].sort(
      (a, b) => a[1].fetchedAt - b[1].fetchedAt
    );

    const removeCount = cache.size - DASH_MAX_CACHE_PER_TAB;

    for (let i = 0; i < removeCount; i++) {
      cache.delete(oldest[i][0]);
    }
  }
}

function isHlsCacheFresh(
  result: HlsFetchResult
): boolean {
  const age = Date.now() - result.fetchedAt;

  if (!result.ok) {
    return age < 10_000;
  }

  // 动态直播列表需要更频繁刷新
  if (
    result.playlist?.type === "media" &&
    !result.playlist.endList
  ) {
    return age < 15_000;
  }

  return age < 5 * 60_000;
}

function saveHlsCache(
  tabId: number,
  cacheKey: string,
  result: HlsFetchResult
) {
  let cache = tabHls.get(tabId);

  if (!cache) {
    cache = new Map();
    tabHls.set(tabId, cache);
  }

  cache.set(cacheKey, result);

  // 限制缓存数量，避免长时间浏览造成无限增长
  if (cache.size > HLS_MAX_CACHE_PER_TAB) {
    const oldest = [...cache.entries()]
      .sort(
        (a, b) =>
          a[1].fetchedAt - b[1].fetchedAt
      );

    const removeCount =
      cache.size - HLS_MAX_CACHE_PER_TAB;

    for (let i = 0; i < removeCount; i++) {
      cache.delete(oldest[i][0]);
    }
  }
}

// Service Worker 中只接受绝对 HTTP(S) URL；去掉 fragment，不改写签名查询参数。
function mediaUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.hash = "";
    return parsed.href;
  } catch {
    return null;
  }
}

function resolveFilenameStem(tabId: number, url: string, requested: unknown): string {
  const cleaned = cleanFilenameStem(requested);
  if (cleaned) return cleaned;

  const state = tabMedia.get(tabId);
  const normalized = mediaUrl(url);
  const video = state && normalized
    ? aggregateTabMedia(state).videos.find((candidate) => mediaUrl(candidate.url) === normalized)
    : undefined;
  return suggestedFilenameStem(video ?? { url });
}

function validHttpUrl(url: string): boolean {
  return typeof url === "string" && mediaUrl(url) !== null;
}

function validTabId(tabId: unknown): tabId is number {
  return typeof tabId === "number" && Number.isInteger(tabId) && tabId >= 0;
}

function mediaState(tabId: number): TabMediaState {
  let state = tabMedia.get(tabId);
  if (!state) {
    state = {
      revision: ++mediaRevision,
      networkRevision: 0,
      tabId,
      frames: new Map(),
      reports: new Map(),
      network: new Map(),
      sizes: new Map(),
      sizeInFlight: new Map(),
    };
    tabMedia.set(tabId, state);
  }
  return state;
}

function invalidateMediaReads(tabId: number, state: TabMediaState) {
  state.revision = ++mediaRevision;
  state.readingFrames = undefined;
  state.sizes.clear();
  state.sizeInFlight.clear();
  tabHls.delete(tabId);
  tabDash.delete(tabId);
}

function activeFrameTree(frames: ActiveFrame[]): Map<number, ActiveFrame> {
  const eligible = frames.filter((frame) =>
    frame.documentLifecycle === "active" && frame.documentId && !frame.errorOccurred
  );
  const top = eligible.find((frame) => frame.frameId === 0);
  if (!top) return new Map();

  const children = new Map<number, ActiveFrame[]>();
  for (const frame of eligible) {
    const siblings = children.get(frame.parentFrameId) ?? [];
    siblings.push(frame);
    children.set(frame.parentFrameId, siblings);
  }
  const tree = new Map<number, ActiveFrame>();
  const queue = [top];
  for (const frame of queue) {
    if (tree.has(frame.frameId)) continue;
    tree.set(frame.frameId, frame);
    for (const child of children.get(frame.frameId) ?? []) {
      if (child.parentDocumentId === frame.documentId) queue.push(child);
    }
  }
  return tree;
}

async function refreshMediaFrames(tabId: number): Promise<TabMediaState | null> {
  if (!validTabId(tabId) || !chrome.webNavigation) return null;
  const state = mediaState(tabId);
  if (state.readingFrames) return state.readingFrames;

  const revision = state.revision;
  const read = (async () => {
    const details = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
    if (tabMedia.get(tabId) !== state || state.revision !== revision) return null;

    // Chrome 没有 iframe 移除事件；每次读/写前用浏览器帧树剔除已移除的帧。
    const frames = activeFrameTree(details ?? []);
    let invalidated = false;
    for (const [frameId, previous] of state.frames) {
      const next = frames.get(frameId);
      if (next?.documentId !== previous.documentId) {
        state.network.delete(frameId);
      } else if (next.url === previous.url) {
        continue;
      }
      state.reports.delete(frameId);
      invalidated = true;
    }
    state.frames = frames;
    if (!frames.has(0)) {
      tabMedia.delete(tabId);
      invalidateMediaReads(tabId, state);
      return null;
    }
    if (invalidated) {
      invalidateMediaReads(tabId, state);
      broadcastTabVideos(tabId, aggregateTabMedia(state));
    }
    return state;
  })();
  state.readingFrames = read;
  try {
    return await read;
  } finally {
    if (state.readingFrames === read) state.readingFrames = undefined;
  }
}

function validMediaIdentity(identity: MediaDocumentIdentity): boolean {
  return validTabId(identity.tabId) && validTabId(identity.frameId) && !!identity.documentId;
}

function senderMediaIdentity(sender: chrome.runtime.MessageSender): MediaDocumentIdentity | null {
  const { frameId, documentId, tab } = sender;
  if (sender.id !== chrome.runtime.id || !validTabId(tab?.id) || !validTabId(frameId) || !documentId ||
      sender.documentLifecycle !== "active") return null;
  return { tabId: tab.id, frameId, documentId };
}

function matchesMediaDocument(state: TabMediaState, identity: MediaDocumentIdentity): boolean {
  return tabMedia.get(identity.tabId) === state &&
    state.frames.get(identity.frameId)?.documentId === identity.documentId;
}

function storeFrameReport(
  state: TabMediaState,
  identity: MediaDocumentIdentity,
  report: VideoQueryResponse
): boolean {
  if (!matchesMediaDocument(state, identity) || report?.type !== "VIDEOS_FOUND" ||
      !Array.isArray(report.videos) || !Number.isFinite(report.updatedAt) ||
      report.pageUrl !== state.frames.get(identity.frameId)?.url ||
      (state.reports.get(identity.frameId)?.updatedAt ?? -Infinity) > report.updatedAt) return false;
  state.reports.set(identity.frameId, report);
  return true;
}

function aggregateTabMedia(state: TabMediaState, fallbackTitle = ""): VideoQueryResponse {
  const top = state.reports.get(0);
  const pageTitle = top?.pageTitle ?? fallbackTitle;
  // 页面标题兜底链：top frame 报告 > 浏览器标签页标题 > 调用方兜底。
  const filenameTitle = top?.pageTitle?.trim() || state.lastTabTitle?.trim() || fallbackTitle.trim();
  const videos = new Map<string, DetectedVideo>();
  let updatedAt = 0;
  const sizeRank = { unknown: 0, estimated: 1, known: 2 };

  function add(video: DetectedVideo) {
    const url = mediaUrl(video?.url);
    if (!url || !Array.isArray(video.sources)) return;
    const previous = videos.get(url);
    const title = video.videoTitle === null ? null :
      typeof video.videoTitle === "string" ? video.videoTitle.trim().slice(0, 512) || undefined : undefined;
    const previousTitle = previous?.videoTitle;
    const videoTitle = title === undefined ? previousTitle :
      previousTitle === undefined || previousTitle === title ? title : null;
    const betterSize = !previous || (video.sizeBytes !== undefined &&
      (previous.sizeBytes === undefined || sizeRank[video.sizeStatus] > sizeRank[previous.sizeStatus]));
    videos.set(url, {
      ...previous,
      ...video,
      id: stableId(url),
      url,
      kind: video.sources.includes("network") || !previous || previous.kind === "unknown" ? video.kind : previous.kind,
      sources: [...new Set([...(previous?.sources ?? []), ...video.sources])],
      width: previous?.width || video.width,
      height: previous?.height || video.height,
      duration: previous?.duration ?? video.duration,
      sizeBytes: betterSize ? video.sizeBytes : previous?.sizeBytes,
      sizeStatus: betterSize ? video.sizeStatus : previous!.sizeStatus,
      pageTitle,
      videoTitle,
      filenamePageTitle: undefined,
      detectedAt: Math.min(previous?.detectedAt ?? Infinity, video.detectedAt),
      updatedAt: Math.max(previous?.updatedAt ?? 0, video.updatedAt),
    });
    updatedAt = Math.max(updatedAt, video.updatedAt);
  }

  const frameIds = [...state.frames.keys()].sort((a, b) => a - b);
  for (const frameId of frameIds) {
    const report = state.reports.get(frameId);
    if (!report) continue;
    updatedAt = Math.max(updatedAt, report.updatedAt);
    report.videos.forEach(add);
  }
  for (const frameId of frameIds) state.network.get(frameId)?.forEach(add);

  // 主清单已确认后，页面扫描到的子播放列表与 EXT-X-MEDIA 音轨清单不再单独占卡：
  // 清晰度统一收进主卡片的下拉框。
  const masterUrls = new Set<string>();
  const childUrls = new Set<string>();
  for (const result of tabHls.get(state.tabId)?.values() ?? []) {
    if (!result.ok || result.playlist?.type !== "master") continue;
    masterUrls.add(mediaUrl(result.url) ?? result.url);
    for (const variant of result.playlist.variants) {
      const uri = mediaUrl(variant.uri);
      if (uri) childUrls.add(uri);
    }
    for (const rendition of result.playlist.renditions) {
      if (!rendition.uri) continue;
      const uri = mediaUrl(rendition.uri);
      if (uri) childUrls.add(uri);
    }
  }
  for (const [url, video] of videos) {
    if (!childUrls.has(url) || masterUrls.has(url)) continue;
    if (video.sources.length > 0 && video.sources.every((source) => source === "network")) continue;
    videos.delete(url);
  }

  const list = [...videos.values()];
  // 无自身标题（含标题冲突 null）的资源统一归属页面标题，不再限定整页单视频。
  // 页面级缩略图给没有专属封面的卡片（如纯网络识别发现的地址）兜底。
  const pageThumb = [...state.reports.values()]
    .map((report) => report.pageThumbUrl)
    .find((thumb): thumb is string => typeof thumb === "string" && thumb.length > 0);
  for (const video of list) {
    if (!video.videoTitle) video.filenamePageTitle = filenameTitle || undefined;
    if (!video.thumbnailUrl && pageThumb) video.thumbnailUrl = pageThumb;
  }
  return {
    type: "VIDEOS_FOUND",
    videos: list,
    ...([...state.reports.values()].some((report) => report.msePlayback === true)
      ? { msePlayback: true }
      : {}),
    ...([...state.reports.values()].some((report) => report.hasVideoElement === true)
      ? { hasVideoElement: true }
      : {}),
    pageUrl: state.frames.get(0)?.url ?? "",
    documentId: state.frames.get(0)?.documentId,
    pageTitle,
    updatedAt: updatedAt || Date.now(),
  };
}

/**
 * 跨标签页只读快照（CORE-1 / C-A）：只读内存 `tabMedia`，不刷新帧树、
 * 不写库、不派发任务，也不改角标。没有媒体的标签页不返回。
 */
function aggregateAllTabMedia(): GetAllTabMediaResponse {
  const tabs: GetAllTabMediaResponse["tabs"] = [];
  for (const state of tabMedia.values()) {
    if (!state.frames.has(0)) continue;
    const response = aggregateTabMedia(state);
    if (!response.videos.length) continue;
    tabs.push({
      tabId: state.tabId,
      pageUrl: response.pageUrl,
      pageTitle: response.pageTitle,
      videos: response.videos,
      updatedAt: response.updatedAt,
    });
  }
  tabs.sort((a, b) => a.tabId - b.tabId);
  return { ok: true, sessionStartedAt, tabs };
}

// 网络模块只传入已完成 MIME/会话筛选的候选；归属验证和发布由同一聚合负责。
export async function upsertNetworkMedia(
  identity: MediaDocumentIdentity,
  video: DetectedVideo,
  isSessionCurrent: () => boolean = () => true
): Promise<boolean> {
  const url = mediaUrl(video.url);
  if (!url || !validMediaIdentity(identity)) return false;
  const before = mediaState(identity.tabId);
  const networkRevision = before.networkRevision;
  const state = await refreshMediaFrames(identity.tabId);
  if (state !== before || state.networkRevision !== networkRevision ||
      !matchesMediaDocument(state, identity) || !isSessionCurrent()) return false;
  let candidates = state.network.get(identity.frameId);
  if (!candidates) {
    candidates = new Map();
    state.network.set(identity.frameId, candidates);
  }
  candidates.set(url, video);
  broadcastTabVideos(identity.tabId, aggregateTabMedia(state));
  return true;
}

export function clearNetworkMedia(tabId: number): void {
  const state = tabMedia.get(tabId);
  if (!state) return;
  state.networkRevision++;
  if (!state.network.size) return;
  state.network.clear();
  invalidateMediaReads(tabId, state);
  broadcastTabVideos(tabId, aggregateTabMedia(state));
}

export async function getTabMedia(tabId: number): Promise<VideoQueryResponse | null> {
  const state = await refreshMediaFrames(tabId);
  return state && tabMedia.get(tabId) === state ? aggregateTabMedia(state) : null;
}

async function queryTabMedia(tabId: number): Promise<VideoQueryResponse | null> {
  const initial = await refreshMediaFrames(tabId);
  if (!initial) return null;
  const revision = initial.revision;
  const pending = [...initial.frames.values()].filter((frame) => validHttpUrl(frame.url));
  const [reports, tab] = await Promise.all([
    Promise.all(pending.map(async (frame) => {
      const report = await chrome.tabs.sendMessage(tabId, { type: "QUERY_FRAME_MEDIA" }, {
        documentId: frame.documentId,
      }).catch(() => undefined);
      return { frame, report };
    })),
    chrome.tabs.get(tabId).catch(() => undefined),
  ]);

  if (tabMedia.get(tabId) !== initial) {
    const current = tabMedia.get(tabId);
    return current?.frames.has(0) ? aggregateTabMedia(current) : null;
  }
  const state = await refreshMediaFrames(tabId);
  if (!state || tabMedia.get(tabId) !== state) return null;
  if (state === initial && state.revision === revision) {
    for (const { frame, report } of reports) {
      storeFrameReport(state, { tabId, frameId: frame.frameId, documentId: frame.documentId }, report);
    }
  }
  const tabTitle = tab && tab.url === state.frames.get(0)?.url ? tab.title : undefined;
  if (tabTitle?.trim()) state.lastTabTitle = tabTitle.trim();
  return aggregateTabMedia(state, tabTitle);
}

function clearTabMedia(tabId: number) {
  const state = tabMedia.get(tabId);
  if (state) invalidateMediaReads(tabId, state);
  tabMedia.delete(tabId);
}

function onMediaNavigation(
  details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  sameDocument = false
) {
  if (details.documentLifecycle !== "active") return;
  const { tabId, frameId, documentId, url } = details;
  const state = tabMedia.get(tabId);
  if (!state) return;
  invalidateMediaReads(tabId, state);
  if (frameId === 0 && !sameDocument) {
    clearTabMedia(tabId);
    broadcastTabVideos(tabId, { type: "VIDEOS_FOUND", videos: [], pageUrl: url, documentId, pageTitle: "", updatedAt: Date.now() });
    return;
  }
  if (sameDocument) {
    const frame = state.frames.get(frameId);
    if (frame?.documentId === documentId && frame) {
      state.frames.set(frameId, { ...frame, url });
      state.reports.delete(frameId);
    }
  } else {
    // 父 iframe 被替换时，它的所有后代也随旧文档失效。
    const removed = new Set([frameId]);
    for (const frame of state.frames.values()) {
      if (removed.has(frame.parentFrameId)) removed.add(frame.frameId);
    }
    for (const id of removed) {
      state.frames.delete(id);
      state.reports.delete(id);
      state.network.delete(id);
    }
  }
  if (state.frames.has(0)) broadcastTabVideos(tabId, aggregateTabMedia(state));
}

/** 工具栏图标角标：有 N 条可下载媒体时显示数量，0 条时清除。 */
function updateActionBadge(tabId: number, response: VideoQueryResponse) {
  const count = Array.isArray(response?.videos) ? response.videos.length : 0;
  const text = count > 0 ? String(Math.min(count, 99)) : "";
  void chrome.action?.setBadgeText?.({ tabId, text }).catch(() => {});
  if (count > 0) {
    void chrome.action?.setBadgeBackgroundColor?.({ tabId, color: "#0b57d0" }).catch(() => {});
  }
}

function broadcastTabVideos(
  tabId: number,
  response: VideoQueryResponse
) {
  updateActionBadge(tabId, response);
  void chrome.runtime.sendMessage({
    type: "TAB_VIDEOS_UPDATED",
    tabId,
    response,
  }).catch(() => {
    // Popup 未打开时没有接收者，属于正常情况
  });
}

function mediaDocumentForUrl(state: TabMediaState, url: string, frameId?: number) {
  if (frameId !== undefined) return state.frames.get(frameId);
  // Popup 保留 URL 入口；已知资源优先绑定报告或网络候选所在的活动文档。
  return [...state.frames.values()].sort((a, b) => a.frameId - b.frameId).find((frame) =>
    state.network.get(frame.frameId)?.has(url) ||
    state.reports.get(frame.frameId)?.videos.some((video) => mediaUrl(video?.url) === url)
  ) ?? state.frames.get(0);
}

async function isCurrentMediaRead(tabId: number, state: TabMediaState, revision: number) {
  if (tabMedia.get(tabId) !== state || state.revision !== revision) return false;
  return await refreshMediaFrames(tabId) === state &&
    tabMedia.get(tabId) === state && state.revision === revision;
}

function sizeProbeFailure(url: string, error: string, httpStatus?: number): VideoSizeProbeResult {
  return { ok: false, url, sizeStatus: "unknown", error, ...(httpStatus !== undefined && { httpStatus }) };
}

async function probeFileSize(url: string, isCurrent: () => Promise<boolean>): Promise<VideoSizeProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SIZE_TIMEOUT_MS);
  const options: RequestInit = {
    credentials: "include", redirect: "follow", cache: "no-store", signal: controller.signal,
  };
  const result = (response: Response): VideoSizeProbeResult | undefined => {
    if (!response.ok) return sizeProbeFailure(url, `HTTP 请求失败：${response.status}`, response.status);
    const sizeBytes = sizeFromHeaders(response.headers);
    if (sizeBytes !== undefined) return { ok: true, url, sizeBytes, sizeStatus: "known" };
  };
  try {
    let head: Response | undefined;
    try {
      head = await fetch(url, { ...options, method: "HEAD" });
    } catch {
      // HEAD 遇到暂时性网络错误时，仍可探测 Range。
    }
    if (head) {
      const headResult = result(head);
      if (headResult && (headResult.ok || isMediaAccessDenied(head.status))) return headResult;
    }
    if (controller.signal.aborted) return sizeProbeFailure(url, "文件大小探测超时");
    if (!await isCurrent()) return sizeProbeFailure(url, "资源所属页面已变更");
    const response = await fetch(url, { ...options, method: "GET", headers: { Range: "bytes=0-0" } });
    if (response.body) void response.body.cancel().catch(() => {});
    return result(response) ?? sizeProbeFailure(url, "服务器没有提供可用的文件大小信息");
  } catch (error) {
    return sizeProbeFailure(url, String(error));
  } finally {
    clearTimeout(timer);
  }
}

async function lookupFileSize(tabId: number, url: string): Promise<VideoSizeProbeResult> {
  const normalized = mediaUrl(url);
  if (!normalized) return sizeProbeFailure(url, "无效的视频地址");
  const inactive = sizeProbeFailure(normalized, "资源所属页面已变更");
  const state = await refreshMediaFrames(tabId);
  if (!state || tabMedia.get(tabId) !== state) return inactive;
  const document = mediaDocumentForUrl(state, normalized);
  if (!document) return inactive;
  const revision = state.revision;
  const key = `${document.documentId}:${normalized}`;
  const cached = state.sizes.get(key);
  if (cached) return cached;
  const isCurrent = () => isCurrentMediaRead(tabId, state, revision);
  let pending = state.sizeInFlight.get(key);
  if (!pending) {
    pending = probeFileSize(normalized, isCurrent).then(async (result) => {
      if (!await isCurrent() || tabMedia.get(tabId) !== state || state.revision !== revision) return inactive;
      if (result.ok) {
        state.sizes.set(key, result);
        if (state.sizes.size > SIZE_MAX_CACHE_PER_DOCUMENT) {
          state.sizes.delete(state.sizes.keys().next().value!);
        }
      }
      return result;
    }).finally(() => {
      if (state.sizeInFlight.get(key) === pending) state.sizeInFlight.delete(key);
    });
    state.sizeInFlight.set(key, pending);
  }
  return pending;
}

/**
 * 限制文本型清单（M3U8 / MPD）响应正文的最大体积。
 */
async function readLimitedText(
  response: Response,
  label = "M3U8",
  maxBytes = HLS_MAX_BYTES
): Promise<string> {
  const contentLength = Number(
    response.headers.get("content-length")
  );

  if (
    Number.isFinite(contentLength) &&
    contentLength > maxBytes
  ) {
    throw new Error(`${label} 文件超过 2 MB 限制`);
  }

  if (!response.body) {
    const text = await response.text();

    if (
      new TextEncoder().encode(text).byteLength >
      maxBytes
    ) {
      throw new Error(`${label} 文件超过 2 MB 限制`);
    }

    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");

  let totalBytes = 0;
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;

      totalBytes += value.byteLength;

      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error(`${label} 文件超过 2 MB 限制`);
      }

      text += decoder.decode(value, {
        stream: true,
      });
    }

    text += decoder.decode();

    return text;
  } finally {
    reader.releaseLock();
  }
}


/**
 * 获取 M3U8 正文并调用 A 阶段解析器。
 *
 * 特点：
 * 1. 按 Tab + URL 缓存
 * 2. 相同请求合并
 * 3. 12 秒超时
 * 4. 限制响应大小
 * 5. 支持 HTTP 重定向
 * 6. 使用最终 URL 解析相对路径
 */
async function getHlsPlaylist(
  tabId: number,
  inputUrl: string,
  requestKey: string
): Promise<HlsFetchResult> {
  const normalized = mediaUrl(inputUrl);

  if (!normalized || !validHttpUrl(normalized)) {
    return {
      ok: false,
      url: inputUrl,
      error: "无效的 M3U8 地址",
      fetchedAt: Date.now(),
    };
  }

  const cached = tabHls.get(tabId)?.get(requestKey);

  if (cached && isHlsCacheFresh(cached)) {
    return cached;
  }

  const existing = hlsInFlight.get(requestKey);

  if (existing) {
    return existing;
  }

  const task = (async (): Promise<HlsFetchResult> => {
    const fetchedAt = Date.now();

    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
    }, HLS_TIMEOUT_MS);

    try {
      const response = await fetch(normalized, {
        method: "GET",
        credentials: "include",
        redirect: "follow",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          Accept:
            "application/vnd.apple.mpegurl, " +
            "application/x-mpegURL, " +
            "audio/mpegurl, text/plain, */*",
        },
      });

      if (!response.ok) {
        if (response.body) {
          void response.body.cancel().catch(() => {});
        }

        return {
          ok: false,
          url: normalized,
          finalUrl: response.url || normalized,
          httpStatus: response.status,
          error: `HTTP 请求失败：${response.status}`,
          fetchedAt,
        };
      }

      const text = await readLimitedText(response);

      const finalUrl = response.url || normalized;

      // 调用 V0.2.1-A 已验收的解析器
      const playlist = parseHlsPlaylist(
        text,
        finalUrl
      );

      return {
        ok: true,
        url: normalized,
        finalUrl,
        httpStatus: response.status,
        playlist,
        fetchedAt: Date.now(),
      };
    } catch (error) {
      return {
        ok: false,
        url: normalized,
        error:
          error instanceof Error
            ? error.message
            : String(error),
        fetchedAt,
      };
    } finally {
      clearTimeout(timeout);
    }
  })();

  hlsInFlight.set(requestKey, task);

  try {
    return await task;
  } finally {
    hlsInFlight.delete(requestKey);
  }
}

function broadcastTabHls(
  tabId: number,
  result: HlsFetchResult
) {
  void chrome.runtime.sendMessage({
    type: "TAB_HLS_UPDATED",
    tabId,
    result,
  }).catch(() => {
    // Popup 没有打开时忽略
  });
}

/**
 * 获取 MPD 正文并调用 V0.3.1-A 解析器。
 *
 * 与 getHlsPlaylist 同构：按 Tab + URL 缓存、相同请求合并、12 秒超时、
 * 2 MB 限制、跟随重定向；并用**最终 URL** 作为 BaseURL 解析基准，
 * 否则重定向后相对路径会拼错。
 */
async function getDashManifest(
  tabId: number,
  inputUrl: string,
  requestKey: string
): Promise<DashFetchResult> {
  const normalized = mediaUrl(inputUrl);

  if (!normalized || !validHttpUrl(normalized)) {
    return {
      ok: false,
      url: inputUrl,
      error: "无效的 MPD 地址",
      fetchedAt: Date.now(),
    };
  }

  const cached = tabDash.get(tabId)?.get(requestKey);

  if (cached && isDashCacheFresh(cached)) {
    return cached;
  }

  const existing = dashInFlight.get(requestKey);

  if (existing) {
    return existing;
  }

  const task = (async (): Promise<DashFetchResult> => {
    const fetchedAt = Date.now();
    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
    }, DASH_TIMEOUT_MS);

    try {
      const response = await fetch(normalized, {
        method: "GET",
        credentials: "include",
        redirect: "follow",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          Accept:
            "application/dash+xml, application/xml, " +
            "text/xml, */*",
        },
      });

      if (!response.ok) {
        if (response.body) {
          void response.body.cancel().catch(() => {});
        }

        return {
          ok: false,
          url: normalized,
          finalUrl: response.url || normalized,
          httpStatus: response.status,
          error: `HTTP 请求失败：${response.status}`,
          fetchedAt,
        };
      }

      const text = await readLimitedText(
        response,
        "MPD",
        DASH_MAX_BYTES
      );

      const finalUrl = response.url || normalized;

      const manifest = parseDashManifest(text, finalUrl);

      return {
        ok: true,
        url: normalized,
        finalUrl,
        httpStatus: response.status,
        manifest,
        fetchedAt: Date.now(),
      };
    } catch (error) {
      return {
        ok: false,
        url: normalized,
        error:
          error instanceof Error
            ? error.message
            : String(error),
        fetchedAt,
      };
    } finally {
      clearTimeout(timeout);
    }
  })();

  dashInFlight.set(requestKey, task);

  try {
    return await task;
  } finally {
    dashInFlight.delete(requestKey);
  }
}

/**
 * 确保 Offscreen Document 已存在。
 *
 * 下载引擎跑在 Offscreen Document 中，避免 Service Worker 挂起中断任务。
 */
async function getOffscreenContexts(): Promise<chrome.runtime.ExtensionContext[]> {
  const epoch = offscreenEpoch;
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  const documentId = contexts[0]?.documentId;
  if (epoch !== offscreenEpoch && (!documentId || documentId !== offscreenDocumentId)) {
    throw staleOffscreenGeneration;
  }
  if (documentId) observeOffscreenDocument(documentId);
  return contexts;
}

async function hasOffscreenDocument(): Promise<boolean> {
  return (await getOffscreenContexts()).length > 0;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (!(await hasOffscreenDocument())) {
    // 并发创建时只允许一个，重复创建的错误可以忽略
    if (!offscreenCreating) {
      offscreenCreationEpoch++;
      offscreenCreating = chrome.offscreen
        .createDocument({
          url: OFFSCREEN_PATH,
          reasons: [chrome.offscreen.Reason.BLOBS],
          justification:
            "在后台持续下载 HLS 分片并缓存为 Blob，避免 Service Worker 挂起导致任务中断。",
        })
        .catch((error: unknown) => {
          if (!String(error).includes("Only a single offscreen")) {
            throw error;
          }
        })
        .finally(() => {
          offscreenCreating = null;
        });
    }

    await offscreenCreating;
  }

  await waitForOffscreenReady();
  await getOffscreenContexts();
}

/** 等 Offscreen 就绪的轮询间隔与上限 */
const OFFSCREEN_READY_STEP_MS = 25;
const OFFSCREEN_READY_TIMEOUT_MS = 3_000;

/**
 * 确认 Offscreen 里的脚本**已经注册好消息监听**。
 *
 * `chrome.offscreen.createDocument()` 只保证文档创建完成，不保证脚本执行到
 * `onMessage.addListener`。此时发过去的任务消息会被静默丢弃——而且
 * `chrome.runtime.sendMessage` 不会报错：Popup 标签页同样是接收方，
 * 它忽略该消息后 Promise 仍以 `undefined` 正常 resolve。结果是「界面显示已开始，
 * 实际什么都没下」。因此创建后必须用 ping 确认真的能收到消息。
 *
 * 超过上限抛错，让调用方明确失败，而不是返回一个永远不会开始的任务。
 */
async function waitForOffscreenReady(): Promise<void> {
  const deadline = Date.now() + OFFSCREEN_READY_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const response = (await chrome.runtime
      .sendMessage({ type: "OFFSCREEN_PING" })
      .catch(() => undefined)) as { ok?: boolean } | undefined;

    if (response?.ok === true) return;

    await new Promise((resolve) =>
      setTimeout(resolve, OFFSCREEN_READY_STEP_MS)
    );
  }

  throw new Error("下载引擎未就绪，请稍后重试");
}

/**
 * 从 IndexedDB 重建任务快照（V0.2.5-D2）。
 *
 * Service Worker 每次启动内存 Map 都是空的，这里以持久化记录为准重新填充，
 * 使 Popup 在 Service Worker 重启 / 浏览器重启后仍能读到任务列表。
 * 已有更新（例如 Offscreen 的实时广播）不会被更旧的记录覆盖。
 * 从未启动就被暂停 / 取消 / 失败的记录按该状态恢复，不会重新入队或自动开始；
 * 已启动后取消的 HLS 任务仍会删除存储，因此不会出现在列表中。
 * 多次调用幂等，不会产生重复任务。
 */
let hydrating: Promise<void> | null = null;
let recovered = false;
let offscreenDocumentId: string | undefined;
let offscreenCreationEpoch = 0;
let offscreenEpoch = 0;
const staleOffscreenGeneration = new Error("Offscreen 文档已换代");

function assertOffscreenEpoch(epoch: number): void {
  if (epoch !== offscreenEpoch) throw staleOffscreenGeneration;
}

function clearExitedTsExports(): void {
  for (const [id, task] of downloadTasks) {
    if (task.tsExportAttempt) downloadTasks.set(id, { ...task, tsExportAttempt: undefined,
      merge: task.merge?.status === "merging" ? undefined : task.merge });
  }
  for (const [id, task] of liveTasks) {
    if (task.tsExportAttempt) liveTasks.set(id, { ...task, tsExportAttempt: undefined,
      merge: task.merge?.status === "merging" ? undefined : task.merge });
  }
}

function observeOffscreenDocument(documentId: string): void {
  const previous = offscreenDocumentId;
  if (previous === documentId) return;
  offscreenDocumentId = documentId;
  offscreenEpoch++;
  if (!previous) return;
  clearExitedTsExports();
  recovered = false;
  const queue = getDefaultTaskQueue();
  queue.setSuspended(true);
  for (const id of queue.running()) {
    const item = queue.get(id);
    if (item && item.engine !== "direct" &&
        (offscreenOwners.get(id) === previous || offscreenDispatches.get(id)?.documentId === previous)) {
      offscreenDispatches.delete(id);
      offscreenOwners.delete(id);
      queue.release(id, { promote: false });
      const task = engineTask(item.engine, id);
      if (task && isActiveEngineStatus(item.engine, task.status)) {
        if (item.engine === "hls") downloadTasks.set(id, { ...task, status: "paused" } as HlsDownloadTask);
        else if (item.engine === "dash") dashTasks.set(id, { ...task, status: "paused" } as DashDownloadTask);
        else liveTasks.set(id, { ...task, status: "paused" } as LiveRecordingTask);
      }
    }
  }
  if (!hydrating) void hydrateDownloadTasks().catch((error) => console.warn("Offscreen 重建后对账失败：", error));
}

/**
 * 校验 Offscreen 状态回传是否属于当前文档代际。
 *
 * Chromium/Edge 不为 Offscreen 消息填充 sender.documentId，因此 Offscreen
 * 会在 READY 握手时取得自己的 documentId，并随每条状态回传携带。
 * 缺少令牌或令牌与本代文档不一致时一律拒绝，避免旧文档的迟到消息
 * 覆盖新文档状态或释放错误的队列槽位。
 */
function isOffscreenPage(sender: chrome.runtime.MessageSender): boolean {
  return !sender.tab && sender.url === chrome.runtime.getURL(OFFSCREEN_PATH);
}

async function acceptOffscreenSender(
  sender: chrome.runtime.MessageSender,
  message: { documentId?: unknown }
): Promise<boolean> {
  if (sender.url !== chrome.runtime.getURL(OFFSCREEN_PATH)) return false;
  const claimed =
    typeof message.documentId === "string" ? message.documentId : sender.documentId;
  if (!claimed) return false;
  try {
    const contexts = await getOffscreenContexts();
    const documentId = contexts[0]?.documentId;
    if (!documentId || offscreenDocumentId !== documentId) return false;
    if (claimed !== documentId) return false;
    if (sender.documentId && sender.documentId !== documentId) return false;
    return true;
  } catch {
    return false;
  }
}


export async function resetPersistedHydrateStateForTests(
  options: { clearIdb?: boolean } = {}
): Promise<void> {
  await hydrating?.catch(() => {});
  recovered = false;
  offscreenDocumentId = undefined;
  offscreenEpoch++;
  offscreenOwners.clear();
  const clearIdb = options.clearIdb !== false;
  const queue = getDefaultTaskQueue();
  const ids = [
    ...downloadTasks.keys(),
    ...dashTasks.keys(),
    ...liveTasks.keys(),
  ];
  for (const id of ids) {
    queue.release(id, { promote: false });
    dispatchedTaskIds.delete(id);
    offscreenDispatches.delete(id);
    taskStartPayloads.delete(id);
  }
  downloadTasks.clear();
  dashTasks.clear();
  liveTasks.clear();

  if (clearIdb) {
    for (const record of await listTasks().catch(() => [])) {
      await deleteTaskData(record.taskId).catch(() => {});
    }
    for (const record of await listDashTasks().catch(() => [])) {
      await deleteDashTask(record.taskId).catch(() => {});
    }
    for (const record of await listLiveTasks().catch(() => [])) {
      await deleteLiveTask(record.taskId).catch(() => {});
    }
    await resetStartFailureIsolationForTests().catch(() => {});
  }
}

async function requeuePersistedTask(
  item: TaskQueueItem,
  epoch = offscreenEpoch
): Promise<void> {
  assertOffscreenEpoch(epoch);
  if (getDefaultTaskQueue().isRunning(item.id) || getDefaultTaskQueue().isWaiting(item.id)) {
    return;
  }
  rememberStartPayload(item);
  const decision = getDefaultTaskQueue().request(item);
  if (decision.admitted) {
    await startAdmittedMaybe(decision.item);
  }
}

async function adoptIsolatedStartFailure(
  taskId: string,
  marks: Awaited<ReturnType<typeof loadStartFailureIsolationMap>>,
  persist: () => Promise<{ ok: boolean; error?: string }>,
  applyMemoryFailed: (reason: string) => void,
  epoch?: number
): Promise<boolean> {
  if (epoch !== undefined) assertOffscreenEpoch(epoch);
  const mark = marks[taskId];
  if (!mark) return false;
  const result = await persist();
  if (epoch !== undefined) assertOffscreenEpoch(epoch);
  if (result.ok) {
    await clearStartFailureIsolation(taskId, mark).catch(() => {});
    if (epoch !== undefined) assertOffscreenEpoch(epoch);
  } else {
    applyMemoryFailed(mark.reason);
  }
  return true;
}

async function loadIsolationMarksForHydrate(): Promise<{
  marks: Awaited<ReturnType<typeof loadStartFailureIsolationMap>>;
  allowRequeue: boolean;
}> {
  try {
    return {
      marks: await loadStartFailureIsolationMap(),
      allowRequeue: true,
    };
  } catch (error) {
    console.error(
      "读取启动失败隔离标记失败，本次恢复不会自动入队排队任务：",
      error
    );
    return { marks: {}, allowRequeue: false };
  }
}

async function hydrateDashTasks(epoch: number): Promise<void> {
  const { marks: isolationMarks, allowRequeue } = await loadIsolationMarksForHydrate();
  assertOffscreenEpoch(epoch);
  const records = await listDashTasks();
  assertOffscreenEpoch(epoch);
  await clearCommittedVodDispatchMarks("dash", records, isolationMarks, epoch);

  for (const record of records) {
    assertOffscreenEpoch(epoch);
    let task = dashTaskFromRecord(record);
    if (getDefaultTaskQueue().isRunning(task.id)) continue;
    const existing = dashTasks.get(task.id);
    if (existing && existing.updatedAt >= task.updatedAt) {
      task = existing;
    } else {
      dashTasks.set(task.id, task);
    }

    rememberStartPayload({
      id: task.id,
      pool: "vod",
      engine: "dash",
      mode: "start",
      tabId: task.tabId,
      sourceUrl: task.sourceUrl,
      filenameStem: task.filenameStem,
      downloadFolder: task.downloadFolder,
      audioOnly: task.audioOnly === true,
      videoRepresentationId: task.videoRepresentationId ?? null,
      audioRepresentationId: task.audioRepresentationId ?? null,
      priority: 0,
      enqueuedAt: task.startedAt,
    });

    if (record.status === "queued" && isPendingVodMark(isolationMarks[task.id], "dash", task.id)) continue;

    if (task.status === "downloading") {
      const paused = {
        ...task,
        status: "paused" as const,
        updatedAt: Date.now(),
      };
      dashTasks.set(paused.id, paused);
      await putDashTask(recordFromDashTask(paused)).catch(() => {});
      continue;
    }

    if (
      isolationMarks[task.id] && isolationMarks[task.id].reason !== DISPATCH_PENDING &&
      (task.status === "failed" || task.status === "canceled")
    ) {
      await clearStartFailureIsolation(task.id, isolationMarks[task.id]).catch(() => {});
    }

    if (task.status === "queued") {
      if (!allowRequeue) continue;
      assertOffscreenEpoch(epoch);
      const isolated = await adoptIsolatedStartFailure(
        task.id,
        isolationMarks,
        () => persistNeverStartedDash(task, "failed", isolationMarks[task.id]?.reason, epoch),
        (reason) => {
          dashTasks.set(task.id, {
            ...task,
            status: "failed",
            error: `启动失败状态未能保存：${reason}`,
            updatedAt: Date.now(),
          });
        },
        epoch
      );
      if (isolated) continue;
      assertOffscreenEpoch(epoch);
      await requeuePersistedTask({
        id: task.id,
        pool: "vod",
        engine: "dash",
        mode: "start",
        tabId: task.tabId,
        sourceUrl: task.sourceUrl,
        filenameStem: task.filenameStem,
        downloadFolder: task.downloadFolder,
        audioOnly: task.audioOnly === true,
        videoRepresentationId: task.videoRepresentationId ?? null,
        audioRepresentationId: task.audioRepresentationId ?? null,
        priority: 0,
        enqueuedAt: task.startedAt,
      });
    }
  }
}

async function hydrateQueuedLiveTasks(epoch: number): Promise<void> {
  const records = await listLiveTasks();
  assertOffscreenEpoch(epoch);
  const { marks: isolationMarks, allowRequeue } = await loadIsolationMarksForHydrate();
  assertOffscreenEpoch(epoch);

  for (const record of records) {
    assertOffscreenEpoch(epoch);
    const task = liveTaskFromRecord(record);
    const existing = liveTasks.get(task.id);
    if (!existing || (existing.updatedAt <= task.updatedAt &&
        (record.status === "queued" || (record.status === "paused" && existing.status === "queued")))) {
      liveTasks.set(task.id, task);
    }
    if (record.status === "paused" && hasLiveRecordingContext(record)) {
      dispatchedTaskIds.add(task.id);
    }

    rememberStartPayload({
      id: task.id,
      pool: "live",
      engine: "hls-live",
      mode: "start",
      tabId: task.tabId,
      sourceUrl: task.sourceUrl,
      filenameStem: task.filenameStem,
      downloadFolder: task.downloadFolder,
      variantUri: record.variantUri,
      priority: 0,
      enqueuedAt: task.startedAt,
    });

    if (
      isolationMarks[task.id] &&
      (task.status === "failed" || task.status === "stopped")
    ) {
      await clearStartFailureIsolation(task.id, isolationMarks[task.id]).catch(() => {});
    }

    const recoveringLive = isActiveEngineStatus("hls-live", task.status);
    if (task.status !== "queued" && !recoveringLive) continue;
    if (getDefaultTaskQueue().isRunning(task.id)) continue;
    const current = liveTasks.get(task.id);
    if (current && current.updatedAt > task.updatedAt &&
        !isActiveEngineStatus("hls-live", current.status)) continue;
    if (!allowRequeue) continue;

    if (recoveringLive && isolationMarks[task.id]?.reason === DISPATCH_PENDING) {
      const mark = isolationMarks[task.id];
      await clearStartFailureIsolation(task.id, mark).catch(() => {});
      assertOffscreenEpoch(epoch);
      delete isolationMarks[task.id]; // 已持久化的录制上下文证明曾接管。
    }
    assertOffscreenEpoch(epoch);
    const isolated = await adoptIsolatedStartFailure(
      task.id,
      isolationMarks,
      () =>
        persistNeverStartedLive(task, "failed", {
          error: isolationMarks[task.id]?.reason,
        }, epoch),
      (reason) => {
        liveTasks.set(task.id, {
          ...task,
          status: "failed",
          error: `启动失败状态未能保存：${reason}`,
          updatedAt: Date.now(),
        });
      },
      epoch
    );
    assertOffscreenEpoch(epoch);
    if (isolated) continue;

    if (recoveringLive) {
      // 排队期间保留原有直播记录和分片索引，真正准入后走 resume。
      dispatchedTaskIds.add(task.id);
      liveTasks.set(task.id, { ...task, status: "paused" });
    }
    assertOffscreenEpoch(epoch);
    await requeuePersistedTask({
      id: task.id,
      pool: "live",
      engine: "hls-live",
      mode: recoveringLive ? "resume" : "start",
      tabId: task.tabId,
      sourceUrl: task.sourceUrl,
      filenameStem: task.filenameStem,
      downloadFolder: task.downloadFolder,
      variantUri: record.variantUri,
      priority: 0,
      enqueuedAt: task.startedAt,
    });
  }
}

async function hydrateDownloadTasks(): Promise<void> {
  if (hydrating) return hydrating;
  if (recovered) return;

  const run = (async () => {
    while (!recovered) {
      const epoch = offscreenEpoch;
      try {
        await hydrateDownloadGeneration(epoch);
      } catch (error) {
        if (error !== staleOffscreenGeneration) throw error;
      }
    }
  })().finally(() => {
    if (hydrating === run) hydrating = null;
  });
  hydrating = run;
  return run;
}

async function hydrateDownloadGeneration(epoch: number): Promise<void> {
  const queue = getDefaultTaskQueue();
  queue.setSuspended(true);
    const snapshot = await readOffscreenTasks();
    assertOffscreenEpoch(epoch);
    if (snapshot?.pendingDispatchTaskIds?.length) throw new Error(DISPATCH_PENDING);
    if (snapshot) {
      for (const task of snapshot.hls) mergeEngineSnapshot("hls", task, true);
      for (const task of snapshot.dash) mergeEngineSnapshot("dash", task, true);
      for (const task of snapshot.live) mergeEngineSnapshot("hls-live", task, true);
    }
    const { marks: isolationMarks, allowRequeue } = await loadIsolationMarksForHydrate();
    assertOffscreenEpoch(epoch);
    const records = await loadRecoverableTasks();
    assertOffscreenEpoch(epoch);
    await clearCommittedVodDispatchMarks("hls", records.map(({ task }) => task), isolationMarks, epoch);

    for (const { task: record, segments } of records) {
      assertOffscreenEpoch(epoch);
      if (queue.isRunning(record.taskId)) continue;
      const existing = downloadTasks.get(record.taskId);

      // 已恢复的排队快照仍需经过持久化和隔离标记核对，不能因此跳过入队。
      if (existing && existing.updatedAt >= record.updatedAt && existing.status !== "queued") {
        continue;
      }

      const snapshot = rebuildTaskSnapshot(record, segments);
      downloadTasks.set(record.taskId, snapshot);
      rememberStartPayload({
        id: snapshot.id,
        pool: "vod",
        engine: "hls",
        mode: "start",
        tabId: snapshot.tabId,
        sourceUrl: snapshot.sourceUrl,
        filenameStem: snapshot.filenameStem,
        downloadFolder: snapshot.downloadFolder,
        audioOnly: snapshot.audioOnly === true,
        variantUri: record.variantUri ?? null,
        priority: 0,
        enqueuedAt: snapshot.startedAt,
      });
      if (
        isolationMarks[snapshot.id] && isolationMarks[snapshot.id].reason !== DISPATCH_PENDING &&
        (snapshot.status === "failed" || snapshot.status === "canceled")
      ) {
        await clearStartFailureIsolation(snapshot.id, isolationMarks[snapshot.id]).catch(() => {});
      }

      if (snapshot.status === "queued") {
        if (!allowRequeue || isPendingVodMark(isolationMarks[snapshot.id], "hls", snapshot.id)) continue;
        assertOffscreenEpoch(epoch);
        const isolated = await adoptIsolatedStartFailure(
          snapshot.id,
          isolationMarks,
          () =>
            persistNeverStartedHls(
              snapshot,
              "failed",
              isolationMarks[snapshot.id]?.reason,
              epoch
            ),
          (reason) => {
            downloadTasks.set(snapshot.id, {
              ...snapshot,
              status: "failed",
              error: `启动失败状态未能保存：${reason}`,
              updatedAt: Date.now(),
            });
          },
          epoch
        );
        if (isolated) continue;
        assertOffscreenEpoch(epoch);
        await requeuePersistedTask({
          id: snapshot.id,
          pool: "vod",
          engine: "hls",
          mode: "start",
          tabId: snapshot.tabId,
          sourceUrl: snapshot.sourceUrl,
          filenameStem: snapshot.filenameStem,
          downloadFolder: snapshot.downloadFolder,
          audioOnly: snapshot.audioOnly === true,
          variantUri: record.variantUri ?? null,
          priority: 0,
          enqueuedAt: snapshot.startedAt,
        });
        continue;
      }

      // 从未启动就暂停 / 取消 / 失败的记录不能记入 dispatched，
      // 否则用户继续时会走 resume，而 Offscreen 里并没有这份任务。
      const neverStartedRecord =
        !record.plan &&
        (record.totalSegments ?? 0) === 0 &&
        (segments?.length ?? 0) === 0;
      if (
        neverStartedRecord &&
        (snapshot.status === "paused" ||
          snapshot.status === "canceled" ||
          snapshot.status === "failed")
      ) {
        continue;
      }

      dispatchedTaskIds.add(record.taskId);
    }

    assertOffscreenEpoch(epoch);
    await hydrateDirectTasks();
    assertOffscreenEpoch(epoch);
    await hydrateDashTasks(epoch);
    assertOffscreenEpoch(epoch);
    await hydrateQueuedLiveTasks(epoch);
    assertOffscreenEpoch(epoch);

    queue.setSuspended(false);
    recovered = true;
    const starts: Promise<void>[] = [];
    for (const pool of ["vod", "live"] as const) {
      for (let next = queue.promote(pool); next; next = queue.promote(pool)) {
        starts.push(startAdmittedMaybe(next));
      }
    }
    await Promise.all(starts);
}

/**
 * 启动一个 HLS 分片下载任务，并转交给 Offscreen Document 执行。
 */
const VOD_FREE_STATUSES = new Set([
  "paused",
  "completed",
  "failed",
  "canceled",
]);

const LIVE_FREE_STATUSES = new Set(["paused", "stopped", "failed"]);

/** 已经向 Offscreen 发过启动 / 继续的任务。用来区分「从未启动」和「跑过再暂停」。 */
const dispatchedTaskIds = new Set<string>();
type OffscreenDispatchAttempt = {
  item: TaskQueueItem;
  before?: EngineSnapshot;
  documentId?: string;
  uncertain: boolean;
};
const offscreenDispatches = new Map<string, OffscreenDispatchAttempt>();
const offscreenOwners = new Map<string, string | undefined>();
const DISPATCH_PENDING = "派发结果待确认；未自动重新派发";

type VodOffscreenEngine = "hls" | "dash";

function isPendingVodMark(
  mark: IsolatedStartFailure | undefined, engine: VodOffscreenEngine, taskId: string
): mark is IsolatedStartFailure {
  return mark?.reason === DISPATCH_PENDING && mark.engine === engine && mark.taskId === taskId;
}

async function clearCommittedVodDispatchMarks(
  engine: VodOffscreenEngine,
  records: readonly { taskId: string; status?: string }[],
  marks: Awaited<ReturnType<typeof loadStartFailureIsolationMap>>,
  epoch = offscreenEpoch
): Promise<void> {
  for (const { taskId, status } of records) {
    assertOffscreenEpoch(epoch);
    const mark = marks[taskId];
    if (status === "completed" && isPendingVodMark(mark, engine, taskId)) {
      await clearStartFailureIsolation(taskId, mark).catch(() => {});
    }
  }
}

async function reconcileCommittedVodDispatchMarks(): Promise<void> {
  // 先读标记，再读持久状态，不能用旧状态为期间写入的新标记作证。
  const marks = await loadStartFailureIsolationMap().catch(() => ({}));
  await Promise.all((["hls", "dash"] as const).map(async (engine) => {
    if (!Object.values(marks).some((mark) => isPendingVodMark(mark, engine, mark.taskId))) return;
    const records = await (engine === "hls" ? listTasks() : listDashTasks()).catch(() => []);
    await clearCommittedVodDispatchMarks(engine, records, marks);
  }));
}

/** 首次启动所需的载荷，供排队中暂停后再继续时改为 start 而不是 resume。 */
const taskStartPayloads = new Map<string, TaskQueueItem>();

function readPriority(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : 0;
}

function emptyDashProgress(): DashDownloadTask["video"] {
  return { total: 0, completed: 0, failed: 0, bytes: 0 };
}


function isActiveEngineStatus(engine: TaskQueueItem["engine"], status: string): boolean {
  return engine === "hls-live"
    ? status === "starting" || status === "observing" || status === "recording"
    : status === "downloading";
}

type OffscreenEngine = Exclude<TaskQueueItem["engine"], "direct">;
type EngineSnapshot = HlsDownloadTask | DashDownloadTask | LiveRecordingTask;

function engineTask(engine: TaskQueueItem["engine"], id: string) {
  if (engine === "hls") return downloadTasks.get(id);
  if (engine === "dash") return dashTasks.get(id);
  if (engine === "hls-live") return liveTasks.get(id);
  return undefined;
}

function mergeEngineSnapshot(engine: OffscreenEngine, task: EngineSnapshot, recover = false): void {
  const queue = getDefaultTaskQueue();
  const current = engineTask(engine, task.id);
  const active = isActiveEngineStatus(engine, task.status);
  const before = offscreenDispatches.get(task.id)?.before;
  if (!active && before?.status === task.status && task.updatedAt <= before.updatedAt) return;
  if (current && task.updatedAt < current.updatedAt) return;
  if (current && task.updatedAt === current.updatedAt && !recover &&
      current.status !== task.status && !queue.isRunning(task.id)) return;
  if (queue.isWaiting(task.id) && !recover) return;
  // 本地暂停/取消或失败不能被旧快照改回；显式继续占槽后才接受新状态。
  if (current && !queue.isRunning(task.id) && !recover &&
      ["paused", "canceled", "stopped", "failed", "completed"].includes(current.status) &&
      current.status !== task.status) return;

  if (engine === "hls") downloadTasks.set(task.id, task as HlsDownloadTask);
  else if (engine === "dash") dashTasks.set(task.id, task as DashDownloadTask);
  else liveTasks.set(task.id, task as LiveRecordingTask);

  // 直播的暂停快照也可能只是排队占位；冷启动由持久录制上下文确认接管。
  if (task.status !== "queued" && !(engine === "hls-live" && task.status === "paused")) {
    dispatchedTaskIds.add(task.id);
  }
  if (recover && active) {
    offscreenOwners.set(task.id, offscreenDocumentId);
    queue.adoptRunning({
      id: task.id, engine, pool: engine === "hls-live" ? "live" : "vod",
      mode: "resume", tabId: task.tabId, sourceUrl: task.sourceUrl,
      priority: 0, enqueuedAt: task.startedAt,
    });
  }
  onEngineStatus(engine, task.id, task.status);
}

function onEngineStatus(
  engine: "hls" | "dash" | "hls-live" | "direct",
  taskId: string,
  status: string
): void {
  const free =
    engine === "hls-live"
      ? LIVE_FREE_STATUSES.has(status)
      : VOD_FREE_STATUSES.has(status);

  if (!free) return;

  // MSE 任务的补头规则只在下载期间需要；暂停后继续时派发会重新安装
  if (engine === "dash") releaseMseHeaderRules(taskId);
  if (engine !== "direct") {
    const attempt = offscreenDispatches.get(taskId);
    if (attempt?.uncertain) offscreenDispatches.delete(taskId);
  }
  const queue = getDefaultTaskQueue();
  if (!queue.isRunning(taskId)) return;

  const next = queue.release(taskId, { promote: true });
  void startAdmittedMaybe(next);
}

function persistErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function persistNeverStartedHls(
  task: HlsDownloadTask,
  status: "paused" | "canceled" | "failed",
  error?: string,
  epoch?: number
): Promise<{ ok: boolean; error?: string }> {
  const mark = await loadStartFailureIsolationMap().then((marks) => marks[task.id]).catch(() => undefined);
  const checkGeneration = () => { if (epoch !== undefined) assertOffscreenEpoch(epoch); };
  checkGeneration();
  const updated: HlsDownloadTask = {
    ...task,
    status,
    error,
    updatedAt: Date.now(),
  };
  const saved = payloadFor(task.id);
  const previous = await getTask(task.id).catch(() => undefined);
  checkGeneration();
  try {
    await putTask(
      queuedHlsStorageTask({
        taskId: task.id,
        tabId: task.tabId,
        sourceUrl: task.sourceUrl,
        filenameStem: task.filenameStem ?? saved?.filenameStem ?? previous?.filenameStem,
        downloadFolder: task.downloadFolder ?? saved?.downloadFolder ?? previous?.downloadFolder,
        audioOnly: task.audioOnly === true || previous?.audioOnly === true,
        variantUri: saved?.variantUri ?? previous?.variantUri ?? null,
        startedAt: task.startedAt,
        updatedAt: updated.updatedAt,
        status,
        error,
      })
    );
  } catch (persistError) {
    return { ok: false, error: persistErrorMessage(persistError) };
  }
  checkGeneration();
  downloadTasks.set(task.id, updated);
  if (mark && (status === "failed" || status === "canceled")) {
    await clearStartFailureIsolation(task.id, mark).catch(() => {});
  }
  return { ok: true };
}

async function persistNeverStartedDash(
  task: DashDownloadTask,
  status: "paused" | "canceled" | "failed",
  error?: string,
  epoch?: number
): Promise<{ ok: boolean; error?: string }> {
  const mark = await loadStartFailureIsolationMap().then((marks) => marks[task.id]).catch(() => undefined);
  const checkGeneration = () => { if (epoch !== undefined) assertOffscreenEpoch(epoch); };
  checkGeneration();
  const updated: DashDownloadTask = {
    ...task,
    status,
    error,
    updatedAt: Date.now(),
  };
  try {
    await putDashTask(recordFromDashTask(updated));
  } catch (persistError) {
    return { ok: false, error: persistErrorMessage(persistError) };
  }
  checkGeneration();
  dashTasks.set(task.id, updated);
  if (mark && (status === "failed" || status === "canceled")) {
    await clearStartFailureIsolation(task.id, mark).catch(() => {});
  }
  return { ok: true };
}

async function persistNeverStartedLive(
  task: LiveRecordingTask,
  status: "paused" | "stopped" | "failed",
  extra: { error?: string; stopReason?: LiveRecordingTask["stopReason"] } = {},
  epoch?: number
): Promise<{ ok: boolean; error?: string }> {
  const mark = await loadStartFailureIsolationMap().then((marks) => marks[task.id]).catch(() => undefined);
  const checkGeneration = () => { if (epoch !== undefined) assertOffscreenEpoch(epoch); };
  checkGeneration();
  const updated: LiveRecordingTask = {
    ...task,
    status,
    error: extra.error,
    stopReason: extra.stopReason ?? task.stopReason,
    updatedAt: Date.now(),
  };
  const saved = payloadFor(task.id);
  const previous = await getLiveTask(task.id).catch(() => undefined);
  checkGeneration();
  try {
    await putLiveTask(
      queuedLiveStorageTask({
        taskId: task.id,
        tabId: task.tabId,
        sourceUrl: task.sourceUrl,
        filenameStem: task.filenameStem ?? saved?.filenameStem ?? previous?.filenameStem,
        downloadFolder: task.downloadFolder ?? saved?.downloadFolder ?? previous?.downloadFolder,
        variantUri: saved?.variantUri ?? previous?.variantUri ?? null,
        startedAt: task.startedAt,
        updatedAt: updated.updatedAt,
        status,
        error: extra.error,
        stopReason: updated.stopReason,
      })
    );
  } catch (persistError) {
    return { ok: false, error: persistErrorMessage(persistError) };
  }
  checkGeneration();
  liveTasks.set(task.id, updated);
  if (mark && (status === "failed" || status === "stopped")) {
    await clearStartFailureIsolation(task.id, mark).catch(() => {});
  }
  return { ok: true };
}

async function markQueueItemFailed(
  item: TaskQueueItem,
  error: unknown
): Promise<{ persistError?: string }> {
  const message = persistErrorMessage(error);
  const persistFailed = async (
    persistError: string,
    applyMemory: () => void,
    engine: TaskQueueItem["engine"],
    taskId: string
  ) => {
    // 不伪造「失败状态已落盘」。内存改为 failed，避免本会话仍显示排队。
    // IDB 可能仍是 queued：同时写入 chrome.storage.local 隔离标记，
    // 重启 hydrate 时先检查标记，不再把该任务重新入队。
    applyMemory();
    await markStartFailureIsolation(taskId, persistError, engine).catch(
      (error) => {
        console.warn("启动失败隔离标记写入失败：", error);
      }
    );
    return { persistError };
  };

  if (item.engine === "hls") {
    const task = downloadTasks.get(item.id);
    if (!task) return {};
    const result = await persistNeverStartedHls(task, "failed", message);
    if (!result.ok) {
      return persistFailed(
        result.error ?? "任务失败状态写入失败",
        () => {
          downloadTasks.set(item.id, {
            ...task,
            status: "failed",
            error: `${message}；失败状态未能保存：${result.error}`,
            updatedAt: Date.now(),
          });
        },
        "hls",
        item.id
      );
    }
    return {};
  }

  if (item.engine === "dash") {
    const task = dashTasks.get(item.id);
    if (!task) return {};
    const result = await persistNeverStartedDash(task, "failed", message);
    if (!result.ok) {
      return persistFailed(
        result.error ?? "任务失败状态写入失败",
        () => {
          dashTasks.set(item.id, {
            ...task,
            status: "failed",
            error: `${message}；失败状态未能保存：${result.error}`,
            updatedAt: Date.now(),
          });
        },
        "dash",
        item.id
      );
    }
    return {};
  }

  if (item.engine === "direct") {
    const direct = directTasks.get(item.id);
    if (!direct) return {};
    const updated = {
      ...direct,
      status: "failed" as const,
      error: message,
      updatedAt: Date.now(),
    };
    try {
      await persistDirectTask(updated, true);
      upsertDirectTask(updated, false);
      await clearStartFailureIsolation(item.id).catch(() => {});
    } catch (persistError) {
      const detail = persistErrorMessage(persistError);
      upsertDirectTask(
        {
          ...updated,
          error: `${message}；失败状态未能保存：${detail}`,
        },
        false
      );
      await markStartFailureIsolation(item.id, detail, "direct").catch(
        (error) => {
          console.warn("启动失败隔离标记写入失败：", error);
        }
      );
      return { persistError: detail };
    }
    return {};
  }

  const task = liveTasks.get(item.id);
  if (!task) return {};
  const result = await persistNeverStartedLive(task, "failed", {
    error: message,
  });
  if (!result.ok) {
    return persistFailed(
      result.error ?? "任务失败状态写入失败",
      () => {
        liveTasks.set(item.id, {
          ...task,
          status: "failed",
          error: `${message}；失败状态未能保存：${result.error}`,
          updatedAt: Date.now(),
        });
      },
      "hls-live",
      item.id
    );
  }
  return {};
}

type OffscreenTaskSnapshot = {
  ok: true;
  hls: HlsDownloadTask[];
  dash: DashDownloadTask[];
  live: LiveRecordingTask[];
  pendingDispatchTaskIds?: string[];
};

type OffscreenProbe =
  | { kind: "absent" }
  | { kind: "snapshot"; snapshot: OffscreenTaskSnapshot; documentId?: string };

async function probeOffscreenTasks(): Promise<OffscreenProbe> {
  const contexts = await getOffscreenContexts();
  if (!contexts.length) return { kind: "absent" };
  const documentId = contexts[0].documentId;
  const epoch = offscreenEpoch;
  await waitForOffscreenReady();
  assertOffscreenEpoch(epoch);
  const snapshot = (await chrome.runtime.sendMessage({
    type: "OFFSCREEN_SYNC_TASKS",
  })) as OffscreenTaskSnapshot | undefined;
  assertOffscreenEpoch(epoch);
  const currentContexts = await getOffscreenContexts();
  assertOffscreenEpoch(epoch);
  if (currentContexts[0]?.documentId !== documentId) throw staleOffscreenGeneration;
  if (snapshot?.ok !== true || !Array.isArray(snapshot.hls) ||
      !Array.isArray(snapshot.dash) || !Array.isArray(snapshot.live)) {
    throw new Error("未收到下载引擎的运行任务清单");
  }
  return { kind: "snapshot", snapshot, documentId };
}

async function readOffscreenTasks(): Promise<OffscreenTaskSnapshot | undefined> {
  const probe = await probeOffscreenTasks();
  if (probe.kind === "snapshot") return probe.snapshot;
}

type DispatchOutcome = { status: "accepted" } | { status: "rejected" | "unknown"; error: string };

function pendingOffscreenDispatch(snapshot: OffscreenTaskSnapshot | undefined, id: string): boolean {
  return snapshot?.pendingDispatchTaskIds?.includes(id) === true;
}

function inspectOffscreenDispatch(
  attempt: { item: TaskQueueItem; before?: EngineSnapshot },
  snapshot: OffscreenTaskSnapshot | undefined
): DispatchOutcome {
  const { item, before } = attempt;
  const { engine, id } = item;
  if (engine === "direct") throw new Error("Direct 不使用 Offscreen 派发");
  const remote = (engine === "hls" ? snapshot?.hls :
    engine === "dash" ? snapshot?.dash : snapshot?.live)?.find((task) => task.id === id);
  const current = engineTask(engine, id);
  if (remote && (isActiveEngineStatus(engine, remote.status) ||
      (remote.status !== "queued" && (!before || remote.updatedAt > before.updatedAt ||
        (remote.updatedAt === before.updatedAt && remote.status !== before.status))))) {
    mergeEngineSnapshot(engine, remote);
    return { status: "accepted" };
  }
  if (current && current.status !== "queued" && (!before || current.updatedAt > before.updatedAt ||
      current.status !== before.status)) return { status: "accepted" };
  if (pendingOffscreenDispatch(snapshot, id)) return { status: "unknown", error: DISPATCH_PENDING };
  if (snapshot) {
    return { status: "rejected", error: "下载引擎清单确认未接管任务" };
  }
  return { status: "unknown", error: DISPATCH_PENDING };
}

async function sendDispatchCommand(
  item: TaskQueueItem,
  message: { type: string; taskId: string; [key: string]: unknown }
): Promise<void> {
  const { engine, id } = item;
  const attempt: OffscreenDispatchAttempt = {
    item, before: engineTask(engine, id), uncertain: false,
  };
  offscreenDispatches.set(id, attempt);
  let sent = false;
  try {
    // 先留下派发意图；Worker 中断后，排队记录不能因此盲目重发。
    if (item.mode === "start") await markStartFailureIsolation(id, DISPATCH_PENDING, engine);
    if (getDefaultTaskQueue().get(id) !== item) throw new Error("任务的派发已失效");
    attempt.documentId = offscreenDocumentId;
    offscreenOwners.set(id, attempt.documentId);
    sent = true;
    const response = await chrome.runtime.sendMessage(message).catch(() => undefined) as
      { ok?: boolean; error?: string } | undefined;
    const probe = response?.ok === undefined
      ? await probeOffscreenTasks().catch(() => undefined) : undefined;
    if (offscreenDispatches.get(id) !== attempt || getDefaultTaskQueue().get(id) !== item) return;
    const snapshot = probe?.kind === "snapshot" && probe.documentId === attempt.documentId &&
      offscreenDocumentId === attempt.documentId ? probe.snapshot : undefined;
    const outcome: DispatchOutcome = response?.ok === true ? { status: "accepted" } :
      response?.ok === false ? { status: "rejected", error: response.error ?? "下载引擎拒绝派发" } :
      inspectOffscreenDispatch(attempt, snapshot);
    if (outcome.status === "accepted") return;
    if (outcome.status === "unknown") {
      attempt.uncertain = true;
      dispatchedTaskIds.add(id);
      throw new Error(outcome.error);
    }
    throw new Error(outcome.error);
  } finally {
    if (offscreenDispatches.get(id) === attempt && (!sent || !attempt.uncertain)) offscreenDispatches.delete(id);
  }
}

async function recoverExitedVodAttempt({ engine, id }: TaskQueueItem): Promise<void> {
  if (engine !== "hls" && engine !== "dash") return;
  const epoch = offscreenEpoch;
  const current = engineTask(engine, id);
  try {
    if (engine === "hls") {
      const record = await getTask(id);
      if (!record || record.status === "queued") return;
      const segments = await getSegments(id);
      assertOffscreenEpoch(epoch);
      if (getDefaultTaskQueue().has(id) || downloadTasks.get(id) !== current) return;
      downloadTasks.set(id, { ...rebuildTaskSnapshot(record, segments), updatedAt: Math.max(record.updatedAt, current?.updatedAt ?? 0) });
    } else {
      const record = await getDashTask(id);
      assertOffscreenEpoch(epoch);
      if (!record || record.status === "queued" || getDefaultTaskQueue().has(id) ||
          dashTasks.get(id) !== current) return;
      const task = dashTaskFromRecord(record);
      dashTasks.set(id, { ...task, status: task.status === "downloading" ? "paused" : task.status, updatedAt: Math.max(task.updatedAt, current?.updatedAt ?? 0) });
    }
  } catch {
    // 读库失败不阻塞队列，也不抹掉上一次派发的证据。
  }
}

async function reconcileUnifiedOffscreenTasks(): Promise<void> {
  const queue = getDefaultTaskQueue();
  const attempts = new Map([...offscreenDispatches].filter(([, attempt]) => attempt.uncertain));
  for (const id of queue.running()) {
    const item = queue.get(id);
    if (item && item.engine !== "direct" && offscreenOwners.has(id) && !attempts.has(id)) {
      attempts.set(id, { item, documentId: offscreenOwners.get(id), uncertain: false });
    }
  }
  const documentId = offscreenDocumentId;
  const creationEpoch = offscreenCreationEpoch;
  const creating = offscreenCreating;
  const probe = await probeOffscreenTasks().catch(() => undefined);
  if (!probe) return;
  const sameGeneration = () => creationEpoch === offscreenCreationEpoch &&
    (offscreenDocumentId === documentId ||
      (!documentId && probe.kind === "snapshot" && probe.documentId === offscreenDocumentId));
  if (!sameGeneration()) return;

  if (probe.kind === "absent") {
    if (creating || offscreenCreating || !documentId) return;
    clearExitedTsExports();
    const pools = new Set<TaskQueueItem["pool"]>();
    const recoveries: Promise<void>[] = [];
    for (const [id, attempt] of attempts) {
      if (attempt.documentId !== documentId || (attempt.uncertain && offscreenDispatches.get(id) !== attempt) ||
          queue.get(id) !== attempt.item || !queue.isRunning(id)) continue;
      // 文档退出并不等于明确拒绝。不要改写上次派发的持久数据，也不要自动重发。
      offscreenDispatches.delete(id);
      offscreenOwners.delete(id);
      queue.release(id, { promote: false });
      const task = engineTask(attempt.item.engine, id);
      if (task && (task.status === "queued" || isActiveEngineStatus(attempt.item.engine, task.status))) {
        if (attempt.item.engine === "hls") downloadTasks.set(id, { ...task, status: "paused" } as HlsDownloadTask);
        else if (attempt.item.engine === "dash") dashTasks.set(id, { ...task, status: "paused" } as DashDownloadTask);
        else liveTasks.set(id, { ...task, status: "paused" } as LiveRecordingTask);
      }
      pools.add(attempt.item.pool);
      recoveries.push(recoverExitedVodAttempt(attempt.item));
    }
    for (const pool of pools) {
      for (let next = queue.promote(pool); next; next = queue.promote(pool)) {
        void startAdmittedMaybe(next);
      }
    }
    await Promise.all(recoveries);
    return;
  }

  if (probe.documentId !== offscreenDocumentId) return;
  const { snapshot } = probe;
  for (const [id, attempt] of attempts) {
    if (!sameGeneration()) return;
    if (offscreenDispatches.get(id) !== attempt || queue.get(id) !== attempt.item ||
        attempt.documentId !== probe.documentId) continue;
    const outcome = inspectOffscreenDispatch(attempt, snapshot);
    if (outcome.status === "unknown") continue;
    offscreenDispatches.delete(id);
    if (outcome.status === "rejected") await rejectAdmitted(attempt.item, new Error(outcome.error));
  }
  if (!sameGeneration()) return;
  for (const task of snapshot.hls) mergeEngineSnapshot("hls", task);
  for (const task of snapshot.dash) mergeEngineSnapshot("dash", task);
  for (const task of snapshot.live) mergeEngineSnapshot("hls-live", task);
}

async function dispatchQueueItem(item: TaskQueueItem): Promise<void> {
  if (item.engine !== "direct") {
    await ensureOffscreenDocument();
  }

  if (item.engine === "hls") {
    if (item.mode === "resume") {
      await sendDispatchCommand(item, {
        type: "OFFSCREEN_RESUME_TASK",
        taskId: item.id,
      });
    } else {
      await sendDispatchCommand(item, {
        type: "OFFSCREEN_START_TASK",
        taskId: item.id,
        tabId: item.tabId,
        sourceUrl: item.sourceUrl,
        filenameStem: item.filenameStem,
        ...(item.downloadFolder ? { downloadFolder: item.downloadFolder } : {}),
        ...(item.audioOnly ? { audioOnly: true } : {}),
        variantUri: item.variantUri ?? null,
      });
    }
  } else if (item.engine === "dash") {
    // MSE 任务的补头规则在派发前确保已安装；Service Worker 重启后内存引用会丢失，按需重新安装
    await holdMseHeaderRules(item);
    if (item.mode === "resume") {
      await sendDispatchCommand(item, {
        type: "OFFSCREEN_RESUME_DASH_TASK",
        taskId: item.id,
      });
    } else {
      const task = dashTasks.get(item.id);
      await sendDispatchCommand(item, {
        type: "OFFSCREEN_START_DASH_TASK",
        taskId: item.id,
        tabId: item.tabId,
        sourceUrl: item.sourceUrl,
        filenameStem: item.filenameStem,
        ...(item.downloadFolder ? { downloadFolder: item.downloadFolder } : {}),
        ...(item.audioOnly ? { audioOnly: true } : {}),
        videoRepresentationId: item.videoRepresentationId ?? null,
        audioRepresentationId: item.audioRepresentationId ?? null,
        manifestSnapshot: task?.manifestSnapshot,
        pageOrigin: task?.pageOrigin,
      });
    }
  } else if (item.engine === "direct") {
    const current = directTasks.get(item.id);
    if (
      item.mode === "resume" &&
      current &&
      typeof current.chromeDownloadId === "number"
    ) {
      await chrome.downloads.resume(current.chromeDownloadId);
      upsertDirectTask(
        {
          ...current,
          status: "downloading",
          updatedAt: Date.now(),
        },
        true
      );
    } else {
      await startDirectChromeDownload(item);
    }
  } else if (item.mode === "resume") {
    await sendDispatchCommand(item, {
      type: "OFFSCREEN_RESUME_LIVE",
      taskId: item.id,
    });
  } else {
    const existing = liveTasks.get(item.id);
    if (existing && existing.status === "queued") {
      liveTasks.set(item.id, {
        ...existing,
        status: "starting",
        updatedAt: Date.now(),
      });
    }

    // Offscreen 文档没有 chrome.storage：分卷设置必须在 Worker 读取后随消息下发。
    let volumeSettings = normalizeLiveVolumeSettings(undefined);
    try {
      const stored = await chrome.storage.local.get(LIVE_VOLUME_SETTINGS_KEY);
      volumeSettings = normalizeLiveVolumeSettings(stored[LIVE_VOLUME_SETTINGS_KEY]);
    } catch {
      // 读取失败回退默认设置，不阻断录制启动。
    }
    // 自动分卷仅高级会员可用；在途录制不打断，下次启动生效。
    await ensureLicenseLoaded();
    if (currentLicenseTier() !== "premium") {
      volumeSettings = { ...volumeSettings, enabled: false };
    }
    await sendDispatchCommand(item, {
      type: "OFFSCREEN_START_LIVE",
      taskId: item.id,
      tabId: item.tabId,
      sourceUrl: item.sourceUrl,
      filenameStem: item.filenameStem,
      ...(item.downloadFolder ? { downloadFolder: item.downloadFolder } : {}),
      variantUri: item.variantUri ?? null,
      volumeSettings,
    });
  }

  dispatchedTaskIds.add(item.id);
}

async function rejectAdmitted(item: TaskQueueItem, error: unknown): Promise<{ persistError?: string }> {
  const marked = item.mode === "resume" && item.engine !== "direct"
    ? {} // 拒绝继续不应覆盖已保存的下载计划和分片。
    : await markQueueItemFailed(item, error);
  if (!marked.persistError && item.engine !== "direct" && item.mode === "start") {
    await clearStartFailureIsolation(item.id).catch(() => {});
  }
  if (getDefaultTaskQueue().get(item.id) === item) {
    if (item.mode === "start") dispatchedTaskIds.delete(item.id);
    const next = getDefaultTaskQueue().release(item.id, { promote: true });
    void startAdmittedMaybe(next);
  }
  return marked;
}

async function startAdmitted(item: TaskQueueItem): Promise<void> {
  try {
    await dispatchQueueItem(item);
  } catch (error) {
    // 同一个派发已由终态消息释放时，迟到的错误不得改变下一轮状态。
    if (getDefaultTaskQueue().get(item.id) !== item) throw error;
    if (offscreenDispatches.get(item.id)?.uncertain) throw error;
    const marked = await rejectAdmitted(item, error);
    if (marked.persistError) {
      throw new Error(
        `${persistErrorMessage(error)}；失败状态未能保存：${marked.persistError}`
      );
    }
    throw error;
  }
}

async function startAdmittedMaybe(
  item: TaskQueueItem | undefined
): Promise<void> {
  if (item) await startAdmitted(item).catch((error) => {
    console.warn(`任务 ${item.id} 派发失败：`, error);
  });
}

function wasNeverStarted(taskId: string): boolean {
  return !dispatchedTaskIds.has(taskId) && !offscreenDispatches.has(taskId);
}

function rememberStartPayload(item: TaskQueueItem): void {
  taskStartPayloads.set(item.id, item);
}

function startOrResumeMode(taskId: string): "start" | "resume" {
  if (wasNeverStarted(taskId)) return "start";
  // 浏览器重启后 Offscreen 已不在。从未真正下过片的任务若被误记入
  // dispatched，继续时仍应走 start，才能带上恢复出的 Variant / 音轨。
  const hls = downloadTasks.get(taskId);
  if (hls && (hls.total ?? 0) === 0 && (hls.completed ?? 0) === 0) {
    return "start";
  }
  return "resume";
}

function payloadFor(taskId: string): TaskQueueItem | undefined {
  return taskStartPayloads.get(taskId) ?? getDefaultTaskQueue().get(taskId);
}

function clearHlsForSource(tabId: number, sourceUrl: string): void {
  const queue = getDefaultTaskQueue();

  for (const [id, existing] of [...downloadTasks]) {
    if (existing.tabId !== tabId || existing.sourceUrl !== sourceUrl) {
      continue;
    }

    if (offscreenDispatches.has(id) || queue.isRunning(id)) {
      throw new Error("已有同源任务正在执行或等待确认，请先停止旧任务");
    }
    const neverStarted = wasNeverStarted(id);
    queue.release(id, { promote: false });
    downloadTasks.delete(id);
    if (neverStarted) {
      void deleteTaskData(id).catch(() => {});
    }

    if (!neverStarted) {
      void chrome.runtime
        .sendMessage({
          type: "OFFSCREEN_CANCEL_TASK",
          taskId: id,
        })
        .catch(() => {});
    }
  }
}

/** MSE 任务持有的补头规则引用；任务终态或删除时释放 */
const mseHeaderHolders = new Map<string, ReleaseMseHeaderRules>();

/** 正在探测的 MSE 轨道键（tabId:frameId:路径末段|总长），避免同一轨道重复探测与发卡 */
const mseProbing = new Set<string>();

function mseHeaderEntry(task: DashDownloadTask | undefined): { hostname: string; origin: string } | undefined {
  if (!task?.manifestSnapshot || !task.pageOrigin) return undefined;
  try {
    return { hostname: new URL(task.sourceUrl).hostname, origin: task.pageOrigin };
  } catch {
    return undefined;
  }
}

async function holdMseHeaderRules(item: TaskQueueItem): Promise<void> {
  if (mseHeaderHolders.has(item.id)) return;
  const entry = mseHeaderEntry(dashTasks.get(item.id));
  if (!entry) return;
  const release = await acquireMseHeaderRules([entry]);
  mseHeaderHolders.set(item.id, release);
}

function releaseMseHeaderRules(taskId: string): void {
  const release = mseHeaderHolders.get(taskId);
  if (!release) return;
  mseHeaderHolders.delete(taskId);
  void release().catch(() => {});
}

/** MSE 轨道去重键：路径末段 + 总长（同一轨道的签名参数可能变化） */
function mseTrackKey(url: string, sizeBytes: number): string {
  try {
    return `${new URL(url).pathname.split("/").pop() ?? url}|${sizeBytes}`;
  } catch {
    return `${url}|${sizeBytes}`;
  }
}

/**
 * 探测 MSE 分片后发布卡片；探测失败也发布，但带 mseError 并禁用下载。
 * 同一轨道（路径末段 + 总长相同）只保留首次见到的地址。
 */
async function publishMseCandidate(
  candidate: NetworkMediaCandidate & { kind: "mse" },
  isSessionCurrent: () => boolean
): Promise<void> {
  const { tabId, url, sizeBytes, detectedAt, frameId } = candidate;
  const key = mseTrackKey(url, sizeBytes);
  const inflightKey = `${tabId}:${frameId}:${key}`;
  if (mseProbing.has(inflightKey)) return;
  mseProbing.add(inflightKey);
  try {
    const existing = tabMedia.get(tabId)?.network.get(frameId);
    if (existing && [...existing.values()].some((video) =>
      video.kind === "mse" && video.sizeBytes === sizeBytes && mseTrackKey(video.url, sizeBytes) === key
    )) return;

    let track: Pick<DetectedVideo, "mseTrack" | "codecs" | "duration"> | undefined;
    let mseError: string | undefined;
    const frameUrl = tabMedia.get(tabId)?.frames.get(frameId)?.url;
    try {
      if (!frameUrl) throw new MseProbeError("network", "无法确定页面 origin");
      const probed = await probeMseTrack(url, {
        expectedTotal: sizeBytes,
        pageOrigin: new URL(frameUrl).origin,
        hostname: new URL(url).hostname,
      });
      track = {
        mseTrack: probed.base.trackKind,
        codecs: probed.base.codecString ?? probed.base.codec,
        ...(probed.base.durationSeconds !== undefined
          ? { duration: probed.base.durationSeconds }
          : {}),
      };
    } catch (error) {
      mseError = error instanceof MseProbeError
        ? mseProbeErrorMessage(error)
        : `探测失败：${persistErrorMessage(error)}`;
    }
    if (!isSessionCurrent()) return;
    await upsertNetworkMedia(candidate, {
      id: stableId(url), url, kind: "mse", sources: ["network"], pageTitle: "", detectedAt,
      updatedAt: detectedAt, sizeBytes, sizeStatus: "known",
      ...(track ?? {}),
      ...(mseError ? { mseError } : {}),
    }, isSessionCurrent);
  } finally {
    mseProbing.delete(inflightKey);
  }
}

function clearDashForSource(tabId: number, sourceUrl: string): void {
  const queue = getDefaultTaskQueue();

  for (const [id, existing] of [...dashTasks]) {
    if (existing.tabId !== tabId || existing.sourceUrl !== sourceUrl) {
      continue;
    }

    if (offscreenDispatches.has(id) || queue.isRunning(id)) {
      throw new Error("已有同源任务正在执行或等待确认，请先停止旧任务");
    }
    const neverStarted = wasNeverStarted(id);
    queue.release(id, { promote: false });
    dashTasks.delete(id);
    releaseMseHeaderRules(id);
    if (neverStarted) {
      void deleteDashTask(id).catch(() => {});
    }

    if (!neverStarted) {
      void chrome.runtime
        .sendMessage({
          type: "OFFSCREEN_CANCEL_DASH_TASK",
          taskId: id,
        })
        .catch(() => {});
    }
  }
}

function clearLiveForSource(tabId: number, sourceUrl: string): void {
  const queue = getDefaultTaskQueue();

  for (const [id, existing] of [...liveTasks]) {
    if (existing.tabId !== tabId || existing.sourceUrl !== sourceUrl) {
      continue;
    }

    if (offscreenDispatches.has(id) || queue.isRunning(id)) {
      throw new Error("已有同源任务正在执行或等待确认，请先停止旧任务");
    }
    const neverStarted = wasNeverStarted(id);
    queue.release(id, { promote: false });

    if (neverStarted) {
      liveTasks.delete(id);
      void deleteLiveTask(id).catch(() => {});
      continue;
    }

    liveTasks.delete(id);
    void chrome.runtime
      .sendMessage({
        type: "OFFSCREEN_STOP_LIVE",
        taskId: id,
      })
      .catch(() => {});
  }
}

/**
 * 启动一个 HLS 分片下载任务，并在获得点播槽后转交给 Offscreen。
 */

function broadcastDirectTask(task: DirectDownloadTask): void {
  void chrome.runtime
    .sendMessage({
      type: "DIRECT_DOWNLOAD_UPDATED",
      task,
    })
    .catch(() => {});
}

const chromeDownloadIndex = new Map<number, string>();
const directStartsInFlight = new Set<string>();
const directUnboundCancels = new Map<string, Promise<void>>();
const directUnconfirmed =
  "等待确认：浏览器可能已有下载，请先检查浏览器下载列表；取消只会放弃扩展跟踪";

function hasUnboundDirectAttempt(task: DirectDownloadTask): boolean {
  if (typeof task.chromeDownloadId === "number") return false;
  return (
    (task.status === "queued" && task.startAttemptId !== null) ||
    task.status === "downloading" ||
    (task.status === "paused" && typeof task.startAttemptId === "string")
  );
}

let lastDirectPersistAt = new Map<string, number>();

async function persistDirectTask(
  task: DirectDownloadTask,
  force = false
): Promise<void> {
  const now = Date.now();
  const last = lastDirectPersistAt.get(task.id) ?? 0;
  const statusChanged = force || isDirectFreeStatus(task.status) || task.status === "queued";
  if (!statusChanged && now - last < 1000) return;
  await putDirectTask(recordFromDirectTask(task));
  lastDirectPersistAt.set(task.id, now);
}

function rememberChromeId(task: DirectDownloadTask): void {
  if (typeof task.chromeDownloadId === "number") {
    chromeDownloadIndex.set(task.chromeDownloadId, task.id);
  }
}

function findDirectByChromeId(
  downloadId: number
): DirectDownloadTask | undefined {
  const taskId = chromeDownloadIndex.get(downloadId);
  if (taskId) {
    const task = directTasks.get(taskId);
    if (task) return task;
  }

  for (const task of directTasks.values()) {
    if (task.chromeDownloadId === downloadId) return task;
  }

  return undefined;
}

function upsertDirectTask(task: DirectDownloadTask, persist = true): void {
  directTasks.set(task.id, task);
  rememberChromeId(task);
  broadcastDirectTask(task);
  if (persist) {
    void persistDirectTask(task).catch((error) => {
      console.warn("Direct 任务持久化失败：", error);
    });
  }
}

async function startDirectChromeDownload(
  item: TaskQueueItem
): Promise<void> {
  const cancel = directUnboundCancels.get(item.id);
  if (cancel) await cancel.catch(() => {});
  const task = directTasks.get(item.id);
  if (!task || task.status !== "queued" || !getDefaultTaskQueue().isRunning(item.id)) return;

  // 已提交尝试可能已经产生原生下载；不能再次派发同一份记录。
  if (hasUnboundDirectAttempt(task) || directStartsInFlight.has(task.id)) return;

  directStartsInFlight.add(task.id);
  try {
    const leaf = task.requestedFilename ?? (
      task.filename && task.filename.includes(".")
        ? task.filename
        : fileNameFromUrl(task.sourceUrl, "file")
    );
    const attempt: DirectDownloadTask = {
      ...task,
      startAttemptId: crypto.randomUUID(),
      updatedAt: Date.now(),
    };
    await persistDirectTask(attempt, true);
    upsertDirectTask({ ...attempt, error: directUnconfirmed }, false);

    // 直链也走统一下载路径：目录在任务创建时解析，恢复时沿用记录值。
    const dot = leaf.lastIndexOf(".");
    const target = buildDownloadPath({
      folder: task.downloadFolder,
      stem: dot > 0 ? leaf.slice(0, dot) : leaf,
      ext: dot > 0 ? leaf.slice(dot + 1) : "",
    });

    // API 拒绝时交给明确失败路径；收到 ID 后，绑定失败不能按启动失败释放槽。
    const downloadId = await chrome.downloads.download({
      url: task.sourceUrl,
      filename: target,
      saveAs: false,
      conflictAction: "uniquify",
    });
    if (!Number.isInteger(downloadId)) return;

    let updated: DirectDownloadTask = {
      ...attempt,
      chromeDownloadId: downloadId,
      filename: leaf,
      status: "downloading",
      error: undefined,
      updatedAt: Date.now(),
    };
    try {
      await persistDirectTask(updated, true);
    } catch (error) {
      console.warn("Direct 已由浏览器接受，但原生 ID 绑定未能保存：", error);
      updated = { ...updated, error: "浏览器下载已开始，但下载 ID 未能保存" };
    }
    upsertDirectTask(updated, false);
    // 下载可能在绑定提交期间完成，此时 onChanged 尚无法关联任务。
    await onChromeDownloadChanged({ id: downloadId }).catch((error) => {
      console.warn("Direct 下载状态对账未能保存：", error);
    });
  } finally {
    directStartsInFlight.delete(task.id);
  }
}

export async function resetDirectDownloadStateForTests(): Promise<void> {
  await hydrating?.catch(() => {});
  recovered = false;
  const queue = getDefaultTaskQueue();
  for (const task of [...directTasks.values()]) {
    queue.release(task.id, { promote: false });
    if (typeof task.chromeDownloadId === "number") {
      chromeDownloadIndex.delete(task.chromeDownloadId);
    }
    dispatchedTaskIds.delete(task.id);
    taskStartPayloads.delete(task.id);
  }
  directTasks.clear();
  lastDirectPersistAt.clear();

  const leftovers = await listDirectTasks().catch(() => []);
  for (const record of leftovers) {
    await deleteDirectTask(record.taskId).catch(() => {});
  }
}

async function hydrateDirectTasks(): Promise<void> {
  const records = await listDirectTasks();
  const queue = getDefaultTaskQueue();
  const { marks: isolationMarks, allowRequeue } = await loadIsolationMarksForHydrate();

  for (const record of records) {
    let task = directTaskFromRecord(record);
    const existing = directTasks.get(task.id);

    if (existing && existing.updatedAt >= task.updatedAt) {
      task = existing;
    } else {
      directTasks.set(task.id, task);
      rememberChromeId(task);
    }

    if (typeof task.chromeDownloadId === "number") {
      const items = await chrome.downloads.search({
        id: task.chromeDownloadId,
      });
      const item = items[0];

      if (item) {
        const updated = applyChromeItemToTask(task, item);
        upsertDirectTask(updated, false);

        if (updated.status === "downloading") {
          queue.adoptRunning({
            id: updated.id,
            pool: "vod",
            engine: "direct",
            mode: "resume",
            tabId: updated.tabId,
            sourceUrl: updated.sourceUrl,
            priority: 0,
            enqueuedAt: updated.startedAt,
          });
          dispatchedTaskIds.add(updated.id);
        } else {
          onEngineStatus("direct", updated.id, updated.status);
        }
        await persistDirectTask(updated, true);
        continue;
      }

      if (
        updatedOrCurrentIsActive(task)
      ) {
        const failed: DirectDownloadTask = {
          ...task,
          status: "failed",
          error: "下载记录已丢失",
          updatedAt: Date.now(),
        };
        upsertDirectTask(failed, true);
        await persistDirectTask(failed, true);
      }
      continue;
    }

    if (
      isolationMarks[task.id] &&
      (task.status === "failed" || task.status === "canceled")
    ) {
      await clearStartFailureIsolation(task.id).catch(() => {});
    }

    if (task.status === "queued" || hasUnboundDirectAttempt(task)) {
      const isolated = await adoptIsolatedStartFailure(
        task.id,
        isolationMarks,
        async () => {
          const failed: DirectDownloadTask = {
            ...task,
            status: "failed",
            error: isolationMarks[task.id]?.reason ?? "启动失败状态未能保存",
            updatedAt: Date.now(),
          };
          try {
            await persistDirectTask(failed, true);
            upsertDirectTask(failed, false);
            return { ok: true };
          } catch (error) {
            return { ok: false, error: persistErrorMessage(error) };
          }
        },
        (reason) => {
          upsertDirectTask(
            {
              ...task,
              status: "failed",
              error: `启动失败状态未能保存：${reason}`,
              updatedAt: Date.now(),
            },
            false
          );
        }
      );
      if (isolated) continue;
      if (hasUnboundDirectAttempt(task)) {
        upsertDirectTask({ ...task, status: "queued", error: directUnconfirmed }, false);
        queue.adoptRunning({
          id: task.id,
          pool: "vod",
          engine: "direct",
          mode: "start",
          tabId: task.tabId,
          sourceUrl: task.sourceUrl,
          priority: 0,
          enqueuedAt: task.startedAt,
        });
        continue;
      }
      if (!allowRequeue) continue;
      rememberStartPayload({
        id: task.id,
        pool: "vod",
        engine: "direct",
        mode: "start",
        tabId: task.tabId,
        sourceUrl: task.sourceUrl,
        priority: 0,
        enqueuedAt: task.startedAt,
      });
      const decision = queue.request({
        id: task.id,
        pool: "vod",
        engine: "direct",
        mode: "start",
        tabId: task.tabId,
        sourceUrl: task.sourceUrl,
        enqueuedAt: task.startedAt,
      });
      if (decision.admitted) {
        await startAdmittedMaybe(decision.item);
      }
    }
  }
}

function updatedOrCurrentIsActive(task: DirectDownloadTask): boolean {
  return task.status === "queued" || task.status === "downloading" || task.status === "paused";
}

function createDirectTaskId(now = Date.now()): string {
  return `file-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function startDirectDownload(
  tabId: number,
  sourceUrl: string,
  kind: "file" | "unknown" | "hls" | "dash" = "file",
  extension?: "flv",
  requestedStem?: unknown,
  stemIsSuggested = false
): Promise<DirectDownloadTask> {
  await hydrateDownloadTasks();
  const naming = await resolveTaskNaming(
    tabId,
    sourceUrl,
    requestedStem,
    stemIsSuggested
  );
  const filename = fileNameFromUrl(sourceUrl, kind, extension, naming.stem);

  const now = Date.now();
  const task: DirectDownloadTask = {
    id: createDirectTaskId(now),
    tabId,
    sourceUrl,
    status: "queued",
    bytes: 0,
    requestedFilename: filename,
    filename,
    downloadFolder: naming.folder,
    startAttemptId: null,
    startedAt: now,
    updatedAt: now,
  };

  await persistDirectTask(task, true);
  upsertDirectTask(task, false);

  const request = {
    id: task.id,
    pool: "vod" as const,
    engine: "direct" as const,
    mode: "start" as const,
    tabId,
    sourceUrl,
    priority: 0,
  };
  rememberStartPayload({
    ...request,
    priority: 0,
    enqueuedAt: now,
  });

  const decision = getDefaultTaskQueue().request(request);
  if (decision.admitted) {
    await startAdmitted(decision.item);
    return directTasks.get(task.id) ?? task;
  }

  return directTasks.get(task.id) ?? task;
}

async function controlDirectDownload(
  type: string,
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  await hydrateDownloadTasks();
  if (directHistoryLock.isHeld(taskId)) return { ok: false, error: "任务正在删除" };
  directControlsInFlight.set(taskId, (directControlsInFlight.get(taskId) ?? 0) + 1);
  try {
    return await controlDirectDownloadCore(type, taskId);
  } finally {
    const count = directControlsInFlight.get(taskId)!;
    if (count === 1) directControlsInFlight.delete(taskId);
    else directControlsInFlight.set(taskId, count - 1);
  }
}

async function controlDirectDownloadCore(type: string, taskId: string): Promise<HistoryDeleteResult> {
  const task = directTasks.get(taskId);
  if (!task) return { ok: false, error: "任务不存在" };

  const queue = getDefaultTaskQueue();
  if (directStartsInFlight.has(taskId)) {
    return { ok: false, error: "正在确认浏览器下载，请稍后再操作" };
  }

  if (typeof task.chromeDownloadId !== "number") {
    if (type !== "CANCEL_DIRECT_DOWNLOAD" && hasUnboundDirectAttempt(task)) {
      return { ok: false, error: directUnconfirmed };
    }
    if (type === "CANCEL_DIRECT_DOWNLOAD" && task.status === "queued") {
      let cancel = directUnboundCancels.get(taskId);
      if (!cancel) {
        cancel = (async () => {
          const canceled: DirectDownloadTask = {
            ...task,
            status: "canceled",
            error: hasUnboundDirectAttempt(task)
              ? "已放弃扩展跟踪；浏览器中的下载（如有）未被取消"
              : undefined,
            updatedAt: Date.now(),
          };
          await persistDirectTask(canceled, true);
          upsertDirectTask(canceled, false);
          void startAdmittedMaybe(queue.release(taskId, { promote: true }));
        })().finally(() => directUnboundCancels.delete(taskId));
        directUnboundCancels.set(taskId, cancel);
      }
      await cancel;
      return { ok: true };
    }
  }

  if (type === "CANCEL_DIRECT_DOWNLOAD") {
    if (typeof task.chromeDownloadId === "number") {
      try {
        await chrome.downloads.cancel(task.chromeDownloadId);
      } catch {
        // 浏览器记录可能已不在，下面仍把扩展任务标为取消
      }
    } else {
      const next = queue.release(taskId, { promote: true });
      void startAdmittedMaybe(next);
    }
    const updated: DirectDownloadTask = {
      ...task,
      status: "canceled",
      error: undefined,
      updatedAt: Date.now(),
    };
    upsertDirectTask(updated, true);
    await persistDirectTask(updated, true);
    onEngineStatus("direct", taskId, "canceled");
    return { ok: true };
  }

  if (type === "PAUSE_DIRECT_DOWNLOAD") {
    if (task.status === "queued" && typeof task.chromeDownloadId !== "number") {
      return { ok: false, error: "排队中的任务请取消，或等待开始后再暂停" };
    }
    if (typeof task.chromeDownloadId !== "number") {
      return { ok: false, error: "当前状态无法暂停" };
    }
    try {
      await chrome.downloads.pause(task.chromeDownloadId);
    } catch (error) {
      return { ok: false, error: String(error) };
    }
    const updated: DirectDownloadTask = {
      ...task,
      status: "paused",
      updatedAt: Date.now(),
    };
    upsertDirectTask(updated, true);
    await persistDirectTask(updated, true);
    onEngineStatus("direct", taskId, "paused");
    return { ok: true };
  }

  if (type === "RESUME_DIRECT_DOWNLOAD") {
    if (task.status !== "paused") {
      return { ok: false, error: "当前状态无法继续" };
    }
    if (typeof task.chromeDownloadId !== "number") {
      return { ok: false, error: "当前状态无法继续" };
    }

    const request = {
      id: task.id,
      pool: "vod" as const,
      engine: "direct" as const,
      mode: "resume" as const,
      tabId: task.tabId,
      sourceUrl: task.sourceUrl,
      priority: 0,
    };
    const decision = queue.request(request);
    if (!decision.admitted) {
      const queued: DirectDownloadTask = {
        ...task,
        status: "queued",
        updatedAt: Date.now(),
      };
      upsertDirectTask(queued, true);
      await persistDirectTask(queued, true);
      return { ok: true };
    }

    try {
      await chrome.downloads.resume(task.chromeDownloadId);
    } catch (error) {
      const next = queue.release(taskId, { promote: true });
      void startAdmittedMaybe(next);
      return { ok: false, error: String(error) };
    }

    const updated: DirectDownloadTask = {
      ...task,
      status: "downloading",
      updatedAt: Date.now(),
    };
    upsertDirectTask(updated, true);
    await persistDirectTask(updated, true);
    dispatchedTaskIds.add(taskId);
    return { ok: true };
  }

  return { ok: false, error: "未知操作" };
}

async function onChromeDownloadChanged(
  delta: chrome.downloads.DownloadDelta
): Promise<void> {
  const current = findDirectByChromeId(delta.id);
  if (!current) return;

  let item: chrome.downloads.DownloadItem | undefined;
  try {
    const items = await chrome.downloads.search({ id: delta.id });
    item = items[0];
  } catch {
    return;
  }
  if (!item || directHistoryLock.isHeld(current.id)) return;
  const latest = directTasks.get(current.id);
  if (!latest || latest.chromeDownloadId !== delta.id) return;

  const updated = applyChromeItemToTask(latest, item);
  upsertDirectTask(updated, false);
  await persistDirectTask(
    updated,
    updated.status !== current.status || isDirectFreeStatus(updated.status)
  );
  onEngineStatus("direct", updated.id, updated.status);
}

async function startHlsDownload(
  tabId: number,
  sourceUrl: string,
  variantUri: string | null,
  priority: number,
  filenameStem: string,
  audioOnly = false,
  stemIsSuggested = false
): Promise<HlsDownloadTask> {
  await hydrateDownloadTasks();
  // 同一卡片重新下载时先清理旧任务，避免任务表累积
  clearHlsForSource(tabId, sourceUrl);

  const now = Date.now();
  const naming = await resolveTaskNaming(
    tabId,
    sourceUrl,
    filenameStem,
    stemIsSuggested
  );
  const downloadFolder = naming.folder;

  const task: HlsDownloadTask = {
    id: `dl-${now.toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 8)}`,
    tabId,
    sourceUrl,
    filenameStem: naming.stem,
    downloadFolder,
    ...(audioOnly ? { audioOnly: true } : {}),
    url: sourceUrl,
    status: "queued",
    total: 0,
    completed: 0,
    failed: 0,
    bytes: 0,
    retries: 0,
    startedAt: now,
    updatedAt: now,
  };

  downloadTasks.set(task.id, task);
  try {
    await putTask(
      queuedHlsStorageTask({
        taskId: task.id,
        tabId,
        sourceUrl,
        filenameStem: naming.stem,
        downloadFolder,
        audioOnly,
        variantUri,
        startedAt: now,
      })
    );
  } catch (error) {
    downloadTasks.delete(task.id);
    throw new Error(`任务记录写入失败：${persistErrorMessage(error)}`);
  }

  const request = {
    id: task.id,
    pool: "vod" as const,
    engine: "hls" as const,
    mode: "start" as const,
    tabId,
    sourceUrl,
    filenameStem: naming.stem,
    downloadFolder,
    audioOnly,
    variantUri,
    priority,
  };
  rememberStartPayload({
    ...request,
    priority,
    enqueuedAt: now,
  });

  const decision = getDefaultTaskQueue().request(request);

  if (decision.admitted) {
    await startAdmitted(decision.item);
  }

  return task;
}

/**
 * 启动 HLS 直播录制任务。直播占用独立槽，不会被点播任务挤掉。
 * 尚未启动的排队直播会写入 liveTasks，以便 Service Worker 重启后重新申请槽位。
 */
async function startLiveRecording(
  tabId: number,
  sourceUrl: string,
  variantUri: string | null,
  priority: number,
  filenameStem: string,
  stemIsSuggested = false
): Promise<LiveRecordingTask> {
  await hydrateDownloadTasks();
  clearLiveForSource(tabId, sourceUrl);

  const now = Date.now();
  const naming = await resolveTaskNaming(
    tabId,
    sourceUrl,
    filenameStem,
    stemIsSuggested
  );
  const downloadFolder = naming.folder;

  const task: LiveRecordingTask = {
    id: `live-${now.toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 8)}`,
    tabId,
    sourceUrl,
    filenameStem: naming.stem,
    downloadFolder,
    url: sourceUrl,
    status: "queued",
    kind: "undetermined",
    segments: 0,
    audioSegments: 0,
    bytes: 0,
    lastMediaSequence: 0,
    refreshes: 0,
    retries: 0,
    hasAudio: false,
    startedAt: now,
    updatedAt: now,
  };

  liveTasks.set(task.id, task);
  try {
    await putLiveTask(
      queuedLiveStorageTask({
        taskId: task.id,
        tabId,
        sourceUrl,
        filenameStem: naming.stem,
        downloadFolder,
        variantUri,
        startedAt: now,
      })
    );
  } catch (error) {
    liveTasks.delete(task.id);
    throw new Error(`任务记录写入失败：${persistErrorMessage(error)}`);
  }

  const request = {
    id: task.id,
    pool: "live" as const,
    engine: "hls-live" as const,
    mode: "start" as const,
    tabId,
    sourceUrl,
    filenameStem: naming.stem,
    downloadFolder,
    variantUri,
    priority,
  };
  rememberStartPayload({
    ...request,
    priority,
    enqueuedAt: now,
  });

  const decision = getDefaultTaskQueue().request(request);

  if (decision.admitted) {
    liveTasks.set(task.id, {
      ...task,
      status: "starting",
      updatedAt: Date.now(),
    });
    await startAdmitted(decision.item);
    return liveTasks.get(task.id) ?? { ...task, status: "starting" };
  }

  return task;
}

async function getLiveRecordings(): Promise<LiveRecordingTask[]> {
  await hydrateDownloadTasks();
  const snapshot = await readOffscreenTasks();
  for (const task of snapshot?.live ?? []) mergeEngineSnapshot("hls-live", task);
  return [...liveTasks.values()];
}

async function controlOffscreenExit(
  engine: OffscreenEngine, taskId: string, type: string,
  status: "paused" | "canceled" | "stopped"
): Promise<{ ok: boolean; error?: string }> {
  const queue = getDefaultTaskQueue();
  const slot = queue.get(taskId);
  if (offscreenDispatches.get(taskId)?.uncertain === false) return { ok: false, error: DISPATCH_PENDING };
  await ensureOffscreenDocument();
  const response = await chrome.runtime.sendMessage({ type, taskId }).catch(() => undefined) as
    { ok?: boolean; error?: string } | undefined;
  if (response?.ok === false) return { ok: false, error: response.error ?? "操作失败" };
  if (response?.ok !== true) {
    const snapshot = await readOffscreenTasks().catch(() => undefined);
    const remote = (engine === "hls" ? snapshot?.hls : engine === "dash" ? snapshot?.dash : snapshot?.live)
      ?.find((task) => task.id === taskId);
    if (remote?.status !== status || snapshot?.pendingDispatchTaskIds?.includes(taskId)) {
      return { ok: false, error: "操作结果待确认；未释放执行槽位" };
    }
    if (queue.get(taskId) === slot) mergeEngineSnapshot(engine, remote);
  }
  if (queue.get(taskId) === slot) {
    if (queue.isWaiting(taskId)) queue.release(taskId, { promote: false });
    onEngineStatus(engine, taskId, status);
  }
  return { ok: true };
}

function readHlsOutputFormat(value: unknown): HlsOutputFormat | undefined {
  return value === "original" || value === "mp4" ? value : undefined;
}

async function controlLiveRecording(
  action: "pause" | "resume" | "stop" | "merge" | "retry-save" | "confirm-save" | "save-original-ts" | "retry-volume-save" | "confirm-volume-save",
  taskId: string,
  priority = 0,
  outputFormat?: HlsOutputFormat,
  volumeOrdinal?: number
): Promise<{ ok: boolean; error?: string }> {
  await hydrateDownloadTasks();
  const queue = getDefaultTaskQueue();
  const local = liveTasks.get(taskId);

  try {
    if (action === "pause") {
      if (local && wasNeverStarted(taskId)) {
        const result = await persistNeverStartedLive(local, "paused");
        if (!result.ok) return result;
        queue.release(taskId, { promote: false });
        return { ok: true };
      }

      return await controlOffscreenExit("hls-live", taskId, "OFFSCREEN_PAUSE_LIVE", "paused");
    }

    if (action === "stop") {
      if (local && wasNeverStarted(taskId)) {
        const result = await persistNeverStartedLive(local, "stopped", {
          stopReason: "user",
        });
        if (!result.ok) return result;
        queue.release(taskId, { promote: false });
        return { ok: true };
      }

      return await controlOffscreenExit("hls-live", taskId, "OFFSCREEN_STOP_LIVE", "stopped");

    }

    if (action === "resume") {
      if (!local) {
        return { ok: false, error: "任务不存在，请重新启动录制" };
      }

      const gate = await licenseGate("member");
      if (gate) return gate;

      if (offscreenDispatches.has(taskId)) return { ok: false, error: DISPATCH_PENDING };
      if (
        queue.isRunning(taskId) &&
        local.status !== "paused" &&
        local.status !== "queued"
      ) {
        return { ok: true };
      }

      const saved = payloadFor(taskId);
      const decision = queue.request({
        id: taskId,
        pool: "live",
        engine: "hls-live",
        mode: startOrResumeMode(taskId),
        tabId: local.tabId,
        sourceUrl: local.sourceUrl,
        filenameStem: local.filenameStem ?? saved?.filenameStem,
        variantUri:
          saved?.variantUri ??
          (await getLiveTask(taskId).catch(() => undefined))?.variantUri ??
          null,
        priority,
      });

      if (!decision.admitted) {
        return { ok: true };
      }

      try {
        await startAdmitted(decision.item);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    }

    // 付费门控：MP4 转封装（merge 显式选 mp4 / retry-save 会重新转封装）需会员。
    if (action === "merge" && outputFormat === "mp4") {
      const gate = await licenseGate("member");
      if (gate) return gate;
    }
    if (action === "retry-save") {
      const saved = local ?? (await getLiveTask(taskId).catch(() => undefined));
      if (saved?.outputFormat === "mp4" && saved.export?.status !== "saved") {
        const gate = await licenseGate("member");
        if (gate) return gate;
      }
    }

    // 冷重启后 Offscreen 不存在：派发到 Offscreen 前必须确保文档存在（与 VOD 路径一致），
    // 否则 merge / retry-save 的消息无人接收，导出会静默失败。
    await ensureOffscreenDocument();
    const type =
      action === "save-original-ts"
        ? "OFFSCREEN_SAVE_LIVE_ORIGINAL_TS"
        : action === "merge"
        ? "OFFSCREEN_MERGE_LIVE_TASK"
        : action === "confirm-save"
          ? "OFFSCREEN_CONFIRM_EXPORT_LIVE_TASK"
          : action === "retry-volume-save"
            ? "OFFSCREEN_RETRY_LIVE_VOLUME_SAVE"
            : action === "confirm-volume-save"
              ? "OFFSCREEN_CONFIRM_LIVE_VOLUME_EXPORT"
              : "OFFSCREEN_EXPORT_LIVE_TASK";

    const result = (await chrome.runtime.sendMessage({
      type,
      taskId,
      ...(action === "merge" && outputFormat !== undefined ? { outputFormat } : {}),
      ...((action === "retry-volume-save" || action === "confirm-volume-save") && volumeOrdinal !== undefined ? { volumeOrdinal } : {}),
    })) as { ok?: boolean; error?: string };

    return {
      ok: result?.ok === true,
      error: result?.error,
    };
  } catch (error) {
    return {
      ok: false,
      error: String(error),
    };
  }
}

/** Popup 控制消息 → Offscreen 控制消息的映射 */
const CONTROL_MESSAGES: Record<string, string> = {
  PAUSE_HLS_DOWNLOAD: "OFFSCREEN_PAUSE_TASK",
  RESUME_HLS_DOWNLOAD: "OFFSCREEN_RESUME_TASK",
  CANCEL_HLS_DOWNLOAD: "OFFSCREEN_CANCEL_TASK",
  MERGE_HLS_DOWNLOAD: "OFFSCREEN_MERGE_TASK",
  SAVE_HLS_ORIGINAL_TS: "OFFSCREEN_SAVE_HLS_ORIGINAL_TS",
  CONFIRM_HLS_EXPORT: "OFFSCREEN_CONFIRM_EXPORT_TASK",
  EXPORT_HLS_DOWNLOAD: "OFFSCREEN_EXPORT_TASK",
};

/**
 * 等待一次 chrome.downloads 下载结束。
 *
 * Offscreen 创建的 blob: URL 必须在下载结束后才能回收，
 * 因此这里等 onChanged 报告完成（或中断）后再回应。
 */
/** 读取单个原生下载的当前状态；查询失败时返回 undefined */
async function findDownload(
  downloadId: number
): Promise<chrome.downloads.DownloadItem | undefined> {
  try {
    const [item] = await chrome.downloads.search({ id: downloadId });
    return item;
  } catch {
    return undefined;
  }
}

/** 原生下载已进入终态时给出结算结果；仍在进行中返回 undefined */
function settledDownloadResult(
  downloadId: number,
  item: chrome.downloads.DownloadItem
): ExportSaveResponse | undefined {
  if (item.state === "complete") {
    const actualFilename = downloadBasename(item.filename);
    return { ok: true, chromeDownloadId: downloadId, ...(actualFilename ? { actualFilename } : {}) };
  }
  if (item.state === "interrupted") {
    return { ok: false, chromeDownloadId: downloadId, error: item.error || "下载被中断" };
  }
  return undefined;
}

/**
 * 等待原生下载进入终态。
 *
 * 只监听 onChanged 会漏掉「下载已完成但事件早于订阅」的竞态，
 * 因此先查询一次当前状态，订阅后再补查一次。
 * 超时返回 pending：下载可能仍在进行，调用方应标记「结果待确认」，
 * 不能直接当作失败重试，否则会多出一个文件。
 */
async function waitForDownload(
  downloadId: number,
  timeoutMs = 30_000
): Promise<ExportSaveResponse> {
  const initial = await findDownload(downloadId);

  if (initial) {
    const settled = settledDownloadResult(downloadId, initial);
    if (settled) return settled;
  }

  const result = await new Promise<ExportSaveResponse>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const listener = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id !== downloadId) return;

      if (delta.state?.current === "complete") {
        const actualFilename = downloadBasename(delta.filename?.current);
        finish({ ok: true, ...(actualFilename ? { actualFilename } : {}) });
      } else if (delta.state?.current === "interrupted") {
        finish({
          ok: false,
          error: delta.error?.current ?? "下载被中断",
        });
      }
    };

    function finish(result: ExportSaveResponse) {
      if (done) return;
      done = true;

      if (timer) clearTimeout(timer);

      chrome.downloads.onChanged.removeListener(listener);
      resolve({ ...result, chromeDownloadId: downloadId });
    }

    timer = setTimeout(
      () =>
        finish({
          ok: false,
          error: "保存超时，结果未确认",
          pending: true,
        }),
      timeoutMs
    );

    chrome.downloads.onChanged.addListener(listener);

    // 订阅完成后再补查，覆盖「查询与订阅之间完成」的窗口
    void findDownload(downloadId).then((item) => {
      const result = item && settledDownloadResult(downloadId, item);
      if (result) finish(result);
    });
  });

  // 完成事件本身已证明保存成功；补查名称失败不改变终态。
  if (result.ok && !result.actualFilename) {
    const actualFilename = downloadBasename((await findDownload(downloadId))?.filename);
    if (actualFilename) return { ...result, actualFilename };
  }
  return result;
}

/**
 * 对账一次「已发起但结果未确认」的保存。
 *
 * 优先按原生 ID 对账；新记录无 ID 时只查该次保存的唯一 Blob URL。
 * 只有没有尝试标识的旧记录才沿用文件名和时间窗推断，且不补发回执。
 */
async function reconcileMergedExport(
  filename: string,
  startedAt: number,
  chromeDownloadId?: number,
  attemptUrl?: unknown
): Promise<ReconcileMergedExportResponse> {
  if (isChromeDownloadId(chromeDownloadId)) {
    const item = await findDownload(chromeDownloadId);
    if (!item) return { status: "pending", chromeDownloadId, error: "无法核实原生保存记录" };

    const status = classifyReconcileDownloads([item]);
    const actualFilename = item.state === "complete" ? downloadBasename(item.filename) : undefined;
    return { ...status, chromeDownloadId, ...(actualFilename ? { actualFilename } : {}) };
  }

  if (attemptUrl !== undefined) {
    const extensionId = chrome.runtime.id;
    const prefix = `blob:chrome-extension://${extensionId}/`;
    if (!extensionId || typeof attemptUrl !== "string" || !attemptUrl.startsWith(prefix) ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(attemptUrl.slice(prefix.length))) {
      return { status: "pending", error: "无效的保存尝试地址" };
    }
    try {
      const records = await chrome.downloads.search({ url: attemptUrl });
      return reconcileExportAttempt(records, attemptUrl, extensionId);
    } catch (error) {
      return { status: "pending", error: String(error) };
    }
  }

  if (!filename || !Number.isFinite(startedAt)) {
    return { status: "pending", error: "缺少对账参数" };
  }

  try {
    const records = await chrome.downloads.search({
      filenameRegex: exportFilenamePattern(filename),
      // 时间窗向前留 2 秒余量，吸收 Offscreen 与 Background 的时钟差
      startedAfter: new Date(Math.max(0, startedAt - 2_000)).toISOString(),
      limit: 20,
      orderBy: ["-startTime"],
    });

    return classifyReconcileDownloads(records);
  } catch (error) {
    return { status: "pending", error: String(error) };
  }
}

/**
 * 把暂停 / 继续 / 取消转发给 Offscreen Document 执行。
 * 尚未启动的排队任务只改本地队列，不把「任务不存在」当成失败。
 */
async function controlHlsDownload(
  type: string,
  taskId: string,
  tabId: number,
  priority = 0,
  outputFormat?: HlsOutputFormat
): Promise<{ ok: boolean; error?: string }> {
  void tabId;
  // Service Worker 重启后内存快照为空，这里先以 IndexedDB 为准补齐，
  // 否则恢复出的任务无法暂停 / 继续 / 取消 / 合并 / 导出。
  await hydrateDownloadTasks();

  let task = downloadTasks.get(taskId);
  if (!task) {
    const record = await getTask(taskId).catch(() => undefined);
    if (record) {
      const segments = await getSegments(taskId).catch(() => []);
      task = rebuildTaskSnapshot(record, segments);
      downloadTasks.set(taskId, task);
    }
  }

  if (!task) {
    return { ok: false, error: "任务不存在" };
  }

  // 付费门控：MP4 转封装需会员（merge 显式选 mp4 / retry-save 会重新转封装）。
  if (
    (type === "MERGE_HLS_DOWNLOAD" && outputFormat === "mp4") ||
    (type === "EXPORT_HLS_DOWNLOAD" &&
      task.outputFormat === "mp4" &&
      task.export?.status !== "saved")
  ) {
    const gate = await licenseGate("member");
    if (gate) return gate;
  }

  const queue = getDefaultTaskQueue();

  if (type === "PAUSE_HLS_DOWNLOAD") {
    if (wasNeverStarted(taskId)) {
      const result = await persistNeverStartedHls(task, "paused");
      if (!result.ok) return result;
      queue.release(taskId, { promote: false });
      return { ok: true };
    }

    return controlOffscreenExit("hls", taskId, "OFFSCREEN_PAUSE_TASK", "paused");
  }

  if (type === "CANCEL_HLS_DOWNLOAD") {
    if (wasNeverStarted(taskId)) {
      const result = await persistNeverStartedHls(task, "canceled");
      if (!result.ok) return result;
      queue.release(taskId, { promote: false });
      return { ok: true };
    }

    return controlOffscreenExit("hls", taskId, "OFFSCREEN_CANCEL_TASK", "canceled");
  }

  if (type === "RESUME_HLS_DOWNLOAD") {
    if (offscreenDispatches.has(taskId)) return { ok: false, error: DISPATCH_PENDING };
    if (queue.isRunning(taskId) && task.status === "downloading") {
      return { ok: true };
    }

    const saved = payloadFor(taskId);
    const decision = queue.request({
      id: taskId,
      pool: "vod",
      engine: "hls",
      mode: startOrResumeMode(taskId),
      tabId: task.tabId,
      sourceUrl: task.sourceUrl,
      filenameStem: task.filenameStem ?? saved?.filenameStem,
      downloadFolder: task.downloadFolder ?? saved?.downloadFolder,
      audioOnly: task.audioOnly === true || saved?.audioOnly === true,
      variantUri:
        saved?.variantUri ??
        (await getTask(taskId).catch(() => undefined))?.variantUri ??
        null,
      priority,
    });

    if (!decision.admitted) {
      return { ok: true };
    }

    try {
      await startAdmitted(decision.item);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }

  const target = CONTROL_MESSAGES[type];

  if (!target) {
    return { ok: false, error: "不支持的操作" };
  }

  await ensureOffscreenDocument();

  const response = (await chrome.runtime.sendMessage({
    type: target,
    taskId,
    ...(type === "MERGE_HLS_DOWNLOAD" && outputFormat !== undefined ? { outputFormat } : {}),
  })) as { ok?: boolean; error?: string } | undefined;

  if (response && response.ok === false) {
    return {
      ok: false,
      error: response.error ?? "操作失败",
    };
  }

  return { ok: true };
}

/**
 * 启动 DASH 分片下载。
 *
 * 只传 MPD 地址与选中的 Representation id：分片列表由 Offscreen 内部解析生成，
 * 上千条分片塞进消息会撑爆通道。满员时先在 Background 留下排队占位。
 */
async function startDashDownload(
  tabId: number,
  sourceUrl: string,
  videoRepresentationId: string | null,
  audioRepresentationId: string | null,
  priority: number,
  filenameStem: string,
  /** 仅音频（C-E）：只规划音频 Representation */
  audioOnly = false,
  /** MSE 任务（V0.4.1）：合成清单与页面 origin，随任务持久化 */
  mse?: { manifestSnapshot: DashManifest; pageOrigin: string },
  stemIsSuggested = false
): Promise<{ taskId: string }> {
  await hydrateDownloadTasks();
  clearDashForSource(tabId, sourceUrl);

  const now = Date.now();
  const taskId = `dash-${crypto.randomUUID()}`;
  const naming = await resolveTaskNaming(
    tabId,
    sourceUrl,
    filenameStem,
    stemIsSuggested
  );

  const task: DashDownloadTask = {
    id: taskId,
    tabId,
    sourceUrl,
    filenameStem: naming.stem,
    downloadFolder: naming.folder,
    status: "queued",
    videoRepresentationId: videoRepresentationId ?? undefined,
    audioRepresentationId: audioRepresentationId ?? undefined,
    ...(audioOnly ? { audioOnly: true } : {}),
    video: emptyDashProgress(),
    retries: 0,
    startedAt: now,
    updatedAt: now,
    ...(mse ?? {}),
  };

  dashTasks.set(taskId, task);
  try {
    await putDashTask(queuedDashStorageTask(task));
  } catch (error) {
    dashTasks.delete(taskId);
    throw new Error(`任务记录写入失败：${persistErrorMessage(error)}`);
  }

  const request = {
    id: taskId,
    pool: "vod" as const,
    engine: "dash" as const,
    mode: "start" as const,
    tabId,
    sourceUrl,
    filenameStem: naming.stem,
    downloadFolder: naming.folder,
    audioOnly,
    videoRepresentationId,
    audioRepresentationId,
    priority,
  };
  rememberStartPayload({
    ...request,
    priority,
    enqueuedAt: now,
  });

  const decision = getDefaultTaskQueue().request(request);

  if (decision.admitted) {
    await startAdmitted(decision.item);
  }

  return { taskId };
}

/**
 * 启动 MSE 分片下载（V0.4.1）。
 *
 * 任务自洽：不信任卡片上的探测结果，启动时重新探测并合成 SegmentBase 清单，
 * 再交给 DASH 任务链路；补头规则在派发前安装、终态或删除时释放。
 */
async function startMseDownload(
  tabId: number,
  url: string,
  sizeBytes: number,
  priority: number,
  filenameStem: string,
  audioOnly = false,
  stemIsSuggested = false
): Promise<{ taskId: string }> {
  const pageUrl = tabMedia.get(tabId)?.frames.get(0)?.url;
  const pageOrigin = pageUrl ? safeOrigin(pageUrl) : undefined;
  const hostname = safeHostname(url);
  if (!pageOrigin || !hostname) throw new Error("无法确定页面来源，请刷新页面后重新检测");

  let probed: MseProbeResult;
  try {
    probed = await probeMseTrack(url, { expectedTotal: sizeBytes, pageOrigin, hostname });
  } catch (error) {
    if (!(error instanceof MseProbeError)) throw error;
    throw new Error(error.reason === "auth" || error.reason === "http"
      ? "链接可能已过期，请重新播放后再次检测"
      : mseProbeErrorMessage(error));
  }

  return startDashDownload(
    tabId,
    url,
    MSE_REPRESENTATION_ID[probed.base.trackKind],
    null,
    priority,
    filenameStem,
    audioOnly,
    { manifestSnapshot: buildMseManifest(url, probed.base), pageOrigin },
    stemIsSuggested
  );
}

function safeOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function safeHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/**
 * 任务创建时解析一次命名（C-D / CORE-4）。
 *
 * `pageHost` 取该标签页 `frameId = 0` 的页面 URL；缺失/非 http(s) 时由
 * CORE-3 自动跳过第一轮。`requestedStem`（用户手改）优先于规则解析结果。
 * `stemIsSuggested` 来自前端建议名标记（C-H）：true 时规则优先、建议名兜底；
 * false/缺省时建议名优先、规则只提供目录；stem 为空时忽略标记。
 * 结果随任务记录持久化，暂停/重启/重新导出不重新匹配。
 */
async function resolveTaskNaming(
  tabId: number,
  sourceUrl: string,
  requestedStem?: unknown,
  stemIsSuggested = false
): Promise<{ stem: string; folder: string }> {
  const requested = cleanFilenameStem(requestedStem);
  let rules: unknown;
  let folder: unknown;
  try {
    const stored = await chrome.storage.local.get([
      NAMING_RULES_STORAGE_KEY,
      DOWNLOAD_FOLDER_STORAGE_KEY,
    ]);
    rules = stored[NAMING_RULES_STORAGE_KEY];
    folder = stored[DOWNLOAD_FOLDER_STORAGE_KEY];
  } catch {
    return {
      stem: requested || resolveFilenameStem(tabId, sourceUrl, undefined),
      folder: DEFAULT_DOWNLOAD_FOLDER,
    };
  }

  const state = tabMedia.get(tabId);
  const pageUrl = state?.frames.get(0)?.url;
  const aggregated = state ? aggregateTabMedia(state) : undefined;
  const normalized = mediaUrl(sourceUrl);
  const video = aggregated && normalized
    ? aggregated.videos.find(
        (candidate) => mediaUrl(candidate.url) === normalized
      )
    : undefined;

  const naming = resolveNamingDetails({
    rules,
    pageUrl,
    mediaUrl: sourceUrl,
    meta: {
      videoTitle: video?.videoTitle,
      // 未命中的资源保持既有「URL 兜底」行为，不把页面标题带进默认命名链。
      pageTitle: video
        ? aggregated?.pageTitle || video.filenamePageTitle || video.pageTitle
        : undefined,
      downloadFolder: folder,
    },
  });

  return {
    // 建议名：规则产出 > 前端建议名 > C-D 默认名；
    // 手动名：原名 > C-D 默认名，规则只提供目录（C-B / C-D / C-H）。
    // 空 stem 没有可保护的用户命名，忽略来源标记，始终按规则解析（C-H）。
    stem: stemIsSuggested || !requested
      ? naming.ruleStem || requested || naming.fallbackStem
      : requested || naming.fallbackStem,
    folder: naming.folder,
  };
}

/** 批量下载去重策略：同批内按 `url + kind` 折叠，已存在的活动任务直接复用。 */
const BULK_ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "downloading",
  "paused",
  // 直播录制状态
  "starting",
  "observing",
  "recording",
]);

function isBulkKind(value: unknown): value is BulkDownloadItem["kind"] {
  return (
    value === "file" ||
    value === "hls" ||
    value === "dash" ||
    value === "mse" ||
    value === "unknown" ||
    value === "live"
  );
}

function activeBulkTaskId(
  kind: BulkDownloadItem["kind"],
  url: string
): string | undefined {
  const canonical = mediaUrl(url);
  if (!canonical) return undefined;
  const matches = (sourceUrl: string, status: string) =>
    BULK_ACTIVE_STATUSES.has(status) && mediaUrl(sourceUrl) === canonical;

  if (kind === "hls") {
    for (const task of downloadTasks.values()) {
      if (matches(task.sourceUrl, task.status)) return task.id;
    }
    return undefined;
  }

  if (kind === "live") {
    for (const task of liveTasks.values()) {
      if (matches(task.sourceUrl, task.status)) return task.id;
    }
    return undefined;
  }

  if (kind === "dash" || kind === "mse") {
    for (const task of dashTasks.values()) {
      // MSE 任务带合成清单；DASH 任务没有。避免两种类型互相复用。
      if ((kind === "mse") !== Boolean(task.manifestSnapshot)) continue;
      if (matches(task.sourceUrl, task.status)) return task.id;
    }
    return undefined;
  }

  for (const task of directTasks.values()) {
    if (matches(task.sourceUrl, task.status)) return task.id;
  }
  return undefined;
}

/**
 * 顺序编排一批下载：每条独立创建、独立回执，单条失败不回滚整批。
 * `live` 走直播池与会员门控，其余走点播池；同批重复项与已有活动任务
 * 返回同一 taskId。
 */
async function bulkDownload(
  tabId: number,
  rawItems: unknown[]
): Promise<BulkDownloadResponse> {
  await hydrateDownloadTasks();
  const media = await getTabMedia(tabId).catch(() => null);

  const results: BulkDownloadResult[] = [];
  const batch = new Map<string, BulkDownloadResult>();

  for (const raw of rawItems) {
    const item = (raw ?? {}) as Partial<BulkDownloadItem>;
    const url = typeof item.url === "string" ? mediaUrl(item.url) : null;
    const kind = item.kind;
    // 跨标签页批量：逐条归属标签页；缺省继承消息级 tabId（C-B）。
    const itemTabId = validTabId(item.tabId) ? item.tabId : tabId;

    if (!url) {
      results.push({
        url: typeof item.url === "string" ? item.url : "",
        ok: false,
        error: "无效的下载地址",
      });
      continue;
    }
    if (!isBulkKind(kind)) {
      results.push({ url, ok: false, error: "不支持的下载类型" });
      continue;
    }

    // 直播录制需要会员：单条门控失败只回执该条，不中断整批（C-B）。
    if (kind === "live") {
      const gate = await licenseGate("member");
      if (gate) {
        results.push({
          url,
          ok: false,
          error: gate.error,
          code: "LICENSE_REQUIRED",
        });
        continue;
      }
    }

    const key = `${kind}:${url}`;
    const known = batch.get(key);
    if (known) {
      // 同批重复项：成功回执标记复用，失败回执原样返回。
      results.push(known.ok ? { ...known, url, reused: true } : { ...known, url });
      continue;
    }

    const existing = activeBulkTaskId(kind, url);
    if (existing) {
      const reused: BulkDownloadResult = {
        url,
        ok: true,
        taskId: existing,
        reused: true,
      };
      batch.set(key, reused);
      results.push(reused);
      continue;
    }

    try {
      const itemMedia = itemTabId === tabId
        ? media
        : await getTabMedia(itemTabId).catch(() => null);
      const detected = (itemMedia?.videos ?? []).find(
        (video) => mediaUrl(video.url) === url
      );
      let taskId: string;

      if (kind === "hls") {
        const task = await startHlsDownload(
          itemTabId,
          url,
          item.variantUri ? String(item.variantUri) : null,
          0,
          item.filenameStem ?? "",
          item.audioOnly === true,
          item.filenameStemIsSuggested === true
        );
        taskId = task.id;
      } else if (kind === "dash") {
        const task = await startDashDownload(
          itemTabId,
          url,
          item.videoRepresentationId ? String(item.videoRepresentationId) : null,
          item.audioRepresentationId ? String(item.audioRepresentationId) : null,
          0,
          item.filenameStem ?? "",
          item.audioOnly === true,
          undefined,
          item.filenameStemIsSuggested === true
        );
        taskId = task.taskId;
      } else if (kind === "live") {
        const task = await startLiveRecording(
          itemTabId,
          url,
          item.variantUri ? String(item.variantUri) : null,
          0,
          item.filenameStem ?? "",
          item.filenameStemIsSuggested === true
        );
        taskId = task.id;
      } else if (kind === "mse") {
        const sizeBytes = detected?.sizeBytes;
        if (!Number.isSafeInteger(sizeBytes) || (sizeBytes ?? 0) <= 0) {
          throw new Error("缺少 MSE 分片大小，请重新检测后再试");
        }
        const task = await startMseDownload(
          itemTabId,
          url,
          sizeBytes!,
          0,
          item.filenameStem ?? "",
          item.audioOnly === true,
          item.filenameStemIsSuggested === true
        );
        taskId = task.taskId;
      } else {
        const leaf = new URL(url).pathname.toLowerCase();
        if (leaf.endsWith(".flv") && detected?.format !== "flv") {
          throw new Error(
            "未确认是有限 FLV 文件，请开启当前标签页网络识别后重新播放。"
          );
        }
        const task = await startDirectDownload(
          itemTabId,
          url,
          kind,
          detected?.format === "flv" ? "flv" : undefined,
          item.filenameStem,
          item.filenameStemIsSuggested === true
        );
        if (hasUnboundDirectAttempt(task)) throw new Error(directUnconfirmed);
        taskId = task.id;
      }

      const success: BulkDownloadResult = { url, ok: true, taskId };
      batch.set(key, success);
      results.push(success);
    } catch (error) {
      const failure: BulkDownloadResult = {
        url,
        ok: false,
        error: persistErrorMessage(error),
      };
      batch.set(key, failure);
      results.push(failure);
    }
  }

  return { ok: true, results };
}

const DASH_CONTROL_TARGETS: Record<string, string> = {
  PAUSE_DASH_DOWNLOAD: "OFFSCREEN_PAUSE_DASH_TASK",
  RESUME_DASH_DOWNLOAD: "OFFSCREEN_RESUME_DASH_TASK",
  CANCEL_DASH_DOWNLOAD: "OFFSCREEN_CANCEL_DASH_TASK",
  // V0.3.1-D：合并成功会自动导出；EXPORT 用于「重试保存」
  MERGE_DASH_DOWNLOAD: "OFFSCREEN_MERGE_DASH_TASK",
  CONFIRM_DASH_EXPORT: "OFFSCREEN_CONFIRM_EXPORT_DASH_TASK",
  EXPORT_DASH_DOWNLOAD: "OFFSCREEN_EXPORT_DASH_TASK",
};

async function controlDashDownload(
  type: string,
  taskId: string,
  priority = 0
): Promise<{ ok: boolean; error?: string }> {
  if (!taskId) return { ok: false, error: "缺少任务 ID" };

  await hydrateDownloadTasks();
  const queue = getDefaultTaskQueue();
  const local = dashTasks.get(taskId);

  if (type === "PAUSE_DASH_DOWNLOAD") {
    if (local && wasNeverStarted(taskId)) {
      const result = await persistNeverStartedDash(local, "paused");
      if (!result.ok) return result;
      queue.release(taskId, { promote: false });
      return { ok: true };
    }
  }

  if (type === "CANCEL_DASH_DOWNLOAD") {
    if (local && wasNeverStarted(taskId)) {
      const result = await persistNeverStartedDash(local, "canceled");
      if (!result.ok) return result;
      queue.release(taskId, { promote: false });
      return { ok: true };
    }
  }

  if (type === "RESUME_DASH_DOWNLOAD") {
    if (!local) return { ok: false, error: "任务不存在" };

    if (offscreenDispatches.has(taskId)) return { ok: false, error: DISPATCH_PENDING };
    if (queue.isRunning(taskId) && local.status === "downloading") {
      return { ok: true };
    }

    const saved = payloadFor(taskId);
    const decision = queue.request({
      id: taskId,
      pool: "vod",
      engine: "dash",
      mode: local.status === "paused" ? "resume" : startOrResumeMode(taskId),
      tabId: local.tabId,
      sourceUrl: local.sourceUrl,
      filenameStem: local.filenameStem ?? saved?.filenameStem,
      downloadFolder: local.downloadFolder ?? saved?.downloadFolder,
      audioOnly: local.audioOnly === true || saved?.audioOnly === true,
      videoRepresentationId:
        saved?.videoRepresentationId ??
        local.videoRepresentationId ??
        null,
      audioRepresentationId:
        saved?.audioRepresentationId ??
        local.audioRepresentationId ??
        null,
      priority,
    });

    if (!decision.admitted) {
      return { ok: true };
    }

    try {
      await startAdmitted(decision.item);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }

  const target = DASH_CONTROL_TARGETS[type];

  if (!target) return { ok: false, error: "未知操作" };
  if (type === "PAUSE_DASH_DOWNLOAD" || type === "CANCEL_DASH_DOWNLOAD") {
    return controlOffscreenExit("dash", taskId, target, type === "PAUSE_DASH_DOWNLOAD" ? "paused" : "canceled");
  }

  await ensureOffscreenDocument();

  const response = (await chrome.runtime.sendMessage({
    type: target,
    taskId,
  })) as { ok?: boolean; error?: string } | undefined;

  if (response && response.ok === false) {
    return {
      ok: false,
      error: response.error ?? "操作失败",
    };
  }

  return { ok: true };
}

async function getDashTasks(): Promise<DashDownloadTask[]> {
  await hydrateDownloadTasks();
  const snapshot = await readOffscreenTasks();
  for (const task of snapshot?.dash ?? []) mergeEngineSnapshot("dash", task);
  return [...dashTasks.values()];
}


type HistoryDeleteKind = "hls" | "dash" | "live" | "direct";
type HistoryDeleteResult = { ok: boolean; error?: string; skipped?: true };
const directHistoryLock = createTaskIoLock();
const directControlsInFlight = new Map<string, number>();

const DELETE_OFFSCREEN: Record<Exclude<HistoryDeleteKind, "direct">, string> = {
  hls: "OFFSCREEN_DELETE_TASK",
  live: "OFFSCREEN_DELETE_LIVE_TASK",
  dash: "OFFSCREEN_DELETE_DASH_TASK",
};

function broadcastTaskDeleted(
  kind: HistoryDeleteKind,
  taskId: string,
  sourceUrl: string
): void {
  void chrome.runtime
    .sendMessage({
      type: "UNIFIED_TASK_DELETED",
      kind,
      taskId,
      sourceUrl,
    })
    .catch(() => {});
}

async function lookupUnifiedForDelete(
  kind: HistoryDeleteKind,
  taskId: string
): Promise<UnifiedDownloadTask | undefined> {
  if (kind === "hls") {
    await hydrateDownloadTasks().catch(() => {});
    const task = downloadTasks.get(taskId);
    if (!task) return undefined;
    return collectUnifiedTasks({
      hls: [task],
      live: [],
      dash: [],
    })[0];
  }

  if (kind === "direct") {
    await hydrateDownloadTasks();
    const task = directTasks.get(taskId);
    if (!task) return undefined;
    return collectUnifiedTasks({
      hls: [],
      live: [],
      dash: [],
      direct: [task],
    })[0];
  }

  if (kind === "live") {
    let task = liveTasks.get(taskId);
    if (!task) {
      const tasks = await getLiveRecordings().catch(() => [
        ...liveTasks.values(),
      ]);
      task = tasks.find((item) => item.id === taskId);
    }
    if (!task) return undefined;
    return collectUnifiedTasks({
      hls: [],
      live: [task],
      dash: [],
    })[0];
  }

  let task = dashTasks.get(taskId);
  if (!task) {
    const tasks = await getDashTasks().catch(() => [
      ...dashTasks.values(),
    ]);
    task = tasks.find((item) => item.id === taskId);
  }
  if (!task) return undefined;
  return collectUnifiedTasks({
    hls: [],
    live: [],
    dash: [task],
  })[0];
}

async function deleteDirectHistory(taskId: string, sourceUrl: string, bulk = false): Promise<HistoryDeleteResult> {
  try {
    await deleteDirectTask(taskId);
  } catch (error) {
    return { ok: false, error: String(error) };
  }

  const current = directTasks.get(taskId);
  directTasks.delete(taskId);
  lastDirectPersistAt.delete(taskId);
  if (typeof current?.chromeDownloadId === "number") {
    chromeDownloadIndex.delete(current.chromeDownloadId);
  }
  clearDeletedTaskDispatch(taskId, bulk);
  broadcastTaskDeleted("direct", taskId, sourceUrl);
  return { ok: true };
}

function clearDeletedTaskDispatch(taskId: string, bulk: boolean): void {
  // 单删沿用既有语义；批量清理不移除同 ID 的其他引擎的派发状态。
  if (bulk && (downloadTasks.has(taskId) || liveTasks.has(taskId) || dashTasks.has(taskId) || directTasks.has(taskId))) return;
  getDefaultTaskQueue().release(taskId, { promote: false });
  dispatchedTaskIds.delete(taskId);
  taskStartPayloads.delete(taskId);
}

async function deleteStreamHistory(
  kind: Exclude<HistoryDeleteKind, "direct">,
  taskId: string,
  sourceUrl?: string
): Promise<HistoryDeleteResult> {
  if (kind === "dash") releaseMseHeaderRules(taskId);
  const bulk = sourceUrl === undefined;
  const mark = kind === "hls" || kind === "dash"
    ? await getStartFailureIsolation(taskId).catch(() => undefined) : undefined;
  await ensureOffscreenDocument();

  const response = (await chrome.runtime.sendMessage(bulk ? {
    type: "OFFSCREEN_BULK_CLEAR_COMPLETED_TASK",
    kind,
    taskId,
  } : {
    type: DELETE_OFFSCREEN[kind],
    taskId,
  })) as { ok?: boolean; error?: string; skipped?: true; sourceUrl?: string } | undefined;

  if (bulk && response?.ok === false && response.skipped === true) {
    return { ok: false, skipped: true };
  }
  if (response?.ok !== true) {
    return { ok: false, error: response?.error ?? "删除未得到明确成功响应" };
  }

  if (!bulk || kind === "hls") downloadTasks.delete(taskId);
  if (!bulk || kind === "live") liveTasks.delete(taskId);
  if (!bulk || kind === "dash") dashTasks.delete(taskId);
  clearDeletedTaskDispatch(taskId, bulk);

  broadcastTaskDeleted(kind, taskId, sourceUrl ?? response.sourceUrl ?? "");
  if ((kind === "hls" || kind === "dash") && isPendingVodMark(mark, kind, taskId)) {
    await clearStartFailureIsolation(taskId, mark).catch(() => {});
  }
  return { ok: true };
}

async function deleteHistoryTask(kind: HistoryDeleteKind, taskId: string): Promise<HistoryDeleteResult> {
  if (!taskId) return { ok: false, error: "缺少任务 ID" };
  await hydrateDownloadTasks();

  const remove = async () => {
    const item = await lookupUnifiedForDelete(kind, taskId);
    if (!item) return { ok: false, error: "任务不存在" };
    if (!canDeleteUnifiedTask(item)) return { ok: false, error: "进行中的任务不能删除" };
    return kind === "direct" ? deleteDirectHistory(taskId, item.task.sourceUrl)
      : deleteStreamHistory(kind, taskId, item.task.sourceUrl);
  };
  return kind === "direct" ? directHistoryLock.run(taskId, "delete", remove) : remove();
}

async function bulkClearCompletedTasks(input: unknown) {
  if (!Array.isArray(input)) return { ok: false, error: "缺少批量清理目标列表" };
  const targets = new Map<string, { kind: HistoryDeleteKind; taskId: string }>();
  for (const target of input) {
    const { kind: requestedKind, taskId } = target ?? {};
    const kind = requestedKind === "hls-live" ? "live" : requestedKind;
    if ((kind !== "hls" && kind !== "live" && kind !== "dash" && kind !== "direct") ||
        typeof taskId !== "string" || !taskId.trim()) {
      return { ok: false, error: "无效的清理目标" };
    }
    targets.set(`${kind}:${taskId}`, { kind, taskId });
  }

  const counts = { ok: true, cleared: 0, skipped: 0, failed: 0 };
  for (const { kind, taskId } of targets.values()) {
    try {
      const result: HistoryDeleteResult = kind === "direct"
        ? await clearCompletedDirectTask(taskId)
        : await deleteStreamHistory(kind, taskId);
      if (result.ok) counts.cleared++;
      else if (result.skipped) counts.skipped++;
      else counts.failed++;
    } catch {
      counts.failed++;
    }
  }
  return counts;
}

async function clearCompletedDirectTask(taskId: string): Promise<HistoryDeleteResult> {
  await hydrateDownloadTasks();
  return directHistoryLock.run(taskId, "delete", async () => {
    if (directControlsInFlight.has(taskId) || directStartsInFlight.has(taskId)) {
      return { ok: false, skipped: true } as const;
    }
    const record = await getDirectTask(taskId);
    const current = directTasks.get(taskId);
    if (!record || !canBulkClearUnifiedTask(wrapDirectTask(directTaskFromRecord(record))) ||
        (current && !canBulkClearUnifiedTask(wrapDirectTask(current)))) {
      return { ok: false, skipped: true } as const;
    }
    return deleteDirectHistory(taskId, record.sourceUrl, true);
  });
}

async function requestMediaManifest(
  tabId: number,
  url: string,
  kind: "hls" | "dash",
  identity?: MediaDocumentIdentity,
  isSessionCurrent = () => true
) {
  const inactive = { ok: false, error: "资源所属页面已变更" } as const;
  const state = await refreshMediaFrames(tabId);
  if (!state || !isSessionCurrent() || tabMedia.get(tabId) !== state ||
      (identity && !matchesMediaDocument(state, identity))) return inactive;
  const normalized = mediaUrl(url);
  const document = mediaDocumentForUrl(state, normalized ?? url, identity?.frameId);
  if (!document) return inactive;
  const revision = state.revision;
  const key = `${tabId}:${revision}:${document.documentId}:${normalized ?? url}`;
  const result = await (kind === "hls" ? getHlsPlaylist(tabId, url, key) : getDashManifest(tabId, url, key));
  if (!await isCurrentMediaRead(tabId, state, revision) || tabMedia.get(tabId) !== state ||
      state.revision !== revision || !isSessionCurrent()) return inactive;

  if (kind === "hls") {
    const hls = result as HlsFetchResult;
    if (normalized) saveHlsCache(tabId, key, hls);
    if (identity) broadcastTabHls(tabId, hls);
  } else if (normalized) {
    saveDashCache(tabId, key, result as DashFetchResult);
  }
  return { ok: result.ok, result };
}

/** 该 URL 是否已被本标签页缓存中的某个主清单列为 Variant（子播放列表不单独发卡）。 */
async function findCachedMasterFor(tabId: number, url: string): Promise<boolean> {
  await refreshMediaFrames(tabId);
  const normalized = mediaUrl(url);
  if (!normalized) return false;
  for (const result of tabHls.get(tabId)?.values() ?? []) {
    if (!result.ok || result.playlist?.type !== "master") continue;
    if (result.playlist.variants.some((variant) => variant.uri === normalized)) return true;
  }
  return false;
}

/** 发布一条已确认的网络候选卡片；identity 存在时顺带广播解析结果供弹窗实时更新。 */
async function publishNetworkManifestCandidate(
  candidate: NetworkMediaCandidate,
  isSessionCurrent: () => boolean
): Promise<boolean> {
  const { tabId, url, detectedAt, kind } = candidate;
  const video: DetectedVideo = {
    id: stableId(url), url, kind, sources: ["network"],
    pageTitle: "", detectedAt, updatedAt: detectedAt, sizeStatus: "unknown",
    ...(candidate.kind === "file" && {
      format: candidate.format, sizeBytes: candidate.sizeBytes, sizeStatus: "known" as const,
    }),
  };
  const published = await upsertNetworkMedia(candidate, video, isSessionCurrent);
  if (published && kind === "hls") {
    await requestMediaManifest(tabId, url, kind, candidate, isSessionCurrent);
  }
  return published;
}

/**
 * 主清单确认后，把已单独发卡的子播放列表收编：同一视频的多个清晰度只保留主清单一张卡，
 * 清晰度在主卡片的下拉框里选择。
 */
async function reconcileMasterPlaylist(
  tabId: number,
  masterUrl: string,
  result: HlsFetchResult | DashFetchResult
): Promise<void> {
  if (!result.ok || !("playlist" in result) || result.playlist?.type !== "master") return;
  const state = await refreshMediaFrames(tabId);
  if (!state || tabMedia.get(tabId) !== state) return;
  const revision = state.revision;
  const variantUrls = new Set(
    result.playlist.variants
      .map((variant: { uri: string }) => mediaUrl(variant.uri))
      .filter((item): item is string => item !== null)
  );
  let removed = false;
  for (const candidates of state.network.values()) {
    for (const url of [...candidates.keys()]) {
      if (url !== masterUrl && variantUrls.has(url)) {
        candidates.delete(url);
        removed = true;
      }
    }
  }
  if (!removed) return;
  if (!await isCurrentMediaRead(tabId, state, revision)) return;
  broadcastTabVideos(tabId, aggregateTabMedia(state));
}

/**
 * 网络识别开启后的历史补扫：Performance 里已经发生的清单请求无法被 webRequest 追溯，
 * 由 content 脚本回报候选 URL，按同一套「拉取并解析确认」流程补发卡。
 */
async function backfillExistingMediaRequests(tabId: number): Promise<void> {
  const state = await refreshMediaFrames(tabId);
  if (!state || tabMedia.get(tabId) !== state) return;
  const revision = state.revision;
  const isCurrent = () => tabMedia.get(tabId) === state && state.revision === revision;
  const frames = [...state.frames.values()].filter((frame) => validHttpUrl(frame.url));
  const results = await Promise.all(frames.map(async (frame) => {
    const response = await chrome.tabs.sendMessage(tabId, { type: "REPORT_EXISTING_MEDIA" }, {
      documentId: frame.documentId,
    }).catch(() => undefined) as { urls?: unknown } | undefined;
    const urls = Array.isArray(response?.urls)
      ? response.urls.filter((item): item is string => typeof item === "string")
      : [];
    return { frame, urls };
  }));
  if (!isCurrent()) return;
  for (const { frame, urls } of results) {
    for (const raw of urls) {
      if (!isCurrent()) return;
      const normalized = mediaUrl(raw);
      if (!normalized) continue;
      const known = state.network.get(frame.frameId)?.has(normalized) ||
        state.reports.get(frame.frameId)?.videos.some((video) => mediaUrl(video.url) === normalized);
      if (known) continue;
      const kind = manifestLikeKindFromUrl(normalized);
      if (!kind) continue;
      if (await findCachedMasterFor(tabId, normalized)) continue;
      const candidate: NetworkMediaCandidate = {
        url: normalized, tabId, frameId: frame.frameId, documentId: frame.documentId,
        topDocumentId: state.frames.get(0)?.documentId ?? frame.documentId,
        detectedAt: Date.now(), kind, mimeType: "", confirm: true,
      };
      const confirmed = await requestMediaManifest(tabId, normalized, kind, undefined, isCurrent);
      if (!confirmed.ok || !isCurrent()) continue;
      if (await publishNetworkManifestCandidate(candidate, isCurrent)) {
        await reconcileMasterPlaylist(tabId, normalized, confirmed.result);
      }
    }
  }
}

const networkDetection = chrome.permissions?.onAdded && chrome.storage?.session &&
  chrome.webNavigation?.onCommitted && chrome.tabs.onReplaced
  ? registerNetworkMediaDetection({
      onCandidate(candidate, isSessionCurrent) {
        if (candidate.kind === "mse") {
          void publishMseCandidate(candidate, isSessionCurrent).catch(() => {});
          return;
        }
        const { tabId, url } = candidate;
        void (async () => {
          if (candidate.kind === "hls" || candidate.kind === "dash") {
            // 仅凭 URL 特征命中的候选：先拉取并解析清单确认，解析失败不发布卡片。
            if (candidate.confirm) {
              const confirmed = await requestMediaManifest(tabId, url, candidate.kind, undefined, isSessionCurrent);
              if (!confirmed.ok || !isSessionCurrent()) return;
              if (await publishNetworkManifestCandidate(candidate, isSessionCurrent)) {
                await reconcileMasterPlaylist(tabId, url, confirmed.result);
              }
              return;
            }
            // MIME 已确认：媒体清单若已被某主清单收纳，不再单独发卡。
            if (await findCachedMasterFor(tabId, url)) return;
          }
          await publishNetworkManifestCandidate(candidate, isSessionCurrent);
        })().catch(() => {});
      },
      onClear(target) {
        clearNetworkMedia(target.tabId);
        broadcastNetworkTarget(null);
      },
    }) : null;

function broadcastNetworkTarget(tabId: number | null) {
  void chrome.runtime.sendMessage({ type: "NETWORK_MEDIA_TARGET_CHANGED", tabId }).catch(() => {});
}

// ---------------------------------------------------------------------------
// 会员许可证状态机：内存缓存 + storage 持久化 + 懒复核（不加 alarms 权限）。
// 门控决策只读缓存，不等网络；复核最坏 24h 内收敛吊销 / 到期。
// ---------------------------------------------------------------------------

const LICENSE_FETCH_TIMEOUT_MS = 10_000;

let licenseState: LicenseState | null = null;
let licenseLoaded: Promise<void> | null = null;
let licenseReverifyInFlight: Promise<void> | null = null;

/** `vodConcurrency` 原始设置值；每次准入前与档位上限一起夹紧（C-G）。 */
let vodConcurrencySetting: unknown;

function currentLicenseTier(): LicenseTier {
  return effectiveTier(licenseState, Date.now());
}

/** 档位 / 并发设置变化统一收口：设队列 cap，升上限后提升等待中的点播任务。 */
function applyLicenseTier(): void {
  const queue = getDefaultTaskQueue();
  queue.setVodConcurrency(
    clampVodConcurrency(vodConcurrencySetting, currentLicenseTier())
  );
  const starts: Promise<void>[] = [];
  for (let next = queue.promote("vod"); next; next = queue.promote("vod")) {
    starts.push(startAdmittedMaybe(next));
  }
  void Promise.all(starts);
}

function broadcastLicenseState(): void {
  void chrome.runtime.sendMessage({
    type: "LICENSE_STATE_CHANGED",
    tier: currentLicenseTier(),
    state: licenseState,
  }).catch(() => {});
}

async function persistLicenseState(state: LicenseState | null): Promise<void> {
  licenseState = state;
  if (state) {
    await chrome.storage.local.set({ [LICENSE_STORAGE_KEY]: state });
  } else {
    await chrome.storage.local.remove(LICENSE_STORAGE_KEY);
  }
  applyLicenseTier();
  broadcastLicenseState();
}

function ensureLicenseLoaded(): Promise<void> {
  if (!licenseLoaded) {
    licenseLoaded = (async () => {
      const stored = await chrome.storage.local
        .get(LICENSE_STORAGE_KEY)
        .catch((): Record<string, unknown> => ({}));
      licenseState = normalizeLicenseState(stored[LICENSE_STORAGE_KEY]);
      const settings = await chrome.storage.local
        .get(VOD_CONCURRENCY_STORAGE_KEY)
        .catch((): Record<string, unknown> => ({}));
      vodConcurrencySetting = settings[VOD_CONCURRENCY_STORAGE_KEY];
      applyLicenseTier();
      maybeReverifyLicense();
    })().catch(() => {});
  }
  return licenseLoaded;
}

async function callLicenseApi(
  path: string,
  key: string
): Promise<{ status: number; body: unknown } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LICENSE_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(`${licenseApiBase()}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
      cache: "no-store",
      signal: controller.signal,
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function licenseServerError(body: unknown, fallback: string): string {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" && error ? error : fallback;
}

/**
 * 联网复核当前密钥。成功刷新 state；服务端判吊销 / 不存在则删除；
 * 到期保留 state 供面板显示；网络失败不动 lastVerifiedAt。
 */
async function verifyLicenseWithServer(): Promise<{ ok: boolean; error?: string }> {
  const state = licenseState;
  if (!state) return { ok: false, error: "尚未激活会员密钥。" };
  const result = await callLicenseApi("/v1/verify", state.key);
  if (!result) return { ok: false, error: "无法连接许可证服务器，请检查网络后重试。" };
  const success = parseLicenseVerifySuccess(result.body);
  if (success) {
    await persistLicenseState({
      key: state.key,
      tier: success.tier,
      expiresAt: success.expiresAt,
      lastVerifiedAt: Date.now(),
    });
    return { ok: true };
  }
  const code = (result.body as { code?: unknown } | null)?.code;
  if (code === "LICENSE_NOT_FOUND" || code === "LICENSE_REVOKED") {
    await persistLicenseState(null);
    return { ok: false, error: licenseServerError(result.body, "密钥已失效。") };
  }
  if (code === "LICENSE_EXPIRED") {
    const expiresAt = (result.body as { expiresAt?: unknown } | null)?.expiresAt;
    await persistLicenseState({
      ...state,
      expiresAt:
        typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0
          ? expiresAt
          : state.expiresAt,
      lastVerifiedAt: Date.now(),
    });
    return { ok: false, error: licenseServerError(result.body, "密钥已到期。") };
  }
  return { ok: false, error: "许可证服务器返回异常，请稍后重试。" };
}

/** 距上次成功复核超过 24h 时 fire-and-forget 复核；同一时刻只跑一次。 */
function maybeReverifyLicense(): void {
  const state = licenseState;
  if (!state || Date.now() - state.lastVerifiedAt <= LICENSE_REVERIFY_TTL_MS) return;
  if (licenseReverifyInFlight) return;
  licenseReverifyInFlight = verifyLicenseWithServer()
    .catch(() => {})
    .then(() => {
      licenseReverifyInFlight = null;
    });
}

/** 付费能力门控：只读缓存判定，不等网络。通过 / 拒绝都触发懒复核。 */
async function licenseGate(required: PaidLicenseTier): Promise<LicenseGateError | null> {
  await ensureLicenseLoaded();
  maybeReverifyLicense();
  return meetsTier(currentLicenseTier(), required) ? null : licenseGateError(required);
}

export async function resetLicenseStateForTests(state: LicenseState | null = null): Promise<void> {
  await licenseLoaded?.catch(() => {});
  await licenseReverifyInFlight?.catch(() => {});
  licenseReverifyInFlight = null;
  licenseState = state;
  vodConcurrencySetting = undefined;
  if (state) {
    await chrome.storage.local.set({ [LICENSE_STORAGE_KEY]: state }).catch(() => {});
    licenseLoaded = Promise.resolve();
  } else {
    licenseLoaded = null;
    await chrome.storage.local.remove(LICENSE_STORAGE_KEY).catch(() => {});
  }
  getDefaultTaskQueue().setVodConcurrency(
    clampVodConcurrency(undefined, currentLicenseTier())
  );
}

chrome.runtime.onMessage.addListener(
  (message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    const fromPopup = sender.url === chrome.runtime.getURL("index.html");
    const fromOffscreen = isOffscreenPage(sender);
    switch (message?.type) {
      case "VIDEOS_UPDATED":
      case "HLS_DETECTED":
        break; // 下方使用浏览器报告的活动文档身份。
      case "OFFSCREEN_RUNTIME_READY":
      case "HLS_DOWNLOAD_UPDATED":
      case "DASH_DOWNLOAD_UPDATED":
      case "LIVE_RECORDING_UPDATED":
      case "EXPORT_MERGED_BLOB":
        if (!fromOffscreen && !fromPopup) return false;
        break;
      case "RECONCILE_MERGED_EXPORT":
      case "GET_TS_EXPORT_BUDGET":
        if (!fromOffscreen) return false;
        break;
      default:
        if (!fromPopup) return false;
    }
    if (message?.type === "GET_NETWORK_MEDIA_TARGET" || message?.type === "SET_TAB_NETWORK_MEDIA") {
      if (!networkDetection) return false;
      const detection = networkDetection;
      void (async () => {
        if (message.type === "GET_NETWORK_MEDIA_TARGET") {
          return { tabId: (await detection.getTarget())?.tabId ?? null };
        }
        const { tabId, enabled } = message;
        if (!validTabId(tabId) || typeof enabled !== "boolean") return { ok: false };
        if (!enabled) {
          await detection.disable(tabId);
          return { ok: true };
        }
        const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
        if (!frame?.documentId || !await detection.enable(tabId, frame.documentId)) {
          return { ok: false, error: "页面已切换或网络识别权限不可用。" };
        }
        broadcastNetworkTarget(tabId);
        void backfillExistingMediaRequests(tabId).catch(() => {});
        return { ok: true };
      })().then(sendResponse, () => sendResponse({ ok: false, error: "无法切换网络识别。" }));
      return true;
    }

    if (message?.type === "GET_LICENSE_STATE") {
      void (async () => {
        await ensureLicenseLoaded();
        maybeReverifyLicense();
        return { ok: true, tier: currentLicenseTier(), state: licenseState };
      })().then(sendResponse, () => sendResponse({ ok: false, error: "无法读取会员状态。" }));
      return true;
    }

    if (message?.type === "ACTIVATE_LICENSE") {
      const key = typeof message.key === "string" ? message.key.trim() : "";
      if (!key || key.length > 200) {
        sendResponse({ ok: false, error: "请输入有效的许可证密钥。" });
        return false;
      }
      void (async () => {
        await ensureLicenseLoaded();
        const result = await callLicenseApi("/v1/activate", key);
        if (!result) return { ok: false, error: "无法连接许可证服务器，请检查网络后重试。" };
        const success = parseLicenseVerifySuccess(result.body);
        if (!success) {
          return { ok: false, error: licenseServerError(result.body, "密钥无效或已失效。") };
        }
        await persistLicenseState({
          key,
          tier: success.tier,
          expiresAt: success.expiresAt,
          lastVerifiedAt: Date.now(),
        });
        return { ok: true, tier: success.tier, state: licenseState };
      })().then(sendResponse, () => sendResponse({ ok: false, error: "激活失败，请稍后重试。" }));
      return true;
    }

    if (message?.type === "REFRESH_LICENSE") {
      void (async () => {
        await ensureLicenseLoaded();
        const result = await verifyLicenseWithServer();
        return { ...result, tier: currentLicenseTier(), state: licenseState };
      })().then(sendResponse, () => sendResponse({ ok: false, error: "刷新会员状态失败。" }));
      return true;
    }

    if (message?.type === "DEACTIVATE_LICENSE") {
      void (async () => {
        await ensureLicenseLoaded();
        await persistLicenseState(null);
        return { ok: true, tier: currentLicenseTier(), state: null };
      })().then(sendResponse, () => sendResponse({ ok: false, error: "退出会员失败。" }));
      return true;
    }

    if (message?.type === "GET_TS_EXPORT_BUDGET") {
      void (async () => {
        if (!(await acceptOffscreenSender(sender, message))) {
          return { ok: false, error: "转封装页面已变更，请重新导出。" };
        }
        const stored = await chrome.storage.local.get(TS_EXPORT_BUDGET_KEY);
        // 预算按档位封顶：member 64/512/1024，premium 128/2048/2048，free 防御性回默认。
        await ensureLicenseLoaded();
        const ceiling = tierBudgetCeiling(currentLicenseTier());
        const raw = stored[TS_EXPORT_BUDGET_KEY] as
          | Partial<Record<"segment" | "input" | "output", number>>
          | undefined;
        let budget = raw;
        if (raw && typeof raw === "object") {
          budget = { ...raw };
          for (const dim of ["segment", "input", "output"] as const) {
            const value = raw[dim];
            if (typeof value === "number") budget[dim] = Math.min(value, ceiling[dim]);
          }
        }
        return { ok: true, budget };
      })().then(sendResponse, () => sendResponse({ ok: false, error: "无法读取 TS 转封装预算。" }));
      return true;
    }

    if (message?.type === "STREAM_ORIGINAL_TS") {
      const { taskId, engine, format } = message;
      void (async () => {
        if (typeof taskId !== "string" || !taskId || (engine !== "hls" && engine !== "live") ||
            (format !== undefined && format !== "ts" && format !== "fmp4" && format !== "remux")) {
          return { ok: false, error: "无效的流式保存请求" };
        }
        await ensureOffscreenDocument();
        return (await chrome.runtime.sendMessage({ type: "OFFSCREEN_STREAM_ORIGINAL_TS", taskId, engine, format })) ??
          { ok: false, error: "保存结果暂未确认，请检查任务状态" };
      })().then(sendResponse, () => sendResponse({ ok: false, error: "保存结果暂未确认，请检查任务状态" }));
      return true;
    }

    if (message?.type === "CANCEL_TS_EXPORT") {
      const { taskId, attemptId, engine } = message;
      const ended = { ok: false, error: "本次操作已结束或已进入原生保存阶段。" };
      void (async () => {
        if (typeof taskId !== "string" || !taskId || typeof attemptId !== "string" || !attemptId ||
            (engine !== "hls" && engine !== "live") || !(await hasOffscreenDocument())) return ended;
        return (await chrome.runtime.sendMessage({ type: "OFFSCREEN_CANCEL_TS_EXPORT", taskId, attemptId, engine })) ?? ended;
      })().then(sendResponse, () => sendResponse(ended));
      return true;
    }

    if (message?.type === "OFFSCREEN_RUNTIME_READY") {
      // READY 是令牌握手入口：此时对方还没有令牌，不能做令牌比对，
      // 但必须仍然确认它确实是当前 Offscreen 文档，并把本代 documentId 下发。
      void (async () => {
        let documentId: string | undefined;
        try {
          const contexts = await getOffscreenContexts();
          documentId = contexts[0]?.documentId;
        } catch (error) {
          console.warn("Offscreen 重建后对账失败：", error);
        }
        if (!documentId || offscreenDocumentId !== documentId ||
            (sender.documentId && sender.documentId !== documentId)) {
          sendResponse({ ok: false });
          return;
        }
        sendResponse({ ok: true, documentId });
        await hydrateDownloadTasks().catch((error) =>
          console.warn("Offscreen 重建后对账失败：", error)
        );
      })();
      return true;
    }

    if (message?.type === "VIDEOS_UPDATED") {
      const identity = senderMediaIdentity(sender);
      if (!identity) return false;
      void refreshMediaFrames(identity.tabId).then((state) => {
        const report = message.response as VideoQueryResponse;
        if (state && storeFrameReport(state, identity, report)) {
          if (sender.tab?.title?.trim()) state.lastTabTitle = sender.tab.title.trim();
          broadcastTabVideos(identity.tabId, aggregateTabMedia(state));
        }
        sendResponse();
      });
      return true;
    }

    if (message?.type === "HLS_DETECTED") {
      const identity = senderMediaIdentity(sender);
      if (!identity) {
        sendResponse({ ok: false, error: "无法确定资源所属文档" });
        return false;
      }
      if (typeof message.url !== "string") return false;
      void requestMediaManifest(identity.tabId, message.url, "hls", identity)
        .then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }

    // Popup 按需解析清单；下载任务的生命周期不受检测缓存清理影响。
    if (message?.type === "GET_HLS_PLAYLIST" || message?.type === "GET_DASH_MANIFEST") {
      if (!validTabId(message.tabId) || typeof message.url !== "string") return false;
      const kind = message.type === "GET_HLS_PLAYLIST" ? "hls" : "dash";
      void requestMediaManifest(message.tabId, message.url, kind)
        .then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }

    if (message?.type === "GET_TAB_HLS_INFO" || message?.type === "GET_TAB_DASH_INFO") {
      if (!validTabId(message.tabId)) return false;
      const tabId = message.tabId;
      const cache = message.type === "GET_TAB_HLS_INFO" ? tabHls : tabDash;
      void refreshMediaFrames(tabId).then((state) => {
        sendResponse({ results: state ? [...(cache.get(tabId)?.values() ?? [])] : [] });
      });
      return true;
    }

    // 跨标签页只读快照：复用内存聚合，不触发帧刷新、派发或恢复（CORE-1）。
    if (message?.type === "GET_ALL_TAB_MEDIA") {
      sendResponse(aggregateAllTabMedia());
      return false;
    }

    if (message?.type === "GET_TAB_MEDIA" || message?.type === "GET_TAB_VIDEOS") {
      if (!validTabId(message.tabId)) {
        sendResponse({ response: null });
        return false;
      }
      const query = message.type === "GET_TAB_MEDIA" ? queryTabMedia : getTabMedia;
      void query(message.tabId).then((response) => sendResponse({ response }));
      return true;
    }

    // 弹窗「重新扫描本页」：强制各帧立即回报 + 网络识别开启时补扫 Performance 历史。
    if (message?.type === "RESCAN_TAB_MEDIA") {
      if (!validTabId(message.tabId)) {
        sendResponse({ response: null });
        return false;
      }
      const tabId = message.tabId;
      void (async () => {
        const first = await queryTabMedia(tabId);
        if (networkDetection && (await networkDetection.getTarget())?.tabId === tabId) {
          await backfillExistingMediaRequests(tabId);
        }
        // 补扫期间卡片已实时推送；这里再取一次快照，让调用方拿到最新计数。
        const latest = await queryTabMedia(tabId);
        return { response: latest ?? first };
      })().then(sendResponse, () => sendResponse({ response: null }));
      return true;
    }

    if (message?.type === "GET_VIDEO_SIZE") {
      if (!validTabId(message.tabId) || typeof message.url !== "string") {
        sendResponse(sizeProbeFailure("", "无效的视频探测参数"));
        return false;
      }
      void lookupFileSize(message.tabId, message.url).then(sendResponse, (error) =>
        sendResponse(sizeProbeFailure(message.url, String(error)))
      );
      return true;
    }

    if (message?.type === "START_LIVE_RECORDING") {
      const tabId = Number(message.tabId);
      const sourceUrl = String(message.url ?? "");
      const variantUri = message.variantUri
        ? String(message.variantUri)
        : null;

      if (!Number.isInteger(tabId) || !validHttpUrl(sourceUrl)) {
        sendResponse({
          ok: false,
          error: "无效的录制地址",
        });

        return false;
      }

      void (async () => {
        const gate = await licenseGate("member");
        if (gate) return gate;
        const task = await startLiveRecording(
          tabId,
          sourceUrl,
          variantUri,
          readPriority(message.priority),
          message.filenameStem,
          message.filenameStemIsSuggested === true
        );
        return { ok: true, task };
      })().then(sendResponse, (error) =>
        sendResponse({ ok: false, error: String(error) })
      );

      return true;
    }

    // 暂停 / 继续 / 停止 HLS 直播录制
    if (
      message?.type === "PAUSE_LIVE_RECORDING" ||
      message?.type === "RESUME_LIVE_RECORDING" ||
      message?.type === "STOP_LIVE_RECORDING" ||
      message?.type === "MERGE_LIVE_RECORDING" ||
      message?.type === "SAVE_LIVE_ORIGINAL_TS" ||
      message?.type === "CONFIRM_LIVE_EXPORT" ||
      message?.type === "RETRY_LIVE_VOLUME_SAVE" ||
      message?.type === "CONFIRM_LIVE_VOLUME_EXPORT" ||
      message?.type === "EXPORT_LIVE_RECORDING"
    ) {
      const action =
        message.type === "RETRY_LIVE_VOLUME_SAVE"
          ? "retry-volume-save"
          : message.type === "CONFIRM_LIVE_VOLUME_EXPORT"
            ? "confirm-volume-save"
            : message.type === "SAVE_LIVE_ORIGINAL_TS"
          ? "save-original-ts"
          : message.type === "PAUSE_LIVE_RECORDING"
          ? "pause"
          : message.type === "RESUME_LIVE_RECORDING"
            ? "resume"
            : message.type === "MERGE_LIVE_RECORDING"
              ? "merge"
              : message.type === "EXPORT_LIVE_RECORDING"
                ? "retry-save"
                : message.type === "CONFIRM_LIVE_EXPORT"
                  ? "confirm-save"
                  : "stop";

      controlLiveRecording(
        action,
        String(message.taskId ?? ""),
        readPriority(message.priority),
        readHlsOutputFormat(message.outputFormat),
        Number(message.volumeOrdinal)
      )
        .then(sendResponse)
        .catch((error) =>
          sendResponse({ ok: false, error: String(error) })
        );

      return true;
    }

    // 查询直播录制任务：等 Offscreen 恢复完成后再回应，
    // 否则浏览器重启后第一次查询会拿到空列表。
    if (message?.type === "GET_LIVE_RECORDINGS") {
      getLiveRecordings()
        .then((tasks) => {
          // 不按 tabId 过滤：浏览器重启后标签页 ID 会变化，
          // 但恢复出的录制任务仍要出现在对应卡片上。
          sendResponse({ tasks });
        })
        .catch(() => {
          sendResponse({ tasks: [...liveTasks.values()] });
        });

      return true;
    }

    // Offscreen 上报直播录制进度
    if (message?.type === "LIVE_RECORDING_UPDATED") {
      const task = message.task as LiveRecordingTask | undefined;

      if (task?.id) {
        void acceptOffscreenSender(sender, message).then((accepted) => {
          if (accepted) mergeEngineSnapshot("hls-live", task);
        });
      }

      return false;
    }

    if (message?.type === "BULK_CLEAR_COMPLETED_TASKS") {
      void bulkClearCompletedTasks(message.tasks).then(sendResponse, (error) =>
        sendResponse({ ok: false, error: String(error) })
      );
      return true;
    }

    if (
      message?.type === "DELETE_HLS_DOWNLOAD" ||
      message?.type === "DELETE_LIVE_RECORDING" ||
      message?.type === "DELETE_DASH_DOWNLOAD" ||
      message?.type === "DELETE_DIRECT_DOWNLOAD"
    ) {
      const kind =
        message.type === "DELETE_LIVE_RECORDING"
          ? "live"
          : message.type === "DELETE_DASH_DOWNLOAD"
            ? "dash"
            : message.type === "DELETE_DIRECT_DOWNLOAD"
              ? "direct"
              : "hls";

      deleteHistoryTask(kind, String(message.taskId ?? ""))
        .then(sendResponse)
        .catch((error) =>
          sendResponse({ ok: false, error: String(error) })
        );

      return true;
    }

    // 批量下载：逐条独立创建任务，单条失败不回滚已入队任务（CORE-2）。
    if (message?.type === "BULK_DOWNLOAD") {
      const tabId = Number(message.tabId);
      if (!Number.isInteger(tabId) || tabId < 0 || !Array.isArray(message.items)) {
        sendResponse({ ok: false, error: "无效的批量下载参数" });
        return false;
      }
      void bulkDownload(tabId, message.items).then(sendResponse, (error) =>
        sendResponse({ ok: false, error: persistErrorMessage(error) })
      );
      return true;
    }

    // 启动 HLS 分片下载
    if (message?.type === "START_HLS_DOWNLOAD") {
      const tabId = Number(message.tabId);
      const sourceUrl = String(message.url ?? "");
      const variantUri = message.variantUri
        ? String(message.variantUri)
        : null;

      if (!Number.isInteger(tabId) || !validHttpUrl(sourceUrl)) {
        sendResponse({
          ok: false,
          error: "无效的下载地址",
        });

        return false;
      }

      startHlsDownload(
        tabId,
        sourceUrl,
        variantUri,
        readPriority(message.priority),
        message.filenameStem,
        message.audioOnly === true,
        message.filenameStemIsSuggested === true
      )
        .then((task) => {
          sendResponse({
            ok: true,
            task,
          });
        })
        .catch((error) => {
          sendResponse({
            ok: false,
            error: String(error),
          });
        });

      return true;
    }

    // 暂停 / 继续 / 取消 / 合并 / 重试保存 HLS 下载
    if (
      message?.type === "PAUSE_HLS_DOWNLOAD" ||
      message?.type === "RESUME_HLS_DOWNLOAD" ||
      message?.type === "CANCEL_HLS_DOWNLOAD" ||
      message?.type === "MERGE_HLS_DOWNLOAD" ||
      message?.type === "SAVE_HLS_ORIGINAL_TS" ||
      message?.type === "CONFIRM_HLS_EXPORT" ||
      message?.type === "EXPORT_HLS_DOWNLOAD"
    ) {
      controlHlsDownload(
        String(message.type),
        String(message.taskId ?? ""),
        Number(message.tabId),
        readPriority(message.priority),
        readHlsOutputFormat(message.outputFormat)
      )
        .then(sendResponse)
        .catch((error) => {
          sendResponse({
            ok: false,
            error: String(error),
          });
        });

      return true;
    }

    // 启动 DASH 分片下载
    if (message?.type === "START_DASH_DOWNLOAD") {
      const tabId = Number(message.tabId);
      const sourceUrl = String(message.url ?? "");
      const videoRepresentationId = message.videoRepresentationId
        ? String(message.videoRepresentationId)
        : null;
      const audioRepresentationId = message.audioRepresentationId
        ? String(message.audioRepresentationId)
        : null;

      if (!Number.isInteger(tabId) || !validHttpUrl(sourceUrl)) {
        sendResponse({ ok: false, error: "无效的下载地址" });

        return false;
      }

      startDashDownload(
        tabId,
        sourceUrl,
        videoRepresentationId,
        audioRepresentationId,
        readPriority(message.priority),
        message.filenameStem,
        message.audioOnly === true,
        undefined,
        message.filenameStemIsSuggested === true
      )
        .then((result) => {
          sendResponse({ ok: true, ...result });
        })
        .catch((error) => {
          sendResponse({ ok: false, error: String(error) });
        });

      return true;
    }

    // 启动 MSE 分片下载：重新探测并合成清单，复用 DASH 任务链路（V0.4.1）
    if (message?.type === "START_MSE_DOWNLOAD") {
      const tabId = Number(message.tabId);
      const sourceUrl = String(message.url ?? "");
      const sizeBytes = Number(message.sizeBytes);

      if (!Number.isInteger(tabId) || !validHttpUrl(sourceUrl) || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
        sendResponse({ ok: false, error: "无效的下载地址，请重新检测" });

        return false;
      }

      startMseDownload(
        tabId,
        sourceUrl,
        sizeBytes,
        readPriority(message.priority),
        message.filenameStem,
        message.audioOnly === true,
        message.filenameStemIsSuggested === true
      )
        .then((result) => {
          sendResponse({ ok: true, ...result });
        })
        .catch((error) => {
          sendResponse({ ok: false, error: persistErrorMessage(error) });
        });

      return true;
    }

    // 暂停 / 继续 / 取消 DASH 下载，以及合并 / 重试保存
    if (
      message?.type === "PAUSE_DASH_DOWNLOAD" ||
      message?.type === "RESUME_DASH_DOWNLOAD" ||
      message?.type === "CANCEL_DASH_DOWNLOAD" ||
      message?.type === "MERGE_DASH_DOWNLOAD" ||
      message?.type === "CONFIRM_DASH_EXPORT" ||
      message?.type === "EXPORT_DASH_DOWNLOAD"
    ) {
      controlDashDownload(
        String(message.type),
        String(message.taskId ?? ""),
        readPriority(message.priority)
      )
        .then(sendResponse)
        .catch((error) => {
          sendResponse({ ok: false, error: String(error) });
        });

      return true;
    }

    // Popup 重新打开时读取 DASH 任务（C 阶段任务只活在 Offscreen 内存）
    if (message?.type === "GET_DASH_DOWNLOAD_TASKS") {
      getDashTasks()
        .then((tasks) => sendResponse({ tasks }))
        .catch((error) => {
          sendResponse({ tasks: [], error: String(error) });
        });

      return true;
    }

    // 弹窗请求合并当前页面的独立音视频轨：Offscreen 文档流式下载并复用
    if (message?.type === "MERGE_TRACKS") {
      const videoUrl = String(message.videoUrl ?? "");
      const audioUrl = String(message.audioUrl ?? "");
      const pageUrl = String(message.pageUrl ?? "");
      const filename = String(message.filename ?? "");

      let origin: string;

      try {
        const page = new URL(pageUrl);
        if (page.protocol !== "http:" && page.protocol !== "https:") throw new Error();
        origin = page.origin;
      } catch {
        sendResponse({ ok: false, error: "无法确定页面来源，请刷新页面后重试" });
        return false;
      }

      const hostnames = new Set<string>();

      for (const url of [videoUrl, audioUrl]) {
        try {
          const parsed = new URL(url);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
          hostnames.add(parsed.hostname);
        } catch {
          sendResponse({ ok: false, error: "无效的合并链接" });
          return false;
        }
      }

      void (async () => {
        // 体积上限按会员档位下发，实际写入由 Offscreen 逐块校验
        await ensureLicenseLoaded();
        const limitBytes = trackMergeLimitBytes(currentLicenseTier());
        const release = await acquireMseHeaderRules(
          [...hostnames].map((hostname) => ({ hostname, origin }))
        );

        try {
          await ensureOffscreenDocument();
          const response = await chrome.runtime.sendMessage({
            type: "OFFSCREEN_MERGE_TRACKS",
            videoUrl,
            audioUrl,
            filename,
            limitBytes,
          });
          return response ?? { ok: false, error: "合并结果未确认，请检查下载列表" };
        } finally {
          await release();
        }
      })().then(sendResponse, (error: unknown) =>
        sendResponse({
          ok: false,
          error: `合并失败：${error instanceof Error ? error.message : String(error)}`,
        })
      );
      return true;
    }

    // Offscreen 请求把合并产物落盘（downloads API 仅扩展页面可用）
    if (message?.type === "EXPORT_MERGED_BLOB") {
      const url = String(message.url ?? "");
      const filename = String(message.filename ?? "");

      if (!url.startsWith(`blob:${chrome.runtime.getURL("")}`) || !filename) {
        sendResponse({ ok: false, error: "无效的导出参数" });

        return false;
      }

      chrome.downloads
        .download({
          url,
          filename,
          saveAs: false,
          conflictAction: "uniquify",
        })
        .then(
          (chromeDownloadId) => waitForDownload(chromeDownloadId).catch((error: unknown) => ({
            ok: false,
            pending: true,
            chromeDownloadId,
            error: String(error),
          })),
          (error: unknown) => ({ ok: false, error: String(error) })
        )
        .then(sendResponse);

      // 等待下载结束再回应，Offscreen 收到后才回收 blob: URL
      return true;
    }

    // Offscreen 恢复「保存结果待确认」的任务时，用原生下载记录对账
    if (message?.type === "RECONCILE_MERGED_EXPORT") {
      reconcileMergedExport(
        String(message.filename ?? ""),
        Number(message.startedAt),
        message.chromeDownloadId,
        Object.prototype.hasOwnProperty.call(message, "attemptUrl") ? message.attemptUrl ?? null : undefined
      )
        .then(sendResponse)
        .catch((error: unknown) => {
          sendResponse({ status: "pending", error: String(error) });
        });

      return true;
    }

    // 查询指定 Tab 的下载任务
    if (message?.type === "GET_DOWNLOAD_TASKS") {
      const tabId = Number(message.tabId);

      // Popup 重新打开时先补齐持久化任务，保证能读到重启前的任务列表
      hydrateDownloadTasks()
        .catch(() => {})
        .then(() => {
          sendResponse({
            tasks: [...downloadTasks.values()].filter(
              (task) => task.tabId === tabId
            ),
          });
        });

      return true;
    }

    // 查询全部下载任务（不区分 Tab）
    //
    // 浏览器重启后标签页 ID 会变化，仅按 tabId 查询会丢失历史任务；
    // 全局列表保留原始 tabId / sourceUrl 作为来源信息，供 Popup 展示与
    // 对恢复出的任务执行继续 / 取消 / 合并 / 导出。
    if (message?.type === "GET_ALL_DOWNLOAD_TASKS") {
      hydrateDownloadTasks()
        .catch(() => {})
        .then(() => {
          sendResponse({
            tasks: [...downloadTasks.values()],
          });
        });

      return true;
    }

    // 查询全部引擎的统一任务列表（只读组合，不改各引擎存储）
    if (message?.type === "E2E_IDB_DELETE_HOOK") {
      ensureOffscreenDocument()
        .then(() =>
          chrome.runtime.sendMessage({
            ...message,
            type: "OFFSCREEN_E2E_IDB_DELETE_HOOK",
          })
        )
        .then(sendResponse)
        .catch((error) =>
          sendResponse({ installed: false, error: String(error) })
        );
      return true;
    }

    if (message?.type === "GET_ALL_UNIFIED_TASKS") {
      const options: {
        tabId?: number;
        kinds?: DownloadEngineKind[];
      } = {};

      if (
        message.tabId !== undefined &&
        message.tabId !== null &&
        Number.isInteger(Number(message.tabId))
      ) {
        options.tabId = Number(message.tabId);
      }

      if (Array.isArray(message.kinds)) {
        options.kinds = message.kinds as DownloadEngineKind[];
      }

      hydrateDownloadTasks()
        .catch(() => {})
        .then(async () => {
          await reconcileUnifiedOffscreenTasks();
          await reconcileCommittedVodDispatchMarks();
          sendResponse({
            tasks: collectUnifiedTasks({
              hls: [...downloadTasks.values()],
              live: [...liveTasks.values()],
              dash: [...dashTasks.values()],
              direct: [...directTasks.values()],
            }, options),
          });
        });

      return true;
    }

    // Offscreen 上报下载进度
    if (message?.type === "HLS_DOWNLOAD_UPDATED") {
      const task = message.task as HlsDownloadTask | undefined;

      if (task?.id) {
        void acceptOffscreenSender(sender, message).then((accepted) => {
          if (accepted) mergeEngineSnapshot("hls", task);
        });
      }

      return false;
    }

    if (message?.type === "DASH_DOWNLOAD_UPDATED") {
      const task = message.task as DashDownloadTask | undefined;

      if (task?.id) {
        void acceptOffscreenSender(sender, message).then((accepted) => {
          if (accepted) mergeEngineSnapshot("dash", task);
        });
      }

      return false;
    }

    if (
      message?.type === "PAUSE_DIRECT_DOWNLOAD" ||
      message?.type === "RESUME_DIRECT_DOWNLOAD" ||
      message?.type === "CANCEL_DIRECT_DOWNLOAD"
    ) {
      controlDirectDownload(
        String(message.type),
        String(message.taskId ?? "")
      )
        .then(sendResponse)
        .catch((error) =>
          sendResponse({ ok: false, error: String(error) })
        );
      return true;
    }

    // 下载视频（普通文件走 chrome.downloads，并进入统一列表与点播队列）
    if (message?.type === "DOWNLOAD_VIDEO") {
      const url = String(message.url ?? "");
      const kind = message.kind;

      if (!validHttpUrl(url)) {
        sendResponse({
          ok: false,
          error: "不支持的下载地址",
        });

        return false;
      }

      if (kind === "hls" || kind === "dash" || kind === "mse") {
        sendResponse({
          ok: false,
          error: "该类型请使用分片下载流程。",
        });

        return false;
      }

      const tabId = Number.isInteger(Number(message.tabId))
        ? Number(message.tabId)
        : sender.tab?.id ?? -1;

      void (async () => {
        const flv = message.format === "flv" || /\.flv$/i.test(new URL(url).pathname);
        if (flv && (sender.url !== chrome.runtime.getURL("index.html") ||
            !(await getTabMedia(tabId))?.videos.some((video) =>
              mediaUrl(video.url) === mediaUrl(url) && video.format === "flv"))) {
          throw new Error("未确认是有限 FLV 文件，请开启当前标签页网络识别后重新播放。");
        }
        return startDirectDownload(tabId, url, kind, flv ? "flv" : undefined, message.filenameStem);
      })()
        .then((task) => {
          if (hasUnboundDirectAttempt(task)) {
            sendResponse({ ok: false, taskId: task.id, error: directUnconfirmed });
            return;
          }
          sendResponse({
            ok: true,
            taskId: task.id,
            downloadId: task.chromeDownloadId,
            queued: task.status === "queued",
          });
        })
        .catch((err: unknown) => {
          sendResponse({
            ok: false,
            error: String(err),
          });
        });

      return true;
    }

    return false;
  }
);

chrome.downloads.onChanged.addListener((delta) => {
  void onChromeDownloadChanged(delta);
});

chrome.webNavigation?.onCommitted.addListener((details) => onMediaNavigation(details));
chrome.webNavigation?.onHistoryStateUpdated.addListener((details) => onMediaNavigation(details, true));
chrome.webNavigation?.onReferenceFragmentUpdated.addListener((details) => onMediaNavigation(details, true));
chrome.tabs.onReplaced?.addListener((addedTabId, removedTabId) => {
  clearTabMedia(removedTabId);
  clearTabMedia(addedTabId);
  void chrome.action?.setBadgeText?.({ tabId: removedTabId, text: "" }).catch(() => {});
});

// 标签页关闭时清理该标签页的检测缓存
chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabMedia(tabId);
  void chrome.action?.setBadgeText?.({ tabId, text: "" }).catch(() => {});

  const queue = getDefaultTaskQueue();

  // 直播任务刻意不随标签页关闭而停止：浏览器重启后要能续录。
  // 这里只清掉 Background 内存快照，Offscreen 与 IndexedDB 仍保留任务。
  // 尚未启动的排队直播只存在于内存，直接释放，不写入存储。
  for (const [id, task] of [...liveTasks]) {
    if (task.tabId !== tabId) continue;

    if (wasNeverStarted(id)) {
      queue.release(id, { promote: false });
      liveTasks.delete(id);
      continue;
    }

    liveTasks.delete(id);
  }

  for (const [id, task] of [...downloadTasks]) {
    if (task.tabId !== tabId) continue;

    // 关闭标签页 / 退出浏览器都会移除标签页，但这不等于用户主动取消下载：
    // 这里只丢弃内存快照，让在途下载转入「已暂停」，IndexedDB 中的任务与
    // 已落库分片保持原样，从而在下次启动时仍可恢复 / 合并 / 导出。
    const neverStarted = wasNeverStarted(id);
    const next = queue.release(id, { promote: true });
    void startAdmittedMaybe(next);
    downloadTasks.delete(id);

    if (
      !neverStarted &&
      (task.status === "downloading" || task.status === "queued")
    ) {
      void chrome.runtime
        .sendMessage({
          type: "OFFSCREEN_PAUSE_TASK",
          taskId: id,
        })
        .catch(() => {});
    }
  }

  // 尚未启动的排队 DASH 只活在内存里，随标签页关闭丢弃并让出点播槽。
  // 已在 Offscreen 运行的 DASH 保持原样（本阶段不扩展为随标签暂停）。
  for (const [id, task] of [...dashTasks]) {
    if (task.tabId !== tabId) continue;
    if (!wasNeverStarted(id)) continue;

    const next = queue.release(id, { promote: true });
    void startAdmittedMaybe(next);
    dashTasks.delete(id);
  }
});

// 弹窗写设置后由 Background 生效：并发只影响后续准入，不打断在途任务（C-G）。
chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes || !("vodConcurrency" in changes)) return;
  vodConcurrencySetting = changes.vodConcurrency?.newValue;
  applyLicenseTier();
});

// Service Worker 启动时先对账运行者，再恢复等待队列。
void hydrateDownloadTasks().catch((error) => {
  console.warn("任务快照恢复失败：", error);
});

// 启动即加载许可证并应用档位 cap；超期时顺带懒复核。
void ensureLicenseLoaded();
