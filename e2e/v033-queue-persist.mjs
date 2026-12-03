/**
 * V0.3.3-H 排队任务暂停 / 取消后的真实浏览器重启验收。
 *
 * Q0 占用两个点播槽后，第三个从未启动的任务保持 queued
 * Q1 暂停该排队任务，关闭浏览器并用同一 userDataDir 重新打开，
 *    任务仍为 paused，且不会因为空位释放而自动开始
 * Q2 在新的用户目录中取消一个从未启动的排队任务，重启后仍为 canceled，不自动开始
 * Q3 第三个 HLS 任务使用非默认 Variant URI 排队并暂停，关闭浏览器后继续，
 *    仍请求原来的 Variant，且 IndexedDB 中保留该 URI
 *
 * 运行：先 npm run build，再 npm run e2e:v033:queue-persist
 *
 * 重启方式与 v025d 相同：关闭浏览器 + 复用同一 userDataDir。
 * chrome.runtime.reload() 对命令行加载的未打包扩展不适用。
 */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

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
const ARTIFACTS = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-queue-persist-artifacts-")
);
const PORT = 8102;
const BASE = `http://localhost:${PORT}`;
const PAGE = "/e2e/v033-queue-persist-test.html";

const PLAYLIST = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:5.0,",
  "v1.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

function tsSegment() {
  const body = Buffer.alloc(512);
  body[0] = 0x47;
  body.write("queued-persist".padEnd(body.length - 1, "."), 1, "utf8");
  return body;
}

function hangHandler(_req, res) {
  setTimeout(() => {
    res.writeHead(200, { "content-type": "video/mp2t" });
    res.end(tsSegment());
  }, 5 * 60 * 1000);
}

function playlistRoute() {
  return {
    status: 200,
    headers: { "content-type": "application/vnd.apple.mpegurl" },
    body: PLAYLIST,
  };
}

function prefixRoutes(prefix) {
  return {
    [`${prefix}/index.m3u8`]: playlistRoute(),
    [`${prefix}/v1.ts`]: { handler: hangHandler },
  };
}

const variantHits = { master: 0, high: 0, low: 0 };

const VARIANT_MASTER = [
  "#EXTM3U",
  "#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720",
  "high.m3u8",
  "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360",
  "low.m3u8",
  "",
].join("\n");

function countedPlaylist(key, body) {
  return {
    handler(req, res) {
      variantHits[key] += 1;
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end(body);
    },
  };
}

const variantPrefix = "/e2e/queue-persist/target-variant";
const lowVariantUri = `${BASE}${variantPrefix}/low.m3u8`;

const routes = {
  ...prefixRoutes("/e2e/queue-persist/blocker-a"),
  ...prefixRoutes("/e2e/queue-persist/blocker-b"),
  ...prefixRoutes("/e2e/queue-persist/target-pause"),
  ...prefixRoutes("/e2e/queue-persist/target-cancel"),
  ...prefixRoutes("/e2e/queue-persist/blocker-variant-a"),
  ...prefixRoutes("/e2e/queue-persist/blocker-variant-b"),
  [`${variantPrefix}/master.m3u8`]: countedPlaylist("master", VARIANT_MASTER),
  [`${variantPrefix}/high.m3u8`]: countedPlaylist("high", PLAYLIST),
  [`${variantPrefix}/low.m3u8`]: countedPlaylist("low", PLAYLIST),
  [`${variantPrefix}/v1.ts`]: { handler: hangHandler },
};

const { check, finish } = createChecker();

async function activeTabId(popup) {
  return popup.evaluate(async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0]?.id ?? null;
  });
}

async function startHls(popup, tabId, url, variantUri = null) {
  return popup.evaluate(
    async ({ tabId: id, url: source, variantUri: variant }) =>
      chrome.runtime.sendMessage({
        type: "START_HLS_DOWNLOAD",
        tabId: id,
        url: source,
        variantUri: variant,
      }),
    { tabId, url, variantUri }
  );
}

async function controlHls(popup, type, taskId, tabId) {
  const withTab = await popup.evaluate(
    async ({ type: msg, taskId: id, tabId: tab }) =>
      chrome.runtime.sendMessage({ type: msg, taskId: id, tabId: tab }),
    { type, taskId, tabId }
  );
  if (withTab?.ok === true) return withTab;
  if (!String(withTab?.error ?? "").includes("任务不存在")) return withTab;
  return popup.evaluate(
    async ({ type: msg, taskId: id }) =>
      chrome.runtime.sendMessage({ type: msg, taskId: id }),
    { type, taskId }
  );
}

async function listAll(popup) {
  return popup.evaluate(async () => {
    const res = await chrome.runtime.sendMessage({
      type: "GET_ALL_UNIFIED_TASKS",
    });
    return res?.tasks ?? [];
  });
}

function findByUrl(tasks, frag) {
  return tasks.find((item) =>
    String(item.task?.sourceUrl ?? "").includes(frag)
  );
}

async function waitForStatus(popup, frag, status, timeout = 20000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeout) {
    const tasks = await listAll(popup);
    last = findByUrl(tasks, frag) ?? null;
    if (last?.task?.status === status) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return last;
}

async function waitUntilDownloading(popup, frag, timeout = 30000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeout) {
    const tasks = await listAll(popup);
    last = findByUrl(tasks, frag) ?? null;
    if (last?.task?.status === "downloading") return last;
    if (last?.task?.status === "failed" || last?.task?.status === "canceled") {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return last;
}

async function occupySlotsAndQueue(popup, testPage, targetFrag) {
  await refreshFrom(popup, testPage);
  const tabId = await activeTabId(popup);
  if (!tabId) throw new Error("missing tabId");

  const a = await startHls(
    popup,
    tabId,
    `${BASE}/e2e/queue-persist/blocker-a/index.m3u8`
  );
  const b = await startHls(
    popup,
    tabId,
    `${BASE}/e2e/queue-persist/blocker-b/index.m3u8`
  );
  const aRun = await waitUntilDownloading(popup, "blocker-a");
  const bRun = await waitUntilDownloading(popup, "blocker-b");
  if (aRun?.task?.status !== "downloading" || bRun?.task?.status !== "downloading") {
    return { tabId, a, b, aRun, bRun, target: null, queued: null };
  }
  const target = await startHls(
    popup,
    tabId,
    `${BASE}/e2e/queue-persist/${targetFrag}/index.m3u8`
  );
  const queued = await waitForStatus(popup, targetFrag, "queued", 20000);
  return { tabId, a, b, aRun, bRun, target, queued };
}

async function readHlsTaskFromIdb(session, taskId) {
  const workers = session.context.serviceWorkers();
  const worker = workers[workers.length - 1];
  if (!worker) throw new Error("missing service worker");
  return worker.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("video-downloader-hls");
      req.onerror = () => reject(req.error ?? new Error("idb open failed"));
      req.onsuccess = () => resolve(req.result);
    });
    try {
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction("tasks", "readonly");
        const get = tx.objectStore("tasks").get(id);
        get.onerror = () => reject(get.error ?? new Error("idb get failed"));
        get.onsuccess = () => resolve(get.result ?? null);
      });
      return record;
    } finally {
      db.close();
    }
  }, taskId);
}

async function relaunch(userDataDir) {
  await new Promise((resolve) => setTimeout(resolve, 800));
  return launchExtension({
    dist: DIST,
    browsersPath: path.join(ROOT, ".pw-browsers"),
    userDataDir,
  });
}

const staticServer = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes,
});

async function runPauseCase() {
  const userDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "vd-e2e-queue-pause-")
  );
  let session;
  try {
    session = await launchExtension({
      dist: DIST,
      browsersPath: path.join(ROOT, ".pw-browsers"),
      userDataDir,
    });
    const testPage = await session.context.newPage();
    await testPage.goto(`${BASE}${PAGE}`, { waitUntil: "load" });
    let popup = await openPopup(session.context, session.extensionId);
    const setup = await occupySlotsAndQueue(popup, testPage, "target-pause");
    check(
      "Q0",
      "两个点播槽占用后，第三个任务保持 queued",
      setup.a?.ok === true &&
        setup.b?.ok === true &&
        setup.aRun?.task?.status === "downloading" &&
        setup.bRun?.task?.status === "downloading" &&
        setup.target?.ok === true &&
        setup.queued?.task?.status === "queued",
      JSON.stringify({
        a: setup.a,
        b: setup.b,
        aRun: setup.aRun?.task,
        bRun: setup.bRun?.task,
        target: setup.target,
        queued: setup.queued?.task,
      })
    );

    const listed = findByUrl(await listAll(popup), "target-pause");
    const taskId = listed?.task?.id ?? setup.queued?.task?.id ?? setup.target?.task?.id;
    const tabId = listed?.task?.tabId ?? setup.tabId;
    let paused = { ok: false, error: "not attempted" };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      paused = await controlHls(popup, "PAUSE_HLS_DOWNLOAD", taskId, tabId);
      if (paused?.ok === true) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const afterPause = await waitForStatus(popup, "target-pause", "paused", 10000);
    check(
      "Q1a",
      "暂停从未启动的排队任务后状态为 paused",
      paused?.ok === true &&
        afterPause?.task?.status === "paused" &&
        (afterPause?.task?.total ?? 0) === 0,
      JSON.stringify({ paused, tabId, taskId, afterPause: afterPause?.task })
    );

    await popup.close().catch(() => {});
    await testPage.close().catch(() => {});
    await session.context.close();
    session = await relaunch(userDataDir);

    const page2 = await session.context.newPage();
    await page2.goto(`${BASE}${PAGE}`, { waitUntil: "load" });
    popup = await openPopup(session.context, session.extensionId);
    await refreshFrom(popup, page2);
    const afterRestart = await waitForStatus(popup, "target-pause", "paused", 20000);
    check(
      "Q1b",
      "浏览器重启后暂停的排队任务仍为 paused，且不会自动开始",
      afterRestart?.task?.id === taskId &&
        afterRestart?.task?.status === "paused" &&
        (afterRestart?.task?.total ?? 0) === 0 &&
        afterRestart?.task?.status !== "downloading" &&
        afterRestart?.task?.status !== "queued",
      JSON.stringify({ taskId, afterRestart: afterRestart?.task })
    );
    await shoot(popup, path.join(ARTIFACTS, "v033-queue-persist-pause.png"));
  } finally {
    await session?.context.close().catch(() => {});
  }
}

async function runCancelCase() {
  const userDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "vd-e2e-queue-cancel-")
  );
  let session;
  try {
    session = await launchExtension({
      dist: DIST,
      browsersPath: path.join(ROOT, ".pw-browsers"),
      userDataDir,
    });
    const testPage = await session.context.newPage();
    await testPage.goto(`${BASE}${PAGE}`, { waitUntil: "load" });
    let popup = await openPopup(session.context, session.extensionId);
    const setup = await occupySlotsAndQueue(popup, testPage, "target-cancel");
    const listed = findByUrl(await listAll(popup), "target-cancel");
    const taskId = listed?.task?.id ?? setup.queued?.task?.id ?? setup.target?.task?.id;
    const tabId = listed?.task?.tabId ?? setup.tabId;
    let canceled = { ok: false, error: "not attempted" };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      canceled = await controlHls(popup, "CANCEL_HLS_DOWNLOAD", taskId, tabId);
      if (canceled?.ok === true) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const afterCancel = await waitForStatus(popup, "target-cancel", "canceled", 10000);
    check(
      "Q2a",
      "取消从未启动的排队任务后状态为 canceled",
      setup.queued?.task?.status === "queued" &&
        canceled?.ok === true &&
        afterCancel?.task?.status === "canceled",
      JSON.stringify({
        queued: setup.queued?.task,
        canceled,
        afterCancel: afterCancel?.task,
      })
    );

    await popup.close().catch(() => {});
    await testPage.close().catch(() => {});
    await session.context.close();
    session = await relaunch(userDataDir);

    const page2 = await session.context.newPage();
    await page2.goto(`${BASE}${PAGE}`, { waitUntil: "load" });
    popup = await openPopup(session.context, session.extensionId);
    await refreshFrom(popup, page2);
    const afterRestart = await waitForStatus(popup, "target-cancel", "canceled", 20000);
    check(
      "Q2b",
      "浏览器重启后取消的排队任务仍为 canceled，且不会自动开始",
      afterRestart?.task?.id === taskId &&
        afterRestart?.task?.status === "canceled" &&
        afterRestart?.task?.status !== "queued" &&
        afterRestart?.task?.status !== "downloading",
      JSON.stringify({ taskId, afterRestart: afterRestart?.task })
    );
    await shoot(popup, path.join(ARTIFACTS, "v033-queue-persist-cancel.png"));
  } finally {
    await session?.context.close().catch(() => {});
  }
}

async function runVariantRestartCase() {
  const userDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "vd-e2e-queue-variant-")
  );
  variantHits.master = 0;
  variantHits.high = 0;
  variantHits.low = 0;
  let session;
  try {
    session = await launchExtension({
      dist: DIST,
      browsersPath: path.join(ROOT, ".pw-browsers"),
      userDataDir,
    });
    const testPage = await session.context.newPage();
    await testPage.goto(`${BASE}${PAGE}`, { waitUntil: "load" });
    let popup = await openPopup(session.context, session.extensionId);
    await refreshFrom(popup, testPage);
    const tabId = await activeTabId(popup);
    if (!tabId) throw new Error("missing tabId");

    const a = await startHls(
      popup,
      tabId,
      `${BASE}/e2e/queue-persist/blocker-variant-a/index.m3u8`
    );
    const b = await startHls(
      popup,
      tabId,
      `${BASE}/e2e/queue-persist/blocker-variant-b/index.m3u8`
    );
    const aRun = await waitUntilDownloading(popup, "blocker-variant-a");
    const bRun = await waitUntilDownloading(popup, "blocker-variant-b");
    const target = await startHls(
      popup,
      tabId,
      `${BASE}${variantPrefix}/master.m3u8`,
      lowVariantUri
    );
    const queued = await waitForStatus(popup, "target-variant", "queued", 20000);
    check(
      "Q3a",
      "两个点播槽占用后，带非默认 Variant 的任务保持 queued",
      a?.ok === true &&
        b?.ok === true &&
        aRun?.task?.status === "downloading" &&
        bRun?.task?.status === "downloading" &&
        target?.ok === true &&
        queued?.task?.status === "queued",
      JSON.stringify({ a, b, aRun: aRun?.task, bRun: bRun?.task, target, queued: queued?.task, hits: { ...variantHits } })
    );

    const listed = findByUrl(await listAll(popup), "target-variant");
    const taskId = listed?.task?.id ?? queued?.task?.id ?? target?.task?.id;
    const pauseTabId = listed?.task?.tabId ?? tabId;
    let paused = { ok: false, error: "not attempted" };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      paused = await controlHls(popup, "PAUSE_HLS_DOWNLOAD", taskId, pauseTabId);
      if (paused?.ok === true) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const afterPause = await waitForStatus(popup, "target-variant", "paused", 10000);
    const storedBefore = await readHlsTaskFromIdb(session, taskId);
    check(
      "Q3b",
      "暂停后 IndexedDB 仍保存非默认 Variant URI",
      paused?.ok === true &&
        afterPause?.task?.status === "paused" &&
        (afterPause?.task?.total ?? 0) === 0 &&
        storedBefore?.variantUri === lowVariantUri,
      JSON.stringify({ paused, taskId, afterPause: afterPause?.task, storedBefore, hits: { ...variantHits } })
    );

    await popup.close().catch(() => {});
    await testPage.close().catch(() => {});
    await session.context.close();
    const hitsBeforeRestart = { ...variantHits };
    session = await relaunch(userDataDir);

    const page2 = await session.context.newPage();
    await page2.goto(`${BASE}${PAGE}`, { waitUntil: "load" });
    popup = await openPopup(session.context, session.extensionId);
    await refreshFrom(popup, page2);
    const afterRestart = await waitForStatus(popup, "target-variant", "paused", 20000);
    const storedAfter = await readHlsTaskFromIdb(session, taskId);
    check(
      "Q3c",
      "浏览器重启后任务仍暂停，IndexedDB 仍保存原 Variant URI",
      afterRestart?.task?.id === taskId &&
        afterRestart?.task?.status === "paused" &&
        (afterRestart?.task?.total ?? 0) === 0 &&
        storedAfter?.variantUri === lowVariantUri,
      JSON.stringify({ taskId, afterRestart: afterRestart?.task, storedAfter, hits: { ...variantHits } })
    );

    const resumeTabId = afterRestart?.task?.tabId ?? pauseTabId;
    const requestHits = { master: 0, high: 0, low: 0 };
    session.context.on("request", (req) => {
      const url = req.url();
      if (url.includes(`${variantPrefix}/master.m3u8`)) requestHits.master += 1;
      if (url.includes(`${variantPrefix}/high.m3u8`)) requestHits.high += 1;
      if (url.includes(`${variantPrefix}/low.m3u8`)) requestHits.low += 1;
    });

    // 重启后原先占用槽位的任务可能仍在下载或被重新入队，先停掉它们再继续目标任务。
    const beforeResume = await listAll(popup);
    for (const item of beforeResume) {
      const url = String(item.task?.sourceUrl ?? "");
      if (!url.includes("blocker-variant-")) continue;
      if (item.task?.status === "paused" || item.task?.status === "canceled") continue;
      await controlHls(
        popup,
        "PAUSE_HLS_DOWNLOAD",
        item.task?.id,
        item.task?.tabId ?? resumeTabId
      );
    }
    const blockersPaused = await Promise.all(
      ["blocker-variant-a", "blocker-variant-b"].map((frag) =>
        waitForStatus(popup, frag, "paused", 15000)
      )
    );

    let resumed = { ok: false, error: "not attempted" };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      resumed = await controlHls(popup, "RESUME_HLS_DOWNLOAD", taskId, resumeTabId);
      if (resumed?.ok === true) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    const startWait = Date.now();
    let started = afterRestart;
    while (Date.now() - startWait < 25000) {
      started = findByUrl(await listAll(popup), "target-variant") ?? started;
      if (variantHits.low > hitsBeforeRestart.low || requestHits.low > 0) break;
      if (started?.task?.status === "failed") break;
      if (
        started?.task?.status === "queued" &&
        Date.now() - startWait > 2000
      ) {
        // 可能仍被占槽，再尝试继续一次。
        await controlHls(popup, "RESUME_HLS_DOWNLOAD", taskId, resumeTabId);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    check(
      "Q3d",
      "重启后继续仍请求原来的非默认 Variant，而不是默认高清轨道",
      resumed?.ok === true &&
        (variantHits.low > hitsBeforeRestart.low || requestHits.low > 0) &&
        variantHits.high === hitsBeforeRestart.high &&
        requestHits.high === 0,
      JSON.stringify({
        resumed,
        started: started?.task,
        blockersPaused: blockersPaused.map((item) => item?.task),
        beforeResume: beforeResume.map((item) => ({
          url: item.task?.sourceUrl,
          status: item.task?.status,
          id: item.task?.id,
        })),
        hitsBeforeRestart,
        hits: { ...variantHits },
        requestHits,
      })
    );
    await shoot(popup, path.join(ARTIFACTS, "v033-queue-persist-variant.png"));
  } finally {
    await session?.context.close().catch(() => {});
  }
}

try {
  await runPauseCase();
  await runCancelCase();
  await runVariantRestartCase();
} catch (error) {
  check("QX", "脚本执行", false, String(error));
} finally {
  await closeServer(staticServer);
  const failed = finish();
  process.exit(failed ? 1 : 0);
}
