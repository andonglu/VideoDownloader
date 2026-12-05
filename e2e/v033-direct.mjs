/**
 * V0.3.3-Direct 真实浏览器验收：普通文件进入统一任务列表、
 * 完成后保留、弹窗重开仍在、按任务 ID 删除后刷新不再出现。
 *
 * 运行：先 npm run build，再 npm run e2e:v033:direct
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
  path.join(os.tmpdir(), "vd-e2e-direct-artifacts-")
);
const PORT = 8099;
const BASE = `http://localhost:${PORT}`;
const PAGE = "/e2e/v033-direct-test.html";
const SAMPLE = path.join(ROOT, "e2e", "fixtures", "direct-tiny.mp4");

if (!fs.existsSync(SAMPLE)) {
  fs.mkdirSync(path.dirname(SAMPLE), { recursive: true });
  const bytes = Buffer.alloc(64 * 1024, 0x61);
  fs.writeFileSync(SAMPLE, bytes);
}

const userDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-direct-profile-")
);
const downloadsPath = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-direct-downloads-")
);

const { check, finish } = createChecker();

function clickDownloadFn() {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    (c.querySelector(".video-url")?.textContent ?? "").includes(
      "direct-tiny.mp4"
    )
  );
  const btn = card?.querySelector(".download-btn");
  if (!(btn instanceof HTMLButtonElement)) return "missing";
  if (btn.disabled) return "disabled";
  btn.click();
  return "clicked";
}

function readDirectRowFn() {
  const row = document.querySelector(
    '.download-task[data-task-kind="direct"]'
  );
  if (!row) return null;
  const status = row.querySelector("[data-task-status]");
  return {
    taskId: row.getAttribute("data-task-id"),
    kind: row.getAttribute("data-task-kind"),
    status: status?.getAttribute("data-task-status") ?? "",
    filename: status?.getAttribute("data-task-filename") ?? "",
    text: (status?.textContent ?? "").trim(),
    hasDelete: !!row.querySelector(".direct-download-delete"),
    hasReexport: !!row.querySelector(".hls-download-export, .direct-download-export"),
  };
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
      () =>
        [...document.querySelectorAll(".video-url")].some((el) =>
          (el.textContent ?? "").includes("direct-tiny.mp4")
        ),
      { timeout: 20000 }
    )
    .then(() => true)
    .catch(() => false);

  check("D0", "检测到普通 MP4 样本", detected, "卡片未出现");
  if (!detected) throw new Error("sample not detected");

  const started = await popup.evaluate(clickDownloadFn);
  const appeared = await popup
    .waitForFunction(
      () =>
        !!document.querySelector('.download-task[data-task-kind="direct"]'),
      { timeout: 20000 }
    )
    .then(() => true)
    .catch(() => false);

  const mid = await popup.evaluate(readDirectRowFn);
  check(
    "D1",
    "开始下载后统一列表出现 Direct 任务",
    started === "clicked" && appeared && Boolean(mid?.taskId),
    JSON.stringify({ started, appeared, mid })
  );

  const completed = await popup
    .waitForFunction(
      () =>
        document
          .querySelector(
            '.download-task[data-task-kind="direct"] [data-task-status="completed"]'
          ) != null,
      { timeout: 60000 }
    )
    .then(() => true)
    .catch(() => false);

  const done = await popup.evaluate(readDirectRowFn);
  check(
    "D2",
    "Direct 下载完成后仍留在统一列表，且无重新导出",
    completed &&
      done?.status === "completed" &&
      done.hasDelete === true &&
      done.hasReexport === false,
    JSON.stringify({ completed, done })
  );

  const taskId = done?.taskId;
  const directProduct = '[data-save-product="direct"][data-save-status="saved"]';
  const globalProduct = popup.locator('.download-task[data-task-kind="direct"]').locator(directProduct);
  const cardProduct = popup.locator('.video-card')
    .filter({ has: popup.locator('.video-url').filter({ hasText: 'direct-tiny.mp4' }) })
    .locator(`[data-direct-task="${taskId}"]`).locator(directProduct);
  const surfaces = await Promise.all([globalProduct, cardProduct].map(async (product) => ({
    filename: (await product.locator('[data-save-actual-filename]').allTextContents())[0],
    hasLocate: await product.getByRole('button', { name: '在文件夹中显示' }).count() === 1,
  })));
  check(
    "D2a",
    "资源卡与全局列表展示同一直链任务的落盘名和定位入口",
    Boolean(done?.filename) && surfaces.every((surface) => surface.filename === done.filename && surface.hasLocate),
    JSON.stringify({ taskId, surfaces })
  );

  await popup.close().catch(() => {});
  popup = await openPopup(session.context, session.extensionId);
  await popup.waitForTimeout(1000);
  const afterReload = await popup.evaluate(readDirectRowFn);
  check(
    "D3",
    "重新打开弹窗后任务仍在",
    afterReload?.taskId === taskId && afterReload?.status === "completed",
    JSON.stringify({ taskId, afterReload })
  );

  const missingResult = await popup.evaluate(async () => {
    const row = document.querySelector('.download-task[data-task-kind="direct"]');
    const status = row?.querySelector('[data-task-status="completed"]');
    const id = status?.getAttribute('data-chrome-download-id');
    if (!id) return null;
    // 只移除原生下载记录，不删除落盘文件或扩展任务。
    return chrome.downloads.erase({ id: Number(id) });
  });
  const located = popup.locator('.download-task[data-task-kind="direct"]').locator(directProduct);
  const locateButton = located.getByRole('button', { name: '在文件夹中显示' });
  const canTryLocate = await locateButton.count() === 1;
  if (canTryLocate) await locateButton.click({ timeout: 5000 });
  const missingHint = canTryLocate && await located.getByRole('status')
    .filter({ hasText: '无法定位文件' }).waitFor({ timeout: 5000 })
    .then(() => true).catch(() => false);
  const afterMissing = await popup.evaluate(readDirectRowFn);
  check(
    "D3a",
    "原生记录找不到时提示无法定位，扩展任务仍保留已完成状态",
    missingResult?.length === 1 && missingHint &&
      afterMissing?.taskId === taskId && afterMissing?.status === "completed",
    JSON.stringify({ missingResult, missingHint, afterMissing })
  );

  const deleted = await popup.evaluate(() => {
    const btn = document.querySelector(
      '.download-task[data-task-kind="direct"] .direct-download-delete'
    );
    if (!(btn instanceof HTMLButtonElement)) return "missing";
    btn.click();
    return "clicked";
  });
  const disappeared = await popup
    .waitForFunction(
      () =>
        !document.querySelector('.download-task[data-task-kind="direct"]'),
      { timeout: 15000 }
    )
    .then(() => true)
    .catch(() => false);

  await refreshFrom(popup, testPage);
  const afterRefresh = await popup.evaluate(readDirectRowFn);
  check(
    "D4",
    "按任务删除后刷新不再出现",
    deleted === "clicked" && disappeared && afterRefresh == null,
    JSON.stringify({ deleted, disappeared, afterRefresh })
  );

  await shoot(popup, path.join(ARTIFACTS, "v033-direct.png"));
} catch (error) {
  check("DX", "脚本执行", false, String(error));
} finally {
  await session?.context.close().catch(() => {});
  await closeServer(staticServer);
  const failed = finish();
  process.exit(failed ? 1 : 0);
}
