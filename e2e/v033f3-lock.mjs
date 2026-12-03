/**
 * V0.3.3-F3 删除与合并/导出互斥的真实浏览器验收（独立脚本，不改
 * v032f / v032g / live-verify / v033e-delete）。
 *
 * L0 下载 s1-ts 并合并自动导出
 * L1 chrome.downloads 钩子必须安装成功，否则后续并发结果无效
 * L2 合并/自动导出过程中删除必须被拒绝，任务与产物仍在，删除响应不能挂起
 * L3 重新导出过程中删除必须被拒绝，且不会丢掉任务
 *
 * 运行：先 npm run build，再 node e2e/v033f3-lock.mjs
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
  path.join(os.tmpdir(), "vd-e2e-f3-artifacts-")
);
const PORT = 8098;
const BASE = `http://localhost:${PORT}`;
const PAGE = "/e2e/v033f2-export-test.html";
const FRAG = "s1-ts/index.m3u8";
const DOWNLOAD_DELAY_MS = 8000;

const userDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-f3-lock-profile-")
);
const downloadsPath = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-f3-lock-downloads-")
);

const { check, finish } = createChecker();

function clickDownloadFn(frag) {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".download-btn");
  if (!(btn instanceof HTMLButtonElement)) return "missing";
  if (btn.disabled) return "disabled";
  btn.click();
  return "clicked";
}

function clickCardButtonFn({ frag, selector }) {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(selector);
  if (!(btn instanceof HTMLButtonElement)) return "missing";
  if (btn.disabled) return "disabled";
  btn.click();
  return "clicked";
}

function readCardStateFn(frag) {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");
  if (!el) return null;
  return {
    status: el.getAttribute("data-task-status"),
    mergeStatus: el.getAttribute("data-merge-status"),
    exportStatus: el.getAttribute("data-export-status"),
    text: (el.textContent ?? "").trim(),
    hasDelete: !!card.querySelector(".hls-download-delete"),
    hasReexport: !!card.querySelector(".hls-download-export"),
  };
}

async function waitForCardAttr(popup, frag, attribute, value, timeout = 60000) {
  try {
    await popup.waitForFunction(
      ({ f, a, v }) => {
        const card = [...document.querySelectorAll(".video-card")].find((c) =>
          c.querySelector(".video-url")?.textContent?.includes(f)
        );
        const el = card?.querySelector(".hls-download");
        if (!el) return false;
        return el.getAttribute(a) === v;
      },
      { f: frag, a: attribute, v: value },
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function getTaskId(popup, frag) {
  const tasks = await popup.evaluate(async () => {
    const res = await chrome.runtime.sendMessage({
      type: "GET_ALL_UNIFIED_TASKS",
    });
    return res?.tasks ?? [];
  });
  return tasks.find((item) =>
    (item.task?.sourceUrl ?? "").includes(frag)
  )?.task?.id;
}

async function installDownloadHook(context, delayMs) {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 20000 }));

  await worker.evaluate((ms) => {
    const g = globalThis;
    if (!g.__vdOrigDownload) {
      g.__vdOrigDownload = chrome.downloads.download.bind(chrome.downloads);
    }
    g.__vdDownloadCalls = 0;
    g.__vdDownloadFilenames = [];
    g.__vdDownloadHookInstalled = true;
    chrome.downloads.download = (options, callback) => {
      g.__vdDownloadCalls += 1;
      g.__vdDownloadFilenames.push(options?.filename ?? "");
      const original = g.__vdOrigDownload;
      const start = () => original(options, callback);
      if (!ms) return start();
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          try {
            const result = start();
            if (result && typeof result.then === "function") {
              result.then(resolve, reject);
            } else {
              resolve(result);
            }
          } catch (error) {
            reject(error);
          }
        }, ms);
      });
    };
  }, delayMs);
}

async function isHookInstalled(context) {
  const worker = context.serviceWorkers()[0];
  if (!worker) return false;
  return worker.evaluate(
    () => globalThis.__vdDownloadHookInstalled === true
  );
}

async function resetDownloadHook(context) {
  const worker = context.serviceWorkers()[0];
  if (!worker) return;
  await worker.evaluate(() => {
    globalThis.__vdDownloadCalls = 0;
    globalThis.__vdDownloadFilenames = [];
  });
}

const staticServer = await startStaticServer({ root: ROOT, port: PORT });
let session;

try {
  session = await launchExtension({
    dist: DIST,
    browsersPath: path.join(ROOT, ".pw-browsers"),
    userDataDir,
    downloadsPath,
  });

  console.log("extension id:", session.extensionId);

  const testPage = await session.context.newPage();
  await testPage.goto(`${BASE}${PAGE}`, { waitUntil: "load" });

  const popup = await openPopup(session.context, session.extensionId);
  await refreshFrom(popup, testPage);

  const detected = await popup
    .waitForFunction(
      (frag) =>
        [...document.querySelectorAll(".video-url")].some((el) =>
          (el.textContent ?? "").includes(frag)
        ),
      FRAG,
      { timeout: 20000 }
    )
    .then(() => true)
    .catch(() => false);

  if (!detected) {
    check("L0", "检测单文件样本 s1-ts", false, "卡片未出现");
    throw new Error("sample not detected");
  }

  const started = await popup.evaluate(clickDownloadFn, FRAG);
  const downloaded = await waitForCardAttr(
    popup,
    FRAG,
    "data-task-status",
    "completed",
    90000
  );
  check(
    "L0",
    "s1-ts 下载完成",
    started === "clicked" && downloaded,
    JSON.stringify({
      started,
      downloaded,
      card: await popup.evaluate(readCardStateFn, FRAG),
    })
  );

  await installDownloadHook(session.context, DOWNLOAD_DELAY_MS);
  const hookInstalled = await isHookInstalled(session.context);
  check(
    "L1",
    "Service Worker chrome.downloads 钩子已安装",
    hookInstalled === true,
    JSON.stringify({ hookInstalled })
  );
  if (!hookInstalled) {
    throw new Error("download hook missing; concurrency results would be invalid");
  }

  const mergeClick = await popup.evaluate(clickCardButtonFn, {
    frag: FRAG,
    selector: ".hls-download-merge",
  });
  const saving = await waitForCardAttr(
    popup,
    FRAG,
    "data-export-status",
    "saving",
    30000
  );
  const taskId = await getTaskId(popup, FRAG);

  const deleteStarted = Date.now();
  const deleteWhileMerge = await Promise.race([
    popup.evaluate(async (id) => {
      if (!id) return { ok: false, error: "missing-task-id" };
      return chrome.runtime.sendMessage({
        type: "DELETE_HLS_DOWNLOAD",
        taskId: id,
      });
    }, taskId),
    popup.waitForTimeout(15000).then(() => ({ timedOut: true })),
  ]);
  const deleteMs = Date.now() - deleteStarted;
  const midCard = await popup.evaluate(readCardStateFn, FRAG);

  const autoSaved = await waitForCardAttr(
    popup,
    FRAG,
    "data-export-status",
    "saved",
    60000
  );
  const afterMerge = await popup.evaluate(readCardStateFn, FRAG);

  const deleteRejected =
    Boolean(taskId) &&
    deleteWhileMerge?.ok === false &&
    deleteWhileMerge?.error === "进行中的任务不能删除" &&
    deleteWhileMerge?.timedOut !== true &&
    afterMerge != null;

  check(
    "L2",
    "合并或自动导出过程中删除被拒绝，任务仍在且删除响应未挂起",
    hookInstalled &&
      mergeClick === "clicked" &&
      (saving || midCard?.exportStatus === "saving" || midCard?.mergeStatus === "merging") &&
      deleteRejected &&
      autoSaved &&
      afterMerge?.exportStatus === "saved" &&
      deleteMs < 15000,
    JSON.stringify({
      mergeClick,
      saving,
      taskId,
      deleteWhileMerge,
      deleteMs,
      midCard,
      autoSaved,
      afterMerge,
    })
  );

  await resetDownloadHook(session.context);
  const reexportClick = await popup.evaluate(clickCardButtonFn, {
    frag: FRAG,
    selector: ".hls-download-export",
  });
  const reSaving = await waitForCardAttr(
    popup,
    FRAG,
    "data-export-status",
    "saving",
    30000
  );
  const taskId2 = await getTaskId(popup, FRAG);
  const deleteStarted2 = Date.now();
  const deleteWhileExport = await Promise.race([
    popup.evaluate(async (id) => {
      if (!id) return { ok: false, error: "missing-task-id" };
      return chrome.runtime.sendMessage({
        type: "DELETE_HLS_DOWNLOAD",
        taskId: id,
      });
    }, taskId2),
    popup.waitForTimeout(15000).then(() => ({ timedOut: true })),
  ]);
  const deleteMs2 = Date.now() - deleteStarted2;

  const reSaved = await waitForCardAttr(
    popup,
    FRAG,
    "data-export-status",
    "saved",
    60000
  );
  const afterExport = await popup.evaluate(readCardStateFn, FRAG);

  const deleteRejected2 =
    Boolean(taskId2) &&
    deleteWhileExport?.ok === false &&
    deleteWhileExport?.error === "进行中的任务不能删除" &&
    deleteWhileExport?.timedOut !== true;

  check(
    "L3",
    "重新导出过程中删除被拒绝，任务仍在且删除响应未挂起",
    hookInstalled &&
      reexportClick === "clicked" &&
      reSaving &&
      deleteRejected2 &&
      reSaved &&
      afterExport?.exportStatus === "saved" &&
      deleteMs2 < 15000,
    JSON.stringify({
      reexportClick,
      reSaving,
      taskId2,
      deleteWhileExport,
      deleteMs2,
      reSaved,
      afterExport,
    })
  );

  await shoot(popup, path.join(ARTIFACTS, "v033f3-lock.png"));
} catch (error) {
  check("LX", "脚本执行", false, String(error));
} finally {
  await session?.context.close().catch(() => {});
  await closeServer(staticServer);
  const failed = finish();
  process.exit(failed ? 1 : 0);
}
