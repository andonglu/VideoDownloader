/**
 * MSE 嗅探 / DNR 鉴权原型 Service Worker。
 *
 * 职责：
 * 1. webRequest.onCompleted 记录媒体响应（状态、Content-Range、MIME、Range 请求头）；
 * 2. 按命令安装/清除 DNR 会话规则，并在 Service Worker 或 Offscreen 中发起 Range 请求；
 * 3. 对前缀做 box 探测（boxprobe.js）。
 *
 * 仅原型使用，不进入生产构建。
 */
import { probeBoxes, totalFromContentRange } from "./boxprobe.js";

const candidates = new Map();

function headerMap(headers) {
  const map = {};
  for (const header of headers ?? []) {
    const key = header.name.toLowerCase();
    map[key] = map[key] ? `${map[key]}, ${header.value}` : header.value;
  }
  return map;
}

function looksLikeMedia(url, status, headers) {
  const path = url.split("?")[0].split("#")[0];
  const type = (headers["content-type"] ?? "").toLowerCase();
  return (
    /\.m4s$/i.test(path) ||
    status === 206 ||
    /^video\/|^audio\//.test(type)
  );
}

chrome.webRequest.onCompleted.addListener(
  (details) => {
    const headers = headerMap(details.responseHeaders);
    if (!looksLikeMedia(details.url, details.statusCode, headers)) return;
    const existing = candidates.get(details.url) ?? {
      url: details.url,
      firstSeen: details.timeStamp,
      hits: 0,
      ranges: [],
      statuses: [],
      types: [],
    };
    existing.hits += 1;
    existing.lastSeen = details.timeStamp;
    existing.statuses = [...new Set([...existing.statuses, details.statusCode])];
    existing.types = [...new Set([...existing.types, details.type])];
    existing.tabId = details.tabId;
    existing.frameId = details.frameId;
    existing.initiator = details.initiator ?? existing.initiator;
    existing.fromCache = details.fromCache ?? false;
    existing.ip = details.ip ?? existing.ip;
    existing.contentType = headers["content-type"] ?? existing.contentType;
    existing.contentRange = headers["content-range"] ?? existing.contentRange;
    existing.contentLength = headers["content-length"] ?? existing.contentLength;
    existing.acceptRanges = headers["accept-ranges"] ?? existing.acceptRanges;
    existing.totalBytes = totalFromContentRange(existing.contentRange) ?? existing.totalBytes;
    candidates.set(details.url, existing);
  },
  { urls: ["http://*/*", "https://*/*"], types: ["xmlhttprequest", "media", "other"] },
  ["responseHeaders"]
);

// 生产只会申请 webRequest，没有 extraHeaders 也应能看到 Content-Range；
// 这里单独记录一份，用来对比两种 opt 的差异。
// 同一 URL 可能先收到 206（带 Range）再收到 200（无 Range 整包），按状态分开记录，避免后者覆盖前者。
const extraHeaderSeen = new Map();
chrome.webRequest.onCompleted.addListener(
  (details) => {
    const names = Object.keys(headerMap(details.responseHeaders));
    const byStatus = extraHeaderSeen.get(details.url) ?? {};
    byStatus[details.statusCode] = names;
    extraHeaderSeen.set(details.url, byStatus);
  },
  { urls: ["http://*/*", "https://*/*"], types: ["xmlhttprequest", "media", "other"] },
  ["responseHeaders", "extraHeaders"]
);

// 记录播放器实际请求的 Range，用于判断「嗅探到的是前缀还是中段」
const requestRanges = new Map();
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const headers = headerMap(details.requestHeaders);
    if (headers.range) requestRanges.set(details.url, headers.range);
  },
  { urls: ["http://*/*", "https://*/*"], types: ["xmlhttprequest", "media", "other"] },
  ["requestHeaders"]
);

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return "exists";
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "原型：在 Offscreen 上下文发起 Range 请求，验证 DNR 是否生效",
  });
  return "created";
}

async function rangeFetch(url, { range, credentials = "include", probeBytes = 0, bodyBytes = 0 }) {
  const headers = {};
  if (range) headers.Range = range;
  if (probeBytes) headers.Range = `bytes=0-${probeBytes - 1}`;
  const started = Date.now();
  const response = await fetch(url, {
    method: "GET",
    credentials,
    redirect: "follow",
    cache: "no-store",
    headers,
  });
  const responseHeaders = {};
  for (const [key, value] of response.headers.entries()) responseHeaders[key] = value;
  const result = {
    status: response.status,
    ok: response.ok,
    url: response.url,
    redirected: response.redirected,
    headers: responseHeaders,
    totalBytes: totalFromContentRange(responseHeaders["content-range"]),
    elapsedMs: Date.now() - started,
  };
  const bytes = new Uint8Array(await response.arrayBuffer());
  result.bytes = bytes.length;
  if (probeBytes && bytes.length) result.probe = probeBoxes(bytes.subarray(0, probeBytes));
  if (bodyBytes) result.bodyText = new TextDecoder().decode(bytes.subarray(0, bodyBytes));
  return result;
}

async function dnrSet({ rules }) {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

async function dnrClear() {
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: existing.map((rule) => rule.id),
  });
  return { removed: existing.length };
}

async function dnrTest({ url, resourceType, initiator }) {
  try {
    const outcome = await chrome.declarativeNetRequest.testMatchOutcome({ url, type: resourceType, initiator });
    return { ok: true, matchedRules: outcome.matchedRules.map((rule) => rule.ruleId) };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

async function offscreenFetch(payload) {
  await ensureOffscreen();
  // createDocument 返回时模块脚本可能尚未注册监听器：无接收方时 sendMessage 解析为 undefined，短暂重试
  let reply;
  for (let attempt = 0; attempt < 20 && reply === undefined; attempt++) {
    reply = await chrome.runtime.sendMessage({ type: "PROTO_FETCH", payload });
    if (reply === undefined) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!reply?.ok) throw new Error(reply?.error ?? "offscreen did not answer");
  return reply.result;
}

self.protoHandle = async function protoHandle(command) {
  switch (command.type) {
    case "ENV":
      return {
        runtimeId: chrome.runtime.id,
        offscreen: typeof chrome.offscreen !== "undefined",
        dnr: typeof chrome.declarativeNetRequest !== "undefined",
        webRequest: typeof chrome.webRequest !== "undefined",
      };
    case "CANDIDATES":
      return [...candidates.values()].map((candidate) => {
        const extraByStatus = extraHeaderSeen.get(candidate.url);
        return {
          ...candidate,
          requestRange: requestRanges.get(candidate.url) ?? null,
          // 优先取 206 响应的头名列表（Content-Range 只出现在 206 上）
          extraHeaderNames: extraByStatus ? (extraByStatus[206] ?? Object.values(extraByStatus)[0] ?? null) : null,
        };
      });
    case "CLEAR_CANDIDATES":
      candidates.clear();
      extraHeaderSeen.clear();
      requestRanges.clear();
      return true;
    case "DNR_SET":
      return dnrSet(command);
    case "DNR_CLEAR":
      return dnrClear();
    case "DNR_TEST":
      return dnrTest(command);
    case "DNR_RULES":
      return chrome.declarativeNetRequest.getSessionRules();
    case "FETCH_SW":
      return rangeFetch(command.url, command);
    case "FETCH_OFFSCREEN":
      return offscreenFetch(command);
    case "ENSURE_OFFSCREEN":
      return ensureOffscreen();
    default:
      throw new Error(`unknown proto command: ${command.type}`);
  }
};
