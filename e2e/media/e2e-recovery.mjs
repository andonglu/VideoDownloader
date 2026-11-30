#!/usr/bin/env node
/**
 * V0.2.5-D3-D 异常与恢复端到端验收。
 *
 * 在 D3-B/C 的「真实服务 → 扩展下载 → 合并 → 导出 → 媒体校验」闭环之上，
 * 用测试服务器的故障注入验证下载引擎的异常处理与恢复能力：
 *
 *   R1 瞬时失败自动重试   分片前 2 次返回 500，重试后成功        （s1-ts）
 *   R2 请求超时后自动重试 分片首次请求挂起，超时后重试成功       （s2-fmp4）
 *   R3 失败后手动「重试」 分片重试耗尽→任务失败，手动重试只补缺片（s5-ts-aes）
 *   R4 浏览器重启恢复     下载中关闭浏览器，重启后任务停在「已暂停」，
 *                         点「继续」补齐剩余分片                  （s6-fmp4-aes）
 *
 * 每个场景使用不同样本，保证 Popup 里「当前页面卡片」与「下载任务（全部）」
 * 的 URL 唯一，便于精确定位。
 *
 * 断言维度：
 *   - 任务终态（completed / failed / paused）与完成分片数；
 *   - 卡片上的「已重试 N 次」提示；
 *   - 依据 `GET /__stats` 的逐路径命中计数，断言「重试 / 续传 / 恢复只补缺，
 *     不重复下载已完成分片」。
 *
 * 不改引擎：只做验证，若暴露缺陷按「先只记录，不改引擎」登记进报告「遗留项」。
 *
 * 前置：
 *   node e2e/media/generate.mjs   # 生成真实样本
 *   npm run build                 # 产出 dist/
 *
 * 运行：
 *   node e2e/media/e2e-recovery.mjs
 *   node e2e/media/e2e-recovery.mjs msedge
 *
 * 说明：FFmpeg / ffprobe 仅作开发与测试工具，不进入扩展运行时依赖。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  refreshFrom,
  shoot,
  createChecker,
} from "../lib.mjs";

import { startMediaServer } from "./server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const REPORTS = path.join(HERE, "reports");

const STATIC_PORT = 8088;
const MEDIA_PORT = 8099;
const STATIC_BASE = `http://localhost:${STATIC_PORT}`;
const MEDIA_BASE = `http://localhost:${MEDIA_PORT}/samples`;
const TEST_PAGE = "/hls-network-test.html";

// 超时重试场景需要等引擎的单分片超时（默认 20s），这里放宽整体等待。
const DOWNLOAD_TIMEOUT = 30_000;
const TIMEOUT_BUDGET = 90_000;

// ---------- 参数解析 ----------

const argv = process.argv.slice(2);
const CHANNEL = argv[0] || process.env.VD_BROWSER_CHANNEL || undefined;
const SHOT_SUFFIX = CHANNEL ? `-${CHANNEL}` : "";

// ---------- 前置检查 ----------

if (!fs.existsSync(DIST)) {
  console.error("未找到 dist/，请先执行：npm run build");
  process.exit(2);
}

const manifestPath = path.join(HERE, "manifest.json");
if (!fs.existsSync(manifestPath)) {
  console.error("未找到 e2e/media/manifest.json，请先执行：node e2e/media/generate.mjs");
  process.exit(2);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

function sampleEntry(id) {
  const entry = manifest.samples.find((s) => s.id === id);
  if (!entry) {
    console.error(`未找到样本 ${id}，请先执行：node e2e/media/generate.mjs`);
    process.exit(2);
  }
  return entry;
}

// 场景定义：每个场景一个样本，故障 URL 唯一。
const SCENARIOS = [
  {
    id: "R1-瞬时失败重试",
    title: "分片前 2 次返回 500，自动重试后成功",
    kind: "retry",
    sampleId: "s1-ts",
    faultUrl: "/samples/s1-ts/seg001.ts",
    fault: { fail: 2, status: 500 },
  },
  {
    id: "R2-超时重试",
    title: "分片首次请求挂起，超时后自动重试成功",
    kind: "timeout",
    sampleId: "s2-fmp4",
    faultUrl: "/samples/s2-fmp4/seg001.m4s",
    fault: { hang: 1 },
  },
  {
    id: "R3-失败后手动续传",
    title: "分片重试耗尽→任务失败，手动「重试」只补缺片",
    kind: "resume",
    sampleId: "s5-ts-aes",
    faultUrl: "/samples/s5-ts-aes/seg001.ts",
    fault: { fail: 99, status: 500 },
  },
];

const RESTART_SCENARIO = {
  id: "R4-浏览器重启恢复",
  title: "下载中关闭浏览器，重启后停在已暂停，点继续补齐",
  kind: "restart",
  sampleId: "s6-fmp4-aes",
  faultUrl: "/samples/s6-fmp4-aes/seg001.m4s",
  fault: { hang: 99 },
};

// ---------- 页面内自包含函数（不捕获 Node 变量） ----------

/** 点击当前页面卡片区的下载按钮 */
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

/** 点击指定卡片上的「继续 / 重试」按钮 */
function clickResumeFn({ sel, urlSel, frag }) {
  const card = [...document.querySelectorAll(sel)].find((c) =>
    c.querySelector(urlSel)?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".hls-download-resume");
  if (!(btn instanceof HTMLButtonElement)) return "missing";
  if (btn.disabled) return "disabled";
  btn.click();
  return "clicked";
}

/** 读取指定卡片的 HLS 下载状态 */
function readStateFn({ sel, urlSel, frag }) {
  const card = [...document.querySelectorAll(sel)].find((c) =>
    c.querySelector(urlSel)?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");
  if (!el) return null;
  return {
    taskId: card.getAttribute("data-task-id") ?? "",
    status: el.getAttribute("data-task-status"),
    mergeStatus: el.getAttribute("data-merge-status"),
    exportStatus: el.getAttribute("data-export-status"),
    text: (el.textContent ?? "").trim(),
  };
}

/** 清空扩展下载历史（避免产物堆积） */
function eraseAllDownloadsFn() {
  return chrome.downloads
    .search({})
    .then((items) =>
      Promise.all(items.map((i) => chrome.downloads.erase({ id: i.id }))).then(
        () => items.length
      )
    );
}

// ---------- 定位器 ----------

/** 当前页面卡片 */
const cardLoc = (frag) => ({
  sel: ".video-card",
  urlSel: ".video-url",
  frag,
});

/** 「下载任务（全部）」列表条目 */
const globalLoc = (frag) => ({
  sel: ".download-task",
  urlSel: ".download-task-url",
  frag,
});

// ---------- Node 侧等待工具 ----------

async function waitForAttr(popup, loc, attribute, value, timeout = DOWNLOAD_TIMEOUT) {
  try {
    await popup.waitForFunction(
      ({ sel, urlSel, frag, a, v }) => {
        const card = [...document.querySelectorAll(sel)].find((c) =>
          c.querySelector(urlSel)?.textContent?.includes(frag)
        );
        const el = card?.querySelector(".hls-download");
        if (!el) return false;
        return v ? el.getAttribute(a) === v : !!el.getAttribute(a);
      },
      { sel: loc.sel, urlSel: loc.urlSel, frag: loc.frag, a: attribute, v: value },
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function waitForDownloadReady(popup, loc, timeout = 25_000) {
  try {
    await popup.waitForFunction(
      ({ sel, urlSel, frag }) => {
        const card = [...document.querySelectorAll(sel)].find((c) =>
          c.querySelector(urlSel)?.textContent?.includes(frag)
        );
        const btn = card?.querySelector(".download-btn");
        return btn instanceof HTMLButtonElement && !btn.disabled;
      },
      { sel: loc.sel, urlSel: loc.urlSel, frag: loc.frag },
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

// ---------- 辅助 ----------

/** manifest 相对路径 → 服务 URL */
const toUrl = (relPath) => `${MEDIA_BASE}/${relPath.replace(/^samples\//, "")}`;
/** manifest 相对路径 → 卡片匹配片段 */
const toFrag = (relPath) => `/${relPath.replace(/^samples\//, "")}`;

/** 统计播放列表的分片数（#EXTINF 行数） */
function countExtinf(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.split(/\r?\n/).filter((line) => line.startsWith("#EXTINF")).length;
  } catch {
    return 0;
  }
}

/** 该样本的媒体分片 URL 列表（用于命中计数断言） */
function segmentUrls(entry) {
  return entry.files
    .map((f) => f.path)
    .filter((p) => /\.(ts|m4s|mp4)$/i.test(p))
    .map((p) => `/${p}`);
}

/** 命中快照（只保留关注的 URL） */
function snapshotHits(hits, urls) {
  const out = {};
  for (const url of urls) out[url] = hits[url] ?? 0;
  return out;
}

/** 注入一条故障规则（计数从 0 起） */
function setFault(media, url, rule) {
  media.faults.set(url, { failed: 0, hung: 0, ...rule });
}

/** 解除某条故障（保留已触发计数） */
function clearFault(media, url) {
  const rule = media.faults.get(url);
  if (rule) {
    rule.fail = 0;
    rule.hang = 0;
  }
}

function stamp() {
  return new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "-")
    .slice(0, 19);
}

// ---------- 主流程 ----------

const { check, finish, results } = createChecker();
fs.mkdirSync(ARTIFACTS, { recursive: true });
fs.mkdirSync(REPORTS, { recursive: true });

console.log("--- 启动服务 ---");

const staticServer = await startStaticServer({ root: ROOT, port: STATIC_PORT });
console.log(`静态服务（测试页）：${STATIC_BASE}${TEST_PAGE}`);

const media = await startMediaServer({ port: MEDIA_PORT });
console.log(`媒体服务（真实样本）：${MEDIA_BASE}/`);

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-e2e-d3d-"));

let session = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
  userDataDir,
  channel: CHANNEL,
});

console.log("extension id:", session.extensionId, "\n");

let testPage = await session.context.newPage();
await testPage.goto(`${STATIC_BASE}${TEST_PAGE}`, { waitUntil: "load" });

let popup = await openPopup(session.context, session.extensionId);

const scenarios = [];
let fatal = null;

/** 让测试页请求真实播放列表并触发扩展检测 */
async function detect(sampleUrl) {
  await testPage.bringToFront();
  await testPage.evaluate(
    (u) => fetch(u, { mode: "no-cors" }).catch(() => {}),
    sampleUrl
  );
  await testPage.waitForTimeout(400);
  await refreshFrom(popup, testPage);
}

/** 重置计数与下载历史 */
async function reset(media, popup) {
  media.stats.hits = {};
  media.stats.requests = 0;
  await popup.evaluate(eraseAllDownloadsFn).catch(() => {});
}

try {
  for (const scenario of SCENARIOS) {
    console.log(`--- ${scenario.id} ---`);

    const entry = sampleEntry(scenario.sampleId);
    const entryRel = entry.master ?? entry.targets[0].playlist;
    const mediaUrl = toUrl(entryRel);
    const frag = toFrag(entryRel);
    const segUrls = segmentUrls(entry);
    const videoSource = path.join(HERE, entry.targets[0].playlist);
    const videoSegments = countExtinf(videoSource);

    await reset(media, popup);
    setFault(media, scenario.faultUrl, scenario.fault);

    // 检测
    await detect(mediaUrl);
    const ready = await waitForDownloadReady(popup, cardLoc(frag));
    check(
      `${scenario.id} 检测`,
      "测试页请求真实播放列表后，Popup 出现可下载的 HLS 卡片",
      ready,
      JSON.stringify({ mediaUrl, frag })
    );

    // 点击下载
    const click = ready ? await popup.evaluate(clickDownloadFn, frag) : "missing";

    const detail = {
      id: scenario.id,
      title: scenario.title,
      kind: scenario.kind,
      sampleId: scenario.sampleId,
      mediaUrl,
      videoSegments,
      faultUrl: scenario.faultUrl,
      fault: scenario.fault,
      download: { click },
    };

    if (scenario.kind === "resume") {
      // 失败 → 手动重试
      const failedReached = await waitForAttr(
        popup,
        cardLoc(frag),
        "data-task-status",
        "failed",
        DOWNLOAD_TIMEOUT
      );
      const failedState = await popup.evaluate(readStateFn, cardLoc(frag));
      const hitsAfterFailure = snapshotHits(media.stats.hits, segUrls);

      const failedSeg = scenario.faultUrl.replace(/^\/samples\//, "");
      const failedHits = hitsAfterFailure[scenario.faultUrl] ?? 0;
      const othersOk = segUrls
        .filter((u) => u !== scenario.faultUrl)
        .every((u) => (hitsAfterFailure[u] ?? 0) === 1);

      check(
        `${scenario.id} 失败标记`,
        "分片重试耗尽后任务标记为失败，仅该分片未完成",
        failedReached && failedState?.status === "failed" && failedHits >= 4 && othersOk,
        JSON.stringify({
          status: failedState?.status ?? null,
          text: failedState?.text ?? "",
          failedSeg,
          failedHits,
          hitsAfterFailure,
        })
      );

      await shoot(
        popup,
        path.join(ARTIFACTS, `d3d-${scenario.id}-failed${SHOT_SUFFIX}.png`)
      );

      // 清除故障 → 手动重试
      clearFault(media, scenario.faultUrl);
      const resumeClick = await popup.evaluate(clickResumeFn, cardLoc(frag));
      const completed = await waitForAttr(
        popup,
        cardLoc(frag),
        "data-task-status",
        "completed",
        DOWNLOAD_TIMEOUT
      );
      const doneState = await popup.evaluate(readStateFn, cardLoc(frag));
      const hitsAfterResume = snapshotHits(media.stats.hits, segUrls);

      const othersUnchanged = segUrls
        .filter((u) => u !== scenario.faultUrl)
        .every((u) => hitsAfterResume[u] === hitsAfterFailure[u]);
      const failedAdded = (hitsAfterResume[scenario.faultUrl] ?? 0) > failedHits;

      detail.failure = { status: failedState?.status ?? null, text: failedState?.text ?? "" };
      detail.resume = { click: resumeClick, status: doneState?.status ?? null, text: doneState?.text ?? "" };
      detail.hitsAfterFailure = hitsAfterFailure;
      detail.hitsAfterResume = hitsAfterResume;

      check(
        `${scenario.id} 续传补齐`,
        "手动「重试」只重下缺失分片，已完成分片不重复下载",
        resumeClick === "clicked" &&
          completed &&
          doneState?.status === "completed" &&
          doneState.text.includes(`${videoSegments}/${videoSegments}`) &&
          othersUnchanged &&
          failedAdded,
        JSON.stringify({
          resumeClick,
          status: doneState?.status ?? null,
          text: doneState?.text ?? "",
          othersUnchanged,
          failedHits: failedHits,
          failedHitsAfter: hitsAfterResume[scenario.faultUrl] ?? 0,
        })
      );

      await shoot(
        popup,
        path.join(ARTIFACTS, `d3d-${scenario.id}-resumed${SHOT_SUFFIX}.png`)
      );

      scenarios.push(detail);
      console.log("");
      continue;
    }

    // retry / timeout：等待自动重试后完成
    const budget = scenario.kind === "timeout" ? TIMEOUT_BUDGET : DOWNLOAD_TIMEOUT;
    const completed = await waitForAttr(
      popup,
      cardLoc(frag),
      "data-task-status",
      "completed",
      budget
    );
    const state = await popup.evaluate(readStateFn, cardLoc(frag));
    const hitsAfter = snapshotHits(media.stats.hits, segUrls);

    const retryShown = (state?.text ?? "").includes("已重试");
    const failedUrlHits = hitsAfter[scenario.faultUrl] ?? 0;
    const othersOk = segUrls
      .filter((u) => u !== scenario.faultUrl)
      .every((u) => (hitsAfter[u] ?? 0) === 1);

    detail.download = {
      click,
      status: state?.status ?? null,
      text: state?.text ?? "",
    };
    detail.hitsAfterDownload = hitsAfter;

    check(
      `${scenario.id} 自动重试`,
      scenario.kind === "timeout"
        ? "分片请求超时后自动重试并成功，任务完成"
        : "分片瞬时失败后自动重试并成功，任务完成",
      click === "clicked" &&
        completed &&
        state?.status === "completed" &&
        state.text.includes(`${videoSegments}/${videoSegments}`) &&
        retryShown &&
        failedUrlHits >= 2 &&
        othersOk,
      JSON.stringify({
        click,
        status: state?.status ?? null,
        text: state?.text ?? "",
        retryShown,
        faultHits: failedUrlHits,
        hitsAfter,
      })
    );

    await shoot(
      popup,
      path.join(ARTIFACTS, `d3d-${scenario.id}-completed${SHOT_SUFFIX}.png`)
    );

    scenarios.push(detail);
    console.log("");
  }

  // ---------- R4：浏览器重启恢复 ----------

  {
    const scenario = RESTART_SCENARIO;
    console.log(`--- ${scenario.id} ---`);

    const entry = sampleEntry(scenario.sampleId);
    const entryRel = entry.master ?? entry.targets[0].playlist;
    const mediaUrl = toUrl(entryRel);
    const frag = toFrag(entryRel);
    const segUrls = segmentUrls(entry);
    const videoSource = path.join(HERE, entry.targets[0].playlist);
    const videoSegments = countExtinf(videoSource);

    await reset(media, popup);
    setFault(media, scenario.faultUrl, scenario.fault);

    await detect(mediaUrl);
    const ready = await waitForDownloadReady(popup, cardLoc(frag));
    check(
      `${scenario.id} 检测`,
      "测试页请求真实播放列表后，Popup 出现可下载的 HLS 卡片",
      ready,
      JSON.stringify({ mediaUrl, frag })
    );

    const click = ready ? await popup.evaluate(clickDownloadFn, frag) : "missing";

    // 两个分片很快完成、第三个（故障分片）长时间挂起 → 任务保持「下载中」2/3
    const midway = await popup
      .waitForFunction(
        ({ sel, urlSel, frag: f, done, total }) => {
          const node = [...document.querySelectorAll(sel)].find((c) =>
            c.querySelector(urlSel)?.textContent?.includes(f)
          );
          const el = node?.querySelector(".hls-download");
          if (!el) return false;
          return (
            el.getAttribute("data-task-status") === "downloading" &&
            (el.textContent ?? "").includes(`${done}/${total}`)
          );
        },
        {
          sel: cardLoc(frag).sel,
          urlSel: cardLoc(frag).urlSel,
          frag,
          done: videoSegments - 1,
          total: videoSegments,
        },
        { timeout: 25_000 }
      )
      .then(() => true)
      .catch(() => false);

    const beforeState = await popup.evaluate(readStateFn, cardLoc(frag));
    const hitsBeforeRestart = snapshotHits(media.stats.hits, segUrls);

    check(
      `${scenario.id} 重启前下载中`,
      `关闭浏览器前任务处于「下载中」（${videoSegments - 1}/${videoSegments}）`,
      midway && beforeState?.status === "downloading",
      JSON.stringify({
        click,
        status: beforeState?.status ?? null,
        text: beforeState?.text ?? "",
        hitsBeforeRestart,
      })
    );

    // 关闭浏览器（持久化上下文），模拟彻底退出
    await popup.close().catch(() => {});
    await testPage.close().catch(() => {});
    await session.context.close();

    // 用同一 userDataDir 重启扩展
    session = await launchExtension({
      dist: DIST,
      browsersPath: path.join(ROOT, ".pw-browsers"),
      userDataDir,
      channel: CHANNEL,
    });

    testPage = await session.context.newPage();
    await testPage.goto(`${STATIC_BASE}${TEST_PAGE}`, { waitUntil: "load" });
    popup = await openPopup(session.context, session.extensionId);

    // 触发 Popup 拉取「下载任务（全部）」
    await detect(mediaUrl);

    const restored = await waitForAttr(
      popup,
      globalLoc(frag),
      "data-task-status",
      "paused",
      DOWNLOAD_TIMEOUT
    );
    const pausedState = await popup.evaluate(readStateFn, globalLoc(frag));
    const hitsAfterRestart = snapshotHits(media.stats.hits, segUrls);

    check(
      `${scenario.id} 重启后已暂停`,
      "重启后任务仍可见，且归一化为「已暂停」并保留已完成分片",
      restored &&
        pausedState?.status === "paused" &&
        pausedState.text.includes(`${videoSegments - 1}/${videoSegments}`) &&
        JSON.stringify(hitsAfterRestart) === JSON.stringify(hitsBeforeRestart),
      JSON.stringify({
        status: pausedState?.status ?? null,
        text: pausedState?.text ?? "",
        hitsAfterRestart,
      })
    );

    await shoot(
      popup,
      path.join(ARTIFACTS, `d3d-${scenario.id}-paused${SHOT_SUFFIX}.png`)
    );

    // 清除故障 → 点「继续」，只补缺片
    clearFault(media, scenario.faultUrl);
    const resumeClick = await popup.evaluate(clickResumeFn, globalLoc(frag));
    const completed = await waitForAttr(
      popup,
      globalLoc(frag),
      "data-task-status",
      "completed",
      DOWNLOAD_TIMEOUT
    );
    const doneState = await popup.evaluate(readStateFn, globalLoc(frag));
    const hitsAfterResume = snapshotHits(media.stats.hits, segUrls);

    const othersUnchanged = segUrls
      .filter((u) => u !== scenario.faultUrl)
      .every((u) => hitsAfterResume[u] === hitsAfterRestart[u]);

    check(
      `${scenario.id} 恢复补齐`,
      "重启后点「继续」补下剩余分片并完成，已完成分片不重复下载",
      resumeClick === "clicked" &&
        completed &&
        doneState?.status === "completed" &&
        doneState.text.includes(`${videoSegments}/${videoSegments}`) &&
        othersUnchanged,
      JSON.stringify({
        resumeClick,
        status: doneState?.status ?? null,
        text: doneState?.text ?? "",
        othersUnchanged,
        hitsAfterResume,
      })
    );

    await shoot(
      popup,
      path.join(ARTIFACTS, `d3d-${scenario.id}-resumed${SHOT_SUFFIX}.png`)
    );

    scenarios.push({
      id: scenario.id,
      title: scenario.title,
      kind: scenario.kind,
      sampleId: scenario.sampleId,
      mediaUrl,
      videoSegments,
      faultUrl: scenario.faultUrl,
      fault: scenario.fault,
      download: { click },
      beforeRestart: { status: beforeState?.status ?? null, text: beforeState?.text ?? "" },
      afterRestart: { status: pausedState?.status ?? null, text: pausedState?.text ?? "" },
      resume: { click: resumeClick, status: doneState?.status ?? null, text: doneState?.text ?? "" },
      hitsBeforeRestart,
      hitsAfterRestart,
      hitsAfterResume,
    });

    console.log("");
  }
} catch (error) {
  fatal = error;
  console.error("\n执行中断：", error);
} finally {
  const failed = finish(path.join(ARTIFACTS, `report-d3d${SHOT_SUFFIX}.json`));

  writeReport({
    stage: "V0.2.5-D3-D",
    kind: "e2e-recovery",
    generatedAt: new Date().toISOString(),
    ffmpeg: manifest.ffmpeg,
    browser: CHANNEL ?? "chromium(playwright)",
    mediaServer: MEDIA_BASE,
    scenarios,
    fatal: fatal ? String(fatal) : null,
    checks: results,
  });

  try {
    popup && (await popup.evaluate(eraseAllDownloadsFn).catch(() => {}));
  } catch {
    // 忽略清理失败
  }

  await popup?.close().catch(() => {});
  await testPage?.close().catch(() => {});
  await session.context.close();

  // 故障注入可能留下挂起的连接，先强制关闭再关服务，避免收尾卡住
  try {
    media.server.closeAllConnections?.();
  } catch {
    // 忽略
  }
  await media.close();
  await closeServer(staticServer);

  console.log("\n截图与检查报告：" + ARTIFACTS);
  console.log("测试报告：" + path.join(REPORTS, "d3d.{json,md}"));

  process.exit(failed || fatal ? 1 : 0);
}

// ---------- 报告生成 ----------

function writeReport(report) {
  const checks = report.checks;
  const failedChecks = checks.filter((c) => !c.pass);

  const stampValue = stamp();
  const json = { ...report, passed: checks.length - failedChecks.length, total: checks.length };
  fs.writeFileSync(
    path.join(REPORTS, `d3d-${stampValue}.json`),
    JSON.stringify(json, null, 2) + "\n"
  );
  fs.writeFileSync(
    path.join(REPORTS, "d3d.json"),
    JSON.stringify(json, null, 2) + "\n"
  );

  const lines = [
    "# D3-D 异常与恢复端到端测试报告",
    "",
    `- 生成时间：${report.generatedAt}`,
    `- 扩展版本：V0.2.5`,
    `- 浏览器：${report.browser}`,
    `- FFmpeg：${report.ffmpeg}`,
    `- 覆盖场景：${report.scenarios.map((s) => s.id).join("、") || "（无）"}`,
    `- 检查结果：${checks.length - failedChecks.length}/${checks.length} 通过`,
    "",
    "## 一、检查汇总",
    "",
    "| 编号 | 检查项 | 结果 | 说明 |",
    "| --- | --- | --- | --- |",
    ...checks.map(
      (c) => `| ${c.id} | ${c.name} | ${c.pass ? "通过" : "**失败**"} | ${c.detail} |`
    ),
    "",
    "## 二、场景明细",
    "",
  ];

  for (const scenario of report.scenarios) {
    lines.push(
      `### ${scenario.id}：${scenario.title}`,
      "",
      "| 项目 | 值 |",
      "| --- | --- |",
      `| 样本 | \`${scenario.sampleId}\`（${scenario.videoSegments} 分片） |`,
      `| 媒体 URL | \`${scenario.mediaUrl}\` |`,
      `| 故障注入 | \`${scenario.faultUrl}\` → ${JSON.stringify(scenario.fault)} |`,
      `| 下载点击 | ${scenario.download.click} |`,
      ""
    );

    if (scenario.kind === "resume") {
      lines.push(
        "| 阶段 | 状态 | 卡片文案 |",
        "| --- | --- | --- |",
        `| 失败后 | ${scenario.failure?.status ?? "-"} | ${scenario.failure?.text ?? "-"} |`,
        `| 手动重试后 | ${scenario.resume?.status ?? "-"} | ${scenario.resume?.text ?? "-"} |`,
        "",
        hitsTable(scenario.hitsAfterFailure, scenario.hitsAfterResume),
        ""
      );
    } else if (scenario.kind === "restart") {
      lines.push(
        "| 阶段 | 状态 | 卡片文案 |",
        "| --- | --- | --- |",
        `| 重启前 | ${scenario.beforeRestart?.status ?? "-"} | ${scenario.beforeRestart?.text ?? "-"} |`,
        `| 重启后 | ${scenario.afterRestart?.status ?? "-"} | ${scenario.afterRestart?.text ?? "-"} |`,
        `| 点继续后 | ${scenario.resume?.status ?? "-"} | ${scenario.resume?.text ?? "-"} |`,
        "",
        hitsTable(scenario.hitsAfterRestart, scenario.hitsAfterResume),
        ""
      );
    } else {
      lines.push(
        "| 阶段 | 状态 | 卡片文案 |",
        "| --- | --- | --- |",
        `| 下载完成 | ${scenario.download.status ?? "-"} | ${scenario.download.text ?? "-"} |`,
        "",
        hitsTable(null, scenario.hitsAfterDownload),
        ""
      );
    }
  }

  lines.push(
    "## 三、遗留项",
    "",
    failedChecks.length
      ? [
          "以下失败项按「先只记录，不改引擎」原则登记，修复另开阶段：",
          "",
          ...failedChecks.map((c) => `- \`${c.id}\` ${c.name}：${c.detail}`),
        ].join("\n")
      : "- 无（全部通过）",
    ""
  );

  const markdown = lines.join("\n");
  fs.writeFileSync(path.join(REPORTS, "d3d.md"), markdown);
  fs.writeFileSync(path.join(REPORTS, `d3d-${stampValue}.md`), markdown);
}

/** 命中次数表；after 为 null 时只展示一列 */
function hitsTable(before, after) {
  const urls = Object.keys(after ?? before ?? {});
  if (before) {
    return [
      "分片命中次数（`GET /__stats`）：",
      "",
      "| 分片 URL | 变更前命中 | 变更后命中 |",
      "| --- | --- | --- |",
      ...urls.map((u) => `| \`${u}\` | ${before[u] ?? 0} | ${after[u] ?? 0} |`),
    ].join("\n");
  }
  return [
    "分片命中次数（`GET /__stats`）：",
    "",
    "| 分片 URL | 命中 |",
    "| --- | --- |",
    ...urls.map((u) => `| \`${u}\` | ${after[u] ?? 0} |`),
  ].join("\n");
}
