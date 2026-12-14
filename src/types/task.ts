/**
 * 统一下载任务视图。
 *
 * 这是一层只读包装：用判别联合挂上已经存在的 HLS / DASH / Live / Direct
 * 任务对象，不复制字段，也不把四种引擎的存储合并成一份。
 */
import type { DashDownloadTask } from "./dash";
import type { HlsDownloadTask } from "./download";
import type { LiveRecordingTask } from "./live";

/** 下载引擎种类。 */
export type DownloadEngineKind =
  | "direct"
  | "hls"
  | "dash"
  | "hls-live";

export const DOWNLOAD_ENGINE_KINDS = [
  "direct",
  "hls",
  "dash",
  "hls-live",
] as const satisfies readonly DownloadEngineKind[];

/**
 * 普通文件下载的规划类型。
 *
 * 普通文件仍由 `chrome.downloads` 传输，但任务会进入统一列表与点播队列，
 * 并写入独立的 `directTasks` 存储。
 */
export interface DirectDownloadTask {
  /** `file-` 前缀的扩展任务 ID，与 `chromeDownloadId` 分开 */
  id: string;

  tabId: number;

  sourceUrl: string;

  status:
    | "queued"
    | "downloading"
    | "paused"
    | "completed"
    | "failed"
    | "canceled";

  bytes: number;

  totalBytes?: number;

  chromeDownloadId?: number;

  /** null：明确尚未调用 Chrome；缺省：旧记录；字符串：已提交的派发尝试 ID。 */
  startAttemptId?: string | null;

  /** 首次派发所请求的名称，不随浏览器重名编号变化。 */
  requestedFilename?: string;

  /** 任务创建时解析的下载目录；旧记录缺省即默认目录。 */
  downloadFolder?: string;

  filename?: string;

  error?: string;

  startedAt: number;

  updatedAt: number;
}

/**
 * 统一任务：原对象按引用挂在 `task` 上，引擎专有字段不要拍平到这一层。
 */
export type UnifiedDownloadTask =
  | { kind: "hls"; task: HlsDownloadTask }
  | { kind: "dash"; task: DashDownloadTask }
  | { kind: "hls-live"; task: LiveRecordingTask }
  | { kind: "direct"; task: DirectDownloadTask };

/**
 * 列表展示用的归一化阶段。只用于 UI，不写库。
 *
 * 原 `status` 必须保留；阶段 B 的文案仍按引擎区分
 * （「录制中」不能写成「下载中」）。
 */
export type TaskListPhase =
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "canceled"
  | "merging"
  | "exporting";

/**
 * 公共进度视图。类型在阶段 A 预留，速度与剩余时间由阶段 C 填充。
 */
export interface TaskProgressView {
  bytes: number;

  /** Live 通常缺省；Direct / 已知 Content-Length 时才有 */
  totalBytes?: number;

  completed?: number;

  total?: number;

  /** 短窗口滑动平均，内存即可；阶段 A 不计算 */
  bytesPerSecond?: number;

  /** 仅当 total 或 totalBytes 可知；Live 不应填写 */
  etaSeconds?: number;

  lastError?: string;
}

/** Popup / 测试查询统一任务列表 */
export interface GetAllUnifiedTasksMessage {
  type: "GET_ALL_UNIFIED_TASKS";

  /** 缺省不过滤。现有 GET_DOWNLOAD_TASKS 的 tab 过滤在此变为显式选项。 */
  tabId?: number;

  /** 缺省全部引擎，含 Direct。 */
  kinds?: DownloadEngineKind[];
}

export interface GetAllUnifiedTasksResponse {
  tasks: UnifiedDownloadTask[];
}

/** 批量下载条目（阶段 1 C-B）。 */
export interface BulkDownloadItem {
  url: string;
  kind: "file" | "hls" | "dash" | "mse" | "unknown" | "live";
  filenameStem: string;
  /** true=前端建议名，后台按 C-D 规则解析；false/缺省=用户手动名，仅应用目录规则。 */
  filenameStemIsSuggested?: boolean;
  /** 归属标签页；缺省继承消息级 tabId（供 C-D 解析 pageHost）。 */
  tabId?: number;
  /** HLS / live（录制变体） */
  variantUri?: string | null;
  /** DASH 视频 / 音频 Representation */
  videoRepresentationId?: string | null;
  audioRepresentationId?: string | null;
  /** 仅音频（原格式）；阶段 1 后续批次透传，本批不做轨选择。kind 为 live 时忽略。 */
  audioOnly?: boolean;
}

export interface BulkDownloadMessage {
  type: "BULK_DOWNLOAD";
  tabId: number;
  items: BulkDownloadItem[];
}

export type BulkDownloadResult =
  | { url: string; ok: true; taskId: string; reused?: boolean }
  | { url: string; ok: false; error: string; code?: "LICENSE_REQUIRED" };

export interface BulkDownloadResponse {
  ok: true;
  /** 与请求 items 一一对应，逐条独立回执。 */
  results: BulkDownloadResult[];
}

/** 从包装后的任务读取共享字段，不修改原对象。 */
export function unifiedTaskId(item: UnifiedDownloadTask): string {
  return item.task.id;
}

export function unifiedTaskTabId(item: UnifiedDownloadTask): number {
  return item.task.tabId;
}

export function unifiedTaskSourceUrl(
  item: UnifiedDownloadTask
): string {
  return item.task.sourceUrl;
}

export function unifiedTaskStatus(
  item: UnifiedDownloadTask
): string {
  return item.task.status;
}

export function unifiedTaskError(
  item: UnifiedDownloadTask
): string | undefined {
  return item.task.error;
}

export function unifiedTaskStartedAt(
  item: UnifiedDownloadTask
): number {
  return item.task.startedAt;
}

export function unifiedTaskUpdatedAt(
  item: UnifiedDownloadTask
): number {
  return item.task.updatedAt;
}

/**
 * 已下载字节。DASH 为视频轨加可选音轨之和，其余引擎用任务自身的 `bytes`。
 */
export function unifiedTaskBytes(item: UnifiedDownloadTask): number {
  if (item.kind === "dash") {
    return item.task.video.bytes + (item.task.audio?.bytes ?? 0);
  }

  return item.task.bytes;
}

/**
 * 把引擎状态映射为列表阶段。合并 / 导出进行中优先于「已完成」。
 */
function isSavingExport(item: UnifiedDownloadTask): boolean {
  if (item.kind === "direct") return false;
  if (item.task.export?.status === "saving") return true;
  if (item.kind !== "dash" && item.task.audioExport?.status === "saving") {
    return true;
  }
  return false;
}

export function toTaskListPhase(
  item: UnifiedDownloadTask
): TaskListPhase {
  if (item.kind === "hls-live") {
    const merge = item.task.merge?.status;

    if (merge === "merging") return "merging";
    if (isSavingExport(item)) return "exporting";
    if (item.task.status === "queued") return "queued";
    if (item.task.status === "paused") return "paused";
    if (item.task.status === "failed") return "failed";
    if (item.task.status === "stopped") return "completed";
    return "running";
  }

  if (item.kind === "direct") {
    switch (item.task.status) {
      case "queued":
        return "queued";
      case "downloading":
        return "running";
      case "paused":
        return "paused";
      case "completed":
        return "completed";
      case "failed":
        return "failed";
      case "canceled":
        return "canceled";
    }
  }

  const merge = item.task.merge?.status;

  if (merge === "merging") return "merging";
  if (isSavingExport(item)) return "exporting";

  switch (item.task.status) {
    case "queued":
      return "queued";
    case "downloading":
      return "running";
    case "paused":
      return "paused";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "canceled":
      return "canceled";
    default:
      return "running";
  }
}

/**
 * 从现有字段拼出进度视图。不计算速率或剩余时间。
 */
export function toTaskProgressView(
  item: UnifiedDownloadTask
): TaskProgressView {
  const lastError =
    item.task.error ??
    (item.kind === "direct" ? undefined : item.task.merge?.error) ??
    (item.kind === "direct" ? undefined : item.task.export?.error);

  if (item.kind === "dash") {
    const video = item.task.video;
    const audio = item.task.audio;
    return {
      bytes: unifiedTaskBytes(item),
      completed: video.completed + (audio?.completed ?? 0),
      total: video.total + (audio?.total ?? 0),
      lastError,
    };
  }

  if (item.kind === "hls-live") {
    return {
      bytes: item.task.bytes,
      completed: item.task.segments + item.task.audioSegments,
      lastError,
    };
  }

  if (item.kind === "hls") {
    return {
      bytes: item.task.bytes,
      completed: item.task.completed,
      total: item.task.total,
      lastError,
    };
  }

  return {
    bytes: item.task.bytes,
    totalBytes: item.task.totalBytes,
    lastError,
  };
}
