/**
 * V0.2.2-C 端到端验收：分片列表展示（C1–C6）
 *
 * 覆盖：
 * - 分片序号 / 时长 / URI
 * - 加密信息（EXT-X-KEY）
 * - 初始化段信息（EXT-X-MAP）
 * - 总时长
 * - 直接检测到的 Media Playlist 同样展示分片列表
 *
 * 运行：node e2e/v022c.mjs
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

// 720：带 EXT-X-KEY 与 EXT-X-MAP，3 个分片，累计 15.0 秒
const BODY_720 = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:6",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
  '#EXT-X-MAP:URI="init.mp4"',
  "",
  "#EXTINF:4.0,",
  "seg-720-1.ts",
  "",
  "#EXTINF:5.0,",
  "seg-720-2.ts",
  "",
  "#EXTINF:6.0,",
  "seg-720-3.ts",
  "",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

// 1080：无加密、无初始化段，2 个分片，累计 20.0 秒
const BODY_1080 = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:10",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "",
  "#EXTINF:10.0,",
  "seg-1080-1.ts",
  "",
  "#EXTINF:10.0,",
  "seg-1080-2.ts",
  "",
  "#EXT-X-ENDLIST",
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

function readSegments([frag, scope]) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );

  const root = scope ? card?.querySelector(scope) : card;
  const rows = [...(root?.querySelectorAll(".hls-segment") ?? [])];

  const pick = (row, sel) =>
    row.querySelector(sel)?.textContent?.trim() ?? "";

  return {
    count: rows.length,
    seqs: rows.map((r) => pick(r, ".hls-segment-seq")),
    durations: rows.map((r) => pick(r, ".hls-segment-duration")),
    uris: rows.map((r) => pick(r, ".hls-segment-uri")),
    metas: rows.map((r) => [
      ...r.querySelectorAll(".hls-segment-meta"),
    ].map((m) => m.textContent?.trim() ?? "")),
    text: root?.textContent ?? "",
  };
}

async function waitForSegmentCount(
  popup,
  frag,
  scope,
  expected,
  timeout = 20000
) {
  try {
    await popup.waitForFunction(
      ({ f, s, count }) => {
        const cards = [
          ...document.querySelectorAll(".video-card"),
        ];
        const card = cards.find((c) =>
          c
            .querySelector(".video-url")
            ?.textContent?.includes(f)
        );
        const root = s ? card?.querySelector(s) : card;
        return (
          (root?.querySelectorAll(".hls-segment").length ??
            0) >= count
        );
      },
      { f: frag, s: scope, count: expected },
      { timeout }
    );

    return true;
  } catch {
    return false;
  }
}

const SUB = ".hls-subplaylist";

// ---------- 准备页面 ----------
console.log("--- 分片列表 ---");
await testPage.locator("button", { hasText: "Master" }).click();
await testPage.waitForTimeout(200);
await testPage.locator("button", { hasText: "Media Playlist" }).click();
await testPage.waitForTimeout(300);

await refreshFrom(popup, testPage);
await waitForCard(popup, "/master.m3u8", "自动（最高码率）");

// ---------- C1-C4：带加密与初始化段的 Variant ----------
const uri720 = `${BASE}${PLAYLIST_720}`;
await popup.evaluate(selectVariant, ["/master.m3u8", uri720]);

const ok720 = await waitForSegmentCount(
  popup,
  "/master.m3u8",
  SUB,
  3
);

const seg720 = await popup.evaluate(readSegments, [
  "/master.m3u8",
  SUB,
]);

check(
  "C1",
  "展示分片序号 / 时长 / URI",
  ok720 &&
    seg720.count === 3 &&
    JSON.stringify(seg720.seqs) ===
      JSON.stringify(["#0", "#1", "#2"]) &&
    JSON.stringify(seg720.durations) ===
      JSON.stringify(["4.0 秒", "5.0 秒", "6.0 秒"]) &&
    JSON.stringify(seg720.uris) ===
      JSON.stringify([
        "seg-720-1.ts",
        "seg-720-2.ts",
        "seg-720-3.ts",
      ]),
  JSON.stringify(seg720)
);

check(
  "C2",
  "展示加密信息（EXT-X-KEY）",
  seg720.count === 3 &&
    seg720.metas.every((row) =>
      row.some((m) => m.includes("加密：AES-128 · key.bin"))
    ),
  JSON.stringify(seg720.metas)
);

check(
  "C3",
  "展示初始化段信息（EXT-X-MAP）",
  seg720.count === 3 &&
    seg720.metas.every((row) =>
      row.some((m) => m.includes("初始化段：init.mp4"))
    ),
  JSON.stringify(seg720.metas)
);

check(
  "C4",
  "展示分片数量与总时长",
  seg720.text.includes("分片列表（3）") &&
    seg720.text.includes("15.0 秒"),
  ""
);

await shoot(popup, path.join(ARTIFACTS, "c1-segments-720.png"));

// ---------- C5：无加密 / 无初始化段的 Variant ----------
const uri1080 = `${BASE}${PLAYLIST_1080}`;
await popup.evaluate(selectVariant, ["/master.m3u8", uri1080]);

const ok1080 = await waitForSegmentCount(
  popup,
  "/master.m3u8",
  SUB,
  2
);

const seg1080 = await popup.evaluate(readSegments, [
  "/master.m3u8",
  SUB,
]);

check(
  "C5",
  "无加密与初始化段时不显示对应信息",
  ok1080 &&
    seg1080.count === 2 &&
    seg1080.metas.every(
      (row) =>
        !row.some((m) => m.includes("加密")) &&
        !row.some((m) => m.includes("初始化段"))
    ) &&
    seg1080.text.includes("20.0 秒"),
  JSON.stringify(seg1080.metas)
);

// ---------- C6：直接检测到的 Media Playlist ----------
console.log("\n--- 直接检测的 Media Playlist ---");
await waitForCard(popup, "/media.m3u8", "媒体播放列表");

const okMedia = await waitForSegmentCount(
  popup,
  "/media.m3u8",
  null,
  3
);

const segMedia = await popup.evaluate(readSegments, [
  "/media.m3u8",
  null,
]);

check(
  "C6",
  "直接检测的 Media Playlist 同样展示分片列表",
  okMedia &&
    segMedia.count === 3 &&
    JSON.stringify(segMedia.seqs) ===
      JSON.stringify(["#0", "#1", "#2"]) &&
    segMedia.text.includes("27.7 秒"),
  JSON.stringify(segMedia)
);

await shoot(popup, path.join(ARTIFACTS, "c6-media-segments.png"));

await context.close();
await closeServer(server);

const failed = finish(path.join(ARTIFACTS, "report-v022c.json"));

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
