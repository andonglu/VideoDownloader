#!/usr/bin/env node
/**
 * V0.3.1-E 真实 DASH 样本端到端：真实扩展下载 → 合并 → 导出。
 *
 * 素材来自 `dash-generate.mjs` 生成的 ffmpeg 真实 MPD / fMP4 分片，
 * 不再使用桩数据。导出产物另存到稳定路径，供 dash-verify.mjs（ffprobe）
 * 与 playback-browser.mjs（真实播放器）继续验收。
 *
 * 用法：
 *   node e2e/media/dash-generate.mjs
 *   node e2e/media/dash-e2e.mjs
 *   node e2e/media/dash-verify.mjs
 *   node e2e/media/playback-browser.mjs --browser chromium --json e2e/media/reports/dash-playback.json --report dash-playback-browser
 *
 * 产物：
 *   e2e/artifacts/dash/<样本>/product.mp4 或 product.m4a
 *   e2e/media/reports/dash-e2e.json
 *   e2e/media/reports/dash-playback.json
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  refreshFrom,
  shoot,
  createChecker,
} from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const MEDIA = path.join(ROOT, "e2e", "media");
const REPORTS = path.join(MEDIA, "reports");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const PRODUCTS = path.join(ARTIFACTS, "dash");
const DOWNLOADS = path.join(ARTIFACTS, "dash-downloads");
const DIST = path.join(ROOT, "dist");
const MANIFEST_PATH = path.join(MEDIA, "dash-manifest.json");
const PORT = 8098;
const BASE = `http://localhost:${PORT}`;
const PAGE_PATH = "/dash-e2e.html";

const CHANNEL = process.env.VD_BROWSER_CHANNEL || undefined;

if (!fs.existsSync(MANIFEST_PATH)) {
  console.error(
    "未找到 dash-manifest.json，请先运行：node e2e/media/dash-generate.mjs"
  );
  process.exit(2);
}

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
const samples = manifest.samples ?? [];

const requiredSamples = [
  "d1-template", "d2-timeline", "d3-video-only", "d4-audio-only",
  "d5-segmentbase-av", "d6-segmentbase-audio",
];
if (samples.length !== requiredSamples.length ||
    !requiredSamples.every((id) => samples.some((s) => s.id === id))) {
  console.error("缺少六组 DASH 样本，请重新运行 dash-generate.mjs。");
  process.exit(2);
}

fs.mkdirSync(REPORTS, { recursive: true });
fs.mkdirSync(PRODUCTS, { recursive: true });
fs.rmSync(DOWNLOADS, { recursive: true, force: true });
fs.mkdirSync(DOWNLOADS, { recursive: true });

const mpdPath = (id) => `/dash-samples/${id}/manifest.mpd`;

const fetchCalls = samples
  .map(
    (s) =>
      `fetch(${JSON.stringify(mpdPath(s.id))}).then((r) => r.status)`
  )
  .join(",\n      ");

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>DASH 真实样本端到端</title></head>
<body>
  <h2>Video Downloader DASH 真实样本</h2>
  <pre id="result">加载中…</pre>
  <script>
    Promise.all([
      ${fetchCalls}
    ]).then((codes) => {
      document.getElementById("result").textContent =
        "HTTP " + codes.join(" / ");
    });
  </script>
</body>
</html>`;

const routes = {
  [PAGE_PATH]: {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: PAGE,
  },
};

const mediaRequests = [];
const rangeRequests = [];
const completedDownloads = (popup) => popup.evaluate(async () =>
  (await chrome.downloads.search({ state: "complete" })).map(
    ({ id, filename, exists }) => ({ id, filename, exists })
  )
);

const { check, finish } = createChecker();
let server;
let context;
try {
for (const sample of samples.filter((s) => s.mode === "SegmentBase")) {
  for (const track of sample.tracks) {
    const file = sample.trackFiles[track];
    const url = `/${file}`;
    const data = fs.readFileSync(path.join(MEDIA, file));
    const etag = `"${sample.files.find((entry) => entry.path === file).sha256}"`;
    routes[url] = {
      handler(req, res) {
        const range = req.headers.range ?? null;
        const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
        const start = Number(match?.[1]);
        const end = Number(match?.[2]);
        const valid = req.method === "GET" && Number.isSafeInteger(start) &&
          Number.isSafeInteger(end) && start <= end && end < data.length;
        const status = valid ? 206 : 416;
        const contentRange = valid ? `bytes ${start}-${end}/${data.length}` : `bytes */${data.length}`;
        const body = valid ? data.subarray(start, end + 1) : Buffer.alloc(0);
        rangeRequests.push({ url, method: req.method, range, status, contentRange, bytes: body.length });
        res.writeHead(status, {
          "content-type": `${track}/mp4`,
          "accept-ranges": "bytes",
          "content-range": contentRange,
          "content-length": body.length,
          "cache-control": "no-store",
          etag,
        });
        res.end(body);
      },
    };
  }
}

server = await startStaticServer({
  root: MEDIA,
  port: PORT,
  routes,
  onRequest(req, url) {
    if (req.method === "GET" && url.startsWith("/dash-samples/") && url.endsWith(".m4s")) {
      mediaRequests.push(url);
    }
  },
});

// 原生 chrome.downloads 依赖 Chromium profile 的下载目录；隔离于用户下载目录。
const profile = fs.mkdtempSync(path.join(ARTIFACTS, "dash-profile-"));
fs.mkdirSync(path.join(profile, "Default"));
fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({
  download: { default_directory: DOWNLOADS, prompt_for_download: false },
}));
const launched = await launchExtension({
  dist: DIST,
  userDataDir: profile,
  browsersPath: path.join(ROOT, ".pw-browsers"),
  channel: CHANNEL,
  downloadsPath: DOWNLOADS,
});
context = launched.context;
const extensionId = launched.extensionId;

const page = await context.newPage();
// Playwright 默认使用 allowAndName（GUID）；改为保留 Chromium 的真实下载文件名。
const cdp = await context.newCDPSession(page);
await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DOWNLOADS });
await cdp.detach();
await page.goto(`${BASE}${PAGE_PATH}`, { waitUntil: "load" });
await page.waitForFunction(
  () =>
    document
      .getElementById("result")
      ?.textContent?.startsWith("HTTP 200"),
  { timeout: 20000 }
);

const popup = await openPopup(context, extensionId);
await refreshFrom(popup, page);

await popup
  .waitForFunction(
    ({ count }) => {
      const cards = [...document.querySelectorAll(".video-card")];
      return cards.filter((item) => item.querySelector(".dash-panel"))
        .length >= count;
    },
    { count: samples.length },
    { timeout: 30000 }
  )
  .catch(() => {});

/** 等卡片按钮可用并在同一次 evaluate 内点击 */
const clickDownload = (mpd) =>
  popup
    .waitForFunction(
      (target) => {
        const cards = [...document.querySelectorAll(".video-card")];
        const card = cards.find((item) =>
          item
            .querySelector(".video-url")
            ?.textContent?.includes(target)
        );
        const button = card?.querySelector(".download-btn");

        if (!(button instanceof HTMLElement)) return false;
        if (button.hasAttribute("disabled")) return false;

        button.click();
        return true;
      },
      mpd,
      { timeout: 30000, polling: 50 }
    )
    .then(() => true)
    .catch(() => false);

/** 等导出终态，返回卡片上的状态摘要 */
const waitExport = (mpd, timeout = 90000) =>
  popup
    .waitForFunction(
      (target) => {
        const cards = [...document.querySelectorAll(".video-card")];
        const card = cards.find((item) =>
          item
            .querySelector(".video-url")
            ?.textContent?.includes(target)
        );
        const status = card?.querySelector("[data-dash-status]");
        const value = status?.getAttribute("data-dash-export");

        return value === "saved" || value === "failed" ? value : false;
      },
      mpd,
      { timeout }
    )
    .then((handle) => handle.jsonValue())
    .catch(() => null);

const records = [];

for (const sample of samples) {
  console.log(`\n--- ${sample.id}：${sample.title} ---`);

  const mpd = mpdPath(sample.id);
  const audioOnly = !sample.tracks.includes("video");
  const role = audioOnly ? "audio" : "video";
  const extension = audioOnly ? ".m4a" : ".mp4";
  const productName = `product${extension}`;
  const previousIds = new Set((await completedDownloads(popup)).map((d) => d.id));
  const requestStart = mediaRequests.length;
  const rangeStart = rangeRequests.length;
  const clicked = await clickDownload(mpd);
  const state = clicked ? await waitExport(mpd) : null;
  const requested = mediaRequests.slice(requestStart).sort();

  const card = await popup.evaluate((target) => {
    const cards = [...document.querySelectorAll(".video-card")];
    const item = cards.find((c) =>
      c.querySelector(".video-url")?.textContent?.includes(target)
    );
    const status = item?.querySelector("[data-dash-status]");

    return {
      status: status?.getAttribute("data-dash-status") ?? null,
      merge: status?.getAttribute("data-dash-merge") ?? null,
      export: status?.getAttribute("data-dash-export") ?? null,
      filename:
        status?.getAttribute("data-dash-export-filename") ?? null,
      text:
        status?.querySelector(".hls-download-text")?.textContent ?? "",
    };
  }, mpd);

  const downloads = (await completedDownloads(popup)).filter((d) => !previousIds.has(d.id));
  const downloaded = downloads.length === 1 ? downloads[0] : null;
  const relative = downloaded?.filename ? path.relative(DOWNLOADS, downloaded.filename) : "";
  const localOutput = downloaded?.exists && relative && !relative.startsWith("..") &&
    !path.isAbsolute(relative) && fs.existsSync(downloaded.filename) &&
    path.extname(downloaded.filename) === extension;
  const outDir = path.join(PRODUCTS, sample.id);
  const outFile = path.join(outDir, productName);
  let size = 0;

  if (localOutput && state === "saved") {
    fs.mkdirSync(outDir, { recursive: true });
    fs.copyFileSync(downloaded.filename, outFile);
    size = fs.statSync(outFile).size;
  }

  if (sample.mode === "SegmentBase") {
    const expected = sample.tracks.flatMap((track) => {
      const file = sample.trackFiles[track];
      const total = sample.files.find((entry) => entry.path === file).bytes;
      const { index, initialization, media } = sample.ranges[track];
      return [index, initialization, ...media].map((range) => {
        const [start, end] = range.split("-").map(Number);
        return {
          url: `/${file}`, method: "GET", range: `bytes=${range}`, status: 206,
          contentRange: `bytes ${range}/${total}`, bytes: end - start + 1,
        };
      });
    });
    const actual = rangeRequests.slice(rangeStart);
    const sorted = (entries) => entries.map((entry) => JSON.stringify(entry)).sort();
    const indexFirst = sample.tracks.every((track) =>
      actual.find((entry) => entry.url === `/${sample.trackFiles[track]}`)?.range ===
        `bytes=${sample.ranges[track].index}`
    );
    check(sample.id, "先取每轨 sidx，仅按声明请求同文件初始化及媒体范围，全部准确返回 206",
      indexFirst && requested.length === 0 &&
        JSON.stringify(sorted(actual)) === JSON.stringify(sorted(expected)),
      JSON.stringify({ actual, expected, unexpectedM4s: requested })
    );
  } else if (audioOnly) {
    const expected = sample.files
      .map((f) => f.path)
      .filter((file) => /\/(init|seg)-0-?[^/]*\.m4s$/.test(file) && !sample.unreferencedByMpd.includes(file))
      .map((file) => `/${file}`)
      .sort();
    check(sample.id, "只请求 AAC 初始化段和 MPD 引用的音频分片",
      expected.length === 1 + sample.mpdDeclaredSegments.audio &&
        JSON.stringify(requested) === JSON.stringify(expected),
      JSON.stringify({ requested, expected })
    );
  }

  check(
    sample.id,
    `真实 MPD 下载 → 合并 → 导出成功，实际落盘 ${extension}`,
    clicked &&
      state === "saved" &&
      card.status === "completed" &&
      card.merge === "merged" &&
      path.extname(card.filename ?? "") === extension &&
      size > 0,
    JSON.stringify({ clicked, exportState: state, card, size, downloads })
  );

  if (size > 0) {
    records.push({
      id: sample.id,
      title: sample.title,
      audioMode: audioOnly ? "audio-only" : sample.tracks.includes("audio")
        ? "in-band"
        : "video-only",
      mediaUrl: `${BASE}${mpd}`,
      source: { video: null, audio: null, [role]: mpd.slice(1) },
      outputs: {
        video: null,
        audio: null,
        [role]: {
          name: productName,
          file: outFile,
          size,
          media: sample.media,
        },
      },
      results: {},
    });
  }

  await shoot(
    popup,
    path.join(ARTIFACTS, `dash-e2e-${sample.id}.png`)
  );
}

fs.writeFileSync(
  path.join(REPORTS, "dash-playback.json"),
  JSON.stringify(
    {
      stage: "V0.3.1-E",
      kind: "playback",
      generatedAt: new Date().toISOString(),
      browser: "chromium(extension)",
      records,
    },
    null,
    2
  ) + "\n",
  "utf8"
);

} catch (error) {
  console.error(error);
  check("D0", "DASH 真实样本验收执行", false, String(error));
} finally {
  if (context) {
    try {
      await context.close();
    } catch {
      // ignore
    }
  }
  if (server) await closeServer(server);
}

const failed = finish(path.join(REPORTS, "dash-e2e.json"));

console.log("产物目录：" + PRODUCTS);
console.log("播放记录：" + path.join(REPORTS, "dash-playback.json"));

process.exit(failed ? 1 : 0);
