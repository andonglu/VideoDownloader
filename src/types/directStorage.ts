/**
 * Direct 任务的 IndexedDB 记录。
 *
 * 与 HLS `tasks`、Live `liveTasks` 分开存放，避免点播恢复流程
 * 把普通文件记录当成播放列表任务解析。
 */
import type { DirectDownloadTask } from "./task";

export interface StoredDirectTask {
  taskId: string;
  tabId: number;
  sourceUrl: string;
  status: DirectDownloadTask["status"];
  bytes: number;
  totalBytes?: number;
  chromeDownloadId?: number;
  startAttemptId?: DirectDownloadTask["startAttemptId"];
  requestedFilename?: string;
  filename?: string;
  downloadFolder?: string;
  error?: string;
  startedAt: number;
  updatedAt: number;
}

export function directTaskFromRecord(
  record: StoredDirectTask
): DirectDownloadTask {
  return {
    id: record.taskId,
    tabId: record.tabId,
    sourceUrl: record.sourceUrl,
    status: record.status,
    bytes: record.bytes,
    totalBytes: record.totalBytes,
    chromeDownloadId: record.chromeDownloadId,
    startAttemptId: record.startAttemptId,
    requestedFilename: record.requestedFilename,
    filename: record.filename,
    downloadFolder: record.downloadFolder,
    error: record.error,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
  };
}

export function recordFromDirectTask(
  task: DirectDownloadTask
): StoredDirectTask {
  return {
    taskId: task.id,
    tabId: task.tabId,
    sourceUrl: task.sourceUrl,
    status: task.status,
    bytes: task.bytes,
    totalBytes: task.totalBytes,
    chromeDownloadId: task.chromeDownloadId,
    startAttemptId: task.startAttemptId,
    requestedFilename: task.requestedFilename,
    filename: task.filename,
    downloadFolder: task.downloadFolder,
    error: task.error,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
  };
}
