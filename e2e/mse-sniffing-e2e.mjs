#!/usr/bin/env node
/**
 * V0.4.1 MSE 分片下载一期：真实浏览器 e2e。
 *
 * 验证链路：页面用 MediaSource 分段 Range 取流 → 开启网络识别后扩展嗅探
 * 206 / .m4s 响应 → 前缀探测发布「MSE 分片」卡片 → 视频轨 / 音频轨各自
 * 导出单文件 → FFmpeg 全解码 → 任务结束无残留 DNR 规则 → 删除任务后无孤立分片。
 *
 * 用法：
 *   npm run build && node e2e/mse-sniffing-e2e.mjs              # Chrome + Edge
 *   node e2e/mse-sniffing-e2e.mjs --browser chrome             # 只跑一个（chrome | msedge）
 *
 * FFMPEG / FFPROBE 环境变量指向可执行文件；只给 FFMPEG 时 ffprobe 取同目录。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cardText, closeServer, createChecker, launchExtension, openPopup, refreshFrom, shoot, startStaticServer } from "./lib.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts", "mse-sniffing-e2e");
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const FFPROBE = process.env.FFPROBE || (process.env.FFMPEG
  ? path.join(path.dirname(process.env.FFMPEG), `ffprobe${path.extname(process.env.FFMPEG)}`)
  : "ffprobe");
const args = new Set(process.argv.slice(2));
const browsers = args.has("--browser")
  ? [process.argv[process.argv.indexOf("--browser") + 1]]
  : ["chrome", "msedge"];
// 分类器只把总长 ≥ 1 MiB 的 206 响应当作 MSE 分片（避免普通 mp4 误报），
// 因此夹具取 30 s，音频轨用 384 kbps 才能超过门槛。
const DURATION = 30;
const TRACKS = [
  { file: "video.m4s", type: "video/mp4", label: "视频轨", ext: ".mp4",
    ffmpeg: ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24", "-t", String(DURATION),
      "-c:v", "libx264", "-profile:v", "main", "-pix_fmt", "yuv420p", "-g", "24", "-an"] },
  { file: "audio.m4s", type: "audio/mp4", label: "音频轨", ext: ".m4a",
    ffmpeg: ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", String(DURATION),
      "-c:a", "aac", "-b:a", "384k"] },
];

const manifest = JSON.parse(fs.readFileSync(path.join(DIST, "manifest.json"), "utf8"));
assert.ok(manifest.version === "0.4.1" && manifest.permissions?.includes("declarativeNetRequest") &&
  manifest.optional_permissions?.includes("webRequest"), "请先构建本轮 dist（0.4.1）");

// ---------- 夹具 ----------
fs.mkdirSync(ARTIFACTS, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vd-e2e-mse-"));
console.log(`E2E 临时目录（保留下载证据）：${tmp}`);
const fixtures = path.join(tmp, "fixtures");
fs.mkdirSync(fixtures);

/** 从 init 段读取 codec 字符串、sidx 位置、引用数与引用总长，用于核对请求次数与页面 SourceBuffer 类型 */
function parseInit(bytes, video) {
  const init = bytes.subarray(0, 65536);
  const boxStart = (type) => {
    const index = init.indexOf(type);
    assert.ok(index > 0, `init 段缺少 ${type}`);
    return index - 4;
  };
  // sidx：头(8) + version/flags(4) + reference_ID(4) + timescale(4) + [v1: 时间/偏移各 8 字节 | v0: 各 4] + reserved(2) + reference_count(2)
  const sidx = boxStart("sidx");
  const version = init[sidx + 8];
  const sidxEnd = sidx + init.readUInt32BE(sidx) - 1;
  const firstOffset = version === 1 ? Number(init.readBigUInt64BE(sidx + 28)) : init.readUInt32BE(sidx + 24);
  const countOffset = sidx + (version === 1 ? 38 : 30);
  const referenceCount = init.readUInt16BE(countOffset);
  let referencedBytes = 0;
  for (let index = 0, offset = countOffset + 2; index < referenceCount; index++, offset += 12) {
    referencedBytes += (init[offset] & 0x7f) * 0x1000000 + init.readUIntBE(offset + 1, 3);
  }
  let codec = "mp4a.40.2";
  if (video) {
    const avcC = boxStart("avcC") + 8;
    codec = "avc1." + [1, 2, 3].map((offset) => init[avcC + offset].toString(16).padStart(2, "0")).join("");
  }
  return { codec, sidxStart: sidx, sidxEnd, firstOffset, referenceCount, referencedBytes,
    sidxRange: `bytes=${sidx}-${sidxEnd}`, mediaStart: sidxEnd + 1 + firstOffset };
}

for (const track of TRACKS) {
  const output = path.join(fixtures, track.file);
  execFileSync(FFMPEG, ["-v", "error", "-y", ...track.ffmpeg, "-frag_duration", "1000000",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof+global_sidx", "-f", "mp4", output], { stdio: "inherit" });
  track.bytes = fs.readFileSync(output);
  assert.ok(track.bytes.length >= 1024 * 1024, `${track.file} 总长须 ≥ 1 MiB`);
  Object.assign(track, parseInit(track.bytes, track.ext === ".mp4"));
  console.log(`夹具 ${track.file}：${track.bytes.length} 字节，codec=${track.codec}，sidx=${track.sidxRange}，媒体引用 ${track.referenceCount} 段共 ${track.referencedBytes} 字节`);
}

// ---------- 测试页：模拟播放器分两次 Range 取整条轨道，再各自交给 MediaSource 播放 ----------
const PAGE_TRACKS = TRACKS.map((track, index) => [`v${index}`, `/${track.file}`, `${track.type}; codecs="${track.codec}"`]);
const PAGE_HTML = `<!doctype html><meta charset="utf-8"><title>MSE e2e page</title>
${PAGE_TRACKS.map(([id]) => `<video id="${id}" muted autoplay playsinline controls width="320"></video>`).join("")}
<pre id="status">init</pre>
<script>
  const setStatus = (text) => { document.getElementById('status').textContent = text; window.__status = text; };
  const appendTrack = async (id, path, codec) => {
    const first = await fetch(path, { headers: { Range: 'bytes=0-65535' } });
    const total = Number(first.headers.get('content-range').split('/')[1]);
    const rest = await fetch(path, { headers: { Range: 'bytes=65536-' + (total - 1) } });
    const bytes = new Uint8Array(total);
    bytes.set(new Uint8Array(await first.arrayBuffer()), 0);
    bytes.set(new Uint8Array(await rest.arrayBuffer()), 65536);
    const mediaSource = new MediaSource();
    const video = document.getElementById(id);
    video.src = URL.createObjectURL(mediaSource);
    await new Promise((resolve) => mediaSource.addEventListener('sourceopen', resolve, { once: true }));
    if (!MediaSource.isTypeSupported(codec)) throw new Error('unsupported ' + codec);
    const buffer = mediaSource.addSourceBuffer(codec);
    buffer.appendBuffer(bytes);
    await new Promise((resolve, reject) => {
      buffer.addEventListener('updateend', resolve, { once: true });
      buffer.addEventListener('error', () => reject(new Error('append ' + path)), { once: true });
    });
    mediaSource.endOfStream();
    await video.play().catch(() => {});
    return total;
  };
  window.__load = async () => {
    try {
      const totals = [];
      for (const [id, path, codec] of ${JSON.stringify(PAGE_TRACKS)}) totals.push(await appendTrack(id, path, codec));
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const ids = ${JSON.stringify(PAGE_TRACKS.map(([id]) => id))};
      setStatus('played rs=' + ids.map((id) => document.getElementById(id).readyState).join('/') + ' totals=' + totals.join(','));
    } catch (error) { setStatus('error ' + error); }
  };
</script>`;

// ---------- 本地服务器：Range/206/416；缺 Referer 视为防盗链返回 403 ----------
const requests = [];
let pageOrigin = "";
const routes = {
  "/page.html": { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }, body: PAGE_HTML },
};
for (const track of TRACKS) {
  routes[`/${track.file}`] = { handler(req, res) {
    const record = {
      file: track.file, range: req.headers.range ?? null, referer: req.headers.referer ?? null,
      origin: req.headers.origin ?? null, status: 0,
    };
    requests.push(record);
    const base = { "content-type": track.type, "accept-ranges": "bytes", "cache-control": "no-store" };
    const finish = (status, headers, body) => { record.status = status; res.writeHead(status, headers); res.end(body); };
    // 页面请求自带 Referer；扩展自身请求必须由临时 DNR 规则补上，否则就是 403
    if (!record.referer?.startsWith(`${pageOrigin}/`)) {
      finish(403, { ...base, "content-type": "text/plain" }, "missing referer");
      return;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(record.range ?? "");
    const total = track.bytes.length;
    if (record.range && !match) { finish(416, { ...base, "content-range": `bytes */${total}` }, ""); return; }
    if (!match) { finish(200, { ...base, "content-length": String(total) }, track.bytes); return; }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), total - 1);
    if (start > end) { finish(416, { ...base, "content-range": `bytes */${total}` }, ""); return; }
    const body = track.bytes.subarray(start, end + 1);
    finish(206, { ...base, "content-range": `bytes ${start}-${end}/${total}`, "content-length": String(body.length) }, body);
  } };
}

const { check, finish } = createChecker();

async function eventually(read, accept, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let result;
  do {
    result = await read();
    if (accept(result)) return result;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error(`${label}：最后状态 ${JSON.stringify(result)}`);
}

/** 下载文件：全解码 + 统计解码帧数与时长 */
function probeMedia(file, stream) {
  const decode = spawnSync(FFMPEG, ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8" });
  const info = spawnSync(FFPROBE, ["-v", "error", "-count_frames", "-select_streams", `${stream}:0`,
    "-show_entries", "stream=codec_name,nb_read_frames:format=duration", "-of", "json", file], { encoding: "utf8" });
  let parsed;
  try { parsed = JSON.parse(info.stdout); } catch { parsed = {}; }
  return {
    decodeOk: decode.status === 0 && decode.stderr.trim() === "",
    decodeError: decode.stderr.trim(),
    frames: Number(parsed.streams?.[0]?.nb_read_frames ?? 0),
    codec: parsed.streams?.[0]?.codec_name ?? "",
    duration: Number(parsed.format?.duration ?? NaN),
    probeError: info.status === 0 ? "" : info.stderr.trim(),
  };
}

for (const channel of browsers) {
  console.log(`\n===== ${channel} =====`);
  const prefix = channel;
  let server;
  let context;
  let popup;
  let extensionId;
  let stage = "launch";
  try {
    requests.length = 0;
    server = await startStaticServer({ root: fixtures, port: 0, routes });
    const { port } = server.address();
    pageOrigin = `http://localhost:${port}`;
    const pageUrl = `${pageOrigin}/page.html`;

    // 原生 chrome.downloads 依赖 profile 的下载目录；隔离于用户下载目录，
    // 且每个浏览器独立，避免双浏览器连跑时 Chromium 给后跑的产物加 "(1)"。
    const downloadsPath = path.join(tmp, "downloads", channel);
    fs.mkdirSync(downloadsPath, { recursive: true });
    const profile = fs.mkdtempSync(path.join(tmp, `profile-${channel}-`));
    fs.mkdirSync(path.join(profile, "Default"));
    fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({
      download: { default_directory: downloadsPath, prompt_for_download: false },
    }));
    ({ context, extensionId } = await launchExtension({
      dist: DIST, browsersPath: path.join(ROOT, ".pw-browsers"), channel, downloadsPath, userDataDir: profile,
      // 可选权限 webRequest 由弹窗申请；自动确认以便无人值守
      extraArgs: ["--auto-confirm-permissions=accept"],
    }));

    // 测试页先建：下载行为须在任何下载发生前由 CDP 覆盖为保留真实文件名（同 dash-e2e）
    const page = await context.newPage();
    const downloadCdp = await context.newCDPSession(page);
    await downloadCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsPath });
    await downloadCdp.detach();
    await page.goto(pageUrl, { waitUntil: "load" });
    popup = await openPopup(context, extensionId);
    popup.setDefaultTimeout(20000);
    // Popup 以标签页打开；用 CDP 用户手势点击真实按钮，触发 chrome.permissions.request
    const cdp = await context.newCDPSession(popup);
    const message = (payload) => popup.evaluate((value) => chrome.runtime.sendMessage(value), payload);
    const tabId = await popup.evaluate(async (url) =>
      (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, pageUrl);
    assert.ok(Number.isInteger(tabId), "未找到测试页 tab");

    stage = "enable-network";
    await refreshFrom(popup, page);
    await popup.waitForFunction((url) => document.querySelector(".page-url")?.title === url, pageUrl);
    // Popup 以标签页打开；用 CDP 用户手势点击真实按钮，触发 chrome.permissions.request
    const toggle = async (name) => {
      await popup.getByRole("button", { name, exact: true }).waitFor();
      const result = await cdp.send("Runtime.evaluate", { userGesture: true, returnByValue: true,
        expression: `(() => {
          const button = [...document.querySelectorAll('button[aria-pressed]')]
            .find((element) => element.textContent.trim() === ${JSON.stringify(name)});
          if (!button || button.disabled) return false;
          button.click();
          return true;
        })()` });
      assert.equal(result.result.value, true, name);
    };
    await toggle("开启网络识别");
    await eventually(async () => ({
      target: (await message({ type: "GET_NETWORK_MEDIA_TARGET" })).tabId,
      granted: await popup.evaluate(() => chrome.permissions.contains({ permissions: ["webRequest"] })),
    }), (state) => state.target === tabId && state.granted, "开启网络识别（授权 webRequest）");
    await popup.getByRole("button", { name: "关闭网络识别", exact: true }).waitFor();

    stage = "play";
    await page.evaluate(() => window.__load());
    const status = await page.waitForFunction(() => window.__status, null, { timeout: 20000 }).then((h) => h.jsonValue());
    check(`${prefix}-page`, "测试页经 MediaSource 追加视频轨与音频轨并播放", String(status).startsWith("played"), String(status));

    stage = "detect";
    const mseVideos = async () => (await message({ type: "GET_TAB_MEDIA", tabId }))?.response?.videos
      ?.filter((video) => video.kind === "mse") ?? [];
    const videos = await eventually(mseVideos, (list) => list.length === TRACKS.length &&
      list.every((video) => video.mseTrack && !video.mseError), "嗅探并探测出两条 MSE 轨道", 30000);
    for (const track of TRACKS) {
      const video = videos.find((item) => item.url === `${pageOrigin}/${track.file}`);
      check(`${prefix}-detect-${track.file}`, `${track.file}：嗅探为 MSE 分片并探测为${track.label}`,
        video?.sizeBytes === track.bytes.length && (track.ext === ".mp4" ? video.mseTrack === "video" : video.mseTrack === "audio") &&
          typeof video.duration === "number" && Math.abs(video.duration - DURATION) < 1,
        JSON.stringify(video));
    }
    await refreshFrom(popup, page);
    for (const track of TRACKS) {
      const card = popup.locator(".video-card").filter({
        has: popup.locator(`.video-url[title=${JSON.stringify(`${pageOrigin}/${track.file}`)}]`),
      });
      await card.waitFor();
      const text = await cardText(popup, `/${track.file}`);
      const error = await card.locator(".mse-error").count();
      const size = text.match(/(\d+(?:\.\d+)?) (KB|MB)/);
      const sizeOk = size && (size[2] === "MB"
        ? Math.abs(Number(size[1]) * 1024 * 1024 - track.bytes.length) < 512 * 1024
        : Math.abs(Number(size[1]) * 1024 - track.bytes.length) < 512);
      check(`${prefix}-card-${track.file}`, `${track.file}：卡片显示「MSE 分片 / ${track.label} / 时长 / 大小」且无错误提示`,
        text.includes("MSE 分片") && text.includes(track.label) && /^(29|30) 秒$/.test(text.match(/\d+ 秒/)?.[0] ?? "") &&
          !!sizeOk && error === 0,
        text.slice(0, 200));
    }
    await shoot(popup, path.join(ARTIFACTS, `popup-${prefix}.png`));

    // 扩展自身请求：DNR 规则把 Referer 补为页面 origin + "/"，Origin 补为页面 origin
    const extensionRequests = (track) => requests.filter((item) => item.file === track.file && item.origin === pageOrigin);
    const pageRequests = (track) => requests.filter((item) => item.file === track.file && item.origin !== pageOrigin);
    const rangeBounds = (range) => range.match(/^bytes=(\d+)-(\d+)$/).slice(1).map(Number);
    const completedDownloads = async () => popup.evaluate(async () =>
      (await chrome.downloads.search({ state: "complete" })).map(({ id, filename, exists }) => ({ id, filename, exists })));

    for (const track of TRACKS) {
      stage = `download-${track.file}`;
      const previous = new Set((await completedDownloads()).map((item) => item.id));
      const requestStart = requests.length;
      const clicked = await popup.waitForFunction((target) => {
        const card = [...document.querySelectorAll(".video-card")].find((item) =>
          item.querySelector(".video-url")?.textContent?.includes(target));
        const button = card?.querySelector(".download-btn");
        if (!(button instanceof HTMLElement) || button.hasAttribute("disabled")) return false;
        button.click();
        return true;
      }, `/${track.file}`, { timeout: 20000, polling: 50 }).then(() => true).catch(() => false);
      const state = await popup.waitForFunction((target) => {
        const card = [...document.querySelectorAll(".video-card")].find((item) =>
          item.querySelector(".video-url")?.textContent?.includes(target));
        const panel = card?.querySelector("[data-dash-status]");
        return panel?.getAttribute("data-dash-export") === "saved" || panel?.getAttribute("data-dash-export") === "failed"
          ? panel.getAttribute("data-dash-export") : false;
      }, `/${track.file}`, { timeout: 90000, polling: 100 }).then((h) => h.jsonValue()).catch(() => null);
      const card = await popup.evaluate((target) => {
        const item = [...document.querySelectorAll(".video-card")].find((c) =>
          c.querySelector(".video-url")?.textContent?.includes(target));
        const panel = item?.querySelector("[data-dash-status]");
        return { status: panel?.getAttribute("data-dash-status") ?? null,
          export: panel?.getAttribute("data-dash-export") ?? "",
          filename: panel?.getAttribute("data-dash-export-filename") ?? "",
          text: panel?.querySelector(".hls-download-text")?.textContent ?? "" };
      }, `/${track.file}`);
      const downloads = (await completedDownloads()).filter((item) => !previous.has(item.id));
      const downloaded = downloads.length === 1 ? downloads[0] : null;
      const file = downloaded?.filename ?? "";
      const local = downloaded?.exists && path.extname(file) === track.ext && fs.existsSync(file);

      check(`${prefix}-download-${track.file}`, `${track.label}：点击下载 → 原生下载 1 次并落盘 ${track.ext}`,
        clicked && state === "saved" && card.status === "completed" && card.export === "saved" && !!local,
        JSON.stringify({ clicked, state, card, downloads }));

      const media = local ? probeMedia(file, track.ext === ".mp4" ? "v" : "a") : null;
      check(`${prefix}-decode-${track.file}`, `${track.label}：FFmpeg 全解码通过，帧数 > 0，时长 ≈ ${DURATION} s`,
        !!media && media.decodeOk && media.frames > 0 && Math.abs(media.duration - DURATION) < 0.5,
        JSON.stringify(media));

      // 下载阶段的扩展请求：init / sidx / 每个媒体引用各 1 次，连续覆盖 sidx 引用区
      // （文件尾部的 mfra 等非媒体 box 不在 sidx 引用内，不应被请求）
      const before = requests.slice(0, requestStart);
      const download = requests.slice(requestStart).filter((item) => item.file === track.file);
      const ownRanges = download.filter((item) => item.origin === pageOrigin);
      const initRange = `bytes=0-${track.sidxStart - 1}`;
      const mediaRanges = ownRanges.filter((item) => item.range !== initRange && item.range !== track.sidxRange && item.range !== "bytes=0-65535");
      const bounds = mediaRanges.map((item) => rangeBounds(item.range ?? "")).sort((a, b) => a[0] - b[0]);
      const mediaEnd = track.mediaStart + track.referencedBytes - 1;
      const contiguous = bounds.length > 0 && bounds[0][0] === track.mediaStart && bounds[bounds.length - 1][1] === mediaEnd &&
        bounds.every(([start], index) => index === 0 || start === bounds[index - 1][1] + 1);
      const count = (range) => ownRanges.filter((item) => item.range === range).length;
      check(`${prefix}-ranges-${track.file}`,
        `${track.label}：init / sidx / ${track.referenceCount} 段媒体范围各请求 1 次，全部 206 且连续覆盖 sidx 引用区`,
        count(initRange) === 1 && count(track.sidxRange) === 1 && mediaRanges.length === track.referenceCount && contiguous &&
          ownRanges.every((item) => item.status === 206) && download.every((item) => item.origin === pageOrigin),
        JSON.stringify({ ranges: ownRanges.map((item) => [item.range, item.status]), expected: { initRange, sidx: track.sidxRange, mediaStart: track.mediaStart, mediaEnd } }));
      // 探测阶段（点击下载之前）：恰好 1 次 64 KiB 前缀请求，且同样带页面 origin
      const probes = before.filter((item) => item.file === track.file && item.range === "bytes=0-65535" && item.origin === pageOrigin);
      check(`${prefix}-probe-${track.file}`, `${track.label}：探测阶段仅 1 次 64 KiB 前缀请求并带页面 origin`,
        probes.length === 1 && before.filter((item) => item.file === track.file && item.origin === pageOrigin).length === 1,
        JSON.stringify(before.filter((item) => item.file === track.file).map((item) => [item.range, item.origin, item.status])));
    }

    stage = "dnr";
    check(`${prefix}-referer`, "整轮没有请求因缺少 Referer 被 403（扩展请求的 Referer / Origin 均为页面 origin）",
      requests.every((item) => item.status !== 403) &&
        requests.filter((item) => item.origin !== null).every((item) => item.origin === pageOrigin && item.referer === `${pageOrigin}/`),
      JSON.stringify(requests.filter((item) => item.status === 403 || (item.origin !== null && item.origin !== pageOrigin))));
    const rules = () => popup.evaluate(async () => ({
      session: await chrome.declarativeNetRequest.getSessionRules(),
      dynamic: await chrome.declarativeNetRequest.getDynamicRules(),
    }));
    const remaining = await eventually(rules, (value) => value.session.length === 0 && value.dynamic.length === 0,
      "任务结束后 DNR 规则应全部释放", 10000).catch((error) => ({ session: [{ error: String(error) }], dynamic: [] }));
    check(`${prefix}-dnr`, "任务结束后 getSessionRules / getDynamicRules 均为空（无残留 DNR 规则）",
      remaining.session.length === 0 && remaining.dynamic.length === 0, JSON.stringify(remaining));

    stage = "delete";
    const unified = async () => (await message({ type: "GET_ALL_UNIFIED_TASKS" }))?.tasks ?? [];
    const idbCounts = () => popup.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("video-downloader-hls");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const counts = {};
      for (const name of db.objectStoreNames) {
        counts[name] = await new Promise((resolve, reject) => {
          const query = db.transaction(name, "readonly").objectStore(name).count();
          query.onsuccess = () => resolve(query.result);
          query.onerror = () => reject(query.error);
        });
      }
      db.close();
      return counts;
    });
    const beforeCounts = await idbCounts();
    const deleted = [];
    for (const track of TRACKS) {
      deleted.push(await popup.evaluate((target) => {
        const card = [...document.querySelectorAll(".video-card")].find((item) =>
          item.querySelector(".video-url")?.textContent?.includes(target));
        const button = card?.querySelector(".hls-download-delete");
        if (!(button instanceof HTMLElement)) return false;
        button.click();
        return true;
      }, `/${track.file}`));
    }
    const after = await eventually(async () => ({ tasks: await unified(), counts: await idbCounts() }),
      (value) => value.tasks.every((item) => !TRACKS.some((track) => item.task?.sourceUrl?.includes(track.file))) &&
        (value.counts.dashTasks ?? 0) === 0 && (value.counts.segments ?? 0) === 0,
      "删除任务后任务记录与分片缓存应清空", 15000).catch((error) => ({ error: String(error) }));
    check(`${prefix}-delete`, "删除两个任务后记录消失，IDB dashTasks / segments 计数归零（无孤立分片）",
      deleted.every(Boolean) && !after.error, JSON.stringify({ deleted, beforeCounts, after }));

    const leftovers = fs.readdirSync(downloadsPath, { recursive: true }).filter((name) => /\.(crdownload|part)$/i.test(name));
    check(`${prefix}-files`, "下载目录仅含视频 .mp4 与音频 .m4a 两个产物，无 .crdownload 残留",
      leftovers.length === 0 && fs.readdirSync(downloadsPath, { recursive: true })
        .filter((name) => /\.(mp4|m4a)$/i.test(name)).length === 2,
      JSON.stringify(fs.readdirSync(downloadsPath, { recursive: true })));
  } catch (error) {
    check(`${prefix}-fatal`, `脚本执行（阶段 ${stage}）`, false, String(error?.stack ?? error));
    if (popup) await shoot(popup, path.join(ARTIFACTS, `fatal-${prefix}.png`));
  } finally {
    if (context) await context.close().catch(() => {});
    if (server) await closeServer(server).catch(() => {});
  }
}

process.exitCode = finish(path.join(ARTIFACTS, `report-${browsers.join("-")}.json`)) ? 1 : 0;
