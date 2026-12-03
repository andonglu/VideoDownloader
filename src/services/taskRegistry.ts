/**
 * 统一任务列表的只读组合层。
 *
 * 调用方先用现有读取路径拿到 HLS / Live / DASH / Direct 数组，再交给
 * `collectUnifiedTasks` 包装、过滤、排序。这里不打开 IndexedDB，
 * 也不改变各引擎的恢复与控制流。
 */
import {
  DOWNLOAD_ENGINE_KINDS,
  type DownloadEngineKind,
  type DirectDownloadTask,
  type UnifiedDownloadTask,
  unifiedTaskId,
  unifiedTaskTabId,
  unifiedTaskUpdatedAt,
} from "../types/task";

import type { DashDownloadTask } from "../types/dash";
import type { HlsDownloadTask } from "../types/download";
import type { LiveRecordingTask } from "../types/live";

export interface ListUnifiedTasksOptions {
  /** 缺省不过滤。与 GET_DOWNLOAD_TASKS 不同，这里是显式选项，对三种引擎一视同仁。 */
  tabId?: number;

  /** 缺省全部引擎，含 Direct。 */
  kinds?: DownloadEngineKind[];
}

export interface UnifiedTaskSources {
  hls?: Iterable<unknown>;
  dash?: Iterable<unknown>;
  live?: Iterable<unknown>;
  direct?: Iterable<unknown>;
}

const KIND_SET = new Set<string>(DOWNLOAD_ENGINE_KINDS);

export function isDownloadEngineKind(
  value: unknown
): value is DownloadEngineKind {
  return typeof value === "string" && KIND_SET.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function hasTaskIdentity(value: unknown): value is { id: string } {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0;
}

function warnSkip(kind: DownloadEngineKind, value: unknown): void {
  const id = isRecord(value) ? value.id : undefined;
  console.warn(
    `[taskRegistry] 跳过无法包装的 ${kind} 记录`,
    id ?? value
  );
}

function wrapHls(value: unknown): UnifiedDownloadTask | null {
  if (!hasTaskIdentity(value)) {
    warnSkip("hls", value);
    return null;
  }

  return { kind: "hls", task: value as HlsDownloadTask };
}

function wrapDash(value: unknown): UnifiedDownloadTask | null {
  if (!hasTaskIdentity(value)) {
    warnSkip("dash", value);
    return null;
  }

  return { kind: "dash", task: value as DashDownloadTask };
}

function wrapLive(value: unknown): UnifiedDownloadTask | null {
  if (!hasTaskIdentity(value)) {
    warnSkip("hls-live", value);
    return null;
  }

  return { kind: "hls-live", task: value as LiveRecordingTask };
}

function wrapDirect(value: unknown): UnifiedDownloadTask | null {
  if (!hasTaskIdentity(value)) {
    warnSkip("direct", value);
    return null;
  }

  return { kind: "direct", task: value as DirectDownloadTask };
}

function wantedKinds(
  kinds?: DownloadEngineKind[]
): Set<DownloadEngineKind> | null {
  if (!Array.isArray(kinds)) return null;

  const wanted = new Set<DownloadEngineKind>();
  for (const kind of kinds) {
    if (isDownloadEngineKind(kind)) wanted.add(kind);
  }

  return wanted;
}

/**
 * 把现有引擎任务包装为统一列表。
 *
 * 排序默认 `updatedAt` 降序，相同时按 `id` 升序保证稳定。
 * 无法包装的脏记录会被跳过并写入警告，其余条目照常返回。
 */
export function collectUnifiedTasks(
  sources: UnifiedTaskSources = {},
  options: ListUnifiedTasksOptions = {}
): UnifiedDownloadTask[] {
  const wanted = wantedKinds(options.kinds);
  const items: UnifiedDownloadTask[] = [];

  const include = (kind: DownloadEngineKind): boolean =>
    wanted === null || wanted.has(kind);

  if (include("hls")) {
    for (const value of sources.hls ?? []) {
      const item = wrapHls(value);
      if (item) items.push(item);
    }
  }

  if (include("dash")) {
    for (const value of sources.dash ?? []) {
      const item = wrapDash(value);
      if (item) items.push(item);
    }
  }

  if (include("hls-live")) {
    for (const value of sources.live ?? []) {
      const item = wrapLive(value);
      if (item) items.push(item);
    }
  }

  if (include("direct")) {
    for (const value of sources.direct ?? []) {
      const item = wrapDirect(value);
      if (item) items.push(item);
    }
  }

  const tabId = options.tabId;
  const filtered =
    typeof tabId === "number" && Number.isInteger(tabId)
      ? items.filter((item) => unifiedTaskTabId(item) === tabId)
      : items;

  filtered.sort((a, b) => {
    const delta = unifiedTaskUpdatedAt(b) - unifiedTaskUpdatedAt(a);
    if (delta !== 0) return delta;
    return unifiedTaskId(a).localeCompare(unifiedTaskId(b));
  });

  return filtered;
}
