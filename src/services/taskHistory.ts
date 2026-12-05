/**
 * 终态历史任务的删除 / 重新导出判定。
 *
 * 只根据已有任务状态判断，不打开 IndexedDB，也不改各引擎控制流。
 * Direct 没有合并步骤，因此不可重新导出；终态后可以按任务 ID 删除。
 */
import {
  toTaskListPhase,
  type UnifiedDownloadTask,
} from "../types/task";

const DELETABLE_PHASES = new Set([
  "completed",
  "failed",
  "canceled",
]);

export function isTerminalHistoryPhase(
  item: UnifiedDownloadTask
): boolean {
  return DELETABLE_PHASES.has(toTaskListPhase(item));
}

/**
 * 终态任务可删除。排队、下载/录制、暂停、合并中、保存中不可删除。
 * Live 的 stopped 已映射为 completed。
 */
export function canDeleteUnifiedTask(
  item: UnifiedDownloadTask
): boolean {
  return isTerminalHistoryPhase(item);
}

/**
 * 已合并且当前不是保存中的任务可重新导出，不重新下载分片。
 */
export function canReexportUnifiedTask(
  item: UnifiedDownloadTask
): boolean {
  if (item.kind === "direct") return false;

  const merge = item.task.merge?.status;
  if (merge !== "merged") return false;

  const exp = item.task.export?.status;
  if (exp === "saving") return false;

  if (item.kind !== "dash") {
    const audioExp = item.task.audioExport?.status;
    if (audioExp === "saving") return false;
    const hasSeparateAudio = !item.task.merge?.remuxed &&
      (item.kind === "hls" ? !!item.task.audio : !!item.task.hasAudio);
    if (exp === "saved" && (!hasSeparateAudio || audioExp === "saved") &&
      audioExp !== "failed" && audioExp !== "unknown") return false;
  }

  return true;
}

export function reexportActionLabel(
  item: UnifiedDownloadTask
): "重新导出" | "重试保存" | null {
  if (!canReexportUnifiedTask(item)) return null;
  if (item.kind === "direct") return null;

  const exp = item.task.export?.status;
  const audioExp =
    item.kind === "dash" ? undefined : item.task.audioExport?.status;

  if (
    exp === "failed" ||
    exp === "unknown" ||
    audioExp === "failed" ||
    audioExp === "unknown"
  ) {
    return "重试保存";
  }
  return "重新导出";
}

/**
 * 按任务 ID 从 Popup 的 sourceUrl Map 中移除条目。
 * 不能按 URL 删，否则同地址的另一条任务会被误删。
 */
export function removeTaskById<T extends { id: string }>(
  tasks: Map<string, T>,
  taskId: string
): Map<string, T> {
  const next = new Map(tasks);

  for (const [key, task] of next) {
    if (task.id === taskId) next.delete(key);
  }

  return next;
}
