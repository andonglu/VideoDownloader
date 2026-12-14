/**
 * 尚未交给引擎启动的排队任务的持久化快照。
 * 只写各引擎已有的 store，不另开一份队列库。
 * 暂停 / 取消 / 停止 / 启动失败时也复用同一份形状，只改 status。
 */
import { createRecordingState } from "./hlsLive";
import {
  createHlsLiveSegmentIndex,
  serializeHlsLiveSegmentIndex,
} from "./hlsLiveSegments";
import type { HlsDownloadStatus, HlsStorageTask } from "../types/download";
import type { StoredLiveTask } from "../types/liveStorage";
import type { DashDownloadTask } from "../types/dash";
import { recordFromDashTask, type StoredDashTask } from "../types/dashStorage";
import type {
  LiveRecordingStatus,
  LiveRecordingStopReason,
} from "../types/live";

export function queuedHlsStorageTask(input: {
  taskId: string;
  tabId: number;
  sourceUrl: string;
  filenameStem?: string;
  audioOnly?: boolean;
  downloadFolder?: string;
  variantUri?: string | null;
  startedAt: number;
  updatedAt?: number;
  status?: HlsDownloadStatus;
  error?: string;
}): HlsStorageTask {
  const now = input.updatedAt ?? input.startedAt;
  return {
    taskId: input.taskId,
    tabId: input.tabId,
    sourceUrl: input.sourceUrl,
    filenameStem: input.filenameStem,
    ...(input.audioOnly ? { audioOnly: true } : {}),
    ...(input.downloadFolder ? { downloadFolder: input.downloadFolder } : {}),
    variantUri: input.variantUri ?? null,
    playlistUrl: input.sourceUrl,
    status: input.status ?? "queued",
    error: input.error,
    format: "ts",
    totalSegments: 0,
    completedSegments: 0,
    totalBytes: 0,
    createdAt: input.startedAt,
    updatedAt: now,
  };
}

export function queuedLiveStorageTask(input: {
  taskId: string;
  tabId: number;
  sourceUrl: string;
  filenameStem?: string;
  downloadFolder?: string;
  variantUri?: string | null;
  startedAt: number;
  updatedAt?: number;
  status?: LiveRecordingStatus;
  error?: string;
  stopReason?: LiveRecordingStopReason;
}): StoredLiveTask {
  const now = input.updatedAt ?? input.startedAt;
  const index = serializeHlsLiveSegmentIndex(
    createHlsLiveSegmentIndex("video")
  );
  return {
    taskId: input.taskId,
    tabId: input.tabId,
    sourceUrl: input.sourceUrl,
    filenameStem: input.filenameStem,
    ...(input.downloadFolder ? { downloadFolder: input.downloadFolder } : {}),
    playlistUrl: input.sourceUrl,
    variantUri: input.variantUri ?? null,
    status: input.status ?? "queued",
    kind: "undetermined",
    recording: createRecordingState(),
    video: {
      label: "video",
      playlistUrl: input.sourceUrl,
      trackKey: "video",
      initType: "init",
      mediaType: "media",
      index,
      segments: 0,
      bytes: 0,
    },
    segments: 0,
    audioSegments: 0,
    bytes: 0,
    lastMediaSequence: 0,
    refreshes: 0,
    retries: 0,
    hasAudio: false,
    error: input.error,
    stopReason: input.stopReason,
    startedAt: input.startedAt,
    updatedAt: now,
  };
}

export function queuedDashStorageTask(task: DashDownloadTask): StoredDashTask {
  return recordFromDashTask(task);
}
