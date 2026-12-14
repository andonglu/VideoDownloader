/**
 * Offscreen Document：承载 HLS 分片下载引擎。
 *
 * Service Worker 空闲 30 秒会被挂起，长时间下载任务放在 Offscreen
 * Document 中执行，避免任务被中断。
 *
 * 本文件负责：获取播放列表 → 规划分片 → 并发下载 → 上报进度，
 * 以及暂停 / 继续 / 取消 / 失败重试的状态管理。
 * 分片在下载完成时增量写入 IndexedDB，写入成功后立即释放内存中的 Blob，
 * 因此大文件不会把全部分片常驻内存；合并与文件落盘由后续版本处理。
 */
import { HlsImplicitMapOffsetError, parseHlsPlaylist } from "./services/hlsParser";
import {
  createRecordingState,
  reduceRecordingState,
  restoreRecordingState,
  serializeRecordingState,
  snapshotOf,
  type HlsRecordingState,
} from "./services/hlsLive";
import {
  createHlsLiveSegmentIndex,
  identityKey,
  ingestSnapshot,
  forgetSegment,
  restoreHlsLiveSegmentIndex,
  serializeHlsLiveSegmentIndex,
  type HlsLiveSegmentIndex,
  type HlsLiveSegmentRecord,
} from "./services/hlsLiveSegments";
import { pickAutoVariant } from "./services/hlsSelection";
import { defaultTaskIoLock } from "./services/taskIoLock";
import { pickAudioOnlyRendition, pickAudioRendition } from "./services/hlsAudio";
import {
  planHlsFragments,
  planHlsMap,
  type HlsFragmentPlan,
} from "./services/hlsFragments";
import {
  downloadSegments,
  type DownloadSegmentSpec,
  type HlsDownloadProgress,
  type SegmentDownloadResult,
} from "./services/hlsDownloader";
import { isMediaAccessDenied, mediaHttpStatus, MediaHttpError } from "./services/mediaRequest";
import { parseDashManifest } from "./services/dashParser";
import {
  buildDashPlan,
  type DashPlannedSegment,
  type DashTrackPlan,
} from "./services/dashPlan";
import { expandDashTrack } from "./services/dashSidx";
import {
  deleteDashSegments,
  deleteDashTask,
  deleteSegmentsByTaskPrefix,
  deleteLiveTask,
  deleteTaskData,
  getDashTask,
  getLiveTask,
  getTask,
  getSegment,
  getSegments,
  listDashTasks,
  listLiveTasks,
  loadRecoverableTasks,
  putDashTask,
  putLiveTask,
  putTask,
  saveSegments,
} from "./services/hlsStorage";
import {
  dashTaskFromRecord,
  recordFromDashTask,
} from "./types/dashStorage";
import { canBulkClearUnifiedTask, canDeleteUnifiedTask, canSaveOriginalTs, hasNativeSaveAttempt } from "./services/taskHistory";
import type { UnifiedDownloadTask } from "./types/task";
import {
  wrapDashTask,
  wrapHlsTask,
  wrapLiveTask,
} from "./services/taskListView";
import {
  e2eArmIdbDeleteFailure,
  e2eClearIdbDeleteFailure,
  e2eIdbDeleteHookStatus,
} from "./services/e2eIdbDeleteHook";
import {
  normalizeStatus,
  rebuildRuntimeData,
  rebuildTaskSnapshot,
} from "./services/hlsRecovery";
import {
  readTrackEncryption,
  type TrackEncryption,
} from "./services/cencDecrypt";
import {
  mergeTaskProduct,
  mergeTaskSegments,
  readVodTsParts,
  type HlsMergeResult,
} from "./services/hlsMerger";
import {
  mergeDashProduct,
  type DashMergeResult,
} from "./services/dashMerge";
import {
  mergeLiveProduct,
  mergeLiveTrack,
  readLiveTsParts,
} from "./services/liveMerge";
import { tsExportBudget, transmuxTsToMp4 } from "./services/tsTransmux";
import { mergeTracksToFile } from "./services/mp4StreamRemux";
import { prepareLiveTs, prepareLiveVolumeTs, prepareLiveVolumeFmp4, prepareVodTs, prepareVodFmp4, prepareDashFmp4, prepareVodRemux, prepareDashRemux, writeStreamTs, writeStreamFmp4 } from "./services/streamFileWriter";
import {
  cloneLiveVolumes,
  createLiveVolume,
  liveVolumeFilename,
  liveVolumeForcedCut,
  liveVolumeInitIndex,
  liveVolumeSealReason,
  normalizeLiveVolumeSettings,
  sealLiveVolumeTail,
  trimLiveVolumes,
  storedLiveVolumeMap,
  type LiveVolumeSettings,
  type StoredLiveVolume,
} from "./services/liveVolumes";
import {
  buildExportFilename,
  sniffAudioContainer,
  verifyMergedBlob,
  type HlsExportFormat,
  type HlsExportKind,
} from "./services/hlsExporter";
import type {
  HlsMediaPlaylist,
  HlsRendition,
} from "./types/hls";
import type {
  HlsAudioTrackState,
  HlsDownloadStatus,
  HlsDownloadTask,
  HlsExportState,
  HlsMergeState,
  HlsOutputFormat,
  HlsStorageTask,
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "./types/download";
import type {
  DashDownloadTask,
  DashExportState,
  DashManifest,
  DashMergeState,
  DashTrackProgress,
} from "./types/dash";
import type { LiveRecordingTask } from "./types/live";
import type {
  StoredLiveTask,
  StoredLiveTrack,
} from "./types/liveStorage";
import { hasLiveRecordingContext, liveTaskFromRecord } from "./types/liveStorage";
import {
  downloadBasename,
  isChromeDownloadId,
  resolveSaveOutcome,
  type ExportReceipt,
  type ExportSaveResponse,
  type ReconcileMergedExportMessage,
  type ReconcileMergedExportResponse,
} from "./services/exportReconcile";

const CONCURRENCY = 4;
const MAX_RETRIES = 3;
const PLAYLIST_TIMEOUT_MS = 12_000;

interface StartTaskMessage {
  type: "OFFSCREEN_START_TASK";
  taskId: string;
  tabId: number;
  sourceUrl: string;
  filenameStem?: string;
  downloadFolder?: string;
  variantUri: string | null;

  /** 仅音频（原格式）：只解析并下载 EXT-X-MEDIA:TYPE=AUDIO 的 rendition 清单 */
  audioOnly?: boolean;
}

type RuntimeState =
  | "running"
  | "paused"
  | "idle"
  | "canceled";

/**
 * 待落库的分片：持有下载结果引用，写入成功后释放其 Blob。
 */
interface PendingSegment {
  type: StoredHlsSegmentType;
  index: number | string;
  identityKey?: string;
  uri: string;
  result: SegmentDownloadResult;
}

/** 单个轨道的分片汇总（不含初始化段） */
interface TrackSummary {
  completed: number;
  failed: number;
  bytes: number;
}

/** 一个轨道的下载规格：视频轨与独立音轨共用同一套流程 */
interface TrackSpec {
  /** 轨道名，用于错误提示 */
  label: string;

  /** 该轨道的媒体播放列表地址（初始化段缺省 URI 时回退） */
  playlistUrl: string;

  plan: HlsFragmentPlan;

  /** IndexedDB 中该轨道初始化段的类型 */
  initType: StoredHlsSegmentType;

  /** IndexedDB 中该轨道媒体分片的类型 */
  mediaType: StoredHlsSegmentType;

  /** 续传：已下载成功的初始化段 */
  existingInit?: SegmentDownloadResult;

  /** 续传：已下载成功的媒体分片 */
  previous: SegmentDownloadResult[];

  /** 进度回调，附带初始化段字节数 */
  onProgress: (
    progress: HlsDownloadProgress,
    initBytes: number
  ) => void;
}

/** 一个轨道的下载结果 */
interface TrackOutcome {
  init?: SegmentDownloadResult;
  results: SegmentDownloadResult[];
  summary: TrackSummary;
}

/**
 * 单个任务的运行期状态。
 *
 * 与 tasks（对外展示的任务快照）分离：取消时直接丢弃 runtime，
 * 从而释放已下载分片占用的内存。
 */
interface TaskRuntime {
  taskId: string;

  /** 用户手动选择的 Variant URI；自动选择时为 null */
  variantUri: string | null;

  /** 实际下载分片的媒体播放列表地址 */
  playlistUrl: string;

  /** 初始化段 + 媒体分片计划 */
  plan: HlsFragmentPlan;

  /** 视频初始化段结果 */
  init?: SegmentDownloadResult;

  /** 视频媒体分片结果（续传时作为 previous 传入） */
  results: SegmentDownloadResult[];

  /** 独立音轨的媒体播放列表地址；不存在时表示音频封装在视频变体中 */
  audioUrl?: string;

  /** 独立音轨的分片计划 */
  audioPlan?: HlsFragmentPlan;

  /** 独立音轨的元信息（用于卡片展示与落盘命名） */
  audioRendition?: HlsRendition;

  /** 音轨初始化段结果 */
  audioInit?: SegmentDownloadResult;

  /** 音轨媒体分片结果（续传时作为 previous 传入） */
  audioResults: SegmentDownloadResult[];

  /** 待落库分片队列 */
  pending: PendingSegment[];

  /** 正在进行的落库流程，用于串行化与收尾等待 */
  draining: Promise<void> | null;

  state: RuntimeState;

  /** 递增代号：每次启动执行都会变化，用于让旧的执行流程失效 */
  gen: number;

  /** 当前执行流程的中断控制器 */
  controller: AbortController | null;

  /** 本轮执行流程；退出（暂停 / 取消 / 删除）需等它结束 */
  active: Promise<void> | null;

  /** 已开始的关键写入（首次元数据提交等），退出前必须等待 */
  commits: Set<Promise<unknown>>;

  /**
   * 任务元数据是否已成功写入 IndexedDB。
   *
   * 首次写入失败时为 false：此时不能启动下载（否则会产生无法归属到任务
   * 的分片记录），任务置为 failed，用户重试时再重新初始化存储。
   */
  initialized: boolean;
}

const tasks = new Map<string, HlsDownloadTask>();
const runtimes = new Map<string, TaskRuntime>();

/**
 * 已合并产物（含 Blob），按任务 ID 保留在 Offscreen，
 * 供后续导出与完整性验证阶段（V0.2.4-C）落盘使用。
 */
const merged = new Map<string, HlsMergeResult>();

/** 已合并的独立音轨产物，与视频产物分开保存与导出 */
const mergedAudio = new Map<string, HlsMergeResult>();

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error);
}

/**
 * 读取运行期状态。
 *
 * 用函数读取可避免 TS 因 execute 内部对 state 的赋值而收窄类型，
 * 从而能正确判断暂停 / 取消（状态由 pauseTask / cancelTask 在异步过程中改写）。
 */
function stateOf(runtime: TaskRuntime): RuntimeState {
  return runtime.state;
}

/**
 * Background 在 READY 握手时下发的文档令牌（即本文档的 documentId）。
 *
 * Chromium/Edge 不为 Offscreen 消息回填 sender.documentId，Background
 * 无法据此区分新旧文档；因此本文档在握手取得令牌后，随每条状态回传携带，
 * 供 Background 做严格的代际校验。
 */
let offscreenDocumentId: string | undefined;
let documentTokenRequest: Promise<void> | null = null;

function ensureDocumentToken(): Promise<void> {
  if (offscreenDocumentId) return Promise.resolve();

  documentTokenRequest ??= chrome.runtime
    .sendMessage({ type: "OFFSCREEN_RUNTIME_READY" })
    .then((response: unknown) => {
      const payload = response as
        | { ok?: boolean; documentId?: string }
        | undefined;

      if (payload?.ok === true && typeof payload.documentId === "string") {
        offscreenDocumentId = payload.documentId;
      }
    })
    .catch(() => {})
    .finally(() => {
      documentTokenRequest = null;
    });

  return documentTokenRequest;
}

/**
 * 状态回传统一入口：先确保拿到令牌，再把它附带在消息上。
 * 尚未拿到令牌时消息仍会发出，由 Background 决定是否接受，
 * 避免因为握手失败而阻塞下载流程。
 */
function sendToBackground(message: Record<string, unknown>): void {
  void ensureDocumentToken().then(() => {
    void chrome.runtime
      .sendMessage({
        ...message,
        ...(offscreenDocumentId
          ? { documentId: offscreenDocumentId }
          : {}),
      })
      .catch(() => {
        // 没有接收者时忽略
      });
  });
}

function broadcast(task: HlsDownloadTask) {
  sendToBackground({
    type: "HLS_DOWNLOAD_UPDATED",
    task,
  });
}

function update(
  taskId: string,
  patch: Partial<HlsDownloadTask>
) {
  const task = tasks.get(taskId);
  if (!task) return;

  const next: HlsDownloadTask = {
    ...task,
    ...patch,
    // 同次导出的开放、截止和清除快照可能在同一毫秒产生。
    updatedAt: Math.max(Date.now(), task.updatedAt + (task.tsExportAttempt || patch.tsExportAttempt ? 1 : 0)),
  };

  tasks.set(taskId, next);
  broadcast(next);
}


function segmentFailure(result: SegmentDownloadResult, prefix = ""): Error {
  const message = prefix + (result.error ?? "未知错误");
  return result.httpStatus !== undefined ? new MediaHttpError(result.httpStatus, message) : new Error(message);
}

function accessDeniedSegment(results: SegmentDownloadResult[]): SegmentDownloadResult | undefined {
  return results.find((result) => result.outcome === "failed" && isMediaAccessDenied(result.httpStatus));
}

async function fetchPlaylistText(
  url: string,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(
    () => controller.abort(),
    PLAYLIST_TIMEOUT_MS
  );

  try {
    const response = await fetch(url, {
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

      throw new MediaHttpError(response.status, `播放列表请求失败：HTTP ${response.status}`);
    }

    return await response.text();
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * 从源地址出发，解析出最终用于下载的媒体播放列表。
 *
 * Master 播放列表会先按「手动选择 → 自动最高码率」确定目标 Variant，
 * 再取一次对应的子播放列表；目标 Variant 若关联独立音轨
 * （EXT-X-MEDIA:TYPE=AUDIO），同时解析出音轨的媒体播放列表。
 *
 * `audioOnly` 时跳过全部视频 Variant，只解析 `EXT-X-MEDIA:TYPE=AUDIO`
 * 的 rendition 清单并把它作为唯一下载目标；没有独立音轨直接报错，
 * 不降级下载视频。
 */
async function resolveMediaPlaylist(
  sourceUrl: string,
  variantUri: string | null,
  signal?: AbortSignal,
  audioOnly = false
): Promise<{
  playlistUrl: string;
  plan: HlsFragmentPlan;
  audio?: {
    url: string;
    plan: HlsFragmentPlan;
    rendition: HlsRendition;
  };
}> {
  let playlistUrl = sourceUrl;

  let playlist = parseHlsPlaylist(
    await fetchPlaylistText(playlistUrl, signal),
    playlistUrl
  );

  if (audioOnly) {
    if (playlist.type !== "master") {
      throw new Error(
        "仅音频下载需要主播放列表：该地址无法确认独立音轨，已取消下载（不会降级下载视频）"
      );
    }

    const rendition = pickAudioOnlyRendition(playlist);

    if (!rendition?.uri) {
      throw new Error(
        "该主播放列表没有独立音轨（EXT-X-MEDIA:TYPE=AUDIO），无法仅下载音频；不会降级下载视频"
      );
    }

    const audioPlaylist = parseHlsPlaylist(
      await fetchPlaylistText(rendition.uri, signal),
      rendition.uri
    );

    if (audioPlaylist.type !== "media") {
      throw new Error("音轨地址不是媒体播放列表，无法仅下载音频");
    }

    const audioPlan = planHlsFragments(audioPlaylist);

    if (audioPlan.segments.length === 0) {
      throw new Error("音轨播放列表没有分片");
    }

    return { playlistUrl: rendition.uri, plan: audioPlan };
  }

  let audio:
    | {
        url: string;
        plan: HlsFragmentPlan;
        rendition: HlsRendition;
      }
    | undefined;

  if (playlist.type === "master") {
    const targetVariant =
      (variantUri
        ? playlist.variants.find(
            (variant) => variant.uri === variantUri
          )
        : undefined) ?? pickAutoVariant(playlist);

    const targetUri = variantUri ?? targetVariant?.uri ?? null;

    if (!targetUri) {
      throw new Error("未找到可下载的清晰度");
    }

    // 目标变体关联独立音轨时，音频不在视频分片内，需单独取一条播放列表
    const rendition = targetVariant
      ? pickAudioRendition(playlist, targetVariant)
      : undefined;

    if (rendition?.uri) {
      const audioUrl = rendition.uri;

      const audioPlaylist = parseHlsPlaylist(
        await fetchPlaylistText(audioUrl, signal),
        audioUrl
      );

      if (audioPlaylist.type === "media") {
        const audioPlan = planHlsFragments(audioPlaylist);

        if (audioPlan.segments.length > 0) {
          audio = { url: audioUrl, plan: audioPlan, rendition };
        }
      }
    }

    playlistUrl = targetUri;
    playlist = parseHlsPlaylist(
      await fetchPlaylistText(playlistUrl, signal),
      playlistUrl
    );
  }

  if (playlist.type !== "media") {
    throw new Error("目标播放列表不是媒体播放列表");
  }

  const plan = planHlsFragments(playlist);

  if (plan.segments.length === 0) {
    throw new Error("媒体播放列表没有分片");
  }

  return { playlistUrl, plan, audio };
}

/**
 * 把已成功下载的分片写入 IndexedDB。
 *
 * 同一 [taskId, type, index] 会被覆盖，因此重复执行是幂等的；
 * 续传或重试后再次调用不会产生重复记录。
 *
 * 增量落库时 Blob 已在写入成功后释放，这里只作为收尾兜底：
 * 扫描仍持有 Blob 的分片，避免因落库中断而漏写。
 */
async function persistSegments(
  runtime: TaskRuntime
): Promise<void> {
  const downloadedAt = Date.now();
  const stored: StoredHlsSegment[] = [];

  if (runtime.init?.ok && runtime.init.blob) {
    stored.push({
      taskId: runtime.taskId,
      type: "init",
      index: 0,
      uri: runtime.plan.init?.uri ?? runtime.playlistUrl,
      blob: runtime.init.blob,
      size: runtime.init.bytes,
      downloadedAt,
    });
  }

  runtime.plan.segments.forEach((fragment, index) => {
    const result = runtime.results[index];

    if (!result?.ok || !result.blob) return;

    stored.push({
      taskId: runtime.taskId,
      type: "media",
      index,
      uri: fragment.uri,
      blob: result.blob,
      size: result.bytes,
      downloadedAt,
    });
  });

  if (runtime.audioPlan && runtime.audioInit?.ok && runtime.audioInit.blob) {
    stored.push({
      taskId: runtime.taskId,
      type: "audio-init",
      index: 0,
      uri:
        runtime.audioPlan.init?.uri ??
        runtime.audioUrl ??
        runtime.playlistUrl,
      blob: runtime.audioInit.blob,
      size: runtime.audioInit.bytes,
      downloadedAt,
    });
  }

  if (runtime.audioPlan) {
    runtime.audioPlan.segments.forEach((fragment, index) => {
      const result = runtime.audioResults[index];

      if (!result?.ok || !result.blob) return;

      stored.push({
        taskId: runtime.taskId,
        type: "audio",
        index,
        uri: fragment.uri,
        blob: result.blob,
        size: result.bytes,
        downloadedAt,
      });
    });
  }

  await saveSegments(stored);
}

/**
 * 把分片加入待落库队列，并异步触发写入。
 *
 * 只有 IndexedDB 写入成功后才会释放该分片的 Blob，因此
 * 「内存中保留」始终不晚于「已经落库」，暂停 / 崩溃也不会丢数据。
 */
function enqueueSegment(
  runtime: TaskRuntime,
  item: PendingSegment
): void {
  // 取消后存储即将被清理，迟到分片不能再落库，否则会留下孤儿分片
  if (runtime.state === "canceled") return;

  runtime.pending.push(item);
  void drainPending(runtime);
}

/**
 * 登记一次退出前必须等待的关键写入。
 *
 * 首次元数据提交发生在 execute 之前，active 覆盖不到；暂停 / 取消 / 删除
 * 需要等待它结束，避免「退出已提交、旧写入又把任务写回来」。
 */
function trackCommit<T>(
  runtime: TaskRuntime,
  work: Promise<T>
): Promise<T> {
  const tracked = work.finally(() => {
    runtime.commits.delete(tracked);
  });

  runtime.commits.add(tracked);

  return tracked;
}

/** 等待所有已开始的关键写入结束；期间新增的写入继续等待 */
async function settleCommits(runtime: TaskRuntime): Promise<void> {
  while (runtime.commits.size > 0) {
    await Promise.allSettled([...runtime.commits]);
  }
}

/** 启动一轮执行，并把它登记为退出屏障要等待的在途流程 */
function launchExecute(runtime: TaskRuntime): void {
  const run = execute(runtime);

  runtime.active = run;

  // execute 内部已捕获异常；这里再兜底，避免未处理拒绝
  void run.then(
    () => {
      if (runtime.active === run) runtime.active = null;
    },
    () => {
      if (runtime.active === run) runtime.active = null;
    }
  );
}

/**
 * 逐批把待落库分片写入 IndexedDB：成功一批就释放一批的 Blob。
 *
 * 写入失败时把该批放回队列并保留 Blob，交给收尾阶段重试，
 * 避免出现「摘要说完成、分片却还在内存里」的假象。
 */
async function drainPending(runtime: TaskRuntime): Promise<void> {
  if (runtime.draining) return;

  runtime.draining = (async () => {
    while (runtime.pending.length > 0) {
      const batch = runtime.pending.splice(0);

      const stored = batch
        .filter((item) => !!item.result.blob)
        .map((item) => ({
          taskId: runtime.taskId,
          type: item.type,
          index: item.index,
          identityKey: item.identityKey,
          uri: item.uri,
          blob: item.result.blob as Blob,
          size: item.result.bytes,
          downloadedAt: Date.now(),
        }));

      if (stored.length > 0) {
        try {
          await saveSegments(stored);
        } catch (error) {
          runtime.pending.unshift(...batch);
          console.warn("分片增量持久化失败：", error);
          return;
        }
      }

      // 落库成功后再释放内存，顺序不可颠倒
      for (const item of batch) {
        item.result.blob = undefined;
      }
    }
  })().finally(() => {
    runtime.draining = null;
  });

  await runtime.draining;
}

/** 等待所有在途与排队的分片落库完成 */
async function flushPending(runtime: TaskRuntime): Promise<void> {
  if (runtime.draining) {
    await runtime.draining.catch(() => {});
  }

  if (runtime.pending.length > 0) {
    await drainPending(runtime);
  }
}

/** 视频轨道的下载摘要（含初始化段字节） */
function videoSummary(runtime: TaskRuntime): TrackSummary {
  const initBytes = runtime.init?.ok
    ? runtime.init.bytes
    : 0;

  return summarize(runtime.results, initBytes);
}

/** 音频轨道的下载摘要；没有独立音轨时返回 undefined */
function audioSummary(
  runtime: TaskRuntime
): TrackSummary | undefined {
  if (!runtime.audioPlan) return undefined;

  const initBytes = runtime.audioInit?.ok
    ? runtime.audioInit.bytes
    : 0;

  return summarize(runtime.audioResults, initBytes);
}

/** 依据运行期数据构造音轨状态快照 */
function audioTrackState(
  runtime: TaskRuntime,
  status: HlsAudioTrackState["status"],
  stats?: TrackSummary,
  error?: string
): HlsAudioTrackState | undefined {
  const plan = runtime.audioPlan;
  const rendition = runtime.audioRendition;

  if (!plan || !rendition) return undefined;

  return {
    groupId: rendition.groupId,
    name: rendition.name,
    language: rendition.language,
    url: runtime.audioUrl ?? "",
    status,
    total: plan.segments.length,
    completed: stats?.completed ?? 0,
    bytes: stats?.bytes ?? 0,
    format: plan.init ? "fmp4" : "ts",
    error,
    updatedAt: Date.now(),
  };
}

/** 汇总失败信息，视频轨与音轨分别计数 */
function failureText(
  videoFailed: number,
  audioFailed: number
): string | undefined {
  if (videoFailed === 0 && audioFailed === 0) return undefined;
  if (audioFailed === 0) return `${videoFailed} 个分片下载失败`;
  if (videoFailed === 0) return `${audioFailed} 个音轨分片下载失败`;

  return `${videoFailed} 个视频分片与 ${audioFailed} 个音轨分片下载失败`;
}

/**
 * 写入任务记录（分片必须先落库，见 persistTask）。
 *
 * V0.2.5-D2 起记录完整的分片计划与状态，使记录足以在 Offscreen /
 * Service Worker / 浏览器重启后重建任务；旧字段（摘要）继续保留以兼容
 * 合并与存储统计。
 */
async function writeSummary(
  runtime: TaskRuntime,
  stats: TrackSummary,
  audioStats?: TrackSummary,
  status: HlsDownloadStatus = "downloading"
): Promise<void> {
  const task = tasks.get(runtime.taskId);
  const now = Date.now();

  const record: HlsStorageTask = {
    taskId: runtime.taskId,
    tabId: task?.tabId,
    sourceUrl: task?.sourceUrl,
    filenameStem: task?.filenameStem,
    ...(task?.audioOnly ? { audioOnly: true } : {}),
    ...(task?.downloadFolder ? { downloadFolder: task.downloadFolder } : {}),
    variantUri: runtime.variantUri,
    playlistUrl: runtime.playlistUrl,
    status,
    error: task?.error,
    plan: runtime.plan,
    format: runtime.plan.init ? "fmp4" : "ts",
    totalSegments: runtime.plan.segments.length,
    completedSegments: stats.completed,
    totalBytes: stats.bytes,
    audio: runtime.audioPlan
      ? {
          format: runtime.audioPlan.init ? "fmp4" : "ts",
          totalSegments: runtime.audioPlan.segments.length,
          completedSegments: audioStats?.completed ?? 0,
          totalBytes: audioStats?.bytes ?? 0,
          url: runtime.audioUrl,
          rendition: runtime.audioRendition
            ? {
                groupId: runtime.audioRendition.groupId,
                name: runtime.audioRendition.name,
                language: runtime.audioRendition.language,
              }
            : undefined,
          plan: runtime.audioPlan,
        }
      : undefined,
    merge: task?.merge,
    outputFormat: task?.outputFormat,
    export: task?.export,
    audioExport: task?.audioExport,
    createdAt: task?.startedAt ?? now,
    updatedAt: now,
  };

  await putTask(record);
}

/** 汇总分片结果（含初始化段字节） */
function summarize(
  results: SegmentDownloadResult[],
  initBytes: number
): TrackSummary {
  const completed = results.filter(
    (result) => result.ok
  ).length;

  const bytes =
    initBytes +
    results.reduce(
      (sum, result) =>
        sum + (result.ok ? result.bytes : 0),
      0
    );

  return { completed, failed: results.length - completed, bytes };
}

/**
 * 先持久化分片，再写入任务摘要。
 *
 * 顺序很关键：只有分片确实写入 IndexedDB 之后，任务摘要才会
 * 记录为已完成，避免出现「任务状态显示完成、分片却还没落库」
 * 的不一致。
 */
async function persistTask(
  runtime: TaskRuntime,
  stats: TrackSummary,
  audioStats?: TrackSummary
): Promise<void> {
  await flushPending(runtime);
  await persistSegments(runtime);
  await writeSummary(runtime, stats, audioStats);
}

/**
 * SAMPLE-AES-CTR 轨道解密所需的各轨加密参数。
 *
 * 仅当分片声明 SAMPLE-AES-CTR 且已拿到初始化段时解析。初始化段本身以
 * 原始形式落库（保留 encv/enca 内的 sinf 描述），因此续传时同样能解析；
 * 合并阶段再统一还原为明文样本入口。
 */
async function cencTrackEncryption(
  spec: TrackSpec,
  init: SegmentDownloadResult | undefined
): Promise<Map<number, TrackEncryption> | undefined> {
  const encrypted = spec.plan.segments.some(
    (fragment) => fragment.key?.method === "SAMPLE-AES-CTR"
  );

  if (!encrypted) return undefined;

  if (!init?.ok || !init.blob) {
    throw new Error(
      `${spec.label}SAMPLE-AES-CTR 缺少初始化段，无法确定样本加密参数`
    );
  }

  const tracks = readTrackEncryption(
    new Uint8Array(await init.blob.arrayBuffer())
  );

  if (tracks.size === 0) {
    throw new Error(
      `${spec.label}初始化段未声明 CENC 加密，无法解密分片`
    );
  }

  return tracks;
}

/**
 * 下载一个轨道：先取初始化段（EXT-X-MAP），再并发取媒体分片。
 *
 * 返回 null 表示执行代号已失效（暂停 / 取消），由调用方直接结束；
 * 初始化段下载失败时抛错。
 */
async function downloadTrack(
  runtime: TaskRuntime,
  spec: TrackSpec,
  signal: AbortSignal,
  alive: () => boolean
): Promise<TrackOutcome | null> {
  let init = spec.existingInit;

  if (spec.plan.init && !init?.ok) {
    const [initResult] = await downloadSegments(
      [spec.plan.init],
      {
        concurrency: 1,
        maxRetries: MAX_RETRIES,
        signal,
      }
    );

    if (initResult.ok) {
      init = initResult;

      // 初始化段也要增量落库，fMP4 缺少它就无法解析
      enqueueSegment(runtime, {
        type: spec.initType,
        index: 0,
        uri: spec.plan.init.uri ?? spec.playlistUrl,
        result: initResult,
      });
    }

    if (!alive()) return null;

    if (!initResult.ok) {
      throw segmentFailure(initResult, `${spec.label}初始化段下载失败：`);
    }
  }

  const initBytes = init?.ok ? init.bytes : 0;

  // SAMPLE-AES-CTR 时从初始化段解析各轨加密参数，供分片逐样本解密
  const cenc = await cencTrackEncryption(spec, init);

  const results = await downloadSegments(spec.plan.segments, {
    concurrency: CONCURRENCY,
    maxRetries: MAX_RETRIES,
    previous: spec.previous,
    signal,
    cenc,
    onSegment: (result, index) => {
      if (!result.ok) return;

      // 下载完成即落库，成功写入后 drainPending 会释放其 Blob
      enqueueSegment(runtime, {
        type: spec.mediaType,
        index,
        uri: spec.plan.segments[index].uri,
        result,
      });
    },
    onProgress: (progress) => {
      if (!alive()) return;

      spec.onProgress(progress, initBytes);
    },
  });

  return {
    init,
    results,
    summary: summarize(results, initBytes),
  };
}

/**
 * 下载独立音轨：没有独立音轨时返回 undefined，执行代号失效时返回 null。
 */
async function downloadAudioTrack(
  runtime: TaskRuntime,
  signal: AbortSignal,
  alive: () => boolean
): Promise<TrackSummary | undefined | null> {
  if (!runtime.audioPlan) return undefined;

  const outcome = await downloadTrack(
    runtime,
    {
      label: "音轨",
      playlistUrl: runtime.audioUrl ?? runtime.playlistUrl,
      plan: runtime.audioPlan,
      initType: "audio-init",
      mediaType: "audio",
      existingInit: runtime.audioInit,
      previous: runtime.audioResults,
      onProgress: (progress, initBytes) =>
        update(runtime.taskId, {
          audio: audioTrackState(runtime, "downloading", {
            completed: progress.completed,
            failed: progress.failed,
            bytes: initBytes + progress.bytes,
          }),
        }),
    },
    signal,
    alive
  );

  if (!outcome) return null;

  runtime.audioInit = outcome.init;
  runtime.audioResults = outcome.results;

  if (stateOf(runtime) !== "canceled") {
    await flushPending(runtime);
  }

  const denied = accessDeniedSegment(outcome.results);
  if (alive() && denied) throw segmentFailure(denied, "音轨分片下载失败：");
  return outcome.summary;
}

/**
 * 执行（或续传）一个任务：
 * 1. 视频轨与独立音轨分别先取初始化段（EXT-X-MAP），再并发下载媒体分片；
 * 2. 并发下载时跳过已成功的分片；
 * 3. 结束或中断后更新任务状态。
 */
async function execute(runtime: TaskRuntime): Promise<void> {
  const gen = ++runtime.gen;

  runtime.state = "running";

  const controller = new AbortController();
  runtime.controller = controller;

  // 只有最新一次执行、且仍处于 running 时才允许落地状态
  const alive = () =>
    runtime.gen === gen &&
    runtime.state === "running";

  try {
    const video = await downloadTrack(
      runtime,
      {
        label: "",
        playlistUrl: runtime.playlistUrl,
        plan: runtime.plan,
        initType: "init",
        mediaType: "media",
        existingInit: runtime.init,
        previous: runtime.results,
        onProgress: (progress, initBytes) =>
          update(runtime.taskId, {
            total: progress.total,
            completed: progress.completed,
            failed: progress.failed,
            bytes: initBytes + progress.bytes,
            retries: progress.retries,
          }),
      },
      controller.signal,
      alive
    );

    if (!video) return;

    // 即使被中断也保留已下载的分片，供续传使用
    runtime.init = video.init;
    runtime.results = video.results;

    // 取消时存储已被清理，不能再写回；暂停 / 结束时先补完在途落库
    if (stateOf(runtime) !== "canceled") {
      await flushPending(runtime);
    }

    if (!alive()) {
      // 暂停也要写入摘要，重启后据此判断该任务已下载多少
      if (stateOf(runtime) === "paused") {
        await writeSummary(
          runtime,
          video.summary,
          audioSummary(runtime),
          "paused"
        );
      }

      return;
    }

    const denied = accessDeniedSegment(video.results);
    if (denied) throw segmentFailure(denied, "分片下载失败：");

    const audioStats = await downloadAudioTrack(
      runtime,
      controller.signal,
      alive
    );

    if (audioStats === null) {
      if (stateOf(runtime) === "paused") {
        await writeSummary(
          runtime,
          video.summary,
          audioSummary(runtime),
          "paused"
        );
      }

      return;
    }

    if (!alive()) {
      if (stateOf(runtime) === "paused") {
        await writeSummary(
          runtime,
          video.summary,
          audioStats ?? audioSummary(runtime)
        );
      }

      return;
    }

    const audioFailed = audioStats?.failed ?? 0;

    // 先把分片落到 IndexedDB，成功后才允许标记完成。
    // 落库失败时已写入的分片保持原样，任务转入 failed 并给出可重试的提示，
    // 避免「界面显示完成、分片却不在存储里」。
    let persistError: string | undefined;

    try {
      await persistTask(runtime, video.summary, audioStats);
    } catch (error) {
      persistError = errorText(error);
      console.warn("分片持久化失败：", error);
    }

    // 持久化期间可能被暂停 / 取消，此时交回旧流程处理
    if (!alive()) return;

    runtime.state = "idle";
    runtime.controller = null;

    const failedTotal =
      video.summary.failed + audioFailed;

    const finalStatus: HlsDownloadStatus =
      persistError || failedTotal > 0
        ? "failed"
        : "completed";

    update(runtime.taskId, {
      status: finalStatus,
      sourceFormat: runtime.plan.init ? "fmp4" : "ts",
      completed: video.summary.completed,
      failed: video.summary.failed,
      bytes: video.summary.bytes,
      error: persistError
        ? `分片持久化失败：${persistError}（已保存的分片已保留，可重试）`
        : failureText(video.summary.failed, audioFailed),
      audio: runtime.audioPlan
        ? audioTrackState(
            runtime,
            audioFailed > 0 ? "failed" : "completed",
            audioStats,
            audioFailed > 0
              ? `${audioFailed} 个音轨分片下载失败`
              : undefined
          )
        : undefined,
    });

    // 把终态写回存储：重启恢复时据此判定任务是否已可合并 / 导出
    try {
      await writeSummary(
        runtime,
        video.summary,
        audioStats,
        finalStatus
      );
    } catch (error) {
      console.warn("任务终态持久化失败：", error);
    }
  } catch (error) {
    if (!alive()) return;

    runtime.state = "idle";
    runtime.controller = null;

    const message = errorText(error);

    update(runtime.taskId, {
      status: "failed",
      error: message,
      audio: runtime.audioPlan
        ? audioTrackState(
            runtime,
            "failed",
            audioSummary(runtime),
            message
          )
        : undefined,
    });

    // 失败终态同样写回存储，避免重启后被误判为可续传的暂停
    try {
      await writeSummary(
        runtime,
        videoSummary(runtime),
        audioSummary(runtime),
        "failed"
      );
    } catch (persistError) {
      console.warn("失败状态持久化失败：", persistError);
    }
  }
}

async function startTask(message: StartTaskMessage) {
  const now = Date.now();

  const base: HlsDownloadTask = {
    id: message.taskId,
    tabId: message.tabId,
    sourceUrl: message.sourceUrl,
    filenameStem: message.filenameStem,
    downloadFolder: message.downloadFolder,
    url: message.sourceUrl,
    status: "downloading",
    total: 0,
    completed: 0,
    failed: 0,
    bytes: 0,
    retries: 0,
    startedAt: now,
    updatedAt: now,
    ...(message.audioOnly ? { audioOnly: true } : {}),
  };

  tasks.set(message.taskId, base);
  broadcast(base);

  try {
    const { playlistUrl, plan, audio } =
      await resolveMediaPlaylist(
        message.sourceUrl,
        message.variantUri,
        undefined,
        message.audioOnly === true
      );

    if (tasks.get(message.taskId) !== base) return;

    runtimes.set(message.taskId, {
      taskId: message.taskId,
      variantUri: message.variantUri,
      playlistUrl,
      plan,
      audioUrl: audio?.url,
      audioPlan: audio?.plan,
      audioRendition: audio?.rendition,
      results: [],
      audioResults: [],
      pending: [],
      draining: null,
      state: "idle",
      gen: 0,
      controller: null,
      active: null,
      commits: new Set(),
      initialized: false,
    });

    const audioState: HlsAudioTrackState | undefined = audio
      ? {
          groupId: audio.rendition.groupId,
          name: audio.rendition.name,
          language: audio.rendition.language,
          url: audio.url,
          status: "downloading",
          total: audio.plan.segments.length,
          completed: 0,
          bytes: 0,
          format: audio.plan.init ? "fmp4" : "ts",
          updatedAt: now,
        }
      : undefined;

    update(message.taskId, {
      url: playlistUrl,
      status: "downloading",
      total: plan.segments.length,
      audio: audioState,
    });

    const runtime = runtimes.get(message.taskId);

    if (!runtime) return;

    // 首次落盘任务记录（含完整分片计划），使任务在 Offscreen /
    // Service Worker / 浏览器重启后仍可被重建与续传。
    // 写入失败时不能启动下载：分片将无法归属到任务，故直接置为失败并
    // 保留 runtime，用户点击「重试」可重新初始化存储。
    try {
      await trackCommit(runtime, writeInitialSummary(runtime));
    } catch (error) {
      if (
        runtimes.get(message.taskId) !== runtime ||
        stateOf(runtime) !== "idle"
      ) {
        return;
      }

      runtime.state = "paused";

      update(message.taskId, {
        status: "failed",
        error: storageErrorText(error),
      });

      return;
    }

    // 首次提交期间可能已被暂停 / 取消：只有仍待启动时才进入执行
    if (
      runtimes.get(message.taskId) === runtime &&
      stateOf(runtime) === "idle"
    ) {
      launchExecute(runtime);
    }
  } catch (error) {
    if (tasks.get(message.taskId) !== base) return;
    update(message.taskId, {
      status: "failed",
      error: errorText(error),
    });
  }
}

/** 首次写入任务元数据；失败时抛出，由调用方决定是否中止启动 */
async function writeInitialSummary(runtime: TaskRuntime): Promise<void> {
  await writeSummary(
    runtime,
    { completed: 0, failed: 0, bytes: 0 },
    audioSummary(runtime),
    "downloading"
  );

  runtime.initialized = true;
}

/** 存储不可用（任务元数据写入失败）时给用户的明确提示 */
function storageErrorText(error: unknown): string {
  return (
    `任务初始化失败：无法写入本地存储（${errorText(error)}）。` +
    `已保存的下载未被启动，请点击「重试」重新初始化。`
  );
}

/** 恢复流程的在途 Promise，避免重复初始化导致并发恢复 */
let restoring: Promise<void> | null = null;

/**
 * 从 IndexedDB 恢复任务（D2-B / D2-C）。
 *
 * 以持久化记录与分片为事实来源重建内存 Map：
 * - 幂等：已存在（本会话新建或前次恢复）的任务不会重复创建；
 * - 「下载中」等非终态统一归一化为「已暂停」，等待用户继续；
 * - 已完成任务保留合并 / 导出能力，且不触发自动导出；
 * - 已取消任务不恢复；
 * - 旧记录缺少分片计划时仅能合并 / 导出，不再重建运行期。
 *
 * 已落库的分片在重建结果中标记为成功，续传时会直接跳过、不重复下载。
 */
async function restoreTasks(deferReconcileTaskId?: string): Promise<void> {
  if (restoring) return restoring;

  const run = (async () => {
    const records = await loadRecoverableTasks();

    for (const { task: record, segments } of records) {
      // 幂等：已存在的任务（本会话新建或已恢复）直接跳过
      if (
        tasks.has(record.taskId) ||
        runtimes.has(record.taskId)
      ) {
        continue;
      }

      // 已取消的任务不再恢复
      const status = normalizeStatus(record, segments);
      if (status === "canceled") continue;

      const snapshot = rebuildTaskSnapshot(record, segments);

      // 上次保存已发起但结果未确认：先用原生下载记录对账，
      // 避免把已保存的产物误判为失败后重试出重复文件。
      const needsReconcile =
        snapshot.export?.status === "unknown" ||
        snapshot.audioExport?.status === "unknown";

      if (snapshot.export?.streamStage && record.taskId !== deferReconcileTaskId) {
        await restoreStreamStage(record.taskId, snapshot.export, async (next) => {
          await persistHlsExportPatch(record.taskId, { export: next });
          snapshot.export = next;
          snapshot.updatedAt = Date.now();
        }).catch((error) => console.warn("流式 TS 恢复失败：", error));
      } else if (needsReconcile && record.taskId !== deferReconcileTaskId) {
        const previousExport = snapshot.export;
        const previousAudioExport = snapshot.audioExport;
        snapshot.export = await reconcileExportState(previousExport, record.taskId);
        snapshot.audioExport = await reconcileExportState(previousAudioExport, record.taskId);
        // 对账发布的是新快照，Background 按任务级时间戳过滤旧消息。
        snapshot.updatedAt = Date.now();
        try {
          await persistHlsExportPatch(record.taskId, {
            export: snapshot.export,
            audioExport: snapshot.audioExport,
          });
        } catch (error) {
          snapshot.export = previousExport;
          snapshot.audioExport = previousAudioExport;
          console.warn("导出对账结果持久化失败：", error);
        }
      }

      tasks.set(record.taskId, snapshot);

      const data = rebuildRuntimeData(record, segments);

      if (data) {
        runtimes.set(record.taskId, {
          taskId: record.taskId,
          variantUri: data.variantUri,
          playlistUrl: data.playlistUrl,
          plan: data.plan,
          init: data.init,
          results: data.results,
          audioUrl: data.audioUrl,
          audioPlan: data.audioPlan,
          audioRendition: data.audioRendition,
          audioInit: data.audioInit,
          audioResults: data.audioResults,
          pending: [],
          draining: null,
          // 重启后不自动续传：可续传的任务停在「已暂停」，等待用户操作
          state: status === "completed" ? "idle" : "paused",
          gen: 0,
          controller: null,
          active: null,
          commits: new Set(),
          // 恢复自 IndexedDB：任务记录已存在，无需再次初始化存储
          initialized: true,
        });
      }

      // 上报给 Background（SC 重建后即由其广播给 Popup）
      broadcast(snapshot);
    }
  })().finally(() => {
    restoring = null;
  });

  restoring = run;

  return run;
}

/**
 * 暂停：先禁止新工作并中断在途请求，再等待已开始的关键写入结束，
 * 最后提交「已暂停」终态，避免恢复后状态回跳或分片摘要缺写。
 */
async function pauseTask(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  const runtime = runtimes.get(taskId);
  const task = tasks.get(taskId);

  if (!runtime || !task) {
    return { ok: false, error: "任务不存在" };
  }

  if (runtime.state === "paused") {
    return { ok: true };
  }

  // running 以外，仅允许首次元数据提交尚未完成的窗口内暂停；
  // 已完成 / 已失败任务的 idle 不应被改写为暂停。
  if (runtime.state !== "running" && runtime.initialized) {
    return { ok: false, error: "当前状态无法暂停" };
  }

  runtime.gen += 1;
  runtime.state = "paused";

  runtime.controller?.abort();
  runtime.controller = null;

  update(taskId, { status: "paused" });

  // 屏障：等待本轮执行与已开始的首次元数据提交结束
  if (runtime.active) {
    await runtime.active.catch(() => {});
  }

  await settleCommits(runtime);

  // 等待期间可能被取消 / 继续：只有仍属于本次暂停才提交终态
  if (
    runtimes.get(taskId) !== runtime ||
    tasks.get(taskId)?.status !== "paused" ||
    stateOf(runtime) !== "paused"
  ) {
    return { ok: true };
  }

  if (runtime.initialized) {
    try {
      await writeSummary(
        runtime,
        videoSummary(runtime),
        audioSummary(runtime),
        "paused"
      );
    } catch (error) {
      console.warn("暂停终态持久化失败：", error);
    }
  }

  return { ok: true };
}

/** 继续：从暂停或失败状态恢复，只处理未完成的分片 */
async function resumeTask(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  const runtime = runtimes.get(taskId);
  const task = tasks.get(taskId);

  if (!runtime || !task) {
    return { ok: false, error: "任务已失效，请重新下载" };
  }

  if (runtime.state === "running") {
    return { ok: false, error: "任务正在下载" };
  }

  if (runtime.state === "canceled") {
    return { ok: false, error: "任务已取消" };
  }

  if (
    task.status !== "paused" &&
    task.status !== "failed"
  ) {
    return { ok: false, error: "当前状态无法继续" };
  }

  // 首次任务元数据可能因存储故障未写入（见 startTask）。重试时先重新
  // 初始化存储，写入失败就不再启动下载，保持可重试的失败态，避免产生
  // 无法归属到任务的分片记录。
  const gen = runtime.gen;

  if (!runtime.initialized) {
    try {
      await trackCommit(runtime, writeInitialSummary(runtime));
    } catch (error) {
      update(taskId, {
        status: "failed",
        error: storageErrorText(error),
      });

      return { ok: false, error: errorText(error) };
    }
  }

  // 初始化写入期间可能被暂停 / 取消：旧轮次不得启动新一轮执行
  if (
    runtimes.get(taskId) !== runtime ||
    tasks.get(taskId) !== task ||
    runtime.gen !== gen
  ) {
    return { ok: false, error: "任务状态已变化，无法继续" };
  }

  update(taskId, { status: "downloading", error: undefined });

  launchExecute(runtime);

  return { ok: true };
}

/**
 * 取消：先禁止新工作并等待已开始的关键写入与落库事务结束，
 * 再清理 IndexedDB，确保取消之后不会有迟到分片写回。
 */
async function cancelTask(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  const task = tasks.get(taskId);

  if (!task) {
    return { ok: false, error: "任务不存在" };
  }

  const runtime = runtimes.get(taskId);

  if (runtime) {
    runtime.gen += 1;
    runtime.state = "canceled";

    runtime.controller?.abort();
    runtime.controller = null;
  }

  // 取消即丢弃已合并产物，避免占用内存
  merged.delete(taskId);
  mergedAudio.delete(taskId);

  update(taskId, {
    status: "canceled",
    error: undefined,
  });

  if (runtime) {
    // 屏障：执行流程结束 → 首次提交结束 → 已开始的落库事务结束
    if (runtime.active) {
      await runtime.active.catch(() => {});
    }

    await settleCommits(runtime);

    // 尚未开始写入的队列直接丢弃，释放内存中的分片 Blob
    runtime.pending.length = 0;

    if (runtime.draining) {
      await runtime.draining.catch(() => {});
    }
  }

  // 取消即清理该任务在 IndexedDB 中的分片与摘要。
  try {
    await deleteTaskData(taskId);
  } catch (error) {
    console.warn("清理分片存储失败：", error);
  }

  if (runtime) {
    runtimes.delete(taskId);
  }

  return { ok: true };
}

/**
 * 合并任务分片：从 IndexedDB 读取已持久化分片，按播放顺序合成一个文件。
 *
 * 每次调用都丢弃已有缓存并重新读取分片——卡片提供「重新合并」，
 * 必须反映当前存储状态（例如分片被删除后合并应失败）。
 * 合并产物（Blob）保留在 Offscreen，供后续导出阶段落盘；
 * 卡片只展示分片数 / 格式 / 大小等摘要。
 */
async function mergeTaskCore(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  const task = tasks.get(taskId);

  if (!task) {
    return { ok: false, error: "任务不存在" };
  }

  if (task.status !== "completed") {
    return {
      ok: false,
      error: "任务尚未下载完成，无法合并",
    };
  }

  update(taskId, {
    merge: { status: "merging", updatedAt: Date.now() },
  });

  // 丢弃缓存产物，确保按当前存储内容重新合并
  merged.delete(taskId);
  mergedAudio.delete(taskId);

  try {
    const result = await mergedProduct(taskId, "video");

    const tsAttempt = tsExportAttempts.get(taskId);
    tsAttempt?.controller.signal.throwIfAborted();
    const merge: HlsMergeState = {
      status: "merged",
      format: result.format,
      remuxed: result.remuxed,
      segmentCount: result.segmentCount,
      bytes: result.bytes,
      updatedAt: Date.now(),
    };
    update(taskId, { merge });
    if (tsAttempt) tsAttempt.merge = merge;
    else await persistHlsExportPatch(taskId, { merge }).catch((error) => {
      console.warn("合并状态持久化失败：", error);
    });

    return { ok: true };
  } catch (error) {
    closeTsExportCancellation(taskId, tsExportAttempts.get(taskId));
    const message = errorText(error);

    update(taskId, {
      merge: {
        status: "failed",
        failureStage: error instanceof TsTransmuxFailure ? "transmux" : undefined,
        error: message,
        updatedAt: Date.now(),
      },
    });

    // 已落库的分片保持原样，可重试。
    await persistHlsExportPatch(taskId, { merge: tasks.get(taskId)?.merge }).catch((error) => {
      console.warn("合并状态持久化失败：", error);
    });

    return { ok: false, error: message };
  }
}

async function mergeTask(taskId: string, requested?: HlsOutputFormat, saveOriginalTs = false): Promise<{
  ok: boolean;
  error?: string;
}> {
  return defaultTaskIoLock.run(taskId, "merge-export", async () => {
    const task = tasks.get(taskId);
    if (!task || task.status !== "completed") return { ok: false, error: "任务尚未下载完成，无法合并" };
    if (task.export?.streamStage) {
      await clearStreamStage(task.export, (state) => setExportState(taskId, "video", state));
      if ((await getTask(taskId))?.export?.streamStage) return { ok: false, error: "请先确认流式保存结果或等待暂存清理" };
    }
    if (saveOriginalTs) {
      if (!canSaveOriginalTs(task)) return { ok: false, error: "任务不符合保存原始 TS 的条件" };
      const stored = await getTask(taskId);
      if (!stored || !canSaveOriginalTs(rebuildTaskSnapshot(stored, await getSegments(taskId)))) {
        return { ok: false, error: "任务不符合保存原始 TS 的条件" };
      }
      if (stored.format !== "ts" || stored.audio || stored.plan?.init || await getSegment(taskId, "init", 0)) {
        return { ok: false, error: "来源不是可保存的原始 TS" };
      }
      requested = "original";
    }
    if ([task.export, task.audioExport].some((state) => state && state.status !== "failed")) {
      return { ok: false, error: "任务已有保存记录，请先确认保存结果" };
    }
    if (requested !== undefined) {
      if (requested !== "original" && requested !== "mp4") return { ok: false, error: "不支持的输出格式" };
      const changed = requested !== (task.outputFormat ?? "original");
      if (changed && (hasNativeSaveAttempt(task.export) || hasNativeSaveAttempt(task.audioExport))) {
        return { ok: false, error: "保存已发起，不能更改输出格式" };
      }
      try {
        const patch = { outputFormat: requested, ...(changed ? { merge: undefined, export: undefined, audioExport: undefined } : {}) };
        await persistHlsExportPatch(taskId, patch);
        update(taskId, patch);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    }
    // fMP4 原格式导出不再整批读 IDB，直接走暂存流式写入（单轨）或增量复用（双 fMP4 轨）。
    const latest = tasks.get(taskId);
    const streamFormat = await hlsStreamFormat(taskId, latest);
    if (streamFormat && latest?.merge?.status !== "merging") {
      return streamOriginalTsCore(taskId, "hls", streamFormat);
    }
    return runTsExportAttempt(taskId, "hls", tasks.get(taskId)?.outputFormat === "mp4", async () => {
      const result = await mergeTaskCore(taskId);
      return result.ok ? exportTaskCore(taskId) : result;
    });
  });
}

async function persistHlsExportPatch(taskId: string, patch: Partial<HlsStorageTask>): Promise<void> {
  const record = await getTask(taskId);
  if (!record) throw new Error("任务数据不存在，无法保存");
  await putTask({ ...record, ...patch, updatedAt: Date.now() });
}

/** 更新某个轨道的导出状态（视频用 export，音轨用 audioExport） */
async function setExportState(
  taskId: string,
  kind: HlsExportKind,
  state: HlsExportState,
  publishOnWriteFailure = false
): Promise<void> {
  const merge = tsExportAttempts.get(taskId)?.merge;
  const patch = { ...(merge ? { merge } : {}), ...(kind === "audio" ? { audioExport: state } : { export: state }) };
  try {
    await persistHlsExportPatch(taskId, patch);
  } catch (error) {
    if (publishOnWriteFailure) update(taskId, patch);
    throw error;
  }
  update(taskId, patch);
}

class TsTransmuxFailure extends Error {}

type TsExportEngine = "hls" | "live";
interface TsExportAttempt {
  id: string;
  engine: TsExportEngine;
  controller: AbortController;
  cancellable: boolean;
  mode?: "stream";
  // 暂存此次合并摘要，到保存边界才与导出状态一起落库。
  merge?: HlsMergeState;
}
const tsExportAttempts = new Map<string, TsExportAttempt>();

function publishTsExportAttempt(taskId: string, engine: TsExportEngine, attempt?: TsExportAttempt) {
  const updateTask = engine === "hls" ? update : updateLive;
  const patch = {
    tsExportAttempt: attempt && { id: attempt.id, cancellable: attempt.cancellable, ...(attempt.mode ? { mode: attempt.mode } : {}) },
  };
  updateTask(taskId, patch);
}

/** 由持有 merge-export 锁的入口调用，直到取消收尾完成才释放锁。 */
async function runTsExportAttempt(
  taskId: string,
  engine: TsExportEngine,
  needed: boolean,
  run: () => Promise<{ ok: boolean; error?: string }>,
) {
  if (!needed) return run();
  const previousMerge = (engine === "hls" ? tasks : liveTasks).get(taskId)?.merge;
  const attempt: TsExportAttempt = { id: crypto.randomUUID(), engine, controller: new AbortController(), cancellable: true };
  tsExportAttempts.set(taskId, attempt);
  publishTsExportAttempt(taskId, engine, attempt);
  try {
    const result = await run();
    attempt.controller.signal.throwIfAborted();
    return result;
  } catch (error) {
    if (!attempt.controller.signal.aborted) return { ok: false, error: errorText(error) };
    (engine === "hls" ? merged : liveMerged).delete(taskId);
    const updateTask = engine === "hls" ? update : updateLive;
    const patch = { merge: previousMerge, tsExportAttempt: undefined };
    updateTask(taskId, patch);
    return { ok: true };
  } finally {
    tsExportAttempts.delete(taskId);
    if (!attempt.controller.signal.aborted) publishTsExportAttempt(taskId, engine);
  }
}

function cancelTsExport(taskId: string, attemptId: string, engine: TsExportEngine) {
  const attempt = tsExportAttempts.get(taskId);
  if (!attempt || attempt.id !== attemptId || attempt.engine !== engine || !attempt.cancellable) {
    return { ok: false, error: "本次尝试已不可取消" };
  }
  attempt.cancellable = false;
  attempt.controller.abort();
  publishTsExportAttempt(taskId, engine, attempt);
  return { ok: true };
}

function closeTsExportCancellation(taskId: string, attempt?: TsExportAttempt) {
  if (!attempt) return;
  attempt.controller.signal.throwIfAborted();
  if (!attempt.cancellable) return;
  attempt.cancellable = false;
  publishTsExportAttempt(taskId, attempt.engine, attempt);
}

// READY/预算请求都是只读消息，不能中止浏览器端回包；取消只结束本次等待。
async function waitForTsExportReply<T>(reply: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort!: () => void;
  const abort = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([reply, abort]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function convertTsProduct(taskId: string, parts: AsyncIterable<Blob>): Promise<HlsMergeResult> {
  const attempt = tsExportAttempts.get(taskId);
  if (!attempt) throw new Error("缺少 TS 转封装尝试");
  const signal = attempt.controller.signal;
  let segmentCount = 0;
  let inputFailure: { error: unknown } | undefined;
  async function* countParts() {
    try {
      for await (const part of parts) {
        segmentCount++;
        yield part;
      }
    } catch (error) {
      inputFailure = { error };
      throw error;
    }
  }
  let blob: Blob;
  try {
    signal.throwIfAborted();
    await waitForTsExportReply(ensureDocumentToken(), signal);
    signal.throwIfAborted();
    if (!offscreenDocumentId) throw new Error("无法读取 TS 导出预算：未取得 Offscreen 文档令牌");
    let response: { ok?: boolean; budget?: unknown; error?: unknown } | undefined;
    try {
      response = await waitForTsExportReply(chrome.runtime.sendMessage({ type: "GET_TS_EXPORT_BUDGET", documentId: offscreenDocumentId }), signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`无法读取 TS 导出预算：${errorText(error)}`, { cause: error });
    }
    signal.throwIfAborted();
    if (response?.ok !== true) {
      throw new Error(`无法读取 TS 导出预算：${typeof response?.error === "string" ? response.error : "未收到有效响应"}`);
    }
    blob = await transmuxTsToMp4(countParts(), { ...tsExportBudget(response.budget), signal });
    signal.throwIfAborted();
  } catch (error) {
    // 分片读取或来源校验失败不是转封装器失败。
    if (inputFailure) throw inputFailure.error;
    throw new TsTransmuxFailure(errorText(error), { cause: error });
  }
  return { taskId, blob, bytes: blob.size, segmentCount, format: "fmp4", mimeType: blob.type, hasInit: true, remuxed: true };
}

async function mergedVideoProduct(taskId: string): Promise<HlsMergeResult> {
  if (tasks.get(taskId)?.outputFormat !== "mp4") return mergeTaskProduct(taskId);
  const stored = await getTask(taskId);
  if (!stored) throw new Error("找不到任务分片");
  return convertTsProduct(taskId, readVodTsParts(taskId, stored));
}

async function mergedProduct(
  taskId: string,
  kind: HlsExportKind
): Promise<HlsMergeResult> {
  const cache = kind === "audio" ? mergedAudio : merged;
  const cached = cache.get(taskId);

  if (cached) return cached;

  const product =
    kind === "audio"
      ? await mergeTaskSegments(taskId, "audio")
      : await mergedVideoProduct(taskId);

  tsExportAttempts.get(taskId)?.controller.signal.throwIfAborted();
  cache.set(taskId, product);

  return product;
}

/**
 * 音轨产物的真实容器：fMP4 直接按声明；TS/fMP4 之外的裸 AAC（ADTS）
 * 在清单里同样没有初始化段，按首字节同步字识别，避免误命名成 `.audio.ts`。
 */
async function resolveAudioContainer(
  product: HlsMergeResult
): Promise<HlsExportFormat> {
  if (product.format === "fmp4") return "fmp4";
  return (await sniffAudioContainer(product.blob)) === "aac" ? "aac" : "ts";
}

/**
 * 导出单个轨道：校验容器完整性后经 Background 静默保存。
 *
 * chrome.downloads 仅扩展页面可用，因此 Offscreen 先把 Blob 转成
 * blob: URL 交给 Background 下载，下载结束后立即回收该 URL。
 * 产物不在内存时（例如重试保存）会先重新合并。
 *
 * 成功返回 undefined，失败返回错误文本。
 */
async function exportTrack(
  taskId: string,
  task: HlsDownloadTask,
  kind: HlsExportKind
): Promise<string | undefined> {
  let product: HlsMergeResult;
  const previous = kind === "audio" ? task.audioExport : task.export;
  const priorAttempt = {
    filename: previous?.filename,
    startedAt: previous?.startedAt,
    attemptUrl: previous?.attemptUrl,
  };

  const tsAttempt = tsExportAttempts.get(taskId);
  try {
    product = await mergedProduct(taskId, kind);
  } catch (error) {
    closeTsExportCancellation(taskId, tsAttempt);
    const message = errorText(error);

    await setExportState(taskId, kind, {
      status: "failed",
      ...priorAttempt,
      failureStage: error instanceof TsTransmuxFailure && !hasNativeSaveAttempt(previous) ? "transmux" : undefined,
      error: message,
      updatedAt: Date.now(),
    });

    return message;
  }

  // 仅音频任务的产物流在视频轨位置（分片也已按主轨落库），
  // 但容器类型与文件名必须按音轨生成。
  const nameKind: HlsExportKind = task.audioOnly ? "audio" : kind;
  const container: HlsExportFormat =
    nameKind === "audio" ? await resolveAudioContainer(product) : product.format;
  const audioMime = nameKind === "audio"
    ? container === "fmp4"
      ? "audio/mp4"
      : container === "aac"
        ? "audio/aac"
        : undefined
    : undefined;
  // 浏览器会按 MIME 校正扩展名：纯音频 fMP4 必须给 audio/mp4，
  // 裸 AAC 必须给 audio/aac，否则 `.m4a` / `.aac` 会被改回 `.mp4` / `.ts`。
  const exportProduct = audioMime && product.mimeType !== audioMime
    ? { ...product, mimeType: audioMime, blob: product.blob.slice(0, product.bytes, audioMime) }
    : product;
  const filename = buildExportFilename(task.sourceUrl, container, "download", nameKind, task.filenameStem, task.downloadFolder, task.audioOnly === true);
  return saveMergedProduct(taskId, task.tabId, exportProduct, filename, priorAttempt,
    (state, fallback) => setExportState(taskId, kind, state, fallback), tsAttempt, container);
}

const STREAM_INTEGRITY = "TS 包同步与暂存字节数校验通过";
const STREAM_FMP4_INTEGRITY = "MP4 ftyp/styp/moof 容器校验通过";
const streamUrls = new Map<string, string>();

async function streamStageRoot(): Promise<FileSystemDirectoryHandle> {
  const storage = globalThis.navigator?.storage;
  if (typeof storage?.getDirectory !== "function") throw new Error("当前浏览器不支持流式文件暂存");
  return (await storage.getDirectory()).getDirectoryHandle("stream-ts", { create: true });
}

/** 只有持久化终态可以释放 URL 与暂存文件。 */
async function clearStreamStage<T extends { status: HlsExportState["status"]; streamStage?: string }>(
  state: T,
  persist: (state: T) => Promise<void>
) {
  const stage = state.streamStage;
  if (!stage || (state.status !== "saved" && state.status !== "failed")) return;
  const url = streamUrls.get(stage);
  if (url) URL.revokeObjectURL(url);
  streamUrls.delete(stage);
  try {
    await (await streamStageRoot()).removeEntry(stage).catch((error) => {
      if (error?.name !== "NotFoundError") throw error;
    });
    await persist({ ...state, streamStage: undefined, updatedAt: Date.now() });
  } catch (error) {
    console.warn("流式暂存清理失败，将保留引用：", error);
  }
}

async function restoreStreamStage<T extends ReconcilableExportState & { streamStage?: string }>(
  taskId: string,
  state: T,
  persist: (next: T) => Promise<void>
) {
  let next = state;
  if (state.status === "saving" || state.status === "unknown") {
    if (state.attemptUrl) {
      const pending: T = { ...state, status: "unknown" };
      next = await reconcileExportState(pending, taskId) ?? pending;
      if (next.status === "saved") {
        // 暂存后缀决定容器校验结论：.mp4（fMP4 / DASH）不得沿用 TS 结论。
        next = { ...next, integrity: state.streamStage?.endsWith(".mp4") ? STREAM_FMP4_INTEGRITY : STREAM_INTEGRITY };
      }
    } else {
      next = { ...state, status: "failed", error: "上次流式暂存未完成，源分片已保留", updatedAt: Date.now() };
    }
    await persist(next);
  }
  await clearStreamStage(next, persist);
}

/**
 * HLS 任务「保存原格式」应使用的流式格式：
 * - fMP4 无外置音轨 → 单轨 fMP4 直写（阶段 1）
 * - fMP4 + fMP4 音轨 → 增量复用为单文件（阶段 2；浏览器无 OPFS 时退回内存合并）
 * - TS 音轨或其他容器 → undefined，维持分轨保存现状
 */
async function hlsStreamFormat(taskId: string, task: HlsDownloadTask | undefined): Promise<"fmp4" | "remux" | undefined> {
  if (!task || task.sourceFormat !== "fmp4" || (task.outputFormat ?? "original") !== "original") return undefined;
  if (!task.audio) return "fmp4";
  if (typeof globalThis.navigator?.storage?.getDirectory !== "function") return undefined;
  const record = await getTask(taskId);
  return record?.audio?.format === "fmp4" ? "remux" : undefined;
}

async function streamOriginalTsCore(taskId: string, engine: TsExportEngine, format: "ts" | "fmp4" | "remux" = "ts") {
  const setState = engine === "hls" ? setExportState : setLiveExportState;
    const persist = (state: HlsExportState) => setState(taskId, "video", state);
    const readRecord = engine === "hls" ? getTask : getLiveTask;
    const task = (engine === "hls" ? tasks : liveTasks).get(taskId);
    if (!task || task.status !== (engine === "hls" ? "completed" : "stopped") || liveStopping.has(taskId)) {
      return { ok: false, error: "请先完成下载或停止录制" };
    }
    if (engine === "live" && (task as LiveRecordingTask).volumes?.length) return { ok: false, error: "已分卷任务请逐卷保存" };
    if (format !== "ts" && engine !== "hls") {
      return { ok: false, error: "当前仅支持 HLS fMP4 流式保存" };
    }
    const record = await readRecord(taskId);
    if (!record) return { ok: false, error: "任务数据不存在" };
    if ([record.export, record.audioExport, task.export, task.audioExport].some((state) => state && state.status !== "failed")) {
      return { ok: false, error: "任务已有保存记录，请先确认保存结果" };
    }
    if (record.export?.streamStage) {
      await clearStreamStage(record.export, persist);
      if ((await readRecord(taskId))?.export?.streamStage) return { ok: false, error: "上次流式暂存无法清理" };
    }

    const attempt: TsExportAttempt = { id: crypto.randomUUID(), engine, mode: "stream", controller: new AbortController(), cancellable: true };
    const signal = attempt.controller.signal;
    // 仅音频任务（HLS）的产物按音轨命名与 MIME 落盘；直播录制没有该模式。
    const kind: HlsExportKind =
      engine === "hls" && (task as HlsDownloadTask).audioOnly ? "audio" : "video";
    const stage = `${attempt.id}.${format === "ts" ? "ts" : "mp4"}`;
    const mime = format === "ts" ? "video/mp2t" : kind === "audio" ? "audio/mp4" : "video/mp4";
    const integrity = format === "ts" ? STREAM_INTEGRITY : STREAM_FMP4_INTEGRITY;
    tsExportAttempts.set(taskId, attempt);
    publishTsExportAttempt(taskId, engine, attempt);
    let journal: HlsExportState | undefined;
    let dispatched = false;
    try {
      const tsSource = format === "ts" ? ("video" in record ? await prepareLiveTs(record) : await prepareVodTs(record)) : undefined;
      // 阶段 2：双 fMP4 轨走增量复用（init 全读重组头部，媒体分片逐片改写追加）
      const fmp4Source = format === "remux"
        ? await prepareVodRemux(record as HlsStorageTask)
        : format === "fmp4" ? await prepareVodFmp4(record as HlsStorageTask) : undefined;
      if (fmp4Source && format === "remux") {
        attempt.merge = {
          status: "merged", format: "fmp4", remuxed: true,
          segmentCount: fmp4Source.expectedCount, bytes: fmp4Source.expectedBytes, updatedAt: Date.now(),
        };
      }
      const root = await streamStageRoot();
      signal.throwIfAborted();
      const staging: HlsExportState = {
        status: "saving", streamStage: stage, updatedAt: Date.now(),
        ...(record.export?.failureStage ? { failureStage: record.export.failureStage } : {}),
      };
      await persist(staging);
      journal = staging;
      const file = fmp4Source
        ? await writeStreamFmp4(root, stage, fmp4Source, signal)
        : await writeStreamTs(root, stage, tsSource!, signal);
      signal.throwIfAborted();
      // OPFS File 的默认 MIME 可能是 text/plain；用 Blob 切片指定容器 MIME，不读取媒体字节。
      const url = URL.createObjectURL(file.slice(0, file.size, mime));
      streamUrls.set(stage, url);
      const filename = buildExportFilename(task.sourceUrl, format === "ts" ? "ts" : "fmp4", engine === "hls" ? "download" : "live", kind, task.filenameStem, task.downloadFolder, kind === "audio");
      const startedAt = Date.now();
      const intent: HlsExportState = { ...staging, failureStage: undefined, filename, startedAt, attemptUrl: url, bytes: file.size, updatedAt: startedAt };
      await persist(intent);
      journal = intent;
      closeTsExportCancellation(taskId, attempt);
      signal.throwIfAborted();
      dispatched = true;
      const response = (await chrome.runtime.sendMessage({ type: "EXPORT_MERGED_BLOB", taskId, tabId: task.tabId, url, filename })) as ExportSaveResponse | undefined;
      const outcome = resolveSaveOutcome(response);
      journal = { ...intent, ...outcome, ...(outcome.status === "saved" ? { integrity } : {}), updatedAt: Date.now() };
      await persist(journal);
      await clearStreamStage(journal, persist);
      return outcome.status === "saved" ? { ok: true } : { ok: false, error: outcome.error };
    } catch (error) {
      const message = signal.aborted ? "已取消流式保存，源分片已保留" : (error as Error)?.name === "QuotaExceededError"
        ? "流式暂存空间不足，源分片已保留" : errorText(error);
      if (journal) {
        const next: HlsExportState = dispatched
          ? { ...journal, status: "unknown", error: "原生保存结果待确认", updatedAt: Date.now() }
          : { status: "failed", streamStage: stage, failureStage: record.export?.failureStage, error: message, updatedAt: Date.now() };
        try {
          await persist(next);
          await clearStreamStage(next, persist);
        } catch (writeError) {
          const updateTask = engine === "hls" ? update : updateLive;
          updateTask(taskId, { export: { ...journal, status: "unknown", error: dispatched ? "原生保存结果待确认" : "暂存状态待确认" } });
          console.warn("流式保存暂存状态持久化失败：", writeError);
        }
      }
      return signal.aborted ? { ok: true } : { ok: false, error: dispatched ? "原生保存结果待确认" : message };
    } finally {
      tsExportAttempts.delete(taskId);
      publishTsExportAttempt(taskId, engine);
    }
}

/**
 * 外部入口：流式保存与删除等任务级操作互斥。
 * mergeTask / exportTask 已持有同一把锁，必须直接调用 Core，避免重入被拒绝。
 */
async function streamOriginalTs(taskId: string, engine: TsExportEngine, format: "ts" | "fmp4" | "remux" = "ts") {
  return defaultTaskIoLock.run(taskId, "merge-export", () => streamOriginalTsCore(taskId, engine, format));
}

/** 共用写入边界：保存意图先落库，派发后写入失败则保留对账所需信息。 */
async function saveMergedProduct(
  taskId: string,
  tabId: number,
  product: HlsMergeResult,
  filename: string,
  priorAttempt: Pick<HlsExportState, "filename" | "startedAt" | "attemptUrl">,
  persist: (state: HlsExportState, publishOnWriteFailure?: boolean) => Promise<void>,
  tsAttempt?: TsExportAttempt,
  /** 实际容器：音轨按嗅探结果校验，缺省沿用合并产物声明 */
  format: HlsExportFormat = product.format,
): Promise<string | undefined> {
  let attempt: (typeof priorAttempt & ExportReceipt) | undefined;
  try {
    const integrity = await verifyMergedBlob(product.blob, format);
    tsAttempt?.controller.signal.throwIfAborted();
    const objectUrl = URL.createObjectURL(product.blob);
    let outcome: ReturnType<typeof resolveSaveOutcome>;

    try {
      const startedAt = Date.now();
      const intent = { filename, startedAt, attemptUrl: objectUrl };
      closeTsExportCancellation(taskId, tsAttempt);
      await persist({ ...intent, status: "saving", updatedAt: startedAt });
      attempt = intent;

      const response = (await chrome.runtime.sendMessage({
        type: "EXPORT_MERGED_BLOB",
        taskId,
        tabId,
        url: objectUrl,
        filename,
      })) as ExportSaveResponse | undefined;
      outcome = resolveSaveOutcome(response);
      if (outcome.chromeDownloadId !== undefined) attempt.chromeDownloadId = outcome.chromeDownloadId;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }

    await persist({
      ...attempt,
      ...outcome,
      ...(outcome.status === "saved" ? { bytes: product.bytes, integrity } : {}),
      updatedAt: Date.now(),
    });
    return outcome.error;
  } catch (error) {
    closeTsExportCancellation(taskId, tsAttempt);
    const message = errorText(error);
    // 保存意图写入失败未派发；派发后只能先回到待确认。兜底写也失败时，
    // 内存仍保留可信 ID，而已持久化的 saving 意图供下次恢复。
    await persist({
      ...(attempt ?? priorAttempt),
      status: attempt ? "unknown" : "failed",
      error: message,
      updatedAt: Date.now(),
    }, true).catch((writeError) => console.warn("导出状态持久化失败：", writeError));
    return message;
  }
}

function blockedExportError(...states: (ReconcilableExportState | undefined)[]): string | undefined {
  if (states.some((state) => state?.status === "unknown")) return "请先确认保存结果";
  if (states.some((state) => state?.status === "saving")) return "正在保存，请稍候";
}

async function confirmExportTrack<T extends ReconcilableExportState>(
  taskId: string,
  state: T | undefined,
  persist: (next: T) => Promise<void>
): Promise<void> {
  if (state?.status !== "unknown") return;
  const reconciled = await reconcileExportState(state, taskId);
  if (reconciled && reconciled !== state) await persist(reconciled);
}

/**
 * 导出任务的合并产物：视频轨必导；存在独立音轨时，未与视频复用
 * （即非 fMP4 源）则单独导出为音频文件。
 */
async function exportTaskCore(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  const task = tasks.get(taskId);

  if (!task) {
    return { ok: false, error: "任务不存在" };
  }

  if (task.status !== "completed") return { ok: false, error: "任务尚未下载完成" };
  const blocked = blockedExportError(task.export, task.audioExport);
  if (blocked) return { ok: false, error: blocked };
  const errors: string[] = [];
  const save = (kind: HlsExportKind) =>
    (kind === "video" ? task.export : task.audioExport)?.status === "saved"
      ? undefined : exportTrack(taskId, task, kind);

  const videoError = await save("video");
  if (videoError) errors.push(videoError);

  // 音视频已复用为单个 MP4 时，音轨不再单独导出
  const remuxed = (merged.get(taskId)?.remuxed ?? task.merge?.remuxed) === true;

  if (task.audio && !remuxed) {
    const audioError = await save("audio");
    if (audioError) errors.push(audioError);
  }

  return errors.length > 0
    ? { ok: false, error: errors.join("；") }
    : { ok: true };
}

async function exportTask(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  return defaultTaskIoLock.run(taskId, "merge-export", async () => {
    const task = tasks.get(taskId);
    if (task?.export?.streamStage) {
      await clearStreamStage(task.export, (state) => setExportState(taskId, "video", state));
      if ((await getTask(taskId))?.export?.streamStage) return { ok: false, error: "请先确认流式保存结果或等待暂存清理" };
    }
    // 重试保存同样走流式路径，避免 fMP4 重新整批物化到内存（单轨直写，双轨增量复用）。
    const retryStreamFormat = task && task.status === "completed" && task.export?.status !== "saved"
      ? await hlsStreamFormat(taskId, task) : undefined;
    if (retryStreamFormat) {
      return streamOriginalTsCore(taskId, "hls", retryStreamFormat);
    }
    return runTsExportAttempt(taskId, "hls", task?.status === "completed" && task.outputFormat === "mp4" &&
      task.export?.status !== "saved" && !blockedExportError(task.export, task.audioExport) && !merged.has(taskId),
      () => exportTaskCore(taskId));
  });
}

async function confirmTaskExports(taskId: string, engine: "hls" | "hls-live" | "dash") {
  return defaultTaskIoLock.run(taskId, "merge-export", async () => {
    if (engine === "dash") {
      const runtime = ensureDashRuntimeForIo(taskId);
      if (!runtime) return { ok: false, error: "任务不存在" };
      if (runtime.task.export?.streamStage) {
        await restoreStreamStage(taskId, runtime.task.export, (state) => setDashExportState(runtime, state));
      } else {
        await confirmExportTrack(taskId, runtime.task.export, (state) => setDashExportState(runtime, state));
      }
    } else {
      const task = (engine === "hls" ? tasks : liveTasks).get(taskId);
      if (!task) return { ok: false, error: "任务不存在" };
      const persist = engine === "hls" ? setExportState : setLiveExportState;
      if (task.export?.streamStage) {
        await restoreStreamStage(taskId, task.export, (state) => persist(taskId, "video", state));
      } else {
        await confirmExportTrack(taskId, task.export, (state) => persist(taskId, "video", state));
      }
      await confirmExportTrack(taskId, task.audioExport, (state) => persist(taskId, "audio", state));
    }
    return { ok: true };
  });
}

/** 可对账的导出状态：HLS / DASH / Live 共用 */
interface ReconcilableExportState extends ExportReceipt {
  status: "saving" | "saved" | "failed" | "unknown";
  filename?: string;
  attemptUrl?: string;
  error?: string;
  startedAt?: number;
  updatedAt: number;
}

/**
 * 对账「保存结果待确认」的导出状态。
 *
 * 只查询原生下载记录，不发起新的保存：
 * - 已保存：直接转成 saved；
 * - 仍在下载：保持 unknown，等待下次确认；
 * - 确认被中断：转成 failed，允许用户显式重试；
 * - 查不到或无法唯一匹配新记录：保持 unknown；仅旧记录沿用原有规则。
 */
async function reconcileExportState<T extends ReconcilableExportState>(
  state: T | undefined,
  taskId: string
): Promise<T | undefined> {
  if (!state || state.status !== "unknown") return state;
  const chromeDownloadId = state.chromeDownloadId;
  if (!state.filename && state.attemptUrl === undefined && !isChromeDownloadId(chromeDownloadId)) return state;

  try {
    const message: ReconcileMergedExportMessage = {
      type: "RECONCILE_MERGED_EXPORT",
      taskId,
      filename: state.filename ?? "",
      startedAt: state.startedAt ?? state.updatedAt,
      ...(isChromeDownloadId(chromeDownloadId) ? { chromeDownloadId } : {}),
      ...(state.attemptUrl !== undefined ? { attemptUrl: state.attemptUrl } : {}),
    };
    const response = (await chrome.runtime.sendMessage(message)) as ReconcileMergedExportResponse | undefined;
    const matchedId = response?.chromeDownloadId;
    const trustedId = isChromeDownloadId(matchedId) && (isChromeDownloadId(chromeDownloadId)
      ? matchedId === chromeDownloadId
      : state.attemptUrl !== undefined);
    // 新记录不能采用没有附带可信 ID 的结果（例如旧版的按名匹配）。
    if (state.attemptUrl !== undefined && !trustedId) return state;
    const receipt = trustedId ? { chromeDownloadId: matchedId } : {};

    if (response?.status === "saved") {
      const actualFilename = trustedId ? downloadBasename(response.actualFilename) : undefined;
      return {
        ...state,
        ...receipt,
        status: "saved",
        ...(actualFilename ? { actualFilename } : {}),
        error: undefined,
        updatedAt: Date.now(),
      } as T;
    }

    if (response?.status === "failed") {
      return {
        ...state,
        ...receipt,
        status: "failed",
        error: response.error ?? "未找到保存记录，可重试保存",
        updatedAt: Date.now(),
      } as T;
    }

    if (response?.status === "pending" && trustedId && matchedId !== chromeDownloadId) {
      return { ...state, ...receipt, updatedAt: Date.now() };
    }
    return state;
  } catch {
    return state;
  }
}

// ---------------------------------------------------------------------------
// V0.3.1-C：DASH 分片下载（视频单轨、音频单轨或双轨）
//
// 与 HLS 的差异：分片列表由 MPD 模板展开（dashPlan），两条轨道各自独立下载，
// 因此用两个进度对象而不是一个 total。下载器本身复用 downloadSegments。
// 任务记录写入独立的 dashTasks 存储，浏览器重启后从 IndexedDB 恢复；
// 进行中的任务停在「已暂停」，需要手动继续。
// ---------------------------------------------------------------------------

interface StartDashTaskMessage {
  type: "OFFSCREEN_START_DASH_TASK";
  taskId: string;
  tabId: number;
  sourceUrl: string;
  filenameStem?: string;
  downloadFolder?: string;
  videoRepresentationId?: string | null;
  audioRepresentationId?: string | null;
  /** 仅音频（原格式）：只规划音频 Representation，没有音轨即报错 */
  audioOnly?: boolean;
  /** MSE 任务：合成清单快照，有了它就不再请求 sourceUrl */
  manifestSnapshot?: DashManifest;
  /** MSE 任务：分片防盗链所用的页面来源 */
  pageOrigin?: string;
}

interface DashTrackRuntime {
  kind: "video" | "audio";
  plan: DashTrackPlan;

  /** IndexedDB 中该轨道初始化段的类型 */
  initType: StoredHlsSegmentType;

  /** IndexedDB 中该轨道媒体分片的类型 */
  mediaType: StoredHlsSegmentType;

  /** 按 downloadSegments 下标保存结果（初始化段占 0），续传时作为 previous */
  results: SegmentDownloadResult[];

  completed: number;
  failed: number;
  bytes: number;
  retries: number;

  /** 初始化段是否已就绪（无初始化段的轨道视为就绪） */
  initOk: boolean;
}

interface DashRuntime {
  taskId: string;
  task: DashDownloadTask;
  controller: AbortController;
  state: "running" | "paused" | "canceled" | "failed";

  /** 轮次代号：暂停 / 取消 / 新一轮执行会自增，旧轮次不得再提交状态 */
  gen: number;

  /** 本轮执行流程；退出（暂停 / 取消 / 删除）需等它结束 */
  active: Promise<void> | null;

  video?: DashTrackRuntime;
  audio?: DashTrackRuntime;

  /** 分片落库串行链：保证写序，完成前等待全部写完 */
  writeChain: Promise<void>;

  /** 任务快照落库串行链：退出前需等待已开始的快照写入 */
  snapshotChain: Promise<void>;

  storageError?: string;
}

const dashTasks = new Map<string, DashDownloadTask>();
const dashRuntimes = new Map<string, DashRuntime>();

function broadcastDash(task: DashDownloadTask) {
  sendToBackground({
    type: "DASH_DOWNLOAD_UPDATED",
    task,
  });
}

function trackProgress(
  track: DashTrackRuntime | undefined
): DashTrackProgress {
  return {
    total: track?.plan.segments.length ?? 0,
    completed: track?.completed ?? 0,
    failed: track?.failed ?? 0,
    bytes: track?.bytes ?? 0,
  };
}

/** 重算快照并广播；patch 用于状态与错误信息 */
function publishDash(
  runtime: DashRuntime,
  patch: Partial<DashDownloadTask> = {},
  forcePersist = false
) {
  runtime.task = {
    ...runtime.task,
    ...patch,
    // 冷恢复/重合并尚无运行时分片计划，不能用空进度覆盖已持久化的轨道信息。
    ...(runtime.video || runtime.audio ? {
      video: trackProgress(runtime.video),
      audio: runtime.audio ? trackProgress(runtime.audio) : undefined,
      retries: (runtime.video?.retries ?? 0) + (runtime.audio?.retries ?? 0),
    } : {}),
    updatedAt: Date.now(),
  };

  dashTasks.set(runtime.taskId, runtime.task);
  broadcastDash(runtime.task);
  persistDashSnapshot(runtime.task, forcePersist, runtime);
}

/** MSE 分片地址通常带时效签名：鉴权类失败时提示用户重新播放后再检测。 */
function mseFailureHint(task: DashDownloadTask, status: number | undefined): string {
  if (!task.manifestSnapshot || !isMediaAccessDenied(status)) return "";
  return "；链接可能已过期或需要登录，请重新播放后再次检测";
}

/** 启动一轮 DASH 执行，并登记为退出屏障要等待的在途流程 */
function launchDashExecute(runtime: DashRuntime, recover: boolean): void {
  const gen = ++runtime.gen;
  const run = (async () => {
    try {
      if (!runtime.video && !runtime.audio) await rebuildDashTracks(runtime, gen, recover);
      if (runtime.state !== "running" || runtime.gen !== gen) return;
      await executeDash(runtime, gen);
    } catch (error) {
      if (runtime.state !== "running" || runtime.gen !== gen) return;
      runtime.state = "failed";
      publishDash(runtime, {
        status: "failed",
        error: errorText(error) + mseFailureHint(runtime.task, mediaHttpStatus(error)),
      });
    }
  })();

  runtime.active = run;

  void run.then(
    () => {
      if (runtime.active === run) runtime.active = null;
    },
    () => {
      if (runtime.active === run) runtime.active = null;
    }
  );
}

async function fetchManifestText(
  url: string,
  signal?: AbortSignal
): Promise<{ text: string; finalUrl: string }> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(
    () => controller.abort(),
    PLAYLIST_TIMEOUT_MS
  );

  try {
    const response = await fetch(url, {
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

      throw new MediaHttpError(response.status, `MPD 请求失败：HTTP ${response.status}`);
    }

    return {
      text: await response.text(),
      finalUrl: response.url || url,
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

function createDashTrack(
  kind: "video" | "audio",
  plan: DashTrackPlan,
  initType: StoredHlsSegmentType,
  mediaType: StoredHlsSegmentType
): DashTrackRuntime {
  return {
    kind,
    plan,
    initType,
    mediaType,
    results: [],
    completed: 0,
    failed: 0,
    bytes: 0,
    retries: 0,
    initOk: plan.init === undefined,
  };
}

/**
 * 分片落库：写入成功后才释放 Blob。
 *
 * 写入失败会中断任务——存储写不进去（通常是配额）意味着后续分片同样写不进，
 * 继续下载只会把内存撑爆。
 */
function persistDashSegment(
  runtime: DashRuntime,
  type: StoredHlsSegmentType,
  index: number,
  plan: DashTrackPlan,
  result: SegmentDownloadResult
): void {
  const blob = result.blob;

  // 取消后存储即将被清理，迟到分片不能再落库，否则会留下孤儿分片
  if (!blob || runtime.state === "canceled") return;

  runtime.writeChain = runtime.writeChain
    .then(async () => {
      await saveSegments([
        {
          taskId: runtime.taskId,
          type,
          index,
          uri: result.uri,
          ...(plan.rangeIdentity && result.range ? {
            dashRange: {
              ...plan.rangeIdentity,
              representationId: plan.representationId,
              range: result.range,
            },
          } : {}),
          blob,
          size: result.bytes,
          downloadedAt: Date.now(),
        },
      ]);

      result.blob = undefined;
    })
    .catch((error) => {
      runtime.storageError ??=
        `分片写入失败：${errorText(error)}`;
      runtime.controller.abort();
    });
}

/** 下载一条轨道；返回是否全部分片成功 */
async function runDashTrack(
  runtime: DashRuntime,
  track: DashTrackRuntime,
  gen: number,
  controller: AbortController
): Promise<boolean> {
  const hasInit = track.plan.init !== undefined;

  const specs: DownloadSegmentSpec[] = [
    ...(track.plan.init ? [track.plan.init] : []), ...track.plan.segments,
  ].map((fragment) => track.plan.rangeIdentity
    ? { ...fragment, strictRange: track.plan.rangeIdentity }
    : fragment);

  // 续传：把已有结果作为基线，重算计数（onSegment 只会对未完成分片触发）
  track.completed = 0;
  track.failed = 0;
  track.bytes = 0;
  track.initOk = !hasInit;

  for (let index = 0; index < track.results.length; index++) {
    const previous = track.results[index];

    if (!previous?.ok) continue;

    track.bytes += previous.bytes;

    if (hasInit && index === 0) {
      track.initOk = true;
    } else {
      track.completed += 1;
    }
  }

  const results = await downloadSegments(specs, {
    concurrency: CONCURRENCY,
    maxRetries: MAX_RETRIES,
    signal: AbortSignal.any([runtime.controller.signal, controller.signal]),
    previous: track.results,
    onProgress: (progress: HlsDownloadProgress) => {
      track.retries = progress.retries;
      if (runtime.gen === gen && runtime.state === "running") {
        publishDash(runtime);
      }
    },
    onSegment: (result, index) => {
      track.results[index] = result;

      const isInit = hasInit && index === 0;

      if (result.ok) {
        track.bytes += result.bytes;

        if (isInit) {
          track.initOk = true;
        } else {
          track.completed += 1;
        }
      } else if (result.outcome === "failed") {
        track.failed += 1;
        if (isMediaAccessDenied(result.httpStatus)) controller.abort(segmentFailure(result));
      }

      if (result.ok) {
        const mediaIndex = hasInit ? index - 1 : index;
        persistDashSegment(
          runtime,
          isInit ? track.initType : track.mediaType,
          isInit ? 0 : mediaIndex,
          track.plan,
          result
        );
      }

      if (runtime.gen === gen && runtime.state === "running") {
        publishDash(runtime);
      }
    },
  });

  track.results = results;

  return results.every((result) => result.ok);
}

async function executeDash(runtime: DashRuntime, gen: number): Promise<void> {
  const tracks = [runtime.video, runtime.audio].filter(
    (track): track is DashTrackRuntime => track !== undefined
  );

  const controller = new AbortController();
  const okFlags = await Promise.all(
    tracks.map((track) => runDashTrack(runtime, track, gen, controller))
  );

  await runtime.writeChain;

  // 暂停 / 取消由控制函数改状态，旧轮次也不得再提交终态
  if (runtime.state !== "running" || runtime.gen !== gen) return;

  if (runtime.storageError) {
    runtime.state = "failed";
    publishDash(runtime, {
      status: "failed",
      error: runtime.storageError,
    });
    return;
  }

  const failedTracks = tracks.filter(
    (_track, index) => !okFlags[index]
  );

  if (failedTracks.length > 0) {
    const names = failedTracks
      .map((track) =>
        track.kind === "video" ? "视频轨" : "音频轨"
      )
      .join("、");

    const failedCount = failedTracks.reduce(
      (sum, track) => sum + track.failed,
      0
    );

    const denied = mediaHttpStatus(controller.signal.reason);
    const details = (isMediaAccessDenied(denied) ? errorText(controller.signal.reason) : failedTracks
      .filter((track) => track.plan.rangeIdentity)
      .map((track) => track.results.find((result) => result.outcome === "failed")?.error)
      .filter(Boolean).join("；")) + mseFailureHint(runtime.task, denied);
    runtime.state = "failed";
    publishDash(runtime, {
      status: "failed",
      error: `${names}下载失败（${failedCount} 个分片）${details ? `：${details}` : ""}`,
    });
    return;
  }

  publishDash(runtime, { status: "completed" });

  // 下载完成后自动合并并导出（与 HLS 一致，不让用户多点一次）
  void mergeDashTask(runtime.taskId);
}

async function startDashTask(
  message: StartDashTaskMessage
): Promise<void> {
  const runtime: DashRuntime = {
    taskId: message.taskId,
    task: {
      id: message.taskId,
      tabId: message.tabId,
      sourceUrl: message.sourceUrl,
      filenameStem: message.filenameStem,
      downloadFolder: message.downloadFolder,
      status: "downloading",
      video: { total: 0, completed: 0, failed: 0, bytes: 0 },
      videoRepresentationId: message.videoRepresentationId ?? undefined,
      audioRepresentationId: message.audioRepresentationId ?? undefined,
      ...(message.audioOnly ? { audioOnly: true } : {}),
      ...(message.manifestSnapshot
        ? { manifestSnapshot: message.manifestSnapshot, pageOrigin: message.pageOrigin }
        : {}),
      retries: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    },
    controller: new AbortController(),
    state: "running",
    gen: 0,
    active: null,
    writeChain: Promise.resolve(),
    snapshotChain: Promise.resolve(),
  };

  // 清单解析期间已接纳派发，但仍保留磁盘上的排队记录，供冷启动重新派发。
  dashRuntimes.set(message.taskId, runtime);
  dashTasks.set(message.taskId, runtime.task);
  broadcastDash(runtime.task);
  launchDashExecute(runtime, false);
}

/**
 * 暂停：先禁止新工作并中断在途请求，再等待本轮执行与已开始的分片 / 快照
 * 写入结束，最后确认「已暂停」终态，保证恢复后不回跳到下载中。
 */
async function pauseDashTask(
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  const runtime = dashRuntimes.get(taskId);

  if (!runtime) return { ok: false, error: "任务不存在" };

  if (runtime.state === "paused") return { ok: true };

  if (runtime.state !== "running") {
    return { ok: false, error: "任务不在下载中" };
  }

  runtime.gen += 1;
  runtime.state = "paused";
  runtime.controller.abort();

  publishDash(runtime, { status: "paused" });

  // 屏障：执行流程结束（含在途分片回调）→ 分片写入 → 快照写入
  if (runtime.active) {
    await runtime.active.catch(() => {});
  }

  await runtime.writeChain.catch(() => {});

  if (runtime.state === "paused") {
    publishDash(runtime, { status: "paused" });
  }

  await runtime.snapshotChain.catch(() => {});

  return { ok: true };
}

async function resumeDashTask(
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  const runtime = ensureDashRuntimeForIo(taskId);

  if (!runtime) return { ok: false, error: "任务不存在" };

  if (
    runtime.state !== "paused" && runtime.state !== "failed" &&
    runtime.task.status !== "paused" && runtime.task.status !== "failed"
  ) {
    return { ok: false, error: "当前状态无法继续" };
  }

  runtime.state = "running";
  runtime.controller = new AbortController();
  publishDash(runtime, { status: "downloading", error: undefined });
  launchDashExecute(runtime, true);

  return { ok: true };
}

async function cancelDashTask(
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  const runtime = dashRuntimes.get(taskId);

  if (!runtime) return { ok: false, error: "任务不存在" };

  runtime.gen += 1;
  runtime.state = "canceled";
  runtime.controller.abort();
  publishDash(runtime, { status: "canceled" });

  // 屏障：本轮执行结束 → 在途分片写入 → 已开始的任务快照写入
  if (runtime.active) {
    await runtime.active.catch(() => {});
  }

  await runtime.writeChain.catch(() => {});
  await runtime.snapshotChain.catch(() => {});

  await deleteDashSegments(taskId).catch((error) => {
    console.warn("DASH 分片清理失败：", error);
  });

  // 取消不删除任务记录，显式提交「已取消」终态
  persistDashSnapshot(runtime.task, true, runtime);
  await runtime.snapshotChain.catch(() => {});

  dashRuntimes.delete(taskId);

  return { ok: true };
}

// ---------------------------------------------------------------------------
// V0.3.1-D：DASH 合并与导出
//
// DASH 任务记录已写入 IndexedDB（dashTasks），包含合并所需的各轨分片总数。
// 合并产物缓存在 dashMerged，供「重试保存」复用，避免重复读一遍分片。
// ---------------------------------------------------------------------------

const dashMerged = new Map<string, DashMergeResult>();

/** 记录合并状态并广播 */
function setDashMergeState(
  runtime: DashRuntime,
  merge: DashMergeState
): void {
  publishDash(runtime, { merge });
}

/** 记录保存状态并广播 */
async function setDashExportState(
  runtime: DashRuntime,
  state: DashExportState,
  publishOnWriteFailure = false
): Promise<void> {
  await runtime.snapshotChain;
  const task = { ...runtime.task, export: state, updatedAt: Date.now() };
  const publish = () => {
    runtime.task = task;
    dashTasks.set(runtime.taskId, task);
    broadcastDash(task);
  };
  try {
    await putDashTask(recordFromDashTask(task));
  } catch (error) {
    if (publishOnWriteFailure) publish();
    throw error;
  }
  publish();
}

/**
 * 合并 DASH 任务的分片。
 *
 * 合并成功后由外层入口自动导出（与 HLS 一致）。
 * 产物丢失时的重新合并走 mergeDashTaskCore，不再二次抢锁。
 */
async function mergeDashTaskCore(
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  const runtime = ensureDashRuntimeForIo(taskId);

  if (!runtime) return { ok: false, error: "任务不存在" };

  if (runtime.task.status !== "completed") {
    return { ok: false, error: "任务尚未下载完成，无法合并" };
  }

  const videoCount = runtime.task.video.total;
  const audioCount = runtime.task.audio?.total;

  setDashMergeState(runtime, {
    status: "merging",
    updatedAt: Date.now(),
  });

  // 丢弃缓存产物，确保按当前存储内容重新合并
  dashMerged.delete(taskId);

  try {
    const result = await mergeDashProduct(taskId, videoCount, audioCount);

    dashMerged.set(taskId, result);

    setDashMergeState(runtime, {
      status: "merged",
      format: "fmp4",
      remuxed: result.remuxed,
      segmentCount: result.segmentCount,
      bytes: result.bytes,
      updatedAt: Date.now(),
    });

    return { ok: true };
  } catch (error) {
    const message = errorText(error);

    setDashMergeState(runtime, {
      status: "failed",
      error: message,
      updatedAt: Date.now(),
    });

    return { ok: false, error: message };
  }
}

async function mergeDashTask(
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  return defaultTaskIoLock.run(taskId, "merge-export", async () => {
    const runtime = ensureDashRuntimeForIo(taskId);
    // 单轨 DASH 无需合并：原格式流式保存，避免整批读 IDB。
    if (runtime && runtime.task.status === "completed" && (dashSingleTrack(runtime.task) || dashDualTrack(runtime.task))) {
      return streamDashFmp4Core(taskId);
    }
    const result = await mergeDashTaskCore(taskId);
    if (!result.ok) {
      return result;
    }
    const exportResult = await exportDashTaskCore(taskId);
    if (!exportResult.ok) {
      return exportResult;
    }
    return { ok: true };
  });
}

/**
 * 把合并产物保存到下载目录。
 *
 * 产物不在缓存时先重新合并（「重试保存」场景）。落盘仍走
 * Background 的 `chrome.downloads`：Offscreen 只负责把 Blob 变成
 * blob: URL，下载结束后立即回收。
 */
async function exportDashTaskCore(
  taskId: string,
  allowStream = true
): Promise<{
  ok: boolean;
  error?: string;
}> {
  const runtime = ensureDashRuntimeForIo(taskId);

  if (!runtime) return { ok: false, error: "任务不存在" };

  const previous = runtime.task.export;
  if (previous?.status === "saved") return { ok: true };
  const blocked = blockedExportError(previous);
  if (blocked) return { ok: false, error: blocked };

  if (previous?.streamStage) {
    await clearStreamStage(previous, (state) => setDashExportState(runtime, state));
    if (runtime.task.export?.streamStage) return { ok: false, error: "请先确认流式保存结果或等待暂存清理" };
  }

  // DASH 单轨不需要 remux，直接把 init + 分片流式写入 OPFS。
  if (allowStream && (dashSingleTrack(runtime.task) || dashDualTrack(runtime.task))) return streamDashFmp4Core(taskId);

  let product = dashMerged.get(taskId);

  if (!product) {
    const merged = await mergeDashTaskCore(taskId);

    if (!merged.ok) return merged;

    product = dashMerged.get(taskId);

    if (!product) {
      return { ok: false, error: "合并产物丢失，请重新合并" };
    }
  }

  const filename = buildExportFilename(
    runtime.task.sourceUrl,
    product.format,
    "download",
    product.kind,
    runtime.task.filenameStem,
    runtime.task.downloadFolder,
    // DASH 只有音轨产物时才走仅音频后缀；双轨复用产物是视频轨 `.mp4`。
    product.kind === "audio"
  );

  const error = await saveMergedProduct(taskId, runtime.task.tabId, product, filename,
    { filename: previous?.filename, startedAt: previous?.startedAt, attemptUrl: previous?.attemptUrl },
    (state, fallback) => setDashExportState(runtime, state, fallback));
  return error === undefined ? { ok: true } : { ok: false, error };
}

async function exportDashTask(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  return defaultTaskIoLock.run(taskId, "merge-export", async () =>
    exportDashTaskCore(taskId)
  );
}

/** 纯视频或纯音频的 DASH 任务。 */
function dashSingleTrack(task: DashDownloadTask): boolean {
  const videoOnly = task.video.total > 0 && (!task.audio || task.audio.total === 0);
  const audioOnly = task.video.total === 0 && !!task.audio && task.audio.total > 0;
  return videoOnly || audioOnly;
}

/** 视频 + 音频双轨的 DASH 任务（阶段 2 起走增量复用）。 */
function dashDualTrack(task: DashDownloadTask): boolean {
  return task.video.total > 0 && !!task.audio && task.audio.total > 0;
}

/** 由持有 merge-export 锁的入口调用。 */
async function streamDashFmp4Core(taskId: string): Promise<{ ok: boolean; error?: string }> {
  const runtime = ensureDashRuntimeForIo(taskId);
  if (!runtime) return { ok: false, error: "任务不存在" };
  const task = runtime.task;
  if (task.status !== "completed") return { ok: false, error: "任务尚未下载完成" };
  const record = await getDashTask(taskId);
  if (!record) return { ok: false, error: "任务数据不存在" };
  if (record.export && record.export.status !== "failed") {
    return { ok: false, error: "任务已有保存记录，请先确认保存结果" };
  }
  if (record.export?.streamStage) {
    await clearStreamStage(record.export, (state) => setDashExportState(runtime, state));
    if (runtime.task.export?.streamStage) return { ok: false, error: "上次流式暂存无法清理" };
  }

  // 极老浏览器缺少 OPFS 时退回原有内存合并，避免直接无法导出。
  if (typeof globalThis.navigator?.storage?.getDirectory !== "function") {
    const merged = await mergeDashTaskCore(taskId);
    return merged.ok ? exportDashTaskCore(taskId, false) : merged;
  }

  const stage = `${crypto.randomUUID()}.mp4`;
  const signal = new AbortController().signal;
  const persist = (state: DashExportState) => setDashExportState(runtime, state);
  let journal: DashExportState | undefined;
  let dispatched = false;
  try {
    const dual = dashDualTrack(task);
    const source = dual ? await prepareDashRemux(record) : await prepareDashFmp4(record);
    setDashMergeState(runtime, {
      status: "merged",
      format: "fmp4",
      ...(dual ? { remuxed: true } : {}),
      segmentCount: source.expectedCount,
      bytes: source.expectedBytes,
      updatedAt: Date.now(),
    });
    const root = await streamStageRoot();
    signal.throwIfAborted();
    const staging: DashExportState = { status: "saving", streamStage: stage, updatedAt: Date.now() };
    await persist(staging);
    journal = staging;
    const file = await writeStreamFmp4(root, stage, source, signal);
    signal.throwIfAborted();
    // OPFS File 的默认 MIME 可能是 text/plain；用 Blob 切片指定容器 MIME。
    // Chromium 会按 MIME 校正扩展名，纯音频轨必须给 audio/mp4 才能保住 .m4a。
    const url = URL.createObjectURL(file.slice(0, file.size, record.video.total > 0 ? "video/mp4" : "audio/mp4"));
    streamUrls.set(stage, url);
    const kind = record.video.total > 0 ? "video" : "audio";
    const filename = buildExportFilename(task.sourceUrl, "fmp4", "download", kind, task.filenameStem, task.downloadFolder, kind === "audio");
    const startedAt = Date.now();
    const intent: DashExportState = {
      ...staging, filename, startedAt, attemptUrl: url, bytes: file.size, updatedAt: startedAt,
    };
    await persist(intent);
    journal = intent;
    signal.throwIfAborted();
    dispatched = true;
    const response = (await chrome.runtime.sendMessage({
      type: "EXPORT_MERGED_BLOB", taskId, tabId: task.tabId, url, filename,
    })) as ExportSaveResponse | undefined;
    const outcome = resolveSaveOutcome(response);
    journal = {
      ...intent, ...outcome,
      ...(outcome.status === "saved" ? { integrity: STREAM_FMP4_INTEGRITY } : {}),
      updatedAt: Date.now(),
    };
    await persist(journal);
    await clearStreamStage(journal, persist);
    return outcome.status === "saved" ? { ok: true } : { ok: false, error: outcome.error };
  } catch (error) {
    const message = (error as Error)?.name === "QuotaExceededError"
      ? "流式暂存空间不足，源分片已保留" : errorText(error);
    if (journal) {
      const next: DashExportState = dispatched
        ? { ...journal, status: "unknown", error: "原生保存结果待确认", updatedAt: Date.now() }
        : { status: "failed", streamStage: stage, error: message, updatedAt: Date.now() };
      try {
        await persist(next);
        await clearStreamStage(next, persist);
      } catch (writeError) {
        console.warn("DASH 流式暂存状态持久化失败：", writeError);
      }
    }
    return { ok: false, error: dispatched ? "原生保存结果待确认" : message };
  }
}

// ---------- HLS 直播录制（V0.3.2-C） ----------

interface StartLiveMessage {
  type: "OFFSCREEN_START_LIVE";
  taskId: string;
  tabId: number;
  sourceUrl: string;
  filenameStem?: string;
  downloadFolder?: string;
  variantUri: string | null;
  /** 由 Worker 读取 chrome.storage 后下发（Offscreen 文档无 chrome.storage）。 */
  volumeSettings?: LiveVolumeSettings;
}

/** 一条轨道（主视频轨或独立音轨）的录制运行期状态 */
interface LiveTrackRuntime {
  label: string;
  playlistUrl: string;
  trackKey: string;
  initType: StoredHlsSegmentType;
  mediaType: StoredHlsSegmentType;
  index: HlsLiveSegmentIndex;
  segmentConflict?: boolean;

  /** 点击录制那一刻就看到的、还没下载的分片 */
  pending: HlsLiveSegmentRecord[];

  init?: SegmentDownloadResult;
  initDone: boolean;
  segments: number;
  bytes: number;
}

interface LiveRuntime {
  taskId: string;
  sourceUrl: string;
  variantUri: string | null;
  state: HlsRecordingState;
  controller: AbortController;
  gen: number;
  refreshes: number;
  retries: number;
  video: LiveTrackRuntime;
  audio?: LiveTrackRuntime;
  writes: Set<Promise<void>>;
  stopRequested?: boolean;
  volumes?: StoredLiveVolume[];
  volumeSettings?: LiveVolumeSettings;
}

type LiveStopResult = { ok: boolean; error?: string };
const liveTasks = new Map<string, LiveRecordingTask>();

const liveRuntimes = new Map<string, LiveRuntime>();
const liveStarting = new Map<string, { controller: AbortController; variantUri: string | null }>();
// 失败后保留停止意图，阻止重新开始录制，允许重试提交终态。
const liveStopping = new Map<string, Promise<LiveStopResult> | undefined>();

function trackLiveWrite(runtime: LiveRuntime, write: () => Promise<void>): Promise<void> {
  const pending = write().finally(() => runtime.writes.delete(pending));
  runtime.writes.add(pending);
  return pending;
}

/** 合并产物缓存，供导出与重试保存复用 */
const liveMerged = new Map<string, HlsMergeResult>();
const liveMergedAudio = new Map<string, HlsMergeResult>();

const LIVE_MIN_REFRESH_MS = 500;
const LIVE_MAX_REFRESH_MS = 5_000;
const LIVE_STREAM_MAX_RETRIES = 3;
const LIVE_STREAM_RETRY_BASE_MS = 800;

function broadcastLive(task: LiveRecordingTask): void {
  sendToBackground({
    type: "LIVE_RECORDING_UPDATED",
    task,
  });
}

function updateLive(
  taskId: string,
  patch: Partial<LiveRecordingTask>
): void {
  const task = liveTasks.get(taskId);
  if (!task) return;

  const next: LiveRecordingTask = {
    ...task,
    ...patch,
    updatedAt: Math.max(Date.now(), task.updatedAt + (task.tsExportAttempt || patch.tsExportAttempt ? 1 : 0)),
  };

  liveTasks.set(taskId, next);
  broadcastLive(next);
}

/** 可被停止信号中断的等待 */
function storedLiveTrack(
  track: LiveTrackRuntime
): StoredLiveTrack {
  return {
    label: track.label,
    playlistUrl: track.playlistUrl,
    trackKey: track.trackKey,
    initType: track.initType,
    mediaType: track.mediaType,
    index: serializeHlsLiveSegmentIndex(track.index),
    segmentConflict: track.segmentConflict,
    segments: track.segments,
    bytes: track.bytes,
  };
}

/** 把录制状态机 + B 索引 + 进度写进独立 store */
function liveTaskRecord(
  runtime: LiveRuntime,
  task: LiveRecordingTask,
  recording = runtime.state
): StoredLiveTask {
  return {
    taskId: task.id,
    tabId: task.tabId,
    sourceUrl: task.sourceUrl,
    filenameStem: task.filenameStem,
    downloadFolder: task.downloadFolder,
    playlistUrl: runtime.video.playlistUrl,
    variantUri: runtime.variantUri,
    status: task.status,
    kind: task.kind,
    recording: serializeRecordingState(recording),
    video: storedLiveTrack(runtime.video),
    audio: runtime.audio
      ? storedLiveTrack(runtime.audio)
      : undefined,
    segments: task.segments,
    audioSegments: task.audioSegments,
    bytes: task.bytes,
    lastMediaSequence: task.lastMediaSequence,
    refreshes: task.refreshes,
    retries: task.retries,
    hasAudio: task.hasAudio,
    merge: task.merge,
    outputFormat: task.outputFormat,
    volumes: runtime.volumes ? cloneLiveVolumes(runtime.volumes) : task.volumes,
    volumeSettings: runtime.volumeSettings ?? task.volumeSettings,
    export: task.export,
    audioExport: task.audioExport,
    error: task.error,
    stopReason: task.stopReason,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
  };
}

function persistLiveTask(runtime: LiveRuntime, task = liveTasks.get(runtime.taskId)): Promise<void> {
  if (!task) return Promise.resolve();
  const record = liveTaskRecord(runtime, task);
  return trackLiveWrite(runtime, () => putLiveTask(record));
}

/** 等待一个可被停止信号中断的休眠 */
function liveSleep(
  ms: number,
  signal: AbortSignal
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    const onAbort = () => {
      cleanup();
      resolve();
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };

    signal.addEventListener("abort", onAbort, {
      once: true,
    });
  });
}

function liveRefreshMs(targetDuration?: number): number {
  const seconds =
    targetDuration && targetDuration > 0
      ? targetDuration
      : 2;

  return Math.min(
    LIVE_MAX_REFRESH_MS,
    Math.max(LIVE_MIN_REFRESH_MS, seconds * 1000)
  );
}

/** 直播分片落库：index 是 B 阶段生成的稳定身份键 */
async function persistLiveSegment(
  taskId: string,
  type: StoredHlsSegmentType,
  index: string,
  uri: string,
  result: SegmentDownloadResult,
  keepBlob = false
): Promise<void> {
  if (!result.ok || !result.blob) return;

  await saveSegments([
    {
      taskId,
      type,
      index,
      identityKey: index,
      uri,
      blob: result.blob,
      size: result.bytes,
      downloadedAt: Date.now(),
    },
  ]);

  // 初始化段要留着解析 SAMPLE-AES-CTR 参数，媒体分片写完即释放
  if (!keepBlob) result.blob = undefined;
}

async function downloadLiveInit(
  runtime: LiveRuntime,
  track: LiveTrackRuntime,
  playlist: HlsMediaPlaylist,
  signal: AbortSignal,
  alive: () => boolean
): Promise<void> {
  if (track.initDone) return;

  const initFragment = planHlsFragments(playlist).init;

  if (!initFragment) {
    track.initDone = true;
    return;
  }

  const [result] = await downloadSegments(
    [initFragment],
    {
      concurrency: 1,
      maxRetries: MAX_RETRIES,
      signal,
      }
  );

  if (!alive()) return;

  if (!result.ok) {
    throw segmentFailure(result, `${track.label}初始化段下载失败：`);
  }

  await trackLiveWrite(runtime, async () => {
    await persistLiveSegment(runtime.taskId, track.initType, "init", initFragment.uri, result, true);
    track.init = result;
    track.bytes += result.bytes;
    track.initDone = true;
  });
}

async function loadLiveVolumeInit(
  runtime: LiveRuntime,
  track: LiveTrackRuntime,
  map: NonNullable<HlsLiveSegmentRecord["segment"]["map"]>,
  index: string,
  signal: AbortSignal,
  alive: () => boolean
): Promise<SegmentDownloadResult | undefined> {
  const stored = await getSegment(runtime.taskId, track.initType, index);
  if (!alive()) return;
  if (stored) {
    if (stored.uri !== map.uri || !stored.blob?.size || stored.blob.size !== stored.size) {
      throw new Error(`${track.label}分卷初始化段存储不一致`);
    }
    return { uri: stored.uri, ok: true, bytes: stored.size, blob: stored.blob, retries: 0, outcome: "success" };
  }

  const [result] = await downloadSegments([planHlsMap(map)], { concurrency: 1, maxRetries: MAX_RETRIES, signal });
  if (!alive()) return;
  if (!result.ok) throw segmentFailure(result, `${track.label}初始化段下载失败：`);
  if (!result.blob?.size) throw new Error(`${track.label}初始化段为空`);
  await trackLiveWrite(runtime, async () => {
    await persistLiveSegment(runtime.taskId, track.initType, index, map.uri, result, true);
    track.bytes += result.bytes;
  });
  return result;
}

function liveTrackSpec(
  track: LiveTrackRuntime,
  records: HlsLiveSegmentRecord[]
): TrackSpec {
  return {
    label: track.label,
    playlistUrl: track.playlistUrl,
    plan: {
      segments: records.map((record) => record.fragment),
    },
    initType: track.initType,
    mediaType: track.mediaType,
    previous: [],
    onProgress: () => {},
  };
}

/** 下载本轮新增分片；失败的分片从索引移除，下一轮会重试 */
async function runLiveTrack(
  runtime: LiveRuntime,
  track: LiveTrackRuntime,
  playlist: HlsMediaPlaylist,
  signal: AbortSignal,
  alive: () => boolean
): Promise<{ failed: number }> {
  if (!runtime.volumes) await downloadLiveInit(runtime, track, playlist, signal, alive);

  if (!alive()) return { failed: 0 };

  const { added: refreshed, conflicts } = ingestSnapshot(
    track.index,
    playlist,
    Date.now()
  );
  if (conflicts.length) track.segmentConflict = true;

  // 启动那一刻捕获的分片优先，随后才是本轮新滑入的分片
  const added = [...track.pending, ...refreshed];
  track.pending = [];

  let failed = 0;
  for (let start = 0; start < added.length && alive(); ) {
    const map = added[start].segment.map;
    const initIndex = runtime.volumes ? liveVolumeInitIndex(map) : undefined;
    // 一份快照可以包含多个 MAP；按媒体顺序分组，用各自的 init 解析 CENC。
    let end = start + 1;
    if (runtime.volumes) {
      while (end < added.length && liveVolumeInitIndex(added[end].segment.map) === initIndex) end += 1;
    } else {
      end = added.length;
    }
    const group = added.slice(start, end);
    start = end;
    const init = map && initIndex ? await loadLiveVolumeInit(runtime, track, map, initIndex, signal, alive) : track.init;
    if (!alive()) break;
    failed += await downloadLiveMediaGroup(runtime, track, group, init, initIndex, signal, alive);
  }
  return { failed };
}

async function downloadLiveMediaGroup(
  runtime: LiveRuntime,
  track: LiveTrackRuntime,
  added: HlsLiveSegmentRecord[],
  init: SegmentDownloadResult | undefined,
  initIndex: string | undefined,
  signal: AbortSignal,
  alive: () => boolean
): Promise<number> {
  const cenc = await cencTrackEncryption(liveTrackSpec(track, added), init);
  if (!alive()) return 0;

  const specs = added.map((record) => record.fragment);

  const results = await downloadSegments(
    specs,
    {
      concurrency: CONCURRENCY,
      maxRetries: MAX_RETRIES,
      signal,
      cenc,
    }
  );

  let failed = 0;

  for (let i = 0; i < added.length && !runtime.stopRequested; i += 1) {
    const record = added[i];
    const result = results[i];

    if (result?.ok && result.blob) {
      const key = identityKey(record.identity);
      await trackLiveWrite(runtime, async () => {
        await persistLiveSegment(runtime.taskId, track.mediaType, key, record.uri, result);
        track.segments += 1;
        track.bytes += result.bytes;
        if (runtime.volumes && runtime.volumeSettings) {
          appendLiveVolumeSegment(runtime, record, result.bytes, initIndex);
        }
      });
      if (runtime.volumes) enqueueLiveVolumeSaves(runtime.taskId);
    } else {
      forgetSegment(track.index, record.identity);
      failed += 1;
    }
  }

  const denied = accessDeniedSegment(results);
  if (alive() && denied) throw segmentFailure(denied, `${track.label}分片下载失败：`);
  return failed;
}

/**
 * 抓播放列表并做断流重试。
 *
 * 重试期间任务仍是 recording，retries 递增；超过上限才抛出，
 * 由 runLiveLoop 转为 failed。暂停会中断等待，不留野定时器。
 */
async function fetchLivePlaylist(
  runtime: LiveRuntime,
  url: string,
  alive: () => boolean
): Promise<HlsMediaPlaylist> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= LIVE_STREAM_MAX_RETRIES; attempt += 1) {
    if (!alive()) throw new Error("录制已停止");

    try {
      const text = await fetchPlaylistText(url, runtime.controller.signal);
      if (!alive()) throw new Error("录制已停止");
      const playlist = parseHlsPlaylist(text, url);

      if (playlist.type !== "media") {
        throw new Error("录制目标的播放列表不是 Media Playlist");
      }

      if (runtime.retries > 0) {
        updateLive(runtime.taskId, { error: undefined });
      }

      return playlist;
    } catch (error) {
      // A leading implicit MAP cannot be resolved from a previous response.
      if (!alive() || error instanceof HlsImplicitMapOffsetError || isMediaAccessDenied(mediaHttpStatus(error))) throw error;

      lastError = error;

      if (attempt === LIVE_STREAM_MAX_RETRIES) break;

      runtime.retries += 1;
      updateLive(runtime.taskId, {
        retries: runtime.retries,
        error: `播放列表获取失败，第 ${runtime.retries} 次重试：${errorText(error)}`,
      });

      await liveSleep(
        LIVE_STREAM_RETRY_BASE_MS * 2 ** attempt,
        runtime.controller.signal
      );
    }
  }

  throw lastError;
}

/** 一轮刷新：抓播放列表 → A 状态机 → B 枚举 → 下载 → 上报 */
async function refreshLive(
  runtime: LiveRuntime,
  alive: () => boolean
): Promise<{ stopped: boolean; refreshMs: number }> {
  const playlist = await fetchLivePlaylist(
    runtime,
    runtime.video.playlistUrl,
    alive
  );

  if (!alive()) return { stopped: false, refreshMs: 0 };
  runtime.state = reduceRecordingState(runtime.state, {
    type: "SNAPSHOT",
    snapshot: snapshotOf(playlist),
  });
  runtime.refreshes += 1;

  const signal = runtime.controller.signal;

  const video = await runLiveTrack(
    runtime,
    runtime.video,
    playlist,
    signal,
    alive
  );

  let audioFailed = 0;

  if (runtime.audio) {
    const audioPlaylist = await fetchLivePlaylist(
      runtime,
      runtime.audio.playlistUrl,
      alive
    );

    const audio = await runLiveTrack(
      runtime,
      runtime.audio,
      audioPlaylist,
      signal,
      alive
    );
    audioFailed = audio.failed;
  }

  if (!alive()) return { stopped: false, refreshMs: 0 };
  const stopped = runtime.state.phase === "stopped";

  const progress: Partial<LiveRecordingTask> = {
    status: stopped ? "stopped" : runtime.state.phase === "observing" ? "observing" : "recording",
    kind: runtime.state.kind,
    segments: runtime.video.segments,
    audioSegments: runtime.audio?.segments ?? 0,
    bytes:
      runtime.video.bytes + (runtime.audio?.bytes ?? 0),
    lastMediaSequence: playlist.mediaSequence,
    refreshes: runtime.refreshes,
    retries: runtime.retries,
    stopReason: runtime.state.stopReason,
    ...(runtime.volumes ? { volumes: cloneLiveVolumes(runtime.volumes) } : {}),
    error:
      video.failed + audioFailed > 0
        ? `${video.failed + audioFailed} 个分片下载失败，将在下一轮重试`
        : undefined,
  };

  if (stopped) {
    const task = liveTasks.get(runtime.taskId)!;
    const next = { ...task, ...progress, updatedAt: Date.now() };
    if (runtime.volumes) {
      sealLiveVolumeTail(runtime.volumes);
      next.volumes = cloneLiveVolumes(runtime.volumes);
    }
    next.sourceFormat = liveTaskFromRecord(liveTaskRecord(runtime, task)).sourceFormat;
    await persistLiveTask(runtime, next);
    if (alive()) {
      liveTasks.set(runtime.taskId, next);
      broadcastLive(next);
      enqueueLiveVolumeSaves(runtime.taskId);
    }
  } else {
    updateLive(runtime.taskId, progress);
    await persistLiveTask(runtime);
  }

  return {
    stopped,
    refreshMs: liveRefreshMs(playlist.targetDuration),
  };
}

async function runLiveLoop(runtime: LiveRuntime): Promise<void> {
  const gen = ++runtime.gen;
  const alive = () =>
    runtime.gen === gen &&
    !runtime.controller.signal.aborted;

  try {
    while (alive()) {
      const { stopped, refreshMs } = await refreshLive(
        runtime,
        alive
      );

      if (!alive()) return;
      if (stopped) break;

      await liveSleep(refreshMs, runtime.controller.signal);
    }
  } catch (error) {
    if (!alive()) return;

    const message = errorText(error);
    runtime.state = reduceRecordingState(runtime.state, { type: "ERROR", error: message });
    if (runtime.volumes) sealLiveVolumeTail(runtime.volumes);
    updateLive(runtime.taskId, {
      status: "failed",
      error: message,
      ...(runtime.volumes ? { volumes: cloneLiveVolumes(runtime.volumes) } : {}),
    });
    await persistLiveTask(runtime).catch((persistError) => {
      console.warn("直播失败状态持久化失败：", persistError);
    });
    enqueueLiveVolumeSaves(runtime.taskId);
  } finally {
    // 暂停时保留 runtime（含 B 索引），继续时直接复用；
    // 停止 / 失败才释放内存，状态已写入 IndexedDB。
    if (
      runtime.gen === gen &&
      liveRuntimes.get(runtime.taskId) === runtime &&
      liveTasks.get(runtime.taskId)?.status !== "paused"
    ) {
      liveRuntimes.delete(runtime.taskId);
    }
  }
}

async function startLiveTask(
  message: StartLiveMessage
): Promise<void> {
  const now = Date.now();

  const task: LiveRecordingTask = {
    id: message.taskId,
    tabId: message.tabId,
    sourceUrl: message.sourceUrl,
    filenameStem: message.filenameStem,
    downloadFolder: message.downloadFolder,
    url: message.sourceUrl,
    status: "starting",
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

  const controller = new AbortController();
  liveStarting.set(task.id, { controller, variantUri: message.variantUri ?? null });
  liveTasks.set(task.id, task);
  broadcastLive(task);

  try {
    const { playlistUrl, audio } =
      await resolveMediaPlaylist(
        message.sourceUrl,
        message.variantUri,
        controller.signal
      );

    const playlist = parseHlsPlaylist(
      await fetchPlaylistText(playlistUrl, controller.signal),
      playlistUrl
    );

    if (playlist.type !== "media") {
      throw new Error("录制目标的播放列表不是 Media Playlist");
    }

    if (controller.signal.aborted || liveTasks.get(task.id) !== task) return;
    const snapshot = snapshotOf(playlist);
    const state = reduceRecordingState(
      createRecordingState(),
      { type: "START", snapshot }
    );

    const volumeSettings = normalizeLiveVolumeSettings(message.volumeSettings);
    if (controller.signal.aborted || liveTasks.get(task.id) !== task) return;

    const runtime: LiveRuntime = {
      taskId: task.id,
      sourceUrl: message.sourceUrl,
      variantUri: message.variantUri ?? null,
      state,
      controller,
      writes: new Set(),
      gen: 0,
      refreshes: 0,
      retries: 0,
      volumeSettings,
      ...(volumeSettings.enabled && !audio ? { volumes: [] } : {}),
      video: {
        label: "视频",
        playlistUrl,
        trackKey: "",
        initType: "init",
        mediaType: "media",
        index: createHlsLiveSegmentIndex(""),
        pending: [],
        initDone: false,
        segments: 0,
        bytes: 0,
      },
      ...(audio
        ? {
            audio: {
              label: "音轨",
              playlistUrl: audio.url,
              trackKey: audio.url,
              initType: "audio-init" as const,
              mediaType: "audio" as const,
              index: createHlsLiveSegmentIndex(audio.url),
              pending: [],
              initDone: false,
              segments: 0,
              bytes: 0,
            },
          }
        : {}),
    };

    // 点击录制那一刻窗口里的分片也要录：从首次快照先建索引，
    // 把待下载记录留给第一轮 refresh 一起处理。否则若列表在启动过程中
    // 已经滑走，开头几个分片会被永久跳过。
    runtime.video.pending = ingestSnapshot(
      runtime.video.index,
      playlist,
      Date.now()
    ).added;

    liveStarting.delete(task.id);
    liveRuntimes.set(task.id, runtime);

    if (state.phase === "stopped") {
      const next: LiveRecordingTask = {
        ...task,
        url: playlistUrl,
        status: "stopped",
        kind: state.kind,
        stopReason: state.stopReason,
        hasAudio: Boolean(audio),
        updatedAt: Date.now(),
      };
      try {
        await persistLiveTask(runtime, next);
        if (!controller.signal.aborted) {
          liveTasks.set(task.id, next);
          broadcastLive(next);
        }
      } finally {
        if (!liveStopping.has(task.id)) liveRuntimes.delete(task.id);
      }
      return;
    }

    updateLive(task.id, {
      url: playlistUrl,
      status:
        state.phase === "observing"
          ? "observing"
          : "recording",
      kind: state.kind,
      hasAudio: Boolean(audio),
      lastMediaSequence: playlist.mediaSequence,
      volumeSettings,
      ...(runtime.volumes ? { volumes: cloneLiveVolumes(runtime.volumes) } : {}),
    });

    try {
      await persistLiveTask(runtime);
    } catch (error) {
      if (controller.signal.aborted) return;
      liveRuntimes.delete(task.id);
      updateLive(task.id, {
        status: "failed",
        error: `录制任务初始化失败：${errorText(error)}`,
      });

      return;
    }

    if (!controller.signal.aborted) void runLiveLoop(runtime);
  } catch (error) {
    if (controller.signal.aborted || liveTasks.get(task.id) !== task) return;
    updateLive(task.id, {
      status: "failed",
      error: errorText(error),
    });
  } finally {
    if (!liveStopping.has(task.id) && liveStarting.get(task.id)?.controller === controller) {
      liveStarting.delete(task.id);
    }
  }
}

function pauseLiveTask(taskId: string): {
  ok: boolean;
  error?: string;
} {
  if (liveStopping.has(taskId)) {
    return { ok: false, error: "录制正在停止或等待重试停止" };
  }
  const runtime = liveRuntimes.get(taskId);

  if (!runtime) {
    return { ok: false, error: "任务不存在或已结束" };
  }

  runtime.controller.abort();
  runtime.state = reduceRecordingState(runtime.state, {
    type: "PAUSE",
  });

  updateLive(taskId, {
    status: "paused",
    error: undefined,
  });

  void persistLiveTask(runtime).catch((error) => {
    console.warn("暂停状态持久化失败：", error);
  });

  return { ok: true };
}

function resumeLiveTask(taskId: string): {
  ok: boolean;
  error?: string;
} {
  if (liveStopping.has(taskId)) {
    return { ok: false, error: "录制正在停止或等待重试停止" };
  }
  const runtime = liveRuntimes.get(taskId);

  if (!runtime) {
    return { ok: false, error: "任务不存在，请重新启动录制" };
  }

  if (liveTasks.get(taskId)?.status !== "paused") {
    return { ok: false, error: "当前状态无法继续录制" };
  }

  runtime.state = reduceRecordingState(runtime.state, {
    type: "RESUME",
  });
  runtime.controller = new AbortController();

  updateLive(taskId, {
    status:
      runtime.state.phase === "observing"
        ? "observing"
        : "recording",
    error: undefined,
  });

  void persistLiveTask(runtime).catch((error) => {
    console.warn("继续状态持久化失败：", error);
  });
  void runLiveLoop(runtime);

  return { ok: true };
}

function stopLiveTask(taskId: string): Promise<LiveStopResult> {
  const pending = liveStopping.get(taskId);
  if (pending) return pending;
  liveStopping.set(taskId, undefined);

  const currentRuntime = liveRuntimes.get(taskId);
  if (currentRuntime) {
    currentRuntime.stopRequested = true;
    currentRuntime.gen += 1;
    currentRuntime.controller.abort();
  }
  liveStarting.get(taskId)?.controller.abort();

  const commit = async (): Promise<LiveStopResult> => {
    try {
      if (!liveTasks.has(taskId)) await restoreLiveTasks();
      const task = liveTasks.get(taskId);
      if (!task) {
        liveStopping.delete(taskId);
        return { ok: false, error: "任务不存在" };
      }
      if (task.status === "stopped") {
        liveStopping.delete(taskId);
        return { ok: true };
      }

      const runtime = liveRuntimes.get(taskId);
      // 旧元数据可能失败，但会被新的终态覆盖；分片以实际提交的数据为准。
      if (runtime) await Promise.allSettled(runtime.writes);
      // 退出提交屏障：在途分卷自动保存先收敛，再裁剪封卷。
      const volumeSaves = liveVolumeSaves.get(taskId);
      if (volumeSaves) await volumeSaves;
      const stored = runtime ? undefined : await getLiveTask(taskId);
      const next: LiveRecordingTask = {
        ...task,
        status: "stopped",
        stopReason: "user",
        error: undefined,
        updatedAt: Date.now(),
      };
      const recording: HlsRecordingState = {
        ...(runtime?.state ?? stored?.recording ?? createRecordingState()),
        phase: "stopped",
        stopReason: "user",
        error: undefined,
      };
      if (runtime) {
        next.kind = recording.kind;
        next.lastMediaSequence = recording.last?.mediaSequence ?? task.lastMediaSequence;
        next.refreshes = runtime.refreshes;
        next.retries = runtime.retries;
      }
      const record: StoredLiveTask = runtime
        ? liveTaskRecord(runtime, next, recording)
        : {
            ...stored,
            taskId,
            tabId: next.tabId,
            sourceUrl: next.sourceUrl,
            playlistUrl: stored?.playlistUrl ?? next.url,
            variantUri: liveStarting.get(taskId)?.variantUri ?? stored?.variantUri ?? null,
            status: "stopped",
            kind: next.kind,
            recording,
            video: stored?.video ?? {
              label: "视频",
              playlistUrl: next.url,
              trackKey: "",
              initType: "init",
              mediaType: "media",
              index: serializeHlsLiveSegmentIndex(createHlsLiveSegmentIndex("")),
              segments: 0,
              bytes: 0,
            },
            segments: next.segments,
            audioSegments: next.audioSegments,
            bytes: next.bytes,
            lastMediaSequence: next.lastMediaSequence,
            refreshes: next.refreshes,
            retries: next.retries,
            hasAudio: next.hasAudio,
            stopReason: "user",
            error: undefined,
            startedAt: next.startedAt,
            updatedAt: next.updatedAt,
          };
      // 启动索引/本轮快照可能含未写入的分片。终态索引仅保留已提交的分片。
      const segments = await getSegments(taskId);
      for (const track of [record.video, record.audio]) {
        if (!track) continue;
        const saved = new Map(segments.filter((s) => s.type === track.mediaType && s.blob)
          .map((s) => [s.identityKey ?? s.index, s.size]));
        track.index.records = track.index.records.filter((item) => saved.has(identityKey(item.identity)));
        track.segments = track.index.records.length;
        track.bytes = track.index.records.reduce((sum, item) => sum + saved.get(identityKey(item.identity))!, 0)
          + segments.reduce((sum, s) => sum + (s.type === track.initType && s.blob ? s.size : 0), 0);
      }
      record.segments = next.segments = record.video.segments;
      record.audioSegments = next.audioSegments = record.audio?.segments ?? 0;
      record.bytes = next.bytes = record.video.bytes + (record.audio?.bytes ?? 0);
      if (record.volumes) {
        const videoSaved = new Map(segments.filter((s) => s.type === record.video.mediaType && s.blob)
          .map((s) => [s.identityKey ?? String(s.index), s.size]));
        record.volumes = trimLiveVolumes(record.volumes, record.video.index.records, videoSaved);
        next.volumes = record.volumes;
      }

      await putLiveTask(record);
      liveRuntimes.delete(taskId);
      liveStarting.delete(taskId);
      liveStopping.delete(taskId);
      next.sourceFormat = liveTaskFromRecord(record).sourceFormat;
      liveTasks.set(taskId, next);
      broadcastLive(next);
      enqueueLiveVolumeSaves(taskId);
      return { ok: true };
    } catch (error) {
      const message = `停止状态持久化失败，请重试停止：${errorText(error)}`;
      liveStopping.set(taskId, undefined);
      updateLive(taskId, { error: message });
      return { ok: false, error: message };
    }
  };

  const run = Promise.resolve().then(commit);
  liveStopping.set(taskId, run);
  return run;
}

async function restoreLiveTrack(
  record: StoredLiveTrack,
  taskId: string
): Promise<LiveTrackRuntime> {
  const segments = await getSegments(taskId);
  const storedInit = segments.find(
    (segment) =>
      segment.type === record.initType && segment.index === "init" && segment.blob
  );

  const init: SegmentDownloadResult | undefined =
    storedInit?.blob
      ? {
          uri: storedInit.uri,
          ok: true,
          bytes: storedInit.size,
          retries: 0,
          blob: storedInit.blob,
          outcome: "success",
        }
      : undefined;

  const records = record.index.records.map((item) => {
    const map = storedLiveVolumeMap(item.segment.map);
    return map === item.segment.map ? item : { ...item, segment: { ...item.segment, map } };
  });
  const index = restoreHlsLiveSegmentIndex({ ...record.index, records });
  const saved = new Set(segments.filter((segment) => segment.type === record.mediaType && segment.blob)
    .map((segment) => segment.identityKey ?? segment.index));
  // 启动记录可能先写入索引、尚未下载任何分片。保留索引并补抓未落库项。
  const pending = records.filter((item) => !saved.has(identityKey(item.identity)));

  return {
    label: record.label,
    playlistUrl: record.playlistUrl,
    trackKey: record.trackKey,
    initType: record.initType,
    mediaType: record.mediaType,
    index,
    segmentConflict: record.segmentConflict,
    pending,
    init,
    initDone: Boolean(init),
    segments: record.segments,
    bytes: record.bytes,
  };
}

/** 恢复流程的在途 Promise，避免重复初始化 */
let liveRestoring: Promise<void> | null = null;

/**
 * 从 IndexedDB 恢复直播录制任务。
 *
 * - 终态任务只恢复快照，不复活；
 * - paused 保持暂停等用户继续；
 * - recording / observing / starting 只恢复为可续录的暂停态，等待 Background 准入；
 * - 已落库分片由 B 索引保证不重复下载。
 */
function restoreLiveTasks(deferReconcileTaskId?: string): Promise<void> {
  if (liveRestoring) return liveRestoring;

  const run = (async () => {
    const records = await listLiveTasks();

    for (const record of records) {
      const existing = liveTasks.get(record.taskId);
      const canRestore = () => !liveTasks.has(record.taskId) || (
        liveTasks.get(record.taskId) === existing && existing?.status === "queued" &&
        record.status === "paused" && !liveRuntimes.has(record.taskId)
      );
      if (!canRestore()) continue;

      if (record.status === "queued" || record.status === "stopped" || record.status === "failed" ||
          (record.status === "paused" && !hasLiveRecordingContext(record))) {
        const snapshot = liveTaskFromRecord(record);

        // 上次保存结果未确认：先用原生下载记录对账
        const needsReconcile =
          snapshot.export?.status === "unknown" ||
          snapshot.audioExport?.status === "unknown";

        if (snapshot.export?.streamStage && record.taskId !== deferReconcileTaskId) {
          await restoreStreamStage(record.taskId, snapshot.export, async (next) => {
            await updateStoredLiveTask(record.taskId, { export: next });
            snapshot.export = next;
            snapshot.updatedAt = Date.now();
          }).catch((error) => console.warn("直播流式 TS 恢复失败：", error));
          if (!canRestore()) continue;
        } else if (needsReconcile && record.taskId !== deferReconcileTaskId) {
          const previousExport = snapshot.export;
          const previousAudioExport = snapshot.audioExport;
          snapshot.export = await reconcileExportState(previousExport, record.taskId);
          snapshot.audioExport = await reconcileExportState(previousAudioExport, record.taskId);
          // 对账发布的是新快照，Background 按任务级时间戳过滤旧消息。
          snapshot.updatedAt = Date.now();
          if (!canRestore()) continue;
          try {
            await updateStoredLiveTask(record.taskId, {
              export: snapshot.export,
              audioExport: snapshot.audioExport,
            });
          } catch (error) {
            snapshot.export = previousExport;
            snapshot.audioExport = previousAudioExport;
            console.warn("直播保存对账结果持久化失败：", error);
          }
          if (!canRestore()) continue;
        }

        await restoreLiveVolumeExports(record, snapshot, deferReconcileTaskId, canRestore);
        if (!canRestore()) continue;

        liveTasks.set(record.taskId, snapshot);
        broadcastLive(snapshot);
        enqueueLiveVolumeSaves(record.taskId);
        continue;
      }

      const video = await restoreLiveTrack(
        record.video,
        record.taskId
      );
      const audio = record.audio
        ? await restoreLiveTrack(record.audio, record.taskId)
        : undefined;

      // 读分片期间不覆盖新状态。
      if (!canRestore()) continue;

      const state: HlsRecordingState = {
        ...restoreRecordingState(record.recording),
        phase: "paused",
      };

      const snapshot: LiveRecordingTask = {
        ...liveTaskFromRecord(record),
        status: "paused",
        kind: state.kind,
      };
      await restoreLiveVolumeExports(record, snapshot, deferReconcileTaskId, canRestore);
      if (!canRestore()) continue;

      const runtime: LiveRuntime = {
        taskId: record.taskId,
        sourceUrl: record.sourceUrl,
        variantUri: record.variantUri,
        state,
        controller: new AbortController(),
        writes: new Set(),
        gen: 0,
        refreshes: record.refreshes,
        retries: record.retries,
        video,
        ...(audio ? { audio } : {}),
        ...(record.volumes ? { volumes: cloneLiveVolumes(snapshot.volumes ?? record.volumes) } : {}),
        ...(record.volumeSettings ? { volumeSettings: record.volumeSettings } : {}),
      };

      liveTasks.set(record.taskId, snapshot);
      liveRuntimes.set(record.taskId, runtime);
      enqueueLiveVolumeSaves(record.taskId);
      // 冷恢复不派发，也不覆盖磁盘或上报人为暂停；由 Background 按原状态准入。
      if (record.status === "paused") broadcastLive(snapshot);
    }
  })().finally(() => {
    liveRestoring = null;
  });

  liveRestoring = run;

  return run;
}

// ---------- 直播产物合并与导出（V0.3.2-E） ----------

async function updateStoredLiveTask(
  taskId: string,
  patch: Partial<StoredLiveTask>
): Promise<void> {
  const stored = await getLiveTask(taskId);
  if (!stored) throw new Error("直播任务数据不存在，无法保存");

  await putLiveTask({
    ...stored,
    ...patch,
    updatedAt: Date.now(),
  });
}

// ---------- 直播自动分卷（V0.5.0 阶段 3） ----------

/** 分片落库成功后累计进末卷；强制切卷与阈值封卷都发生在分片边界。 */
function appendLiveVolumeSegment(
  runtime: LiveRuntime,
  record: HlsLiveSegmentRecord,
  bytes: number,
  initIndex: string | undefined
): void {
  const volumes = runtime.volumes!;
  const settings = runtime.volumeSettings!;
  let tail: StoredLiveVolume | undefined = volumes[volumes.length - 1];
  if (tail && !tail.sealReason) {
    const lastKey = tail.segmentKeys[tail.segmentKeys.length - 1];
    const previous = lastKey ? runtime.video.index.byKey.get(lastKey) : undefined;
    const forced = liveVolumeForcedCut(previous, record) ?? (tail.initIndex !== initIndex ? "init" : undefined);
    if (forced) {
      tail.sealReason = forced;
      tail = undefined;
    }
  } else {
    tail = undefined;
  }
  if (!tail) {
    tail = createLiveVolume(volumes.length + 1, initIndex);
    volumes.push(tail);
  }
  tail.segmentKeys.push(identityKey(record.identity));
  tail.bytes += bytes;
  tail.duration += record.segment.duration;
  if (record.segment.gap) tail.gaps += 1;
  const reason = liveVolumeSealReason(tail, settings);
  if (reason) tail.sealReason = reason;
}

/** 每任务一条分卷自动保存串行链：同一时刻至多一次派发，停止提交可整链等待。 */
const liveVolumeSaves = new Map<string, Promise<void>>();

function enqueueLiveVolumeSaves(taskId: string): void {
  const previous = liveVolumeSaves.get(taskId) ?? Promise.resolve();
  const run = previous.then(async () => {
    const volumes = liveRuntimes.get(taskId)?.volumes ?? liveTasks.get(taskId)?.volumes;
    if (!volumes) return;
    for (const volume of cloneLiveVolumes(volumes)) {
      if (!volume.sealReason || volume.export) continue;
      await saveLiveVolume(taskId, volume.ordinal);
    }
  }).catch((error) => {
    console.warn("直播分卷自动保存失败：", error);
  }).finally(() => {
    if (liveVolumeSaves.get(taskId) === run) liveVolumeSaves.delete(taskId);
  });
  liveVolumeSaves.set(taskId, run);
}

async function updateStoredLiveVolumeExport(
  taskId: string,
  ordinal: number,
  state: HlsExportState
): Promise<void> {
  const stored = await getLiveTask(taskId);
  if (!stored?.volumes?.some((item) => item.ordinal === ordinal)) {
    throw new Error("直播分卷数据不存在，无法保存");
  }
  await putLiveTask({
    ...stored,
    volumes: stored.volumes.map((item) => item.ordinal === ordinal ? { ...item, export: state } : item),
    updatedAt: Date.now(),
  });
}

/** 逐卷导出状态落库：录制中走 runtime 全量写（与分片写入串行），终态走 RMW。 */
async function setLiveVolumeExportState(
  taskId: string,
  ordinal: number,
  state: HlsExportState,
  publishOnWriteFailure = false
): Promise<void> {
  const patchVolumes = (volumes: StoredLiveVolume[]) =>
    volumes.map((volume) => volume.ordinal === ordinal ? { ...volume, export: state } : volume);
  const runtime = liveRuntimes.get(taskId);
  try {
    if (runtime?.volumes) {
      runtime.volumes = patchVolumes(runtime.volumes);
      const task = liveTasks.get(taskId);
      if (!task) throw new Error("直播任务数据不存在，无法保存");
      const record = liveTaskRecord(runtime, task);
      await trackLiveWrite(runtime, () => putLiveTask(record));
      updateLive(taskId, { volumes: cloneLiveVolumes(runtime.volumes) });
    } else {
      await updateStoredLiveVolumeExport(taskId, ordinal, state);
      const volumes = liveTasks.get(taskId)?.volumes;
      if (volumes) updateLive(taskId, { volumes: patchVolumes(volumes) });
    }
  } catch (error) {
    if (publishOnWriteFailure) {
      const volumes = runtime?.volumes ?? liveTasks.get(taskId)?.volumes;
      if (volumes) updateLive(taskId, { volumes: patchVolumes(volumes) });
    }
    throw error;
  }
}

/** 单卷流式保存：与任务级「保存原格式」同一套 intent → dispatch → journal 边界。 */
async function saveLiveVolumeCore(
  taskId: string,
  ordinal: number
): Promise<{ ok: boolean; error?: string }> {
  const task = liveTasks.get(taskId);
  if (!task) return { ok: false, error: "任务不存在" };
  if (liveStopping.has(taskId)) return { ok: false, error: "录制正在停止，请稍候" };
  const runtime = liveRuntimes.get(taskId);
  const volume = (runtime?.volumes ?? task.volumes)?.find((item) => item.ordinal === ordinal);
  if (!volume) return { ok: false, error: "分卷不存在" };
  if (!volume.sealReason) return { ok: false, error: "分卷尚未封卷，无法保存" };
  if (volume.export && volume.export.status !== "failed") {
    return { ok: false, error: "分卷已有保存记录，请先确认保存结果" };
  }
  const persist = (state: HlsExportState) => setLiveVolumeExportState(taskId, ordinal, state);
  const currentVolume = () =>
    (liveRuntimes.get(taskId)?.volumes ?? liveTasks.get(taskId)?.volumes)?.find((item) => item.ordinal === ordinal);
  const record = runtime ? liveTaskRecord(runtime, task) : await getLiveTask(taskId);
  if (!record) return { ok: false, error: "任务数据不存在" };
  if (volume.export?.streamStage) {
    await clearStreamStage(volume.export, persist);
    if (currentVolume()?.export?.streamStage) return { ok: false, error: "上次流式暂存无法清理" };
  }

  const format = volume.initIndex ? "fmp4" : "ts";
  const attempt: TsExportAttempt = { id: crypto.randomUUID(), engine: "live", mode: "stream", controller: new AbortController(), cancellable: true };
  const signal = attempt.controller.signal;
  const stage = `${attempt.id}.${format === "ts" ? "ts" : "mp4"}`;
  const mime = format === "ts" ? "video/mp2t" : "video/mp4";
  const integrity = format === "ts" ? STREAM_INTEGRITY : STREAM_FMP4_INTEGRITY;
  tsExportAttempts.set(taskId, attempt);
  publishTsExportAttempt(taskId, "live", attempt);
  let journal: HlsExportState | undefined;
  let dispatched = false;
  try {
    const tsSource = format === "ts" ? await prepareLiveVolumeTs(record, volume) : undefined;
    const fmp4Source = format === "fmp4" ? await prepareLiveVolumeFmp4(record, volume) : undefined;
    const root = await streamStageRoot();
    signal.throwIfAborted();
    const staging: HlsExportState = {
      status: "saving", streamStage: stage, updatedAt: Date.now(),
      ...(volume.export?.failureStage ? { failureStage: volume.export.failureStage } : {}),
    };
    await persist(staging);
    journal = staging;
    const file = fmp4Source
      ? await writeStreamFmp4(root, stage, fmp4Source, signal)
      : await writeStreamTs(root, stage, tsSource!, signal);
    signal.throwIfAborted();
    // OPFS File 的默认 MIME 可能是 text/plain；用 Blob 切片指定容器 MIME，不读取媒体字节。
    const url = URL.createObjectURL(file.slice(0, file.size, mime));
    streamUrls.set(stage, url);
    const filename = liveVolumeFilename(
      buildExportFilename(task.sourceUrl, format, "live", "video", task.filenameStem, task.downloadFolder), ordinal);
    const startedAt = Date.now();
    const intent: HlsExportState = { ...staging, failureStage: undefined, filename, startedAt, attemptUrl: url, bytes: file.size, updatedAt: startedAt };
    await persist(intent);
    journal = intent;
    closeTsExportCancellation(taskId, attempt);
    signal.throwIfAborted();
    dispatched = true;
    const response = (await chrome.runtime.sendMessage({ type: "EXPORT_MERGED_BLOB", taskId, tabId: task.tabId, url, filename })) as ExportSaveResponse | undefined;
    const outcome = resolveSaveOutcome(response);
    journal = { ...intent, ...outcome, ...(outcome.status === "saved" ? { integrity } : {}), updatedAt: Date.now() };
    await persist(journal);
    await clearStreamStage(journal, persist);
    return outcome.status === "saved" ? { ok: true } : { ok: false, error: outcome.error };
  } catch (error) {
    const message = signal.aborted ? "已取消流式保存，源分片已保留" : (error as Error)?.name === "QuotaExceededError"
      ? "流式暂存空间不足，源分片已保留" : errorText(error);
    if (journal) {
      const next: HlsExportState = dispatched
        ? { ...journal, status: "unknown", error: "原生保存结果待确认", updatedAt: Date.now() }
        : { status: "failed", streamStage: stage, failureStage: volume.export?.failureStage, error: message, updatedAt: Date.now() };
      try {
        await persist(next);
        await clearStreamStage(next, persist);
      } catch (writeError) {
        const volumes = liveRuntimes.get(taskId)?.volumes ?? liveTasks.get(taskId)?.volumes;
        if (volumes) updateLive(taskId, {
          volumes: volumes.map((item) => item.ordinal === ordinal
            ? { ...item, export: { ...journal!, status: "unknown" as const, error: dispatched ? "原生保存结果待确认" : "暂存状态待确认" } }
            : item),
        });
        console.warn("分卷流式保存暂存状态持久化失败：", writeError);
      }
    } else if (!signal.aborted) {
      // 来源校验 / 暂存创建失败也要留下可重试的失败回执。
      await persist({ status: "failed", error: message, updatedAt: Date.now() }).catch(() => {});
    }
    return signal.aborted ? { ok: true } : { ok: false, error: dispatched ? "原生保存结果待确认" : message };
  } finally {
    tsExportAttempts.delete(taskId);
    publishTsExportAttempt(taskId, "live");
  }
}

/** 自动保存与手动重试共用入口：与合并 / 删除等任务级操作互斥。 */
async function saveLiveVolume(taskId: string, ordinal: number): Promise<{ ok: boolean; error?: string }> {
  return defaultTaskIoLock.run(taskId, "merge-export", () => saveLiveVolumeCore(taskId, ordinal));
}

async function confirmLiveVolumeExport(taskId: string, ordinal: number): Promise<{ ok: boolean; error?: string }> {
  return defaultTaskIoLock.run(taskId, "merge-export", async () => {
    const volumes = liveRuntimes.get(taskId)?.volumes ?? liveTasks.get(taskId)?.volumes;
    const volume = volumes?.find((item) => item.ordinal === ordinal);
    if (!volume) return { ok: false, error: "分卷不存在" };
    const persist = (state: HlsExportState) => setLiveVolumeExportState(taskId, ordinal, state);
    if (volume.export?.streamStage) {
      await restoreStreamStage(taskId, volume.export, persist);
    } else {
      await confirmExportTrack(taskId, volume.export, persist);
    }
    return { ok: true };
  });
}

/** 恢复时逐卷对账未确认的保存结果；persist 只改对应卷的 export。 */
async function restoreLiveVolumeExports(
  record: StoredLiveTask,
  snapshot: LiveRecordingTask,
  deferReconcileTaskId: string | undefined,
  canRestore: () => boolean
): Promise<void> {
  if (!snapshot.volumes?.length || record.taskId === deferReconcileTaskId) return;
  for (const volume of snapshot.volumes) {
    const state = volume.export;
    if (!state) continue;
    if (state.streamStage) {
      await restoreStreamStage(record.taskId, state, async (next) => {
        await updateStoredLiveVolumeExport(record.taskId, volume.ordinal, next);
        volume.export = next;
        snapshot.updatedAt = Date.now();
      }).catch((error) => console.warn("直播分卷流式恢复失败：", error));
    } else if (state.status === "unknown") {
      const next = await reconcileExportState(state, record.taskId) ?? state;
      if (next !== state) {
        try {
          await updateStoredLiveVolumeExport(record.taskId, volume.ordinal, next);
          volume.export = next;
          snapshot.updatedAt = Date.now();
        } catch (error) {
          console.warn("直播分卷保存对账结果持久化失败：", error);
        }
      }
    }
    if (!canRestore()) return;
  }
}

async function setLiveMergeState(taskId: string, state: HlsMergeState): Promise<void> {
  updateLive(taskId, { merge: state });
  await updateStoredLiveTask(taskId, { merge: state }).catch((error) => {
    console.warn("直播合并状态持久化失败：", error);
  });
}

async function setLiveExportState(
  taskId: string,
  kind: "video" | "audio",
  state: HlsExportState,
  publishOnWriteFailure = false
): Promise<void> {
  const merge = tsExportAttempts.get(taskId)?.merge;
  const patch = { ...(merge ? { merge } : {}), ...(kind === "audio" ? { audioExport: state } : { export: state }) };
  try {
    await updateStoredLiveTask(taskId, patch);
  } catch (error) {
    if (publishOnWriteFailure) updateLive(taskId, patch);
    throw error;
  }
  updateLive(taskId, patch);
}

async function mergeLiveTaskCore(
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  const task = liveTasks.get(taskId);
  const stored = await getLiveTask(taskId);

  if (!task || !stored) {
    return { ok: false, error: "任务不存在" };
  }

  if (task.status !== "stopped") {
    return {
      ok: false,
      error: "录制进行中，请先停止录制再合并",
    };
  }

  const tsAttempt = tsExportAttempts.get(taskId);
  const merging: HlsMergeState = { status: "merging", updatedAt: Date.now() };
  if (tsAttempt) updateLive(taskId, { merge: merging });
  else await setLiveMergeState(taskId, merging);

  liveMerged.delete(taskId);
  liveMergedAudio.delete(taskId);

  try {
    const product = await mergedLiveVideoProduct(taskId, stored);

    tsAttempt?.controller.signal.throwIfAborted();
    liveMerged.set(taskId, product);

    const merge: HlsMergeState = {
      status: "merged",
      format: product.format,
      remuxed: product.remuxed,
      segmentCount: product.segmentCount,
      bytes: product.bytes,
      updatedAt: Date.now(),
    };
    if (tsAttempt) {
      tsAttempt.merge = merge;
      updateLive(taskId, { merge });
    } else await setLiveMergeState(taskId, merge);

    return { ok: true };
  } catch (error) {
    closeTsExportCancellation(taskId, tsAttempt);
    const message = errorText(error);

    await setLiveMergeState(taskId, {
      status: "failed",
      failureStage: error instanceof TsTransmuxFailure ? "transmux" : undefined,
      error: message,
      updatedAt: Date.now(),
    });

    return { ok: false, error: message };
  }
}

async function mergeLiveTask(
  taskId: string,
  requested?: HlsOutputFormat,
  saveOriginalTs = false
): Promise<{ ok: boolean; error?: string }> {
  return defaultTaskIoLock.run(taskId, "merge-export", async () => {
    const task = liveTasks.get(taskId);
    if (!task || task.status !== "stopped") return { ok: false, error: "请先停止录制再保存" };
    if (task.volumes?.length) return { ok: false, error: "已分卷任务请逐卷保存" };
    if (task.export?.streamStage) {
      await clearStreamStage(task.export, (state) => setLiveExportState(taskId, "video", state));
      if ((await getLiveTask(taskId))?.export?.streamStage) return { ok: false, error: "请先确认流式保存结果或等待暂存清理" };
    }
    if (saveOriginalTs) {
      if (!canSaveOriginalTs(task)) return { ok: false, error: "任务不符合保存原始 TS 的条件" };
      const stored = await getLiveTask(taskId);
      if (!stored || !canSaveOriginalTs(liveTaskFromRecord(stored))) {
        return { ok: false, error: "任务不符合保存原始 TS 的条件" };
      }
      const { records } = stored.video.index;
      if (stored.audio || !records.length || records.some(({ segment }) => segment.map) ||
        await getSegment(taskId, stored.video.initType, "init")) {
        return { ok: false, error: "来源不是可保存的原始 TS" };
      }
      requested = "original";
    }
    if ([task.export, task.audioExport].some((state) => state && state.status !== "failed")) {
      return { ok: false, error: "任务已有保存记录，请先确认保存结果" };
    }
    if (requested !== undefined) {
      if (requested !== "original" && requested !== "mp4") return { ok: false, error: "不支持的输出格式" };
      const changed = requested !== (task.outputFormat ?? "original");
      if (changed && (hasNativeSaveAttempt(task.export) || hasNativeSaveAttempt(task.audioExport))) {
        return { ok: false, error: "保存已发起，不能更改输出格式" };
      }
      try {
        const patch = { outputFormat: requested, ...(changed ? { merge: undefined, export: undefined, audioExport: undefined } : {}) };
        await updateStoredLiveTask(taskId, patch);
        updateLive(taskId, patch);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    }
    return runTsExportAttempt(taskId, "live", liveTasks.get(taskId)?.outputFormat === "mp4", async () => {
      const result = await mergeLiveTaskCore(taskId);
      return result.ok ? exportLiveTaskCore(taskId) : result;
    });
  });
}

async function mergedLiveVideoProduct(taskId: string, stored: StoredLiveTask): Promise<HlsMergeResult> {
  return liveTasks.get(taskId)?.outputFormat === "mp4"
    ? convertTsProduct(taskId, readLiveTsParts(taskId, stored.video, stored.audio))
    : mergeLiveProduct(taskId, stored.video, stored.audio);
}

async function liveMergedProduct(
  taskId: string,
  kind: "video" | "audio",
  stored: StoredLiveTask
): Promise<HlsMergeResult> {
  const cache = kind === "audio" ? liveMergedAudio : liveMerged;
  const cached = cache.get(taskId);
  if (cached) return cached;

  const product =
    kind === "audio"
      ? await mergeLiveTrack(taskId, stored.audio as StoredLiveTrack)
      : await mergedLiveVideoProduct(taskId, stored);

  tsExportAttempts.get(taskId)?.controller.signal.throwIfAborted();
  cache.set(taskId, product);

  return product;
}

async function exportLiveTrack(
  taskId: string,
  task: LiveRecordingTask,
  stored: StoredLiveTask,
  kind: "video" | "audio"
): Promise<string | undefined> {
  let product: HlsMergeResult;
  const previous = kind === "audio" ? task.audioExport : task.export;
  const priorAttempt = {
    filename: previous?.filename,
    startedAt: previous?.startedAt,
    attemptUrl: previous?.attemptUrl,
  };

  const tsAttempt = tsExportAttempts.get(taskId);
  try {
    product = await liveMergedProduct(taskId, kind, stored);
  } catch (error) {
    closeTsExportCancellation(taskId, tsAttempt);
    const message = errorText(error);
    await setLiveExportState(taskId, kind, {
      status: "failed",
      ...priorAttempt,
      failureStage: error instanceof TsTransmuxFailure && !hasNativeSaveAttempt(previous) ? "transmux" : undefined,
      error: message,
      updatedAt: Date.now(),
    });
    return message;
  }

  const filename = buildExportFilename(task.sourceUrl, product.format, "download", kind, task.filenameStem, task.downloadFolder);
  return saveMergedProduct(taskId, task.tabId, product, filename, priorAttempt,
    (state, fallback) => setLiveExportState(taskId, kind, state, fallback), tsAttempt);
}

async function exportLiveTaskCore(
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  const task = liveTasks.get(taskId);
  const stored = await getLiveTask(taskId);

  if (!task || !stored) {
    return { ok: false, error: "任务不存在" };
  }

  if (task.status !== "stopped") return { ok: false, error: "请先停止录制再保存" };
  const blocked = blockedExportError(task.export, task.audioExport);
  if (blocked) return { ok: false, error: blocked };
  const errors: string[] = [];
  const save = (kind: HlsExportKind) =>
    (kind === "video" ? task.export : task.audioExport)?.status === "saved"
      ? undefined : exportLiveTrack(taskId, task, stored, kind);
  const videoError = await save("video");
  if (videoError) errors.push(videoError);

  if (stored.audio && (liveMerged.get(taskId)?.remuxed ?? task.merge?.remuxed) !== true) {
    const audioError = await save("audio");
    if (audioError) errors.push(audioError);
  }

  return errors.length
    ? { ok: false, error: errors.join("；") }
    : { ok: true };
}

async function exportLiveTask(
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  return defaultTaskIoLock.run(taskId, "merge-export", async () => {
    const task = liveTasks.get(taskId);
    if (task?.volumes?.length) return { ok: false, error: "已分卷任务请逐卷保存" };
    if (task?.export?.streamStage) {
      await clearStreamStage(task.export, (state) => setLiveExportState(taskId, "video", state));
      if ((await getLiveTask(taskId))?.export?.streamStage) return { ok: false, error: "请先确认流式保存结果或等待暂存清理" };
    }
    return runTsExportAttempt(taskId, "live", task?.status === "stopped" && task.outputFormat === "mp4" &&
      task.export?.status !== "saved" && !blockedExportError(task.export, task.audioExport) && !liveMerged.has(taskId),
      () => exportLiveTaskCore(taskId));
  });
}


const lastDashPersistAt = new Map<string, number>();

function persistDashSnapshot(
  task: DashDownloadTask,
  force = false,
  runtime?: DashRuntime
): void {
  const statusChanged =
    force ||
    task.status === "queued" ||
    task.status === "paused" ||
    task.status === "completed" ||
    task.status === "failed" ||
    task.status === "canceled" ||
    task.merge?.status === "merging" ||
    task.merge?.status === "merged" ||
    task.merge?.status === "failed" ||
    task.export?.status === "saving" ||
    task.export?.status === "saved" ||
    task.export?.status === "unknown" ||
    task.export?.status === "failed";

  const now = Date.now();
  const last = lastDashPersistAt.get(task.id) ?? 0;
  if (!statusChanged && now - last < 1000) return;
  lastDashPersistAt.set(task.id, now);

  const write = putDashTask(recordFromDashTask(task)).catch((error) => {
    console.warn("DASH 任务写入失败：", error);
  });

  if (runtime) {
    runtime.snapshotChain = runtime.snapshotChain.then(() => write);
  }
}

async function fillDashTrackFromStorage(
  taskId: string,
  track: DashTrackRuntime
): Promise<void> {
  const segments = await getSegments(taskId);
  const results: SegmentDownloadResult[] = [];
  const reusable = (stored: StoredHlsSegment, fragment: DashPlannedSegment, index: number) => {
    if (stored.uri !== fragment.uri) return false;
    const identity = track.plan.rangeIdentity;
    if (!identity) return !stored.dashRange;
    const evidence = stored.dashRange;
    const range = fragment.range;
    return !!evidence && !!range && stored.index === index &&
      evidence.representationId === track.plan.representationId &&
      evidence.range?.start === range.start && evidence.range?.end === range.end &&
      evidence.totalLength === identity.totalLength && evidence.strongETag === identity.strongETag &&
      stored.size === range.end - range.start + 1 && stored.blob.size === stored.size;
  };

  if (track.plan.init) {
    const init = track.plan.init;
    const stored = segments.find(
      (segment) => segment.type === track.initType && reusable(segment, init, 0)
    );
    results.push(
      stored
        ? {
            uri: stored.uri,
            range: track.plan.init?.range,
            ok: true,
            bytes: stored.size,
            retries: 0,
            outcome: "success",
          }
        : {
            uri: track.plan.init?.uri ?? "",
            range: track.plan.init?.range,
            ok: false,
            bytes: 0,
            retries: 0,
            outcome: "pending",
          }
    );
  }

  const media = new Map(
    segments
      .filter((segment) => segment.type === track.mediaType)
      .map((segment) => [segment.index, segment])
  );

  track.plan.segments.forEach((fragment, index) => {
    const stored = media.get(index);
    if (stored && reusable(stored, fragment, index)) {
      results.push({
        uri: stored.uri,
        range: fragment.range,
        ok: true,
        bytes: stored.size,
        retries: 0,
        outcome: "success",
      });
    } else {
      results.push({
        uri: fragment.uri,
        range: fragment.range,
        ok: false,
        bytes: 0,
        retries: 0,
        outcome: "pending",
      });
    }
  });

  track.results = results;
}

async function rebuildDashTracks(
  runtime: DashRuntime,
  gen: number,
  recover: boolean
): Promise<void> {
  const task = runtime.task;
  const signal = runtime.controller.signal;
  // MSE 任务没有可请求的 MPD：清单由探测结果合成并随任务持久化，直接复用。
  let manifest: DashManifest;
  if (task.manifestSnapshot) {
    manifest = task.manifestSnapshot;
  } else {
    const { text, finalUrl } = await fetchManifestText(task.sourceUrl, signal);
    if (runtime.state !== "running" || runtime.gen !== gen) return;
    manifest = parseDashManifest(text, finalUrl);
  }

  const plan = buildDashPlan(manifest, task.videoRepresentationId, task.audioRepresentationId, {
    audioOnly: task.audioOnly === true,
  });

  // 两轨都没有进度的占位记录尚未解析清单，不约束轨道结构。
  const hadVideo = task.video.total > 0;
  const hadAudio = task.audio !== undefined;
  if ((hadVideo || hadAudio) &&
      (hadVideo !== Boolean(plan.video) || hadAudio !== Boolean(plan.audio))) {
    throw new Error("MPD 轨道结构已变化，无法继续原任务");
  }

  // 顺序展开：失败/中断后不会再请求下一轨的索引。
  const videoPlan = plan.video && await expandDashTrack(plan.video, signal);
  const audioPlan = plan.audio && await expandDashTrack(plan.audio, signal);
  if (runtime.state !== "running" || runtime.gen !== gen) return;
  const video = videoPlan && createDashTrack("video", videoPlan, "init", "media");
  const audio = audioPlan && createDashTrack("audio", audioPlan, "audio-init", "audio");
  if (recover && video) await fillDashTrackFromStorage(runtime.taskId, video);
  if (runtime.state !== "running" || runtime.gen !== gen) return;
  if (recover && audio) await fillDashTrackFromStorage(runtime.taskId, audio);
  if (runtime.state !== "running" || runtime.gen !== gen) return;

  runtime.video = video;
  runtime.audio = audio;
  publishDash(runtime, {
    videoRepresentationId: plan.video?.representationId,
    audioRepresentationId: plan.audio?.representationId,
  }, true);
}

function ensureDashRuntimeForIo(
  taskId: string
): DashRuntime | undefined {
  const existing = dashRuntimes.get(taskId);
  if (existing) return existing;

  const task = dashTasks.get(taskId);
  if (!task) return undefined;

  const runtime: DashRuntime = {
    taskId,
    task,
    controller: new AbortController(),
    state:
      task.status === "paused"
        ? "paused"
        : task.status === "canceled"
          ? "canceled"
          : task.status === "failed"
            ? "failed"
            : "failed",
    gen: 0,
    active: null,
    writeChain: Promise.resolve(),
    snapshotChain: Promise.resolve(),
  };
  dashRuntimes.set(taskId, runtime);
  return runtime;
}

let dashRestoring: Promise<void> | null = null;

/**
 * 从 IndexedDB 恢复 DASH 任务。
 *
 * 终态只恢复快照；下载中 / 已暂停的停在「已暂停」，不自动续传；
 * 尚未启动的排队任务只回列表，由 Background 重新申请点播槽。
 */
function restoreDashTasks(deferReconcileTaskId?: string): Promise<void> {
  if (dashRestoring) return dashRestoring;

  const run = (async () => {
    const records = await listDashTasks();
    const keepIds = new Set(records.map((record) => record.taskId));

    for (const record of records) {
      const existing = dashTasks.get(record.taskId);
      // 排队期间的暂停由 Background 直接落库，Offscreen 可能还缓存着 queued。
      const canRestore = () => dashTasks.get(record.taskId) === existing && (
        !existing || (existing.status === "queued" && record.status === "paused" && !dashRuntimes.has(record.taskId))
      );
      if (!canRestore()) continue;

      const task = dashTaskFromRecord(record);
      const active =
        task.status === "downloading" || task.status === "paused";

      // 流式暂存未清理：先按原生下载记录对账，再释放暂存引用。
      if (task.export?.streamStage && record.taskId !== deferReconcileTaskId) {
        await restoreStreamStage(task.id, task.export, async (next) => {
          task.export = next;
          task.updatedAt = Date.now();
          await putDashTask(recordFromDashTask(task));
          dashTasks.set(task.id, task);
          broadcastDash(task);
        }).catch((error) => console.warn("DASH 流式暂存恢复失败：", error));
        if (!canRestore()) continue;
      }

      // 上次保存结果未确认：先用原生下载记录对账
      const needsReconcile = task.export?.status === "unknown";

      if (needsReconcile && record.taskId !== deferReconcileTaskId) {
        const state = task.export;
        task.export = await reconcileExportState(state, task.id);
        if (!canRestore()) continue;
        task.updatedAt = Date.now();
        try {
          await putDashTask(recordFromDashTask(task));
        } catch (error) {
          task.export = state;
          console.warn("DASH 保存对账结果持久化失败：", error);
        }
        if (!canRestore()) continue;
      }

      if (active) {
        task.status = "paused";
        const runtime: DashRuntime = {
          taskId: task.id,
          task,
          controller: new AbortController(),
          state: "paused",
          gen: 0,
          active: null,
          writeChain: Promise.resolve(),
          snapshotChain: Promise.resolve(),
        };
        dashRuntimes.set(task.id, runtime);
        dashTasks.set(task.id, task);
        persistDashSnapshot(task, true);
        broadcastDash(task);
        continue;
      }

      dashTasks.set(task.id, task);
      broadcastDash(task);
    }

    await deleteSegmentsByTaskPrefix("dash-", keepIds);
  })().finally(() => {
    dashRestoring = null;
  });

  dashRestoring = run;
  return run;
}

function offscreenHlsDeletable(
  taskId: string
): { ok: boolean; error?: string } {
  const task = tasks.get(taskId);
  if (!task) return { ok: true };
  if (!canDeleteUnifiedTask(wrapHlsTask(task))) {
    return { ok: false, error: "进行中的任务不能删除" };
  }
  return { ok: true };
}

function offscreenLiveDeletable(
  taskId: string
): { ok: boolean; error?: string } {
  if (liveStopping.has(taskId)) {
    return { ok: false, error: "录制正在停止或等待重试停止" };
  }
  const task = liveTasks.get(taskId);
  if (!task) return { ok: true };
  if (!canDeleteUnifiedTask(wrapLiveTask(task))) {
    return { ok: false, error: "进行中的任务不能删除" };
  }
  return { ok: true };
}

function offscreenDashDeletable(
  taskId: string
): { ok: boolean; error?: string } {
  const task = dashTasks.get(taskId);
  if (!task) return { ok: true };
  if (!canDeleteUnifiedTask(wrapDashTask(task))) {
    return { ok: false, error: "进行中的任务不能删除" };
  }
  return { ok: true };
}

// DASH 先按任务记录恢复，再清没有记录的孤儿分片。
void restoreDashTasks().catch((error) => {
  console.warn("DASH 任务恢复失败：", error);
});

type HistoryDeleteResult = { ok: true; sourceUrl?: string } | { ok: false; skipped?: true; error: string };

function checkBulkClearSnapshot(
  stored: UnifiedDownloadTask | undefined,
  current: UnifiedDownloadTask | undefined
): HistoryDeleteResult {
  if (!stored || !canBulkClearUnifiedTask(stored) || (current && !canBulkClearUnifiedTask(current))) {
    return { ok: false, skipped: true, error: "任务不存在或不再符合清理条件" };
  }
  return { ok: true, sourceUrl: stored.task.sourceUrl };
}

/** 删除终态历史记录与缓存；批量模式只接受锁内重新确认的已保存记录。 */
async function deleteHlsHistory(taskId: string, bulk = false): Promise<HistoryDeleteResult> {
  return defaultTaskIoLock.run(taskId, "delete", async () => {
    if (bulk) await restoring;
    else await restoreTasks().catch(() => {});

    let sourceUrl: string | undefined;
    if (bulk) {
      const record = await getTask(taskId);
      const stored = record && wrapHlsTask(rebuildTaskSnapshot(record, await getSegments(taskId)));
      const current = tasks.get(taskId);
      const eligibility = checkBulkClearSnapshot(stored, current && wrapHlsTask(current));
      if (!eligibility.ok) return eligibility;
      sourceUrl = eligibility.sourceUrl;
    }
    const blocked = offscreenHlsDeletable(taskId);
    if (!blocked.ok) return { ok: false, error: blocked.error ?? "任务不能删除" };

    const streamExport = (await getTask(taskId))?.export;
    if (streamExport?.streamStage) {
      await clearStreamStage(streamExport, (state) => setExportState(taskId, "video", state));
      if ((await getTask(taskId))?.export?.streamStage) return { ok: false, error: "请先确认流式保存结果或等待暂存清理" };
    }

    // 退出提交屏障：先阻断迟到写入，再等已开始的关键写入与落库事务结束，
    // 避免删除之后又被旧轮次写回任务记录或孤儿分片。
    const runtime = runtimes.get(taskId);
    const priorState = runtime?.state ?? null;

    if (runtime) {
      runtime.gen += 1;
      runtime.state = "canceled";

      runtime.controller?.abort();
      runtime.controller = null;

      if (runtime.active) {
        await runtime.active.catch(() => {});
      }

      await settleCommits(runtime);

      runtime.pending.length = 0;

      if (runtime.draining) {
        await runtime.draining.catch(() => {});
      }
    }

    // Delete IndexedDB first; only then clear in-memory maps.
    // Clearing memory first would drop the task until the next restoreTasks.
    try {
      await deleteTaskData(taskId);
    } catch (error) {
      // 删除失败时恢复可操作状态，任务仍可继续 / 重试 / 再次删除
      if (runtime && priorState) {
        runtime.state = priorState;
      }

      return { ok: false, error: String(error) };
    }

    if (runtime) {
      runtimes.delete(taskId);
    }

    merged.delete(taskId);
    mergedAudio.delete(taskId);
    tasks.delete(taskId);

    return bulk ? { ok: true, sourceUrl } : { ok: true };
  });
}

async function deleteLiveHistory(taskId: string, bulk = false): Promise<HistoryDeleteResult> {
  return defaultTaskIoLock.run(taskId, "delete", async () => {
    if (bulk) await liveRestoring;
    else await restoreLiveTasks().catch(() => {});

    let sourceUrl: string | undefined;
    if (bulk) {
      const record = await getLiveTask(taskId);
      const current = liveTasks.get(taskId);
      const eligibility = checkBulkClearSnapshot(
        record && wrapLiveTask(liveTaskFromRecord(record)),
        current && wrapLiveTask(current)
      );
      if (!eligibility.ok) return eligibility;
      if (liveStopping.has(taskId)) {
        return { ok: false, skipped: true, error: "录制正在停止或等待重试停止" };
      }
      sourceUrl = eligibility.sourceUrl;
    }
    const blocked = offscreenLiveDeletable(taskId);
    if (!blocked.ok) return { ok: false, error: blocked.error ?? "任务不能删除" };

    const streamExport = (await getLiveTask(taskId))?.export;
    if (streamExport?.streamStage) {
      await clearStreamStage(streamExport, (state) => setLiveExportState(taskId, "video", state));
      if ((await getLiveTask(taskId))?.export?.streamStage) return { ok: false, error: "请先确认流式保存结果或等待暂存清理" };
    }
    try {
      await deleteLiveTask(taskId);
    } catch (error) {
      return { ok: false, error: String(error) };
    }

    const runtime = liveRuntimes.get(taskId);

    if (runtime) {
      runtime.controller.abort();
      liveRuntimes.delete(taskId);
    }

    liveTasks.delete(taskId);

    return bulk ? { ok: true, sourceUrl } : { ok: true };
  });
}

async function deleteDashHistory(taskId: string, bulk = false): Promise<HistoryDeleteResult> {
  return defaultTaskIoLock.run(taskId, "delete", async () => {
    if (bulk) await dashRestoring;
    else await restoreDashTasks().catch(() => {});

    let sourceUrl: string | undefined;
    if (bulk) {
      const record = await getDashTask(taskId);
      const current = dashTasks.get(taskId);
      const eligibility = checkBulkClearSnapshot(
        record && wrapDashTask(dashTaskFromRecord(record)),
        current && wrapDashTask(current)
      );
      if (!eligibility.ok) return eligibility;
      sourceUrl = eligibility.sourceUrl;
    }
    const blocked = offscreenDashDeletable(taskId);
    if (!blocked.ok) return { ok: false, error: blocked.error ?? "任务不能删除" };

    const streamExport = (await getDashTask(taskId))?.export;
    if (streamExport?.streamStage) {
      const streamRuntime = ensureDashRuntimeForIo(taskId);
      if (streamRuntime) await clearStreamStage(streamExport, (state) => setDashExportState(streamRuntime, state));
      if ((await getDashTask(taskId))?.export?.streamStage) {
        return { ok: false, error: "请先确认流式保存结果或等待暂存清理" };
      }
    }

    // 退出提交屏障：先阻断迟到写入，再等执行 / 分片写入 / 快照写入结束，
    // 避免删除之后又被旧轮次写回任务记录。
    const runtime = dashRuntimes.get(taskId);
    const priorState = runtime?.state ?? null;

    if (runtime) {
      runtime.gen += 1;
      runtime.state = "canceled";
      runtime.controller.abort();

      if (runtime.active) {
        await runtime.active.catch(() => {});
      }

      await runtime.writeChain.catch(() => {});
      await runtime.snapshotChain.catch(() => {});
    }

    try {
      await deleteDashTask(taskId);
    } catch (error) {
      // 删除失败时恢复可操作状态，任务仍可继续 / 重试 / 再次删除
      if (runtime && priorState) {
        runtime.state = priorState;
      }

      return { ok: false, error: String(error) };
    }

    if (runtime) {
      dashRuntimes.delete(taskId);
    }

    dashTasks.delete(taskId);

    return bulk ? { ok: true, sourceUrl } : { ok: true };
  });
}

const pendingDispatches = new Map<string, number>();

/** 同一时刻只允许一次音视频合并，避免多份大文件同时占用暂存空间。 */
let trackMergeBusy = false;

/**
 * 下载当前页面的独立视频轨与音频轨并流式复用为单个 MP4。
 *
 * 产物先写 OPFS 暂存文件，再以 blob: URL 交 Background 用 downloads API 落盘；
 * 下载确认完成后回收 URL 与暂存文件。
 */
async function mergeDetectedTracks(
  videoUrl: string,
  audioUrl: string,
  limitBytes: number,
  filename: string
): Promise<{ ok: boolean; error?: string }> {
  if (trackMergeBusy) return { ok: false, error: "正在合并音视频，请稍候" };

  trackMergeBusy = true;

  try {
    const root = await streamStageRoot();
    const stage = `merge-${crypto.randomUUID()}.mp4`;
    const name = filename || `合并视频-${Date.now()}.mp4`;

    let lastPhase = "";
    let lastPercent = -1;

    const file = await mergeTracksToFile({
      root,
      stageName: stage,
      videoUrl,
      audioUrl,
      limitBytes,
      onProgress: ({ stage: phase, received, total }) => {
        const percent =
          total > 0 ? Math.min(100, Math.round((received / total) * 100)) : -1;

        if (phase === lastPhase && percent === lastPercent) return;

        lastPhase = phase;
        lastPercent = percent;
        void chrome.runtime
          .sendMessage({ type: "TRACK_MERGE_PROGRESS", stage: phase, received, total })
          .catch(() => {});
      },
    }).catch(async (error: unknown) => {
      // 中途失败（超限 / 网络中断）立即清掉半成品，避免占用暂存空间
      await root.removeEntry(stage).catch(() => {});
      throw error;
    });

    const url = URL.createObjectURL(file.slice(0, file.size, "video/mp4"));

    const response = (await chrome.runtime.sendMessage({
      type: "EXPORT_MERGED_BLOB",
      url,
      filename: name,
    })) as { ok?: boolean } | undefined;

    if (response?.ok) {
      URL.revokeObjectURL(url);
      await root.removeEntry(stage).catch((error: unknown) => {
        if ((error as { name?: string })?.name !== "NotFoundError") {
          console.warn("合并暂存清理失败：", error);
        }
      });

      return { ok: true };
    }

    // 结果待确认时下载可能仍在进行，保留 URL 稍后回收
    setTimeout(() => URL.revokeObjectURL(url), 120000);

    return { ok: false, error: "合并文件已提交保存，但结果未确认，请检查下载列表" };
  } finally {
    trackMergeBusy = false;
  }
}

function runAfterRestore(
  sendResponse: (response?: unknown) => void,
  restore: () => Promise<void>,
  restoreError: string,
  work: () => unknown | Promise<unknown>,
  dispatchTaskId?: string
): boolean {
  if (dispatchTaskId !== undefined) {
    pendingDispatches.set(dispatchTaskId, (pendingDispatches.get(dispatchTaskId) ?? 0) + 1);
  }

  void (async () => {
    let result: unknown;
    try {
      try {
        await restore();
      } catch (error) {
        throw new Error(`${restoreError}：${errorText(error)}`);
      }
      result = await work();
    } catch (error) {
      result = { ok: false, error: errorText(error) };
    } finally {
      if (dispatchTaskId !== undefined) {
        const count = pendingDispatches.get(dispatchTaskId)!;
        if (count === 1) pendingDispatches.delete(dispatchTaskId);
        else pendingDispatches.set(dispatchTaskId, count - 1);
      }
    }
    sendResponse(result);
  })();
  return true;
}

function runAfterDashRestore(
  sendResponse: (response?: unknown) => void,
  work: () => unknown | Promise<unknown>,
  dispatchTaskId?: string
): boolean {
  return runAfterRestore(sendResponse, restoreDashTasks, "DASH 任务恢复失败", work, dispatchTaskId);
}

chrome.runtime.onMessage.addListener(
  (message, _sender, sendResponse) => {
    // Background 在创建本文档后用它确认监听已就绪：
    // createDocument 只保证文档创建完成，脚本可能还没跑到这里
    if (message?.type === "OFFSCREEN_PING") {
      sendResponse({ ok: true });

      return false;
    }

    if (message?.type === "OFFSCREEN_MERGE_TRACKS") {
      const { videoUrl, audioUrl, filename, limitBytes } = message;

      if (
        typeof videoUrl !== "string" ||
        typeof audioUrl !== "string" ||
        typeof filename !== "string" ||
        !Number.isSafeInteger(limitBytes) ||
        limitBytes <= 0
      ) {
        sendResponse({ ok: false, error: "无效的合并请求" });

        return false;
      }

      void mergeDetectedTracks(videoUrl, audioUrl, limitBytes, filename).then(
        sendResponse,
        (error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
      );

      return true;
    }

    if (message?.type === "OFFSCREEN_STREAM_ORIGINAL_TS") {
      const { taskId, engine, format } = message;
      if (typeof taskId !== "string" || !taskId || (engine !== "hls" && engine !== "live") ||
          (format !== undefined && format !== "ts" && format !== "fmp4" && format !== "remux")) {
        sendResponse({ ok: false, error: "无效的流式保存请求" });
        return false;
      }
      let wasPending = false;
      return runAfterRestore(sendResponse, async () => {
        const record = await (engine === "hls" ? getTask(taskId) : getLiveTask(taskId));
        wasPending = record?.export?.status === "unknown" || record?.export?.status === "saving";
        await (engine === "hls" ? restoreTasks() : restoreLiveTasks());
      }, "任务恢复失败", () => wasPending
        ? { ok: false, error: "请先确认上次保存结果，再手动重试" }
        : streamOriginalTs(taskId, engine, format ?? "ts"));
    }

    if (message?.type === "OFFSCREEN_CANCEL_TS_EXPORT") {
      const { taskId, attemptId, engine } = message;
      sendResponse(typeof taskId === "string" && typeof attemptId === "string" && (engine === "hls" || engine === "live")
        ? cancelTsExport(taskId, attemptId, engine)
        : { ok: false, error: "无效的转封装取消请求" });
      return false;
    }

    if (message?.type === "OFFSCREEN_RETRY_LIVE_VOLUME_SAVE" || message?.type === "OFFSCREEN_CONFIRM_LIVE_VOLUME_EXPORT") {
      const taskId = String(message.taskId);
      const ordinal = Number(message.volumeOrdinal);
      if (!Number.isSafeInteger(ordinal) || ordinal < 1) { sendResponse({ ok: false, error: "无效的分卷序号" }); return false; }
      const retry = message.type === "OFFSCREEN_RETRY_LIVE_VOLUME_SAVE";
      return runAfterRestore(sendResponse, () => restoreLiveTasks(taskId), "直播任务恢复失败",
        () => retry ? saveLiveVolume(taskId, ordinal) : confirmLiveVolumeExport(taskId, ordinal));
    }

    if (message?.type === "OFFSCREEN_SYNC_TASKS") {
      const snapshot = {
        ok: true,
        hls: [...tasks.values()],
        dash: [...dashTasks.values()],
        live: [...liveTasks.values()],
        pendingDispatchTaskIds: [...pendingDispatches.keys()],
      } satisfies {
        ok: true;
        hls: HlsDownloadTask[];
        dash: DashDownloadTask[];
        live: LiveRecordingTask[];
        pendingDispatchTaskIds?: string[];
      };
      sendResponse(snapshot);
      return false;
    }

    if (message?.type === "OFFSCREEN_START_TASK") {
      const payload = message as StartTaskMessage;
      const status = tasks.get(payload.taskId)?.status;
      if (runtimes.has(payload.taskId) || status === "downloading" || status === "completed") {
        sendResponse({ ok: false, error: "任务已启动，请勿重复派发" });
      } else {
        void startTask(payload);
        sendResponse({ ok: true });
      }
      return false;
    }

    if (
      message?.type === "OFFSCREEN_PAUSE_LIVE" ||
      message?.type === "OFFSCREEN_RESUME_LIVE"
    ) {
      const taskId = String(message.taskId);

      const resuming = message.type === "OFFSCREEN_RESUME_LIVE";
      return runAfterRestore(sendResponse, restoreLiveTasks, "直播任务恢复失败",
        () => resuming ? resumeLiveTask(taskId) : pauseLiveTask(taskId),
        resuming ? taskId : undefined
      );
    }

    if (message?.type === "OFFSCREEN_START_LIVE") {
      const payload = message as StartLiveMessage;
      return runAfterRestore(sendResponse, restoreLiveTasks, "直播任务恢复失败", () => {
        const status = liveTasks.get(payload.taskId)?.status;
        if (liveStopping.has(payload.taskId) || liveRuntimes.has(payload.taskId) || status === "starting" || status === "observing" || status === "recording") {
          return { ok: false, error: "录制已启动，请勿重复派发" };
        }
        void startLiveTask(payload);
        return { ok: true };
      }, payload.taskId);
    }

    if (message?.type === "OFFSCREEN_STOP_LIVE") {
      const taskId = String(message.taskId);
      void stopLiveTask(taskId).then(sendResponse);
      return true;
    }

    if (message?.type === "OFFSCREEN_MERGE_LIVE_TASK") {
      void restoreLiveTasks()
        .catch(() => {})
        .then(() =>
          mergeLiveTask(String(message.taskId), message.outputFormat)
        )
        .then(sendResponse);

      return true;
    }

    if (message?.type === "OFFSCREEN_SAVE_LIVE_ORIGINAL_TS") {
      const taskId = String(message.taskId);
      return runAfterRestore(sendResponse, () => restoreLiveTasks(taskId), "直播任务恢复失败", () =>
        mergeLiveTask(taskId, undefined, true)
      );
    }

    if (message?.type === "OFFSCREEN_CONFIRM_EXPORT_LIVE_TASK") {
      const taskId = String(message.taskId);
      return runAfterRestore(sendResponse, () => restoreLiveTasks(taskId), "直播任务恢复失败", () =>
        confirmTaskExports(taskId, "hls-live")
      );
    }

    if (message?.type === "OFFSCREEN_EXPORT_LIVE_TASK") {
      void restoreLiveTasks(String(message.taskId))
        .catch(() => {})
        .then(() =>
          exportLiveTask(String(message.taskId))
        )
        .then(sendResponse);

      return true;
    }

    if (message?.type === "OFFSCREEN_GET_LIVE_TASKS") {
      void restoreLiveTasks()
        .catch(() => {})
        .then(() => {
          sendResponse({ tasks: [...liveTasks.values()] });
        });

      return true;
    }

    if (message?.type === "OFFSCREEN_START_DASH_TASK") {
      const payload = message as StartDashTaskMessage;
      return runAfterDashRestore(sendResponse, () => {
        const status = dashTasks.get(payload.taskId)?.status;
        if (dashRuntimes.has(payload.taskId) || status === "completed") {
          return { ok: false, error: "任务已启动，请勿重复派发" };
        }
        void startDashTask(payload);
        return { ok: true };
      }, payload.taskId);
    }

    if (
      message?.type === "OFFSCREEN_PAUSE_DASH_TASK" ||
      message?.type === "OFFSCREEN_RESUME_DASH_TASK" ||
      message?.type === "OFFSCREEN_CANCEL_DASH_TASK"
    ) {
      const taskId = String(message.taskId);

      // 控制类消息可能在 Offscreen 刚创建、DASH 恢复尚未结束时到达。
      // 先等待（幂等的）恢复完成，再从内存 Map 取任务，否则会误判为不存在。
      // 恢复本身失败时返回明确错误，不伪装成「任务不存在」。
      return runAfterDashRestore(sendResponse, () => {
        if (message.type === "OFFSCREEN_PAUSE_DASH_TASK") {
          return pauseDashTask(taskId);
        }
        if (message.type === "OFFSCREEN_RESUME_DASH_TASK") {
          return resumeDashTask(taskId);
        }
        return cancelDashTask(taskId);
      }, message.type === "OFFSCREEN_RESUME_DASH_TASK" ? taskId : undefined);
    }

    if (message?.type === "OFFSCREEN_E2E_IDB_DELETE_HOOK") {
      const action = String(message.action ?? "ping");
      if (action === "failNext" || action === "arm") {
        e2eArmIdbDeleteFailure(Number(message.count ?? 1));
      } else if (action === "clear") {
        e2eClearIdbDeleteFailure();
      }
      sendResponse(e2eIdbDeleteHookStatus());
      return false;
    }

    // Popup 重新打开或 Offscreen 刚创建时，先等 DASH 任务从 IndexedDB 恢复再回列表。
    if (message?.type === "OFFSCREEN_GET_DASH_TASKS") {
      return runAfterDashRestore(sendResponse, () => ({
        tasks: [...dashTasks.values()],
      }));
    }

    // DASH 合并：合并成功后会自动导出，故等待合并结束再回应
    if (message?.type === "OFFSCREEN_MERGE_DASH_TASK") {
      return runAfterDashRestore(sendResponse, () =>
        mergeDashTask(String(message.taskId))
      );
    }

    if (message?.type === "OFFSCREEN_CONFIRM_EXPORT_DASH_TASK") {
      const taskId = String(message.taskId);
      return runAfterRestore(sendResponse, () => restoreDashTasks(taskId), "DASH 任务恢复失败", () =>
        confirmTaskExports(taskId, "dash")
      );
    }

    // DASH 重试保存：产物还在缓存时直接复用，否则重新合并
    if (message?.type === "OFFSCREEN_EXPORT_DASH_TASK") {
      const taskId = String(message.taskId);
      return runAfterRestore(sendResponse, () => restoreDashTasks(taskId), "DASH 任务恢复失败", () =>
        exportDashTask(taskId)
      );
    }

    // 控制类消息可能在 Offscreen 文档刚创建、恢复尚未结束时到达（浏览器重启
    // 后首次操作就是如此）。先等待（幂等的）恢复完成，再从内存 Map 取任务，
    // 否则恢复出的任务会被误判为不存在。
    if (
      message?.type === "OFFSCREEN_PAUSE_TASK" ||
      message?.type === "OFFSCREEN_RESUME_TASK" ||
      message?.type === "OFFSCREEN_CANCEL_TASK"
    ) {
      const taskId = String(message.taskId);

      if (message.type === "OFFSCREEN_RESUME_TASK") {
        return runAfterRestore(sendResponse, restoreTasks, "HLS 任务恢复失败", () => resumeTask(taskId), taskId);
      }

      void restoreTasks()
        .catch(() => {})
        .then(async () => {
          const result =
            message.type === "OFFSCREEN_PAUSE_TASK"
              ? await pauseTask(taskId)
              : await cancelTask(taskId);

          sendResponse(result);
        })
        .catch((error) => {
          sendResponse({ ok: false, error: errorText(error) });
        });

      return true;
    }

    if (message?.type === "OFFSCREEN_MERGE_TASK") {
      // 合并需要读取全部分片，异步完成后回报结果
      void restoreTasks()
        .catch(() => {})
        .then(() => mergeTask(String(message.taskId), message.outputFormat))
        .then(sendResponse);

      return true;
    }

    if (message?.type === "OFFSCREEN_SAVE_HLS_ORIGINAL_TS") {
      const taskId = String(message.taskId);
      return runAfterRestore(sendResponse, () => restoreTasks(taskId), "HLS 任务恢复失败", () =>
        mergeTask(taskId, undefined, true)
      );
    }

    if (message?.type === "OFFSCREEN_CONFIRM_EXPORT_TASK") {
      const taskId = String(message.taskId);
      // 显式确认只在保存锁中对账；恢复阶段仅装载目标任务的快照。
      return runAfterRestore(sendResponse, () => restoreTasks(taskId), "HLS 任务恢复失败", () =>
        confirmTaskExports(taskId, "hls")
      );
    }

    if (message?.type === "OFFSCREEN_EXPORT_TASK") {
      // 重试仍可按需重新合并，但不在恢复阶段对账后直接保存。
      void restoreTasks(String(message.taskId))
        .catch(() => {})
        .then(() => exportTask(String(message.taskId)))
        .then(sendResponse);

      return true;
    }

    if (message?.type === "OFFSCREEN_BULK_CLEAR_COMPLETED_TASK") {
      const { kind, taskId } = message;
      const clear = kind === "hls" ? deleteHlsHistory
        : kind === "live" ? deleteLiveHistory
        : kind === "dash" ? deleteDashHistory : undefined;
      if (!clear || typeof taskId !== "string" || !taskId.trim()) {
        sendResponse({ ok: false, error: "无效的清理目标" });
        return false;
      }
      void clear(taskId, true).then(sendResponse, (error) => {
        sendResponse({ ok: false, error: errorText(error) });
      });
      return true;
    }

    if (message?.type === "OFFSCREEN_DELETE_TASK") {
      void restoreTasks()
        .catch(() => {})
        .then(() => deleteHlsHistory(String(message.taskId)))
        .then(sendResponse)
        .catch((error) => {
          sendResponse({
            ok: false,
            error: String(error),
          });
        });

      return true;
    }

    if (message?.type === "OFFSCREEN_DELETE_LIVE_TASK") {
      void restoreLiveTasks()
        .catch(() => {})
        .then(() => deleteLiveHistory(String(message.taskId)))
        .then(sendResponse)
        .catch((error) => {
          sendResponse({
            ok: false,
            error: String(error),
          });
        });

      return true;
    }

    if (message?.type === "OFFSCREEN_DELETE_DASH_TASK") {
      return runAfterDashRestore(sendResponse, () =>
        deleteDashHistory(String(message.taskId))
      );
    }

    return false;
  }
);

// 通知 Background 新运行实例已可接收消息，并在响应中取得本文档的令牌；
// 之后的每次状态回传都会携带该令牌。不等待恢复完成。
void ensureDocumentToken();

// Offscreen 文档（重新）创建时，从 IndexedDB 恢复既有任务。
// 幂等：重复初始化不会产生重复任务。
void restoreTasks().catch((error) => {
  console.warn("任务恢复失败：", error);
});

void restoreLiveTasks().catch((error) => {
  console.warn("直播任务恢复失败：", error);
});
