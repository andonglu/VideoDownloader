/**
 * Offscreen 上下文的 Range 请求：验证 DNR 规则是否同样作用于 Offscreen 发起的请求。
 */
import { probeBoxes, totalFromContentRange } from "./boxprobe.js";

async function rangeFetch(url, { range, credentials = "include", probeBytes = 0, bodyBytes = 0 }) {
  const headers = {};
  if (range) headers.Range = range;
  if (probeBytes) headers.Range = `bytes=0-${probeBytes - 1}`;
  const response = await fetch(url, {
    method: "GET",
    credentials,
    redirect: "follow",
    cache: "no-store",
    headers,
  });
  const responseHeaders = {};
  for (const [key, value] of response.headers.entries()) responseHeaders[key] = value;
  const bytes = new Uint8Array(await response.arrayBuffer());
  const result = {
    status: response.status,
    ok: response.ok,
    url: response.url,
    headers: responseHeaders,
    totalBytes: totalFromContentRange(responseHeaders["content-range"]),
    bytes: bytes.length,
    context: "offscreen",
  };
  if (probeBytes && bytes.length) result.probe = probeBoxes(bytes.subarray(0, probeBytes));
  if (bodyBytes) result.bodyText = new TextDecoder().decode(bytes.subarray(0, bodyBytes));
  return result;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "PROTO_FETCH") return undefined;
  rangeFetch(message.payload.url, message.payload).then(
    (result) => sendResponse({ ok: true, result }),
    (error) => sendResponse({ ok: false, error: String(error) })
  );
  return true;
});

self.protoOffscreenReady = true;
