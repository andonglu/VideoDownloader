/**
 * 统一任务的速率 / 剩余时间展示。计算失败时不渲染，也不抛进界面。
 */
import {
  formatTaskProgressLine,
  readTaskProgress,
} from "../services/taskProgress";
import type { TaskProgressView, UnifiedDownloadTask } from "../types/task";

function safeProgress(item: UnifiedDownloadTask): TaskProgressView {
  try {
    return readTaskProgress(item);
  } catch {
    return { bytes: 0 };
  }
}

export function taskProgressDataAttrs(
  item: UnifiedDownloadTask
): Record<string, string> {
  const progress = safeProgress(item);
  const attrs: Record<string, string> = {};

  if (
    typeof progress.bytesPerSecond === "number" &&
    Number.isFinite(progress.bytesPerSecond) &&
    progress.bytesPerSecond > 0
  ) {
    attrs["data-task-rate"] = String(Math.round(progress.bytesPerSecond));
  }

  if (
    item.kind !== "hls-live" &&
    typeof progress.etaSeconds === "number" &&
    Number.isFinite(progress.etaSeconds) &&
    progress.etaSeconds >= 0
  ) {
    attrs["data-task-eta"] = String(Math.round(progress.etaSeconds));
  }

  if (progress.lastError) {
    attrs["data-task-error"] = progress.lastError;
  }

  return attrs;
}

export function TaskProgressMeta({
  item,
}: {
  item: UnifiedDownloadTask;
}) {
  let line = "";

  try {
    line = formatTaskProgressLine(item.kind, safeProgress(item));
  } catch {
    return null;
  }

  if (!line) return null;

  return <div className="task-progress-meta">{line}</div>;
}
