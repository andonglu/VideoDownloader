/**
 * Offscreen Document：承载 HLS 分片下载引擎。
 *
 * Service Worker 空闲 30 秒会被挂起，长时间下载任务放在 Offscreen
 * Document 中执行，避免任务被中断。
 *
 * 本文件只负责：获取播放列表 → 并发下载分片 → 上报进度。
 * 合并与落盘由后续版本处理。
 */
import { parseHlsPlaylist } from "./services/hlsParser";
import { pickAutoVariant } from "./services/hlsSelection";
import { planHlsFragments } from "./services/hlsFragments";
import { downloadSegments } from "./services/hlsDownloader";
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

const tasks = new Map<string, HlsDownloadTask>();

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

async function runTask(message: StartTaskMessage) {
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
    // 1. 获取播放列表，可能是 Master 也可能是 Media
    let playlistUrl = message.sourceUrl;
    let playlist = parseHlsPlaylist(
      await fetchPlaylistText(playlistUrl),
      playlistUrl
    );

    // 2. Master 播放列表：先确定目标 Variant，再取一次子播放列表
    if (playlist.type === "master") {
      const targetUri =
        message.variantUri ??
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

    // 3. 规划「初始化段 + 媒体分片」，解析 BYTERANGE 的连续偏移
    const plan = planHlsFragments(playlist);

    if (plan.segments.length === 0) {
      throw new Error("媒体播放列表没有分片");
    }

    update(message.taskId, {
      url: playlistUrl,
      status: "downloading",
      total: plan.segments.length,
    });

    // 4. 初始化段（EXT-X-MAP）必须先于媒体分片下载
    let initBytes = 0;
    let initRetries = 0;

    if (plan.init) {
      const [initResult] = await downloadSegments(
        [plan.init],
        {
          concurrency: 1,
          maxRetries: MAX_RETRIES,
        }
      );

      if (!initResult.ok) {
        throw new Error(
          `初始化段下载失败：${
            initResult.error ?? "未知错误"
          }`
        );
      }

      initBytes = initResult.bytes;
      initRetries = initResult.retries;
    }

    // 5. 并发下载媒体分片 + 失败重试 + 进度统计
    const results = await downloadSegments(plan.segments, {
      concurrency: CONCURRENCY,
      maxRetries: MAX_RETRIES,
      onProgress: (progress) => {
        update(message.taskId, {
          total: progress.total,
          completed: progress.completed,
          failed: progress.failed,
          bytes: initBytes + progress.bytes,
          retries: initRetries + progress.retries,
        });
      },
    });

    const failedCount = results.filter(
      (result) => !result.ok
    ).length;

    update(message.taskId, {
      status: failedCount > 0 ? "failed" : "completed",
      failed: failedCount,
      error:
        failedCount > 0
          ? `${failedCount} 个分片下载失败`
          : undefined,
    });
  } catch (error) {
    update(message.taskId, {
      status: "failed",
      error:
        error instanceof Error
          ? error.message
          : String(error),
    });
  }
}

chrome.runtime.onMessage.addListener(
  (
    message: StartTaskMessage,
    _sender,
    sendResponse
  ) => {
    if (message?.type !== "OFFSCREEN_START_TASK") return false;

    void runTask(message);

    // 同步确认接收，避免 Background 侧一直等待
    sendResponse({ ok: true });

    return true;
  }
);
