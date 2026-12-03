/**
 * DASH 任务的 IndexedDB 记录。
 *
 * 与 HLS `tasks` 分开存放，避免点播恢复流程把 MPD 任务当成 M3U8 解析。
 * 分片仍走共用的 `segments` store（taskId 以 `dash-` 开头）。
 */
import type { DashDownloadTask } from "./dash";

export interface StoredDashTask extends DashDownloadTask {
  taskId: string;
}

export function dashTaskFromRecord(
  record: StoredDashTask
): DashDownloadTask {
  const { taskId: _taskId, ...task } = record;
  return {
    ...task,
    id: record.id || record.taskId,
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
