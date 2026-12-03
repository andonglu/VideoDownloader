/**
 * 尚未交给引擎启动的排队任务的持久化快照。
 * 只写各引擎已有的 store，不另开一份队列库。
 */
import { createRecordingState } from "./hlsLive";
import {
  createHlsLiveSegmentIndex,
  serializeHlsLiveSegmentIndex,
} from "./hlsLiveSegments";
import type { HlsStorageTask } from "../types/download";
import type { StoredLiveTask } from "../types/liveStorage";
import type { DashDownloadTask } from "../types/dash";
import { recordFromDashTask, type StoredDashTask } from "../types/dashStorage";

export function queuedHlsStorageTask(input: {
  taskId: string;
  tabId: number;
  sourceUrl: string;
  variantUri?: string | null;
  startedAt: number;
  updatedAt?: number;
}): HlsStorageTask {
  const now = input.updatedAt ?? input.startedAt;
  return {
    taskId: input.taskId,
    tabId: input.tabId,
    sourceUrl: input.sourceUrl,
    variantUri: input.variantUri ?? null,
    playlistUrl: input.sourceUrl,
    status: "queued",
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
  variantUri?: string | null;
  startedAt: number;
  updatedAt?: number;
}): StoredLiveTask {
  const now = input.updatedAt ?? input.startedAt;
  const index = serializeHlsLiveSegmentIndex(
    createHlsLiveSegmentIndex("video")
  );
  return {
    taskId: input.taskId,
    tabId: input.tabId,
    sourceUrl: input.sourceUrl,
    playlistUrl: input.sourceUrl,
    variantUri: input.variantUri ?? null,
    status: "queued",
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
    startedAt: input.startedAt,
    updatedAt: now,
  };
}

export function queuedDashStorageTask(task: DashDownloadTask): StoredDashTask {
  return recordFromDashTask(task);
}
