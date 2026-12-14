/**
 * 媒体运行时抽象。
 *
 * Chromium/Edge：媒体流水线跑在 `chrome.offscreen` 文档里，通过
 * `chrome.runtime.sendMessage` 与 Service Worker 通信。
 *
 * Firefox：没有 offscreen API，但 MV3 后台是带 DOM 的事件页，因此把
 * offscreen 模块直接加载进后台页，并让消息在本页内直接投递。
 * 这样 offscreen 的下载 / 转封装代码不需要感知运行环境。
 */

type RuntimeMessage = { type?: string; [key: string]: any };
type SendResponse = (response?: unknown) => void;
type MessageHandler = (
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponse
) => boolean | void;

/** 本地运行时使用的伪文档 ID，与 Chromium 的 offscreen documentId 语义对齐。 */
export const LOCAL_MEDIA_DOCUMENT_ID = "firefox-background";

let localMode = false;
let mediaReady: Promise<void> | null = null;
let markMediaReady: (() => void) | null = null;
let mediaHandler: MessageHandler | null = null;
let backgroundHandler: MessageHandler | null = null;

/** Firefox 后台入口在加载 offscreen 模块前调用。 */
export function enableLocalMediaRuntime(): void {
  localMode = true;
  mediaReady = new Promise((resolve) => {
    markMediaReady = resolve;
  });
}

export function isLocalMediaRuntime(): boolean {
  return localMode;
}

/** offscreen 模块注册完消息监听后调用，表示本地运行时已可接收任务。 */
export function markLocalMediaRuntimeReady(): void {
  markMediaReady?.();
}

export function waitForLocalMediaRuntime(): Promise<void> {
  return mediaReady ?? Promise.resolve();
}

/** offscreen 模块用它在本地模式下挂载消息处理器。 */
export function registerMediaRuntimeHandler(handler: MessageHandler): void {
  mediaHandler = handler;
  markLocalMediaRuntimeReady();
}

/** background 用它在本地模式下接收媒体运行时的上行消息。 */
export function registerBackgroundMessageHandler(handler: MessageHandler): void {
  backgroundHandler = handler;
}

function localSender(url: string): chrome.runtime.MessageSender {
  return {
    id: chrome.runtime.id,
    url,
    documentId: LOCAL_MEDIA_DOCUMENT_ID,
  } as chrome.runtime.MessageSender;
}

function deliver(
  handler: MessageHandler | null,
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender
): Promise<unknown> {
  if (!handler) return Promise.resolve(undefined);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value?: unknown) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    try {
      const keepChannel = handler(message, sender, finish);
      // 同步处理器：返回值不是 true 表示不会异步回复。
      if (keepChannel !== true && !settled) finish(undefined);
    } catch (error) {
      settled = true;
      reject(error);
    }

    // 与 chrome.runtime.sendMessage 的无响应行为保持一致：超时按 undefined 处理。
    setTimeout(() => finish(undefined), 30_000);
  });
}

/**
 * background → 媒体运行时。
 *
 * 本地模式下直接调用已注册的 offscreen 处理器，避免 Firefox
 * 把 sendMessage 投递给发送方之外的上下文这一差异。
 */
export function sendToMediaRuntime(message: RuntimeMessage): Promise<unknown> {
  if (!localMode) return chrome.runtime.sendMessage(message);

  return waitForLocalMediaRuntime().then(() =>
    deliver(mediaHandler, message, localSender(chrome.runtime.getURL("offscreen.html")))
  );
}

/** 媒体运行时 → background，需要响应时使用。 */
export function sendToBackground(message: RuntimeMessage): Promise<unknown> {
  if (!localMode) return chrome.runtime.sendMessage(message);

  return deliver(
    backgroundHandler,
    message,
    localSender(chrome.runtime.getURL("offscreen.html"))
  );
}
