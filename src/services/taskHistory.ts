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

import type { HlsDownloadTask, HlsExportState } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import { t } from "./uiI18n";

export function hasNativeSaveAttempt(state?: HlsExportState): boolean {
  return !!state && (state.status !== "failed" || state.startedAt !== undefined ||
    !!state.filename || state.chromeDownloadId !== undefined || !!state.actualFilename);
}

export function canSaveOriginalTs(task: HlsDownloadTask | LiveRecordingTask): boolean {
  const ready = "hasAudio" in task
    ? task.status === "stopped" && task.segments > 0 && !task.hasAudio
    : task.status === "completed" && !task.audio;
  return ready && task.sourceFormat === "ts" && task.outputFormat === "mp4" &&
    task.merge?.status !== "merging" && !hasNativeSaveAttempt(task.export) && !task.audioExport &&
    (task.export
      ? task.export.status === "failed" && task.export.failureStage === "transmux"
      : task.merge?.status === "failed" && task.merge.failureStage === "transmux");
}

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

/** 批量清理只接受已成功结束、所有产物都确认保存的记录。 */
export function canBulkClearUnifiedTask(item: UnifiedDownloadTask): boolean {
  if (toTaskListPhase(item) !== "completed") return false;
  if (item.kind === "direct") return true;

  const { merge, export: mainExport } = item.task;
  if (mainExport?.status !== "saved" || (merge && merge.status !== "merged")) {
    return false;
  }
  // DASH 只有一个保存结果；HLS 点播和直播可能分开保存视频与音轨。
  if (item.kind === "dash") return true;

  const hasSeparateAudio = merge?.remuxed !== true &&
    (item.kind === "hls" ? !!item.task.audio : item.task.hasAudio);
  const { audioExport } = item.task;
  return audioExport?.status === "saved" || (!hasSeparateAudio && !audioExport);
}

export function canConfirmUnifiedTask(item: UnifiedDownloadTask): boolean {
  return item.kind !== "direct" && (item.task.export?.status === "unknown" ||
    (item.kind !== "dash" && item.task.audioExport?.status === "unknown"));
}

/** 已合并且没有未确认的保存，才允许补保存。 */
export function canReexportUnifiedTask(
  item: UnifiedDownloadTask
): boolean {
  if (item.kind === "direct") return false;

  const merge = item.task.merge?.status;
  if (merge !== "merged") return false;

  const exp = item.task.export?.status;
  if (exp === "saving" || canConfirmUnifiedTask(item)) return false;
  if (item.kind === "dash") return exp !== "saved";

  const audioExp = item.task.audioExport?.status;
  if (audioExp === "saving") return false;
  const hasSeparateAudio = !item.task.merge?.remuxed &&
    (item.kind === "hls" ? !!item.task.audio : !!item.task.hasAudio);
  return exp !== "saved" || (hasSeparateAudio && audioExp !== "saved") || audioExp === "failed";
}

export function reexportActionLabel(
  item: UnifiedDownloadTask
): string | null {
  if (!canReexportUnifiedTask(item)) return null;
  if (item.kind === "direct") return null;

  const exp = item.task.export?.status;
  const audioExp =
    item.kind === "dash" ? undefined : item.task.audioExport?.status;

  if (exp === "failed" || audioExp === "failed") {
    return t("重试保存");
  }
  return t("重新导出");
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
