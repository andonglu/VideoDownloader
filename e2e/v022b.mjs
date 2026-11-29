/**
 * V0.2.2-B 端到端验收：获取 Variant Playlist（B0–B5）
 *
 * 覆盖：
 * - 自动模式默认获取最高码率 Variant 的子 M3U8
 * - 选择 Variant 后按 Variant URI 请求子 M3U8
 * - 子播放列表内容对应所选 Variant（不同 Variant 内容不同）
 * - 切回自动时回到自动目标的子播放列表
 * - 子播放列表 404 时展示失败状态
 * - 重复选择命中缓存仍正常展示
 *
 * 运行：node e2e/v022b.mjs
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
  shoot,
  createChecker,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const PORT = 8080;
const BASE = `http://localhost:${PORT}`;

const M3U8 = "application/vnd.apple.mpegurl";

const PLAYLIST_720 = "/hls-fixtures/720/index.m3u8";
const PLAYLIST_1080 = "/hls-fixtures/1080/index.m3u8";
const BROKEN_MASTER = "/hls-fixtures/broken-master.m3u8";

const mediaPlaylist = (target, segments) =>
  [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${target}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    ...segments.flatMap(([duration, name]) => [
      `#EXTINF:${duration},`,
      name,
    ]),
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");

// 720：3 个分片，累计 15.0 秒
const BODY_720 = mediaPlaylist(6, [
  ["4.0", "seg-720-1.ts"],
  ["5.0", "seg-720-2.ts"],
  ["6.0", "seg-720-3.ts"],
]);

// 1080：2 个分片，累计 20.0 秒
const BODY_1080 = mediaPlaylist(10, [
  ["10.0", "seg-1080-1.ts"],
  ["10.0", "seg-1080-2.ts"],
]);

// 变体指向不存在的子播放列表
const BROKEN_MASTER_BODY = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,CODECS="avc1.4d401e"',
  "missing/index.m3u8",
  "",
].join("\n");

fs.mkdirSync(ARTIFACTS, { recursive: true });

const { check, finish } = createChecker();

const server = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes: {
    [PLAYLIST_720]: {
      headers: { "content-type": M3U8 },
      body: BODY_720,
    },
    [PLAYLIST_1080]: {
      headers: { "content-type": M3U8 },
      body: BODY_1080,
    },
    [BROKEN_MASTER]: {
      headers: { "content-type": M3U8 },
      body: BROKEN_MASTER_BODY,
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

// 以下函数会被序列化到浏览器上下文执行，必须自包含。
function selectVariant([frag, uri]) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );

  const label = card?.querySelector(
    `label[data-variant-uri="${uri}"]`
  );
  const input = label?.querySelector('input[type="radio"]');

  if (!(input instanceof HTMLElement)) return false;

  input.click();

  return true;
}

function readVariantPanel(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );

  const panel = card?.querySelector(".hls-subplaylist");
  const summary = card?.querySelector(".hls-subplaylist-summary");
  const error = card?.querySelector(".hls-subplaylist-error");
  const loading = card?.querySelector(".hls-status");

  return {
    present: !!panel,
    variantUri: panel?.getAttribute("data-variant-uri") ?? null,
    isSummary: !!summary,
    isError: !!error,
    isLoading: !!loading,
    text: (panel?.textContent ?? "").trim(),
  };
}

async function waitForPanel(popup, frag, expected, timeout = 20000) {
  try {
    await popup.waitForFunction(
      ({ f, expect }) => {
        const cards = [
          ...document.querySelectorAll(".video-card"),
        ];
        const card = cards.find((c) =>
          c
            .querySelector(".video-url")
            ?.textContent?.includes(f)
        );
        const panel = card?.querySelector(".hls-subplaylist");
        return (
          !!panel &&
          (panel.textContent ?? "").includes(expect)
        );
      },
      { f: frag, expect: expected },
      { timeout }
    );

    return true;
  } catch {
    return false;
  }
}

// ---------- 准备：加载 master.m3u8 与 broken-master.m3u8 ----------
console.log("--- 获取 Variant Playlist ---");
await testPage.locator("button", { hasText: "Master" }).click();
await testPage.waitForTimeout(300);
await testPage.evaluate(
  (file) => fetch(file).catch(() => {}),
  BROKEN_MASTER
);
await testPage.waitForTimeout(300);

await refreshFrom(popup, testPage);
await waitForCard(popup, "/master.m3u8", "自动（最高码率）");

const uri720 = `${BASE}${PLAYLIST_720}`;
const uri1080 = `${BASE}${PLAYLIST_1080}`;

// ---------- B0：自动模式自动获取最高码率 Variant 的子播放列表 ----------
const okAuto = await waitForPanel(
  popup,
  "/master.m3u8",
  "分片列表（2）"
);

const panelAutoInitial = await popup.evaluate(
  readVariantPanel,
  "/master.m3u8"
);

check(
  "B0",
  "自动模式默认获取最高码率 Variant 的子播放列表",
  okAuto &&
    panelAutoInitial.variantUri === uri1080 &&
    panelAutoInitial.text.includes("子播放列表（自动目标）"),
  JSON.stringify(panelAutoInitial)
);

// ---------- B1：选择 720p 变体后获取子播放列表 ----------
await popup.evaluate(selectVariant, ["/master.m3u8", uri720]);

const ok720 = await waitForPanel(
  popup,
  "/master.m3u8",
  "分片列表（3）"
);

const panel720 = await popup.evaluate(
  readVariantPanel,
  "/master.m3u8"
);

check(
  "B1",
  "选择 Variant 后按 Variant URI 获取子播放列表",
  ok720 &&
    panel720.present &&
    panel720.variantUri === uri720 &&
    panel720.text.includes("媒体播放列表") &&
    panel720.text.includes("分片列表（3）") &&
    panel720.text.includes("15.0 秒"),
  JSON.stringify(panel720)
);

await shoot(popup, path.join(ARTIFACTS, "b1-variant-720.png"));

// ---------- B2：切换 Variant 后内容随之变化 ----------
await popup.evaluate(selectVariant, ["/master.m3u8", uri1080]);

const ok1080 = await waitForPanel(
  popup,
  "/master.m3u8",
  "分片列表（2）"
);

const panel1080 = await popup.evaluate(
  readVariantPanel,
  "/master.m3u8"
);

check(
  "B2",
  "不同 Variant 获取到各自的子播放列表",
  ok1080 &&
    panel1080.variantUri === uri1080 &&
    panel1080.text.includes("分片列表（2）") &&
    panel1080.text.includes("20.0 秒"),
  JSON.stringify(panel1080)
);

// ---------- B3：切回自动后回到自动目标的子播放列表 ----------
await popup.evaluate(selectVariant, ["/master.m3u8", "__auto__"]);

const okBackAuto = await waitForPanel(
  popup,
  "/master.m3u8",
  "子播放列表（自动目标）"
);

const panelAuto = await popup.evaluate(
  readVariantPanel,
  "/master.m3u8"
);

check(
  "B3",
  "切回自动选择后展示自动目标的子播放列表",
  okBackAuto &&
    panelAuto.present &&
    panelAuto.variantUri === uri1080 &&
    panelAuto.text.includes("分片列表（2）"),
  JSON.stringify(panelAuto)
);

// ---------- B5：重复选择命中缓存仍正常 ----------
await popup.evaluate(selectVariant, ["/master.m3u8", uri720]);
const okAgain = await waitForPanel(
  popup,
  "/master.m3u8",
  "分片列表（3）"
);

check(
  "B5",
  "重复选择同一 Variant 命中缓存后仍正常展示",
  okAgain,
  `again=${okAgain}`
);

// ---------- B4：子播放列表 404 ----------
console.log("\n--- 子播放列表 404 ---");
await waitForCard(popup, "broken-master.m3u8", "自动（最高码率）");

const brokenUri = `${BASE}/hls-fixtures/missing/index.m3u8`;
await popup.evaluate(selectVariant, [
  "broken-master.m3u8",
  brokenUri,
]);

const okBroken = await waitForPanel(
  popup,
  "broken-master.m3u8",
  "子播放列表获取失败"
);

const panelBroken = await popup.evaluate(
  readVariantPanel,
  "broken-master.m3u8"
);

check(
  "B4",
  "子播放列表 404 时展示失败与 HTTP 状态",
  okBroken &&
    panelBroken.isError &&
    panelBroken.variantUri === brokenUri &&
    panelBroken.text.includes("404"),
  JSON.stringify(panelBroken)
);

await shoot(popup, path.join(ARTIFACTS, "b4-404.png"));

await context.close();
await closeServer(server);

const failed = finish(path.join(ARTIFACTS, "report-v022b.json"));

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
