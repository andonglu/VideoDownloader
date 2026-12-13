/**
 * 媒体列表视图偏好与域名黑名单。
 *
 * 偏好存 chrome.storage.local，Popup 打开时读取；
 * 黑名单按资源 URL 的 hostname 匹配，命中的媒体不再出现在卡片列表。
 */
export interface MediaListViewPrefs {
  /** 隐藏标注为「可能是预览」的条目。 */
  hidePreviews: boolean;
  /** 隐藏已成功保存过的条目（已下载标记）。 */
  hideDownloaded: boolean;
}

export const MEDIA_LIST_VIEW_KEY = "mediaListView";
export const MEDIA_BLACKLIST_KEY = "mediaBlacklistDomains";

export function normalizeMediaListView(raw: unknown): MediaListViewPrefs {
  const value = (raw ?? {}) as Record<string, unknown>;
  return {
    hidePreviews: value.hidePreviews === true,
    hideDownloaded: value.hideDownloaded === true,
  };
}

/** 规范化黑名单：只保留小写 hostname，去重去空。 */
export function normalizeBlacklist(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const host = item.trim().toLowerCase();
    if (host) seen.add(host);
  }
  return [...seen];
}

export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 资源地址的 hostname 是否命中黑名单。 */
export function isBlacklistedMedia(url: string, blacklist: readonly string[]): boolean {
  if (!blacklist.length) return false;
  const host = hostnameOf(url);
  if (!host) return false;
  return blacklist.some((entry) => host === entry || host.endsWith(`.${entry}`));
}
