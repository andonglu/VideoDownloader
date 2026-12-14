/**
 * 统一下载路径（CORE-4 / C-F）。
 *
 * 所有产物（直链、HLS 主文件与音轨、DASH 主文件与音轨、直播单文件与分卷）
 * 都经 `buildDownloadPath` 生成 `chrome.downloads.download` 的 filename，
 * 不再硬编码 `VideoDownloader/` 前缀。
 *
 * 纯函数：不读 `chrome.storage`、不碰 DOM；目录由调用方（Background）
 * 解析后传入。
 */
import { cleanFilenameStem } from "../types/video";

/** 未配置目录时的默认子目录。 */
export const DEFAULT_DOWNLOAD_FOLDER = "VideoDownloader";

const MAX_FOLDER_LENGTH = 512;
const MAX_EXT_LENGTH = 16;
const ILLEGAL_FOLDER_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/;

/**
 * 目录归一化：仅接受 Downloads 下的相对子目录。
 * 绝对路径、盘符、`..`、非法字符与空值返回 null（由调用方回落默认目录）。
 */
export function normalizeDownloadFolder(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  if (/^[\\/]/.test(trimmed) || /^[a-zA-Z]:/.test(trimmed)) return null;
  if (ILLEGAL_FOLDER_CHARS.test(trimmed)) return null;

  const segments = trimmed.split(/[\\/]+/);
  const cleaned: string[] = [];
  for (const segment of segments) {
    const part = segment.trim().replace(/^[. ]+/, "").replace(/[. ]+$/, "");
    if (!part || part === "." || part === "..") return null;
    cleaned.push(part);
  }

  const folder = cleaned.join("/");
  return folder.length > MAX_FOLDER_LENGTH ? null : folder;
}

/**
 * 扩展名归一化：去掉前导点与非字母数字字符。
 *
 * 空扩展名返回空串，调用方据此生成无扩展名的文件名（直链可能没有后缀）。
 */
function normalizeExtension(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .replace(/^\.+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, MAX_EXT_LENGTH);
}

/**
 * 生成 `chrome.downloads.download` 使用的相对路径：`folder/stem.ext`。
 *
 * - 目录非法或为空 → 回落 `VideoDownloader`；
 * - 文件名主体清洗后为空 → 回落 `video`；
 * - 扩展名为空 → 不追加点号，避免产生 `name.` 之类的空后缀。
 */
export function buildDownloadPath(input: {
  folder?: unknown;
  stem?: unknown;
  ext?: unknown;
}): string {
  const folder = normalizeDownloadFolder(input.folder) ?? DEFAULT_DOWNLOAD_FOLDER;
  const stem = cleanFilenameStem(input.stem) || "video";
  const ext = normalizeExtension(input.ext);

  return ext ? `${folder}/${stem}.${ext}` : `${folder}/${stem}`;
}
