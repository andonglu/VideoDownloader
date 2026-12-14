#!/usr/bin/env node
/**
 * 阶段 1 QA-2：跨标签页快照与批量下载真实浏览器验收。
 *
 * 覆盖：
 * - 3 个标签页各自检测到媒体时，GET_ALL_TAB_MEDIA 与「全部标签页」分组/计数一致
 * - 关闭标签页后该组消失
 * - Worker 重启后快照清空、sessionStartedAt 更新，UI 显示「本会话检测结果已重置」
 * - 跨标签页重复选择按 url + kind 折叠，只创建 1 个任务 / 1 次原生下载
 * - 批量提交含直播且无会员时，仅直播条目失败（LICENSE_REQUIRED），其余照常入队
 * - BULK_DOWNLOAD 逐条回执：无效地址、直播门控、已有任务复用（reused）
 * - Worker 重启不产生重复任务或重复原生下载
 *
 * 运行：
 *   npm run build
 *   node e2e/v070-cross-tab-bulk.mjs                 # Chrome + Edge
 *   node e2e/v070-cross-tab-bulk.mjs --browser chrome
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createChecker,
  launchExtension,
  openPopup,
  refreshFrom,
  shoot,
  startStaticServer,
  closeServer,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts", "qa-phase1");
const SAMPLE = fs.readFileSync(path.join(ROOT, "e2e", "fixtures", "direct-tiny.mp4"));
const TS_SEGMENT = Buffer.alloc(188 * 2, 0x47);
const NOW = new Date();
const LIVE_PLAYLIST = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:2",
  "#EXT-X-MEDIA-SEQUENCE:10",
  `#EXT-X-PROGRAM-DATE-TIME:${NOW.toISOString()}`,
  "#EXTINF:2,",
  "seg10.ts",
  `#EXT-X-PROGRAM-DATE-TIME:${new Date(NOW.getTime() + 2000).toISOString()}`,
  "#EXTINF:2,",
  "seg11.ts",
  "",
].join("\n");

const channels = process.argv.includes("--browser")
  ? [process.argv[process.argv.indexOf("--browser") + 1]]
  : ["chrome", "msedge"];

const PAGE = (title, videos, live = false) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head>
<body><h1>${title}</h1>
${videos.map(([src, label]) => `<video src="${src}" title="${label}" preload="none" width="240"></video>`).join("\n")}
${live ? `<script>fetch('/qa/live.m3u8').catch(() => {});</script>` : ""}
</body></html>`;

const routes = {
  "/qa/tab1.html": {
    headers: { "content-type": "text/html; charset=utf-8" },
    body: PAGE("QA 标签页一", [["/qa/media/tab1.mp4", "标签页一视频"]], true),
  },
  "/qa/tab2.html": {
    headers: { "content-type": "text/html; charset=utf-8" },
    body: PAGE("QA 标签页二", [["/qa/media/shared.mp4", "共享视频"]]),
  },
  "/qa/tab3.html": {
    headers: { "content-type": "text/html; charset=utf-8" },
    body: PAGE("QA 标签页三", [
      ["/qa/media/shared.mp4", "共享视频"],
      ["/qa/media/tab3.mp4", "标签页三视频"],
    ]),
  },
  "/qa/media/tab1.mp4": { headers: { "content-type": "video/mp4" }, body: SAMPLE },
  "/qa/media/tab3.mp4": { headers: { "content-type": "video/mp4" }, body: SAMPLE },
  "/qa/media/shared.mp4": { headers: { "content-type": "video/mp4" }, body: SAMPLE },
  "/qa/live.m3u8": {
    headers: { "content-type": "application/vnd.apple.mpegurl" },
    body: LIVE_PLAYLIST,
  },
  "/qa/seg10.ts": { headers: { "content-type": "video/mp2t" }, body: TS_SEGMENT },
  "/qa/seg11.ts": { headers: { "content-type": "video/mp2t" }, body: TS_SEGMENT },
};

fs.mkdirSync(ARTIFACTS, { recursive: true });

const { check, finish } = createChecker();

async function until(fn, accept, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${label}: timeout (${JSON.stringify(last)})`);
}

const message = (popup, payload) =>
  popup.evaluate((data) => chrome.runtime.sendMessage(data), payload);

async function tabIdsByUrl(popup) {
  return popup.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs
      .filter((tab) => typeof tab.id === "number" && tab.url?.includes("/qa/tab"))
      .map((tab) => ({ id: tab.id, url: tab.url }));
  });
}

async function showAllTabs(popup, { refresh = false } = {}) {
  const buttons = popup.locator(".view-switch button");
  await buttons.nth(0).click();
  // 先等「当前页」真正渲染，避免两次点击被 React 批处理成同一个状态。
  await popup.waitForFunction(
    () => document.querySelectorAll(".view-switch button")[0]?.getAttribute("aria-selected") === "true",
    undefined,
    { timeout: 10000 }
  );
  await buttons.nth(1).click();
  await popup.waitForFunction(
    () => document.querySelector('.video-list[data-view-mode="all"]') ||
      document.querySelector("[data-all-tabs-empty]"),
    undefined,
    { timeout: 20000 }
  );
  if (refresh) {
    // Worker 重启后显式走一次用户可见的「重新检测」，确保快照重新拉取。
    await popup.locator(".refresh-btn", { hasText: "⟳" }).click();
  }
}

function cardByUrl(popup, url) {
  return popup
    .locator(".video-card")
    .filter({ has: popup.locator(`.video-url[title=${JSON.stringify(url)}]`) });
}

async function toggleCard(popup, url) {
  return popup.evaluate((target) => {
    const card = [...document.querySelectorAll(".video-card")].find(
      (item) => item.querySelector(".video-url")?.getAttribute("title") === target
    );
    const input = card?.querySelector(".video-card-select input");
    if (!(input instanceof HTMLInputElement)) return "missing";
    if (input.disabled) return "disabled";
    input.click();
    return "clicked";
  }, url);
}

async function bulkResult(popup) {
  return popup.evaluate(() => {
    const root = document.querySelector("[data-bulk-result]");
    if (!root) return null;
    const text = (selector) =>
      root.querySelector(selector)?.textContent?.trim() ?? "";
    return {
      created: text(".bulk-result-ok"),
      reused: text(".bulk-result-reused"),
      failed: text(".bulk-result-failed"),
      merged: text(".bulk-result-merged"),
      failures: [...root.querySelectorAll("[data-bulk-failure]")].map((item) => ({
        kind: item.getAttribute("data-bulk-kind"),
        code: item.querySelector(".bulk-failure-code")?.textContent?.trim() ?? "",
        error: item.querySelector(".bulk-failure-error")?.textContent?.trim() ?? "",
      })),
    };
  });
}

async function downloadsFor(popup, url) {
  return popup.evaluate(async (target) => {
    const items = await chrome.downloads.search({ url: target });
    return items.map((item) => ({
      id: item.id,
      state: item.state,
      filename: item.filename,
      totalBytes: item.totalBytes,
    }));
  }, url);
}

async function unifiedTasks(popup) {
  const result = await message(popup, { type: "GET_ALL_UNIFIED_TASKS" });
  return (result?.tasks ?? []).map((item) => item.task);
}

for (const channel of channels) {
  console.log(`\n===== ${channel} =====`);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `vd-qa2-${channel}-`));
  const downloadsPath = path.join(temp, "downloads");
  const profile = path.join(temp, "profile");
  fs.mkdirSync(downloadsPath);
  fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
  fs.writeFileSync(
    path.join(profile, "Default", "Preferences"),
    JSON.stringify({
      download: { default_directory: downloadsPath, prompt_for_download: false },
    })
  );

  let server;
  let session;
  let popup;
  let stage = "启动";
  const pages = [];
  try {
    server = await startStaticServer({ root: ROOT, port: 0, routes });
    const BASE = `http://localhost:${server.address().port}`;
    session = await launchExtension({
      dist: DIST,
      browsersPath: path.join(ROOT, ".pw-browsers"),
      channel,
      userDataDir: profile,
      downloadsPath,
    });
    const browserVersion = session.context.browser()?.version() ?? "";
    console.log(`浏览器版本：${browserVersion}，扩展 ID：${session.extensionId}`);

    for (const name of ["tab1", "tab2", "tab3"]) {
      const page = await session.context.newPage();
      page.on("pageerror", (error) => console.log(`[${name}] pageerror`, String(error)));
      await page.goto(`${BASE}/qa/${name}.html`, { waitUntil: "load" });
      pages.push(page);
    }

    popup = await openPopup(session.context, session.extensionId);
    popup.setDefaultTimeout(20000);
    const cdp = await session.context.newCDPSession(popup);
    await cdp.send("Browser.setDownloadBehavior", { behavior: "default" });
    await cdp.detach();

    const tabs = await tabIdsByUrl(popup);
    console.log("测试标签页：", JSON.stringify(tabs));

    stage = "3 标签页快照";
    await refreshFrom(popup, pages[0]);
    const snapshot = await until(
      async () => message(popup, { type: "GET_ALL_TAB_MEDIA" }),
      (value) => value?.ok === true && value.tabs?.length === 3,
      "GET_ALL_TAB_MEDIA 返回 3 个标签页",
      30000
    );
    const counts = snapshot.tabs.map((entry) => entry.videos.length);
    check(
      "Q2-1",
      "3 个标签页各有媒体时，只读快照返回 3 组且计数正确",
      counts.length === 3 && counts.every((count) => count >= 1) &&
        typeof snapshot.sessionStartedAt === "number",
      JSON.stringify({ sessionStartedAt: snapshot.sessionStartedAt, tabs: snapshot.tabs.map((entry) => ({ tabId: entry.tabId, pageUrl: entry.pageUrl, videos: entry.videos.length })) })
    );

    stage = "全部标签页 UI";
    await showAllTabs(popup);
    const groups = await popup.evaluate(() =>
      [...document.querySelectorAll("[data-tab-group]")].map((group) => ({
        tabId: group.getAttribute("data-tab-group"),
        count: group.querySelector(".tab-group-count")?.textContent?.trim() ?? "",
        cards: group.querySelectorAll(".video-card").length,
      }))
    );
    check(
      "Q2-2",
      "「全部标签页」按标签页分组，组头计数与卡片数一致",
      groups.length === 3 && groups.every((group) => Number(group.count) === group.cards),
      JSON.stringify(groups)
    );
    await shoot(popup, path.join(ARTIFACTS, `qa2-${channel}-all-tabs.png`));

    stage = "批量去重";
    const sharedUrl = `${BASE}/qa/media/shared.mp4`;
    const first = await toggleCard(popup, sharedUrl);
    // 两个标签页各有一张同 URL 卡片，按 DOM 顺序分别点击。
    const second = await popup.evaluate((target) => {
      const inputs = [...document.querySelectorAll(".video-card")]
        .filter((card) => card.querySelector(".video-url")?.getAttribute("title") === target)
        .map((card) => card.querySelector(".video-card-select input"))
        .filter((input) => input instanceof HTMLInputElement && !input.checked && !input.disabled);
      if (!inputs.length) return "missing";
      inputs[0].click();
      return "clicked";
    }, sharedUrl);
    const mergedText = await popup.waitForFunction(
      () => document.querySelector("[data-bulk-merged]")?.textContent ?? false,
      undefined,
      { timeout: 10000 }
    ).then((handle) => handle.jsonValue()).catch(() => "");
    const selectedBefore = await popup.evaluate(() =>
      document.querySelector(".bulk-action-count strong")?.textContent ?? ""
    );
    await popup.locator(".bulk-download-btn").click();
    const dedupeResult = await until(
      () => bulkResult(popup),
      (value) => value !== null && value.created === "1" && value.failed === "0",
      "批量去重回执",
      30000
    );
    const sharedTasks = (await unifiedTasks(popup)).filter((task) => task.sourceUrl === sharedUrl);
    const sharedDownloads = await until(
      async () => downloadsFor(popup, sharedUrl),
      (items) => items.some((item) => item.state === "complete"),
      "共享直链原生下载完成",
      60000
    );
    check(
      "Q2-3",
      "跨标签页重复选择折叠为 1 条：提示已合并、只创建 1 个任务/1 次原生下载",
      first === "clicked" && second === "clicked" &&
        mergedText.includes("已合并") && selectedBefore === "2" &&
        dedupeResult?.created === "1" && dedupeResult?.reused === "0" &&
        dedupeResult?.failed === "0" && dedupeResult?.merged.includes("1") &&
        sharedTasks.length === 1 && sharedDownloads.length === 1,
      JSON.stringify({ first, second, mergedText, selectedBefore, dedupeResult, sharedTasks: sharedTasks.length, sharedDownloads })
    );

    stage = "批量部分失败";
    const liveUrl = `${BASE}/qa/live.m3u8`;
    const uniqueUrl = `${BASE}/qa/media/tab3.mp4`;
    await popup.locator(".view-switch button").nth(0).click();
    await popup.locator(".view-switch button").nth(1).click();
    await cardByUrl(popup, liveUrl).waitFor();
    // 直播卡片需要 HLS 解析缓存后才会按 live 提交，等 LIVE 徽标。
    await cardByUrl(popup, liveUrl).getByText("LIVE", { exact: true }).waitFor({ timeout: 20000 });
    const liveClick = await toggleCard(popup, liveUrl);
    const uniqueClick = await toggleCard(popup, uniqueUrl);
    await popup.locator(".bulk-download-btn").click();
    const partial = await until(
      () => bulkResult(popup),
      (value) => value !== null && value.created === "1" && value.failed === "1",
      "部分失败汇总：新建 1 / 失败 1",
      30000
    );
    // 失败详情默认折叠，展开后再读取逐条原因。
    await popup.locator("[data-bulk-result] button[aria-expanded]").click();
    await popup.locator("[data-bulk-failure]").first().waitFor({ timeout: 10000 });
    const partialDetail = await bulkResult(popup);
    const tasksAfterPartial = await unifiedTasks(popup);
    const uniqueTask = tasksAfterPartial.filter((task) => task.sourceUrl === uniqueUrl);
    const liveTask = tasksAfterPartial.filter((task) => task.sourceUrl === liveUrl);
    check(
      "Q2-4",
      "批量含直播且无会员时，仅直播条目 LICENSE_REQUIRED，同批直链照常入队",
      liveClick === "clicked" && uniqueClick === "clicked" &&
        partial.created === "1" && partial.failed === "1" &&
        partialDetail.failures.length === 1 &&
        partialDetail.failures[0].kind === "live" &&
        /会员|Member/i.test(partialDetail.failures[0].code + partialDetail.failures[0].error) &&
        uniqueTask.length === 1 && liveTask.length === 0,
      JSON.stringify({ liveClick, uniqueClick, partial: partialDetail, uniqueTask: uniqueTask.length, liveTask: liveTask.length })
    );
    await shoot(popup, path.join(ARTIFACTS, `qa2-${channel}-bulk-partial.png`));

    stage = "BULK_DOWNLOAD 逐条回执";
    const receipts = await message(popup, {
      type: "BULK_DOWNLOAD",
      tabId: tabs.find((tab) => tab.url?.endsWith("/qa/tab1.html"))?.id ?? tabs[0].id,
      items: [
        { url: "not-a-url", kind: "file", filenameStem: "bad" },
        { url: liveUrl, kind: "live", filenameStem: "live" },
        { url: sharedUrl, kind: "file", filenameStem: "共享视频" },
        // 同一批内重复：第二条必须返回 reused，不新建第二个任务。
        { url: sharedUrl, kind: "file", filenameStem: "共享视频" },
      ],
    });
    const [bad, live, firstShared, secondShared] = receipts?.results ?? [];
    check(
      "Q2-5",
      "BULK_DOWNLOAD 逐条回执：无效地址失败、直播门控失败、同批重复复用同一 taskId",
      receipts?.ok === true && receipts.results.length === 4 &&
        bad?.ok === false && live?.ok === false && live.code === "LICENSE_REQUIRED" &&
        firstShared?.ok === true && secondShared?.ok === true &&
        secondShared.reused === true && secondShared.taskId === firstShared.taskId,
      JSON.stringify(receipts)
    );

    stage = "关闭标签页";
    await pages[1].close();
    pages.splice(1, 1);
    await showAllTabs(popup);
    const afterClose = await until(
      async () => {
        const snap = await message(popup, { type: "GET_ALL_TAB_MEDIA" });
        const groupCount = await popup.evaluate(
          () => document.querySelectorAll("[data-tab-group]").length
        );
        return { snap, groupCount };
      },
      (value) => value.snap?.tabs?.length === 2 && value.groupCount === 2,
      "关闭标签页后快照与分组均剩 2 组",
      20000
    );
    check(
      "Q2-6",
      "关闭某标签页后该组消失，快照与 UI 分组一致",
      afterClose.snap.tabs.length === 2 && afterClose.groupCount === 2 &&
        !afterClose.snap.tabs.some((entry) => entry.pageUrl?.includes("/qa/tab2.html")),
      JSON.stringify({ tabs: afterClose.snap.tabs.map((entry) => entry.pageUrl), groupCount: afterClose.groupCount })
    );

    stage = "Worker 重启";
    const beforeTasks = (await unifiedTasks(popup)).map((task) => task.id).sort();
    const beforeShared = await downloadsFor(popup, sharedUrl);
    const beforeSession = afterClose.snap.sessionStartedAt;
    // 关闭剩余测试页：避免内容脚本在 Worker 重启后立即重新上报，
    // 掩盖「本会话检测结果已重置」的空快照提示。
    for (const page of pages.splice(0)) {
      await page.close().catch(() => {});
    }
    const control = await session.context.newCDPSession(popup);
    const workerTargets = async () =>
      (await control.send("Target.getTargets")).targetInfos.filter(
        (entry) =>
          entry.type === "service_worker" &&
          entry.url.startsWith(`chrome-extension://${session.extensionId}/`)
      );
    let stopMethod = "ServiceWorker.stopAllWorkers";
    try {
      await control.send("ServiceWorker.enable");
      await control.send("ServiceWorker.stopAllWorkers");
    } catch (error) {
      stopMethod = "Target.closeTarget";
      const targets = await workerTargets();
      if (!targets.length) throw new Error(`未找到扩展 Worker：${String(error)}`);
      await control.send("Target.closeTarget", { targetId: targets[0].targetId });
    }
    await until(
      async () => (await workerTargets()).length,
      (count) => count === 0,
      "旧 Worker 已停止",
      15000
    );
    const restarted = await until(
      async () => {
        await message(popup, { type: "GET_ALL_TAB_MEDIA" }).catch(() => null);
        if ((await workerTargets()).length === 0) return null;
        const workers = session.context.serviceWorkers().filter((item) =>
          item.url().startsWith(`chrome-extension://${session.extensionId}/`)
        );
        for (const worker of workers) {
          try {
            if ((await worker.evaluate(() => 1)) === 1) return worker;
          } catch {
            // 旧句柄已失效，继续等待新 Worker 句柄。
          }
        }
        return null;
      },
      Boolean,
      "Worker 重新启动",
      30000
    );
    await control.detach().catch(() => {});
    const afterSession = await until(
      async () => message(popup, { type: "GET_ALL_TAB_MEDIA" }),
      (value) => value?.ok === true && typeof value.sessionStartedAt === "number",
      "重启后快照可查询",
      30000
    );
    const afterTasks = (await unifiedTasks(popup)).map((task) => task.id).sort();
    const afterShared = await downloadsFor(popup, sharedUrl);
    await showAllTabs(popup, { refresh: true });
    const resetNotice = await popup.waitForFunction(
      () => {
        const hint = document.querySelector("[data-all-tabs-empty]");
        const text = hint?.textContent ?? "";
        return /本会话检测结果已重置|session were reset/i.test(text) ? text : false;
      },
      undefined,
      { timeout: 15000 }
    ).then((handle) => handle.jsonValue()).catch(() => "");
    check(
      "Q2-7",
      "Worker 重启后快照清空、sessionStartedAt 更新，UI 提示本会话结果已重置",
      restarted !== null && afterSession.tabs.length === 0 &&
        afterSession.sessionStartedAt > beforeSession &&
        /本会话检测结果已重置|session were reset/i.test(String(resetNotice)),
      JSON.stringify({ stopMethod, beforeSession, afterSession: afterSession.sessionStartedAt, tabs: afterSession.tabs.length, resetNotice })
    );
    check(
      "Q2-8",
      "Worker 重启后任务与原生下载不重复（任务 ID 集合与下载记录均不变）",
      JSON.stringify(beforeTasks) === JSON.stringify(afterTasks) &&
        beforeShared.length >= 1 &&
        JSON.stringify(beforeShared.map((item) => item.id)) ===
          JSON.stringify(afterShared.map((item) => item.id)),
      JSON.stringify({ beforeTasks, afterTasks, beforeShared, afterShared })
    );
    await shoot(popup, path.join(ARTIFACTS, `qa2-${channel}-worker-reset.png`));

    // 证据：本次浏览器版本与页面/分组信息
    fs.writeFileSync(
      path.join(ARTIFACTS, `qa2-${channel}-evidence.json`),
      JSON.stringify(
        {
          channel,
          browserVersion,
          extensionId: session.extensionId,
          downloadsPath,
          downloadIds: (await popup.evaluate(async () => (await chrome.downloads.search({})).map((item) => ({ id: item.id, url: item.url, filename: item.filename, state: item.state })))),
          taskIds: afterTasks,
        },
        null,
        2
      )
    );
    console.log(`证据目录：${ARTIFACTS}`);
  } catch (error) {
    check(`Q2-${channel}-FATAL`, `脚本执行（阶段 ${stage}）`, false, error?.stack ?? String(error));
    if (popup) await shoot(popup, path.join(ARTIFACTS, `qa2-${channel}-fatal.png`)).catch(() => {});
  } finally {
    await session?.context.close().catch(() => {});
    if (server) await closeServer(server).catch(() => {});
  }
}

const failed = finish();
console.log(`截图与证据：${ARTIFACTS}`);
process.exit(failed ? 1 : 0);
