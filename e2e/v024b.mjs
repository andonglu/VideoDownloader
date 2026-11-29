/**
 * V0.2.4-B 端到端验收：媒体合并（M1–M6）
 *
 * 覆盖：
 * - M1/M2 TS 播放列表：下载完成后点击卡片「合并」，按序拼接为 TS
 * - M3/M4 fMP4 播放列表：初始化段 + 媒体分片合并为 MP4
 * - M5    分片被破坏（从 IndexedDB 删除一片）后合并失败，不产出残缺文件
 * - M6    另一任务的合并结果不受影响
 *
 * 说明：
 * - 合并由 Offscreen 执行，卡片只展示分片数 / 格式 / 大小摘要，
 *   因此这里验证的是「合并链路与产物摘要」；分片拼接顺序由
 *   hlsMerger.test.ts 的单元测试覆盖（含乱序写入、初始化段置顶）。
 * - 验收在扩展页（Popup）上下文中读取 IndexedDB，与 Offscreen 同源。
 *
 * 运行：node e2e/v024b.mjs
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
const PORT = 8082;
const BASE = `http://localhost:${PORT}`;

const M3U8 = "application/vnd.apple.mpegurl";

const DIR = "/hls-fixtures/v024b";
const TS_URL = `${DIR}/ts.m3u8`;
const FMP4_URL = `${DIR}/fmp4.m3u8`;

const SEG_SIZE = 1024;
const TS_SEGMENTS = 3;
const FMP4_SEGMENTS = 2;
const INIT_SEGMENTS = 1;

const TS_TOTAL = TS_SEGMENTS * SEG_SIZE;
const FMP4_TOTAL = (FMP4_SEGMENTS + INIT_SEGMENTS) * SEG_SIZE;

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

const segmentRoute = (name) => ({
  headers: { "content-type": "video/mp2t" },
  body: name.padEnd(SEG_SIZE, "."),
});

const routes = {
  [TS_URL]: { headers: { "content-type": M3U8 }, body: tsPlaylist },
  [FMP4_URL]: {
    headers: { "content-type": M3U8 },
    body: fmp4Playlist,
  },

  [`${DIR}/t1.ts`]: segmentRoute("t1"),
  [`${DIR}/t2.ts`]: segmentRoute("t2"),
  [`${DIR}/t3.ts`]: segmentRoute("t3"),

  [`${DIR}/init.mp4`]: segmentRoute("init"),
  [`${DIR}/m1.m4s`]: segmentRoute("m1"),
  [`${DIR}/m2.m4s`]: segmentRoute("m2"),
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

function clickMerge(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".hls-download-merge");

  if (!(btn instanceof HTMLButtonElement)) return "missing";

  btn.click();

  return "clicked";
}

function readMerge(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");

  return {
    present: !!el,
    status: el?.getAttribute("data-task-status") ?? null,
    mergeStatus: el?.getAttribute("data-merge-status") ?? null,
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

/** 从 IndexedDB 删除某个媒体分片，用于制造「分片不完整」 */
async function deleteMediaSegment({ taskId, index }) {
  const DB_NAME = "video-downloader-hls";

  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  await new Promise((resolve, reject) => {
    const tx = db.transaction("segments", "readwrite");
    tx.objectStore("segments").delete([taskId, "media", index]);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

  db.close();

  return "deleted";
}

async function waitForTaskStatus(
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

async function waitForMergeStatus(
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
          `.hls-download[data-merge-status="${s}"]`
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
console.log("--- 媒体合并 ---");

for (const url of [TS_URL, FMP4_URL]) {
  await testPage.evaluate(
    (u) => fetch(u).catch(() => {}),
    `${BASE}${url}`
  );
  await testPage.waitForTimeout(200);
}

await refreshFrom(popup, testPage);

const okTs = await waitForCard(
  popup,
  "/v024b/ts.m3u8",
  "媒体播放列表"
);
const okFmp4 = await waitForCard(
  popup,
  "/v024b/fmp4.m3u8",
  "媒体播放列表"
);

check(
  "M0",
  "测试页加载并展示 TS / fMP4 卡片",
  okTs && okFmp4,
  JSON.stringify({ okTs, okFmp4 })
);

check(
  "M0b",
  "首次运行前存储为空",
  (await popup.evaluate(readStored)).tasks.length === 0,
  ""
);

// ---------- M1/M2：TS 下载 → 合并 ----------
const clickTs = await popup.evaluate(
  clickDownload,
  "/v024b/ts.m3u8"
);
const tsDone = await waitForTaskStatus(
  popup,
  "/v024b/ts.m3u8",
  "completed",
  `分片下载完成（${TS_SEGMENTS}/${TS_SEGMENTS}`
);

const mergeTsClick = await popup.evaluate(
  clickMerge,
  "/v024b/ts.m3u8"
);
const tsMerged = await waitForMergeStatus(
  popup,
  "/v024b/ts.m3u8",
  "merged",
  `已合并（${TS_SEGMENTS} 个分片`
);

const afterTs = await popup.evaluate(readStored);
const tsTask = afterTs.tasks.find(
  (task) => task.format === "ts"
);
const tsStored = afterTs.segments.filter(
  (item) => item.taskId === tsTask?.taskId
);
const tsExpectedBytes = tsStored.reduce(
  (sum, item) => sum + item.size,
  0
);
const tsCard = await popup.evaluate(
  readMerge,
  "/v024b/ts.m3u8"
);

check(
  "M1",
  "TS 播放列表分片下载完成并出现「合并」按钮",
  clickTs === "clicked" && tsDone,
  JSON.stringify({ clickTs, tsDone })
);

check(
  "M2",
  "TS 合并为 MPEG-TS，摘要分片数与字节数正确",
  mergeTsClick === "clicked" &&
    tsMerged &&
    tsCard.mergeStatus === "merged" &&
    tsCard.text.includes(`已合并（${TS_SEGMENTS} 个分片`) &&
    tsCard.text.includes("· TS") &&
    tsTask?.totalSegments === TS_SEGMENTS &&
    tsStored.length === TS_SEGMENTS &&
    tsExpectedBytes === TS_TOTAL,
  JSON.stringify({
    mergeTsClick,
    tsMerged,
    tsCard,
    tsTask,
    tsStoredCount: tsStored.length,
    tsExpectedBytes,
  })
);

await shoot(popup, path.join(ARTIFACTS, "v024b-m2-ts.png"));

// ---------- M3/M4：fMP4 下载 → 合并 ----------
const clickFmp4 = await popup.evaluate(
  clickDownload,
  "/v024b/fmp4.m3u8"
);
const fmp4Done = await waitForTaskStatus(
  popup,
  "/v024b/fmp4.m3u8",
  "completed",
  `分片下载完成（${FMP4_SEGMENTS}/${FMP4_SEGMENTS}`
);

const mergeFmp4Click = await popup.evaluate(
  clickMerge,
  "/v024b/fmp4.m3u8"
);
const fmp4Merged = await waitForMergeStatus(
  popup,
  "/v024b/fmp4.m3u8",
  "merged",
  `已合并（${FMP4_SEGMENTS} 个分片`
);

const afterFmp4 = await popup.evaluate(readStored);
const fmp4Task = afterFmp4.tasks.find(
  (task) => task.format === "fmp4"
);
const fmp4Stored = afterFmp4.segments.filter(
  (item) => item.taskId === fmp4Task?.taskId
);
const fmp4Init = fmp4Stored.filter(
  (item) => item.type === "init"
);
const fmp4ExpectedBytes = fmp4Stored.reduce(
  (sum, item) => sum + item.size,
  0
);
const fmp4Card = await popup.evaluate(
  readMerge,
  "/v024b/fmp4.m3u8"
);

check(
  "M3",
  "fMP4 播放列表分片下载完成",
  clickFmp4 === "clicked" && fmp4Done,
  JSON.stringify({ clickFmp4, fmp4Done })
);

check(
  "M4",
  "fMP4 合并为 MP4（含初始化段），摘要正确",
  mergeFmp4Click === "clicked" &&
    fmp4Merged &&
    fmp4Card.mergeStatus === "merged" &&
    fmp4Card.text.includes(
      `已合并（${FMP4_SEGMENTS} 个分片`
    ) &&
    fmp4Card.text.includes("· MP4") &&
    fmp4Init.length === INIT_SEGMENTS &&
    fmp4Stored.length ===
      FMP4_SEGMENTS + INIT_SEGMENTS &&
    fmp4ExpectedBytes === FMP4_TOTAL,
  JSON.stringify({
    mergeFmp4Click,
    fmp4Merged,
    fmp4Card,
    fmp4Init,
    fmp4ExpectedBytes,
  })
);

await shoot(popup, path.join(ARTIFACTS, "v024b-m4-fmp4.png"));

// ---------- M5：分片不完整 → 合并失败 ----------
const tsTaskId = tsTask?.taskId ?? null;

const deleted = await popup.evaluate(deleteMediaSegment, {
  taskId: tsTaskId ?? "",
  index: 1,
});

const reMergeClick = await popup.evaluate(
  clickMerge,
  "/v024b/ts.m3u8"
);
const tsMergeFailed = await waitForMergeStatus(
  popup,
  "/v024b/ts.m3u8",
  "failed",
  "合并失败：分片不完整"
);
const failedCard = await popup.evaluate(
  readMerge,
  "/v024b/ts.m3u8"
);

check(
  "M5",
  "分片被破坏后合并失败并给出明确原因",
  deleted === "deleted" &&
    !!tsTaskId &&
    reMergeClick === "clicked" &&
    tsMergeFailed &&
    failedCard.mergeStatus === "failed" &&
    failedCard.text.includes("合并失败：分片不完整"),
  JSON.stringify({
    deleted,
    reMergeClick,
    tsMergeFailed,
    failedCard,
  })
);

// ---------- M6：其他任务的合并结果不受影响 ----------
const fmp4Still = await popup.evaluate(
  readMerge,
  "/v024b/fmp4.m3u8"
);

check(
  "M6",
  "破坏一个任务的分片不影响另一任务的合并结果",
  fmp4Still.mergeStatus === "merged" &&
    fmp4Still.text.includes("· MP4"),
  JSON.stringify({ fmp4Still })
);

await shoot(popup, path.join(ARTIFACTS, "v024b-m5-integrity.png"));

await context.close();
await closeServer(server);

const failed = finish(
  path.join(ARTIFACTS, "report-v024b.json")
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
