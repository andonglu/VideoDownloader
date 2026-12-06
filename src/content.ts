import {
  collectVideos,
  resetDetector,
} from "./services/detector";

import type {
  DetectedVideo,
  VideoQueryResponse,
} from "./types/video";

const REPORT_INTERVAL_MS = 3000;
const DEBOUNCE_MS = 300;

let lastPageUrl = location.href;
let pageStartTime = 0;
let lastSignature = "";
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
const shadowRootCleanups = new Map<ShadowRoot, () => void>();

function createReport(): VideoQueryResponse {
  const currentRoots = new Set<ShadowRoot>();
  const videos = collectVideos(pageStartTime, (root) => {
    currentRoots.add(root);
    if (!shadowRootCleanups.has(root)) {
      shadowRootCleanups.set(root, observeMediaScope(root));
    }
  });

  for (const [root, cleanup] of shadowRootCleanups) {
    if (!currentRoots.has(root)) {
      cleanup();
      shadowRootCleanups.delete(root);
    }
  }

  return {
    type: "VIDEOS_FOUND",
    videos,
    pageUrl: location.href,
    pageTitle: document.title,
    updatedAt: Date.now(),
  };
}

/**
 * 把发现的 HLS URL 上报给 Background。
 *
 * 网络请求和 M3U8 解析统一交给 Background。
 */
function reportHlsCandidates(
  videos: DetectedVideo[]
) {
  for (const video of videos) {
    if (video.kind !== "hls") {
      continue;
    }

    void chrome.runtime.sendMessage({
      type: "HLS_DETECTED",
      url: video.url,
    }).catch(() => {
      // Background 暂时不可用时忽略，
      // 下次强制扫描时会重新上报。
    });
  }
}

function sendReport(force = false): VideoQueryResponse {
  const response = createReport();

  // 只在资源或命名信息发生变化时推送
  const signature = JSON.stringify([response.pageTitle,
    response.videos.map((v) => [
      v.url,
      v.width,
      v.height,
      v.duration,
      v.sizeBytes,
      v.sizeStatus,
      v.sources,
      v.videoTitle === null ? [null] : v.videoTitle,
    ])
  ]);

  if (!force && signature === lastSignature) {
    return response;
  }

  lastSignature = signature;

  // HLS 资源单独交给 Background 获取和解析
  reportHlsCandidates(response.videos);

  void chrome.runtime.sendMessage({
    type: "VIDEOS_UPDATED",
    response,
  }).catch(() => {
    // Service Worker 可能正在休眠，下一次扫描会重新上报
  });

  return response;
}

function scheduleReport() {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }

  debounceTimer = setTimeout(() => {
    try {
      sendReport();
    } catch {
      // 页面卸载期间忽略
    }
  }, DEBOUNCE_MS);
}

function checkPageNavigation() {
  const currentUrl = location.href;

  if (currentUrl === lastPageUrl) return;

  lastPageUrl = currentUrl;

  // SPA 页面切换
  resetDetector();

  pageStartTime = performance.now();
  lastSignature = "";

  scheduleReport();
}

const mediaEvents = [
  "loadedmetadata",
  "durationchange",
  "resize",
  "emptied",
];

function handleMediaEvent(event: Event) {
  if (event.target instanceof HTMLVideoElement) {
    scheduleReport();
  }
}

// Shadow DOM 的变化和非 composed 媒体事件需要在各自的根监听。
function observeMediaScope(scope: Document | ShadowRoot) {
  const observer = new MutationObserver(scheduleReport);
  observer.observe(scope, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "title", "aria-label"],
  });

  for (const eventName of mediaEvents) {
    scope.addEventListener(eventName, handleMediaEvent, true);
  }

  return () => {
    observer.disconnect();
    for (const eventName of mediaEvents) {
      scope.removeEventListener(eventName, handleMediaEvent, { capture: true });
    }
  };
}

observeMediaScope(document);

// 监听后续加载的网络资源
if ("PerformanceObserver" in window) {
  try {
    const observer = new PerformanceObserver(() => {
      scheduleReport();
    });

    observer.observe({
      type: "resource",
      buffered: true,
    });
  } catch {
    // 某些环境不支持该观察方式
  }
}

const PAGE_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const PAGE_BINARY_MAX_BYTES = 8 * 1024 * 1024;
const PAGE_FETCH_CHUNK_BYTES = 256 * 1024;
const MEDIA_FETCH_PORT = "MEDIA_FETCH";

function invalidMediaUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function sizeFromResponseHeaders(headers: Headers): number | undefined {
  const contentRange = headers.get("content-range");
  if (contentRange) {
    const match = /\/(\d+)\s*$/.exec(contentRange);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }

  const contentLength = headers.get("content-length");
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }

  return undefined;
}

function fetchTextForBackground(
  url: string,
  sendResponse: (response: {
    ok: boolean;
    httpStatus?: number;
    text?: string;
    finalUrl?: string;
    error?: string;
  }) => void
) {
  const parsed = invalidMediaUrl(url);
  if (!parsed) {
    sendResponse({ ok: false, error: "无效的媒体地址" });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  fetch(parsed.href, {
    method: "GET",
    credentials: "include",
    redirect: "follow",
    cache: "no-store",
    signal: controller.signal,
    headers: {
      Accept:
        "application/vnd.apple.mpegurl, application/x-mpegURL, " +
        "application/dash+xml, application/xml, text/plain, */*",
    },
  })
    .then(async (response) => {
      if (!response.ok) {
        if (response.body) {
          void response.body.cancel().catch(() => {});
        }
        sendResponse({
          ok: false,
          httpStatus: response.status,
          finalUrl: response.url || parsed.href,
          error: `HTTP 请求失败：${response.status}`,
        });
        return;
      }

      const reader = response.body?.getReader();
      if (!reader) {
        const text = await response.text();
        if (text.length > PAGE_FETCH_MAX_BYTES) {
          sendResponse({ ok: false, error: "清单过大" });
          return;
        }
        sendResponse({
          ok: true,
          httpStatus: response.status,
          text,
          finalUrl: response.url || parsed.href,
        });
        return;
      }

      const chunks: Uint8Array[] = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          received += value.byteLength;
          if (received > PAGE_FETCH_MAX_BYTES) {
            await reader.cancel().catch(() => {});
            sendResponse({ ok: false, error: "清单过大" });
            return;
          }
          chunks.push(value);
        }
      }

      const combined = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }

      sendResponse({
        ok: true,
        httpStatus: response.status,
        text: new TextDecoder().decode(combined),
        finalUrl: response.url || parsed.href,
      });
    })
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => clearTimeout(timeout));
}

function fetchSizeForBackground(
  url: string,
  sendResponse: (response: {
    ok: boolean;
    httpStatus?: number;
    sizeBytes?: number;
    finalUrl?: string;
    error?: string;
  }) => void
) {
  const parsed = invalidMediaUrl(url);
  if (!parsed) {
    sendResponse({ ok: false, error: "无效的媒体地址" });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  const finish = (payload: {
    ok: boolean;
    httpStatus?: number;
    sizeBytes?: number;
    finalUrl?: string;
    error?: string;
  }) => {
    clearTimeout(timeout);
    sendResponse(payload);
  };

  void (async () => {
    try {
      try {
        const head = await fetch(parsed.href, {
          method: "HEAD",
          credentials: "include",
          redirect: "follow",
          cache: "no-store",
          signal: controller.signal,
        });
        if (head.ok) {
          const size = sizeFromResponseHeaders(head.headers);
          if (size !== undefined) {
            finish({
              ok: true,
              httpStatus: head.status,
              sizeBytes: size,
              finalUrl: head.url || parsed.href,
            });
            return;
          }
        }
      } catch {
        // HEAD 不可用时改走 Range
      }

      const response = await fetch(parsed.href, {
        method: "GET",
        credentials: "include",
        redirect: "follow",
        cache: "no-store",
        signal: controller.signal,
        headers: { Range: "bytes=0-0" },
      });

      if (response.body) {
        void response.body.cancel().catch(() => {});
      }

      if (!response.ok && response.status !== 206) {
        finish({
          ok: false,
          httpStatus: response.status,
          finalUrl: response.url || parsed.href,
          error: `HTTP 请求失败：${response.status}`,
        });
        return;
      }

      const size = sizeFromResponseHeaders(response.headers);
      if (size === undefined) {
        finish({
          ok: false,
          httpStatus: response.status,
          finalUrl: response.url || parsed.href,
          error: "服务器没有提供可用的文件大小信息",
        });
        return;
      }

      finish({
        ok: true,
        httpStatus: response.status,
        sizeBytes: size,
        finalUrl: response.url || parsed.href,
      });
    } catch (error) {
      finish({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
}

async function streamBinaryToPort(
  port: chrome.runtime.Port,
  url: string,
  requestHeaders?: Record<string, string>
) {
  const parsed = invalidMediaUrl(url);
  if (!parsed) {
    port.postMessage({ type: "ERROR", error: "无效的媒体地址" });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

  try {
    const response = await fetch(parsed.href, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      cache: "no-store",
      signal: controller.signal,
      headers: requestHeaders,
    });

    if (!response.ok) {
      if (response.body) {
        void response.body.cancel().catch(() => {});
      }
      port.postMessage({
        type: "ERROR",
        httpStatus: response.status,
        finalUrl: response.url || parsed.href,
        error: `HTTP 请求失败：${response.status}`,
      });
      return;
    }

    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        received += value.byteLength;
        if (received > PAGE_BINARY_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          port.postMessage({
            type: "ERROR",
            error: "页面代拉正文过大",
            tooLarge: true,
          });
          return;
        }
        chunks.push(value);
      }
    } else {
      const buffer = new Uint8Array(await response.arrayBuffer());
      received = buffer.byteLength;
      if (received > PAGE_BINARY_MAX_BYTES) {
        port.postMessage({
          type: "ERROR",
          error: "页面代拉正文过大",
          tooLarge: true,
        });
        return;
      }
      chunks.push(buffer);
    }

    let index = 0;
    for (const chunk of chunks) {
      // 再按固定大小切一刀，避免单帧过大
      for (let offset = 0; offset < chunk.byteLength; offset += PAGE_FETCH_CHUNK_BYTES) {
        const slice = chunk.subarray(
          offset,
          Math.min(offset + PAGE_FETCH_CHUNK_BYTES, chunk.byteLength)
        );
        const copy = slice.slice().buffer;
        port.postMessage({
          type: "CHUNK",
          index,
          data: copy,
        });
        index += 1;
      }
    }

    port.postMessage({
      type: "DONE",
      httpStatus: response.status,
      finalUrl: response.url || parsed.href,
      bytes: received,
    });
  } catch (error) {
    port.postMessage({
      type: "ERROR",
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    clearTimeout(timeout);
  }
}

// 旧弹窗查询只由顶层响应，避免广播到多帧时返回不确定的结果。
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "FETCH_TEXT") {
    if (window !== window.top) {
      return false;
    }
    fetchTextForBackground(String(message.url ?? ""), sendResponse);
    return true;
  }

  if (message?.type === "FETCH_SIZE") {
    if (window !== window.top) {
      return false;
    }
    fetchSizeForBackground(String(message.url ?? ""), sendResponse);
    return true;
  }

  if (message?.type === "QUERY_FRAME_MEDIA" ||
      (message?.type === "QUERY_VIDEOS" && window === window.top)) {
    checkPageNavigation();
    sendResponse(sendReport(true));
  }
  return false;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== MEDIA_FETCH_PORT) return;
  if (window !== window.top) {
    port.postMessage({ type: "ERROR", error: "仅顶层可代拉媒体" });
    try {
      port.disconnect();
    } catch {
      // ignore
    }
    return;
  }

  port.onMessage.addListener((message) => {
    if (message?.type !== "FETCH_BINARY") return;
    const headers =
      message.headers && typeof message.headers === "object"
        ? (message.headers as Record<string, string>)
        : undefined;
    void streamBinaryToPort(port, String(message.url ?? ""), headers);
  });
});

// 每个注入帧独立上报，由 Background 使用消息发送者识别帧。
sendReport(true);

// SPA 导航及漏检兜底
setInterval(() => {
  checkPageNavigation();
  sendReport();
}, REPORT_INTERVAL_MS);
