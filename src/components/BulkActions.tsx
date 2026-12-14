/**
 * 批量操作条与结果汇总（阶段 1，FE-2 / FE-6）。
 *
 * 纯展示组件：选择集合、提交与重试都由 App 负责。
 */
import { useState } from "react";

import type { BulkFailure, BulkOutcome } from "../services/bulkSelection";
import { normalizeErrorMessage } from "../services/taskProgress";
import { t } from "../services/uiI18n";

export interface BulkActionBarProps {
  vodCount: number;
  liveCount: number;
  /** 当前可见且可勾选的条目数；为 0 时只显示计数（若已有选择）。 */
  selectableCount: number;
  allVisibleSelected: boolean;
  busy: boolean;
  /** 已按 `url + kind` 折叠掉的重复选择数（C-B 第 7 条）。 */
  duplicateCount?: number;
  onToggleSelectAll: () => void;
  onDownload: () => void;
  onClear: () => void;
}

export function BulkActionBar({
  vodCount,
  liveCount,
  selectableCount,
  allVisibleSelected,
  busy,
  duplicateCount = 0,
  onToggleSelectAll,
  onDownload,
  onClear,
}: BulkActionBarProps) {
  const total = vodCount + liveCount;
  if (total === 0 && selectableCount === 0) return null;

  return (
    <div
      className="bulk-action-bar"
      data-bulk-action-bar
      role="toolbar"
      aria-label={t("批量下载操作", "Bulk download actions")}
    >
      <span className="bulk-action-count">
        {t("已选 ")}
        <strong>{total}</strong>
        {t(" 条")}
        <span className="bulk-action-split">
          {t("点播 ")}
          {vodCount}
          {t(" · 直播 ")}
          {liveCount}
        </span>
        {duplicateCount > 0 && (
          <span className="bulk-action-merged" data-bulk-merged>
            {t("已合并 ")}
            <strong>{duplicateCount}</strong>
            {t(" 条重复")}
          </span>
        )}
      </span>
      <div className="bulk-action-buttons">
        <button
          type="button"
          disabled={busy || selectableCount === 0}
          onClick={onToggleSelectAll}
        >
          {allVisibleSelected ? t("取消全选", "Deselect all") : t("全选", "Select all")}
        </button>
        <button
          type="button"
          className="bulk-download-btn"
          disabled={busy || total === 0}
          onClick={onDownload}
        >
          {busy ? t("提交中…", "Submitting…") : t("下载所选", "Download selected")}
        </button>
        <button type="button" disabled={busy || total === 0} onClick={onClear}>
          {t("取消选择", "Clear selection")}
        </button>
      </div>
    </div>
  );
}

const KIND_LABEL: Record<BulkFailure["kind"], string> = {
  file: "MP4/WebM",
  hls: "HLS",
  dash: "DASH",
  mse: t("MSE 分片"),
  unknown: t("未知类型"),
  live: t("直播"),
};

export interface BulkResultSummaryProps {
  outcome: BulkOutcome;
  busy: boolean;
  onRetry: (failure: BulkFailure) => void;
  onDismiss: () => void;
  /** 单测 / 调试用：首次渲染即展开失败详情。 */
  defaultExpanded?: boolean;
}

export function BulkResultSummary({
  outcome,
  busy,
  onRetry,
  onDismiss,
  defaultExpanded = false,
}: BulkResultSummaryProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const { created, reused, failed, merged } = outcome;

  return (
    <div className="bulk-result" data-bulk-result role="status">
      <div className="bulk-result-head">
        <span className="bulk-result-text">
          {t("批量结果：新建 ")}
          <strong className="bulk-result-ok">{created}</strong>
          {t(" / 已存在（复用） ")}
          <strong className="bulk-result-reused">{reused}</strong>
          {t(" / 失败 ")}
          <strong className="bulk-result-failed">{failed.length}</strong>
          {merged > 0 && (
            <span className="bulk-result-merged">
              {t("（提交前已合并 ")}
              {merged}
              {t(" 条重复）")}
            </span>
          )}
        </span>
        <div className="bulk-result-actions">
          {failed.length > 0 && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? t("收起失败详情", "Hide failures") : t("展开失败详情", "Show failures")}
            </button>
          )}
          <button
            type="button"
            className="bulk-result-close"
            aria-label={t("关闭汇总", "Dismiss summary")}
            title={t("关闭汇总", "Dismiss summary")}
            onClick={onDismiss}
          >
            ×
          </button>
        </div>
      </div>

      {failed.length > 0 && expanded && (
        <ul className="bulk-result-failures">
          {failed.map((failure) => (
            <li key={failure.key} data-bulk-failure data-bulk-kind={failure.kind}>
              <div className="bulk-failure-title" title={failure.url}>
                <span className="bulk-failure-kind">{KIND_LABEL[failure.kind] ?? failure.kind}</span>
                {failure.item.filenameStem || failure.url}
              </div>
              <div className="bulk-failure-error">
                {failure.code === "LICENSE_REQUIRED" && (
                  <span className="bulk-failure-code">{t("需会员", "Member only")}</span>
                )}
                {normalizeErrorMessage(failure.error)}
              </div>
              <button type="button" disabled={busy} onClick={() => onRetry(failure)}>
                {t("重试", "Retry")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
