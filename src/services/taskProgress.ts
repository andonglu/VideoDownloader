/**
 * 统一任务的速率、剩余时间与错误文案。
 *
 * 只在视图层根据已有 `bytes` / `updatedAt` 做内存短窗口计算，
 * 不写入 IndexedDB，也不进入各引擎下载循环。
 */
import {
  toTaskListPhase,
  toTaskProgressView,
  type DownloadEngineKind,
  type TaskProgressView,
  type UnifiedDownloadTask,
} from "../types/task";
import { t } from "./uiI18n";

export const RATE_WINDOW_MS = 8_000;
export const MIN_SAMPLE_GAP_MS = 200;
export const MIN_ELAPSED_FOR_AVERAGE_MS = 1_000;

export interface RateSample {
  bytes: number;
  at: number;
}

export function taskProgressKey(item: UnifiedDownloadTask): string {
  return `${item.kind}:${item.task.id}`;
}

/**
 * 每个运行中任务在内存里保留一小段字节样本。
 * 相同的 (bytes, at) 观察是幂等的，避免界面重渲染把速率打成 0。
 */
export class TaskRateTracker {
  private readonly windows = new Map<string, RateSample[]>();

  clear(key?: string): void {
    if (key === undefined) {
      this.windows.clear();
      return;
    }

    this.windows.delete(key);
  }

  observe(key: string, bytes: number, at: number): void {
    if (
      typeof key !== "string" ||
      key.length === 0 ||
      !Number.isFinite(bytes) ||
      bytes < 0 ||
      !Number.isFinite(at)
    ) {
      return;
    }

    const prev = this.windows.get(key) ?? [];
    const last = prev[prev.length - 1];

    if (last && last.bytes === bytes && last.at === at) {
      return;
    }

    if (last && (bytes < last.bytes || at < last.at)) {
      this.windows.set(key, [{ bytes, at }]);
      return;
    }

    const next = prev.slice();

    if (last && at - last.at < MIN_SAMPLE_GAP_MS) {
      next[next.length - 1] = { bytes, at };
    } else {
      next.push({ bytes, at });
    }

    const cutoff = at - RATE_WINDOW_MS;
    const window = next.filter((sample) => sample.at >= cutoff);
    this.windows.set(
      key,
      window.length > 0 ? window : [{ bytes, at }]
    );
  }

  bytesPerSecond(key: string): number | undefined {
    const samples = this.windows.get(key);
    if (!samples || samples.length < 2) return undefined;

    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = last.at - first.at;
    const db = last.bytes - first.bytes;

    if (dt < MIN_SAMPLE_GAP_MS || db < 0) return undefined;

    const rate = (db / dt) * 1000;
    return Number.isFinite(rate) && rate >= 0 ? rate : undefined;
  }
}

/** Popup 生命周期内共用的窗口；测试应构造自己的 tracker。 */
export const popupRateTracker = new TaskRateTracker();

export function normalizeErrorMessage(value: unknown): string {
  if (value === undefined || value === null) return t("未知错误");

  if (typeof value === "string") {
    const text = value.replace(/\s+/g, " ").trim();
    return t(text.length > 0 ? text : "未知错误");
  }

  if (value instanceof Error) {
    return normalizeErrorMessage(value.message);
  }

  if (typeof value === "object") {
    const record = value as { message?: unknown };
    if (record.message !== undefined) {
      return normalizeErrorMessage(record.message);
    }
  }

  const text = String(value).replace(/\s+/g, " ").trim();
  if (!text || text === "[object Object]") return t("未知错误");
  return t(text);
}

function errorPrefix(item: UnifiedDownloadTask, source: string): string {
  if (source === "download") {
    return item.kind === "hls-live" ? "录制失败" : "下载失败";
  }

  if (source === "merge") return "合并失败";
  if (source === "export") return "保存失败";
  if (source === "audio") return "音轨下载失败";
  if (source === "audio-export") return "音轨保存失败";
  return "失败";
}

function hasErrorValue(value: unknown, failed = false): boolean {
  if (failed) return true;
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

/**
 * 从现有错误字段挑一条展示文案。不改变任务失败判定。
 */
export function normalizeTaskError(
  item: UnifiedDownloadTask
): string | undefined {
  const task = item.task as {
    error?: unknown;
    merge?: { status?: string; error?: unknown };
    export?: { status?: string; error?: unknown };
    audio?: { status?: string; error?: unknown };
    audioExport?: { status?: string; error?: unknown };
  };

  const candidates: Array<[string, unknown, boolean]> = [
    ["download", task.error, false],
    [
      "merge",
      task.merge?.error,
      task.merge?.status === "failed",
    ],
    [
      "export",
      task.export?.error,
      task.export?.status === "failed",
    ],
    [
      "audio",
      task.audio?.error,
      task.audio?.status === "failed",
    ],
    [
      "audio-export",
      task.audioExport?.error,
      task.audioExport?.status === "failed",
    ],
  ];

  for (const [source, value, failed] of candidates) {
    if (!hasErrorValue(value, failed)) continue;
    return `${errorPrefix(item, source)}：${normalizeErrorMessage(value)}`;
  }

  return undefined;
}

export function estimateEtaSeconds(
  view: TaskProgressView,
  rate: number
): number | undefined {
  if (!(rate > 0) || !Number.isFinite(rate)) return undefined;

  let remaining: number | undefined;

  if (
    typeof view.totalBytes === "number" &&
    Number.isFinite(view.totalBytes) &&
    view.totalBytes > view.bytes
  ) {
    remaining = view.totalBytes - view.bytes;
  } else if (
    typeof view.total === "number" &&
    Number.isFinite(view.total) &&
    view.total > 0 &&
    typeof view.completed === "number" &&
    Number.isFinite(view.completed) &&
    view.completed > 0 &&
    view.bytes > 0
  ) {
    const estimatedTotal = view.bytes * (view.total / view.completed);
    remaining = estimatedTotal - view.bytes;
  }

  if (
    remaining === undefined ||
    !Number.isFinite(remaining) ||
    remaining <= 0
  ) {
    return undefined;
  }

  const eta = remaining / rate;
  return Number.isFinite(eta) && eta >= 0 ? eta : undefined;
}

/**
 * 在基础进度视图上填充速率与剩余时间。
 * 任何计算异常都吞掉，返回基础视图或 `{ bytes: 0 }`，不修改原任务。
 */
export function computeTaskProgressView(
  item: UnifiedDownloadTask,
  tracker: TaskRateTracker,
  now = Date.now()
): TaskProgressView {
  try {
    const view = toTaskProgressView(item);
    const lastError = normalizeTaskError(item);
    if (lastError) view.lastError = lastError;
    else delete view.lastError;

    const phase = toTaskListPhase(item);
    const key = taskProgressKey(item);

    if (phase !== "running") {
      tracker.clear(key);
      return view;
    }

    const at = Number.isFinite(item.task.updatedAt)
      ? item.task.updatedAt
      : now;
    tracker.observe(key, view.bytes, at);

    let rate = tracker.bytesPerSecond(key);
    if (rate === undefined) {
      const started = item.task.startedAt;
      const elapsed = at - started;
      if (
        Number.isFinite(started) &&
        elapsed >= MIN_ELAPSED_FOR_AVERAGE_MS &&
        view.bytes > 0
      ) {
        rate = (view.bytes / elapsed) * 1000;
      }
    }

    if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) {
      view.bytesPerSecond = rate;
      if (item.kind !== "hls-live") {
        const eta = estimateEtaSeconds(view, rate);
        if (eta !== undefined) view.etaSeconds = eta;
      }
    }

    return view;
  } catch {
    try {
      return toTaskProgressView(item);
    } catch {
      return { bytes: 0 };
    }
  }
}

export function readTaskProgress(
  item: UnifiedDownloadTask,
  now = Date.now()
): TaskProgressView {
  try {
    return computeTaskProgressView(item, popupRateTracker, now);
  } catch {
    try {
      return toTaskProgressView(item);
    } catch {
      return { bytes: 0 };
    }
  }
}

export function formatRate(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return "0 B/s";
  }

  if (bytesPerSecond < 1024) {
    return `${Math.round(bytesPerSecond)} B/s`;
  }

  if (bytesPerSecond < 1024 * 1024) {
    return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  }

  return `${(bytesPerSecond / 1024 / 1024).toFixed(2)} MB/s`;
}

export function formatEta(etaSeconds: number): string {
  if (!Number.isFinite(etaSeconds) || etaSeconds < 0) return "";
  if (etaSeconds < 1) return t("剩余不足 1 秒");

  const total = Math.round(etaSeconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (hours > 0) {
    return minutes > 0
      ? `${t("剩余约 ")}${hours}${t(" 小时 ")}${minutes}${t(" 分")}`
      : `${t("剩余约 ")}${hours}${t(" 小时")}`;
  }

  if (minutes > 0) {
    return seconds > 0
      ? `${t("剩余约 ")}${minutes}${t(" 分 ")}${seconds}${t(" 秒")}`
      : `${t("剩余约 ")}${minutes}${t(" 分")}`;
  }

  return `${t("剩余约 ")}${seconds}${t(" 秒")}`;
}

export function formatTaskProgressLine(
  kind: DownloadEngineKind,
  view: TaskProgressView
): string {
  const parts: string[] = [];

  if (
    typeof view.bytesPerSecond === "number" &&
    Number.isFinite(view.bytesPerSecond) &&
    view.bytesPerSecond > 0
  ) {
    parts.push(formatRate(view.bytesPerSecond));
  }

  if (
    kind !== "hls-live" &&
    typeof view.etaSeconds === "number" &&
    Number.isFinite(view.etaSeconds) &&
    view.etaSeconds >= 0
  ) {
    const eta = formatEta(view.etaSeconds);
    if (eta) parts.push(eta);
  }

  return parts.join(" · ");
}
