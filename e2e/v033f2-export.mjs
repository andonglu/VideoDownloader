/**
 * V0.3.3-F2 任务锁并发安全真实浏览器验收（独立脚本，不改
 * v032f / v032g / live-verify / v033e-delete）。
 *
 * F0 下载 s1-ts 并合并自动导出，确认只产生 1 个文件
 * F1 连续点击两次「重新导出」，确认只再产生 1 个下载文件
 * F2 两个独立 EXPORT_HLS_DOWNLOAD 同时到达，只执行一次下载，
 *    第二次被拒绝，且进行中的导出不被打断
 *
 * 运行：先 npm run build，再 node e2e/v033f2-export.mjs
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
  path.join(os.tmpdir(), "vd-e2e-f2-artifacts-")
);
const PORT = 8097;
const BASE = `http://localhost:${PORT}`;
const PAGE = "/e2e/v033f2-export-test.html";
const FRAG = "s1-ts/index.m3u8";
const DOWNLOAD_DELAY_MS = 8000;

const userDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-f2-export-profile-")
);
const downloadsPath = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-f2-export-downloads-")
);

const { check, finish } = createChecker();

function listDownloadedFiles(dir) {
  const out = [];

  function walk(current) {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(dir, full));
    }
  }

  walk(dir);
  out.sort();
  return out;
}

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

function doubleClickReexportFn(frag) {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".hls-download-export");
  if (!(btn instanceof HTMLButtonElement)) {
    return { first: "missing", second: "missing", present: false };
  }
  const firstDisabled = btn.disabled;
  btn.click();
  const midDisabled = btn.disabled;
  const midPresent = !!card?.querySelector(".hls-download-export");
  btn.click();
  return {
    first: firstDisabled ? "disabled" : "clicked",
    second: !midPresent ? "missing" : midDisabled ? "disabled" : "clicked",
    present: true,
  };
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

async function readDownloadHook(context) {
  const worker = context.serviceWorkers()[0];
  if (!worker) return { calls: -1, filenames: [] };
  return worker.evaluate(() => ({
    calls: globalThis.__vdDownloadCalls ?? 0,
    filenames: [...(globalThis.__vdDownloadFilenames ?? [])],
  }));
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
    check("F0", "检测单文件样本 s1-ts", false, "卡片未出现");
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
    "F0",
    "s1-ts 下载完成",
    started === "clicked" && downloaded,
    JSON.stringify({
      started,
      downloaded,
      card: await popup.evaluate(readCardStateFn, FRAG),
    })
  );

  const mergeClick = await popup.evaluate(clickCardButtonFn, {
    frag: FRAG,
    selector: ".hls-download-merge",
  });
  const autoSaved = await waitForCardAttr(
    popup,
    FRAG,
    "data-export-status",
    "saved",
    60000
  );
  const afterAuto = listDownloadedFiles(downloadsPath);
  check(
    "F0b",
    "合并后自动导出只产生 1 个文件",
    mergeClick === "clicked" && autoSaved && afterAuto.length === 1,
    JSON.stringify({
      mergeClick,
      autoSaved,
      files: afterAuto,
      card: await popup.evaluate(readCardStateFn, FRAG),
    })
  );

  await installDownloadHook(session.context, DOWNLOAD_DELAY_MS);
  const hookInstalled = await isHookInstalled(session.context);
  if (!hookInstalled) {
    check(
      "F1",
      "连续点击两次「重新导出」只产生 1 个新下载文件",
      false,
      "chrome.downloads 钩子未安装，并发结果无效"
    );
    throw new Error("download hook missing");
  }

  const doubleClick = await popup.evaluate(doubleClickReexportFn, FRAG);
  const midHook = await readDownloadHook(session.context);
  const midCard = await popup.evaluate(readCardStateFn, FRAG);
  const midFiles = listDownloadedFiles(downloadsPath);

  const reSaved = await waitForCardAttr(
    popup,
    FRAG,
    "data-export-status",
    "saved",
    60000
  );
  const afterClick = listDownloadedFiles(downloadsPath);
  const clickHook = await readDownloadHook(session.context);
  const newFromClick = afterClick.filter((name) => !afterAuto.includes(name));

  check(
    "F1",
    "连续点击两次「重新导出」只产生 1 个新下载文件",
    hookInstalled &&
      doubleClick.first === "clicked" &&
      doubleClick.second === "clicked" &&
      reSaved &&
      newFromClick.length === 1 &&
      clickHook.calls === 1 &&
      midFiles.length === afterAuto.length,
    JSON.stringify({
      hookInstalled,
      doubleClick,
      midHook,
      midCard,
      midFiles,
      reSaved,
      afterClick,
      newFromClick,
      clickHook,
    })
  );

  const taskId = await getTaskId(popup, FRAG);
  await resetDownloadHook(session.context);
  const beforeMessages = listDownloadedFiles(downloadsPath);

  const dual = await popup.evaluate(async (id) => {
    if (!id) return { error: "missing-task-id" };
    return Promise.all([
      chrome.runtime.sendMessage({ type: "EXPORT_HLS_DOWNLOAD", taskId: id }),
      chrome.runtime.sendMessage({ type: "EXPORT_HLS_DOWNLOAD", taskId: id }),
    ]);
  }, taskId);

  const responses = Array.isArray(dual) ? dual : [];
  const okCount = responses.filter((item) => item?.ok === true).length;
  const rejected = responses.filter(
    (item) =>
      item?.ok === false && item?.error === "任务正在合并或导出"
  );
  const midMsgFiles = listDownloadedFiles(downloadsPath);
  const midMsgHook = await readDownloadHook(session.context);

  const msgSaved = await waitForCardAttr(
    popup,
    FRAG,
    "data-export-status",
    "saved",
    60000
  );
  const afterMessages = listDownloadedFiles(downloadsPath);
  const msgHook = await readDownloadHook(session.context);
  const newFromMessages = afterMessages.filter(
    (name) => !beforeMessages.includes(name)
  );

  check(
    "F2",
    "两个独立导出请求同时到达时只执行一次，第二次被拒绝",
    hookInstalled &&
      Boolean(taskId) &&
      okCount === 1 &&
      rejected.length === 1 &&
      msgSaved &&
      newFromMessages.length === 1 &&
      msgHook.calls === 1,
    JSON.stringify({
      taskId,
      dual,
      okCount,
      rejected,
      midMsgHook,
      midMsgFiles,
      msgSaved,
      afterMessages,
      newFromMessages,
      msgHook,
    })
  );

  await shoot(popup, path.join(ARTIFACTS, "v033f2-export.png"));
} catch (error) {
  check("FX", "脚本执行", false, String(error));
} finally {
  await session?.context.close().catch(() => {});
  await closeServer(staticServer);
  const failed = finish();
  process.exit(failed ? 1 : 0);
}
