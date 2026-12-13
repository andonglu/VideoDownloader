import {
  kindFromUrl,
  normalizeUrl,
  stableId,
  type DetectedVideo,
  type VideoSource,
} from "../types/video";
import { manifestLikeKindFromUrl } from "./networkMediaDetection";

const resourceCache = new Map<string, DetectedVideo>();

const MEDIA_RESOURCE_RE =
  /\.(mp4|m4v|webm|mov|mkv|ogv|m3u8|mpd)$/i;

function mergeVideo(
  old: DetectedVideo | undefined,
  incoming: DetectedVideo
): DetectedVideo {
  if (!old) return incoming;

  const sources: VideoSource[] = [
    ...new Set([...old.sources, ...incoming.sources]),
  ];

  const incomingSizeIsBetter =
    incoming.sizeStatus === "known" ||
    (
      old.sizeStatus !== "known" &&
      incoming.sizeStatus === "estimated"
    );

  return {
    ...old,
    ...incoming,

    id: old.id,
    url: old.url,
    sources,

    width: incoming.width || old.width,
    height: incoming.height || old.height,
    duration: incoming.duration ?? old.duration,

    sizeBytes: incomingSizeIsBetter
      ? incoming.sizeBytes
      : old.sizeBytes,

    sizeStatus: incomingSizeIsBetter
      ? incoming.sizeStatus
      : old.sizeStatus,

    detectedAt: old.detectedAt,
    updatedAt: Date.now(),
  };
}

function createVideo(
  url: string,
  source: VideoSource,
  metadata?: {
    width?: number;
    height?: number;
    duration?: number;
    sizeBytes?: number;
  }
): DetectedVideo | null {
  const normalized = normalizeUrl(url);

  if (!normalized) return null;

  const kind = kindFromUrl(normalized);

  // 只匹配路径后缀，避免查询参数里的 .mp4 等让 FLV 直播混入。
  // 无标准后缀时，路径/查询里明确像 HLS/DASH 清单的地址也保留，
  // 交给 Background 拉取并解析确认（确认失败不网络发卡，卡片详情会显示解析结果）。
  if (!MEDIA_RESOURCE_RE.test(new URL(normalized).pathname)) {
    const manifestKind = manifestLikeKindFromUrl(normalized);
    if (!manifestKind) return null;
  }

  const effectiveKind = kind === "unknown" ? manifestLikeKindFromUrl(normalized) ?? kind : kind;

  const now = Date.now();

  const sizeBytes =
    metadata?.sizeBytes && metadata.sizeBytes > 0
      ? metadata.sizeBytes
      : undefined;

  return {
    id: stableId(normalized),
    url: normalized,
    kind: effectiveKind,
    sources: [source],

    width: metadata?.width || undefined,
    height: metadata?.height || undefined,
    duration:
      metadata?.duration !== undefined &&
      Number.isFinite(metadata.duration) &&
      metadata.duration >= 0
        ? metadata.duration
        : undefined,

    sizeBytes,
    sizeStatus: sizeBytes ? "estimated" : "unknown",

    pageTitle: document.title,
    detectedAt: now,
    updatedAt: now,
  };
}

function addVideo(
  url: string,
  source: VideoSource,
  metadata?: {
    width?: number;
    height?: number;
    duration?: number;
    sizeBytes?: number;
  }
) {
  const video = createVideo(url, source, metadata);

  if (!video) return;

  const old = resourceCache.get(video.url);

  resourceCache.set(
    video.url,
    mergeVideo(old, video)
  );
}

function addTitle(titles: Map<string, string | null>, url: string, value: unknown) {
  const normalized = normalizeUrl(url);
  const title = typeof value === "string" ? value.trim().slice(0, 512) : "";
  if (!normalized || !title) return;
  const previous = titles.get(normalized);
  titles.set(normalized, previous === undefined || previous === title ? title : null);
}

function structuredVideoTitles(): Map<string, string | null> {
  const titles = new Map<string, string | null>();
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    const text = script.textContent;
    if (!text || text.length > 256_000) continue;
    try {
      const pending: unknown[] = [JSON.parse(text)];
      while (pending.length) {
        const node = pending.pop();
        if (!node || typeof node !== "object") continue;
        const entry = node as Record<string, unknown>;
        const types = Array.isArray(entry["@type"]) ? entry["@type"] : [entry["@type"]];
        if (types.some((type) => typeof type === "string" && /^(?:https?:\/\/schema\.org\/)?VideoObject$/.test(type))) {
          for (const url of Array.isArray(entry.contentUrl) ? entry.contentUrl : [entry.contentUrl]) {
            if (typeof url === "string") addTitle(titles, url, entry.name);
          }
        }
        for (const child of Object.values(entry)) {
          if (child && typeof child === "object") pending.push(child);
        }
      }
    } catch {
      // 忽略无效的页面元数据。
    }
  }
  return titles;
}

/** 第一层：扫描当前文档与可访问的开放 Shadow DOM，不跨 iframe。 */
export function scanVideoElements(onShadowRoot?: (root: ShadowRoot) => void) {
  const scopes: (Document | ShadowRoot)[] = [document];
  const titles = new Map<string, string | null>();
  const thumbs = new Map<string, string>();
  let msePlayback = false;
  let hasVideoElement = false;

  for (let index = 0; index < scopes.length; index++) {
    for (const element of scopes[index].querySelectorAll("*")) {
      const shadowRoot = element.shadowRoot;
      if (shadowRoot) {
        scopes.push(shadowRoot);
        onShadowRoot?.(shadowRoot);
      }

      if (!(element instanceof HTMLVideoElement)) continue;
      hasVideoElement = true;

      const url = element.currentSrc || element.src;
      const title = element.getAttribute("title")?.trim() || element.getAttribute("aria-label");
      const poster = element.getAttribute("poster")?.trim();

      if (url && !url.startsWith("blob:")) {
        addTitle(titles, url, title);
        if (poster) addThumb(thumbs, url, poster);
        addVideo(url, "video-element", {
          width: element.videoWidth,
          height: element.videoHeight,
          duration: element.duration,
        });
      } else if (url.startsWith("blob:")) {
        // blob: 地址说明页面用 MSE 自行喂流，被动检测拿不到真实资源地址。
        msePlayback = true;
      }

      element.querySelectorAll("source").forEach((source) => {
        if (source.src && !source.src.startsWith("blob:")) {
          addVideo(source.src, "video-element");
        }
      });
    }
  }
  return { titles, thumbs, msePlayback, hasVideoElement };
}

function addThumb(thumbs: Map<string, string>, url: string, value: string) {
  const normalized = normalizeUrl(url);
  if (!normalized || !value) return;
  try {
    const absolute = new URL(value, location.href).href;
    if (!thumbs.has(normalized)) thumbs.set(normalized, absolute);
  } catch {
    // 非法缩略图地址忽略
  }
}

/** 页面级缩略图兜底：video poster 之外，再取预览图、og:image、link 缩略图等通用来源。 */
export function pageThumbnail(): string | undefined {
  const safeAttr = (node: unknown, name: string): string | null | undefined =>
    node && typeof (node as Element).getAttribute === "function"
      ? (node as Element).getAttribute(name)
      : undefined;
  try {
    if (typeof document.querySelectorAll !== "function" || typeof document.querySelector !== "function") {
      return undefined;
    }
    const candidates: (string | null | undefined)[] = [];
    for (const video of document.querySelectorAll("video[poster]")) {
      candidates.push(safeAttr(video, "poster"));
    }
    for (const node of document.querySelectorAll("[data-thumb]")) {
      candidates.push(safeAttr(node, "data-thumb"));
    }
    for (const selector of [
      'meta[property="og:image:secure_url"]',
      'meta[property="og:image"]',
      'meta[name="twitter:image"]',
      'meta[itemprop="thumbnailUrl"]',
      'link[rel="image_src"]',
    ]) {
      const node = document.querySelector(selector);
      candidates.push(safeAttr(node, "content") ?? safeAttr(node, "href"));
    }
    for (const value of candidates) {
      if (!value || !value.trim()) continue;
      try {
        const absolute = new URL(value.trim(), location.href).href;
        if (absolute.startsWith("http:") || absolute.startsWith("https:")) return absolute;
      } catch {
        // 尝试下一个
      }
    }
  } catch {
    // 缩略图采集失败不影响视频检测
  }
  return undefined;
}

/** 第二层：扫描 Performance 资源 */
export function scanPerformanceResources(
  minStartTime = 0
) {
  const entries =
    performance.getEntriesByType("resource") as PerformanceResourceTiming[];

  for (const entry of entries) {
    if (entry.startTime < minStartTime) continue;

    // addVideo 统一按 URL 路径过滤，不把 ts/m4s 分片作为独立视频。
    const size =
      entry.encodedBodySize > 0
        ? entry.encodedBodySize
        : entry.transferSize > 0
          ? entry.transferSize
          : undefined;

    addVideo(entry.name, "performance", {
      sizeBytes: size,
    });
  }
}

/** 扫描并返回当前页面的完整资源集合 */
export function collectVideos(
  minStartTime = 0,
  onShadowRoot?: (root: ShadowRoot) => void
): { videos: DetectedVideo[]; msePlayback: boolean; hasVideoElement: boolean } {
  scanPerformanceResources(minStartTime);
  const { titles: elementTitles, thumbs, msePlayback, hasVideoElement } = scanVideoElements(onShadowRoot);
  const structuredTitles = structuredVideoTitles();
  const fallbackThumb = pageThumbnail();

  const videos = Array.from(resourceCache.values(), (video) => ({
    ...video,
    videoTitle: elementTitles.has(video.url) ? elementTitles.get(video.url) : structuredTitles.get(video.url),
    ...(thumbs.get(video.url) ?? fallbackThumb
      ? { thumbnailUrl: thumbs.get(video.url) ?? fallbackThumb }
      : {}),
  })).sort((a, b) => b.detectedAt - a.detectedAt);

  return { videos, msePlayback, hasVideoElement };
}

/** SPA 路由切换时清理旧页面 */
export function resetDetector() {
  resourceCache.clear();
}
