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
 *
 * 产物：
 *   e2e/artifacts/dash/<样本>/product.mp4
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

if (samples.length === 0) {
  console.error("dash-manifest.json 中没有样本。");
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

/** 找 downloadsPath 下最新写出的文件（Playwright 会改成 GUID 名） */
function newestFile(dir) {
  let best = null;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      const nested = newestFile(full);
      if (nested && (!best || nested.mtimeMs > best.mtimeMs)) best = nested;
      continue;
    }

    const stat = fs.statSync(full);

    if (!best || stat.mtimeMs > best.mtimeMs) {
      best = { file: full, size: stat.size, mtimeMs: stat.mtimeMs };
    }
  }

  return best;
}

const { check, finish } = createChecker();
let server;
let context;
try {
server = await startStaticServer({ root: MEDIA, port: PORT, routes });

const launched = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
  channel: CHANNEL,
  downloadsPath: DOWNLOADS,
});
context = launched.context;
const extensionId = launched.extensionId;

const page = await context.newPage();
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
  const clicked = await clickDownload(mpd);
  const state = await waitExport(mpd);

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

  const downloaded = newestFile(DOWNLOADS);
  const outDir = path.join(PRODUCTS, sample.id);
  const outFile = path.join(outDir, "product.mp4");

  fs.mkdirSync(outDir, { recursive: true });

  if (downloaded && state === "saved") {
    fs.copyFileSync(downloaded.file, outFile);
  }

  const size = fs.existsSync(outFile)
    ? fs.statSync(outFile).size
    : 0;

  check(
    sample.id,
    "真实 MPD 下载 → 合并 → 导出成功，产物非空",
    clicked &&
      state === "saved" &&
      card.status === "completed" &&
      card.merge === "merged" &&
      size > 0,
    JSON.stringify({
      clicked,
      exportState: state,
      card,
      size,
      filename: card.filename,
    })
  );

  if (size > 0) {
    records.push({
      id: sample.id,
      title: sample.title,
      audioMode: sample.tracks.includes("audio")
        ? "in-band"
        : "video-only",
      mediaUrl: `${BASE}${mpd}`,
      source: {
        video: `dash-samples/${sample.id}/manifest.mpd`,
        audio: null,
      },
      outputs: {
        video: {
          name: "product.mp4",
          file: outFile,
          size,
          media: sample.media,
        },
        audio: null,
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
