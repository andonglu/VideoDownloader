/**
 * 把 chrome.downloads 的状态镜像到 Direct 任务对象。
 * 不发起下载，也不接触 IndexedDB。
 */
import type { DirectDownloadTask } from "../types/task";

export interface ChromeDownloadLike {
  id?: number;
  state?: string;
  paused?: boolean;
  error?: string | { current?: string };
  bytesReceived?: number;
  totalBytes?: number;
  fileSize?: number;
  filename?: string;
  canResume?: boolean;
}

function chromeErrorCode(item: ChromeDownloadLike): string | undefined {
  const error = item.error;
  if (!error) return undefined;
  if (typeof error === "string") return error;
  return error.current;
}

export function mapChromeDownloadStatus(
  item: ChromeDownloadLike
): DirectDownloadTask["status"] {
  if (item.state === "complete") return "completed";
  if (item.state === "interrupted") {
    const code = chromeErrorCode(item);
    if (code === "USER_CANCELED" || code === "USER_CANCELLED") {
      return "canceled";
    }
    return "failed";
  }
  if (item.paused) return "paused";
  return "downloading";
}

export function chromeDownloadError(
  item: ChromeDownloadLike
): string | undefined {
  if (item.state !== "interrupted") return undefined;
  const code = chromeErrorCode(item);
  if (!code) return "下载被中断";
  if (code === "USER_CANCELED" || code === "USER_CANCELLED") {
    return undefined;
  }
  return code;
}

function baseName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || path;
}

export function applyChromeItemToTask(
  task: DirectDownloadTask,
  item: ChromeDownloadLike,
  now = Date.now()
): DirectDownloadTask {
  const reportedTotal =
    typeof item.totalBytes === "number" && item.totalBytes > 0
      ? item.totalBytes
      : typeof item.fileSize === "number" && item.fileSize > 0
        ? item.fileSize
        : undefined;

  const status = mapChromeDownloadStatus(item);
  const failed = status === "failed";

  return {
    ...task,
    chromeDownloadId: item.id ?? task.chromeDownloadId,
    status,
    bytes:
      typeof item.bytesReceived === "number"
        ? item.bytesReceived
        : task.bytes,
    totalBytes: reportedTotal ?? task.totalBytes,
    filename: item.filename ? baseName(item.filename) : task.filename,
    error: failed ? chromeDownloadError(item) ?? task.error : undefined,
    updatedAt: now,
  };
}

export function isDirectTerminalStatus(
  status: DirectDownloadTask["status"]
): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "canceled"
  );
}

export function isDirectFreeStatus(
  status: DirectDownloadTask["status"]
): boolean {
  return isDirectTerminalStatus(status) || status === "paused";
}
