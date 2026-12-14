#!/usr/bin/env node
/**
 * 阶段 1 QA-3：命名规则、目录与并发回归（真实浏览器）。
 *
 * 只新增用例，不改既有断言/夹具：
 * - 直链 / HLS / DASH / MSE 四个引擎，在自定义规则与目录下真实落盘
 * - 规则模板生成文件名，目录按规则 folder 落地
 * - 同名产物再次导出时 exportReconcile 以 Chrome 实际名（(1)）对账
 * - 直播分卷在规则目录下按 `-vN` 命名并自动保存
 *
 * 运行：npm run build && node e2e/v070-naming-folder.mjs [--browser chrome]
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createChecker,
  launchExtension,
  openPopup,
  refreshFrom,
  shoot,
  startStaticServer,
  closeServer,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts", "qa-phase1");
const FIXTURES = path.join(ARTIFACTS, "naming-fixtures");
const FFMPEG = "ffmpeg";
const FFPROBE = "ffprobe";
const CHANNEL = process.argv.includes("--browser")
  ? process.argv[process.argv.indexOf("--browser") + 1]
  : "chrome";
const SAMPLE = fs.readFileSync(path.join(ROOT, "e2e", "fixtures", "direct-tiny.mp4"));
const RUN = Date.now();
const RULE_DIR = `QA-Naming/${RUN}/rules`;
const DEFAULT_DIR = `QA-Naming/${RUN}/default`;

fs.mkdirSync(ARTIFACTS, { recursive: true });
fs.mkdirSync(FIXTURES, { recursive: true });

function ffmpeg(args) {
  execFileSync(FFMPEG, ["-v", "error", "-y", ...args], { stdio: "inherit" });
}

const HLS_DIR = path.join(FIXTURES, "hls");
fs.mkdirSync(HLS_DIR, { recursive: true });
if (!fs.existsSync(path.join(HLS_DIR, "video-ts.m3u8"))) {
  ffmpeg(["-f", "lavfi", "-i", "testsrc=size=320x180:rate=25:duration=6", "-c:v", "libx264",
    "-pix_fmt", "yuv420p", "-g", "25", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
    "-hls_segment_type", "mpegts", "-hls_segment_filename", path.join(HLS_DIR, "video-ts%d.ts"),
    path.join(HLS_DIR, "video-ts.m3u8")]);
}
const HLS_SEGMENTS = fs.readdirSync(HLS_DIR).filter((name) => /^video-ts\d+\.ts$/.test(name))
  .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
const HLS_BYTES = Buffer.concat(HLS_SEGMENTS.map((name) => fs.readFileSync(path.join(HLS_DIR, name))));

const MSE_FILE = path.join(FIXTURES, "mse-audio.mp4");
if (!fs.existsSync(MSE_FILE) || fs.statSync(MSE_FILE).size < 1024 * 1024) {
  ffmpeg(["-f", "lavfi", "-i", "sine=frequency=330:duration=90", "-c:a", "aac", "-b:a", "512k",
    "-frag_duration", "1000000",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof+global_sidx", "-f", "mp4", MSE_FILE]);
}
const MSE_BYTES = fs.readFileSync(MSE_FILE);

// 直播：两段之间带 discontinuity，录制时可切出两卷。
const LIVE_SEGMENT = fs.readFileSync(path.join(HLS_DIR, HLS_SEGMENTS[0]));
const LIVE_START = new Date();
const LIVE_BODY = [
  "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:1",
  `#EXT-X-PROGRAM-DATE-TIME:${LIVE_START.toISOString()}`,
  "#EXTINF:2,", "live1.ts",
  `#EXT-X-PROGRAM-DATE-TIME:${new Date(LIVE_START.getTime() + 2000).toISOString()}`,
  "#EXT-X-DISCONTINUITY",
  "#EXTINF:2,", "live2.ts",
  "",
].join("\n");

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>QA Naming Page</title></head>
<body><video src="/media/direct.mp4" title="QA Direct" preload="none" width="240"></video><pre>loading</pre>
<script>
Promise.all([
  fetch('/hls/video-ts.m3u8', { cache: 'no-store' }),
  fetch('/dash/d3-video-only/manifest.mpd', { cache: 'no-store' }),
]).then(() => { document.querySelector('pre').textContent = 'loaded'; window.__loaded = true; })
  .catch((error) => { document.querySelector('pre').textContent = 'error ' + error; });
</script></body></html>`;

const MSE_PAGE = `<!doctype html><meta charset="utf-8"><title>QA MSE Naming</title>
<video id="v" muted autoplay playsinline width="320"></video><pre id="status">init</pre>
<script>
  window.__load = async () => {
    try {
      const first = await fetch('/mse-audio.mp4', { headers: { Range: 'bytes=0-65535' } });
      const total = Number(first.headers.get('content-range').split('/')[1]);
      const rest = await fetch('/mse-audio.mp4', { headers: { Range: 'bytes=65536-' + (total - 1) } });
      const bytes = new Uint8Array(total);
      bytes.set(new Uint8Array(await first.arrayBuffer()), 0);
      bytes.set(new Uint8Array(await rest.arrayBuffer()), 65536);
      const source = new MediaSource();
      const video = document.getElementById('v');
      video.src = URL.createObjectURL(source);
      await new Promise((resolve) => source.addEventListener('sourceopen', resolve, { once: true }));
      const buffer = source.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
      buffer.appendBuffer(bytes);
      await new Promise((resolve, reject) => {
        buffer.addEventListener('updateend', resolve, { once: true });
        buffer.addEventListener('error', () => reject(new Error('append')), { once: true });
      });
      source.endOfStream();
      await video.play().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 1200));
      window.__status = 'played rs=' + video.readyState + ' total=' + total;
      document.getElementById('status').textContent = window.__status;
    } catch (error) { window.__status = 'error ' + error; }
  };
</script>`;

const LIVE_PAGE = `<!doctype html><meta charset="utf-8"><title>QA Live Naming</title>
<video src="/live/stream.m3u8" title="QA Live Stream" preload="none" width="320"></video>
<script>window.__loaded = true;</script>`;

const routes = {
  "/qa-naming/page.html": { headers: { "content-type": "text/html; charset=utf-8" }, body: PAGE },
  "/qa-naming/mse.html": { headers: { "content-type": "text/html; charset=utf-8" }, body: MSE_PAGE },
  "/qa-naming/live.html": { headers: { "content-type": "text/html; charset=utf-8" }, body: LIVE_PAGE },
  "/media/direct.mp4": { headers: { "content-type": "video/mp4" }, body: SAMPLE },
  "/hls/video-ts.m3u8": {
    headers: { "content-type": "application/vnd.apple.mpegurl" },
    body: fs.readFileSync(path.join(HLS_DIR, "video-ts.m3u8")),
  },
  "/live/stream.m3u8": {
    headers: { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" },
    body: LIVE_BODY,
  },
  "/live/live1.ts": { headers: { "content-type": "video/mp2t" }, body: LIVE_SEGMENT },
  "/live/live2.ts": { headers: { "content-type": "video/mp2t" }, body: LIVE_SEGMENT },
  "/mse-audio.mp4": {
    handler(req, res) {
      const base = { "content-type": "audio/mp4", "accept-ranges": "bytes", "cache-control": "no-store" };
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (!match) {
        res.writeHead(200, { ...base, "content-length": String(MSE_BYTES.length) });
        res.end(MSE_BYTES);
        return;
      }
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), MSE_BYTES.length - 1);
      const body = MSE_BYTES.subarray(start, end + 1);
      res.writeHead(206, { ...base, "content-range": `bytes ${start}-${end}/${MSE_BYTES.length}`, "content-length": String(body.length) });
      res.end(body);
    },
  },
};
for (const name of HLS_SEGMENTS) {
  routes[`/hls/${name}`] = { headers: { "content-type": "video/mp2t" }, body: fs.readFileSync(path.join(HLS_DIR, name)) };
}
for (const file of fs.readdirSync(path.join(ROOT, "e2e", "media", "dash-samples", "d3-video-only"))) {
  routes[`/dash/d3-video-only/${file}`] = {
    headers: { "content-type": path.extname(file) === ".mpd" ? "application/dash+xml" : "video/iso.segment" },
    body: fs.readFileSync(path.join(ROOT, "e2e", "media", "dash-samples", "d3-video-only", file)),
  };
}

const { check, finish } = createChecker();

async function until(fn, accept, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${label}: timeout (${JSON.stringify(last)})`);
}

const message = (popup, payload) => popup.evaluate((data) => chrome.runtime.sendMessage(data), payload);

function card(popup, url) {
  return popup.locator(".video-card").filter({
    has: popup.locator(`.video-url[title=${JSON.stringify(url)}]`),
  });
}

function probe(file) {
  const info = spawnSync(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", file], { encoding: "utf8" });
  let parsed = {};
  try { parsed = JSON.parse(info.stdout); } catch {}
  return parsed.streams ?? [];
}

async function downloads(popup) {
  return popup.evaluate(async () => (await chrome.downloads.search({ state: "complete" }))
    .map(({ id, filename, exists }) => ({ id, filename, exists })));
}

async function newDownloads(popup, previous) {
  const ids = new Set(previous.map((item) => item.id));
  return until(async () => (await downloads(popup)).filter((item) => !ids.has(item.id)),
    (items) => items.length > 0, "原生下载落盘", 90000);
}

let session;
let popup;
let server;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "vd-qa3-"));
const downloadsPath = path.join(temp, "downloads");
fs.mkdirSync(downloadsPath);
let stage = "启动";
try {
  server = await startStaticServer({ root: ROOT, port: 0, routes });
  const BASE = `http://localhost:${server.address().port}`;
  session = await launchExtension({
    dist: DIST,
    browsersPath: path.join(ROOT, ".pw-browsers"),
    channel: CHANNEL,
    userDataDir: path.join(temp, "profile"),
    downloadsPath,
  });
  const version = session.context.browser()?.version() ?? "";
  console.log(`浏览器：${CHANNEL} ${version}`);
  const downloadCdp = await session.context.browser().newBrowserCDPSession();
  await downloadCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsPath });
  await downloadCdp.detach();

  popup = await openPopup(session.context, session.extensionId);
  popup.setDefaultTimeout(30000);
  await popup.evaluate((config) => chrome.storage.local.set(config), {
    downloadFolder: DEFAULT_DIR,
    namingRules: [{ hostname: "localhost", source: "template", template: "Rule", folder: RULE_DIR }],
    licenseState: { key: "QA-PHASE1", tier: "premium", expiresAt: null, lastVerifiedAt: Date.now() },
    liveVolumeSettings: { enabled: true, maxBytesMiB: 64, maxDurationMin: 1 },
    vodConcurrency: 3,
  });
  await popup.reload({ waitUntil: "load" });
  popup.setDefaultTimeout(30000);
  // 许可证只在 Worker 首次启动时读取；重启 Worker 让 premium 档生效。
  {
    const cdp = await session.context.newCDPSession(popup);
    const targets = async () => (await cdp.send("Target.getTargets")).targetInfos.filter((entry) =>
      entry.type === "service_worker" && entry.url.startsWith(`chrome-extension://${session.extensionId}/`));
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    await until(async () => {
      const running = await targets();
      for (const target of running) {
        await cdp.send("Target.closeTarget", { targetId: target.targetId }).catch(() => {});
      }
      return (await targets()).length;
    }, (count) => count === 0, "Worker 已停止（应用档位）", 20000);
    await until(async () => {
      await message(popup, { type: "GET_ALL_TAB_MEDIA" }).catch(() => null);
      return (await targets()).length;
    }, (count) => count === 1, "Worker 已重启（应用档位）", 30000);
    await cdp.detach().catch(() => {});
  }
  await popup.reload({ waitUntil: "load" });
  popup.setDefaultTimeout(30000);
  const tier = await message(popup, { type: "GET_LICENSE_STATE" }).then((state) => state?.tier);
  check("naming-tier", "测试档位置为 premium（分卷与并发 3 可用）", tier === "premium", String(tier));
  // LicensePanel 在设置面板内挂载时才回填 UI 档位；打开一次让直播按钮解锁。
  await popup.locator(".toolbar-btn", { hasText: "⚙" }).click();
  await popup.waitForTimeout(1200);
  const settingsClose = popup.locator(".settings-close");
  if (await settingsClose.count()) await settingsClose.click();

  // ---------- 直链 + HLS + DASH ----------
  stage = "直链/HLS/DASH 命名与目录";
  const page = await session.context.newPage();
  await page.goto(`${BASE}/qa-naming/page.html`, { waitUntil: "load" });
  await page.waitForFunction(() => window.__loaded === true, undefined, { timeout: 20000 });
  await refreshFrom(popup, page);
  const tabId = await popup.evaluate(async (url) =>
    (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, `${BASE}/qa-naming/page.html`);
  const directUrl = `${BASE}/media/direct.mp4`;
  const hlsUrl = `${BASE}/hls/video-ts.m3u8`;
  const dashUrl = `${BASE}/dash/d3-video-only/manifest.mpd`;
  for (const url of [directUrl, hlsUrl, dashUrl]) await card(popup, url).waitFor({ timeout: 30000 });

  const suggested = { filenameStem: "should-be-ignored", filenameStemIsSuggested: true, tabId };
  const before = await downloads(popup);
  const bulk = await message(popup, {
    type: "BULK_DOWNLOAD",
    tabId,
    items: [
      { ...suggested, url: directUrl, kind: "file" },
      { ...suggested, url: hlsUrl, kind: "hls" },
      { ...suggested, url: dashUrl, kind: "dash", videoRepresentationId: "0" },
    ],
  });
  check("naming-bulk", "三类媒体以建议名提交成功，规则接管命名", bulk?.ok && bulk.results.every((item) => item.ok),
    JSON.stringify(bulk));

  const directTask = bulk.results[0].taskId;
  const hlsTask = bulk.results[1].taskId;
  const dashTask = bulk.results[2].taskId;
  await until(async () => (await downloads(popup)).length > before.length, (value) => value,
    "直链下载完成", 60000);
  const hlsPanel = card(popup, hlsUrl).locator(".hls-download").last();
  await hlsPanel.waitFor();
  await until(async () => hlsPanel.getAttribute("data-task-status"), (status) => status === "completed",
    "HLS 分片完成", 90000);
  const merge = hlsPanel.locator(".hls-download-merge");
  if (await merge.count()) await merge.click().catch(() => {});
  await until(async () => hlsPanel.getAttribute("data-export-status"), (status) => status === "saved" || status === "failed",
    "HLS 导出结束", 60000);
  const dashPanel = card(popup, dashUrl).locator("[data-dash-status]");
  await dashPanel.waitFor();
  await until(async () => dashPanel.getAttribute("data-dash-export"), (status) => status === "saved" || status === "failed",
    "DASH 导出结束", 90000);
  await until(async () => (await downloads(popup)).length >= before.length + 3, (value) => value,
    "三类产物落盘", 90000);
  const saved = (await downloads(popup)).filter((item) => !before.some((old) => old.id === item.id));
  const inRule = saved.filter((item) => item.filename.split(path.sep).join("/").includes(RULE_DIR) && item.exists);
  const directFile = inRule.find((item) => item.filename.endsWith("/Rule.mp4") &&
    fs.readFileSync(item.filename).equals(SAMPLE));
  const hlsFile = inRule.find((item) => item.filename.endsWith(".ts") &&
    fs.readFileSync(item.filename).equals(HLS_BYTES));
  const dashFile = inRule.find((item) => item.filename.endsWith(".mp4") &&
    /Rule(?: \(\d+\))?\.mp4$/.test(item.filename) && item.id !== directFile?.id &&
    probe(item.filename).some((stream) => stream.codec_type === "video"));
  check("naming-path", "直链/HLS/DASH 产物全部落到规则目录，文件名使用规则模板",
    inRule.length === 3 && !!directFile && !!hlsFile && !!dashFile,
    JSON.stringify(saved.map((item) => item.filename)));
  check("naming-direct-hash", "直链产物字节与源文件一致", !!directFile,
    directFile ? `${directFile.filename}` : "missing");
  check("naming-hls-hash", "HLS TS 产物与按序拼接分片完全一致", !!hlsFile,
    hlsFile ? `${hlsFile.filename} ${fs.statSync(hlsFile.filename).size}` : "missing");
  check("naming-dash-video", "DASH 产物 FFprobe 含视频流且位于规则目录", !!dashFile,
    dashFile ? `${dashFile.filename} ${JSON.stringify(probe(dashFile.filename))}` : "missing");
  await shoot(popup, path.join(ARTIFACTS, "qa3-four-engines.png"));

  // ---------- exportReconcile：同名二次导出 ----------
  stage = "exportReconcile 同名对账";
  const beforeSecond = await downloads(popup);
  const second = await message(popup, {
    type: "BULK_DOWNLOAD", tabId,
    items: [{ ...suggested, url: hlsUrl, kind: "hls" }],
  });
  check("naming-second-submit", "同名 HLS 二次任务成功入队", second?.results?.[0]?.ok === true, JSON.stringify(second));
  await until(async () => hlsPanel.getAttribute("data-task-status"), (status) => status === "completed",
    "二次 HLS 分片完成", 90000);
  const merge2 = hlsPanel.locator(".hls-download-merge");
  if (await merge2.count()) await merge2.click().catch(() => {});
  await until(async () => (await downloads(popup)).length > beforeSecond.length, (value) => value,
    "二次导出落盘", 90000);
  const actual = await hlsPanel.locator("[data-save-actual-filename]").textContent().catch(() => "");
  const secondFile = (await downloads(popup)).find((item) =>
    !beforeSecond.some((old) => old.id === item.id));
  check("naming-reconcile", "同名导出以 Chrome 实际文件名 (1) 回写并对账为 saved",
    /\(\d+\)\.ts$/.test(secondFile?.filename ?? "") &&
      String(actual).includes("(") && String(actual).endsWith(".ts") &&
      (await hlsPanel.getAttribute("data-export-status")) === "saved",
    JSON.stringify({ actual, secondFile, export: await hlsPanel.getAttribute("data-export-status"), taskId: second?.results?.[0]?.taskId, firstTask: hlsTask, dashTask, directTask }));

  // ---------- MSE ----------
  stage = "MSE 命名与目录";
  const msePage = await session.context.newPage();
  await msePage.goto(`${BASE}/qa-naming/mse.html`, { waitUntil: "load" });
  await refreshFrom(popup, msePage);
  await popup.waitForFunction((url) => document.querySelector(".page-url")?.title === url,
    `${BASE}/qa-naming/mse.html`);
  const mseTabId = await popup.evaluate(async (url) =>
    (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, `${BASE}/qa-naming/mse.html`);
  const toggleCdp = await session.context.newCDPSession(popup);
  await toggleCdp.send("Runtime.evaluate", {
    userGesture: true,
    expression: `(() => {
      const button = [...document.querySelectorAll('button[aria-pressed]')]
        .find((element) => /network detection|网络识别/i.test((element.getAttribute('aria-label') || '') + ' ' + element.textContent) && !element.disabled);
      if (button) button.click();
    })()`,
  });
  await toggleCdp.detach().catch(() => {});
  await until(async () => ({
    target: (await message(popup, { type: "GET_NETWORK_MEDIA_TARGET" }))?.tabId,
    granted: await popup.evaluate(() => chrome.permissions.contains({ permissions: ["webRequest"] })),
  }), (state) => state.target === mseTabId && state.granted, "MSE 网络识别授权", 30000);
  await msePage.evaluate(() => window.__load());
  await msePage.waitForFunction(() => window.__status, undefined, { timeout: 30000 });
  await refreshFrom(popup, msePage);
  const mseUrl = `${BASE}/mse-audio.mp4`;
  await card(popup, mseUrl).waitFor({ timeout: 30000 });
  const beforeMse = await downloads(popup);
  const mseBulk = await message(popup, {
    type: "BULK_DOWNLOAD", tabId: mseTabId,
    items: [{ ...suggested, tabId: mseTabId, url: mseUrl, kind: "mse" }],
  });
  await until(async () => (await downloads(popup)).length > beforeMse.length, (value) => value,
    "MSE 产物落盘", 90000);
  const mseFile = (await downloads(popup)).find((item) => !beforeMse.some((old) => old.id === item.id));
  check("naming-mse", "MSE 音频产物按规则命名 .m4a 并落在规则目录",
    mseBulk?.results?.[0]?.ok === true && mseFile?.filename.endsWith("/Rule.m4a") &&
      mseFile.filename.split(path.sep).join("/").includes(RULE_DIR) &&
      probe(mseFile.filename).every((stream) => stream.codec_type === "audio"),
    JSON.stringify({ mseBulk, mseFile }));

  // ---------- 直播分卷 ----------
  stage = "直播分卷命名与目录";
  const livePage = await session.context.newPage();
  await livePage.goto(`${BASE}/qa-naming/live.html`, { waitUntil: "load" });
  await livePage.waitForFunction(() => window.__loaded === true, undefined, { timeout: 20000 });
  await refreshFrom(popup, livePage);
  const liveUrl = `${BASE}/live/stream.m3u8`;
  const liveCard = popup.locator(".video-card").filter({
    has: popup.locator(`.video-url[title^="${liveUrl}"]`),
  });
  await liveCard.waitFor({ timeout: 30000 });
  await liveCard.getByText("LIVE", { exact: true }).waitFor({ timeout: 20000 });
  const beforeLive = await downloads(popup);
  await liveCard.locator(".live-record-btn").click();
  const livePanel = liveCard.locator("[data-live-volumes]");
  await livePanel.waitFor({ timeout: 30000 });
  await until(async () => livePanel.getAttribute("data-live-volumes"), (count) => Number(count) >= 1,
    "第一分卷封卷", 60000);
  const firstVolume = livePanel.locator('[data-live-volume="1"]');
  await until(async () => firstVolume.getAttribute("data-volume-export"), (status) => status === "saved",
    "第一分卷自动保存", 90000);
  const stop = liveCard.getByRole("button", { name: /停止录制|Stop recording/i });
  if (await stop.count()) await stop.first().click();
  await until(async () => Number(await livePanel.getAttribute("data-live-volumes")), (count) => count >= 2,
    "停止后末卷封卷", 60000);
  await until(async () => (await downloads(popup)).length >= beforeLive.length + 2, (value) => value,
    "分卷产物落盘", 90000);
  const liveFiles = (await downloads(popup)).filter((item) => !beforeLive.some((old) => old.id === item.id));
  const names = liveFiles.map((item) => item.filename);
  check("naming-live-dir", "直播两卷均落在规则目录并按 -v1/-v2 分卷命名",
    liveFiles.length >= 2 && liveFiles.some((item) => /-v1\.ts$/.test(item.filename)) &&
      liveFiles.some((item) => /-v2\.ts$/.test(item.filename)) &&
      liveFiles.every((item) => item.filename.split(path.sep).join("/").includes(RULE_DIR)),
    JSON.stringify(names));
  check("naming-live-rule", "直播录制（未手输名）应沿用命名规则模板 Rule",
    liveFiles.length >= 2 &&
      liveFiles.some((item) => /\/Rule-v1\.ts$/.test(item.filename)) &&
      liveFiles.some((item) => /\/Rule-v2\.ts$/.test(item.filename)),
    JSON.stringify(names));

  const liveTasks = ((await message(popup, { type: "GET_ALL_UNIFIED_TASKS" }))?.tasks ?? [])
    .map((entry) => entry.task)
    .filter((task) => task?.sourceUrl === liveUrl);
  check(
    "naming-live-task",
    "直播任务记录同样保存规则基名，而非页面标题建议名",
    liveTasks.some((task) => task.filenameStem === "Rule"),
    JSON.stringify(liveTasks.map((task) => ({
      id: task.id,
      filenameStem: task.filenameStem,
      downloadFolder: task.downloadFolder,
    })))
  );
  await shoot(popup, path.join(ARTIFACTS, "qa3-live-volumes.png"));

  fs.writeFileSync(path.join(ARTIFACTS, "qa3-evidence.json"), JSON.stringify({
    channel: CHANNEL, version, extensionId: session.extensionId, ruleDir: RULE_DIR,
    tier, downloads: await downloads(popup), livePlaylist: LIVE_BODY,
  }, null, 2));
} catch (error) {
  check("Q3-FATAL", `脚本执行（阶段 ${stage}）`, false, error?.stack ?? String(error));
  if (popup) await shoot(popup, path.join(ARTIFACTS, "qa3-fatal.png")).catch(() => {});
} finally {
  await session?.context.close().catch(() => {});
  if (server) await closeServer(server).catch(() => {});
}

const failed = finish();
process.exit(failed ? 1 : 0);
