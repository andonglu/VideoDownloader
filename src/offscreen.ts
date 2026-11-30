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
import { parseHlsPlaylist } from "./services/hlsParser";
import { pickAutoVariant } from "./services/hlsSelection";
import { pickAudioRendition } from "./services/hlsAudio";
import {
  planHlsFragments,
  type HlsFragmentPlan,
} from "./services/hlsFragments";
import {
  downloadSegments,
  type HlsDownloadProgress,
  type SegmentDownloadResult,
} from "./services/hlsDownloader";
import {
  deleteTaskData,
  putTask,
  saveSegments,
} from "./services/hlsStorage";
import {
  mergeTaskProduct,
  mergeTaskSegments,
  type HlsMergeResult,
} from "./services/hlsMerger";
import {
  buildExportFilename,
  verifyMergedBlob,
  type HlsExportKind,
} from "./services/hlsExporter";
import type { HlsRendition } from "./types/hls";
import type {
  HlsAudioTrackState,
  HlsDownloadTask,
  HlsExportState,
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "./types/download";

const CONCURRENCY = 4;
const MAX_RETRIES = 3;
const PLAYLIST_TIMEOUT_MS = 12_000;

interface StartTaskMessage {
  type: "OFFSCREEN_START_TASK";
  taskId: string;
  tabId: number;
  sourceUrl: string;
  variantUri: string | null;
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
  index: number;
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

function broadcast(task: HlsDownloadTask) {
  void chrome.runtime
    .sendMessage({
      type: "HLS_DOWNLOAD_UPDATED",
      task,
    })
    .catch(() => {
      // 没有接收者时忽略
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
    updatedAt: Date.now(),
  };

  tasks.set(taskId, next);
  broadcast(next);
}

async function fetchPlaylistText(url: string): Promise<string> {
  const controller = new AbortController();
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

      throw new Error(
        `播放列表请求失败：HTTP ${response.status}`
      );
    }

    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 从源地址出发，解析出最终用于下载的媒体播放列表。
 *
 * Master 播放列表会先按「手动选择 → 自动最高码率」确定目标 Variant，
 * 再取一次对应的子播放列表；目标 Variant 若关联独立音轨
 * （EXT-X-MEDIA:TYPE=AUDIO），同时解析出音轨的媒体播放列表。
 */
async function resolveMediaPlaylist(
  sourceUrl: string,
  variantUri: string | null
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
    await fetchPlaylistText(playlistUrl),
    playlistUrl
  );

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
        await fetchPlaylistText(audioUrl),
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
      await fetchPlaylistText(playlistUrl),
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
  runtime.pending.push(item);
  void drainPending(runtime);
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

/** 写入任务摘要（分片必须先落库，见 persistTask） */
async function writeSummary(
  runtime: TaskRuntime,
  stats: TrackSummary,
  audioStats?: TrackSummary
): Promise<void> {
  const task = tasks.get(runtime.taskId);
  const now = Date.now();

  await putTask({
    taskId: runtime.taskId,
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
        }
      : undefined,
    createdAt: task?.startedAt ?? now,
    updatedAt: now,
  });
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
      throw new Error(
        `${spec.label}初始化段下载失败：${
          initResult.error ?? "未知错误"
        }`
      );
    }
  }

  const initBytes = init?.ok ? init.bytes : 0;

  const results = await downloadSegments(spec.plan.segments, {
    concurrency: CONCURRENCY,
    maxRetries: MAX_RETRIES,
    previous: spec.previous,
    signal,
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
          audioSummary(runtime)
        );
      }

      return;
    }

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
          audioSummary(runtime)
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

    update(runtime.taskId, {
      status:
        persistError || failedTotal > 0
          ? "failed"
          : "completed",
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
  }
}

async function startTask(message: StartTaskMessage) {
  const now = Date.now();

  const base: HlsDownloadTask = {
    id: message.taskId,
    tabId: message.tabId,
    sourceUrl: message.sourceUrl,
    url: message.sourceUrl,
    status: "queued",
    total: 0,
    completed: 0,
    failed: 0,
    bytes: 0,
    retries: 0,
    startedAt: now,
    updatedAt: now,
  };

  tasks.set(message.taskId, base);
  broadcast(base);

  try {
    const { playlistUrl, plan, audio } =
      await resolveMediaPlaylist(
        message.sourceUrl,
        message.variantUri
      );

    runtimes.set(message.taskId, {
      taskId: message.taskId,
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

    if (runtime) {
      void execute(runtime);
    }
  } catch (error) {
    update(message.taskId, {
      status: "failed",
      error: errorText(error),
    });
  }
}

/** 暂停：中断在途请求，保留已下载分片 */
function pauseTask(taskId: string): {
  ok: boolean;
  error?: string;
} {
  const runtime = runtimes.get(taskId);
  const task = tasks.get(taskId);

  if (!runtime || !task) {
    return { ok: false, error: "任务不存在" };
  }

  if (runtime.state !== "running") {
    return { ok: false, error: "当前状态无法暂停" };
  }

  runtime.gen += 1;
  runtime.state = "paused";

  runtime.controller?.abort();
  runtime.controller = null;

  update(taskId, { status: "paused" });

  return { ok: true };
}

/** 继续：从暂停或失败状态恢复，只处理未完成的分片 */
function resumeTask(taskId: string): {
  ok: boolean;
  error?: string;
} {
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

  update(taskId, { status: "downloading" });

  void execute(runtime);

  return { ok: true };
}

/** 取消：中断并释放任务运行期数据 */
function cancelTask(taskId: string): {
  ok: boolean;
  error?: string;
} {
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

    runtimes.delete(taskId);
  }

  // 取消即丢弃已合并产物，避免占用内存
  merged.delete(taskId);
  mergedAudio.delete(taskId);

  update(taskId, {
    status: "canceled",
    error: undefined,
  });

  // 取消即清理该任务在 IndexedDB 中的分片与摘要。
  // 先等在途落库结束，避免删除之后又被写回。
  const inflight = runtime?.draining ?? Promise.resolve();

  void inflight
    .catch(() => {})
    .then(() => deleteTaskData(taskId))
    .catch((error) => {
      console.warn("清理分片存储失败：", error);
    });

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
async function mergeTask(taskId: string): Promise<{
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

    // 产物保留给导出阶段，摘要通过任务广播回卡片
    update(taskId, {
      merge: {
        status: "merged",
        format: result.format,
        remuxed: result.remuxed,
        segmentCount: result.segmentCount,
        bytes: result.bytes,
        updatedAt: Date.now(),
      },
    });

    // 合并成功后自动落盘；导出状态由 exportTask 另行上报
    void exportTask(taskId);

    return { ok: true };
  } catch (error) {
    const message = errorText(error);

    update(taskId, {
      merge: {
        status: "failed",
        error: message,
        updatedAt: Date.now(),
      },
    });

    return { ok: false, error: message };
  }
}

/** 更新某个轨道的导出状态（视频用 export，音轨用 audioExport） */
function setExportState(
  taskId: string,
  kind: HlsExportKind,
  state: HlsExportState
): void {
  update(
    taskId,
    kind === "audio"
      ? { audioExport: state }
      : { export: state }
  );
}

/**
 * 读取合并产物：命中缓存则复用，否则按需重新合并。
 *
 * 视频轨在有独立音轨且两者都是 fMP4 时会复用为单个 MP4，
 * 因此导出只需处理这一个产物。
 */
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
      : await mergeTaskProduct(taskId);

  cache.set(taskId, product);

  return product;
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

  try {
    product = await mergedProduct(taskId, kind);
  } catch (error) {
    const message = errorText(error);

    setExportState(taskId, kind, {
      status: "failed",
      error: message,
      updatedAt: Date.now(),
    });

    return message;
  }

  const filename = buildExportFilename(
    task.sourceUrl,
    product.format,
    taskId,
    kind
  );

  setExportState(taskId, kind, {
    status: "saving",
    filename,
    updatedAt: Date.now(),
  });

  try {
    // 先校验再落盘，避免把残缺容器写进下载目录
    const integrity = await verifyMergedBlob(
      product.blob,
      product.format
    );

    const objectUrl = URL.createObjectURL(product.blob);

    let response: {
      ok?: boolean;
      error?: string;
    } | undefined;

    try {
      response = (await chrome.runtime.sendMessage({
        type: "EXPORT_MERGED_BLOB",
        taskId,
        tabId: task.tabId,
        url: objectUrl,
        filename,
      })) as typeof response;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }

    if (!response?.ok) {
      throw new Error(response?.error ?? "保存失败");
    }

    setExportState(taskId, kind, {
      status: "saved",
      // 记录应用声明的相对路径（不含下载目录），而非背景返回的绝对路径
      filename,
      bytes: product.bytes,
      integrity,
      updatedAt: Date.now(),
    });

    return undefined;
  } catch (error) {
    const message = errorText(error);

    setExportState(taskId, kind, {
      status: "failed",
      filename,
      error: message,
      updatedAt: Date.now(),
    });

    return message;
  }
}

/**
 * 导出任务的合并产物：视频轨必导；存在独立音轨时，未与视频复用
 * （即非 fMP4 源）则单独导出为音频文件。
 */
async function exportTask(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  const task = tasks.get(taskId);

  if (!task) {
    return { ok: false, error: "任务不存在" };
  }

  const errors: string[] = [];

  const videoError = await exportTrack(taskId, task, "video");
  if (videoError) errors.push(videoError);

  // 音视频已复用为单个 MP4 时，音轨不再单独导出
  const remuxed = merged.get(taskId)?.remuxed === true;

  if (task.audio && !remuxed) {
    const audioError = await exportTrack(taskId, task, "audio");
    if (audioError) errors.push(audioError);
  }

  return errors.length > 0
    ? { ok: false, error: errors.join("；") }
    : { ok: true };
}

chrome.runtime.onMessage.addListener(
  (message, _sender, sendResponse) => {
    if (message?.type === "OFFSCREEN_START_TASK") {
      void startTask(message as StartTaskMessage);

      // 同步确认接收，避免 Background 侧一直等待
      sendResponse({ ok: true });

      return true;
    }

    if (message?.type === "OFFSCREEN_PAUSE_TASK") {
      sendResponse(pauseTask(String(message.taskId)));
      return false;
    }

    if (message?.type === "OFFSCREEN_RESUME_TASK") {
      sendResponse(resumeTask(String(message.taskId)));
      return false;
    }

    if (message?.type === "OFFSCREEN_CANCEL_TASK") {
      sendResponse(cancelTask(String(message.taskId)));
      return false;
    }

    if (message?.type === "OFFSCREEN_MERGE_TASK") {
      // 合并需要读取全部分片，异步完成后回报结果
      void mergeTask(String(message.taskId)).then(sendResponse);
      return true;
    }

    if (message?.type === "OFFSCREEN_EXPORT_TASK") {
      // 重试保存：产物可能已不在内存，exportTask 内部会按需重新合并
      void exportTask(String(message.taskId)).then(sendResponse);
      return true;
    }

    return false;
  }
);
