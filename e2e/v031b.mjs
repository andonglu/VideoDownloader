/**
 * V0.3.1-B 端到端验收：DASH 清晰度选择与分片列表（B1–B4）
 *
 * 覆盖：
 * - B1 卡片识别为 DASH 并渲染 MPD 面板
 * - B2 轨道列表：视频清晰度 / 音轨数量正确
 * - B3 分片列表：按 MPD 推导出 3 个分片，文件名带 RepresentationID
 * - B4 切换清晰度后，选中态与分片列表同步更新
 *
 * 说明：
 * - 测试页只用 fetch 拉取 MPD，不播放；检测走 Performance API。
 * - 分片内容不参与本阶段（下载归 V0.3.1-C），服务器返回占位字节即可。
 *
 * 运行：node e2e/v031b.mjs（需先 npm run build）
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
const PORT = 8088;
const BASE = `http://localhost:${PORT}`;

const MPD_PATH = "/v031b/manifest.mpd";
const PAGE_PATH = "/dash-test.html";

const CHANNEL = process.env.VD_BROWSER_CHANNEL || undefined;

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- MPD 素材 ----------

const MPD = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"
     xmlns:cenc="urn:mpeg:cenc:2013"
     type="static"
     mediaPresentationDuration="PT6.0S"
     minBufferTime="PT2.0S"
     profiles="urn:mpeg:dash:profile:isoff-live:2011">
  <Period id="0">
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4"
                   frameRate="25/1" segmentAlignment="true">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"
                         value="cenc"
                         cenc:default_KID="00010203-0405-0607-0809-0a0b0c0d0e0f"/>
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
                       initialization="$RepresentationID$/init.mp4"
                       media="$RepresentationID$/seg-$Number%05d$.m4s"/>
      <Representation id="v360" bandwidth="500000" codecs="avc1.64001e"
                      width="640" height="360"/>
      <Representation id="v720" bandwidth="2500000" codecs="avc1.64001f"
                      width="1280" height="720"/>
      <Representation id="v1080" bandwidth="5000000" codecs="avc1.640028"
                      width="1920" height="1080"/>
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

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>DASH 检测测试</title></head>
<body>
  <h2>Video Downloader DASH 测试</h2>
  <pre id="result">加载中…</pre>
  <script>
    fetch("${MPD_PATH}")
      .then((r) => r.text())
      .then((text) => {
        document.getElementById("result").textContent =
          "HTTP 200 · " + text.length + " 字节";
      })
      .catch((err) => {
        document.getElementById("result").textContent = String(err);
      });
  </script>
</body>
</html>`;

/** 占位分片：本阶段只解析，不下载，字节内容无所谓 */
function stub(tag) {
  return Buffer.from(`stub-${tag}`.padEnd(64, "."), "utf8");
}

const routes = {
  [PAGE_PATH]: {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: PAGE,
  },
  [MPD_PATH]: {
    status: 200,
    headers: { "content-type": "application/dash+xml" },
    body: MPD,
  },
};

for (const rep of ["v360", "v720", "v1080", "a128"]) {
  routes[`/v031b/${rep}/init.mp4`] = {
    status: 200,
    headers: { "content-type": "video/mp4" },
    body: stub(`${rep}-init`),
  };

  for (let i = 1; i <= 3; i++) {
    routes[`/v031b/${rep}/seg-${String(i).padStart(5, "0")}.m4s`] = {
      status: 200,
      headers: { "content-type": "video/iso.segment" },
      body: stub(`${rep}-${i}`),
    };
  }
}

// ---------- 页面读取 ----------

const readDash = () => {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((item) =>
    item
      .querySelector(".video-url")
      ?.textContent?.includes("/v031b/manifest.mpd")
  );

  if (!card) return null;

  const panel = card.querySelector(".dash-panel");

  if (!panel) {
    return { panel: false, text: card.textContent ?? "" };
  }

  return {
    panel: true,
    videoTracks: panel.querySelectorAll(
      '[data-dash-track="video"]'
    ).length,
    audioTracks: panel.querySelectorAll(
      '[data-dash-track="audio"]'
    ).length,
    segments: panel.querySelectorAll(".dash-segment").length,
    firstSegment:
      panel.querySelector(".dash-segment code")?.textContent ?? "",
    encrypted: (panel.textContent ?? "").includes("已加密"),
    selectedVideo: [
      ...panel.querySelectorAll(
        '[data-dash-track="video"].is-selected'
      ),
    ].map((item) =>
      item.getAttribute("data-representation-id")
    ),
    overview: panel.querySelector(".dash-overview")?.textContent ?? "",
    initText: panel.querySelector(".dash-init")?.textContent ?? "",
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

// ---------- B1：卡片识别 + 面板渲染 ----------
console.log("\n--- B1 卡片与面板 ---");

const panelReady = await popup
  .waitForFunction(
    () => {
      const cards = [...document.querySelectorAll(".video-card")];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes("/v031b/manifest.mpd")
      );

      return Boolean(card?.querySelector(".dash-panel"));
    },
    { timeout: 20000 }
  )
  .then(() => true)
  .catch(() => false);

const state = await popup.evaluate(readDash);

check(
  "B1",
  "DASH 卡片渲染 MPD 面板",
  panelReady && Boolean(state?.panel),
  JSON.stringify({ panelReady, kind: state?.panel })
);

// ---------- B2：轨道列表 ----------
console.log("\n--- B2 轨道列表 ---");

check(
  "B2",
  "视频 3 个清晰度 + 音轨 1 个（各含「自动」项）",
  state?.videoTracks === 4 && state?.audioTracks === 2,
  JSON.stringify({
    videoTracks: state?.videoTracks,
    audioTracks: state?.audioTracks,
    overview: state?.overview,
  })
);

check(
  "B2",
  "自动选择为最高码率（v1080）",
  JSON.stringify(state?.selectedVideo) === JSON.stringify(["__auto__"]) &&
    (state?.overview ?? "").includes("视频 3"),
  JSON.stringify({ selected: state?.selectedVideo })
);

check(
  "B2",
  "加密轨道标记为「已加密」",
  state?.encrypted === true,
  JSON.stringify({ encrypted: state?.encrypted })
);

// ---------- B3：分片列表 ----------
console.log("\n--- B3 分片列表 ---");

check(
  "B3",
  "按 MPD 推导 3 个分片，初始化段可见",
  state?.segments === 3 &&
    (state?.firstSegment ?? "").includes("v1080") &&
    (state?.initText ?? "").includes("init.mp4"),
  JSON.stringify({
    segments: state?.segments,
    first: state?.firstSegment,
    init: state?.initText,
  })
);

// ---------- B4：切换清晰度 ----------
console.log("\n--- B4 切换清晰度 ---");

const clicked = await popup.evaluate(() => {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((item) =>
    item
      .querySelector(".video-url")
      ?.textContent?.includes("/v031b/manifest.mpd")
  );

  const input = card?.querySelector(
    '[data-representation-id="v720"] input'
  );

  if (!(input instanceof HTMLElement)) return false;

  input.click();
  return true;
});

const switched = await popup
  .waitForFunction(
    () => {
      const cards = [...document.querySelectorAll(".video-card")];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes("/v031b/manifest.mpd")
      );

      const selected = card?.querySelector(
        '[data-dash-track="video"].is-selected'
      );

      const first = card?.querySelector(".dash-segment code");

      return (
        selected?.getAttribute("data-representation-id") === "v720" &&
        first?.textContent?.includes("v720")
      );
    },
    { timeout: 10000 }
  )
  .then(() => true)
  .catch(() => false);

const afterSwitch = await popup.evaluate(readDash);

check(
  "B4",
  "选择 v720 后选中态与分片地址同步",
  clicked &&
    switched &&
    JSON.stringify(afterSwitch?.selectedVideo) ===
      JSON.stringify(["v720"]) &&
    (afterSwitch?.firstSegment ?? "").includes("v720"),
  JSON.stringify({
    clicked,
    switched,
    selected: afterSwitch?.selectedVideo,
    first: afterSwitch?.firstSegment,
  })
);

await shoot(popup, path.join(ARTIFACTS, "v031b-dash-panel.png"));

await context.close();
await closeServer(server);

const failed = finish(path.join(ARTIFACTS, "report-v031b.json"));

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
