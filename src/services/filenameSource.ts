/**
 * 单条下载与直播录制的命名来源标记（阶段 1，FE-7 / C-H）。
 *
 * 三处 UI 提交点（卡片下载、直播录制、批量提交）必须显式告诉后台文件名
 * 是「系统建议名」还是「用户手改名」；缺省值按手动名处理以兼容旧调用方。
 */

export interface FilenameStemPayload {
  filenameStem?: string;
  filenameStemIsSuggested?: boolean;
}

/** 草稿为空（或只有空白）视为未手改，仍使用系统建议名。 */
export function isSuggestedFilenameStem(
  draft: string | null | undefined
): boolean {
  return !draft?.trim();
}

/**
 * 组装 `START_*` 消息的文件名字段（C-H）：
 *
 * - 有名 + 建议名 → `{ filenameStem, filenameStemIsSuggested: true }`，后台按 C-D 规则解析；
 * - 有名 + 手改名 → `{ filenameStem, filenameStemIsSuggested: false }`，规则只提供目录；
 * - 文件名为空 → `{}`，交由后台按规则解析，不附带误导性标记。
 */
export function filenameStemPayload(
  stem: string | null | undefined,
  suggested: boolean
): FilenameStemPayload {
  const value = stem?.trim();
  if (!value) return {};
  return { filenameStem: value, filenameStemIsSuggested: suggested };
}
