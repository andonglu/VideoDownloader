/**
 * V0.2.5-D2 端到端验收：跨运行环境任务恢复（D2-1 – D2-5）
 *
 * 覆盖：
 * - D2-1 Offscreen Document 重建后，从 IndexedDB 分片恢复任务，已持久化分片不重复下载；
 * - D2-2 Service Worker 重启后，任务列表由 IndexedDB 重新填充（浏览器重启会同时
 *   重建 Service Worker 与 Offscreen Document，是这两个场景最强的一次性验证）；
 * - D2-3 浏览器彻底退出后用同一用户目录重新打开，任务仍然存在；
 * - D2-4 已合并 / 已导出的任务在恢复后不会重复自动导出；
 * - D2-5 已完成任务可以直接合并，合并只读 IndexedDB、不重新下载分片。
 *
 * 说明：
 * - 「是否重复下载」用静态服务器的分片命中次数断言：恢复 / 合并 / 导出都不得让
 *   该计数增加。
 * - 这里用「关闭浏览器 + 复用同一 userDataDir 重新打开」制造跨运行环境恢复：
 *   它会重建 Service Worker 与 Offscreen Document，且 IndexedDB 按扩展 ID 保存
 *   在该用户目录下，因此任务会保留。
 *   （chrome.runtime.reload() 对命令行加载的未打包扩展会把扩展置为不可用，不适用。）
 * - 浏览器重启后标签页 ID 会变化，而 Popup 只展示「当前标签页」的任务，因此恢复后
 *   改为直接向 Background 查询（携带重启前的 tabId）；合并 / 导出也直接用控制消息
 *   触发（与 Popup 按钮发送的消息完全一致）。
 * - 所有注入到页面的函数都写在 page.evaluate 的内联参数里，保持自包含，
 *   避免引用 Node 作用域导致序列化失败。
 *
 * 运行：node e2e/v025d.mjs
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
const PORT = 8086;
const BASE = `http://localhost:${PORT}`;

const M3U8 = "application/vnd.apple.mpegurl";

// 默认用 Playwright 自带 Chromium；VD_BROWSER_CHANNEL=msedge 可切到系统 Edge
// （交付要求分别在 Chrome 与 Edge 上验证浏览器重启后的任务恢复）。
const CHANNEL = process.env.VD_BROWSER_CHANNEL || undefined;

const DIR = "/hls-fixtures/v025d";
const VIDEO_URL = `${DIR}/video.m3u8`;
const FRAG = "/v025d/video.m3u8";
const TEST_PAGE = "/hls-network-test.html";

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- 素材 ----------

/** TS 分片：首字节必须是同步字节 0x47 */
function tsSegment(tag) {
  const body = Buffer.alloc(512);
  body[0] = 0x47;
  body.write(tag.padEnd(body.length - 1, "."), 1, "utf8");
  return body;
}

const v1 = tsSegment("v1");
const v2 = tsSegment("v2");

const videoPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:5.0,",
  "v1.ts",
  "#EXTINF:5.0,",
  "v2.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

// 分片命中计数：用于断言恢复 / 合并 / 导出不重新下载
let segmentHits = 0;

function segmentRoute(buffer) {
  return {
    handler: (req, res) => {
      segmentHits += 1;
      res.writeHead(200, { "content-type": "video/mp2t" });
      res.end(buffer);
    },
  };
}

const routes = {
  [VIDEO_URL]: {
    headers: { "content-type": M3U8 },
    body: videoPlaylist,
  },
  [`${DIR}/v1.ts`]: segmentRoute(v1),
  [`${DIR}/v2.ts`]: segmentRoute(v2),
};

const { check, finish } = createChecker();

const server = await startStaticServer({ root: ROOT, port: PORT, routes });

console.log(`static server: ${BASE}\n`);

// 复用同一 userDataDir 模拟「浏览器彻底退出后重新打开」
const userDataDir = fs.mkdtempSync(
  path.join(process.env.TEMP ?? ".", "vd-e2e-d2-")
);

function launch() {
  return launchExtension({
    dist: DIST,
    browsersPath: path.join(ROOT, ".pw-browsers"),
    userDataDir,
    channel: CHANNEL,
  });
}

let session = await launch();
console.log("extension id:", session.extensionId, "\n");

// ---------- 页面内自包含函数 ----------

/** 点击某卡片的下载按钮 */
function clickDownload(frag) {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".download-btn");
  if (!(btn instanceof HTMLButtonElement)) return "missing";
  if (btn.disabled) return "disabled";
  btn.click();
  return "clicked";
}

/** 读取某卡片的分片下载状态 */
function readCard(frag) {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");

  return {
    present: !!el,
    status: el?.getAttribute("data-task-status") ?? null,
    mergeStatus: el?.getAttribute("data-merge-status") ?? null,
    exportStatus: el?.getAttribute("data-export-status") ?? null,
    exportFilename: el?.getAttribute("data-export-filename") ?? null,
    text: (el?.textContent ?? "").trim(),
  };
}

/** 测试页所属的标签页 ID */
function activeTabIdFn() {
  return chrome.tabs
    .query({})
    .then(
      (tabs) =>
        tabs.find((t) => (t.url ?? "").includes("/hls-network-test.html"))
          ?.id ?? null
    );
}

/** 查询某标签页下、来源匹配 frag 的任务（轮询到出现为止） */
function waitForTaskFn({ tabId, frag, timeout }) {
  const deadline = Date.now() + timeout;
  const pick = (t) => ({
    id: t.id,
    tabId: t.tabId,
    status: t.status,
    total: t.total,
    completed: t.completed,
    bytes: t.bytes,
    mergeStatus: t.merge?.status ?? null,
    exportStatus: t.export?.status ?? null,
    exportFilename: t.export?.filename ?? null,
  });

  return (async function loop() {
    while (Date.now() < deadline) {
      const res = await chrome.runtime.sendMessage({
        type: "GET_DOWNLOAD_TASKS",
        tabId,
      });
      const tasks = (res?.tasks ?? []).filter((t) =>
        t.sourceUrl.includes(frag)
      );
      if (tasks.length > 0) return pick(tasks[0]);
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  })();
}

/** 轮询到任务的导出状态为 saved */
function waitForExportFn({ tabId, frag, timeout }) {
  const deadline = Date.now() + timeout;
  const pick = (t) => ({
    id: t.id,
    status: t.status,
    completed: t.completed,
    mergeStatus: t.merge?.status ?? null,
    exportStatus: t.export?.status ?? null,
    exportFilename: t.export?.filename ?? null,
  });

  return (async function loop() {
    while (Date.now() < deadline) {
      const res = await chrome.runtime.sendMessage({
        type: "GET_DOWNLOAD_TASKS",
        tabId,
      });
      const task = (res?.tasks ?? []).find((t) => t.sourceUrl.includes(frag));
      if (task && task.export?.status === "saved") return pick(task);
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  })();
}

/** 无条件列出某标签页下的全部任务（诊断用） */
function dumpTasksFn(tabId) {
  return chrome.runtime
    .sendMessage({ type: "GET_DOWNLOAD_TASKS", tabId })
    .then((res) =>
      (res?.tasks ?? []).map((t) => ({
        id: t.id,
        tabId: t.tabId,
        status: t.status,
        sourceUrl: t.sourceUrl,
      }))
    );
}

/** 触发合并 / 导出控制消息 */
function controlFn({ taskId, tabId, action }) {
  return chrome.runtime.sendMessage({
    type: action === "merge" ? "MERGE_HLS_DOWNLOAD" : "EXPORT_HLS_DOWNLOAD",
    taskId,
    tabId,
  });
}

/** 直接读取扩展源的 IndexedDB 任务表（诊断用） */
function dumpDbFn() {
  return new Promise((resolve) => {
    const req = indexedDB.open("video-downloader-hls");
    req.onerror = () => resolve("open-error");
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("tasks", "readonly");
      const all = tx.objectStore("tasks").getAll();
      all.onerror = () => resolve("getall-error");
      all.onsuccess = () =>
        resolve(
          all.result.map((t) => ({
            taskId: t.taskId,
            tabId: t.tabId,
            status: t.status,
          }))
        );
    };
  });
}

function listDownloadsFn() {
  return chrome.downloads
    .search({ orderBy: ["-startTime"] })
    .then((items) => items.map((i) => ({ id: i.id, filename: i.filename })));
}

function eraseAllDownloadsFn() {
  return chrome.downloads
    .search({})
    .then((items) =>
      Promise.all(items.map((i) => chrome.downloads.erase({ id: i.id }))).then(
        () => items.length
      )
    );
}

// ---------- Node 侧等待工具 ----------

async function waitForState(popup, frag, attribute, value, timeout = 30000) {
  try {
    await popup.waitForFunction(
      ({ f, a, v }) => {
        const card = [...document.querySelectorAll(".video-card")].find((c) =>
          c.querySelector(".video-url")?.textContent?.includes(f)
        );
        return !!card?.querySelector(`.hls-download[${a}="${v}"]`);
      },
      { f: frag, a: attribute, v: value },
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function waitForDownloadReady(popup, frag, timeout = 20000) {
  try {
    await popup.waitForFunction(
      (f) => {
        const card = [...document.querySelectorAll(".video-card")].find((c) =>
          c.querySelector(".video-url")?.textContent?.includes(f)
        );
        const btn = card?.querySelector(".download-btn");
        return btn instanceof HTMLButtonElement && !btn.disabled;
      },
      frag,
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

/** 打开测试页并触发一次 M3U8 探测 */
async function openTestPage(context) {
  const page = await context.newPage();
  await page.goto(`${BASE}${TEST_PAGE}`, { waitUntil: "load" });
  await page.evaluate((u) => fetch(u).catch(() => {}), `${BASE}${VIDEO_URL}`);
  await page.waitForTimeout(200);
  return page;
}

// ---------- 1. 首次下载到完成（基线） ----------
console.log("--- 阶段 1 首次下载 ---");

let testPage = await openTestPage(session.context);
let popup = await openPopup(session.context, session.extensionId);

await refreshFrom(popup, testPage);

const cardShown = await waitForDownloadReady(popup, FRAG);

await popup.evaluate(clickDownload, FRAG);

const completed = await waitForState(popup, FRAG, "data-task-status", "completed");
const firstCard = await popup.evaluate(readCard, FRAG);

// 记录重启前该任务所属的 tabId（浏览器重启后标签页 ID 会变）
const tabIdBefore = await popup.evaluate(activeTabIdFn);

check(
  "基线",
  "首次下载完成后分片全部落库，卡片显示已完成",
  cardShown &&
    completed &&
    firstCard.status === "completed" &&
    firstCard.text.includes("2/2") &&
    segmentHits === 2,
  JSON.stringify({ cardShown, completed, firstCard, segmentHits })
);

await shoot(popup, path.join(ARTIFACTS, "v025d-0-completed.png"));

const hitsAfterDownload = segmentHits;

// ---------- 2. 浏览器彻底退出后重新打开 → 任务恢复 ----------
console.log("--- 阶段 2 浏览器重启后恢复（D2-1 / D2-2 / D2-3） ---");

await popup.close().catch(() => {});
await testPage.close().catch(() => {});
await session.context.close();

await new Promise((resolve) => setTimeout(resolve, 800));

session = await launch();
console.log("extension id (restarted):", session.extensionId);

const page2 = await openTestPage(session.context);
const popup2 = await openPopup(session.context, session.extensionId);

const restored = await popup2.evaluate(waitForTaskFn, {
  tabId: tabIdBefore,
  frag: FRAG,
  timeout: 30000,
});

// 诊断：列出该标签页下的全部任务
const dumped = await popup2.evaluate(dumpTasksFn, tabIdBefore);

// 若重启后标签页 ID 恰好与重启前一致，Popup 也应能直接展示该任务
const newTabId = await popup2.evaluate(activeTabIdFn);
let popupSawTask = false;
if (newTabId === tabIdBefore) {
  await refreshFrom(popup2, page2);
  popupSawTask = await waitForState(
    popup2,
    FRAG,
    "data-task-status",
    "completed",
    8000
  );
}

check(
  "D2-1 / D2-2 / D2-3",
  "浏览器（Service Worker + Offscreen）重启后任务仍可读取，已完成状态保留且不重新下载分片",
  !!restored &&
    restored.status === "completed" &&
    restored.total === 2 &&
    restored.completed === 2 &&
    restored.bytes > 0 &&
    segmentHits === hitsAfterDownload,
  JSON.stringify({
    restored,
    dumped,
    newTabId,
    tabIdBefore,
    popupSawTask,
    segmentHits,
    hitsAfterDownload,
  })
);

await shoot(popup2, path.join(ARTIFACTS, "v025d-1-restored.png"));

// ---------- 3. 恢复后直接合并 + 导出（只读 IndexedDB，不重新下载） ----------
console.log("--- 阶段 3 恢复后合并导出（D2-1 / D2-5） ---");

const hitsBeforeMerge = segmentHits;

// 诊断：合并前分别看内存快照与 IndexedDB
const beforeMergeDump = await popup2.evaluate(dumpTasksFn, tabIdBefore);
const dbDump = await popup2.evaluate(dumpDbFn);

// Background 的合并入口要求任务已在内存快照中；上面查询时已触发 hydrate
const mergeResponse = await popup2.evaluate(controlFn, {
  taskId: restored?.id,
  tabId: tabIdBefore,
  action: "merge",
});

const mergedTask = await popup2.evaluate(waitForExportFn, {
  tabId: tabIdBefore,
  frag: FRAG,
  timeout: 30000,
});

const downloadItems = await popup2.evaluate(listDownloadsFn);

check(
  "D2-5",
  "已完成任务恢复后直接合并 + 导出，合并只读 IndexedDB、不重新下载分片",
  mergeResponse?.ok === true &&
    !!mergedTask &&
    mergedTask.mergeStatus === "merged" &&
    mergedTask.exportStatus === "saved" &&
    mergedTask.exportFilename === "VideoDownloader/video.ts" &&
    segmentHits === hitsBeforeMerge,
  JSON.stringify({
    mergeResponse,
    mergedTask,
    downloadItems,
    beforeMergeDump,
    dbDump,
    segmentHits,
    hitsBeforeMerge,
  })
);

await shoot(popup2, path.join(ARTIFACTS, "v025d-2-merged-saved.png"));

// 清空下载历史，便于稍后断言「不会重复自动导出」
const erased = await popup2.evaluate(eraseAllDownloadsFn);

// ---------- 4. 再次彻底重启 → 状态保留且不重复自动导出 ----------
console.log("--- 阶段 4 二次重启后状态保留（D2-4） ---");

const hitsBeforeRestart2 = segmentHits;

await popup2.close().catch(() => {});
await page2.close().catch(() => {});
await session.context.close();

await new Promise((resolve) => setTimeout(resolve, 800));

session = await launch();
const page3 = await openTestPage(session.context);
const popup3 = await openPopup(session.context, session.extensionId);

const finalTask = await popup3.evaluate(waitForTaskFn, {
  tabId: tabIdBefore,
  frag: FRAG,
  timeout: 30000,
});

// 给足时间让任何（错误的）自动导出有机会发生
await popup3.waitForTimeout(1500);

const downloadsAfterRestart = await popup3.evaluate(listDownloadsFn);

check(
  "D2-4",
  "二次重启后任务、合并、导出状态保留；分片未被重新下载，也没有重复自动导出",
  !!finalTask &&
    finalTask.status === "completed" &&
    finalTask.completed === 2 &&
    finalTask.mergeStatus === "merged" &&
    finalTask.exportStatus === "saved" &&
    segmentHits === hitsBeforeRestart2 &&
    downloadsAfterRestart.length === 0,
  JSON.stringify({
    finalTask,
    erased,
    downloadsAfterRestart,
    segmentHits,
    hitsBeforeRestart2,
  })
);

await shoot(popup3, path.join(ARTIFACTS, "v025d-3-restart2.png"));

// ---------- 收尾 ----------
await page3.close().catch(() => {});
await popup3.close().catch(() => {});
await session.context.close();

await closeServer(server);

const failed = finish(
  path.join(ARTIFACTS, `report-v025d${CHANNEL ? `-${CHANNEL}` : ""}.json`)
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
