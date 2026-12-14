/**
 * 统一任务列表的展示辅助：绑定键、引擎文案、列表 upsert。
 *
 * 只组合阶段 A 已经提供的包装类型，不打开 IndexedDB，
 * 也不计算速度 / 剩余时间。
 */
import { canBulkClearUnifiedTask, canConfirmUnifiedTask } from "./taskHistory";
import { isDownloadEngineKind } from "./taskRegistry";
import { t } from "./uiI18n";
import {
  toTaskListPhase,
  type DownloadEngineKind,
  type TaskListPhase,
  type UnifiedDownloadTask,
  unifiedTaskId,
  unifiedTaskSourceUrl,
  unifiedTaskUpdatedAt,
} from "../types/task";

import type { DashDownloadTask } from "../types/dash";
import type { HlsDownloadTask } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import type { DirectDownloadTask } from "../types/task";

// 卡片绑定最新创建的直链任务；旧任务晚到的进度更新不应抢占卡片。
export function latestDirectTasksForTab(
  items: readonly UnifiedDownloadTask[],
  tabId: number | null
): Map<string, DirectDownloadTask> {
  const tasks = new Map<string, DirectDownloadTask>();
  if (tabId === null) return tasks;

  for (const item of items) {
    if (item.kind !== "direct" || item.task.tabId !== tabId) continue;
    const task = item.task;
    const previous = tasks.get(task.sourceUrl);
    if (!previous || task.startedAt > previous.startedAt || (
      task.startedAt === previous.startedAt && (
        task.updatedAt > previous.updatedAt ||
        (task.updatedAt === previous.updatedAt && task.id > previous.id)
      )
    )) {
      tasks.set(task.sourceUrl, task);
    }
  }
  return tasks;
}

export interface TabTaskMaps {
  hls: Map<string, HlsDownloadTask>;
  dash: Map<string, DashDownloadTask>;
  live: Map<string, LiveRecordingTask>;
  direct: Map<string, DirectDownloadTask>;
}

function keepLatest<T extends { sourceUrl: string; updatedAt: number; id: string }>(
  map: Map<string, T>,
  task: T
): void {
  const previous = map.get(task.sourceUrl);
  if (
    !previous ||
    task.updatedAt > previous.updatedAt ||
    (task.updatedAt === previous.updatedAt && task.id > previous.id)
  ) {
    map.set(task.sourceUrl, task);
  }
}

/**
 * 跨标签页视图按标签页取每个 URL 的最新任务，供卡片绑定进度面板。
 * 与 `latestDirectTasksForTab` 同源，只读、不复制任务对象。
 */
export function latestTasksForTab(
  items: readonly UnifiedDownloadTask[],
  tabId: number | null
): TabTaskMaps {
  const maps: TabTaskMaps = {
    hls: new Map(),
    dash: new Map(),
    live: new Map(),
    direct: new Map(),
  };
  if (tabId === null) return maps;

  for (const item of items) {
    if (item.task.tabId !== tabId) continue;
    if (item.kind === "hls") keepLatest(maps.hls, item.task);
    else if (item.kind === "dash") keepLatest(maps.dash, item.task);
    else if (item.kind === "hls-live") keepLatest(maps.live, item.task);
    else keepLatest(maps.direct, item.task);
  }
  return maps;
}

export function engineKindLabel(kind: DownloadEngineKind): string {  switch (kind) {
    case "hls":
      return "HLS";
    case "dash":
      return "DASH";
    case "hls-live":
      return t("直播");
    case "direct":
      return t("文件");
  }
}

export function isAudioOnlyDashTask(task: DashDownloadTask): boolean {
  return task.audio !== undefined && task.video.total === 0;
}

export function unifiedTaskKindLabel(item: UnifiedDownloadTask): string {
  const engine = engineKindLabel(item.kind);
  return item.kind === "dash" && isAudioOnlyDashTask(item.task)
    ? `${engine} · ${t("纯音频")}`
    : engine;
}

/**
 * 卡片与列表用来区分「同一地址、不同引擎」的绑定键。
 */
export function unifiedTaskBindingKey(
  kind: DownloadEngineKind,
  sourceUrl: string
): string {
  return `${kind}::${sourceUrl}`;
}

/**
 * 列表行的稳定身份：kind + 任务 id。
 * 即使将来出现相同 id 前缀，也不会把两种引擎合成一行。
 */
export function unifiedTaskListKey(item: UnifiedDownloadTask): string {
  return `${item.kind}:${unifiedTaskId(item)}`;
}

export function wrapHlsTask(task: HlsDownloadTask): UnifiedDownloadTask {
  return { kind: "hls", task };
}

export function wrapDashTask(task: DashDownloadTask): UnifiedDownloadTask {
  return { kind: "dash", task };
}

export function wrapLiveTask(task: LiveRecordingTask): UnifiedDownloadTask {
  return { kind: "hls-live", task };
}

export function wrapDirectTask(
  task: DirectDownloadTask
): UnifiedDownloadTask {
  return { kind: "direct", task };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function hasTaskIdentity(value: unknown): value is { id: string } {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0;
}

/**
 * 校验 Background 返回的判别联合条目。脏记录丢弃，Direct 现在会保留。
 */
export function asUnifiedTask(value: unknown): UnifiedDownloadTask | null {
  if (!isRecord(value)) return null;

  const kind = value.kind;
  if (!isDownloadEngineKind(kind)) return null;
  if (!hasTaskIdentity(value.task)) return null;

  if (kind === "hls") {
    return { kind, task: value.task as HlsDownloadTask };
  }

  if (kind === "dash") {
    return { kind, task: value.task as DashDownloadTask };
  }

  if (kind === "direct") {
    return { kind, task: value.task as DirectDownloadTask };
  }

  return { kind: "hls-live", task: value.task as LiveRecordingTask };
}

/**
 * 接受 `GET_ALL_UNIFIED_TASKS` 快照。非法输入返回 null，调用方应保留旧列表。
 */
export function acceptUnifiedTasks(
  tasks: unknown
): UnifiedDownloadTask[] | null {
  if (!Array.isArray(tasks)) return null;

  const items: UnifiedDownloadTask[] = [];

  for (const value of tasks) {
    const item = asUnifiedTask(value);
    if (item) items.push(item);
  }

  items.sort(compareUnifiedTasks);
  return items;
}

export function compareUnifiedTasks(
  a: UnifiedDownloadTask,
  b: UnifiedDownloadTask
): number {
  const delta = unifiedTaskUpdatedAt(b) - unifiedTaskUpdatedAt(a);
  if (delta !== 0) return delta;
  return unifiedTaskId(a).localeCompare(unifiedTaskId(b));
}

/**
 * 按 kind + id 覆盖已有行，并保持 updatedAt 降序。
 */
export function upsertUnifiedTask(
  list: readonly UnifiedDownloadTask[],
  item: UnifiedDownloadTask
): UnifiedDownloadTask[] {
  const key = unifiedTaskListKey(item);
  const next = list.filter((entry) => unifiedTaskListKey(entry) !== key);
  next.push(item);
  next.sort(compareUnifiedTasks);
  return next;
}

export type TaskManagementStatus =
  | "in-progress"
  | "pending-save"
  | "completed"
  | "failed";

export type TaskManagementFilter = "all" | TaskManagementStatus;

/** 管理分类与进度文案独立：流媒体下载/录制结束不代表已保存。 */
export function getTaskManagementStatus(item: UnifiedDownloadTask): TaskManagementStatus {
  const phase = toTaskListPhase(item);
  if (phase === "failed" || phase === "canceled") return "failed";
  if (phase !== "completed") return "in-progress";
  if (item.kind === "direct") return "completed";

  // 未知的保存结果需要确认，不能当成失败重试（即使另一轨保存失败）。
  if (canConfirmUnifiedTask(item)) return "pending-save";
  if (item.task.merge?.status === "failed" || item.task.export?.status === "failed" ||
    (item.kind !== "dash" && item.task.audioExport?.status === "failed")) {
    return "failed";
  }
  return canBulkClearUnifiedTask(item) ? "completed" : "pending-save";
}

/** 按当前快照重算筛选结果，保留原有顺序和任务引用。 */
export function filterTaskManagementTasks(
  items: readonly UnifiedDownloadTask[],
  filter: TaskManagementFilter
): UnifiedDownloadTask[] {
  return items.filter((item) => filter === "all" || getTaskManagementStatus(item) === filter);
}

const HEADLINE: Record<
  DownloadEngineKind,
  Record<TaskListPhase, string>
> = {
  hls: {
    queued: "准备下载",
    running: "下载中",
    paused: "已暂停",
    completed: "下载完成",
    failed: "下载失败",
    canceled: "已取消",
    merging: "正在合并",
    exporting: "正在保存",
  },
  dash: {
    queued: "准备下载",
    running: "下载中",
    paused: "已暂停",
    completed: "下载完成",
    failed: "下载失败",
    canceled: "已取消",
    merging: "正在合并",
    exporting: "正在保存",
  },
  "hls-live": {
    queued: "等待录制",
    running: "录制中",
    paused: "已暂停",
    completed: "录制已停止",
    failed: "录制失败",
    canceled: "录制已停止",
    merging: "正在合并",
    exporting: "正在保存",
  },
  direct: {
    queued: "准备下载",
    running: "下载中",
    paused: "已暂停",
    completed: "下载完成",
    failed: "下载失败",
    canceled: "已取消",
    merging: "正在合并",
    exporting: "正在保存",
  },
};

/**
 * 列表用的短状态文案。直播必须是「录制中」，不能写成「下载中」。
 * 详细进度仍由各引擎原有状态组件负责。
 */
export function unifiedStatusHeadline(item: UnifiedDownloadTask): string {
  return HEADLINE[item.kind][toTaskListPhase(item)];
}

/** 供测试或调试列出当前绑定键，不改变原任务对象。 */
export function listBindingKeys(
  items: readonly UnifiedDownloadTask[]
): string[] {
  return items.map((item) =>
    unifiedTaskBindingKey(item.kind, unifiedTaskSourceUrl(item))
  );
}
