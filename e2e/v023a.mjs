/**
 * V0.2.3-A 端到端验收：HLS 分片下载基础（A1–A4）
 *
 * 覆盖：
 * - 手动下载触发分片下载并展示进度与字节数
 * - 手动选择清晰度覆盖自动选择
 * - 分片下载失败后自动重试并恢复
 * - 重试超限后标记下载失败
 *
 * 说明：本阶段只做分片下载，不做合并与落盘，因此任务终态是
 * 「分片下载完成」，不生成文件。
 *
 * 运行：node e2e/v023a.mjs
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

const DIR = "/hls-fixtures/v023";
const MASTER = `${DIR}/master.m3u8`;
const P720 = `${DIR}/720.m3u8`;
const P1080 = `${DIR}/1080.m3u8`;
const FLIMSY = `${DIR}/flimsy.m3u8`;
const BROKEN = `${DIR}/broken.m3u8`;

fs.mkdirSync(ARTIFACTS, { recursive: true });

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

// 720：3 个分片
const BODY_720 = mediaPlaylist(6, [
  ["4.0", "720-1.ts"],
  ["5.0", "720-2.ts"],
  ["6.0", "720-3.ts"],
]);

// 1080：2 个分片（峰值带宽最高，是自动目标）
const BODY_1080 = mediaPlaylist(10, [
  ["10.0", "1080-1.ts"],
  ["10.0", "1080-2.ts"],
]);

const MASTER_BODY = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.4d401f"',
  "720.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028"',
  "1080.m3u8",
  "",
].join("\n");

// 首个分片第一次返回 500，重试后成功
const BODY_FLIMSY = mediaPlaylist(5, [
  ["5.0", "flimsy-1.ts"],
  ["5.0", "flimsy-2.ts"],
]);

// 唯一分片始终返回 500，用于验证重试超限
const BODY_BROKEN = mediaPlaylist(5, [["5.0", "broken-1.ts"]]);

// 每个分片 2048 字节，便于断言「KB」级字节数
const tsPayload = (name) => `TS-${name}`.padEnd(2048, ".");

const tsRoute = (name) => ({
  headers: { "content-type": "video/mp2t" },
  body: tsPayload(name),
});

let flimsyHits = 0;

const routes = {
  [MASTER]: { headers: { "content-type": M3U8 }, body: MASTER_BODY },
  [P720]: { headers: { "content-type": M3U8 }, body: BODY_720 },
  [P1080]: { headers: { "content-type": M3U8 }, body: BODY_1080 },
  [FLIMSY]: {
    headers: { "content-type": M3U8 },
    body: BODY_FLIMSY,
  },
  [BROKEN]: {
    headers: { "content-type": M3U8 },
    body: BODY_BROKEN,
  },

  [`${DIR}/720-1.ts`]: tsRoute("720-1"),
  [`${DIR}/720-2.ts`]: tsRoute("720-2"),
  [`${DIR}/720-3.ts`]: tsRoute("720-3"),

  [`${DIR}/1080-1.ts`]: tsRoute("1080-1"),
  [`${DIR}/1080-2.ts`]: tsRoute("1080-2"),

  [`${DIR}/flimsy-2.ts`]: tsRoute("flimsy-2"),

  // 第一次失败，第二次成功
  [`${DIR}/flimsy-1.ts`]: {
    handler: (_req, res) => {
      flimsyHits += 1;

      if (flimsyHits === 1) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("temporary failure");
        return;
      }

      res.writeHead(200, { "content-type": "video/mp2t" });
      res.end(tsPayload("flimsy-1"));
    },
  },

  // 始终失败
  [`${DIR}/broken-1.ts`]: {
    handler: (_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("segment unavailable");
    },
  },
};

const { check, finish } = createChecker();

const server = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes,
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
function clickDownload(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".download-btn");

  if (!(btn instanceof HTMLButtonElement)) return "missing";
  if (btn.disabled) return "disabled";

  btn.click();

  return "clicked";
}

function readDownload(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");
  const retry = card?.querySelector(".hls-download-retry");

  return {
    present: !!el,
    status: el?.getAttribute("data-task-status") ?? null,
    text: (el?.textContent ?? "").trim(),
    retry: (retry?.textContent ?? "").trim(),
  };
}

async function waitForDownload(
  popup,
  frag,
  status,
  textFrag,
  timeout = 30000
) {
  try {
    await popup.waitForFunction(
      ({ f, s, t }) => {
        const cards = [
          ...document.querySelectorAll(".video-card"),
        ];
        const card = cards.find((c) =>
          c
            .querySelector(".video-url")
            ?.textContent?.includes(f)
        );
        const el = card?.querySelector(
          `.hls-download[data-task-status="${s}"]`
        );

        if (!el) return false;
        if (!t) return true;

        return (el.textContent ?? "").includes(t);
      },
      { f: frag, s: status, t: textFrag ?? null },
      { timeout }
    );

    return true;
  } catch {
    return false;
  }
}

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

// ---------- 准备：加载 master / flimsy / broken ----------
console.log("--- HLS 分片下载基础 ---");

for (const url of [MASTER, FLIMSY, BROKEN]) {
  await testPage.evaluate(
    (u) => fetch(u).catch(() => {}),
    `${BASE}${url}`
  );
  await testPage.waitForTimeout(200);
}

await refreshFrom(popup, testPage);

const okMaster = await waitForCard(
  popup,
  "/v023/master.m3u8",
  "自动（最高码率）"
);
const okFlimsy = await waitForCard(
  popup,
  "/v023/flimsy.m3u8",
  "媒体播放列表"
);
const okBroken = await waitForCard(
  popup,
  "/v023/broken.m3u8",
  "媒体播放列表"
);

check(
  "A0",
  "测试页加载并展示三个 HLS 卡片",
  okMaster && okFlimsy && okBroken,
  JSON.stringify({ okMaster, okFlimsy, okBroken })
);

// ---------- A1：自动目标（1080，2 分片）下载完成 ----------
const clickA1 = await popup.evaluate(
  clickDownload,
  "/v023/master.m3u8"
);

const doneA1 = await waitForDownload(
  popup,
  "/v023/master.m3u8",
  "completed",
  "分片下载完成（2/2"
);
const readA1 = await popup.evaluate(
  readDownload,
  "/v023/master.m3u8"
);

check(
  "A1",
  "自动目标分片下载完成并展示进度与字节数",
  clickA1 === "clicked" &&
    doneA1 &&
    readA1.status === "completed" &&
    readA1.text.includes("分片下载完成（2/2") &&
    readA1.text.includes("KB"),
  JSON.stringify({ clickA1, readA1 })
);

await shoot(popup, path.join(ARTIFACTS, "v023a-a1-auto.png"));

// ---------- A2：手动选择 720（3 分片）覆盖自动选择 ----------
await popup.evaluate(selectVariant, [
  "/v023/master.m3u8",
  `${BASE}${P720}`,
]);

const clickA2 = await popup.evaluate(
  clickDownload,
  "/v023/master.m3u8"
);

const doneA2 = await waitForDownload(
  popup,
  "/v023/master.m3u8",
  "completed",
  "分片下载完成（3/3"
);
const readA2 = await popup.evaluate(
  readDownload,
  "/v023/master.m3u8"
);

check(
  "A2",
  "手动选择 720 后按所选清晰度下载 3 个分片",
  clickA2 === "clicked" &&
    doneA2 &&
    readA2.text.includes("分片下载完成（3/3"),
  JSON.stringify({ clickA2, readA2 })
);

await shoot(popup, path.join(ARTIFACTS, "v023a-a2-720.png"));

// ---------- A3：分片失败重试后成功 ----------
const clickA3 = await popup.evaluate(
  clickDownload,
  "/v023/flimsy.m3u8"
);

const doneA3 = await waitForDownload(
  popup,
  "/v023/flimsy.m3u8",
  "completed",
  "分片下载完成（2/2"
);
const readA3 = await popup.evaluate(
  readDownload,
  "/v023/flimsy.m3u8"
);

check(
  "A3",
  "分片首次失败后自动重试并完成",
  clickA3 === "clicked" &&
    doneA3 &&
    readA3.status === "completed" &&
    readA3.text.includes("分片下载完成（2/2") &&
    readA3.retry === "已重试 1 次",
  JSON.stringify({ clickA3, readA3, flimsyHits })
);

await shoot(popup, path.join(ARTIFACTS, "v023a-a3-retry.png"));

// ---------- A4：重试超限后标记失败 ----------
const clickA4 = await popup.evaluate(
  clickDownload,
  "/v023/broken.m3u8"
);

const doneA4 = await waitForDownload(
  popup,
  "/v023/broken.m3u8",
  "failed",
  "下载失败"
);
const readA4 = await popup.evaluate(
  readDownload,
  "/v023/broken.m3u8"
);

check(
  "A4",
  "重试超限后标记失败并展示重试次数",
  clickA4 === "clicked" &&
    doneA4 &&
    readA4.status === "failed" &&
    readA4.text.includes("下载失败") &&
    readA4.retry === "已重试 3 次",
  JSON.stringify({ clickA4, readA4 })
);

await shoot(popup, path.join(ARTIFACTS, "v023a-a4-failed.png"));

await context.close();
await closeServer(server);

const failed = finish(
  path.join(ARTIFACTS, "report-v023a.json")
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
