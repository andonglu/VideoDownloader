/**
 * DASH 任务的 IndexedDB 记录。
 *
 * 与 HLS `tasks` 分开存放，避免点播恢复流程把 MPD 任务当成 M3U8 解析。
 * 分片仍走共用的 `segments` store（taskId 以 `dash-` 开头）。
 */
import type { DashDownloadTask } from "./dash";
import { toPendingExportState } from "../services/exportReconcile";

export interface StoredDashTask extends DashDownloadTask {
  taskId: string;
}

export function dashTaskFromRecord(
  record: StoredDashTask
): DashDownloadTask {
  const { taskId: _taskId, ...task } = record;
  const exportState = task.export
    ? toPendingExportState({
        ...task.export,
        error:
          task.export.status === "saving"
            ? task.export.error ?? "上次保存结果未确认，可重试"
            : task.export.error,
      })
    : undefined;

  return {
    ...task,
    id: record.id || record.taskId,
    // 重启后仍看到「保存中」说明已发起但终态未知，交给原生下载对账
    export: exportState,
  };
}

export function recordFromDashTask(
  task: DashDownloadTask
): StoredDashTask {
  return {
    ...task,
    taskId: task.id,
  };
}
