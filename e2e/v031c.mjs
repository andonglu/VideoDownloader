/**
 * V0.3.1-C 端到端验收：DASH 分片下载（C1–C4）
 *
 * 覆盖：
 * - C1 明文双轨下载：视频 3 分片 + 音频 3 分片 + 2 个初始化段全部命中
 * - C2 每个分片只请求一次（不重复下载）
 * - C3 进度文案按「视频 x/3 · 音频 y/3」展示，完成后状态为 completed
 * - C4 暂停 / 继续：暂停后状态为 paused，继续后能跑完
 *
 * 说明：
 * - 服务器记录每个路径的命中次数；快速样本要求精确为 1。
 * - 慢速样本用于暂停/继续：在途请求被中断后重试会产生额外命中，
 *   因此只断言「每片至少命中一次」与「最终完成」。
 *
 * 运行：node e2e/v031c.mjs（需先 npm run build）
 */
import path from "node:path";
import fs from "node:fs";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  refreshFrom,
  shoot,
  createChecker,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const PORT = 8089;
const BASE = `http://localhost:${PORT}`;

const PAGE_PATH = "/dash-download-test.html";
const FAST_MPD = "/v031c/fast/manifest.mpd";
const SLOW_MPD = "/v031c/slow/manifest.mpd";

const CHANNEL = process.env.VD_BROWSER_CHANNEL || undefined;

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- MPD 素材 ----------

function mpd(dir) {
  return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"
     type="static"
     mediaPresentationDuration="PT6.0S"
     minBufferTime="PT2.0S">
  <Period id="0">
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4" frameRate="25/1">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number%05d$.m4s"/>
      <Representation id="v720" bandwidth="2500000" codecs="avc1.64001f"
        width="1280" height="720"/>
    </AdaptationSet>
    <AdaptationSet id="1" contentType="audio" mimeType="audio/mp4" lang="zh">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number%05d$.m4s"/>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>
`;
}

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>DASH 下载测试</title></head>
<body>
  <h2>Video Downloader DASH 下载测试</h2>
  <pre id="result">加载中…</pre>
  <script>
    Promise.all([
      fetch("${FAST_MPD}").then((r) => r.status),
      fetch("${SLOW_MPD}").then((r) => r.status),
    ]).then((codes) => {
      document.getElementById("result").textContent =
        "HTTP " + codes.join(" / ");
    });
  </script>
</body>
</html>`;

const hits = new Map();

function stub(tag) {
  return Buffer.from(`stub-${tag}`.padEnd(64, "."), "utf8");
}

function segmentRoute(key, body, delayMs = 0) {
  return {
    handler(req, res) {
      hits.set(key, (hits.get(key) ?? 0) + 1);

      const send = () => {
        res.writeHead(200, {
          "content-type": "video/iso.segment",
          "content-length": body.length,
        });
        res.end(body);
      };

      if (delayMs > 0) {
        setTimeout(send, delayMs);
      } else {
        send();
      }
    },
  };
}

const routes = {
  [PAGE_PATH]: {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: PAGE,
  },
  [FAST_MPD]: {
    status: 200,
    headers: { "content-type": "application/dash+xml" },
    body: mpd("fast"),
  },
  [SLOW_MPD]: {
    status: 200,
    headers: { "content-type": "application/dash+xml" },
    body: mpd("slow"),
  },
};

// 慢速样本：8 个请求 / 并发 4 = 2 轮，单请求 1.2s ⇒ 整体约 2.4s，
// 足够让「检测到下载中 → 点击暂停」稳稳落在下载过程里。
for (const [mode, delay] of [
  ["fast", 0],
  ["slow", 1200],
]) {
  for (const rep of ["v720", "a128"]) {
    const initKey = `/v031c/${mode}/${rep}/init.mp4`;
    routes[initKey] = segmentRoute(
      initKey,
      stub(`${mode}-${rep}-init`),
      delay
    );

    for (let i = 1; i <= 3; i++) {
      const key = `/v031c/${mode}/${rep}/seg-${String(i).padStart(5, "0")}.m4s`;
      routes[key] = segmentRoute(
        key,
        stub(`${mode}-${rep}-${i}`),
        delay
      );
    }
  }
}

// ---------- 页面辅助 ----------

const readCard = (mpdPath) => {
  const card = (() => {
    const cards = [...document.querySelectorAll(".video-card")];
    return cards.find((item) =>
      item
        .querySelector(".video-url")
        ?.textContent?.includes(mpdPath)
    );
  })();

  if (!card) return null;

  const status = card.querySelector("[data-dash-status]");

  return {
    hasStatus: Boolean(status),
    status: status?.getAttribute("data-dash-status") ?? null,
    text:
      status?.querySelector(".hls-download-text")?.textContent ??
      "",
    canPause: Boolean(card.querySelector(".hls-download-pause")),
    canResume: Boolean(card.querySelector(".hls-download-resume")),
    buttonDisabled:
      card.querySelector(".download-btn")?.hasAttribute("disabled") ??
      null,
  };
};

const server = await startStaticServer({ root: ROOT, port: PORT, routes });
const { check, finish } = createChecker();

const { context, extensionId } = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
  channel: CHANNEL,
});

const page = await context.newPage();
await page.goto(`${BASE}${PAGE_PATH}`, { waitUntil: "load" });
await page.waitForFunction(
  () =>
    document
      .getElementById("result")
      ?.textContent?.startsWith("HTTP 200"),
  { timeout: 15000 }
);

const popup = await openPopup(context, extensionId);
await refreshFrom(popup, page);

// 等两张 DASH 卡片都渲染出面板（MPD 解析完成）
await popup
  .waitForFunction(
    () => {
      const cards = [...document.querySelectorAll(".video-card")];
      return (
        cards.filter((item) => item.querySelector(".dash-panel"))
          .length >= 2
      );
    },
    { timeout: 20000 }
  )
  .catch(() => {});

const clickDownload = (mpdPath) =>
  popup.evaluate((target) => {
    const cards = [...document.querySelectorAll(".video-card")];
    const card = cards.find((item) =>
      item
        .querySelector(".video-url")
        ?.textContent?.includes(target)
    );

    const button = card?.querySelector(".download-btn");

    if (!(button instanceof HTMLElement)) return false;

    button.click();
    return true;
  }, mpdPath);

// ---------- C1/C2/C3：快速样本完整下载 ----------
console.log("\n--- C1 完整下载 ---");

const clicked = await clickDownload(FAST_MPD);

const completed = await popup
  .waitForFunction(
    () => {
      const cards = [...document.querySelectorAll(".video-card")];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes("/v031c/fast/manifest.mpd")
      );

      return (
        card
          ?.querySelector("[data-dash-status]")
          ?.getAttribute("data-dash-status") === "completed"
      );
    },
    { timeout: 30000 }
  )
  .then(() => true)
  .catch(() => false);

const fastState = await popup.evaluate(readCard, FAST_MPD);

const expectedPaths = [
  "/v031c/fast/v720/init.mp4",
  "/v031c/fast/v720/seg-00001.m4s",
  "/v031c/fast/v720/seg-00002.m4s",
  "/v031c/fast/v720/seg-00003.m4s",
  "/v031c/fast/a128/init.mp4",
  "/v031c/fast/a128/seg-00001.m4s",
  "/v031c/fast/a128/seg-00002.m4s",
  "/v031c/fast/a128/seg-00003.m4s",
];

const hitDetail = expectedPaths.map((key) => [
  key,
  hits.get(key) ?? 0,
]);

check(
  "C1",
  "点击下载后任务完成，视频 / 音频各 3 个分片",
  clicked &&
    completed &&
    (fastState?.text ?? "").includes("视频 3/3") &&
    (fastState?.text ?? "").includes("音频 3/3"),
  JSON.stringify({ clicked, completed, text: fastState?.text })
);

check(
  "C2",
  "8 个资源各命中一次（含 2 个初始化段）",
  hitDetail.every(([, count]) => count === 1),
  JSON.stringify(hitDetail)
);

check(
  "C3",
  "完成后按钮解除禁用、状态为 completed",
  fastState?.status === "completed" &&
    fastState?.buttonDisabled === false,
  JSON.stringify({
    status: fastState?.status,
    disabled: fastState?.buttonDisabled,
  })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v031c-dash-completed.png")
);

// ---------- C4：慢速样本暂停 / 继续 ----------
console.log("\n--- C4 暂停 / 继续 ---");

const clickedSlow = await clickDownload(SLOW_MPD);

/**
 * 在同一个 evaluate 里「检测状态 + 点击」，避免检测与点击之间的往返延迟。
 *
 * 早期版本先 waitForFunction 等按钮出现、再另发一次 evaluate 点击，
 * 慢速样本在那段往返里就跑完了（表现为 paused:false 但 slowCompleted:true）。
 */
const clickWhen = (mpdPath, expectedStatus, cls) =>
  popup
    .waitForFunction(
      ({ target, status, selector }) => {
        const cards = [...document.querySelectorAll(".video-card")];
        const card = cards.find((item) =>
          item
            .querySelector(".video-url")
            ?.textContent?.includes(target)
        );

        const el = card?.querySelector("[data-dash-status]");

        if (el?.getAttribute("data-dash-status") !== status) {
          return false;
        }

        const button = card.querySelector(selector);

        if (!(button instanceof HTMLElement)) return false;

        button.click();
        return true;
      },
      { target: mpdPath, status: expectedStatus, selector: `.${cls}` },
      { timeout: 20000, polling: 50 }
    )
    .then(() => true)
    .catch(() => false);

const paused = await clickWhen(
  SLOW_MPD,
  "downloading",
  "hls-download-pause"
);

const pausedState = await popup
  .waitForFunction(
    () => {
      const cards = [...document.querySelectorAll(".video-card")];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes("/v031c/slow/manifest.mpd")
      );

      return (
        card
          ?.querySelector("[data-dash-status]")
          ?.getAttribute("data-dash-status") === "paused"
      );
    },
    { timeout: 15000 }
  )
  .then(() => popup.evaluate(readCard, SLOW_MPD))
  .catch(() => null);

const resumed = await clickWhen(
  SLOW_MPD,
  "paused",
  "hls-download-resume"
);

// 诊断用：暂停时刻已发出的慢速请求数（>0 说明确实是在途中被中断的）
const hitsAtPause = [...hits.entries()]
  .filter(([key]) => key.startsWith("/v031c/slow/"))
  .reduce((sum, [, count]) => sum + count, 0);

const slowCompleted = await popup
  .waitForFunction(
    () => {
      const cards = [...document.querySelectorAll(".video-card")];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes("/v031c/slow/manifest.mpd")
      );

      return (
        card
          ?.querySelector("[data-dash-status]")
          ?.getAttribute("data-dash-status") === "completed"
      );
    },
    { timeout: 40000 }
  )
  .then(() => true)
  .catch(() => false);

const slowState = await popup.evaluate(readCard, SLOW_MPD);

const slowPaths = expectedPaths.map((key) =>
  key.replace("/v031c/fast/", "/v031c/slow/")
);

const slowHits = slowPaths.map((key) => [key, hits.get(key) ?? 0]);

check(
  "C4",
  "暂停 → paused，继续 → 最终完成，且每片至少下载一次",
  clickedSlow &&
    paused &&
    pausedState?.status === "paused" &&
    resumed &&
    slowCompleted &&
    slowHits.every(([, count]) => count >= 1),
  JSON.stringify({
    clickedSlow,
    paused,
    pausedStatus: pausedState?.status,
    hitsAtPause,
    resumed,
    slowCompleted,
    hits: slowHits,
  })
);

await shoot(popup, path.join(ARTIFACTS, "v031c-dash-paused.png"));

await context.close();
await closeServer(server);

const failed = finish(path.join(ARTIFACTS, "report-v031c.json"));

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
