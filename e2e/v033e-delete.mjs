/**
 * V0.3.3-E 删除保护真实浏览器验收（独立脚本，不改 v032f/g/live-verify）。
 *
 * D1 完成任务 → 删除 → 列表消失 → 刷新后仍不存在
 * D2 独立音轨保存中点击删除必须被拒绝，任务继续走正常保存路径
 *
 * 运行：先 npm run build，再 node e2e/v033e-delete.mjs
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
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const PORT = 8096;
const BASE = `http://localhost:${PORT}`;
const PAGE = "/e2e/v033e-delete-test.html";
const FRAG = "s4-ts-audio/master.m3u8";
const DOWNLOAD_DELAY_MS = 8000;

fs.mkdirSync(ARTIFACTS, { recursive: true });

const userDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-e-del-profile-")
);
const downloadsPath = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-e-del-downloads-")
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
    audioExportStatus: el.getAttribute("data-audio-export-status"),
    hasDelete: !!card.querySelector(".hls-download-delete"),
    text: (el.textContent ?? "").trim(),
  };
}

function listHasFragFn(frag) {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const global = [...document.querySelectorAll("[data-task-id], [data-live-task], .hls-download")];
  const inCard = !!(
    card && card.querySelector(".hls-download")
  );
  const inGlobal = global.some((el) => {
    const text = el.textContent ?? "";
    const binding = el.getAttribute("data-task-binding") ?? "";
    return text.includes(frag) || binding.includes(frag);
  });
  return { inCard, inGlobal, present: inCard || inGlobal };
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

async function installDownloadDelay(context, delayMs) {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 20000 }));

  await worker.evaluate((ms) => {
    const original = chrome.downloads.download.bind(chrome.downloads);
    chrome.downloads.download = (options, callback) => {
      const start = () => original(options, callback);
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

  const detected = await popup.waitForFunction(
    (frag) =>
      [...document.querySelectorAll(".video-url")].some((el) =>
        (el.textContent ?? "").includes(frag)
      ),
    FRAG,
    { timeout: 20000 }
  ).then(() => true).catch(() => false);

  if (!detected) {
    check("D0", "检测独立音轨样本 s4-ts-audio", false, "卡片未出现");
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
    "D0",
    "s4-ts-audio 下载完成（独立 AAC 音轨）",
    started === "clicked" && downloaded,
    JSON.stringify({ started, downloaded, card: await popup.evaluate(readCardStateFn, FRAG) })
  );

  await installDownloadDelay(session.context, DOWNLOAD_DELAY_MS);

  const mergeClick = await popup.evaluate(clickCardButtonFn, {
    frag: FRAG,
    selector: ".hls-download-merge",
  });

  const audioSaving = await popup
    .waitForFunction(
      (frag) => {
        const card = [...document.querySelectorAll(".video-card")].find((c) =>
          c.querySelector(".video-url")?.textContent?.includes(frag)
        );
        const el = card?.querySelector(".hls-download");
        if (!el) return false;
        return el.getAttribute("data-audio-export-status") === "saving";
      },
      FRAG,
      { timeout: 30000 }
    )
    .then(() => true)
    .catch(() => false);

  const videoSaving = audioSaving
    ? false
    : await popup
        .waitForFunction(
          (frag) => {
            const card = [...document.querySelectorAll(".video-card")].find(
              (c) =>
                c.querySelector(".video-url")?.textContent?.includes(frag)
            );
            const el = card?.querySelector(".hls-download");
            if (!el) return false;
            return el.getAttribute("data-export-status") === "saving";
          },
          FRAG,
          { timeout: 15000 }
        )
        .then(() => true)
        .catch(() => false);

  const savingCard = await popup.evaluate(readCardStateFn, FRAG);
  const tasks = await popup.evaluate(async () => {
    const res = await chrome.runtime.sendMessage({
      type: "GET_ALL_UNIFIED_TASKS",
    });
    return res?.tasks ?? [];
  });
  const taskId = tasks.find((item) =>
    (item.task?.sourceUrl ?? "").includes(FRAG)
  )?.task?.id;

  const deleteWhileSaving = await popup.evaluate(async (id) => {
    if (!id) return { ok: false, error: "missing-task-id" };
    return chrome.runtime.sendMessage({
      type: "DELETE_HLS_DOWNLOAD",
      taskId: id,
    });
  }, taskId);

  const afterReject = await popup.evaluate(readCardStateFn, FRAG);
  const stillPresent = await popup.evaluate(listHasFragFn, FRAG);
  const deleteBtnClick = await popup.evaluate(clickCardButtonFn, {
    frag: FRAG,
    selector: ".hls-download-delete",
  });

  const rejected =
    deleteWhileSaving?.ok === false &&
    stillPresent.present &&
    afterReject != null;

  check(
    "D2",
    "保存中删除必须被拒绝，任务仍在且未中断保存",
    rejected && mergeClick === "clicked" && (audioSaving || videoSaving),
    JSON.stringify({
      mergeClick,
      audioSaving,
      videoSaving,
      savingCard,
      taskId,
      deleteWhileSaving,
      deleteBtnClick,
      afterReject,
      stillPresent,
    })
  );

  const saved = await waitForCardAttr(
    popup,
    FRAG,
    "data-export-status",
    "saved",
    60000
  );
  if (audioSaving || savingCard?.audioExportStatus) {
    await waitForCardAttr(
      popup,
      FRAG,
      "data-audio-export-status",
      "saved",
      60000
    ).catch(() => false);
  }

  const readyToDelete = await popup.evaluate(readCardStateFn, FRAG);
  const deleteAfterSaved = await popup.evaluate(clickCardButtonFn, {
    frag: FRAG,
    selector: ".hls-download-delete",
  });

  const disappeared = await popup
    .waitForFunction(
      (frag) => {
        const card = [...document.querySelectorAll(".video-card")].find((c) =>
          c.querySelector(".video-url")?.textContent?.includes(frag)
        );
        if (!card) return true;
        return !card.querySelector(".hls-download");
      },
      FRAG,
      { timeout: 15000 }
    )
    .then(() => true)
    .catch(() => false);

  const afterDelete = await popup.evaluate(listHasFragFn, FRAG);
  await refreshFrom(popup, testPage);
  await popup.waitForTimeout(1000);
  const afterRefresh = await popup.evaluate(listHasFragFn, FRAG);

  check(
    "D1",
    "完成任务后删除，列表消失且刷新后仍不存在",
    saved &&
      deleteAfterSaved === "clicked" &&
      disappeared &&
      !afterDelete.present &&
      !afterRefresh.present,
    JSON.stringify({
      saved,
      readyToDelete,
      deleteAfterSaved,
      disappeared,
      afterDelete,
      afterRefresh,
    })
  );

  await shoot(popup, path.join(ARTIFACTS, "v033e-delete.png"));
} catch (error) {
  check("DX", "脚本执行", false, String(error));
} finally {
  await session?.context.close().catch(() => {});
  await closeServer(staticServer);
  const failed = finish();
  process.exit(failed ? 1 : 0);
}
