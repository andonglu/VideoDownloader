export interface NetworkMediaTarget {
  tabId: number;
  documentId: string;
  enabledAt: number;
}

type MediaResponse =
  | { kind: "hls" | "dash"; mimeType: string; /** 仅凭 URL 特征命中的候选：必须拉取并解析清单确认后才可发卡 */ confirm?: boolean }
  | { kind: "file"; format: "flv"; mimeType: string; sizeBytes: number }
  /** MSE 无清单分片：轨道类型、时长由探测阶段读取资源前缀决定 */
  | { kind: "mse"; sizeBytes: number };

export type NetworkMediaCandidate = MediaResponse & {
  url: string;
  tabId: number;
  frameId: number;
  documentId: string;
  topDocumentId: string;
  detectedAt: number;
};

export type NetworkMediaStopReason =
  | "disabled" | "switched" | "navigation" | "tab-closed" | "permission-removed" | "stale-session";

export interface NetworkMediaDetection {
  /** The caller obtains optional permission in the popup before enabling. */
  enable(tabId: number, documentId: string): Promise<NetworkMediaTarget | null>;
  /** If tabId is supplied, leave another tab's active target untouched. */
  disable(tabId?: number): Promise<void>;
  getTarget(): Promise<NetworkMediaTarget | null>;
}

interface Callbacks {
  /** Recheck isSessionCurrent immediately before committing an asynchronous aggregation. */
  onCandidate(candidate: NetworkMediaCandidate, isSessionCurrent: () => boolean): void;
  onClear(target: NetworkMediaTarget, reason: NetworkMediaStopReason): void;
}

type Browser = Pick<typeof chrome, "permissions" | "storage" | "tabs" | "webNavigation" | "webRequest">;

// Older @types/chrome releases omit these runtime fields on webRequest events.
type RequestEvent = chrome.webRequest.ResourceRequest & {
  documentId?: string;
  documentLifecycle?: string;
};

const SESSION_KEY = "networkMediaDetectionTarget";
const PERMISSION = { permissions: ["webRequest"] };
const FILTER: chrome.webRequest.RequestFilter = {
  urls: ["http://*/*", "https://*/*"],
  types: ["xmlhttprequest", "media", "other"],
};
const MAX_PENDING = 512;
const REQUEST_TTL_MS = 15_000;
const HLS_MIMES = new Set([
  "application/vnd.apple.mpegurl", "application/x-mpegurl", "application/mpegurl", "audio/mpegurl", "audio/x-mpegurl",
]);
/** 低于此大小的分段响应不是整条媒体轨，避免把分片文件当成候选 */
const MSE_MIN_TOTAL = 1024 * 1024;
const MSE_MIMES = new Set(["video/mp4", "audio/mp4", "application/mp4"]);

function httpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * URL 层面的 HLS/DASH 清单特征（与 MIME 无关，通用规则）：
 * - 路径以 .m3u8 / .mpd 结尾（无 MIME 时也可能成立）
 * - 路径或查询里明确出现 m3u8 / hls 清单段
 * - /api/playlist/master/ 一类主清单路径
 * 命中只表示「值得拉取确认」，不代表一定是可下载视频。
 */
export function manifestLikeKindFromUrl(value: string): "hls" | "dash" | null {
  const parsed = httpUrl(value);
  if (!parsed) return null;
  const path = parsed.pathname.toLowerCase();
  if (/\.(ts|m2ts|m4s|cmfv|cmfa|aac|mp4|m4a|webm|mov|mkv|ogv|flv)$/.test(path)) return null;
  if (/\.m3u8$/.test(path)) return "hls";
  if (/\.mpd$/.test(path)) return "dash";
  if (/\/api\/playlist\/master\//.test(path)) return "hls";
  if (/[?&][^&]*m3u8/i.test(parsed.search) || /(^|\/)playlist[^/]*\.m3u8/i.test(path) ||
      /(^|\/)[^/?]*\.m3u8/i.test(path)) return "hls";
  // URL 任意位置单独出现的 hls 片段（如 /hls/、?hls=1、-hls-master），与 Video DownloadHelper 对齐
  if (/(^|[^a-z])hls([^a-z]|$)/i.test(path + parsed.search)) return "hls";
  if (/[?&][^&]*\.mpd/i.test(parsed.search) || /manifest[^/?]*\.mpd/i.test(path)) return "dash";
  return null;
}

function header(headers: chrome.webRequest.HttpHeader[], name: string): string | undefined | null {
  const matches = headers.filter((entry) => entry.name.toLowerCase() === name);
  if (matches.length === 0) return undefined;
  return matches.length === 1 && typeof matches[0].value === "string" ? matches[0].value.trim() : null;
}

function positiveLength(value: string | undefined | null): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** MSE 分片的资源总长：分段响应带显式总长（≥ 1 MiB），且路径为 .m4s 或 MIME 为 fMP4 */
function mseSize(pathname: string, mimeType: string | undefined, range: string | undefined | null): number | null {
  const total = positiveLength(range?.match(/^bytes \d+-\d+\/(\d+)$/i)?.[1]);
  if (total === null || total < MSE_MIN_TOTAL) return null;
  return /\.m4s$/i.test(pathname) || (mimeType !== undefined && MSE_MIMES.has(mimeType)) ? total : null;
}

/** MIME is a signal for the existing downloaders, not a substitute for parsing. */
export function classifyNetworkMediaResponse(
  details: Pick<chrome.webRequest.WebResponseHeadersDetails, "url" | "method" | "statusCode" | "responseHeaders">,
): MediaResponse | null {
  const { method, url, statusCode, responseHeaders = [] } = details;
  const parsed = httpUrl(url);
  if (method !== "GET" || !parsed || (statusCode !== 200 && statusCode !== 206)) return null;
  const mimeType = header(responseHeaders, "content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (statusCode === 206) {
    const sizeBytes = mseSize(parsed.pathname, mimeType, header(responseHeaders, "content-range"));
    if (sizeBytes !== null) return { kind: "mse", sizeBytes };
  }
  if (/\.(?:ts|m2ts|m4s|cmfv|cmfa|aac|mp4|m4a|webm)$/i.test(parsed.pathname)) return null;

  const range = header(responseHeaders, "content-range");
  if (!mimeType) {
    // 没有 Content-Type 时，凭 URL 特征给出「待确认」候选；发布前必须拉取并解析清单。
    if (statusCode === 200 && range === undefined) {
      const kind = manifestLikeKindFromUrl(url);
      if (kind) return { kind, mimeType: "", confirm: true };
    }
    return null;
  }
  if (statusCode === 200 && range === undefined) {
    if (HLS_MIMES.has(mimeType)) return { kind: "hls", mimeType };
    if (mimeType === "application/dash+xml") return { kind: "dash", mimeType };
    // Content-Type 不是清单 MIME（text/plain、octet-stream 等），但地址明确像清单：
    // 交给待确认候选，发布前必须拉取并解析成功。
    const kind = manifestLikeKindFromUrl(url);
    if (kind) return { kind, mimeType, confirm: true };
  }
  // A .flv suffix does not make generic MIME evidence of an FLV file.
  if (mimeType !== "video/x-flv" && mimeType !== "video/flv") return null;

  const encoding = header(responseHeaders, "content-encoding");
  if (header(responseHeaders, "transfer-encoding") !== undefined ||
      (encoding !== undefined && encoding?.toLowerCase() !== "identity")) return null;

  const lengthHeader = header(responseHeaders, "content-length");
  const length = positiveLength(lengthHeader);
  if (statusCode === 200) {
    return range === undefined && length !== null ? { kind: "file", format: "flv", mimeType, sizeBytes: length } : null;
  }

  // Accept an explicit finite total only when this response covers the entire FLV.
  const match = range?.match(/^bytes 0-(\d+)\/(\d+)$/i);
  const total = positiveLength(match?.[2]);
  return match && total !== null && Number(match[1]) === total - 1 &&
    (lengthHeader === undefined || length === total)
    ? { kind: "file", format: "flv", mimeType, sizeBytes: total } : null;
}

function isTarget(value: unknown): value is NetworkMediaTarget {
  if (!value || typeof value !== "object") return false;
  const { tabId, documentId, enabledAt } = value as Partial<NetworkMediaTarget>;
  return typeof tabId === "number" && Number.isSafeInteger(tabId) && tabId >= 0 &&
    typeof documentId === "string" && documentId.length > 0 &&
    typeof enabledAt === "number" && Number.isFinite(enabledAt) && enabledAt > 0;
}

interface PendingRequest {
  target: NetworkMediaTarget;
  url: string;
  frameId: number;
  documentId: string;
  startedAt: number;
  activeAtStart: Promise<boolean>;
}

/** Call once, synchronously at background module load, to register wake-up listeners. */
export function registerNetworkMediaDetection(callbacks: Callbacks, api: Browser = chrome): NetworkMediaDetection {
  let target: NetworkMediaTarget | null = null;
  let ready = false;
  let removeNetworkListeners: (() => void) | undefined;
  // A null request marks an observed redirect; never restart tracking that chain during its TTL.
  const pending = new Map<string, { request: PendingRequest | null; expiresAt: number }>();
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  function expirePending(now: number): void {
    for (const [id, entry] of pending) {
      if (entry.expiresAt <= now) pending.delete(id);
    }
  }

  function scheduleExpiry(): void {
    if (expiryTimer !== undefined || pending.size === 0) return;
    const first = pending.values().next().value!;
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      expirePending(Date.now());
      scheduleExpiry();
    }, Math.max(0, first.expiresAt - Date.now()));
  }

  function track(id: string, request: PendingRequest | null, now: number): void {
    const expiresAt = pending.get(id)?.expiresAt ?? now + REQUEST_TTL_MS;
    pending.set(id, { request, expiresAt });
    scheduleExpiry();
  }

  async function hasPermission(): Promise<boolean> {
    return api.permissions.contains(PERMISSION).catch(() => false);
  }

  async function isActiveDocument(tabId: number, documentId: string): Promise<boolean> {
    const frame = await api.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
    return !!frame && frame.documentId === documentId && frame.documentLifecycle === "active" &&
      !frame.errorOccurred && !!httpUrl(frame.url);
  }

  async function ownsFrame(owner: NetworkMediaTarget, frameId: number, documentId: string): Promise<boolean> {
    if (frameId === 0) return documentId === owner.documentId && isActiveDocument(owner.tabId, documentId);
    const frames = await api.webNavigation.getAllFrames({ tabId: owner.tabId }).catch(() => null);
    if (!frames) return false;
    // Check the whole active ancestry; matching a detached/reused frame number is not enough.
    const byId = new Map(frames.map((frame) => [frame.frameId, frame]));
    for (let remaining = frames.length; remaining > 0; remaining--) {
      const frame = byId.get(frameId);
      if (!frame || frame.documentId !== documentId || frame.documentLifecycle !== "active" || frame.errorOccurred) return false;
      if (frameId === 0) return documentId === owner.documentId && !!httpUrl(frame.url);
      if (!frame.parentDocumentId) return false;
      frameId = frame.parentFrameId;
      documentId = frame.parentDocumentId;
    }
    return false;
  }

  function end(reason: NetworkMediaStopReason, matches: (owner: NetworkMediaTarget) => boolean): boolean {
    if (!target || !matches(target)) return false;
    const old = target;
    target = null;
    pending.clear();
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    callbacks.onClear({ ...old }, reason);
    return true;
  }

  const init = Promise.resolve().then(async () => {
    const stored: unknown = (await api.storage.session.get(SESSION_KEY))[SESSION_KEY];
    if (stored === undefined) return;
    if (isTarget(stored) && await hasPermission() &&
        await isActiveDocument(stored.tabId, stored.documentId) && attachNetworkListeners()) {
      target = { tabId: stored.tabId, documentId: stored.documentId, enabledAt: stored.enabledAt };
    } else {
      await api.storage.session.remove(SESSION_KEY);
      if (isTarget(stored)) callbacks.onClear(stored, "stale-session");
    }
  }).catch(() => { /* No session state is activated when restoration fails. */ }).finally(() => { ready = true; });
  let control: Promise<unknown> = init;

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = control.then(operation);
    control = result.catch(() => {});
    return result;
  }

  function stop(reason: NetworkMediaStopReason, matches: (owner: NetworkMediaTarget) => boolean): Promise<void> {
    // Invalidate in-flight validations immediately, then serialize persisted state changes.
    const ended = end(reason, matches);
    return enqueue(async () => {
      const alsoEnded = end(reason, matches);
      if ((ended || alsoEnded) && !target) await api.storage.session.remove(SESSION_KEY);
    });
  }

  function withSession(run: () => void): void {
    if (ready) run();
    else void init.then(run);
  }

  function attributed(event: RequestEvent, owner: NetworkMediaTarget): event is RequestEvent & { documentId: string } {
    return event.tabId === owner.tabId && Number.isInteger(event.frameId) && event.frameId >= 0 &&
      event.documentLifecycle === "active" && typeof event.documentId === "string" && event.documentId.length > 0;
  }

  function beforeRequest(event: chrome.webRequest.WebRequestBodyDetails & RequestEvent): void {
    if (event.method !== "GET") return;
    withSession(() => {
      const owner = target;
      if (!owner || !attributed(event, owner) || !(event.timeStamp > owner.enabledAt) || !httpUrl(event.url)) return;
      const now = Date.now();
      expirePending(now);
      if (pending.has(event.requestId) || pending.size >= MAX_PENDING) return;
      track(event.requestId, {
        target: owner, url: event.url, frameId: event.frameId, documentId: event.documentId,
        startedAt: event.timeStamp, activeAtStart: ownsFrame(owner, event.frameId, event.documentId),
      }, now);
    });
  }

  function redirected(event: chrome.webRequest.WebRedirectionResponseDetails): void {
    withSession(() => {
      if (target?.tabId !== event.tabId) return;
      const now = Date.now();
      expirePending(now);
      if (pending.has(event.requestId) || pending.size < MAX_PENDING) track(event.requestId, null, now);
    });
  }

  function failed(event: chrome.webRequest.WebResponseErrorDetails): void {
    withSession(() => { pending.delete(event.requestId); });
  }

  function completed(event: chrome.webRequest.WebResponseCacheDetails & RequestEvent): void {
    withSession(() => {
      const entry = pending.get(event.requestId);
      pending.delete(event.requestId);
      const request = entry && entry.expiresAt > Date.now() ? entry.request : null;
      if (!request || target !== request.target || !attributed(event, request.target) ||
          event.frameId !== request.frameId || event.documentId !== request.documentId ||
          event.url !== request.url || !(event.timeStamp >= request.startedAt) ||
          event.timeStamp - request.startedAt >= REQUEST_TTL_MS) return;
      const media = classifyNetworkMediaResponse(event);
      if (!media) return;
      void publish(request, media, event.timeStamp);
    });
  }

  async function publish(request: PendingRequest, media: MediaResponse, detectedAt: number): Promise<void> {
    const { target: owner, frameId, documentId, url } = request;
    if (!await request.activeAtStart || target !== owner || !await hasPermission() || target !== owner ||
        !await ownsFrame(owner, frameId, documentId) || target !== owner) return;
    callbacks.onCandidate(
      { ...media, url, frameId, documentId, tabId: owner.tabId, topDocumentId: owner.documentId, detectedAt },
      () => target === owner,
    );
  }

  function detachNetworkListeners(): void {
    removeNetworkListeners?.();
    removeNetworkListeners = undefined;
  }

  function attachNetworkListeners(): boolean {
    if (removeNetworkListeners) return true;
    const webRequest = api.webRequest;
    if (!webRequest) return false;
    const remove = () => {
      webRequest.onBeforeRequest.removeListener(beforeRequest);
      webRequest.onBeforeRedirect.removeListener(redirected);
      webRequest.onErrorOccurred.removeListener(failed);
      webRequest.onCompleted.removeListener(completed);
    };
    try {
      // Chrome applies normal initiator and destination host access. Do not request extraHeaders or fetch anything.
      webRequest.onBeforeRequest.addListener(beforeRequest, FILTER);
      webRequest.onBeforeRedirect.addListener(redirected, FILTER);
      webRequest.onErrorOccurred.addListener(failed, FILTER);
      webRequest.onCompleted.addListener(completed, FILTER, ["responseHeaders"]);
      removeNetworkListeners = remove;
      return true;
    } catch {
      remove();
      return false;
    }
  }

  api.webNavigation.onCommitted.addListener((event) => {
    if (event.frameId === 0 && event.documentLifecycle === "active") {
      void stop("navigation", (owner) => owner.tabId === event.tabId && owner.documentId !== event.documentId).catch(() => {});
    }
  });
  api.tabs.onRemoved.addListener((tabId) => {
    void stop("tab-closed", (owner) => owner.tabId === tabId).catch(() => {});
  });
  api.tabs.onReplaced.addListener((_addedTabId, removedTabId) => {
    void stop("tab-closed", (owner) => owner.tabId === removedTabId).catch(() => {});
  });
  api.permissions.onAdded.addListener((added) => {
    if (added.permissions?.includes("webRequest")) attachNetworkListeners();
  });
  api.permissions.onRemoved.addListener((removed) => {
    if (!removed.permissions?.includes("webRequest")) return;
    detachNetworkListeners();
    void stop("permission-removed", () => true).catch(() => {});
  });
  attachNetworkListeners();

  return {
    enable(tabId, documentId) {
      return enqueue(async () => {
        if (!Number.isSafeInteger(tabId) || tabId < 0 || !documentId || !await hasPermission() ||
            !await isActiveDocument(tabId, documentId) || !attachNetworkListeners()) return null;
        if (target?.tabId === tabId && target.documentId === documentId) return { ...target };
        end("switched", () => true);
        const next = { tabId, documentId, enabledAt: Date.now() };
        await api.storage.session.set({ [SESSION_KEY]: next });
        target = next;
        return { ...next };
      });
    },
    disable: (tabId) => stop("disabled", (owner) => tabId === undefined || owner.tabId === tabId),
    getTarget: () => enqueue(async () => target ? { ...target } : null),
  };
}
