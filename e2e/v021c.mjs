/**
 * V0.2.1-C 端到端验收：Popup 展示 HLS 解析结果（C1–C10）
 *
 * 运行：node e2e/v021c.mjs
 */
import path from "node:path";
import fs from "node:fs";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  refreshFrom,
  waitForCard,
  cardText,
  shoot,
  createChecker,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const PORT = 8080;
const BASE = `http://localhost:${PORT}`;

fs.mkdirSync(ARTIFACTS, { recursive: true });

const { check, finish } = createChecker();

const server = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes: {
    // 合成 MP4 端点（C10 回归用，检测按 URL 判定，内容不重要）
    "/e2e-sample/sample.mp4": {
      headers: { "content-type": "video/mp4" },
      body: Buffer.alloc(2048, 0),
    },
  },
});

console.log(`static server: ${BASE}\n`);

const { context, extensionId } = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
});

console.log("extension id:", extensionId, "\n");

const testPage = await context.newPage();
await testPage.goto(`${BASE}/hls-network-test.html`, {
  waitUntil: "load",
});

const popup = await openPopup(context, extensionId);

// ---------- C1-C4：Master Playlist ----------
console.log("--- Master Playlist ---");
await testPage.locator("button", { hasText: "Master" }).click();
await testPage.waitForTimeout(300);
await refreshFrom(popup, testPage);

const masterOk = await waitForCard(
  popup,
  "master.m3u8",
  "主播放列表"
);
const master = await cardText(popup, "master.m3u8");

check(
  "C1",
  "Master 展示两种清晰度",
  masterOk &&
    master.includes("可用清晰度（2）") &&
    master.includes("1920×1080") &&
    master.includes("1280×720"),
  masterOk ? "" : "未等到主播放列表面板"
);

check(
  "C2",
  "峰值/平均带宽正确",
  master.includes("5.00 Mbps") &&
    master.includes("4.50 Mbps") &&
    master.includes("2.50 Mbps") &&
    master.includes("2.20 Mbps"),
  master.replace(/\s+/g, " ").slice(0, 220)
);

check(
  "C3",
  "CODECS 正确显示",
  master.includes("avc1.640028,mp4a.40.2") &&
    master.includes("avc1.4d401f,mp4a.40.2")
);

check(
  "C4",
  "音轨 English / en / 默认 / 自动选择",
  master.includes("音轨（1）") &&
    master.includes("English") &&
    master.includes("en") &&
    master.includes("默认") &&
    master.includes("自动选择")
);

const hlsBtnDisabled = await popup.evaluate(() => {
  const cards = [...document.querySelectorAll(".video-card")];

  const card = cards.find((c) =>
    c
      .querySelector(".video-url")
      ?.textContent?.includes("master.m3u8")
  );

  const btn = card?.querySelector(".download-btn");

  return (
    !!btn &&
    btn.disabled &&
    btn.textContent?.includes("暂不支持下载")
  );
});

check("C-extra", "HLS 下载按钮保持禁用", hlsBtnDisabled);

await shoot(popup, path.join(ARTIFACTS, "c1-4-master.png"));

// ---------- C5-C6：Media Playlist ----------
console.log("\n--- Media Playlist ---");
await testPage.locator("button", { hasText: "Media" }).click();
await testPage.waitForTimeout(300);
await refreshFrom(popup, testPage);

const mediaOk = await waitForCard(
  popup,
  "media.m3u8",
  "媒体播放列表"
);
const media = await cardText(popup, "media.m3u8");

check(
  "C5",
  "Media 展示 3 分片 / 27.7 秒",
  mediaOk &&
    media.includes("分片数量") &&
    media.includes("3") &&
    media.includes("27.7 秒"),
  mediaOk ? "" : "未等到媒体播放列表面板"
);

check(
  "C6",
  "VOD 状态与 ENDLIST",
  media.includes("VOD · 点播") &&
    media.includes("ENDLIST：是")
);

check(
  "C9",
  "同页多 M3U8 各自显示",
  master.includes("主播放列表") &&
    media.includes("媒体播放列表") &&
    master !== media
);

await shoot(popup, path.join(ARTIFACTS, "c5-6-media.png"));

// ---------- C7：错误状态 ----------
console.log("\n--- 错误状态 ---");
await testPage.evaluate(() =>
  fetch("/hls-fixtures/missing.m3u8").catch(() => {})
);
await testPage.waitForTimeout(300);
await refreshFrom(popup, testPage);

await waitForCard(popup, "missing.m3u8", "M3U8 解析失败");
const missing = await cardText(popup, "missing.m3u8");

check(
  "C7",
  "404 显示错误且不崩溃",
  missing.includes("M3U8 解析失败") &&
    missing.includes("HTTP 请求失败：404")
);

await shoot(popup, path.join(ARTIFACTS, "c7-error.png"));

// ---------- C8：Tab 隔离 ----------
console.log("\n--- Tab 隔离 ---");
const otherPage = await context.newPage();
await otherPage.goto("about:blank");
await otherPage.bringToFront();

await popup.evaluate(() => {
  const btn = document.querySelector(".refresh-btn");
  if (btn instanceof HTMLElement) btn.click();
});
await popup.waitForTimeout(1200);

const isolated = await popup.evaluate(
  () =>
    document.querySelectorAll(".hls-panel").length === 0 &&
    !!document.querySelector(".empty-hint")
);

check("C8a", "空白 Tab 不显示其他 Tab 的 HLS 结果", isolated);

await otherPage.close();
await refreshFrom(popup, testPage);
await waitForCard(popup, "master.m3u8", "主播放列表");

const restored = await popup.evaluate(
  () => document.querySelectorAll(".hls-panel").length >= 3
);

check("C8b", "切回测试页后结果恢复", restored);

await shoot(popup, path.join(ARTIFACTS, "c8-isolation.png"));

// ---------- C10：MP4 回归 ----------
console.log("\n--- MP4 回归 ---");
await testPage.evaluate(() => {
  const v = document.createElement("video");
  v.src = "/e2e-sample/sample.mp4";
  v.style.width = "1px";
  document.body.appendChild(v);
});
await testPage.evaluate(() =>
  fetch("/e2e-sample/sample.mp4").catch(() => {})
);
await testPage.waitForTimeout(300);
await refreshFrom(popup, testPage);

await popup
  .waitForFunction(
    () =>
      [...document.querySelectorAll(".video-card")].some((c) =>
        c.textContent?.includes("MP4/WebM")
      ),
    undefined,
    { timeout: 15000 }
  )
  .catch(() => {});

const mp4 = await popup.evaluate(() => {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.textContent?.includes("MP4/WebM")
  );

  if (!card) return { found: false };

  const btn = card.querySelector(".download-btn");

  return {
    found: true,
    enabled: !!btn && !btn.disabled,
    hasHlsPanel: !!card.querySelector(".hls-panel"),
  };
});

check(
  "C10",
  "MP4 检测/下载正常且不显示 HLS 面板",
  mp4.found && mp4.enabled && !mp4.hasHlsPanel,
  JSON.stringify(mp4)
);

await shoot(popup, path.join(ARTIFACTS, "c10-mp4.png"));

await context.close();
await closeServer(server);

const failed = finish(path.join(ARTIFACTS, "report.json"));

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
