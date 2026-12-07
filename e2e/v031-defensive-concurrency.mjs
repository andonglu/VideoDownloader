import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { closeServer, launchExtension, openPopup, startStaticServer } from "./lib.mjs";

// Run only after the integrated build is available. Its manifest version may
// still match an older dist, so require explicit confirmation rather than infer freshness.
const { values } = parseArgs({ options: {
  browser: { type: "string", default: process.env.VD_BROWSER_CHANNEL || "chromium" },
  "integrated-dist": { type: "boolean" },
} });
const channels = new Map([["chromium", undefined], ["chrome", "chrome"], ["edge", "msedge"], ["msedge", "msedge"]]);
assert(channels.has(values.browser), "--browser must be chromium, chrome, edge or msedge");
if (!values["integrated-dist"]) {
  console.error("未执行：请先确认 dist 已包含集成后的 V0.3.1 防御性变更，再加 --integrated-dist。");
  process.exit(2);
}

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DIST = path.join(ROOT, "dist");
assert(fs.existsSync(path.join(DIST, "manifest.json")), "缺少 dist/manifest.json，请先构建集成版本");
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-v031-defensive-"));
const emptyRoot = path.join(workDir, "empty");
fs.mkdirSync(emptyRoot);
const routes = Object.create(null);
const requests = [];
const legs = [401, 403].map((status, index) => {
  const name = index === 0 ? "a" : "b";
  const base = `/fixture/${name}`;
  return {
    name, status,
    manifest: `${base}/index.m3u8`,
    segment: `${base}/denied.ts`,
    size: `${base}/size.mp4`,
  };
});

const noStore = { "cache-control": "no-store" };
const reply = (res, status, headers, body = "") => res.writeHead(status, { ...noStore, ...headers }).end(body);

// Let each real Offscreen segment request reach the server, then withhold its
// response so navigation/close and the other task's denial happen during actual overlap.
function denialGate(status) {
  const pending = new Set();
  const aborts = [];
  let released = false;
  function deny(res) {
    if (!res.destroyed) reply(res, status, { "content-type": "text/plain" }, `Fixture HTTP ${status}`);
  }
  return {
    aborts,
    handler(req, res) {
      if (released || req.method !== "GET") return deny(res);
      pending.add(res);
      res.once("close", () => {
        if (!res.writableFinished) aborts.push(req.url);
        pending.delete(res);
      });
    },
    release() {
      released = true;
      for (const res of pending) deny(res);
      pending.clear();
    },
  };
}

for (const leg of legs) {
  leg.gate = denialGate(leg.status);
  routes[leg.segment] = { handler: leg.gate.handler };
  routes[leg.manifest] = {
    headers: { ...noStore, "content-type": "application/vnd.apple.mpegurl" },
    body: "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\ndenied.ts\n#EXT-X-ENDLIST\n",
  };
  routes[leg.size] = { status: leg.status, headers: noStore };
}

// This separate public fixture is for observing the browser's native page
// headers. Denied URLs always deny; there are no alternate credentials/routes.
const allowedPageOrigins = new Set();
routes["/fixture/probe"] = { handler(req, res) {
  const origin = req.headers.origin;
  if (!allowedPageOrigins.has(origin)) return reply(res, 400, {});
  reply(res, 200, { "access-control-allow-origin": origin, vary: "Origin" }, "ok");
} };

const retryManifest = "/fixture/retry/index.m3u8";
const retrySegment = "/fixture/retry/segment.ts";
// Deterministic transport bytes: this checks request policy and persistence, not decoding.
const retryBody = Buffer.alloc(188 * 4, 0x47);
routes[retryManifest] = {
  headers: { ...noStore, "content-type": "application/vnd.apple.mpegurl" },
  body: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n#EXT-X-ENDLIST\n",
};
let retrySegmentRequests = 0;
routes[retrySegment] = { handler(req, res) {
  if (req.headers.referer) return reply(res, 400, {});
  if (++retrySegmentRequests === 1) return reply(res, 503, {}, "Fixture HTTP 503");
  reply(res, 200, { "content-type": "video/mp2t" }, retryBody);
} };

function record(req, url, status) {
  if (!url.startsWith("/fixture/")) return;
  requests.push({
    url, target: req.url, method: req.method, status,
    referer: req.headers.referer, origin: req.headers.origin, range: req.headers.range,
  });
}

async function until(label, read, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(`等待超时：${label}`);
}

let mediaServer, pageServer, context, popup, mediaOrigin, extensionOrigin;
const hits = (url) => requests.filter((item) => item.url === url && item.status === undefined);
const responses = (url) => requests.filter((item) => item.url === url && item.status !== undefined);
const send = (message) => popup.evaluate((payload) => chrome.runtime.sendMessage(payload), message);

async function detected(leg, type = "GET_TAB_VIDEOS") {
  const result = await send({ type, tabId: leg.tabId });
  return result?.response?.videos?.some((video) => video.url === leg.mediaOrigin + leg.manifest) ?? false;
}

async function pageHeaders(leg, phase) {
  const target = `/fixture/probe?tab=${leg.name}&phase=${phase}`;
  const status = await leg.page.evaluate(async (probe) => {
    const response = await fetch(probe, { cache: "no-store" });
    return (await response.text()) === "ok" ? response.status : 0;
  }, mediaOrigin + target);
  assert.equal(status, 200, `${phase}: ${leg.name} 浏览器跨源请求没有成功`);
  assert.deepEqual(hits("/fixture/probe").filter((req) => req.target === target), [{
    url: "/fixture/probe", target, method: "GET", status: undefined,
    referer: `${leg.origin}/`, origin: leg.origin, range: undefined,
  }], `${phase}: ${leg.name} 原生 Referer / Origin 被改变`);
}

function assertExtensionHeaders(entry) {
  assert.equal(entry.referer, undefined, `${entry.url}: 扩展请求不应带 Referer`);
  // Chromium may omit Origin for extension GET/HEAD or send its own origin.
  assert([undefined, extensionOrigin].includes(entry.origin), `${entry.url}: 非原生扩展 Origin ${entry.origin}`);
}

function assertSingleDenial(resource, method, status) {
  const entries = hits(resource);
  assert.equal(entries.length, 1, `${resource}: 应只发一次请求，实际 ${JSON.stringify(entries)}`);
  assert.equal(entries[0].target, resource, `${resource}: 请求 URL 应保持原样`);
  assert.equal(entries[0].method, method, `${resource}: 请求方法应保持原样`);
  assert.equal(entries[0].range, undefined, `${resource}: 不应降级至 Range 请求`);
  assertExtensionHeaders(entries[0]);
  assert.deepEqual(responses(resource).map((entry) => entry.status), [status]);
}

async function verifyWorkerRestart(leg) {
  const cdp = await context.browser().newBrowserCDPSession();
  try {
    const worker = async () => {
      const { targetInfos } = await cdp.send("Target.getTargets");
      return targetInfos.find(({ type, url }) => type === "service_worker" && url.startsWith(`${extensionOrigin}/`));
    };
    const before = await until("重启前的扩展 Service Worker", worker);
    const extensionWorker = () => context.serviceWorkers().find((item) => item.url() === before.url);
    const original = await until("重启前的 Worker 执行环境", extensionWorker);
    // Chromium may reuse the target ID when the worker stops and starts.
    await original.evaluate(() => { globalThis.__vdE2eBeforeRestart = true; });
    const { success } = await cdp.send("Target.closeTarget", { targetId: before.targetId });
    assert(success, "未能停止扩展 Service Worker");
    await until("旧 Service Worker 已退出", async () => (await worker())?.targetId !== before.targetId);
    const result = await send({ type: "GET_TAB_VIDEOS", tabId: leg.tabId });
    assert(Array.isArray(result?.response?.videos), "重启后 Popup 应能收到真实扩展回复");
    const replacement = await until("重启后的 Worker 执行环境", extensionWorker);
    assert.equal(await replacement.evaluate(() => globalThis.__vdE2eBeforeRestart), undefined,
      "重启后的 Worker 不应保留旧实例的内存标记");
    await pageHeaders(leg, "after-worker-restart");
    await expectFailed(leg);
  } finally {
    await cdp.detach();
  }
}

async function task(leg) {
  const reply = await send({ type: "GET_DOWNLOAD_TASKS", tabId: leg.tabId });
  return reply?.tasks?.find((item) => item.id === leg.taskId);
}

async function expectFailed(leg) {
  const final = await until(`标签 ${leg.name} 的 HLS 任务失败`, async () => {
    const item = await task(leg);
    return item?.status === "failed" && item;
  });
  assert.match(final.error ?? "", new RegExp(`\\b${leg.status}\\b`), "任务应保留原始 HTTP 状态");
  assert.equal(final.retries, 0, "鉴权拒绝不应重试");
  assert.equal(final.completed, 0, "拒绝的分片不能标记为已下载");
  assert.equal(final.bytes, 0, "拒绝的响应不能当作媒体写入");
}

try {
  mediaServer = await startStaticServer({
    root: emptyRoot, port: 0, routes,
    onRequest: (req, url) => record(req, url),
    onResponse: ({ req, url, status }) => record(req, url, status),
  });
  mediaOrigin = `http://127.0.0.1:${mediaServer.address().port}`;
  legs[0].mediaOrigin = mediaOrigin;
  legs[1].mediaOrigin = `http://localhost:${mediaServer.address().port}`;
  const pageRoutes = { "/after-navigation": { headers: noStore, body: "fixture: new document" } };
  for (const leg of legs) {
    pageRoutes[`/${leg.name}`] = {
      headers: { ...noStore, "content-type": "text/html; charset=utf-8", "referrer-policy": "origin" },
      // The content script detects this source without Chromium playing it.
      body: `<!doctype html><title>Fixture ${leg.name}</title><video preload="none"><source src="${leg.mediaOrigin}${leg.manifest}" type="application/x-vd-fixture"></video>`,
    };
  }
  pageServer = await startStaticServer({ root: emptyRoot, port: 0, routes: pageRoutes });
  const { port } = pageServer.address();
  legs[0].origin = `http://127.0.0.1:${port}`;
  legs[1].origin = `http://localhost:${port}`;
  for (const leg of legs) allowedPageOrigins.add(leg.origin);

  const profile = { userDataDir: path.join(workDir, "profile"), downloadsPath: path.join(workDir, "downloads") };
  const browser = await launchExtension({
    ...profile,
    dist: DIST, browsersPath: path.join(ROOT, ".pw-browsers"),
    channel: channels.get(values.browser),
  });
  context = browser.context;
  assert(browser.extensionId, "未加载测试扩展");
  extensionOrigin = `chrome-extension://${browser.extensionId}`;
  const extensionWorker = context.serviceWorkers().find((worker) => worker.url().startsWith(`${extensionOrigin}/`));
  assert(extensionWorker, "未找到测试扩展 Service Worker");
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(DIST, "manifest.json"), "utf8")).version;
  assert.equal(await extensionWorker.evaluate(() => chrome.runtime.getManifest().version), expectedVersion);
  for (const leg of legs) {
    leg.page = await context.newPage();
    leg.pageUrl = `${leg.origin}/${leg.name}`;
    await leg.page.goto(leg.pageUrl, { timeout: 10000 });
  }
  // Runtime commands originate from the installed index.html, not the SW or
  // fixture's main world. Discovery comes from the installed content script.
  popup = await openPopup(context, browser.extensionId);
  for (const leg of legs) {
    const ids = await popup.evaluate(async (url) => (await chrome.tabs.query({}))
      .filter((tab) => tab.url === url).map((tab) => tab.id), leg.pageUrl);
    assert.equal(ids.length, 1, `未能唯一定位真实标签页 ${leg.name}`);
    [leg.tabId] = ids;
    assert(Number.isInteger(leg.tabId));
    await until(`内容脚本上报标签 ${leg.name}`, () => detected(leg));
    await pageHeaders(leg, "baseline");
  }
  const [a, b] = legs;
  assert.notEqual(a.tabId, b.tabId);

  for (const leg of legs) {
    const result = await send({ type: "GET_VIDEO_SIZE", tabId: leg.tabId, url: leg.mediaOrigin + leg.size });
    assert.equal(result?.ok, false);
    assert.equal(result?.httpStatus, leg.status, "大小探测应保留 HEAD 拒绝的原始状态");
    const started = await send({ type: "START_HLS_DOWNLOAD", tabId: leg.tabId, url: leg.mediaOrigin + leg.manifest });
    assert(started?.ok && started.task?.id, `标签 ${leg.name} 启动失败：${JSON.stringify(started)}`);
    leg.taskId = started.task.id;
  }
  await until("两个不同标签的 Offscreen 分片同时到达", () => legs.every((leg) => hits(leg.segment).length > 0));
  assert(legs.every((leg) => responses(leg.segment).length === 0));
  for (const leg of legs) await pageHeaders(leg, "concurrent");

  await a.page.goto(`${a.origin}/after-navigation`, { timeout: 10000 });
  await until("A 导航后旧媒体记录清除", async () => !await detected(a));
  assert(await detected(b), "A 导航不应清除 B 的检测结果");
  await pageHeaders(b, "after-navigation");
  a.gate.release();
  await expectFailed(a);

  await a.page.close();
  assert(await detected(b), "关闭 A 不应清除 B 的检测结果");
  assert.equal((await task(b))?.status, "downloading", "B 应仍在等待其自身的分片响应");
  await pageHeaders(b, "after-close");
  assert.equal(b.gate.aborts.length, 0, "A 的导航、失败或关闭不应取消 B 的请求");
  b.gate.release();
  await expectFailed(b);

  for (const leg of legs) {
    assertSingleDenial(leg.size, "HEAD", leg.status);
    assertSingleDenial(leg.segment, "GET", leg.status);
    assert(hits(leg.manifest).length > 0);
    hits(leg.manifest).forEach(assertExtensionHeaders);
  }
  await verifyWorkerRestart(b);
  const started = await send({ type: "START_HLS_DOWNLOAD", tabId: b.tabId, url: mediaOrigin + retryManifest });
  assert(started?.ok && started.task?.id, `跨域下载启动失败：${JSON.stringify(started)}`);
  const finished = await until("跨域分片经一次重试完成", async () => {
    const item = await task({ tabId: b.tabId, taskId: started.task.id });
    return item?.status === "completed" && item;
  });
  assert.equal(finished.completed, 1);
  assert.equal(finished.failed, 0);
  assert.equal(finished.retries, 1);
  assert.equal(finished.bytes, retryBody.length);
  assert.deepEqual(responses(retrySegment).map(({ status }) => status), [503, 200]);
  assert.equal(hits(retrySegment).length, 2);
  hits(retrySegment).forEach(assertExtensionHeaders);
  assert(hits(retryManifest).length > 0);
  hits(retryManifest).forEach(assertExtensionHeaders);
  console.log(`[PASS] ${values.browser} ${context.browser().version()}: 双标签隔离、401/403 原样终止、Worker 重启保留失败任务、无 Referer 跨域下载（503 后一次重试）`);
} finally {
  for (const leg of legs) leg.gate.release();
  try {
    await context?.close();
  } finally {
    await Promise.all([mediaServer, pageServer].filter(Boolean).map(closeServer));
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
