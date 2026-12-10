/**
 * V0.2.5-D2.1 端到端验收：浏览器重启后全局下载任务列表（D2.1-1）
 *
 * 覆盖任务书交付步骤：
 * 1. 下载任务完成后退出浏览器；
 * 2. 重新启动浏览器（复用同一 userDataDir，模拟彻底退出后重开）；
 * 3. 打开扩展 Popup；
 * 4. 在「下载任务（全部）」列表中找回此前的任务；
 * 5. 查看状态与已保存分片数量；
 * 6. 对已完成任务执行合并与导出。
 *
 * 与 v025d.mjs（D2-1~D2-5）的区别：本脚本专门验证 D2.1-A 新增的
 * 「全局下载任务列表」——它不依赖当前标签页 ID，浏览器重启后原 Tab ID 变化
 * 也能在 Popup 展示；并且用列表里的真实按钮触发合并 / 导出。
 *
 * 说明：
 * - 「是否重复下载」用静态服务器分片命中次数断言：恢复 / 合并 / 导出都不得让
 *   该计数增加。
 * - 浏览器重启后标签页 ID 会变化，重启前记录原 Tab ID，重启后断言全局列表里
 *   任务的 data-task-tab 仍等于原 Tab ID（来源信息保留），以此证明列表与当前
 *   标签页无关。
 *
 * 运行：
 *   node e2e/v025d21.mjs          # 默认：Playwright 自带的 Google Chrome for Testing
 *   node e2e/v025d21.mjs msedge   # 系统 Microsoft Edge
 *
 * 说明：自 Chrome 137 起，品牌版 Google Chrome 已移除 --load-extension，
 * 无法再用命令行加载未打包扩展；故 Chrome 侧统一使用 Playwright 自带的
 * 「Google Chrome for Testing」（同为 Google Chrome 二进制，保留自动化开关）。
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
const PORT = 8087;
const BASE = `http://localhost:${PORT}`;

const M3U8 = "application/vnd.apple.mpegurl";

// 默认 Playwright 自带的 Google Chrome for Testing；传入 msedge 切系统 Edge。
// 优先取命令行参数（node e2e/v025d21.mjs msedge），其次环境变量。
const CHANNEL =
  process.argv[2] || process.env.VD_BROWSER_CHANNEL || undefined;

// 截图按浏览器区分，避免 Chrome / Edge 两次运行互相覆盖
const SHOT_SUFFIX = CHANNEL ? `-${CHANNEL}` : "";

const DIR = "/hls-fixtures/v025d21";
const VIDEO_URL = `${DIR}/video.m3u8`;
const FRAG = "/v025d21/video.m3u8";
const TEST_PAGE = "/hls-network-test.html";
// 重启后使用的无媒体纯页面：新 UI 下同 URL 卡片重现会把任务绑定进卡片、
// 移出全局列表，故重启后不再打开夹具页，保证任务留在「其他下载任务」列表。
const BLANK_PAGE = "/v025d21-blank.html";

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- 素材（TS：2 个分片，合并产物 video.ts） ----------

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
  [BLANK_PAGE]: {
    headers: { "content-type": "text/html" },
    body: '<!doctype html><meta charset="utf-8"><title>blank</title>',
  },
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

const userDataDir = fs.mkdtempSync(
  path.join(process.env.TEMP ?? ".", "vd-e2e-d21-")
);

function launch() {
  return launchExtension({
    dist: DIST,
    browsersPath: path.join(ROOT, ".pw-browsers"),
    userDataDir,
    channel: CHANNEL,
  });
}

// ---------- 页面内自包含函数 ----------

/** 点击当前页面卡片区的下载按钮 */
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

/** 读取某卡片的分片下载状态（当前页面检测结果区） */
function readCard(frag) {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");
  return {
    present: !!el,
    status: el?.getAttribute("data-task-status") ?? null,
    text: (el?.textContent ?? "").trim(),
  };
}

/** 测试页所属的标签页 ID */
function activeTabIdFn(frag) {
  return chrome.tabs
    .query({})
    .then(
      (tabs) =>
        tabs.find((t) => (t.url ?? "").includes(frag))?.id ?? null
    );
}

/** 读取「下载任务（全部）」列表的 DOM 快照 */
function readGlobalListFn() {
  return [...document.querySelectorAll(".download-task")].map((el) => {
    const status = el.querySelector(".hls-download");
    return {
      id: el.getAttribute("data-task-id"),
      tab: Number(el.getAttribute("data-task-tab")),
      url: (el.querySelector(".download-task-url")?.textContent ?? "").trim(),
      status: status?.getAttribute("data-task-status") ?? null,
      mergeStatus: status?.getAttribute("data-merge-status") ?? null,
      exportStatus: status?.getAttribute("data-export-status") ?? null,
      exportFilename: status?.getAttribute("data-export-filename") ?? null,
      text: (status?.textContent ?? "").trim(),
    };
  });
}

/** 查询全部下载任务（不依赖当前 Tab） */
function allTasksFn() {
  return chrome.runtime
    .sendMessage({ type: "GET_ALL_DOWNLOAD_TASKS" })
    .then((res) =>
      (res?.tasks ?? []).map((t) => ({
        id: t.id,
        tabId: t.tabId,
        status: t.status,
        total: t.total,
        completed: t.completed,
        bytes: t.bytes,
        sourceUrl: t.sourceUrl,
        mergeStatus: t.merge?.status ?? null,
        exportStatus: t.export?.status ?? null,
        exportFilename: t.export?.filename ?? null,
      }))
    );
}

/** 轮询全局列表，直到任务出现且（可选）达到指定状态 */
function waitForGlobalFn({ taskId, status, timeout }) {
  const deadline = Date.now() + timeout;
  return (async function loop() {
    while (Date.now() < deadline) {
      const el = document.querySelector(
        `.download-task[data-task-id="${taskId}"] .hls-download`
      );
      if (el) {
        const cur = el.getAttribute("data-task-status");
        if (!status || cur === status) {
          return {
            id: taskId,
            status: cur,
            text: (el.textContent ?? "").trim(),
          };
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  })();
}

/** 轮询全局列表，直到任务的导出状态为 saved */
function waitForGlobalExportFn({ taskId, timeout }) {
  const deadline = Date.now() + timeout;
  return (async function loop() {
    while (Date.now() < deadline) {
      const el = document.querySelector(
        `.download-task[data-task-id="${taskId}"] .hls-download`
      );
      if (el && el.getAttribute("data-export-status") === "saved") {
        return {
          id: taskId,
          status: el.getAttribute("data-task-status"),
          mergeStatus: el.getAttribute("data-merge-status"),
          exportStatus: el.getAttribute("data-export-status"),
          exportFilename: el.getAttribute("data-export-filename"),
          text: (el.textContent ?? "").trim(),
        };
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  })();
}

/** 点击全局列表里某任务的合并按钮 */
function clickGlobalMergeFn(taskId) {
  const el = document.querySelector(
    `.download-task[data-task-id="${taskId}"] .hls-download-merge`
  );
  if (!(el instanceof HTMLButtonElement)) return "missing";
  if (el.disabled) return "disabled";
  el.click();
  return "clicked";
}

/** 全局列表是否与当前页检测结果分区隔离 */
function sectionLayoutFn() {
  return {
    hasGlobalSection: !!document.querySelector(".download-tasks"),
    globalCount: document.querySelectorAll(".download-task").length,
    // 全局任务不应渲染进「当前页面检测结果」的卡片列表里
    globalInsideVideoList:
      document.querySelector(".video-list .download-task") !== null,
    currentPageCards: document.querySelectorAll(".video-card").length,
  };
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

async function openTestPage(context) {
  const page = await context.newPage();
  await page.goto(`${BASE}${TEST_PAGE}`, { waitUntil: "load" });
  await page.evaluate((u) => fetch(u).catch(() => {}), `${BASE}${VIDEO_URL}`);
  await page.waitForTimeout(200);
  return page;
}

// ---------- 1. 首次下载到完成（基线） ----------
console.log("--- 阶段 1 首次下载 ---");

let session = await launch();
console.log("extension id:", session.extensionId, "\n");

let testPage = await openTestPage(session.context);
let popup = await openPopup(session.context, session.extensionId);

await refreshFrom(popup, testPage);

const cardShown = await waitForDownloadReady(popup, FRAG);
await popup.evaluate(clickDownload, FRAG);

const completed = await waitForState(popup, FRAG, "data-task-status", "completed");
const firstCard = await popup.evaluate(readCard, FRAG);

// 重启前记录任务所属的原 Tab ID（浏览器重启后会变化）
const tabIdBefore = await popup.evaluate(activeTabIdFn, TEST_PAGE);

check(
  "D2.1 基线",
  "首次下载完成后分片全部落库，卡片显示已完成",
  cardShown &&
    completed &&
    firstCard.status === "completed" &&
    firstCard.text.includes("2/2") &&
    segmentHits === 2,
  JSON.stringify({ cardShown, completed, firstCard, tabIdBefore, segmentHits })
);

await shoot(popup, path.join(ARTIFACTS, `v025d21-0-completed${SHOT_SUFFIX}.png`));

const hitsAfterDownload = segmentHits;

// ---------- 2. 浏览器彻底退出后重新打开 ----------
console.log("--- 阶段 2 浏览器重启 ---");

await popup.close().catch(() => {});
await testPage.close().catch(() => {});
await session.context.close();

await new Promise((resolve) => setTimeout(resolve, 800));

session = await launch();
console.log("extension id (restarted):", session.extensionId);

const page2 = await session.context.newPage();
await page2.goto(`${BASE}${BLANK_PAGE}`, { waitUntil: "load" });
const popup2 = await openPopup(session.context, session.extensionId);

// 刷新一次：纯页面无检测结果，任务未绑定卡片，验证全局列表分区隔离
await refreshFrom(popup2, page2);

// 后台全局任务查询（不依赖当前 Tab）
const allTasks = await popup2.evaluate(allTasksFn);
const restored = allTasks.find((t) => t.sourceUrl.includes(FRAG)) ?? null;

let globalTask = null;
let layout = null;
if (restored) {
  globalTask = await popup2.evaluate(waitForGlobalFn, {
    taskId: restored.id,
    status: "completed",
    timeout: 30000,
  });
  layout = await popup2.evaluate(sectionLayoutFn);
}

const newTabId = await popup2.evaluate(activeTabIdFn, BLANK_PAGE);
const globalList = await popup2.evaluate(readGlobalListFn);
const domTask = globalList.find((t) => t.id === restored?.id) ?? null;

// D2.2-C：Tab ID 变化是 D2.1-1 的前提，独立断言并显式报告环境限制，
// 避免「Tab ID 没变」时仍误以为验证了「不依赖 tabId」。
check(
  "D2.1-1 TabID",
  "浏览器重启后当前 Tab ID 必须与原 Tab ID 不同（否则无法证明全局列表不依赖 tabId）",
  newTabId !== tabIdBefore,
  JSON.stringify({
    tabIdBefore,
    newTabId,
    tabIdChanged: newTabId !== tabIdBefore,
    note:
      newTabId === tabIdBefore
        ? "环境未产生新的 Tab ID（部分浏览器会复用 tabId），本用例在该环境下无法独立验证"
        : "ok",
  })
);

check(
  "D2.1-1",
  "浏览器重启后原 Tab ID 改变，任务仍在「下载任务（全部）」列表显示（含状态、分片数与来源 tabId）",
  !!restored &&
    // 本次运行确实发生了 Tab ID 变化（与用例名一致，避免"没变也通过"）
    newTabId !== tabIdBefore &&
    !!globalTask &&
    globalTask.status === "completed" &&
    globalTask.text.includes("2/2") &&
    !!domTask &&
    domTask.tab === tabIdBefore &&
    domTask.status === "completed" &&
    domTask.url.includes(FRAG) &&
    restored.tabId === tabIdBefore &&
    !!layout &&
    layout.hasGlobalSection &&
    layout.globalCount >= 1 &&
    !layout.globalInsideVideoList &&
    segmentHits === hitsAfterDownload,
  JSON.stringify({
    restored,
    globalTask,
    domTask,
    layout,
    newTabId,
    tabIdBefore,
    tabIdChanged: newTabId !== tabIdBefore,
    segmentHits,
    hitsAfterDownload,
  })
);

await shoot(
  popup2,
  path.join(ARTIFACTS, `v025d21-1-global-restored${SHOT_SUFFIX}.png`)
);

// ---------- 3. 用全局列表里的真实按钮执行合并 + 导出 ----------
console.log("--- 阶段 3 全局列表上合并 + 导出（D2.1-1 步骤 6） ---");

const hitsBeforeMerge = segmentHits;

const mergeClick = await popup2.evaluate(clickGlobalMergeFn, restored?.id);

const globalMerged = await popup2.evaluate(waitForGlobalExportFn, {
  taskId: restored?.id,
  timeout: 30000,
});

const downloadItems = await popup2.evaluate(listDownloadsFn);

check(
  "D2.1-1 合并导出",
  "在全局任务列表上点击合并按钮后自动导出成功，且不重新下载分片",
  mergeClick === "clicked" &&
    !!globalMerged &&
    globalMerged.status === "completed" &&
    globalMerged.mergeStatus === "merged" &&
    globalMerged.exportStatus === "saved" &&
    globalMerged.exportFilename === "VideoDownloader/video.ts" &&
    downloadItems.length >= 1 &&
    segmentHits === hitsBeforeMerge,
  JSON.stringify({
    mergeClick,
    globalMerged,
    downloadItems,
    segmentHits,
    hitsBeforeMerge,
  })
);

await shoot(
  popup2,
  path.join(ARTIFACTS, `v025d21-2-global-merged-saved${SHOT_SUFFIX}.png`)
);

// ---------- 收尾 ----------
await popup2.evaluate(eraseAllDownloadsFn).catch(() => {});

await page2.close().catch(() => {});
await popup2.close().catch(() => {});
await session.context.close();

await closeServer(server);

const failed = finish(
  path.join(
    ARTIFACTS,
    `report-v025d21${CHANNEL ? `-${CHANNEL}` : ""}.json`
  )
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
