/**
 * Offscreen Document：承载 HLS 分片下载引擎。
 *
 * Service Worker 空闲 30 秒会被挂起，长时间下载任务放在 Offscreen
 * Document 中执行，避免任务被中断。
 *
 * 本文件负责：获取播放列表 → 规划分片 → 并发下载 → 上报进度，
 * 以及暂停 / 继续 / 取消 / 失败重试的状态管理。
 * 合并与落盘由后续版本处理。
 */
import { parseHlsPlaylist } from "./services/hlsParser";
import { pickAutoVariant } from "./services/hlsSelection";
import {
  planHlsFragments,
  type HlsFragmentPlan,
} from "./services/hlsFragments";
import {
  downloadSegments,
  type SegmentDownloadResult,
} from "./services/hlsDownloader";
import type { HlsDownloadTask } from "./types/download";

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

  /** 初始化段结果 */
  init?: SegmentDownloadResult;

  /** 媒体分片结果（续传时作为 previous 传入） */
  results: SegmentDownloadResult[];

  state: RuntimeState;

  /** 递增代号：每次启动执行都会变化，用于让旧的执行流程失效 */
  gen: number;

  /** 当前执行流程的中断控制器 */
  controller: AbortController | null;
}

const tasks = new Map<string, HlsDownloadTask>();
const runtimes = new Map<string, TaskRuntime>();

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error);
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
 * 再取一次对应的子播放列表。
 */
async function resolveMediaPlaylist(
  sourceUrl: string,
  variantUri: string | null
): Promise<{
  playlistUrl: string;
  plan: HlsFragmentPlan;
}> {
  let playlistUrl = sourceUrl;

  let playlist = parseHlsPlaylist(
    await fetchPlaylistText(playlistUrl),
    playlistUrl
  );

  if (playlist.type === "master") {
    const targetUri =
      variantUri ??
      pickAutoVariant(playlist)?.uri ??
      null;

    if (!targetUri) {
      throw new Error("未找到可下载的清晰度");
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

  return { playlistUrl, plan };
}

/**
 * 执行（或续传）一个任务：
 * 1. 初始化段（EXT-X-MAP）必须先于媒体分片下载；
 * 2. 并发下载媒体分片，跳过已成功的分片；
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
    if (runtime.plan.init && !runtime.init?.ok) {
      const [initResult] = await downloadSegments(
        [runtime.plan.init],
        {
          concurrency: 1,
          maxRetries: MAX_RETRIES,
          signal: controller.signal,
        }
      );

      if (initResult.ok) {
        runtime.init = initResult;
      }

      if (!alive()) return;

      if (!initResult.ok) {
        throw new Error(
          `初始化段下载失败：${
            initResult.error ?? "未知错误"
          }`
        );
      }
    }

    const initBytes = runtime.init?.ok
      ? runtime.init.bytes
      : 0;

    const results = await downloadSegments(
      runtime.plan.segments,
      {
        concurrency: CONCURRENCY,
        maxRetries: MAX_RETRIES,
        previous: runtime.results,
        signal: controller.signal,
        onProgress: (progress) => {
          if (!alive()) return;

          update(runtime.taskId, {
            total: progress.total,
            completed: progress.completed,
            failed: progress.failed,
            bytes: initBytes + progress.bytes,
            retries: progress.retries,
          });
        },
      }
    );

    // 即使被中断也保留已下载的分片，供续传使用
    runtime.results = results;

    if (!alive()) return;

    const completed = results.filter(
      (result) => result.ok
    ).length;

    const failedCount = results.length - completed;

    const bytes =
      initBytes +
      results.reduce(
        (sum, result) =>
          sum + (result.ok ? result.bytes : 0),
        0
      );

    runtime.state = "idle";
    runtime.controller = null;

    update(runtime.taskId, {
      status: failedCount > 0 ? "failed" : "completed",
      completed,
      failed: failedCount,
      bytes,
      error:
        failedCount > 0
          ? `${failedCount} 个分片下载失败`
          : undefined,
    });
  } catch (error) {
    if (!alive()) return;

    runtime.state = "idle";
    runtime.controller = null;

    update(runtime.taskId, {
      status: "failed",
      error: errorText(error),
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
    const { playlistUrl, plan } =
      await resolveMediaPlaylist(
        message.sourceUrl,
        message.variantUri
      );

    runtimes.set(message.taskId, {
      taskId: message.taskId,
      playlistUrl,
      plan,
      results: [],
      state: "idle",
      gen: 0,
      controller: null,
    });

    update(message.taskId, {
      url: playlistUrl,
      status: "downloading",
      total: plan.segments.length,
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

  update(taskId, {
    status: "canceled",
    error: undefined,
  });

  return { ok: true };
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

    return false;
  }
);
