/** 视频资源类型；mse 为无清单的 MSE 单文件分片（V0.4.1） */
import { t } from "../services/uiI18n";

export type VideoKind = "file" | "hls" | "dash" | "mse" | "unknown";

/** 资源发现来源 */
export type VideoSource = "video-element" | "performance" | "network";

/** 文件大小可信度 */
export type SizeStatus = "known" | "estimated" | "unknown";

export interface DetectedVideo {
  /** 稳定 ID */
  id: string;

  /** 资源地址，保留查询参数 */
  url: string;

  /** 资源类型 */
  kind: VideoKind;

  /** 已确认有有限长度的 FLV 文件。 */
  format?: "flv";

  /** MSE 分片的轨道类型；探测成功时提供。 */
  mseTrack?: "video" | "audio";

  /** MSE 分片的编码字符串，如 avc1.64001f。 */
  codecs?: string;

  /** MSE 探测失败说明；存在时该分片不可下载。 */
  mseError?: string;

  /** 发现来源，可以有多个 */
  sources: VideoSource[];

  /** 视频分辨率 */
  width?: number;
  height?: number;

  /** 视频时长，单位秒 */
  duration?: number;

  /** 文件大小，单位字节 */
  sizeBytes?: number;

  /** 大小可信度 */
  sizeStatus: SizeStatus;

  /** 媒体对应的标题；null 表示同一资源出现互相冲突的标题。 */
  videoTitle?: string | null;

  /** 仅在页面标题可归属到这条资源时提供。 */
  filenamePageTitle?: string;

  /** 页面标题 */
  pageTitle: string;

  /** 卡片缩略图地址：video poster / 预览图 / og:image 一类，取不到则缺省用占位图。 */
  thumbnailUrl?: string;

  /** 明显短于正片的预览/广告候选：仅排序降权并标注，绝不自动删除。 */
  previewSuspect?: boolean;

  /** 首次发现时间 */
  detectedAt: number;

  /** 最近更新时间 */
  updatedAt: number;
}

export interface VideoQueryResponse {
  type: "VIDEOS_FOUND";
  videos: DetectedVideo[];
  pageUrl: string;
  documentId?: string;
  pageTitle: string;
  /** 页面用 blob: 地址喂流（MSE 播放），被动检测拿不到真实资源地址。 */
  msePlayback?: boolean;
  /** 页面存在 video 元素（可能是流媒体页），被动检测为空时值得提示开启网络识别。 */
  hasVideoElement?: boolean;
  /** 页面级缩略图（poster / 预览图 / og:image），供没有专属封面的卡片兜底。 */
  pageThumbUrl?: string;
  updatedAt: number;
}

export interface TabVideosUpdatedMessage {
  type: "TAB_VIDEOS_UPDATED";
  tabId: number;
  response: VideoQueryResponse;
}

/** 跨标签页媒体快照（阶段 1 C-A）：只读、纯内存，Worker 重启后为空。 */
export interface AllTabMediaEntry {
  tabId: number;
  pageUrl: string;
  pageTitle: string;
  videos: DetectedVideo[];
  updatedAt: number;
}

export interface GetAllTabMediaMessage {
  type: "GET_ALL_TAB_MEDIA";
}

export interface GetAllTabMediaResponse {
  ok: true;
  /** Background 本次启动时间；UI 据此判断快照是否已被 Worker 重启重置。 */
  sessionStartedAt: number;
  tabs: AllTabMediaEntry[];
}

export interface VideoSizeResponse {
  ok: boolean;
  url: string;
  sizeBytes?: number;
  sizeStatus: SizeStatus;
  error?: string;
}

/** URL 标准化：去掉 fragment，但保留查询参数 */
export function normalizeUrl(url: string): string | null {
  if (!url) return null;

  try {
    const parsed = new URL(url, location.href);

    if (!["http:", "https:"].includes(parsed.protocol)) {
      return null;
    }

    parsed.hash = "";
    return parsed.href;
  } catch {
    return null;
  }
}

/** 通过 URL 推断资源类型 */
export function kindFromUrl(url: string): VideoKind {
  try {
    const pathname = new URL(url, location.href)
      .pathname.toLowerCase();

    if (pathname.endsWith(".m3u8")) return "hls";
    if (pathname.endsWith(".mpd")) return "dash";

    if (
      /\.(mp4|m4v|webm|mov|mkv|ogv)$/.test(pathname)
    ) {
      return "file";
    }

    return "unknown";
  } catch {
    return "unknown";
  }
}

/** 从 URL 生成稳定 ID */
export function stableId(url: string): string {
  let hash = 2166136261;

  for (let i = 0; i < url.length; i++) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  return `v-${(hash >>> 0).toString(36)}-${url.length}`;
}

const MEDIA_SUFFIX = /\.(mp4|m4v|webm|mov|mkv|ogv|m3u8|mpd|flv|ts|m4s|m4a|mp3|aac|bin)$/i;

export function cleanFilenameStem(value: unknown): string {
  if (typeof value !== "string") return "";
  const safe = value.trim().replace(/[. ]+$/, "").replace(MEDIA_SUFFIX, "")
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/^[. ]+|[. ]+$/g, "");
  let stem = "";
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const char of safe) {
    bytes += encoder.encode(char).length;
    if (bytes > 180) break;
    stem += char;
  }
  stem = stem.replace(/[. ]+$/, "");
  return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i.test(stem) ? `_${stem}` : stem;
}

function urlFilenamePart(url: string): string {
  try {
    const part = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    try { return decodeURIComponent(part); } catch { return part; }
  } catch {
    return "";
  }
}

/** 页面标题尾部的「分隔符 + 站点名」后缀，如 `_哔哩哔哩_bilibili`、` - YouTube`。 */
const PAGE_TITLE_SITE_SUFFIX =
  /\s*[-_|–—/·]\s*(?:哔哩哔哩(?:_bilibili)?|bilibili|YouTube|抖音|微博|西瓜视频|好看视频|腾讯视频|爱奇艺|优酷|知乎|小红书|Vimeo|Twitch|TikTok|X|MissAV|missav\.ws)\s*$/i;

/** 去掉页面标题尾部的网站后缀；未命中或去除后为空时保留原样。 */
export function stripPageTitleSuffix(title: string): string {
  const stripped = title.replace(PAGE_TITLE_SITE_SUFFIX, "").trim();
  return stripped || title.trim();
}

export function suggestedFilenameStem(video: Pick<DetectedVideo, "url" | "videoTitle" | "filenamePageTitle">): string {
  return cleanFilenameStem(video.videoTitle) ||
    cleanFilenameStem(video.filenamePageTitle ? stripPageTitleSuffix(video.filenamePageTitle) : video.filenamePageTitle) ||
    cleanFilenameStem(urlFilenamePart(video.url)) || "video";
}

/** 直链不转码：扩展名来自已确认格式或资源 URL，而不是用户输入。 */
export function fileNameFromUrl(
  url: string,
  kind: VideoKind,
  extension?: "flv",
  filenameStem = suggestedFilenameStem({ url })
): string {
  const suffix = urlFilenamePart(url).match(MEDIA_SUFFIX)?.[1].toLowerCase();
  const inferred = kind === "hls" ? "m3u8" : kind === "dash" ? "mpd" : kind === "file" || kind === "mse" ? "mp4" : "bin";
  // MSE 分片的 .m4s 只是传输后缀，导出为 fMP4，不沿用 URL 后缀
  const ext = extension ?? (kind === "mse" ? inferred : suffix ?? inferred);
  return `${filenameStem}.${ext}`;
}

/** 格式化文件大小 */
export function formatFileSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return t("未知大小");
  }

  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  }

  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
