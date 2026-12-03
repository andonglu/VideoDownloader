/**
 * V0.3.3 IndexedDB 删除失败的真实浏览器验收。
 *
 * I0 下载并完成可删除的 HLS 任务（含自动导出）
 * I1 删除失败钩子必须安装成功，否则后续结果无效
 * I2 强制 IndexedDB 删除失败后，删除返回失败，任务仍在且可重新导出
 * I3 刷新弹窗后任务仍在且状态一致
 * I4 解除钩子后删除成功，刷新不再出现
 *
 * 运行：先 npm run build，再 npm run e2e:v033:idb-delete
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
  path.join(os.tmpdir(), "vd-e2e-idb-del-artifacts-")
);
const PORT = 8101;
const BASE = `http://localhost:${PORT}`;
const PAGE = "/e2e/v033f2-export-test.html";
const FRAG = "s1-ts/index.m3u8";

const userDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-idb-del-profile-")
);
const downloadsPath = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-idb-del-downloads-")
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

async function waitForNewDownload(before, timeout = 60000) {
  const start = Date.now();
  const beforeSet = new Set(before);
  while (Date.now() - start < timeout) {
    const files = listDownloadedFiles(downloadsPath);
    const added = files.filter((name) => !beforeSet.has(name));
    if (added.length > 0) return { files, added };
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const files = listDownloadedFiles(downloadsPath);
  return { files, added: files.filter((name) => !beforeSet.has(name)) };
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

async function hook(popup, action, count = 1) {
  return popup.evaluate(
    async ({ action: act, count: n }) =>
      chrome.runtime.sendMessage({
        type: "E2E_IDB_DELETE_HOOK",
        action: act,
        count: n,
      }),
    { action, count }
  );
}

async function deleteViaApi(popup, taskId) {
  return popup.evaluate(async (id) => {
    return chrome.runtime.sendMessage({
      type: "DELETE_HLS_DOWNLOAD",
      taskId: id,
    });
  }, taskId);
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

const staticServer = await startStaticServer({ root: ROOT, port: PORT });
let session;

try {
  session = await launchExtension({
    dist: DIST,
    browsersPath: path.join(ROOT, ".pw-browsers"),
    userDataDir,
    downloadsPath,
  });

  const testPage = await session.context.newPage();
  await testPage.goto(`${BASE}${PAGE}`, { waitUntil: "load" });

  let popup = await openPopup(session.context, session.extensionId);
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

  const started = await popup.evaluate(clickDownloadFn, FRAG);
  const completed = await waitForCardAttr(
    popup,
    FRAG,
    "data-task-status",
    "completed",
    90000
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
    90000
  );
  const ready = await popup.evaluate(readCardStateFn, FRAG);
  check(
    "I0",
    "下载完成并进入可删除状态",
    detected &&
      started === "clicked" &&
      completed &&
      mergeClick === "clicked" &&
      autoSaved &&
      ready?.hasDelete === true &&
      ready?.hasReexport === true,
    JSON.stringify({ detected, started, completed, mergeClick, autoSaved, ready })
  );
  if (!detected) {
    throw new Error("样本卡片未出现，后续删除失败验收无效");
  }

  const taskId = await getTaskId(popup, FRAG);
  const ping = await hook(popup, "ping");
  check(
    "I1",
    "IndexedDB 删除失败钩子已安装",
    Boolean(taskId) && ping?.installed === true,
    JSON.stringify({ taskId, ping })
  );
  if (!ping?.installed) throw new Error("idb delete hook missing");

  await hook(popup, "arm", 1);
  const failed = await deleteViaApi(popup, taskId);
  const afterFail = await popup.evaluate(readCardStateFn, FRAG);
  const filesBeforeReexport = listDownloadedFiles(downloadsPath);
  const reexport = await popup.evaluate(clickCardButtonFn, {
    frag: FRAG,
    selector: ".hls-download-export",
  });
  const newDownload = await waitForNewDownload(filesBeforeReexport, 60000);
  const reSaved = await waitForCardAttr(
    popup,
    FRAG,
    "data-export-status",
    "saved",
    60000
  );
  const afterReexport = await popup.evaluate(readCardStateFn, FRAG);
  check(
    "I2",
    "删除失败后任务仍在且可重新导出",
    failed?.ok === false &&
      String(failed?.error ?? "").includes("simulated idb delete failure") &&
      afterFail?.hasDelete === true &&
      afterFail?.status === "completed" &&
      reexport === "clicked" &&
      newDownload.added.length >= 1 &&
      reSaved &&
      afterReexport?.exportStatus === "saved" &&
      afterReexport?.hasDelete === true,
    JSON.stringify({
      failed,
      afterFail,
      reexport,
      newFiles: newDownload.added,
      reSaved,
      afterReexport,
    })
  );

  await popup.close().catch(() => {});
  popup = await openPopup(session.context, session.extensionId);
  await refreshFrom(popup, testPage);
  await waitForCardAttr(popup, FRAG, "data-export-status", "saved", 60000);
  const afterReload = await popup.evaluate(readCardStateFn, FRAG);
  const idAfterReload = await getTaskId(popup, FRAG);
  check(
    "I3",
    "重新打开弹窗后任务仍在且一致",
    afterReload?.status === "completed" &&
      afterReload?.hasDelete === true &&
      idAfterReload === taskId,
    JSON.stringify({ afterReload, idAfterReload, taskId })
  );

  await hook(popup, "clear");
  const deleted = await deleteViaApi(popup, taskId);
  await refreshFrom(popup, testPage);
  const afterRefresh = await popup.evaluate(readCardStateFn, FRAG);
  const idAfterRefresh = await getTaskId(popup, FRAG);
  check(
    "I4",
    "解除钩子后删除成功，刷新不再出现",
    deleted?.ok === true && afterRefresh == null && !idAfterRefresh,
    JSON.stringify({ deleted, afterRefresh, idAfterRefresh })
  );

  await shoot(popup, path.join(ARTIFACTS, "v033-idb-delete.png"));
} catch (error) {
  check("IX", "脚本执行", false, String(error));
} finally {
  await session?.context.close().catch(() => {});
  await closeServer(staticServer);
  const failed = finish();
  process.exit(failed ? 1 : 0);
}
