#!/usr/bin/env node
/** V0.3.4-0: 只重启扩展 Service Worker，保留 Offscreen 文档与正在运行的下载。
 *
 * 与 v034-lifecycle.mjs（只重建 Offscreen）互补，本脚本专门覆盖：
 * Worker 被单独终止后，Offscreen 仍继续下载；Worker 重新启动并 hydrate 后，
 * 不重复派发、不重抓已保存分片、任务槽位不超额、排队任务恰好派发一次。
 *
 * E2E_CHANNEL=chromium|chrome|edge；PLAYWRIGHT_BROWSERS_PATH 可选。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { startStaticServer, closeServer, launchExtension, openPopup, createChecker } from "./lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS = fs.mkdtempSync(path.join(os.tmpdir(), "vd-v034-worker-restart-"));
const PROFILE = path.join(ARTIFACTS, "profile");
const DOWNLOADS = path.join(ARTIFACTS, "downloads");
fs.mkdirSync(DOWNLOADS);
const selected = (process.env.E2E_CHANNEL ?? "chromium").toLowerCase();
const channels = { chromium: undefined, chrome: "chrome", edge: "msedge", msedge: "msedge" };
if (!(selected in channels)) throw new Error(`Unsupported E2E_CHANNEL=${selected}`);
const { check, finish } = createChecker();
const evidence = { mode: "worker-restart-only", channel: selected, artifacts: ARTIFACTS, node: process.version, events: [] };
const hits = [];
const pending = new Set();
const gates = { hls: false, dash: false, queue: false };
const routes = {
  "/": { headers: { "content-type": "text/html" }, body: "<!doctype html><title>V034 worker restart fixture</title><h1>V034 worker restart fixture</h1>" },
};
// 确定性传输字节，只验证 fetch/IDB 恢复，不声明编解码。
const payload = Buffer.alloc(188 * 4, 0x47);
routes["/hls/index.m3u8"] = {
  headers: { "content-type": "application/vnd.apple.mpegurl" },
  body: "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-PLAYLIST-TYPE:VOD\n" +
    Array.from({ length: 8 }, (_, i) => `#EXTINF:2,\nseg${i}.ts\n`).join("") + "#EXT-X-ENDLIST\n",
};
routes["/queue/index.m3u8"] = {
  headers: { "content-type": "application/vnd.apple.mpegurl" },
  body: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg0.ts\n#EXT-X-ENDLIST\n",
};
routes["/dash/manifest.mpd"] = {
  headers: { "content-type": "application/dash+xml" },
  body: '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT16S" minBufferTime="PT1S"><Period><AdaptationSet mimeType="video/mp4" contentType="video"><Representation id="v0" bandwidth="100000" codecs="avc1.42c01e" width="320" height="180"><SegmentList timescale="1" duration="2"><Initialization sourceURL="init.mp4"/>' + Array.from({ length: 8 }, (_, i) => `<SegmentURL media="seg${i}.m4s"/>`).join("") + "</SegmentList></Representation></AdaptationSet></Period></MPD>",
};
for (const kind of ["hls", "dash", "queue"]) {
  for (let i = 0; i < (kind === "queue" ? 1 : 8); i++) {
    const url = `/${kind}/seg${i}.${kind === "dash" ? "m4s" : "ts"}`;
    routes[url] = { handler(_req, res) {
      hits.push({ url, at: Date.now() });
      const send = () => { if (!res.destroyed) { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(payload); } };
      if (gates[kind] || (kind !== "queue" && i < 2)) send();
      else {
        const item = { kind, url, res, send };
        pending.add(item);
        res.on("close", () => pending.delete(item));
      }
    } };
  }
}
routes["/dash/init.mp4"] = { body: payload };

/** 只放行指定数量的待响应请求，让下载在 Worker 停止期间可控地继续。 */
function releaseSome(kind, count) {
  const items = [...pending].filter(item => item.kind === kind).sort((a, b) => a.url.localeCompare(b.url)).slice(0, count);
  for (const item of items) { pending.delete(item); item.send(); }
  return items.map(item => item.url);
}
function releaseAll(kind) {
  gates[kind] = true;
  for (const item of [...pending]) if (item.kind === kind) { pending.delete(item); item.send(); }
}
async function until(label, fn, timeout = 15000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`${label}: timeout (${JSON.stringify(last)})`);
}
function requireCheck(id, name, ok, detail) {
  check(id, name, Boolean(ok), JSON.stringify(detail));
  if (!ok) throw new Error(`${id}: ${name}`);
}
function countOf(url) {
  return hits.filter(hit => hit.url === url).length;
}
let session, browserCdp, worker, popup, server;
const ARTIFACT_SERVER = await startStaticServer({ root: ARTIFACTS, port: 0, routes });
server = ARTIFACT_SERVER;
const BASE = `http://127.0.0.1:${server.address().port}`;
const message = data => popup.evaluate(data => chrome.runtime.sendMessage(data), data);
async function tasks() {
  const result = await message({ type: "GET_ALL_UNIFIED_TASKS" });
  if (!Array.isArray(result?.tasks)) throw new Error(`Unexpected task response ${JSON.stringify(result)}`);
  return result.tasks.map(item => item.task);
}
/** 扩展页面与 Offscreen 同源，Worker 停止时仍可从 Popup 读取 IndexedDB。 */
async function snapshot(id, kind) {
  return popup.evaluate(async ({ id, kind }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("video-downloader-hls");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    try {
      const segments = await new Promise((resolve, reject) => {
        const req = db.transaction("segments").objectStore("segments").index("taskId").getAll(id);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const keys = [];
      for (const s of segments) {
        const data = s.data ?? s.blob;
        let bytes = null;
        if (data instanceof Blob) bytes = new Uint8Array(await data.arrayBuffer());
        else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
        else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const hash = bytes ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(x => x.toString(16).padStart(2, "0")).join("") : null;
        keys.push({ type: s.type, index: s.index, uri: s.uri, hash, size: bytes?.length ?? null });
      }
      keys.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return { segments: keys };
    } finally { db.close(); }
  }, { id, kind });
}
async function workerTargets() {
  const targets = (await browserCdp.send("Target.getTargets")).targetInfos;
  return targets.filter(t => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${session.extensionId}/`));
}
async function identity() {
  const targets = await workerTargets();
  const nonce = await worker.evaluate(() => globalThis.__v034WorkerNonce ?? null);
  if (!targets.length) throw new Error("Extension worker CDP target missing");
  return { targetId: targets[0].targetId, nonce };
}
async function offscreenContext() {
  return worker.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] })).map(c => ({ documentId: c.documentId, documentUrl: c.documentUrl })));
}
try {
  evidence.manifestSha256 = createHash("sha256").update(fs.readFileSync(path.join(ROOT, "dist/manifest.json"))).digest("hex");
  try { evidence.commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(); } catch { evidence.commit = null; }
  session = await launchExtension({ dist: path.join(ROOT, "dist"), browsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(process.env.LOCALAPPDATA ?? os.homedir(), "ms-playwright"), userDataDir: PROFILE, downloadsPath: DOWNLOADS, channel: channels[selected] });
  evidence.browserVersion = session.context.browser()?.version();
  worker = session.context.serviceWorkers()[0];
  const page = await session.context.newPage();
  await page.goto(BASE);
  popup = await openPopup(session.context, session.extensionId);
  browserCdp = await session.context.newCDPSession(page);
  await worker.evaluate(() => { globalThis.__v034WorkerNonce = "worker-original"; });
  const initialIdentity = await identity();
  const tabId = await popup.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === `${url}/`)?.id, BASE);
  requireCheck("W1", "真实扩展 Worker/CDP 与隔离 fixture 可用", tabId && initialIdentity.nonce === "worker-original" && (await page.title()).includes("V034"), { extensionId: session.extensionId, initialIdentity, tabId });

  const ids = {};
  const license = await popup.evaluate(() => chrome.storage.local.get("licenseState"));
  requireCheck("W0", "保持 free 档：未写入任何许可证状态", !license.licenseState, license);

  const hlsStart = await message({ type: "START_HLS_DOWNLOAD", tabId, url: BASE + "/hls/index.m3u8" });
  ids.hls = hlsStart?.taskId ?? hlsStart?.task?.id;
  requireCheck("start-hls", "启动真实部分下载", hlsStart?.ok === true && ids.hls, hlsStart);
  await until("hls partial IDB", async () => {
    const s = await snapshot(ids.hls, "hls");
    return [0, 1].every(i => s.segments.some(x => x.uri?.endsWith(`/seg${i}.ts`) && x.hash)) && s;
  });

  const dashStart = await message({ type: "START_DASH_DOWNLOAD", tabId, url: BASE + "/dash/manifest.mpd" });
  ids.dash = dashStart?.taskId ?? dashStart?.task?.id;
  requireCheck("start-dash", "启动真实部分下载", dashStart?.ok === true && ids.dash, dashStart);

  const q = await message({ type: "START_HLS_DOWNLOAD", tabId, url: BASE + "/queue/index.m3u8" });
  ids.queue = q?.taskId ?? q?.task?.id;
  const queuedList = await tasks();
  requireCheck(
    "W2",
    "free 单槽占满后 DASH 与第三个任务按序排队",
    q?.ok === true && ids.queue &&
      queuedList.filter(t => ["running", "downloading"].includes(t.status)).length === 1 &&
      queuedList.find(t => t.id === ids.hls)?.status !== "queued" &&
      queuedList.find(t => t.id === ids.dash)?.status === "queued" &&
      queuedList.find(t => t.id === ids.queue)?.status === "queued",
    { q, statuses: queuedList.map(t => ({ id: t.id, status: t.status })) }
  );
  const beforeDocument = await offscreenContext();
  const before = { hls: await snapshot(ids.hls, "hls") };
  const retained = {
    hls: [0, 1].map(i => `/hls/seg${i}.ts`),
    dash: [0, 1].map(i => `/dash/seg${i}.m4s`),
  };
  requireCheck(
    "W3",
    "单槽启动后仅 HLS 已保存分片各请求一次，DASH 尚未取片",
    retained.hls.every(url => countOf(url) === 1) &&
      retained.dash.every(url => countOf(url) === 0) &&
      countOf("/queue/seg0.ts") === 0,
    { hits }
  );

  // 只终止扩展 Service Worker；Offscreen 文档与在途下载保留。
  // ServiceWorker 域挂在页面级 CDP 会话上（浏览器级会话不支持该域）。
  let stopMethod = "ServiceWorker.stopAllWorkers";
  try {
    await browserCdp.send("ServiceWorker.enable");
    await browserCdp.send("ServiceWorker.stopAllWorkers");
  } catch (error) {
    stopMethod = "Target.closeTarget";
    evidence.stopFallbackError = String(error);
    const targets = await workerTargets();
    if (!targets.length) throw new Error("No extension service worker target to close");
    await browserCdp.send("Target.closeTarget", { targetId: targets[0].targetId });
  }
  evidence.stopMethod = stopMethod;
  await until("extension worker target stopped", async () => (await workerTargets()).length === 0, 10000);
  evidence.workerTargetGone = true;
  // Worker 停止期间由 Offscreen 继续下载：只放行两个 HLS 分片。
  const releasedWhileStopped = releaseSome("hls", 2);
  const grown = await until("segments saved while worker stopped", async () => {
    const s = await snapshot(ids.hls, "hls");
    return s.segments.filter(x => x.hash).length >= 4 && s;
  }, 20000);
  evidence.releasedWhileStopped = releasedWhileStopped;
  const savedBefore = before.hls.segments.filter(x => x.hash).length;
  const savedAfter = grown.segments.filter(x => x.hash).length;
  // Offscreen 写库后的状态广播可能唤醒 Worker，故只以“停止窗口起点”作为 Stop 证据。
  evidence.workerTargetsAfterRelease = (await workerTargets()).length;
  requireCheck("W4", "Worker 停止期间 Offscreen 仍在下载并写库", evidence.workerTargetGone === true && savedBefore === 2 && savedAfter >= 4, { savedBefore, savedAfter, releasedWhileStopped, workerTargetsAfterRelease: evidence.workerTargetsAfterRelease });

  // 由 Popup 发消息唤醒 Worker；Offscreen 不重建。
  await popup.evaluate(() => chrome.runtime.sendMessage({ type: "GET_ALL_UNIFIED_TASKS" })).catch(error => ({ wakeError: String(error) }));
  worker = await until("restarted worker without old globals", async () => {
    const workers = session.context.serviceWorkers();
    const candidate = workers[workers.length - 1];
    if (!candidate) return null;
    try {
      const nonce = await Promise.race([candidate.evaluate(() => globalThis.__v034WorkerNonce ?? null), new Promise(resolve => setTimeout(() => resolve("TIMEOUT"), 1000))]);
      return nonce === null ? candidate : null;
    } catch {
      return null;
    }
  }, 20000);
  await worker.evaluate(() => { globalThis.__v034WorkerNonce = "worker-restarted"; });
  const restartedIdentity = await identity();
  requireCheck("W5", "仅 Worker 重启：旧全局状态丢失且新实例已接管", initialIdentity.nonce === "worker-original" && restartedIdentity.nonce === "worker-restarted", { initialIdentity, restartedIdentity, stopMethod });
  const afterDocument = await offscreenContext();
  requireCheck("W6", "Offscreen 文档未随 Worker 重启而重建", afterDocument.length === 1 && afterDocument[0].documentId === beforeDocument[0]?.documentId, { beforeDocument, afterDocument });

  const list = await until("unified list after worker restart", async () => {
    const l = await tasks();
    return l.some(t => t.id === ids.hls) && l;
  });
  const active = ["running", "downloading"];
  const running = list.filter(t => active.includes(t.status));
  requireCheck("W7", "恢复后 free 单槽不超额且任务顺序保持", running.length === 1 && active.includes(list.find(t => t.id === ids.hls)?.status) && list.find(t => t.id === ids.dash)?.status === "queued" && list.find(t => t.id === ids.queue)?.status === "queued", { statuses: list.map(t => ({ id: t.id, status: t.status })) });
  requireCheck("W8", "重启后不重抓 HLS 已保存分片，DASH 仍未取片", retained.hls.every(url => countOf(url) === 1) && retained.dash.every(url => countOf(url) === 0), { retained, hits });
  requireCheck("W9", "唯一槽位未释放前 DASH 与第三个任务均不派发", countOf("/queue/seg0.ts") === 0 && retained.dash.every(url => countOf(url) === 0), { queueHits: countOf("/queue/seg0.ts"), dashHits: retained.dash.map(url => countOf(url)) });

  // 清空在途 HLS 任务，释放 free 档唯一槽位；DASH 按入队顺序获得槽位。
  const cancelHls = await message({ type: "CANCEL_HLS_DOWNLOAD", taskId: ids.hls, tabId });
  requireCheck("W10", "释放槽位前可正常取消运行中的 HLS 任务", cancelHls?.ok === true, cancelHls);
  const dashPartial = await until("dash partial IDB after hls cancel", async () => {
    const s = await snapshot(ids.dash, "dash");
    return [0, 1].every(i => s.segments.some(x => x.uri?.endsWith(`/seg${i}.m4s`) && x.hash)) && s;
  }, 30000);
  const afterHlsCancel = await tasks();
  requireCheck(
    "W10b",
    "HLS 释放后仅 DASH 获得唯一槽位，第三个任务继续排队",
    active.includes(afterHlsCancel.find(t => t.id === ids.dash)?.status) &&
      afterHlsCancel.find(t => t.id === ids.queue)?.status === "queued" &&
      retained.dash.every(url => countOf(url) === 1) &&
      countOf("/queue/seg0.ts") === 0,
    { statuses: afterHlsCancel.map(t => ({ id: t.id, status: t.status })), dashSegments: dashPartial.segments.length }
  );

  // 再清空 DASH，让第三个任务按序获得槽位并恰好派发一次。
  const cancelDash = await message({ type: "CANCEL_DASH_DOWNLOAD", taskId: ids.dash, tabId });
  requireCheck("W10c", "DASH 完成后可正常清空并继续释放槽位", cancelDash?.ok === true, cancelDash);
  const promoted = await until("queued task promoted", async () => {
    const l = await tasks();
    const t = l.find(x => x.id === ids.queue);
    return t && t.status !== "queued" && t;
  }, 20000);
  await until("queued task transport request", async () => countOf("/queue/seg0.ts") === 1);
  await new Promise(resolve => setTimeout(resolve, 500));
  requireCheck("W11", "排队任务在槽位按序释放后恰好派发一次", countOf("/queue/seg0.ts") === 1 && promoted.status !== "queued", { queueHits: countOf("/queue/seg0.ts"), promoted });
  releaseAll("queue");
  await until("queued task completed", async () => (await tasks()).find(t => t.id === ids.queue && t.status === "completed"), 30000);
  requireCheck("W12", "排队任务正常完成且仍只请求一次", countOf("/queue/seg0.ts") === 1, { queueHits: countOf("/queue/seg0.ts") });
  const counts = hits.reduce((map, hit) => ({ ...map, [hit.url]: (map[hit.url] ?? 0) + 1 }), {});
  const duplicates = Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 1));
  evidence.duplicateRequests = duplicates;
  requireCheck("W13", "整轮没有重复媒体请求（含重启与排队晋升）", Object.keys(duplicates).length === 0, duplicates);

  evidence.identity = { initialIdentity, restartedIdentity };
  evidence.documents = { beforeDocument, afterDocument };
  evidence.finalTasks = await tasks();
  evidence.retainedHits = Object.fromEntries(Object.values(retained).flat().map(url => [url, countOf(url)]));
  evidence.queueHits = countOf("/queue/seg0.ts");
  evidence.releasedWhileStopped = releasedWhileStopped;
  evidence.savedWhileStopped = grown.segments.length;
} catch (error) {
  evidence.error = String(error?.stack ?? error);
  try {
    evidence.failureTasks = popup ? await tasks() : null;
    evidence.failureContexts = worker ? await offscreenContext() : null;
  } catch (inspectionError) {
    evidence.inspectionError = String(inspectionError);
  }
  check("ERROR", "运行未抛异常", false, evidence.error);
} finally {
  evidence.hits = hits;
  await session?.context.close().catch(error => {
    evidence.closeError = String(error);
    check("cleanup", "隔离浏览器正常关闭", false, evidence.closeError);
  });
  for (const item of pending) item.res.destroy();
  server.closeAllConnections();
  await closeServer(server);
  fs.writeFileSync(path.join(ARTIFACTS, "evidence.json"), JSON.stringify(evidence, null, 2));
  const failed = finish(path.join(ARTIFACTS, "checks.json"));
  console.log(`ARTIFACTS=${ARTIFACTS}`);
  process.exitCode = failed ? 1 : 0;
}