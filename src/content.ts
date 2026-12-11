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
  const { videos, msePlayback } = collectVideos(pageStartTime, (root) => {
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
    msePlayback,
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

  // 只在资源实际发生变化时推送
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

// 旧弹窗查询只由顶层响应，避免广播到多帧时返回不确定的结果。
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "QUERY_FRAME_MEDIA" ||
      (message?.type === "QUERY_VIDEOS" && window === window.top)) {
    checkPageNavigation();
    sendResponse(sendReport(true));
  }
  return false;
});

// 每个注入帧独立上报，由 Background 使用消息发送者识别帧。
sendReport(true);

// SPA 导航及漏检兜底
setInterval(() => {
  checkPageNavigation();
  sendReport();
}, REPORT_INTERVAL_MS);
