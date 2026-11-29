/**
 * V0.2.3-B 端到端验收：fMP4 分片下载（B1–B3）
 *
 * 覆盖：
 * - fMP4：先下载 EXT-X-MAP 初始化段，再并发下载媒体分片
 * - BYTERANGE：单资源多字节范围，逐个发送 Range 请求并校验字节数
 * - 初始化段失败：任务标记失败，且不再请求任何媒体分片
 *
 * 说明：本阶段仍不做合并与落盘，任务终态是「分片下载完成」。
 *
 * 运行：node e2e/v023b.mjs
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

const DIR = "/hls-fixtures/v023b";
const FMP4 = `${DIR}/fmp4.m3u8`;
const BYTERANGE = `${DIR}/byterange.m3u8`;
const BAD_INIT = `${DIR}/badinit.m3u8`;

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- 播放列表 ----------

// B1：fMP4，EXT-X-MAP 初始化段 + 2 个媒体分片
const BODY_FMP4 = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:4",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  '#EXT-X-MAP:URI="init.mp4"',
  "#EXTINF:4.0,",
  "seg-1.m4s",
  "#EXTINF:4.0,",
  "seg-2.m4s",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

// B2：单资源多字节范围，第二、三段省略 offset（承接上一段末尾）
const BODY_BYTERANGE = [
  "#EXTM3U",
  "#EXT-X-VERSION:4",
  "#EXT-X-TARGETDURATION:4",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:4.0,",
  "#EXT-X-BYTERANGE:1024@0",
  "all.mp4",
  "#EXTINF:4.0,",
  "#EXT-X-BYTERANGE:1024",
  "all.mp4",
  "#EXTINF:4.0,",
  "#EXT-X-BYTERANGE:1024",
  "all.mp4",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

// B3：初始化段始终失败，媒体分片不应被请求
const BODY_BAD_INIT = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:4",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  '#EXT-X-MAP:URI="bad-init.mp4"',
  "#EXTINF:4.0,",
  "bad-1.m4s",
  "#EXTINF:4.0,",
  "bad-2.m4s",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

// ---------- 分片负载（字节数可控） ----------

const payload = (name, size) => name.padEnd(size, ".");
const mp4Route = (name, size) => ({
  headers: { "content-type": "video/mp4" },
  body: payload(name, size),
});

// B1：初始化段 1024B + 两个 2048B 分片 → 合计 5120B = 5.00 KB
const INIT_SIZE = 1024;
const SEG_SIZE = 2048;

// B2：整段资源 3072B，按 1024B 切成三段 → 合计 3072B = 3.00 KB
const RANGE = 1024;
const ALL_MP4 = Buffer.alloc(RANGE * 3, 0x61); // "aaa..."

// ---------- 有状态记录 ----------

// B1：记录片段请求顺序，用于断言初始化段先于媒体分片
const fmp4Order = [];

// B2：记录收到的 Range 头
const rangeHeaders = [];

// B3：记录媒体分片是否被请求（预期为 0）
let badMediaHits = 0;

const routes = {
  [FMP4]: { headers: { "content-type": M3U8 }, body: BODY_FMP4 },
  [BYTERANGE]: {
    headers: { "content-type": M3U8 },
    body: BODY_BYTERANGE,
  },
  [BAD_INIT]: {
    headers: { "content-type": M3U8 },
    body: BODY_BAD_INIT,
  },

  [`${DIR}/init.mp4`]: {
    handler: (_req, res) => {
      fmp4Order.push("init.mp4");
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(payload("init", INIT_SIZE));
    },
  },

  [`${DIR}/seg-1.m4s`]: {
    handler: (_req, res) => {
      fmp4Order.push("seg-1.m4s");
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(payload("seg-1", SEG_SIZE));
    },
  },

  [`${DIR}/seg-2.m4s`]: {
    handler: (_req, res) => {
      fmp4Order.push("seg-2.m4s");
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(payload("seg-2", SEG_SIZE));
    },
  },

  // B2：按 Range 返回 206；无 Range 时返回整段资源
  [`${DIR}/all.mp4`]: {
    handler: (req, res) => {
      const header = req.headers.range;
      rangeHeaders.push(header ?? "(none)");

      if (!header) {
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(ALL_MP4.length),
        });
        res.end(ALL_MP4);
        return;
      }

      const match = /^bytes=(\d+)-(\d+)$/.exec(header);

      if (!match) {
        res.writeHead(416, { "content-type": "text/plain" });
        res.end("bad range");
        return;
      }

      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = ALL_MP4.subarray(start, end + 1);

      res.writeHead(206, {
        "content-type": "video/mp4",
        "content-range":
          `bytes ${start}-${end}/${ALL_MP4.length}`,
        "content-length": String(slice.length),
      });
      res.end(slice);
    },
  },

  // B3：初始化段始终失败
  [`${DIR}/bad-init.mp4`]: {
    handler: (_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("init unavailable");
    },
  },

  // B3：媒体分片不应被请求
  [`${DIR}/bad-1.m4s`]: {
    handler: (_req, res) => {
      badMediaHits += 1;
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(payload("bad-1", SEG_SIZE));
    },
  },

  [`${DIR}/bad-2.m4s`]: {
    handler: (_req, res) => {
      badMediaHits += 1;
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(payload("bad-2", SEG_SIZE));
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

// ---------- 准备：加载三个播放列表 ----------
console.log("--- fMP4 分片下载 ---");

for (const url of [FMP4, BYTERANGE, BAD_INIT]) {
  await testPage.evaluate(
    (u) => fetch(u).catch(() => {}),
    `${BASE}${url}`
  );
  await testPage.waitForTimeout(200);
}

await refreshFrom(popup, testPage);

const okFmp4 = await waitForCard(
  popup,
  "/v023b/fmp4.m3u8",
  "媒体播放列表"
);
const okRange = await waitForCard(
  popup,
  "/v023b/byterange.m3u8",
  "媒体播放列表"
);
const okBad = await waitForCard(
  popup,
  "/v023b/badinit.m3u8",
  "媒体播放列表"
);

check(
  "B0",
  "测试页加载并展示三个 fMP4 卡片",
  okFmp4 && okRange && okBad,
  JSON.stringify({ okFmp4, okRange, okBad })
);

// ---------- B1：初始化段 + 媒体分片下载完成 ----------
const clickB1 = await popup.evaluate(
  clickDownload,
  "/v023b/fmp4.m3u8"
);

const doneB1 = await waitForDownload(
  popup,
  "/v023b/fmp4.m3u8",
  "completed",
  "分片下载完成（2/2"
);
const readB1 = await popup.evaluate(
  readDownload,
  "/v023b/fmp4.m3u8"
);

check(
  "B1",
  "fMP4 初始化段与媒体分片下载完成，字节数含初始化段",
  clickB1 === "clicked" &&
    doneB1 &&
    readB1.status === "completed" &&
    readB1.text.includes("分片下载完成（2/2") &&
    readB1.text.includes("5.0 KB") &&
    fmp4Order[0] === "init.mp4" &&
    fmp4Order.length === 3,
  JSON.stringify({ clickB1, readB1, fmp4Order })
);

await shoot(popup, path.join(ARTIFACTS, "v023b-b1-fmp4.png"));

// ---------- B2：BYTERANGE 按 Range 下载 ----------
const clickB2 = await popup.evaluate(
  clickDownload,
  "/v023b/byterange.m3u8"
);

const doneB2 = await waitForDownload(
  popup,
  "/v023b/byterange.m3u8",
  "completed",
  "分片下载完成（3/3"
);
const readB2 = await popup.evaluate(
  readDownload,
  "/v023b/byterange.m3u8"
);

// 并发下载，顺序不定；排序后比较
const sortedRanges = [...rangeHeaders].sort((a, b) => {
  const num = (v) => Number(/bytes=(\d+)-/.exec(v)?.[1] ?? -1);
  return num(a) - num(b);
});

check(
  "B2",
  "BYTERANGE 发送 Range 请求并按字节范围下载完成",
  clickB2 === "clicked" &&
    doneB2 &&
    readB2.status === "completed" &&
    readB2.text.includes("分片下载完成（3/3") &&
    readB2.text.includes("3.0 KB") &&
    sortedRanges.join(",") ===
      "bytes=0-1023,bytes=1024-2047,bytes=2048-3071",
  JSON.stringify({ clickB2, readB2, rangeHeaders, sortedRanges })
);

await shoot(popup, path.join(ARTIFACTS, "v023b-b2-byterange.png"));

// ---------- B3：初始化段失败则任务失败，且不请求媒体分片 ----------
const clickB3 = await popup.evaluate(
  clickDownload,
  "/v023b/badinit.m3u8"
);

const doneB3 = await waitForDownload(
  popup,
  "/v023b/badinit.m3u8",
  "failed",
  "初始化段下载失败"
);
const readB3 = await popup.evaluate(
  readDownload,
  "/v023b/badinit.m3u8"
);

// 稍等，确认没有滞后的媒体请求
await popup.waitForTimeout(500);

check(
  "B3",
  "初始化段失败时任务标记失败且不请求媒体分片",
  clickB3 === "clicked" &&
    doneB3 &&
    readB3.status === "failed" &&
    readB3.text.includes("下载失败") &&
    readB3.text.includes("初始化段下载失败") &&
    badMediaHits === 0,
  JSON.stringify({ clickB3, readB3, badMediaHits })
);

await shoot(popup, path.join(ARTIFACTS, "v023b-b3-init-failed.png"));

await context.close();
await closeServer(server);

const failed = finish(
  path.join(ARTIFACTS, "report-v023b.json")
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
