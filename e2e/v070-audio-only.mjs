#!/usr/bin/env node
/**
 * 阶段 1 QA-4：仅音频（原格式）真实浏览器验收。
 *
 * 覆盖 HLS(TS)/HLS(fMP4)/DASH/MSE 四条链路：
 * - 勾选「仅音频（原格式）」后只请求音频清单/分片，不请求视频分片
 * - 导出后缀符合 C-E：HLS TS → .audio.ts，HLS fMP4/DASH/MSE → .m4a
 * - FFprobe 只报告音频流，FFmpeg 全解码通过
 * - HLS 仅音频任务暂停 → Worker 重启 → 恢复后仍按仅音频导出
 * - DASH 纯音频源（未勾选）也导出 .m4a
 *
 * 运行：npm run build && node e2e/v070-audio-only.mjs [--browser chrome]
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
const FIXTURES = path.join(ARTIFACTS, "audio-fixtures");
const FFMPEG = "ffmpeg";
const FFPROBE = "ffprobe";
const CHANNEL = process.argv.includes("--browser")
  ? process.argv[process.argv.indexOf("--browser") + 1]
  : "chrome";

fs.mkdirSync(ARTIFACTS, { recursive: true });
fs.mkdirSync(FIXTURES, { recursive: true });

function ffmpeg(args) {
  execFileSync(FFMPEG, ["-v", "error", "-y", ...args], { stdio: "inherit" });
}

function buildHlsFixtures() {
  const ts = path.join(FIXTURES, "hls-ts");
  const fmp4 = path.join(FIXTURES, "hls-fmp4");
  fs.mkdirSync(ts, { recursive: true });
  fs.mkdirSync(fmp4, { recursive: true });
  if (!fs.existsSync(path.join(ts, "audio-ts.m3u8"))) {
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-c:a", "aac", "-b:a", "96k",
      "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod", "-hls_segment_type", "mpegts",
      "-hls_segment_filename", path.join(ts, "audio-ts%d.ts"), path.join(ts, "audio-ts.m3u8")]);
  }
  if (!fs.existsSync(path.join(ts, "video-ts.m3u8"))) {
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=320x180:rate=25:duration=6", "-c:v", "libx264",
      "-pix_fmt", "yuv420p", "-g", "25", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
      "-hls_segment_type", "mpegts", "-hls_segment_filename", path.join(ts, "video-ts%d.ts"),
      path.join(ts, "video-ts.m3u8")]);
  }
  if (!fs.existsSync(path.join(fmp4, "audio-fmp4.m3u8"))) {
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=660:duration=6", "-c:a", "aac", "-b:a", "96k",
      "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4",
      "-hls_fmp4_init_filename", "audio-fmp4-init.mp4",
      "-hls_segment_filename", path.join(fmp4, "audio-fmp4%d.m4s"), path.join(fmp4, "audio-fmp4.m3u8")]);
  }
  const masters = {
    "master-ts.m3u8": [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="qa-audio",NAME="QA Audio",DEFAULT=YES,URI="audio-ts.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x180,AUDIO="qa-audio"',
      "video-ts.m3u8",
      "",
    ].join("\n"),
    "master-fmp4.m3u8": [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="qa-audio",NAME="QA Audio",DEFAULT=YES,URI="audio-fmp4.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x180,AUDIO="qa-audio"',
      "video-ts.m3u8",
      "",
    ].join("\n"),
  };
  for (const [name, body] of Object.entries(masters)) {
    fs.writeFileSync(path.join(fmp4, name), body);
  }
  // 两个主清单共用同一个 fixture 目录：TS 主清单也复制到 hls-ts。
  for (const [name, body] of Object.entries({
    "master-ts.m3u8": masters["master-ts.m3u8"],
  })) {
    fs.writeFileSync(path.join(ts, name), body);
  }
  fs.copyFileSync(path.join(fmp4, "master-fmp4.m3u8"), path.join(fmp4, "master-fmp4.m3u8"));
  // fMP4 主清单引用 video-ts.m3u8，复制视频分片到 fMP4 目录，便于统一按目录挂载。
  for (const file of fs.readdirSync(ts).filter((name) => name.startsWith("video-ts"))) {
    fs.copyFileSync(path.join(ts, file), path.join(fmp4, file));
  }
  return { ts, fmp4 };
}

const { ts: HLS_TS_DIR, fmp4: HLS_FMP4_DIR } = buildHlsFixtures();

// MSE 单音频轨：≥ 1 MiB，便于扩展按 MSE 分片嗅探并探测。
const MSE_DIR = path.join(FIXTURES, "mse");
fs.mkdirSync(MSE_DIR, { recursive: true });
const MSE_FILE = path.join(MSE_DIR, "audio.mp4");
if (!fs.existsSync(MSE_FILE) || fs.statSync(MSE_FILE).size < 1024 * 1024) {
  // MSE 嗅探阈值按 ≥ 1 MiB 设计，音轨过短会被当作普通直链。
  ffmpeg(["-f", "lavfi", "-i", "sine=frequency=330:duration=90", "-c:a", "aac", "-b:a", "512k",
    "-frag_duration", "1000000",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof+global_sidx", "-f", "mp4", MSE_FILE]);
}
const MSE_BYTES = fs.readFileSync(MSE_FILE);
const MSE_PAGE = `<!doctype html><meta charset="utf-8"><title>QA MSE audio only</title>
<video id="v" muted autoplay playsinline controls width="320"></video><pre id="status">init</pre>
<script>
  const setStatus = (text) => { document.getElementById('status').textContent = text; window.__status = text; };
  window.__load = async () => {
    try {
      const first = await fetch('/mse/audio.mp4', { headers: { Range: 'bytes=0-65535' } });
      const total = Number(first.headers.get('content-range').split('/')[1]);
      const rest = await fetch('/mse/audio.mp4', { headers: { Range: 'bytes=65536-' + (total - 1) } });
      const bytes = new Uint8Array(total);
      bytes.set(new Uint8Array(await first.arrayBuffer()), 0);
      bytes.set(new Uint8Array(await rest.arrayBuffer()), 65536);
      const mediaSource = new MediaSource();
      const video = document.getElementById('v');
      video.src = URL.createObjectURL(mediaSource);
      await new Promise((resolve) => mediaSource.addEventListener('sourceopen', resolve, { once: true }));
      const buffer = mediaSource.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
      buffer.appendBuffer(bytes);
      await new Promise((resolve, reject) => {
        buffer.addEventListener('updateend', resolve, { once: true });
        buffer.addEventListener('error', () => reject(new Error('append')), { once: true });
      });
      mediaSource.endOfStream();
      await video.play().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 1200));
      setStatus('played rs=' + video.readyState + ' total=' + total);
    } catch (error) { setStatus('error ' + error); }
  };
</script>`;


function readRoutes(dir, prefix, log) {
  const routes = {};
  for (const file of fs.readdirSync(dir)) {
    if (!fs.statSync(path.join(dir, file)).isFile()) continue;
    const body = fs.readFileSync(path.join(dir, file));
    const ext = path.extname(file);
    const headers = {
      "content-type": ext === ".m3u8"
        ? "application/vnd.apple.mpegurl"
        : ext === ".ts" ? "video/mp2t" : ext === ".m4s" ? "video/iso.segment" : "video/mp4",
      "cache-control": "no-store",
    };
    routes[`${prefix}/${file}`] = {
      handler(req, res) {
        log.push(`${prefix}/${file}${req.headers.range ? ` ${req.headers.range}` : ""}`);
        res.writeHead(200, { ...headers, "content-length": String(body.length) });
        res.end(body);
      },
    };
  }
  return routes;
}

const requests = [];
const restartPending = [];
let restartGateOpen = false;
const routes = {
  ...readRoutes(HLS_TS_DIR, "/hls-ts", requests),
  ...readRoutes(HLS_FMP4_DIR, "/hls-fmp4", requests),
};

// 暂停/重启场景专用 HLS：音频分片先挂起，放开后才返回。
for (const file of fs.readdirSync(HLS_TS_DIR)) {
  if (!fs.statSync(path.join(HLS_TS_DIR, file)).isFile()) continue;
  const body = fs.readFileSync(path.join(HLS_TS_DIR, file));
  const ext = path.extname(file);
  const audioSegment = /^audio-ts\d+\.ts$/.test(file);
  const headers = {
    "content-type": ext === ".m3u8" ? "application/vnd.apple.mpegurl" : "video/mp2t",
    "cache-control": "no-store",
  };
  routes[`/hls-restart/${file}`] = {
    handler(req, res) {
      requests.push(`/hls-restart/${file}`);
      const send = () => {
        try {
          res.writeHead(200, { ...headers, "content-length": String(body.length) });
          res.end(body);
        } catch {
          // 暂停时请求可能已中止。
        }
      };
      if (audioSegment && !restartGateOpen) {
        restartPending.push(send);
        return;
      }
      send();
    },
  };
}

// DASH d1（音视频）与 d4（纯音频）
for (const sample of ["d1-template", "d4-audio-only"]) {
  const dir = path.join(ROOT, "e2e", "media", "dash-samples", sample);
  Object.assign(routes, readRoutes(dir, `/dash/${sample}`, requests));
}

routes["/mse/page.html"] = {
  headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  body: MSE_PAGE,
};
routes["/mse/audio.mp4"] = {
  handler(req, res) {
    const range = req.headers.range ?? "";
    requests.push(`/mse/audio.mp4 ${range}`.trim());
    const base = { "content-type": "audio/mp4", "accept-ranges": "bytes", "cache-control": "no-store" };
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      res.writeHead(200, { ...base, "content-length": String(MSE_BYTES.length) });
      res.end(MSE_BYTES);
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), MSE_BYTES.length - 1);
    const body = MSE_BYTES.subarray(start, end + 1);
    res.writeHead(206, {
      ...base,
      "content-range": `bytes ${start}-${end}/${MSE_BYTES.length}`,
      "content-length": String(body.length),
    });
    res.end(body);
  },
};

const PAGE = (url) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>QA audio only ${url}</title></head><body><pre>loading</pre>
<script>
fetch(${JSON.stringify(url)}, { cache: "no-store" }).then((r) => r.text())
  .then((text) => { document.querySelector("pre").textContent = "loaded " + text.length; window.__loaded = true; })
  .catch((error) => { document.querySelector("pre").textContent = "error " + error; });
</script></body></html>`;

for (const url of [
  "/hls-ts/master-ts.m3u8",
  "/hls-restart/master-ts.m3u8",
  "/hls-fmp4/master-fmp4.m3u8",
  "/dash/d1-template/manifest.mpd",
  "/dash/d4-audio-only/manifest.mpd",
]) {
  routes[`/qa/page${url.replaceAll("/", "-")}.html`] = {
    headers: { "content-type": "text/html; charset=utf-8" },
    body: PAGE(url),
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

async function unifiedTasks(popup) {
  const result = await message(popup, { type: "GET_ALL_UNIFIED_TASKS" });
  return (result?.tasks ?? []).map((item) => item.task);
}

function card(popup, url) {
  return popup.locator(".video-card").filter({
    has: popup.locator(`.video-url[title=${JSON.stringify(url)}]`),
  });
}

function probe(file) {
  const streams = spawnSync(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type,codec_name",
    "-of", "json", file], { encoding: "utf8" });
  const decode = spawnSync(FFMPEG, ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8" });
  let parsed = {};
  try { parsed = JSON.parse(streams.stdout); } catch {}
  const list = parsed.streams ?? [];
  return {
    streams: list,
    audioOnly: list.length > 0 && list.every((item) => item.codec_type === "audio"),
    decodeOk: decode.status === 0 && decode.stderr.trim() === "",
    decodeError: decode.stderr.trim(),
    bytes: fs.statSync(file).size,
  };
}

async function downloadedFiles(popup) {
  return popup.evaluate(async () => (await chrome.downloads.search({ state: "complete" }))
    .map(({ id, filename, exists, fileSize }) => ({ id, filename, exists, fileSize })));
}

async function newDownload(popup, previous) {
  const ids = new Set(previous.map((item) => item.id));
  return until(async () => (await downloadedFiles(popup)).filter((item) => !ids.has(item.id)),
    (items) => items.length > 0, "原生下载落盘", 60000);
}

async function waitHlsSaved(popup, url, previous) {
  const target = card(popup, url).locator(".hls-download");
  await target.waitFor({ timeout: 20000 });
  await until(async () => target.getAttribute("data-task-status"),
    (status) => status === "completed", "HLS 分片下载完成", 90000);
  const merge = target.locator(".hls-download-merge");
  if (await merge.count()) {
    await merge.click().catch(() => {});
  }
  await until(async () => target.getAttribute("data-export-status"),
    (status) => status === "saved" || status === "failed", "HLS 导出结束", 60000);
  const status = await target.getAttribute("data-export-status");
  const requested = await target.getAttribute("data-export-filename");
  const downloads = await newDownload(popup, previous);
  return { status, requested, downloads, panel: target };
}

async function toggleAudioOnly(popup, url) {
  return popup.evaluate((target) => {
    const found = [...document.querySelectorAll(".video-card")].find((item) => {
      const node = item.querySelector(".video-url");
      return node?.getAttribute("title") === target || node?.textContent?.trim() === target;
    });
    const row = found?.querySelector(".video-audio-only-row");
    const input = row?.querySelector('input[type="checkbox"]');
    if (!(input instanceof HTMLInputElement)) {
      return { mode: "missing", card: !!found, row: !!row };
    }
    const reason = row?.querySelector(".video-audio-only-reason")?.textContent ?? "";
    if (input.disabled) return { mode: reason || "disabled", card: !!found, row: !!row };
    if (!input.checked) input.click();
    return { mode: row?.getAttribute("data-audio-only") ?? "unknown", card: !!found, row: !!row };
  }, url);
}

let session;
let popup;
let server;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "vd-qa4-"));
const downloadsPath = path.join(temp, "downloads");
const RUN_FOLDER = `VideoDownloaderQA/audio-${Date.now()}`;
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
  await downloadCdp.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: downloadsPath,
    eventsEnabled: true,
  });
  await downloadCdp.detach();

  async function scenario(name, mediaPath, { expectExt, toggle = true, dash = false, pureAudio = false }) {
    const videoPattern = pureAudio ? null : /video-ts|seg-0-/;
    const page = await session.context.newPage();
    await page.goto(`${BASE}/qa/page${mediaPath.replaceAll("/", "-")}.html`, { waitUntil: "load" });
    await page.waitForFunction(() => window.__loaded === true, undefined, { timeout: 20000 });
    popup = popup ?? await openPopup(session.context, session.extensionId);
    popup.setDefaultTimeout(30000);
    if (!popup.__qaFolderReady) {
      await popup.evaluate((folder) => chrome.storage.local.set({ downloadFolder: folder }), RUN_FOLDER);
      popup.__qaFolderReady = true;
    }
    const mediaUrl = `${BASE}${mediaPath}`;
    await refreshFrom(popup, page);
    const found = card(popup, mediaUrl);
    await found.waitFor({ timeout: 30000 });
    if (toggle && !pureAudio) {
      // 独立音轨/HLS 解析是异步完成的，等仅音频开关真正渲染后再勾选。
      await found.locator(".video-audio-only-row").waitFor({ timeout: 30000 });
      const mode = await until(
        () => toggleAudioOnly(popup, mediaUrl),
        (value) => value.mode === "on",
        "仅音频开关可用并勾选",
        30000
      ).catch((error) => ({ mode: String(error) }));
      check(`${name}-toggle`, "勾选「仅音频（原格式）」后卡片进入仅音频模式",
        mode.mode === "on", JSON.stringify(mode));
    }
    const before = await downloadedFiles(popup);
    const startIndex = requests.length;
    await found.locator(".download-btn").click();

    let result;
    if (dash) {
      const panel = found.locator("[data-dash-status]");
      await panel.waitFor({ timeout: 20000 });
      await until(async () => panel.getAttribute("data-dash-export"),
        (status) => status === "saved" || status === "failed", "DASH 导出结束", 90000);
      result = {
        status: await panel.getAttribute("data-dash-export"),
        requested: await panel.getAttribute("data-dash-export-filename"),
        downloads: await newDownload(popup, before),
      };
    } else {
      result = await waitHlsSaved(popup, mediaUrl, before);
    }

    const file = result.downloads[0]?.filename ?? "";
    const local = !!file && fs.existsSync(file) && path.extname(file) === expectExt &&
      file.split(path.sep).join("/").includes(RUN_FOLDER);
    const media = local ? probe(file) : null;
    const own = requests.slice(startIndex).filter(
      (entry) => entry.startsWith(mediaPath.replace(/\/[^/]+$/, ""))
    );
    const videoRequests = videoPattern ? own.filter((entry) => videoPattern.test(entry)) : [];
    check(`${name}-export`, `导出后缀为 ${expectExt}，且原生下载落盘`,
      result.status === "saved" && result.downloads.length === 1 && local,
      JSON.stringify({ status: result.status, requested: result.requested, file, downloads: result.downloads }));
    check(`${name}-ffprobe`, "FFprobe 仅报告音频流，FFmpeg 全解码通过",
      !!media && media.audioOnly && media.decodeOk,
      JSON.stringify(media));
    check(`${name}-network`, "只请求音频清单/分片，没有任何视频分片请求",
      own.length > 0 && videoRequests.length === 0,
      JSON.stringify({ ownCount: own.length, videoRequests }));
    await shoot(popup, path.join(ARTIFACTS, `qa4-${name}.png`));
    return { page, mediaUrl, file, result, own };
  }

  stage = "HLS TS 仅音频";
  const ts = await scenario("hls-ts", "/hls-ts/master-ts.m3u8", { expectExt: ".ts" });
  check("hls-ts-suffix", "HLS TS 导出名为 .audio.ts", ts.file.endsWith(".audio.ts"), ts.file);

  stage = "HLS fMP4 仅音频";
  const fmp4 = await scenario("hls-fmp4", "/hls-fmp4/master-fmp4.m3u8", { expectExt: ".m4a" });
  check("hls-fmp4-suffix", "HLS fMP4 导出名为 .m4a", fmp4.file.endsWith(".m4a"), fmp4.file);

  stage = "DASH 仅音频";
  const dash = await scenario("dash-audio", "/dash/d1-template/manifest.mpd", { expectExt: ".m4a", dash: true });
  check("dash-audio-suffix", "DASH 勾选仅音频后导出 .m4a", dash.file.endsWith(".m4a"), dash.file);

  stage = "DASH 纯音频源";
  const pure = await scenario("dash-pure", "/dash/d4-audio-only/manifest.mpd",
    { expectExt: ".m4a", dash: true, toggle: false, pureAudio: true });
  check("dash-pure-suffix", "DASH 纯音频源未勾选也导出 .m4a", pure.file.endsWith(".m4a"), pure.file);

  stage = "MSE 仅音频";
  {
    const page = await session.context.newPage();
    await page.goto(`${BASE}/mse/page.html`, { waitUntil: "load" });
    const pageUrl = `${BASE}/mse/page.html`;
    popup.setDefaultTimeout(30000);
    await refreshFrom(popup, page);
    await popup.waitForFunction((url) => document.querySelector(".page-url")?.title === url, pageUrl);
    const tabId = await popup.evaluate(async (url) =>
      (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, pageUrl);
    const toggleCdp = await session.context.newCDPSession(popup);
    const toggleNetwork = await toggleCdp.send("Runtime.evaluate", {
      userGesture: true,
      returnByValue: true,
      expression: `(() => {
        const button = [...document.querySelectorAll('button[aria-pressed]')]
          .find((element) => /enable network detection|network detection|开启网络识别|网络识别/i.test(
            (element.getAttribute('aria-label') || '') + ' ' + element.textContent
          ) && !element.disabled);
        if (!button) return false;
        button.click();
        return true;
      })()`,
    });
    await toggleCdp.detach().catch(() => {});
    await until(async () => ({
      target: (await message(popup, { type: "GET_NETWORK_MEDIA_TARGET" }))?.tabId,
      granted: await popup.evaluate(() => chrome.permissions.contains({ permissions: ["webRequest"] })),
    }), (state) => state.target === tabId && state.granted, "开启网络识别（授权 webRequest）", 30000);
    check("mse-network-grant", "MSE 链路成功开启当前标签页网络识别并授权 webRequest",
      toggleNetwork.result.value === true, JSON.stringify(toggleNetwork.result));

    await page.evaluate(() => window.__load());
    const playState = await page.waitForFunction(() => window.__status, undefined, { timeout: 30000 })
      .then((handle) => handle.jsonValue());
    check("mse-page", "测试页通过 MediaSource 追加单音频轨并播放",
      String(playState).startsWith("played"), String(playState));
    await refreshFrom(popup, page);
    const mediaUrl = `${BASE}/mse/audio.mp4`;
    const found = card(popup, mediaUrl);
    await found.waitFor({ timeout: 30000 });
    const kind = await found.evaluate((element) =>
      element.querySelector(".video-kind")?.textContent ?? element.textContent.slice(0, 120));
    const mseTracks = await until(async () => {
      const response = await message(popup, { type: "GET_TAB_MEDIA", tabId });
      return response?.response?.videos ?? [];
    }, (videos) => videos.some((video) => video.kind === "mse"), "MSE 轨道嗅探完成", 30000)
      .catch(() => []);
    const detected = mseTracks.filter((video) => video.kind === "mse");
    check("mse-track", "MSE 链路只嗅探到音频轨（mseTrack=audio），不请求视频分片",
      detected.length === 1 && detected[0].mseTrack === "audio",
      JSON.stringify(mseTracks));
    const before = await downloadedFiles(popup);
    const startIndex = requests.length;
    await found.locator(".download-btn").click();
    const panel = found.locator("[data-dash-status]");
    await panel.waitFor({ timeout: 20000 });
    await until(async () => panel.getAttribute("data-dash-export"),
      (status) => status === "saved" || status === "failed", "MSE 导出结束", 90000);
    const status = await panel.getAttribute("data-dash-export");
    const requested = await panel.getAttribute("data-dash-export-filename");
    const downloads = await newDownload(popup, before);
    const file = downloads[0]?.filename ?? "";
    const local = !!file && fs.existsSync(file) && path.extname(file) === ".m4a" &&
      file.split(path.sep).join("/").includes(RUN_FOLDER);
    const media = local ? probe(file) : null;
    const own = requests.slice(startIndex);
    check("mse-export", "MSE 音频轨导出 .m4a 并落盘", status === "saved" && downloads.length === 1 && local,
      JSON.stringify({ status, requested, file, downloads, kind }));
    check("mse-ffprobe", "MSE 导出文件 FFprobe 仅音频且全解码通过",
      !!media && media.audioOnly && media.decodeOk, JSON.stringify(media));
    check("mse-network", "MSE 下载只请求该音频文件，没有视频分片",
      own.length > 0 && own.every((entry) => entry.startsWith("/mse/audio.mp4")),
      JSON.stringify(own));
    await shoot(popup, path.join(ARTIFACTS, "qa4-mse.png"));
  }

  stage = "仅音频暂停与 Worker 重启";
  {
    const page = await session.context.newPage();
    await page.goto(`${BASE}/qa/page-hls-restart-master-ts.m3u8.html`, { waitUntil: "load" });
    await page.waitForFunction(() => window.__loaded === true, undefined, { timeout: 20000 });
    const mediaUrl = `${BASE}/hls-restart/master-ts.m3u8`;
    await refreshFrom(popup, page);
    const found = card(popup, mediaUrl);
    await found.waitFor({ timeout: 30000 });
    await found.locator(".video-audio-only-row").waitFor({ timeout: 30000 });
    await until(() => toggleAudioOnly(popup, mediaUrl), (value) => value.mode === "on",
      "重启场景勾选仅音频", 30000);
    const before = await downloadedFiles(popup);
    const startIndex = requests.length;
    await found.locator(".download-btn").click();
    const panel = found.locator(".hls-download");
    await panel.waitFor({ timeout: 20000 });
    const taskId = await until(async () => {
      const tasks = await unifiedTasks(popup);
      return tasks.find((task) => task.sourceUrl === mediaUrl)?.id ?? null;
    }, Boolean, "仅音频 HLS 任务入队", 30000);
    await until(() => restartPending.length, (count) => count > 0, "音频分片请求被服务端挂起", 30000);
    const paused = await message(popup, { type: "PAUSE_HLS_DOWNLOAD", taskId });
    await until(async () => (await unifiedTasks(popup)).find((task) => task.id === taskId)?.status,
      (status) => status === "paused", "任务进入暂停", 30000);
    check("audio-restart-pause", "仅音频 HLS 任务可暂停，暂停态记录 audioOnly=true",
      paused?.ok === true &&
        (await unifiedTasks(popup)).find((task) => task.id === taskId)?.audioOnly === true,
      JSON.stringify({ paused, task: (await unifiedTasks(popup)).find((task) => task.id === taskId) }));

    const cdp = await session.context.newCDPSession(popup);
    const workerTargets = async () =>
      (await cdp.send("Target.getTargets")).targetInfos.filter((entry) =>
        entry.type === "service_worker" &&
        entry.url.startsWith(`chrome-extension://${session.extensionId}/`));
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    await until(async () => (await workerTargets()).length, (count) => count === 0,
      "Worker 已停止", 15000);
    await until(async () => {
      await message(popup, { type: "GET_ALL_TAB_MEDIA" }).catch(() => null);
      return (await workerTargets()).length;
    }, (count) => count === 1, "Worker 已重启", 30000);
    const taskAfter = await until(async () =>
      (await unifiedTasks(popup)).find((task) => task.id === taskId), Boolean,
      "重启后任务仍可从 IDB 读取", 30000);
    check("audio-restart-audioOnly", "Worker 重启后任务仍为 audioOnly=true 且保持暂停",
      taskAfter.audioOnly === true && taskAfter.status === "paused", JSON.stringify(taskAfter));

    restartGateOpen = true;
    for (const send of restartPending.splice(0)) send();
    const resumed = await message(popup, { type: "RESUME_HLS_DOWNLOAD", taskId });
    await until(async () => (await unifiedTasks(popup)).find((task) => task.id === taskId)?.status,
      (status) => status === "completed", "重启恢复后下载完成", 90000);
    const merge = panel.locator(".hls-download-merge");
    if (await merge.count()) await merge.click().catch(() => {});
    await until(async () => panel.getAttribute("data-export-status"),
      (status) => status === "saved" || status === "failed", "重启恢复后导出结束", 60000);
    const downloads = await newDownload(popup, before);
    const file = downloads[0]?.filename ?? "";
    const local = !!file && fs.existsSync(file) && path.extname(file) === ".ts" &&
      file.includes(".audio") && file.split(path.sep).join("/").includes(RUN_FOLDER);
    const media = local ? probe(file) : null;
    const own = requests.slice(startIndex).filter((entry) => entry.startsWith("/hls-restart/"));
    check("audio-restart-export", "重启恢复后仍导出仅音频 .audio.ts 且 FFprobe 仅音频",
      resumed?.ok === true && local && (await panel.getAttribute("data-export-status")) === "saved" &&
        !!media && media.audioOnly && media.decodeOk,
      JSON.stringify({ resumed, file, downloads, media, export: await panel.getAttribute("data-export-status") }));
    check("audio-restart-network", "重启恢复全过程没有请求视频分片",
      own.length > 0 && own.every((entry) => !entry.includes("video-ts")),
      JSON.stringify(own));
  }

  fs.writeFileSync(path.join(ARTIFACTS, "qa4-evidence.json"), JSON.stringify({
    channel: CHANNEL, version, extensionId: session.extensionId, downloadsPath,
    downloads: await downloadedFiles(popup), requests,
  }, null, 2));
} catch (error) {
  check("Q4-FATAL", `脚本执行（阶段 ${stage}）`, false, error?.stack ?? String(error));
  if (popup) await shoot(popup, path.join(ARTIFACTS, "qa4-fatal.png")).catch(() => {});
} finally {
  await session?.context.close().catch(() => {});
  if (server) await closeServer(server).catch(() => {});
}

const failed = finish();
process.exit(failed ? 1 : 0);
