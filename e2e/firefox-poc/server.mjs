/**
 * Firefox PoC 本地服务器：页面夹具、HLS 分片（可限速）、遥测与请求日志。
 *
 * 用法：node e2e/firefox-poc/server.mjs [port]
 * 环境变量：POC_SEG_DELAY_MS（每片延迟，默认 2000ms）、POC_ROOT（夹具根目录）
 */
import http from "node:http";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.POC_ROOT || path.join(here, "artifacts/media");
const logDir = path.join(here, "artifacts/logs");
const port = Number(process.argv[2] || process.env.POC_PORT || 18090);
const segmentDelay = Number(process.env.POC_SEG_DELAY_MS ?? 2000);

await mkdir(logDir, { recursive: true });

const hits = [];
const pocLogs = [];
const popupSnapshots = [];

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(value));
}

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const pathname = decodeURIComponent(url.pathname);
  const startedAt = Date.now();

  // Chromium 对比跑使用真实激活流程，本地模拟授权服务
  if ((pathname === "/v1/activate" || pathname === "/v1/verify") && req.method === "POST") {
    return json(res, 200, {
      ok: true,
      tier: "member",
      serverTime: Date.now(),
      expiresAt: null,
      keyHash: "poc",
    });
  }

  if (pathname === "/__poc/log" && req.method === "POST") {
    const raw = await body(req);
    let entry;
    try { entry = JSON.parse(raw); } catch { entry = { raw }; }
    pocLogs.push(entry);
    await appendFile(path.join(logDir, "poc-events.jsonl"), `${JSON.stringify(entry)}\n`);
    return json(res, 200, { ok: true });
  }

  if (pathname === "/__poc/popup" && req.method === "POST") {
    const raw = await body(req);
    let entry;
    try { entry = JSON.parse(raw); } catch { entry = { raw }; }
    popupSnapshots.push(entry);
    await appendFile(path.join(logDir, "popup-snapshots.jsonl"), `${JSON.stringify(entry)}\n`);
    return json(res, 200, { ok: true });
  }

  if (pathname === "/__state") {
    return json(res, 200, {
      now: Date.now(),
      hits,
      pocLogs,
      popupSnapshots: popupSnapshots.slice(-80),
      segmentDelay,
    });
  }

  if (pathname === "/__reset" && req.method === "POST") {
    hits.length = 0;
    pocLogs.length = 0;
    popupSnapshots.length = 0;
    await writeFile(path.join(logDir, "poc-events.jsonl"), "");
    await writeFile(path.join(logDir, "popup-snapshots.jsonl"), "");
    await writeFile(path.join(logDir, "requests.jsonl"), "");
    return json(res, 200, { ok: true });
  }

  if (pathname === "/__echo") {
    return json(res, 200, { headers: req.headers });
  }

  hits.push({
    at: startedAt,
    method: req.method,
    path: pathname,
    range: req.headers.range || null,
    query: url.search || null,
  });
  await appendFile(path.join(logDir, "requests.jsonl"), `${JSON.stringify(hits[hits.length - 1])}\n`);

  if (pathname === "/" || pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Firefox PoC Media Page</title></head>
<body>
  <h1>StreamSnag Firefox PoC</h1>
  <video id="mp4" src="/sample.mp4" width="480" height="270" preload="metadata" controls></video>
  <video id="hls" src="/hls/master.m3u8" width="480" height="270" preload="metadata" controls></video>
</body></html>`);
    return;
  }

  let filePath = path.join(root, pathname.replace(/^\/+/, ""));
  if (!filePath.startsWith(root)) {
    return json(res, 403, { error: "forbidden" });
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("not file");
    const data = await readFile(filePath);
    let start = 0;
    let end = data.length - 1;
    let status = 200;
    const range = req.headers.range;
    if (range) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      if (match) {
        if (match[1]) start = Number(match[1]);
        if (match[2]) end = Number(match[2]);
        if (start > end || start >= data.length) {
          res.writeHead(416, { "content-range": `bytes */${data.length}` });
          res.end();
          return;
        }
        status = 206;
      }
    }
    const slice = data.subarray(start, end + 1);
    const type = pathname.endsWith(".m3u8")
      ? "application/vnd.apple.mpegurl"
      : pathname.endsWith(".ts")
        ? "video/mp2t"
        : pathname.endsWith(".mp4")
          ? "video/mp4"
          : "application/octet-stream";

    // 让 HLS 分片请求持续足够长时间，覆盖 Firefox 事件页 30s 空闲阈值。
    if (pathname.endsWith(".ts") && segmentDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, segmentDelay));
    }

    res.writeHead(status, {
      "content-type": type,
      "content-length": slice.length,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      ...(status === 206 ? { "content-range": `bytes ${start}-${end}/${data.length}` } : {}),
    });
    res.end(slice);
  } catch {
    json(res, 404, { error: "not found", path: pathname });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[poc-server] http://127.0.0.1:${port} root=${root} segmentDelay=${segmentDelay}ms`);
});
