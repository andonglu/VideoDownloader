/**
 * V0.2.3-C 端到端验收：下载任务管理（C1–C3）
 *
 * 覆盖：
 * - C1 暂停 / 继续：下载中暂停，已下载分片被保留，继续时只下载剩余分片
 * - C2 取消：中断下载并进入「已取消」，不再继续请求分片
 * - C3 失败恢复：分片重试超限后任务失败，点击重试后只补下失败分片
 *
 * 说明：本阶段仍不做合并与落盘，任务终态是「分片下载完成」。
 *
 * 运行：node e2e/v023c.mjs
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

const DIR = "/hls-fixtures/v023c";
const SLOW = `${DIR}/slow.m3u8`;
const CANCEL = `${DIR}/cancel.m3u8`;
const RECOVER = `${DIR}/recover.m3u8`;

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- 播放列表 ----------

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

// C1：4 个分片，前两个很快、后两个很慢，便于在下载中途暂停
const BODY_SLOW = mediaPlaylist(5, [
  ["5.0", "p1.ts"],
  ["5.0", "p2.ts"],
  ["5.0", "p3.ts"],
  ["5.0", "p4.ts"],
]);

// C2：3 个慢分片，便于取消
const BODY_CANCEL = mediaPlaylist(5, [
  ["5.0", "q1.ts"],
  ["5.0", "q2.ts"],
  ["5.0", "q3.ts"],
]);

// C3：2 个分片，r1 始终成功、r2 前 4 次失败（重试超限）
const BODY_RECOVER = mediaPlaylist(5, [
  ["5.0", "r1.ts"],
  ["5.0", "r2.ts"],
]);

// ---------- 分片负载 ----------

const SEG_SIZE = 1024;
const payload = (name) => name.padEnd(SEG_SIZE, ".");

// 请求计数（用于断言续传时是否跳过已完成分片）
const hits = {
  p1: 0,
  p2: 0,
  p3: 0,
  p4: 0,
  q: 0,
  r1: 0,
  r2: 0,
};

/** 延迟返回的分片；客户端中断时静默丢弃 */
function delayedRoute(name, key, delay) {
  return {
    handler: (_req, res) => {
      hits[key] += 1;
      res.on("error", () => {});

      const timer = setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;

        try {
          res.writeHead(200, {
            "content-type": "video/mp2t",
          });
          res.end(payload(name));
        } catch {
          // 客户端已断开
        }
      }, delay);

      res.on("close", () => clearTimeout(timer));
    },
  };
}

const routes = {
  [SLOW]: { headers: { "content-type": M3U8 }, body: BODY_SLOW },
  [CANCEL]: {
    headers: { "content-type": M3U8 },
    body: BODY_CANCEL,
  },
  [RECOVER]: {
    headers: { "content-type": M3U8 },
    body: BODY_RECOVER,
  },

  // C1：p1/p2 快速返回，p3/p4 长时间占用
  [`${DIR}/p1.ts`]: delayedRoute("p1", "p1", 200),
  [`${DIR}/p2.ts`]: delayedRoute("p2", "p2", 200),
  [`${DIR}/p3.ts`]: delayedRoute("p3", "p3", 2500),
  [`${DIR}/p4.ts`]: delayedRoute("p4", "p4", 2500),

  // C2：全部慢速，便于取消
  [`${DIR}/q1.ts`]: delayedRoute("q1", "q", 3000),
  [`${DIR}/q2.ts`]: delayedRoute("q2", "q", 3000),
  [`${DIR}/q3.ts`]: delayedRoute("q3", "q", 3000),

  // C3：r1 成功；r2 前 4 次失败，重试后成功
  [`${DIR}/r1.ts`]: delayedRoute("r1", "r1", 50),
  [`${DIR}/r2.ts`]: {
    handler: (_req, res) => {
      hits.r2 += 1;

      if (hits.r2 <= 4) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("segment unavailable");
        return;
      }

      res.writeHead(200, { "content-type": "video/mp2t" });
      res.end(payload("r2"));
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

function clickAction([frag, key]) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(`.hls-download-${key}`);

  if (!(btn instanceof HTMLButtonElement)) return "missing";

  btn.click();

  return "clicked";
}

function readDownload(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");

  const actions = el
    ? [...el.querySelectorAll(".hls-download-action")].map(
        (b) => b.textContent?.trim() ?? ""
      )
    : [];

  return {
    present: !!el,
    status: el?.getAttribute("data-task-status") ?? null,
    text: (el?.textContent ?? "").trim(),
    actions,
  };
}

async function waitForStatus(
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
console.log("--- 下载任务管理 ---");

for (const url of [SLOW, CANCEL, RECOVER]) {
  await testPage.evaluate(
    (u) => fetch(u).catch(() => {}),
    `${BASE}${url}`
  );
  await testPage.waitForTimeout(200);
}

await refreshFrom(popup, testPage);

const okSlow = await waitForCard(
  popup,
  "/v023c/slow.m3u8",
  "媒体播放列表"
);
const okCancel = await waitForCard(
  popup,
  "/v023c/cancel.m3u8",
  "媒体播放列表"
);
const okRecover = await waitForCard(
  popup,
  "/v023c/recover.m3u8",
  "媒体播放列表"
);

check(
  "C0",
  "测试页加载并展示三个 HLS 卡片",
  okSlow && okCancel && okRecover,
  JSON.stringify({ okSlow, okCancel, okRecover })
);

// ---------- C1：暂停 / 继续 ----------
const clickC1 = await popup.evaluate(
  clickDownload,
  "/v023c/slow.m3u8"
);

// 等进入下载中，并让前两个分片先完成
await waitForStatus(popup, "/v023c/slow.m3u8", "downloading");
await popup.waitForTimeout(800);

const pausedClick = await popup.evaluate(clickAction, [
  "/v023c/slow.m3u8",
  "pause",
]);
const pausedOk = await waitForStatus(
  popup,
  "/v023c/slow.m3u8",
  "paused",
  "已暂停"
);
const readPaused = await popup.evaluate(
  readDownload,
  "/v023c/slow.m3u8"
);

check(
  "C1a",
  "下载中暂停：进入已暂停并展示已完成分片数",
  clickC1 === "clicked" &&
    pausedClick === "clicked" &&
    pausedOk &&
    readPaused.status === "paused" &&
    readPaused.text.includes("已暂停（2/4"),
  JSON.stringify({ clickC1, pausedClick, readPaused })
);

await shoot(popup, path.join(ARTIFACTS, "v023c-c1-paused.png"));

// 继续：只补下剩余两个分片
const resumeClick = await popup.evaluate(clickAction, [
  "/v023c/slow.m3u8",
  "resume",
]);
const resumeOk = await waitForStatus(
  popup,
  "/v023c/slow.m3u8",
  "completed",
  "分片下载完成（4/4"
);
const readResumed = await popup.evaluate(
  readDownload,
  "/v023c/slow.m3u8"
);

check(
  "C1b",
  "继续下载：已完成分片不重复请求，只补下剩余分片",
  resumeClick === "clicked" &&
    resumeOk &&
    readResumed.status === "completed" &&
    readResumed.text.includes("分片下载完成（4/4") &&
    hits.p1 === 1 &&
    hits.p2 === 1 &&
    hits.p3 === 2 &&
    hits.p4 === 2,
  JSON.stringify({ resumeClick, readResumed, hits })
);

await shoot(popup, path.join(ARTIFACTS, "v023c-c1-resumed.png"));

// ---------- C2：取消 ----------
const clickC2 = await popup.evaluate(
  clickDownload,
  "/v023c/cancel.m3u8"
);

await waitForStatus(popup, "/v023c/cancel.m3u8", "downloading");

const cancelClick = await popup.evaluate(clickAction, [
  "/v023c/cancel.m3u8",
  "cancel",
]);
const cancelOk = await waitForStatus(
  popup,
  "/v023c/cancel.m3u8",
  "canceled",
  "已取消"
);
const readCanceled = await popup.evaluate(
  readDownload,
  "/v023c/cancel.m3u8"
);

// 稍等，确认取消后不再有新的分片请求
const qHitsAfterCancel = hits.q;
await popup.waitForTimeout(600);

check(
  "C2",
  "取消下载：进入已取消且不再请求分片",
  clickC2 === "clicked" &&
    cancelClick === "clicked" &&
    cancelOk &&
    readCanceled.status === "canceled" &&
    readCanceled.text.includes("已取消") &&
    hits.q === qHitsAfterCancel &&
    readCanceled.actions.length === 0,
  JSON.stringify({ clickC2, cancelClick, readCanceled, hits })
);

await shoot(popup, path.join(ARTIFACTS, "v023c-c2-canceled.png"));

// ---------- C3：失败恢复 ----------
const clickC3 = await popup.evaluate(
  clickDownload,
  "/v023c/recover.m3u8"
);

const failedOk = await waitForStatus(
  popup,
  "/v023c/recover.m3u8",
  "failed",
  "下载失败"
);
const readFailed = await popup.evaluate(
  readDownload,
  "/v023c/recover.m3u8"
);

check(
  "C3a",
  "分片重试超限后标记失败并提供重试入口",
  clickC3 === "clicked" &&
    failedOk &&
    readFailed.status === "failed" &&
    readFailed.text.includes("下载失败") &&
    readFailed.actions.includes("重试"),
  JSON.stringify({ clickC3, readFailed, hits })
);

await shoot(popup, path.join(ARTIFACTS, "v023c-c3-failed.png"));

// 重试：只补下失败分片
const retryClick = await popup.evaluate(clickAction, [
  "/v023c/recover.m3u8",
  "resume",
]);
const retryOk = await waitForStatus(
  popup,
  "/v023c/recover.m3u8",
  "completed",
  "分片下载完成（2/2"
);
const readRetried = await popup.evaluate(
  readDownload,
  "/v023c/recover.m3u8"
);

check(
  "C3b",
  "重试恢复：只补下失败分片并完成",
  retryClick === "clicked" &&
    retryOk &&
    readRetried.status === "completed" &&
    readRetried.text.includes("分片下载完成（2/2") &&
    hits.r1 === 1 &&
    hits.r2 === 5,
  JSON.stringify({ retryClick, readRetried, hits })
);

await shoot(popup, path.join(ARTIFACTS, "v023c-c3-recovered.png"));

await context.close();
await closeServer(server);

const failed = finish(
  path.join(ARTIFACTS, "report-v023c.json")
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
