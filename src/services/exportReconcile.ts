/**
 * 导出（合并产物保存到下载目录）的中断恢复规则。
 *
 * 保存分三步：Offscreen 合并出产物 → 请求 Background 调 Chrome 下载
 * → 等待原生下载终态。重启可能恰好落在「已发起下载但未拿到回执」，
 * 此时既不能当作成功，也不能直接当作失败重试，否则会多出一个文件。
 *
 * 这里只放纯逻辑：状态归一化、文件名匹配、原生下载记录归类与回执判定；
 * 真正调用 `chrome.downloads` 的代码在 Background。
 */

/** 导出状态中参与对账的共享字段 */
interface ExportStateLike {
  status: "saving" | "saved" | "failed" | "unknown";
}

/** 原生下载记录的结构化子集，便于单测构造 */
export interface NativeDownloadRecord {
  id?: number;
  state: "in_progress" | "interrupted" | "complete";
  error?: string;
}

export type ExportReconcileStatus = "saved" | "pending" | "failed";

/** Offscreen 请求 Background 查询某次保存对应的原生下载记录 */
export interface ReconcileMergedExportMessage {
  type: "RECONCILE_MERGED_EXPORT";
  /** 仅用于日志定位 */
  taskId?: string;
  /** 相对下载目录的文件名（与 EXPORT_MERGED_BLOB 一致） */
  filename: string;
  /** 发起保存的时间（毫秒），用于限定查询时间窗 */
  startedAt: number;
}

export interface ReconcileMergedExportResponse {
  status: ExportReconcileStatus;
  error?: string;
  downloadId?: number;
}

/** `EXPORT_MERGED_BLOB` 的回执：pending 表示结果未确认 */
export interface ExportSaveResponse {
  ok?: boolean;
  error?: string;
  pending?: boolean;
}

/**
 * 把持久化的「保存中」归一化为「结果待确认」。
 *
 * 「保存中」只存在于正在保存的进程内；重启后看到它，说明上次保存
 * 已经发起但终态未知，需要交给原生下载对账，而不是直接判失败。
 */
export function toPendingExportState<T extends ExportStateLike>(
  state: T | undefined
): T | undefined {
  if (!state || state.status !== "saving") return state;

  return { ...state, status: "unknown" } as T;
}

/**
 * 把回执映射为导出状态。
 *
 * - `ok`：原生下载已完成；
 * - `pending`（超时等）：下载可能仍在进行，标记待确认；
 * - 其他：明确失败，可重试。
 *
 * 调用方在发送消息本身抛错时也应使用待确认，因为下载可能已经发起。
 */
export function resolveSaveOutcome(
  response: ExportSaveResponse | undefined
): { status: "saved" | "failed" | "unknown"; error?: string } {
  if (response?.ok) return { status: "saved" };

  if (response?.pending) {
    return {
      status: "unknown",
      error: response.error ?? "保存结果未确认，可重试",
    };
  }

  return { status: "failed", error: response?.error ?? "保存失败" };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 构造用于 `chrome.downloads.search({ filenameRegex })` 的正则。
 *
 * Chrome 在重名时会追加 ` (1)` 之类的后缀（conflictAction=uniquify），
 * 因此扩展名之前允许一段可选的去重后缀；只锚定文件名尾部，避免
 * 依赖操作系统的目录分隔符。
 */
export function exportFilenamePattern(filename: string): string {
  const base = filename.split(/[\\/]/).pop() || filename;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";

  return `${escapeRegExp(stem)}(?: \\(\\d+\\))?${escapeRegExp(ext)}$`;
}

/**
 * 归类一次查询到的原生下载记录。
 *
 * 同一时间窗内可能同时存在上一次已完成与本次进行中的记录，
 * 优先按 complete 判定成功，避免重复保存。
 */
export function classifyReconcileDownloads(
  records: NativeDownloadRecord[]
): ReconcileMergedExportResponse {
  const completed = records.find((item) => item.state === "complete");

  if (completed) {
    return { status: "saved", downloadId: completed.id };
  }

  const pending = records.find((item) => item.state === "in_progress");

  if (pending) {
    return { status: "pending", downloadId: pending.id };
  }

  const interrupted = records.find(
    (item) => item.state === "interrupted"
  );

  if (interrupted) {
    return {
      status: "failed",
      downloadId: interrupted.id,
      error: interrupted.error || "下载被中断，可重试保存",
    };
  }

  return { status: "failed", error: "未找到保存记录，可重试保存" };
}