/**
 * V0.2.4-A 端到端验收：分片持久化（D1–D7）
 *
 * 覆盖：
 * - D1/D2 TS 播放列表下载完成后，分片与任务摘要写入 IndexedDB
 * - D3/D4 fMP4 播放列表：初始化段 + 媒体分片一并持久化
 * - D5  失败任务的分片会被持久化，取消后其数据被清理
 * - D6  下载中途暂停：已完成分片已增量落库（不必等到任务结束）
 * - D7  暂停后继续：已释放内存的分片不重复请求，最终补全并更新摘要
 *
 * 说明：验收在扩展页（Popup）上下文中直接读取 IndexedDB，
 * 与 Offscreen Document 同源，因此可验证真实落库结果。
 *
 * 运行：node e2e/v024a.mjs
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

const DIR = "/hls-fixtures/v024a";
const TS_URL = `${DIR}/ts.m3u8`;
const FMP4_URL = `${DIR}/fmp4.m3u8`;
const FAIL_URL = `${DIR}/fail.m3u8`;
const SLOW_URL = `${DIR}/slow.m3u8`;

const SEG_SIZE = 1024;
const TS_SEGMENTS = 3;

// 慢速播放列表：前 4 个分片很快、后 2 个很慢，
// 便于在「已完成 4 个」时稳定地命中暂停。
const SLOW_FAST_COUNT = 4;
const SLOW_SEGMENTS = 6;
const SLOW_FAST_MS = 150;
const SLOW_SLOW_MS = 4000;

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- 播放列表 ----------

const tsPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:5.0,",
  "t1.ts",
  "#EXTINF:5.0,",
  "t2.ts",
  "#EXTINF:5.0,",
  "t3.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const fmp4Playlist = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  '#EXT-X-MAP:URI="init.mp4"',
  "#EXTINF:5.0,",
  "m1.m4s",
  "#EXTINF:5.0,",
  "m2.m4s",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const failPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:5.0,",
  "f1.ts",
  "#EXTINF:5.0,",
  "f2.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const slowSegments = Array.from(
  { length: SLOW_SEGMENTS },
  (_item, index) => `s${index + 1}.ts`
);

const slowPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  ...slowSegments.flatMap((name) => [
    "#EXTINF:5.0,",
    name,
  ]),
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const segmentRoute = (name) => ({
  headers: { "content-type": "video/mp2t" },
  body: name.padEnd(SEG_SIZE, "."),
});

/** 带延时的分片路由：用于制造「下载中途」的稳定窗口 */
const delayedSegmentRoute = (name, delayMs) => ({
  handler: (_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "video/mp2t" });
      res.end(name.padEnd(SEG_SIZE, "."));
    }, delayMs);
  },
});

const routes = {
  [TS_URL]: { headers: { "content-type": M3U8 }, body: tsPlaylist },
  [FMP4_URL]: {
    headers: { "content-type": M3U8 },
    body: fmp4Playlist,
  },
  [FAIL_URL]: {
    headers: { "content-type": M3U8 },
    body: failPlaylist,
  },
  [SLOW_URL]: {
    headers: { "content-type": M3U8 },
    body: slowPlaylist,
  },

  [`${DIR}/t1.ts`]: segmentRoute("t1"),
  [`${DIR}/t2.ts`]: segmentRoute("t2"),
  [`${DIR}/t3.ts`]: segmentRoute("t3"),

  [`${DIR}/init.mp4`]: segmentRoute("init"),
  [`${DIR}/m1.m4s`]: segmentRoute("m1"),
  [`${DIR}/m2.m4s`]: segmentRoute("m2"),

  [`${DIR}/f1.ts`]: segmentRoute("f1"),
  [`${DIR}/f2.ts`]: {
    handler: (_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("segment unavailable");
    },
  },
};

slowSegments.forEach((name, index) => {
  routes[`${DIR}/${name}`] = delayedSegmentRoute(
    name.split(".")[0],
    index < SLOW_FAST_COUNT ? SLOW_FAST_MS : SLOW_SLOW_MS
  );
});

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

// ---------- 浏览器上下文内执行的自包含函数 ----------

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

function clickCancel(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".hls-download-cancel");

  if (!(btn instanceof HTMLButtonElement)) return "missing";

  btn.click();

  return "clicked";
}

function clickPause(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".hls-download-pause");

  if (!(btn instanceof HTMLButtonElement)) return "missing";

  btn.click();

  return "clicked";
}

function clickResume(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".hls-download-resume");

  if (!(btn instanceof HTMLButtonElement)) return "missing";

  btn.click();

  return "clicked";
}

function readTask(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");

  return {
    present: !!el,
    status: el?.getAttribute("data-task-status") ?? null,
    text: (el?.textContent ?? "").trim(),
  };
}

/** 直接读取扩展源的 IndexedDB（与 Offscreen 同源） */
async function readStored() {
  const DB_NAME = "video-downloader-hls";

  const databases = await indexedDB.databases();
  const exists = databases.some((item) => item.name === DB_NAME);

  if (!exists) {
    return { exists: false, tasks: [], segments: [] };
  }

  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const readAll = (store) =>
    new Promise((resolve, reject) => {
      const tx = db.transaction(store, "readonly");
      const request = tx.objectStore(store).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

  const tasks = await readAll("tasks");
  const segments = await readAll("segments");

  db.close();

  return {
    exists: true,
    tasks: tasks.map((item) => ({ ...item })),
    segments: segments.map((item) => ({
      taskId: item.taskId,
      type: item.type,
      index: item.index,
      uri: item.uri,
      size: item.size,
    })),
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

// ---------- 准备 ----------
console.log("--- 分片持久化 ---");

for (const url of [TS_URL, FMP4_URL, FAIL_URL, SLOW_URL]) {
  await testPage.evaluate(
    (u) => fetch(u).catch(() => {}),
    `${BASE}${url}`
  );
  await testPage.waitForTimeout(200);
}

await refreshFrom(popup, testPage);

const okTs = await waitForCard(
  popup,
  "/v024a/ts.m3u8",
  "媒体播放列表"
);
const okFmp4 = await waitForCard(
  popup,
  "/v024a/fmp4.m3u8",
  "媒体播放列表"
);
const okFail = await waitForCard(
  popup,
  "/v024a/fail.m3u8",
  "媒体播放列表"
);
const okSlow = await waitForCard(
  popup,
  "/v024a/slow.m3u8",
  "媒体播放列表"
);

check(
  "D0",
  "测试页加载并展示三个 HLS 卡片",
  okTs && okFmp4 && okFail && okSlow,
  JSON.stringify({ okTs, okFmp4, okFail, okSlow })
);

check(
  "D0b",
  "首次运行前存储为空",
  (await popup.evaluate(readStored)).tasks.length === 0,
  ""
);

// ---------- D1：TS 下载 ----------
const clickTs = await popup.evaluate(
  clickDownload,
  "/v024a/ts.m3u8"
);
const tsDone = await waitForStatus(
  popup,
  "/v024a/ts.m3u8",
  "completed",
  "分片下载完成（3/3"
);

check(
  "D1",
  "TS 播放列表分片下载完成",
  clickTs === "clicked" && tsDone,
  JSON.stringify({ clickTs, tsDone })
);

// ---------- D2：TS 持久化 ----------
const afterTs = await popup.evaluate(readStored);

const tsTask = afterTs.tasks.find(
  (task) => task.format === "ts" && task.totalSegments === 3
);
const tsSegments = afterTs.segments.filter(
  (item) => item.taskId === tsTask?.taskId
);
const tsBytes = tsSegments.reduce(
  (sum, item) => sum + item.size,
  0
);

check(
  "D2",
  "TS 分片与任务摘要已写入 IndexedDB",
  !!tsTask &&
    tsTask.completedSegments === 3 &&
    tsTask.totalBytes === TS_SEGMENTS * SEG_SIZE &&
    tsSegments.length === TS_SEGMENTS &&
    tsSegments.every((item) => item.type === "media") &&
    tsSegments.every((item) => item.size === SEG_SIZE) &&
    tsBytes === TS_SEGMENTS * SEG_SIZE,
  JSON.stringify({ tsTask, tsSegments })
);

await shoot(popup, path.join(ARTIFACTS, "v024a-d2-ts.png"));

// ---------- D3：fMP4 下载 ----------
const clickFmp4 = await popup.evaluate(
  clickDownload,
  "/v024a/fmp4.m3u8"
);
const fmp4Done = await waitForStatus(
  popup,
  "/v024a/fmp4.m3u8",
  "completed",
  "分片下载完成（2/2"
);

check(
  "D3",
  "fMP4 播放列表分片下载完成",
  clickFmp4 === "clicked" && fmp4Done,
  JSON.stringify({ clickFmp4, fmp4Done })
);

// ---------- D4：fMP4 持久化（含初始化段） ----------
const afterFmp4 = await popup.evaluate(readStored);

const fmp4Task = afterFmp4.tasks.find(
  (task) => task.format === "fmp4"
);
const fmp4Segments = afterFmp4.segments.filter(
  (item) => item.taskId === fmp4Task?.taskId
);
const initSegments = fmp4Segments.filter(
  (item) => item.type === "init"
);
const mediaSegments = fmp4Segments.filter(
  (item) => item.type === "media"
);

check(
  "D4",
  "fMP4 初始化段与媒体分片一并持久化",
  !!fmp4Task &&
    fmp4Task.totalSegments === 2 &&
    fmp4Task.completedSegments === 2 &&
    initSegments.length === 1 &&
    initSegments[0].uri.includes("init.mp4") &&
    mediaSegments.length === 2 &&
    mediaSegments.map((item) => item.index).join(",") === "0,1",
  JSON.stringify({ fmp4Task, initSegments, mediaSegments })
);

await shoot(popup, path.join(ARTIFACTS, "v024a-d4-fmp4.png"));

// ---------- D5：失败任务的持久化与取消清理 ----------
const clickFail = await popup.evaluate(
  clickDownload,
  "/v024a/fail.m3u8"
);
const failDone = await waitForStatus(
  popup,
  "/v024a/fail.m3u8",
  "failed",
  "下载失败"
);

const afterFail = await popup.evaluate(readStored);

const failTask = afterFail.tasks.find(
  (task) =>
    task.totalSegments === 2 && task.completedSegments === 1
);
const failSegments = afterFail.segments.filter(
  (item) => item.taskId === failTask?.taskId
);

check(
  "D5a",
  "失败任务的已成功分片仍被持久化",
  clickFail === "clicked" &&
    failDone &&
    !!failTask &&
    failSegments.length === 1 &&
    failSegments[0].uri.includes("f1.ts"),
  JSON.stringify({ clickFail, failDone, failTask, failSegments })
);

const failTaskId = failTask?.taskId ?? null;

const cancelClick = await popup.evaluate(
  clickCancel,
  "/v024a/fail.m3u8"
);
const cancelDone = await waitForStatus(
  popup,
  "/v024a/fail.m3u8",
  "canceled",
  "已取消"
);

// 等待异步清理完成
await popup.waitForTimeout(800);

const afterCancel = await popup.evaluate(readStored);

check(
  "D5b",
  "取消任务后其分片与摘要被清理",
  cancelClick === "clicked" &&
    cancelDone &&
    !!failTaskId &&
    !afterCancel.tasks.some(
      (task) => task.taskId === failTaskId
    ) &&
    !afterCancel.segments.some(
      (item) => item.taskId === failTaskId
    ),
  JSON.stringify({ cancelClick, afterCancel })
);

await shoot(popup, path.join(ARTIFACTS, "v024a-d5-cancel.png"));

// ---------- D6：下载中途暂停 → 已完成分片增量落库 ----------
const clickSlow = await popup.evaluate(
  clickDownload,
  "/v024a/slow.m3u8"
);

// 前 4 个分片很快、后 2 个很慢，因此「4/6」会稳定停留数秒
const slowPartial = await waitForStatus(
  popup,
  "/v024a/slow.m3u8",
  "downloading",
  `${SLOW_FAST_COUNT}/${SLOW_SEGMENTS}`
);

const pauseClick = await popup.evaluate(
  clickPause,
  "/v024a/slow.m3u8"
);
const pausedOk = await waitForStatus(
  popup,
  "/v024a/slow.m3u8",
  "paused",
  "已暂停"
);

const pausedInfo = await popup.evaluate(
  readTask,
  "/v024a/slow.m3u8"
);
const pausedCount = Number(
  /已暂停（(\d+)\//.exec(pausedInfo.text ?? "")?.[1] ?? 0
);

// 等待在途落库完成
await popup.waitForTimeout(800);

const afterPause = await popup.evaluate(readStored);

const slowTask = afterPause.tasks.find(
  (task) => task.totalSegments === SLOW_SEGMENTS
);
const slowStored = afterPause.segments.filter(
  (item) => item.taskId === slowTask?.taskId
);

check(
  "D6",
  "下载中途暂停：已完成分片已增量落库",
  clickSlow === "clicked" &&
    slowPartial &&
    pauseClick === "clicked" &&
    pausedOk &&
    pausedCount > 0 &&
    pausedCount < SLOW_SEGMENTS &&
    !!slowTask &&
    slowTask.completedSegments === pausedCount &&
    slowStored.length === pausedCount &&
    slowStored.every(
      (item) =>
        item.type === "media" && item.size === SEG_SIZE
    ),
  JSON.stringify({
    clickSlow,
    slowPartial,
    pauseClick,
    pausedOk,
    pausedInfo,
    pausedCount,
    slowTask,
    slowStored,
  })
);

// ---------- D7：暂停后继续 → 只补下剩余分片并更新摘要 ----------
const resumeClick = await popup.evaluate(
  clickResume,
  "/v024a/slow.m3u8"
);
const slowDone = await waitForStatus(
  popup,
  "/v024a/slow.m3u8",
  "completed",
  `分片下载完成（${SLOW_SEGMENTS}/${SLOW_SEGMENTS}`
);

const afterDone = await popup.evaluate(readStored);

const doneTask = afterDone.tasks.find(
  (task) => task.taskId === slowTask?.taskId
);
const doneStored = afterDone.segments.filter(
  (item) => item.taskId === slowTask?.taskId
);

check(
  "D7",
  "暂停后继续：补下剩余分片并更新摘要",
  resumeClick === "clicked" &&
    slowDone &&
    doneTask?.completedSegments === SLOW_SEGMENTS &&
    doneTask?.totalBytes === SLOW_SEGMENTS * SEG_SIZE &&
    doneStored.length === SLOW_SEGMENTS &&
    doneStored.every((item) => item.size === SEG_SIZE),
  JSON.stringify({
    resumeClick,
    slowDone,
    doneTask,
    storedCount: doneStored.length,
  })
);

await shoot(popup, path.join(ARTIFACTS, "v024a-d6-d7-slow.png"));

await context.close();
await closeServer(server);

const failed = finish(
  path.join(ARTIFACTS, "report-v024a.json")
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
