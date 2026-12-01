#!/usr/bin/env node
/**
 * V0.2.5-D3-E 人工播放辅助。
 *
 * 复用 D3-B/C 的闭环，把 9 组样本经扩展「下载 → 合并 → 导出」后的产物
 * **另存为带真实扩展名的文件**到 `e2e/artifacts/playback/<样本>/`，供人工用
 * VLC / Chrome / Edge / PotPlayer 实际播放核验，并产出待填的人工播放记录。
 *
 * 重跑时会**保留 `reports/playback.json` 中已填写的人工播放结果**（按样本 id 合并），
 * 避免因新增样本或修正产物而清空人工结论。
 *
 * Playwright 会接管扩展的下载路径（临时目录里的 GUID 无扩展名文件），
 * 本脚本按内容（ffprobe）区分视频 / 音轨产物，再按扩展侧声明的导出名
 * （卡片 `data-export-filename` / `data-audio-export-filename`）另存一份。
 *
 * 只做辅助：不改引擎，不做断言；若产物本身有问题，按「先只记录，不改引擎」
 * 记入 `reports/playback.json` 的 notes 字段。
 *
 * 前置：
 *   node e2e/media/generate.mjs   # 生成真实样本（未生成会提示）
 *   npm run build                 # 产出 dist/
 *
 * 运行：
 *   node e2e/media/playback.mjs                       # 全部 9 组样本
 *   node e2e/media/playback.mjs msedge                # 系统 Microsoft Edge
 *   node e2e/media/playback.mjs --only s1-ts,s3-fmp4-audio
 *
 * 产物：
 *   e2e/artifacts/playback/<样本>/<导出名>            人工播放用的产物文件
 *   e2e/media/reports/playback.json                   机器可读的产物清单与待填结果
 *   e2e/media/reports/playback.md                     人工播放记录（表格）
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
  createChecker,
} from "../lib.mjs";

import { startMediaServer } from "./server.mjs";
import { probeMedia } from "./verify.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const DIST = path.join(ROOT, "dist");
const PLAYBACK = path.join(ROOT, "e2e", "artifacts", "playback");
const REPORTS = path.join(HERE, "reports");

const STATIC_PORT = 8088;
const MEDIA_PORT = 8099;
const STATIC_BASE = `http://localhost:${STATIC_PORT}`;
const MEDIA_BASE = `http://localhost:${MEDIA_PORT}/samples`;
const TEST_PAGE = "/hls-network-test.html";

// 与 e2e.mjs 一致：audioMode 决定音轨处理方式与产物扩展名
const SAMPLES = [
  { id: "s1-ts", audioMode: "in-band", videoExt: "ts" },
  { id: "s2-fmp4", audioMode: "in-band", videoExt: "mp4" },
  { id: "s3-fmp4-audio", audioMode: "remux", videoExt: "mp4" },
  { id: "s4-ts-audio", audioMode: "separate", videoExt: "ts", audioExt: "ts" },
  { id: "s5-ts-aes", audioMode: "in-band", videoExt: "ts" },
  { id: "s6-fmp4-aes", audioMode: "in-band", videoExt: "mp4" },
  { id: "s7-fmp4-byterange", audioMode: "in-band", videoExt: "mp4" },
  { id: "s8-fmp4-cenc", audioMode: "in-band", videoExt: "mp4" },
  { id: "s9-fmp4-cenc-gpac", audioMode: "in-band", videoExt: "mp4" },
];

// ---------- 参数解析 ----------

const argv = process.argv.slice(2);
let only = null;
const onlyAt = argv.findIndex((a) => a === "--only");
if (onlyAt >= 0) {
  only = (argv[onlyAt + 1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  argv.splice(onlyAt, 2);
}
const CHANNEL = argv[0] || process.env.VD_BROWSER_CHANNEL || undefined;

const selected = only ? SAMPLES.filter((s) => only.includes(s.id)) : SAMPLES;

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

for (const sample of selected) {
  const entry = manifest.samples.find((s) => s.id === sample.id);
  const probePlaylist = entry?.master ?? entry?.targets?.[0]?.playlist;
  if (!entry || !probePlaylist || !fs.existsSync(path.join(HERE, probePlaylist))) {
    console.error(`未找到样本 ${sample.id}，请先执行：node e2e/media/generate.mjs`);
    process.exit(2);
  }
}

if (selected.length === 0) {
  console.error(`--only 未匹配到样本：${(only ?? []).join(",")}`);
  process.exit(2);
}

// ---------- 页面内自包含函数（不捕获 Node 变量） ----------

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

function clickCardMergeFn(frag) {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".hls-download-merge");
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
    mergeRemuxed: el.getAttribute("data-merge-remuxed"),
    exportStatus: el.getAttribute("data-export-status"),
    exportFilename: el.getAttribute("data-export-filename"),
    audioExportStatus: el.getAttribute("data-audio-export-status"),
    audioExportFilename: el.getAttribute("data-audio-export-filename"),
    text: (el.textContent ?? "").trim(),
  };
}

/** 读取扩展下载记录（filename 为绝对路径） */
function listDownloadsFn() {
  return chrome.downloads
    .search({ orderBy: ["-startTime"] })
    .then((items) =>
      items.map((i) => ({
        id: i.id,
        filename: i.filename,
        state: i.state,
        bytesReceived: i.bytesReceived,
        totalBytes: i.totalBytes,
        error: i.error,
      }))
    );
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

async function waitForCardAttr(popup, frag, attribute, value, timeout = 60000) {
  try {
    await popup.waitForFunction(
      ({ f, a, v }) => {
        const card = [...document.querySelectorAll(".video-card")].find((c) =>
          c.querySelector(".video-url")?.textContent?.includes(f)
        );
        const el = card?.querySelector(".hls-download");
        if (!el) return false;
        return v ? el.getAttribute(a) === v : !!el.getAttribute(a);
      },
      { f: frag, a: attribute, v: value },
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function waitForDownloadReady(popup, frag, timeout = 25000) {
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

// ---------- 辅助 ----------

const toUrl = (relPath) => `${MEDIA_BASE}/${relPath.replace(/^samples\//, "")}`;
const toFrag = (relPath) => `/${relPath.replace(/^samples\//, "")}`;

/** 安全的文件名（去掉路径分隔符等） */
function safeName(name, fallback) {
  const base = path.basename(String(name ?? "").trim());
  if (!base || base === "." || base === "..") return fallback;
  return base.replace(/[\\/:*?"<>|]/g, "_");
}

/**
 * 读取既有 `reports/playback.json` 中已填写的人工播放结果，按样本 id 索引。
 * 用于重跑时保留人工结论（新增样本或修正产物不应清空已填结果）。
 */
function loadPreviousResults() {
  const file = path.join(REPORTS, "playback.json");
  const map = new Map();
  if (!fs.existsSync(file)) return map;

  try {
    const prev = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const r of prev.records ?? []) {
      if (!r?.id) continue;
      map.set(r.id, {
        results: {
          vlc: r.results?.vlc ?? "",
          chrome: r.results?.chrome ?? "",
          edge: r.results?.edge ?? "",
          potplayer: r.results?.potplayer ?? "",
        },
        notes: r.notes ?? "",
      });
    }
  } catch (error) {
    console.warn(`读取既有 ${path.basename(file)} 失败，人工结果将被重建：${String(error)}`);
  }

  return map;
}

// ---------- 主流程 ----------

const { check, finish, results } = createChecker();
fs.mkdirSync(PLAYBACK, { recursive: true });
fs.mkdirSync(REPORTS, { recursive: true });

// 既有的人工播放结果（按样本 id），重跑时保留
const previousResults = loadPreviousResults();

console.log("--- 启动服务 ---");

const staticServer = await startStaticServer({ root: ROOT, port: STATIC_PORT });
console.log(`静态服务（测试页）：${STATIC_BASE}${TEST_PAGE}`);

const media = await startMediaServer({ port: MEDIA_PORT });
console.log(`媒体服务（真实样本）：${MEDIA_BASE}/`);
console.log(`样本：${selected.map((s) => s.id).join("、")}\n`);

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-e2e-d3e-"));

const session = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
  userDataDir,
  channel: CHANNEL,
});

console.log("extension id:", session.extensionId, "\n");

const testPage = await session.context.newPage();
await testPage.goto(`${STATIC_BASE}${TEST_PAGE}`, { waitUntil: "load" });

const popup = await openPopup(session.context, session.extensionId);

const records = [];
let fatal = null;

try {
  for (const sample of selected) {
    console.log(`--- ${sample.id} ---`);

    const entry = manifest.samples.find((s) => s.id === sample.id);
    const detectedRel = entry.master ?? entry.targets[0].playlist;
    const videoTarget =
      entry.targets.find((t) => t.media.video) ?? entry.targets[0];

    const mediaUrl = toUrl(detectedRel);
    const frag = toFrag(detectedRel);

    const outDir = path.join(PLAYBACK, sample.id);
    fs.mkdirSync(outDir, { recursive: true });

    const prev = previousResults.get(sample.id);

    const record = {
      id: sample.id,
      title: entry.title,
      audioMode: sample.audioMode,
      mediaUrl,
      source: {
        video: videoTarget.playlist,
        audio:
          (entry.targets.find((t) => !t.media.video && t.media.audio) ?? null)
            ?.playlist ?? null,
      },
      outputs: { video: null, audio: null },
      results: {
        vlc: prev?.results.vlc ?? "",
        chrome: prev?.results.chrome ?? "",
        edge: prev?.results.edge ?? "",
        potplayer: prev?.results.potplayer ?? "",
      },
      notes: prev?.notes ?? "",
    };

    // 每个样本独立：清零服务器计数、清空下载历史
    media.stats.hits = {};
    media.stats.requests = 0;
    await popup.evaluate(eraseAllDownloadsFn).catch(() => {});

    // 1) 触发检测
    await testPage.bringToFront();
    await testPage.evaluate(
      (u) => fetch(u, { mode: "no-cors" }).catch(() => {}),
      mediaUrl
    );
    await testPage.waitForTimeout(400);
    await refreshFrom(popup, testPage);

    const ready = await waitForDownloadReady(popup, frag);
    check(
      `${sample.id} 检测`,
      "Popup 出现可下载的 HLS 卡片",
      ready,
      JSON.stringify({ mediaUrl, frag })
    );

    // 2) 下载
    const click = ready ? await popup.evaluate(clickDownloadFn, frag) : "missing";
    const completed = await waitForCardAttr(popup, frag, "data-task-status", "completed");

    // 3) 合并 + 导出
    const mergeClick = click === "clicked"
      ? await popup.evaluate(clickCardMergeFn, frag)
      : "missing";
    const saved = await waitForCardAttr(popup, frag, "data-export-status", "saved");
    const audioSaved =
      sample.audioMode === "separate"
        ? await waitForCardAttr(popup, frag, "data-audio-export-status", "saved")
        : true;

    const card = await popup.evaluate(readCardStateFn, frag);

    // 4) 取产物绝对路径，按内容区分视频 / 音轨，另存为带真实扩展名的文件
    const downloads = await popup.evaluate(listDownloadsFn);
    const present = downloads.filter((d) => d.filename && fs.existsSync(d.filename));
    const probed = present.map((d) => ({
      file: d.filename,
      size: fs.statSync(d.filename).size,
      probe: probeMedia(d.filename),
    }));

    const videoProduct =
      probed.find((p) => p.probe.ok && p.probe.media.video) ?? null;
    const audioProduct =
      probed.find(
        (p) => p.probe.ok && p.probe.media.audio && !p.probe.media.video
      ) ?? null;

    if (videoProduct) {
      const name = safeName(
        card?.exportFilename,
        `${sample.id}.${sample.videoExt}`
      );
      const dest = path.join(outDir, name);
      fs.copyFileSync(videoProduct.file, dest);
      record.outputs.video = {
        name,
        file: dest,
        size: videoProduct.size,
        media: videoProduct.probe.media,
      };
    }

    if (sample.audioMode === "separate" && audioProduct) {
      const name = safeName(
        card?.audioExportFilename,
        `${sample.id}.audio.${sample.audioExt}`
      );
      const dest = path.join(outDir, name);
      fs.copyFileSync(audioProduct.file, dest);
      record.outputs.audio = {
        name,
        file: dest,
        size: audioProduct.size,
        media: audioProduct.probe.media,
      };
    }

    const ok =
      click === "clicked" &&
      completed &&
      mergeClick === "clicked" &&
      saved &&
      audioSaved &&
      !!record.outputs.video &&
      (sample.audioMode !== "separate" || !!record.outputs.audio);

    check(
      `${sample.id} 产物另存`,
      "下载 → 合并 → 导出成功，产物已另存到 playback 目录",
      ok,
      JSON.stringify({
        mergeStatus: card?.mergeStatus ?? null,
        exportStatus: card?.exportStatus ?? null,
        remuxed: card?.mergeRemuxed ?? null,
        video: record.outputs.video?.file ?? null,
        audio: record.outputs.audio?.file ?? null,
      })
    );

    records.push(record);
    console.log("");
  }
} catch (error) {
  fatal = error;
  console.error("\n执行中断：", error);
} finally {
  const failed = finish();

  writePlayback(records, { channel: CHANNEL, fatal });

  await popup.evaluate(eraseAllDownloadsFn).catch(() => {});
  await popup.close().catch(() => {});
  await testPage.close().catch(() => {});
  await session.context.close();
  await media.close();
  await closeServer(staticServer);

  console.log("\n人工播放产物目录：" + PLAYBACK);
  console.log("人工播放记录：" + path.join(REPORTS, "playback.md"));

  process.exit(failed || fatal ? 1 : 0);
}

// ---------- 记录生成 ----------

function writePlayback(records, { channel, fatal }) {
  const json = {
    stage: "V0.2.5-D3-E",
    kind: "playback",
    generatedAt: new Date().toISOString(),
    browser: channel ?? "chromium(playwright)",
    playbackDir: PLAYBACK,
    fatal: fatal ? String(fatal) : null,
    records,
  };

  fs.writeFileSync(
    path.join(REPORTS, "playback.json"),
    JSON.stringify(json, null, 2) + "\n"
  );

  const lines = [
    "# D3-E 人工播放记录",
    "",
    `- 生成时间：${json.generatedAt}`,
    `- 浏览器（产物来源）：${json.browser}`,
    `- 产物目录：\`e2e/artifacts/playback/<样本>/\``,
    "",
    "> 用 VLC / Chrome / Edge / PotPlayer 播放下列文件，把结果填入 `reports/playback.json` 的",
    "> `results` 字段（`vlc` / `chrome` / `edge` / `potplayer`，取值：`通过` / `失败` / `未测`），",
    "> 并可在 `notes` 记录画面 / 声音 / 拖动 / 时长。填好后运行",
    "> `node e2e/media/archive.mjs` 会把结果并入 `reports-summary.md`。",
    "",
    "## 产物清单",
    "",
  ];

  for (const r of records) {
    lines.push(
      `### ${r.id}：${r.title}`,
      "",
      `- 处理方式：${r.audioMode}`,
      `- 视频源：\`${r.source.video}\``,
      r.source.audio ? `- 独立音轨源：\`${r.source.audio}\`` : null,
      "",
      "| 产物 | 文件 | 大小 | 媒体 |",
      "| --- | --- | --- | --- |",
      productRow("视频", r.outputs.video),
      productRow("音轨", r.outputs.audio),
      "",
      "| 播放器 | 结果 | 说明 |",
      "| --- | --- | --- |",
      `| VLC | ${r.results.vlc || "未测"} | ${r.notes || ""} |`,
      `| Chrome | ${r.results.chrome || "未测"} |  |`,
      `| Edge | ${r.results.edge || "未测"} |  |`,
      `| PotPlayer | ${r.results.potplayer || "未测"} |  |`,
      ""
    );
  }

  fs.writeFileSync(
    path.join(REPORTS, "playback.md"),
    lines.filter((l) => l !== null).join("\n")
  );
}

function productRow(label, product) {
  if (!product) return `| ${label} | - | - | - |`;
  const m = product.media;
  const desc = m
    ? `${m.video ? `${m.video.codec_name} ${m.video.width}x${m.video.height}` : "无视频"} / ${
        m.audio ? `${m.audio.codec_name} ${m.audio.sample_rate}Hz ${m.audio.channels}ch` : "无音频"
      }`
    : "-";
  return `| ${label} | \`${product.name}\` | ${product.size} B | ${desc} |`;
}
