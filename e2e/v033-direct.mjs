/**
 * V0.3.3-Direct 真实浏览器验收：普通文件任务绑定到资源卡任务面板、
 * 完成后保留、弹窗重开仍在、按任务 ID 删除后刷新不再出现；
 * 同时验证标题命名、手改名、元数据更新及重名落盘。
 *
 * 运行：用已构建的 dist 执行 npm run e2e:v033:direct
 */
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  setExtensionUiLanguage,
  refreshFrom,
  shoot,
  createChecker,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "vd-e2e-direct-"));
const PAGE = "/e2e/v033-direct-test.html";
const SAMPLE = "/e2e/fixtures/direct-tiny.mp4";
const SECOND = "/e2e/fixtures/direct-second.mp4";
const sampleBytes = fs.readFileSync(path.join(ROOT, SAMPLE));
// 两次同名下载使用不同内容，能检测首次下载是否被覆盖。
const secondBytes = Buffer.from(sampleBytes);
secondBytes[secondBytes.length - 1] ^= 0xff;
const downloadsPath = path.join(TEMP, "downloads");
const userDataDir = path.join(TEMP, "profile");
fs.mkdirSync(downloadsPath);
fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
fs.writeFileSync(path.join(userDataDir, "Default", "Preferences"), JSON.stringify({
  download: { default_directory: downloadsPath, prompt_for_download: false },
}));
console.log(`E2E 临时目录：${TEMP}`);

const { check, finish } = createChecker();

const directRow = ".direct-download[data-direct-task]";
const filenameLabel = "文件名（不含扩展名）";

function cardFor(popup, url) {
  return popup.locator(".video-card").filter({
    has: popup.locator(`.video-url[title=${JSON.stringify(url)}]`),
  });
}

async function readSavedFile(popup, status, url) {
  const id = Number(await status.getAttribute("data-chrome-download-id"));
  assert.ok(Number.isInteger(id) && id > 0, "完成任务未绑定原生下载 ID");
  const [item] = await popup.evaluate((downloadId) => chrome.downloads.search({ id: downloadId }), id);
  assert.equal(item?.state, "complete", `原生下载 ${id} 尚未完成`);
  assert.equal(item.url, url, `原生下载 ${id} 绑定了错误的资源`);
  assert.ok(item.exists, `浏览器报告文件不存在：${item.filename}`);
  const relative = path.relative(downloadsPath, item.filename);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative),
    `下载未写入隔离目录：${item.filename}`);
  const filename = path.basename(item.filename);
  assert.equal(await status.getAttribute("data-task-filename"), filename, "任务未展示实际落盘名");
  assert.equal(await status.locator("[data-save-actual-filename]").textContent(), filename,
    "保存状态未展示实际落盘名");
  return { id, path: item.filename, filename };
}

async function downloadNext(popup, card, url) {
  const rows = card.locator(directRow);
  const existing = await rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-direct-task")));
  const unseen = existing.map((id) => `:not([data-direct-task=${JSON.stringify(id)}])`).join("");
  await card.getByRole("button", { name: "下载", exact: true }).click();
  const status = card.locator(`${directRow}${unseen}[data-task-status="completed"]`);
  await status.waitFor({ timeout: 60000 });
  return readSavedFile(popup, status, url);
}

function readDirectRowFn(url) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((item) =>
    item.querySelector(".video-url")?.getAttribute("title") === url
  );
  const row = card?.querySelector(".direct-download[data-direct-task]");
  if (!row) return null;
  return {
    taskId: row.getAttribute("data-direct-task"),
    kind: "direct",
    status: row.getAttribute("data-task-status") ?? "",
    filename: row.getAttribute("data-task-filename") ?? "",
    text: (row.textContent ?? "").trim(),
    hasDelete: !!row.querySelector(".direct-download-delete"),
    hasReexport: !!row.querySelector(".hls-download-export, .direct-download-export"),
  };
}

const staticServer = await startStaticServer({
  root: ROOT,
  port: 0,
  routes: {
    [SECOND]: { headers: { "Content-Type": "video/mp4" }, body: secondBytes },
    ...(process.env.VD_DIRECT_WEBM ? {
      "/e2e/fixtures/direct-test.webm": {
        headers: { "Content-Type": "video/webm" },
        body: fs.readFileSync(process.env.VD_DIRECT_WEBM),
      },
    } : {}),
  },
});
const BASE = `http://localhost:${staticServer.address().port}`;
let session;
let stage = "启动 Chromium";

try {
  session = await launchExtension({
    dist: DIST,
    browsersPath: path.join(ROOT, ".pw-browsers"),
    channel: process.env.E2E_CHANNEL || undefined,
    userDataDir,
    downloadsPath,
  });

  const testPage = await session.context.newPage();
  await testPage.goto(`${BASE}${PAGE}`, { waitUntil: "load" });

  await setExtensionUiLanguage(session.context, "zh");
  let popup = await openPopup(session.context, session.extensionId);
  popup.setDefaultTimeout(15000);
  const cdp = await session.context.newCDPSession(popup);
  try {
    // 使用 Chrome 下载管理器及隔离配置；CDP 的 allow 会用网络响应名。
    await cdp.send("Browser.setDownloadBehavior", { behavior: "default" });
  } finally {
    await cdp.detach();
  }
  await refreshFrom(popup, testPage);

  stage = "检测标题并用默认名下载";
  const sampleUrl = `${BASE}${SAMPLE}`;
  const secondUrl = `${BASE}${SECOND}`;
  const firstCard = cardFor(popup, sampleUrl);
  await firstCard.locator(".video-edit-filename").click();
  const firstInput = firstCard.getByRole("textbox", { name: filenameLabel, exact: true });
  await firstInput.waitFor({ timeout: 20000 });
  assert.equal(await firstInput.inputValue(), "默认视频标题");
  check("N1", "默认基名来自资源标题而非页面标题或 URL", true);
  check("D0", "检测到普通 MP4 样本", true);

  await firstCard.getByRole("button", { name: "下载", exact: true }).click();
  const appeared = await firstCard.locator(directRow).waitFor({ timeout: 20000 })
    .then(() => true).catch(() => false);
  const mid = await popup.evaluate(readDirectRowFn, sampleUrl);
  check(
    "D1",
    "开始下载后资源卡出现 Direct 任务",
    appeared && Boolean(mid?.taskId),
    JSON.stringify({ appeared, mid })
  );

  const firstStatus = firstCard.locator(`${directRow}[data-task-status="completed"]`);
  await firstStatus.waitFor({ timeout: 60000 });
  const first = await readSavedFile(popup, firstStatus, sampleUrl);
  assert.equal(first.filename, "默认视频标题.mp4");
  assert.deepEqual(fs.readFileSync(first.path), sampleBytes);
  check("N2", "不编辑直接下载，中文标题与实际 MP4 扩展名落盘", true, first.filename);

  const done = await popup.evaluate(readDirectRowFn, sampleUrl);
  check(
    "D2",
    "Direct 下载完成后仍留在资源卡，且无重新导出",
    done?.status === "completed" &&
      done.hasDelete === true &&
      done.hasReexport === false,
    JSON.stringify({ done })
  );

  const taskId = done?.taskId;
  const directProduct = '[data-save-product="direct"][data-save-status="saved"]';
  const cardProduct = cardFor(popup, sampleUrl)
    .locator(`[data-direct-task="${taskId}"]`).locator(directProduct);
  const surface = {
    filename: (await cardProduct.locator('[data-save-actual-filename]').allTextContents())[0],
    hasLocate: await cardProduct.getByRole('button', { name: '在文件夹中显示' }).count() === 1,
  };
  check(
    "D2a",
    "资源卡展示直链任务的落盘名和定位入口",
    Boolean(done?.filename) && surface.filename === done.filename && surface.hasLocate,
    JSON.stringify({ taskId, surface })
  );

  stage = "任务重开、定位与删除回归";
  await popup.close();
  popup = await openPopup(session.context, session.extensionId);
  popup.setDefaultTimeout(15000);
  await refreshFrom(popup, testPage);
  await cardFor(popup, sampleUrl).locator(`${directRow}[data-task-status="completed"]`).waitFor();
  const afterReload = await popup.evaluate(readDirectRowFn, sampleUrl);
  check(
    "D3",
    "重新打开弹窗后任务仍在",
    afterReload?.taskId === taskId && afterReload?.status === "completed",
    JSON.stringify({ taskId, afterReload })
  );

  const missingResult = await popup.evaluate(async () => {
    const row = document.querySelector('.direct-download[data-direct-task][data-task-status="completed"]');
    const id = row?.getAttribute('data-chrome-download-id');
    if (!id) return null;
    // 只移除原生下载记录，不删除落盘文件或扩展任务。
    return chrome.downloads.erase({ id: Number(id) });
  });
  const located = cardFor(popup, sampleUrl).locator(directRow).locator(directProduct);
  const locateButton = located.getByRole('button', { name: '在文件夹中显示' });
  const canTryLocate = await locateButton.count() === 1;
  if (canTryLocate) await locateButton.click({ timeout: 5000 });
  const missingHint = canTryLocate && await located.getByRole('status')
    .filter({ hasText: '无法定位文件' }).waitFor({ timeout: 5000 })
    .then(() => true).catch(() => false);
  const afterMissing = await popup.evaluate(readDirectRowFn, sampleUrl);
  check(
    "D3a",
    "原生记录找不到时提示无法定位，扩展任务仍保留已完成状态",
    missingResult?.length === 1 && missingHint &&
      afterMissing?.taskId === taskId && afterMissing?.status === "completed",
    JSON.stringify({ missingResult, missingHint, afterMissing })
  );

  const deleted = await popup.evaluate(() => {
    const btn = document.querySelector(
      '.direct-download[data-direct-task] .direct-download-delete'
    );
    if (!(btn instanceof HTMLButtonElement)) return "missing";
    btn.click();
    return "clicked";
  });
  const disappeared = await cardFor(popup, sampleUrl).locator(directRow)
    .waitFor({ state: "detached", timeout: 15000 })
    .then(() => true).catch(() => false);

  await refreshFrom(popup, testPage);
  const afterRefresh = await popup.evaluate(readDirectRowFn, sampleUrl);
  check(
    "D4",
    "按任务删除后刷新不再出现",
    deleted === "clicked" && disappeared && afterRefresh == null,
    JSON.stringify({ deleted, disappeared, afterRefresh })
  );

  stage = "手改名与媒体元数据刷新";
  const currentCard = cardFor(popup, sampleUrl);
  await currentCard.locator(".video-edit-filename").click();
  const currentInput = currentCard.getByRole("textbox", { name: filenameLabel, exact: true });
  const customStem = "手动命名测试";
  await currentInput.fill(customStem);
  await testPage.getByRole("button", { name: "更新视频标题", exact: true }).click();
  // 等推荐名真实变化，再检查输入，避免只读到刷新前的草稿。
  await currentCard.getByPlaceholder("更新后的视频标题", { exact: true }).waitFor();
  assert.equal(await currentInput.inputValue(), customStem);
  check("N3", "标题更新已反映到推荐名，不覆盖同卡片的手改名", true);

  stage = "下载手改名与第二资源同名下载";
  const manual = await downloadNext(popup, currentCard, sampleUrl);
  assert.equal(manual.filename, `${customStem}.mp4`);
  assert.deepEqual(fs.readFileSync(manual.path), sampleBytes);
  check("N4", "下载采用手改名而非更新后的推荐名", true, manual.filename);

  const secondCard = cardFor(popup, secondUrl);
  await secondCard.locator(".video-edit-filename").click();
  const secondInput = secondCard.getByRole("textbox", { name: filenameLabel, exact: true });
  assert.equal(await secondInput.inputValue(), "第二段视频标题");
  await secondInput.fill(customStem);
  const duplicate = await downloadNext(popup, secondCard, secondUrl);
  assert.notEqual(duplicate.id, manual.id);
  assert.match(duplicate.filename, /^手动命名测试\s*\([1-9]\d*\)\.mp4$/u);
  assert.deepEqual(fs.readFileSync(duplicate.path), secondBytes);
  assert.deepEqual(fs.readFileSync(manual.path), sampleBytes);
  check("N5", "同名下载由 Chromium 编号，两个文件均在且原内容未覆盖", true,
    `${manual.filename}, ${duplicate.filename}`);

  if (process.env.VD_DIRECT_WEBM) {
    stage = "直链 WebM 下载及字节一致性";
    const webmUrl = `${BASE}/e2e/fixtures/direct-test.webm`;
    await testPage.evaluate((url) => {
      const video = document.createElement("video");
      video.preload = "none";
      video.src = url;
      document.body.append(video);
    }, webmUrl);
    await refreshFrom(popup, testPage);
    const webm = await downloadNext(popup, cardFor(popup, webmUrl), webmUrl);
    assert.equal(path.extname(webm.filename), ".webm");
    assert.deepEqual(fs.readFileSync(webm.path), fs.readFileSync(process.env.VD_DIRECT_WEBM));
    check("D5", "WebM 原生下载完成，扩展名正确且字节一致", true, webm.filename);
  }

  await shoot(popup, path.join(TEMP, "v033-direct.png"));
} catch (error) {
  check("DX", stage, false, error.stack ?? String(error));
} finally {
  await session?.context.close().catch(() => {});
  await closeServer(staticServer);
  const failed = finish();
  process.exit(failed ? 1 : 0);
}
