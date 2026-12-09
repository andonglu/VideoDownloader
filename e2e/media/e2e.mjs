#!/usr/bin/env node
/**
 * V0.2.5-D3-B/D3-C 真实媒体端到端验收。
 *
 * 把 D3-A 建设的真实素材 / 服务器 / 验证工具接进扩展的真实链路，跑通
 * 「真实服务 → 扩展下载 → 合并 → 导出 → 取产物绝对路径 → 媒体校验」闭环。
 *
 * 覆盖 9 种形态（D3-C 扩全 + SAMPLE-AES-CTR + 跨封装器 GPAC）：
 *   s1-ts             H.264 + AAC，MPEG-TS
 *   s2-fmp4           H.264 + AAC，fMP4（EXT-X-MAP + .m4s）
 *   s3-fmp4-audio     fMP4 视频 + 独立 AAC 音轨（复用为单个 MP4）
 *   s4-ts-audio       TS 视频 + 独立 AAC 音轨（导出视频 + 音轨两个文件）
 *   s5-ts-aes         AES-128 加密 MPEG-TS
 *   s6-fmp4-aes       AES-128 加密 fMP4
 *   s7-fmp4-byterange 带 EXT-X-BYTERANGE 的 fMP4（单文件多段）
 *   s8-fmp4-cenc      SAMPLE-AES-CTR（CENC）加密 fMP4
 *   s9-fmp4-cenc-gpac SAMPLE-AES-CTR 加密 fMP4（CENC，GPAC/MP4Box 封装）
 *
 * 断言维度：
 *   1. 测试页请求真实播放列表后，Popup 出现可下载的 HLS 卡片；
 *   2. 分片全部下载完成（completed/total；独立音轨另计）；
 *   3. 保存原格式：单轨 fMP4 直接流式保存，其他样本合并或复用后导出；
 *      导出不重复下载分片（依据 `GET /__stats` 的逐路径命中计数）；
 *   4. 经 `chrome.downloads.search()` 取产物**绝对路径**（按内容区分视频/音轨），
 *      交给 D3-A 的 `compareMedia()` / 音轨校验，断言媒体属性 + 完整解码。
 *
 * 缺陷处理原则：真实媒体若暴露下载 / 合并 / 解密缺陷，**先只记录，不改引擎**
 * ——写入报告与「遗留项」，修复另开阶段。
 *
 * 前置：
 *   node e2e/media/generate.mjs   # 生成真实样本（未生成会提示）
 *   npm run build                 # 产出 dist/
 *
 * 运行：
 *   node e2e/media/e2e.mjs                    # 全部样本，Playwright 自带 Chrome for Testing
 *   node e2e/media/e2e.mjs msedge             # 系统 Microsoft Edge
 *   node e2e/media/e2e.mjs --only s1-ts,s4-ts-audio   # 只跑指定样本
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
import {
  compareMedia,
  probeMedia,
  decodeCheck,
  checksMarkdown,
  summarizeText,
  PASS,
  FAIL,
} from "./verify.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const REPORTS = path.join(HERE, "reports");

// 测试页（仓库根目录的 HLS 检测测试页）与真实媒体分属两个服务；
// 测试页用 no-cors fetch 触发资源检测，媒体由支持 Range 的只读服务提供。
const STATIC_PORT = 8088;
const MEDIA_PORT = 8099;
const STATIC_BASE = `http://localhost:${STATIC_PORT}`;
const MEDIA_BASE = `http://localhost:${MEDIA_PORT}/samples`;
const TEST_PAGE = "/hls-network-test.html";

/**
 * 样本期望：
 * - audioMode  "in-band"（音视频同封装）/ "remux"（独立音轨复用为单 MP4）/
 *              "separate"（独立音轨单独导出）
 * - videoExt   视频产物扩展名（ts / mp4）
 * - audioExt   单独导出的音轨扩展名（仅 separate 需要）
 */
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
const SHOT_SUFFIX = CHANNEL ? `-${CHANNEL}` : "";

const selected = only
  ? SAMPLES.filter((s) => only.includes(s.id))
  : SAMPLES;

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

/** 点击卡片上的合并按钮 */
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

/** 读取卡片上的 HLS 下载状态属性 */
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
    audioStatus: el.getAttribute("data-audio-status"),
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

/** 清空扩展下载历史（便于每个样本只取本次产物） */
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

/** 等待卡片上的某个状态属性达到期望值 */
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

/** 等待卡片出现且下载按钮可用（HLS 解析完成、可选变体就绪） */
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

// ---------- 媒体校验辅助 ----------

/** 单独校验「音轨产物」（音频专用文件不含视频轨，无法走 compareMedia） */
function compareAudioOnly(sourceFile, outputFile) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  const source = probeMedia(sourceFile);
  const output = probeMedia(outputFile);

  add("源音轨可读取", source.ok ? PASS : FAIL, source.ok ? "ok" : source.error);
  if (!source.ok) return { ok: false, checks, source, output };

  add("产物可读取", output.ok ? PASS : FAIL, output.ok ? "ok" : output.error);
  if (!output.ok) return { ok: false, checks, source, output };

  const s = source.media;
  const o = output.media;

  add(
    "音频轨存在",
    o.audio ? PASS : FAIL,
    o.audio
      ? `${o.audio.codec_name} ${o.audio.sample_rate}Hz ${o.audio.channels}ch`
      : "产物无音频轨"
  );
  add("产物无视频轨", o.video ? FAIL : PASS, o.video ? "产物含视频轨" : "ok");

  if (s.audio && o.audio) {
    add(
      "音频编码一致",
      s.audio.codec_name === o.audio.codec_name ? PASS : FAIL,
      `源 ${s.audio.codec_name} / 产物 ${o.audio.codec_name}`
    );
    add(
      "采样率一致",
      s.audio.sample_rate === o.audio.sample_rate ? PASS : FAIL,
      `源 ${s.audio.sample_rate} / 产物 ${o.audio.sample_rate}`
    );
    add(
      "声道数一致",
      s.audio.channels === o.audio.channels ? PASS : FAIL,
      `源 ${s.audio.channels} / 产物 ${o.audio.channels}`
    );
  }

  const tolerance = Math.max(0.3, s.duration * 0.03);
  add(
    "时长合理",
    Math.abs(s.duration - o.duration) <= tolerance ? PASS : FAIL,
    `源 ${s.duration.toFixed(2)}s / 产物 ${o.duration.toFixed(2)}s（容差 ${tolerance.toFixed(2)}s）`
  );

  const decoded = decodeCheck(outputFile);
  add(
    "产物可完整解码",
    decoded.ok ? PASS : FAIL,
    decoded.ok ? "ffmpeg 解码无错误" : decoded.errors.slice(0, 3).join(" | ")
  );

  return { ok: checks.every((c) => c.status !== FAIL), checks, source, output };
}

/** 统计播放列表的分片数（#EXTINF 行数） */
function countExtinf(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.split(/\r?\n/).filter((line) => line.startsWith("#EXTINF")).length;
  } catch {
    return 0;
  }
}

// ---------- 报告辅助 ----------

function stamp() {
  return new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "-")
    .slice(0, 19);
}

/** 从 manifest 里取该样本的分片文件名 */
function manifestFiles(sampleId) {
  const entry = manifest.samples.find((s) => s.id === sampleId);
  return entry ? entry.files : [];
}

/** manifest 相对路径（samples/xxx）→ 服务 URL */
function toUrl(relPath) {
  return `${MEDIA_BASE}/${relPath.replace(/^samples\//, "")}`;
}

/** manifest 相对路径 → 卡片匹配片段 */
function toFrag(relPath) {
  return `/${relPath.replace(/^samples\//, "")}`;
}

function mediaSummary(media) {
  if (!media) return "-";
  const v = media.video
    ? `${media.video.codec_name} ${media.video.width}x${media.video.height} ${media.video.r_frame_rate}`
    : "无视频";
  const a = media.audio
    ? `${media.audio.codec_name} ${media.audio.sample_rate}Hz ${media.audio.channels}ch`
    : "无音频";
  return `${v} / ${a}`;
}

/** 用一个「失败」结果替代某个产物的对比结果 */
function failedComparison(detail) {
  return {
    ok: false,
    checks: [{ name: "产物文件存在", status: FAIL, detail }],
  };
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
console.log(`样本：${selected.map((s) => s.id).join("、")}\n`);

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-e2e-d3-"));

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

const samples = [];
let fatal = null;

try {
  for (const sample of selected) {
    console.log(`--- ${sample.id} ---`);

    const entry = manifest.samples.find((s) => s.id === sample.id);
    const detectedRel = entry.master ?? entry.targets[0].playlist;
    const videoTarget =
      entry.targets.find((t) => t.media.video) ?? entry.targets[0];
    const audioTarget =
      entry.targets.find((t) => !t.media.video && t.media.audio) ?? null;

    const mediaUrl = toUrl(detectedRel);
    const frag = toFrag(detectedRel);
    const videoSource = path.join(HERE, videoTarget.playlist);
    const audioSource = audioTarget ? path.join(HERE, audioTarget.playlist) : null;

    const videoSegments = countExtinf(videoSource);
    const audioSegments = audioSource ? countExtinf(audioSource) : 0;

    const files = manifestFiles(sample.id);
    const expected = files
      .map((f) => f.path)
      .filter((p) => /\.(ts|m4s|mp4)$/i.test(p))
      .map((p) => `/${p}`);

    // 每个样本独立：清零服务器计数、清空下载历史
    media.stats.hits = {};
    media.stats.requests = 0;
    await popup.evaluate(eraseAllDownloadsFn).catch(() => {});

    // 1) 让测试页请求真实播放列表，触发扩展检测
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
      "测试页请求真实播放列表后，Popup 出现可下载的 HLS 卡片",
      ready,
      JSON.stringify({ mediaUrl, frag })
    );

    // 2) 点击下载
    const click = ready
      ? await popup.evaluate(clickDownloadFn, frag)
      : "missing";

    const completed = await waitForCardAttr(
      popup,
      frag,
      "data-task-status",
      "completed"
    );
    const card1 = await popup.evaluate(readCardStateFn, frag);
    const hitsAfterDownload = JSON.parse(JSON.stringify(media.stats.hits));

    const downloadOk =
      click === "clicked" &&
      completed &&
      !!card1 &&
      card1.status === "completed" &&
      card1.text.includes(`${videoSegments}/${videoSegments}`) &&
      (sample.audioMode !== "separate" ||
        (card1.audioStatus === "completed" &&
          card1.text.includes(`${audioSegments}/${audioSegments}`)));

    check(
      `${sample.id} 下载`,
      sample.audioMode === "separate"
        ? `视频分片 ${videoSegments}/${videoSegments} 与独立音轨 ${audioSegments}/${audioSegments} 均下载完成`
        : `源分片全部下载完成（${videoSegments}/${videoSegments}），无失败分片`,
      downloadOk,
      JSON.stringify({ click, completed, card: card1 })
    );

    await shoot(
      popup,
      path.join(ARTIFACTS, `d3-${sample.id}-completed${SHOT_SUFFIX}.png`)
    );

    // 3) 保存原格式：单轨 fMP4 不产生合并状态；双轨复用仍产生 merged。
    const streamsOriginal = sample.videoExt === "mp4" && sample.audioMode === "in-band";
    const expectedMergeStatus = streamsOriginal ? "" : "merged";
    const mergeClick = await popup.evaluate(clickCardMergeFn, frag);
    const saved = await waitForCardAttr(
      popup,
      frag,
      "data-export-status",
      "saved"
    );

    // 独立音轨（非复用）需要等音轨也导出完成
    const audioSaved =
      sample.audioMode === "separate"
        ? await waitForCardAttr(popup, frag, "data-audio-export-status", "saved")
        : true;

    const card2 = await popup.evaluate(readCardStateFn, frag);
    const hitsAfterExport = JSON.parse(JSON.stringify(media.stats.hits));

    const noRedownload =
      JSON.stringify(hitsAfterExport) === JSON.stringify(hitsAfterDownload);

    const mergeOk =
      mergeClick === "clicked" &&
      saved &&
      audioSaved &&
      !!card2 &&
      card2.status === "completed" &&
      card2.mergeStatus === expectedMergeStatus &&
      card2.exportStatus === "saved" &&
      (card2.exportFilename ?? "").endsWith(`.${sample.videoExt}`) &&
      noRedownload;

    const modeOk =
      sample.audioMode === "remux"
        ? card2?.mergeRemuxed === "true"
        : sample.audioMode === "separate"
          ? card2?.mergeRemuxed !== "true" &&
            card2?.audioExportStatus === "saved" &&
            (card2?.audioExportFilename ?? "").endsWith(`.audio.${sample.audioExt}`)
          : card2?.mergeRemuxed !== "true";

    check(
      `${sample.id} 原格式保存`,
      streamsOriginal
        ? "原格式流式保存成功，不产生合并状态，也不重复下载分片"
        : "合并或复用后自动导出成功，且不重复下载分片",
      mergeOk && modeOk,
      JSON.stringify({ mergeClick, saved, audioSaved, expectedMergeStatus, card: card2, noRedownload })
    );

    await shoot(
      popup,
      path.join(ARTIFACTS, `d3-${sample.id}-saved${SHOT_SUFFIX}.png`)
    );

    // 4) 取产物绝对路径，按内容区分视频 / 音轨产物
    const downloads = await popup.evaluate(listDownloadsFn);
    const present = downloads.filter(
      (d) => d.filename && fs.existsSync(d.filename)
    );
    const probed = present.map((d) => ({
      id: d.id,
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

    // 视频产物：与视频源播放列表对比
    const comparison = videoProduct
      ? compareMedia(videoSource, videoProduct.file)
      : failedComparison(
          present.length
            ? `未找到含视频轨的产物（下载记录 ${present.length} 条）`
            : "chrome.downloads.search() 未返回产物路径"
        );

    // 复用产物应同时含音轨
    const remuxHasAudio =
      sample.audioMode !== "remux" ||
      (videoProduct?.probe.ok && !!videoProduct.probe.media.audio);

    check(
      `${sample.id} 产物媒体校验`,
      sample.audioMode === "remux"
        ? "复用产物媒体属性与视频源一致、含音轨，且可完整解码"
        : "产物媒体属性与源一致，且可完整解码",
      comparison.ok && remuxHasAudio,
      JSON.stringify({
        output: videoProduct?.file ?? null,
        size: videoProduct?.size ?? 0,
        remuxHasAudio,
        checks: comparison.checks.map((c) => `${c.name}:${c.status}`),
      })
    );

    // 独立音轨产物：单独校验
    let audioComparison = null;
    if (sample.audioMode === "separate") {
      audioComparison = audioProduct
        ? compareAudioOnly(audioSource, audioProduct.file)
        : failedComparison("未找到独立音轨产物");

      check(
        `${sample.id} 音轨产物校验`,
        "独立音轨产物的编码 / 采样率 / 声道与源一致，且可完整解码",
        audioComparison.ok,
        JSON.stringify({
          output: audioProduct?.file ?? null,
          size: audioProduct?.size ?? 0,
          checks: audioComparison.checks.map(
            (c) => `${c.name}:${c.status}`
          ),
        })
      );
    }

    // 分片命中次数：每个分片至少 1 次，且导出后不再增加
    const segmentHits = {};
    for (const url of expected) {
      segmentHits[url] = hitsAfterDownload[url] ?? 0;
    }
    const allHit = expected.every((url) => (hitsAfterDownload[url] ?? 0) >= 1);

    check(
      `${sample.id} 分片命中`,
      "每个分片按需下载，导出过程不再新增分片请求",
      allHit && noRedownload,
      JSON.stringify({ segmentHits, hitsAfterExport })
    );

    let playlistText = "";
    try {
      playlistText = fs.readFileSync(videoTarget.playlist, "utf8");
    } catch {
      playlistText = "";
    }
    if (entry.master) {
      try {
        playlistText =
          `# 主播放列表 master.m3u8\n` +
          fs.readFileSync(path.join(HERE, entry.master), "utf8") +
          `\n# 视频变体 ${videoTarget.playlist}\n` +
          playlistText;
      } catch {
        // 保留已有内容
      }
    }

    samples.push({
      id: sample.id,
      title: entry.title,
      audioMode: sample.audioMode,
      detected: entry.master
        ? `samples/${entry.master.replace(/^samples\//, "")}`
        : videoTarget.playlist,
      mediaUrl,
      playlistText,
      videoSource: videoTarget.playlist,
      audioSource: audioTarget?.playlist ?? null,
      files: files.map((f) => ({ path: f.path, size: f.size })),
      videoSegments,
      audioSegments,
      expectedSegments: expected,
      download: { click, completed, card: card1 },
      mergeExport: {
        streamsOriginal,
        mergeClick,
        saved,
        audioSaved,
        card: card2,
        noRedownload,
        modeOk,
      },
      products: {
        video: videoProduct
          ? { file: videoProduct.file, size: videoProduct.size }
          : null,
        audio: audioProduct
          ? { file: audioProduct.file, size: audioProduct.size }
          : null,
        count: present.length,
      },
      videoMedia: {
        source: comparison.source?.media ?? null,
        output: comparison.output?.media ?? null,
      },
      comparison: { ok: comparison.ok, checks: comparison.checks },
      audioComparison: audioComparison
        ? { ok: audioComparison.ok, checks: audioComparison.checks }
        : null,
      hitsAfterDownload,
      hitsAfterExport,
    });

    console.log("");
  }
} catch (error) {
  fatal = error;
  console.error("\n执行中断：", error);
} finally {
  // ---------- 报告 ----------

  const failed = finish(
    path.join(ARTIFACTS, `report-d3${SHOT_SUFFIX}.json`)
  );

  const report = {
    stage: "V0.2.5-D3-B/C",
    kind: "e2e-main",
    generatedAt: new Date().toISOString(),
    ffmpeg: manifest.ffmpeg,
    browser: CHANNEL ?? "chromium(playwright)",
    mediaServer: MEDIA_BASE,
    samples,
    fatal: fatal ? String(fatal) : null,
  };

  writeReport(report);

  // ---------- 收尾 ----------

  await popup.evaluate(eraseAllDownloadsFn).catch(() => {});

  await popup.close().catch(() => {});
  await testPage.close().catch(() => {});
  await session.context.close();
  await media.close();
  await closeServer(staticServer);

  console.log("\n截图与检查报告：" + ARTIFACTS);
  console.log("测试报告：" + path.join(REPORTS, "d3b.{json,md}"));

  process.exit(failed || fatal ? 1 : 0);
}

// ---------- 报告生成 ----------

function writeReport(report) {
  const checks = results;
  const failed = checks.filter((c) => !c.pass);

  const stampValue = stamp();
  const json = { ...report, checks };
  fs.writeFileSync(
    path.join(REPORTS, `d3b-${stampValue}.json`),
    JSON.stringify(json, null, 2) + "\n"
  );
  fs.writeFileSync(
    path.join(REPORTS, "d3b.json"),
    JSON.stringify(json, null, 2) + "\n"
  );

  const lines = [
    "# D3-B/C 真实媒体端到端测试报告",
    "",
    `- 生成时间：${report.generatedAt}`,
    `- 扩展版本：V0.2.5`,
    `- 浏览器：${report.browser}`,
    `- FFmpeg：${report.ffmpeg}`,
    `- 覆盖样本：${report.samples.map((s) => s.id).join("、") || "（无）"}`,
    `- 检查结果：${checks.length - failed.length}/${checks.length} 通过`,
    "",
    "## 一、检查汇总",
    "",
    "| 编号 | 检查项 | 结果 | 说明 |",
    "| --- | --- | --- | --- |",
    ...checks.map(
      (c) => `| ${c.id} | ${c.name} | ${c.pass ? "通过" : "**失败**"} | ${c.detail} |`
    ),
    "",
  ];

  for (const sample of report.samples) {
    lines.push(
      `## 样本 ${sample.id}：${sample.title}`,
      "",
      "### 素材信息",
      "",
      "| 项目 | 值 |",
      "| --- | --- |",
      `| 入口播放列表 | \`${sample.detected}\` |`,
      `| 播放列表 URL | \`${sample.mediaUrl}\` |`,
      `| 视频变体 | \`${sample.videoSource}\`（${sample.videoSegments} 分片） |`,
      sample.audioSource
        ? `| 独立音轨 | \`${sample.audioSource}\`（${sample.audioSegments} 分片） |`
        : "| 独立音轨 | 无（音视频同封装） |",
      `| 音轨处理方式 | ${sample.audioMode} |`,
      `| 源文件 | ${sample.files.map((f) => `${f.path} (${f.size}B)`).join("、")} |`,
      "",
      "### 原始播放列表",
      "",
      "```m3u8",
      sample.playlistText.trim(),
      "```",
      "",
      "### 下载与合并",
      "",
      "| 项目 | 结果 |",
      "| --- | --- |",
      `| 下载是否成功 | ${sample.download.card?.status === "completed" ? "是" : "否"} |`,
      `| 分片完成情况 | ${sample.download.card?.text ?? "-"} |`,
      `| 合并是否成功 | ${sample.mergeExport.streamsOriginal ? "不适用（流式保存）" : sample.mergeExport.card?.mergeStatus === "merged" ? "是" : "否"} |`,
      `| 是否复用为单 MP4 | ${sample.mergeExport.card?.mergeRemuxed === "true" ? "是" : "否"} |`,
      `| 导出是否成功 | ${sample.mergeExport.card?.exportStatus === "saved" ? "是" : "否"} |`,
      `| 视频产物名 | \`${sample.mergeExport.card?.exportFilename ?? "-"}\` |`,
      sample.audioMode === "separate"
        ? `| 音轨产物名 | \`${sample.mergeExport.card?.audioExportFilename ?? "-"}\` |`
        : null,
      `| 产物记录数 | ${sample.products.count} |`,
      `| 视频产物绝对路径 | \`${sample.products.video?.file ?? "-"}\`（${sample.products.video?.size ?? 0} B） |`,
      sample.products.audio
        ? `| 音轨产物绝对路径 | \`${sample.products.audio.file}\`（${sample.products.audio.size} B） |`
        : null,
      `| 导出是否重复下载分片 | ${sample.mergeExport.noRedownload ? "否" : "**是**"} |`,
      "",
      "分片命中次数（`GET /__stats`）：",
      "",
      "| 分片 URL | 下载阶段命中 | 导出后命中 |",
      "| --- | --- | --- |",
      ...sample.expectedSegments.map(
        (url) =>
          `| \`${url}\` | ${sample.hitsAfterDownload[url] ?? 0} | ${sample.hitsAfterExport[url] ?? 0} |`
      ),
      "",
      "### ffprobe 结果",
      "",
      `- 视频源：${mediaSummary(sample.videoMedia.source)}`,
      `- 视频产物：${mediaSummary(sample.videoMedia.output)}`,
      "",
      "### 解码检查结果",
      "",
      `- 视频产物：${summarizeText(sample.comparison.checks)}`,
      "",
      checksMarkdown(sample.comparison.checks),
      "",
      sample.audioComparison
        ? [
            `- 音轨产物：${summarizeText(sample.audioComparison.checks)}`,
            "",
            checksMarkdown(sample.audioComparison.checks),
            "",
          ].join("\n")
        : null,
      "### 结论",
      "",
      `- ${sample.comparison.ok && (!sample.audioComparison || sample.audioComparison.ok) ? "通过" : "**存在失败项（见上表）**"}`,
      ""
    );
  }

  lines.push(
    "## 二、遗留项",
    "",
    failed.length
      ? [
          "以下失败项按「先只记录，不改引擎」原则登记，修复另开阶段：",
          "",
          ...failed.map((c) => `- \`${c.id}\` ${c.name}：${c.detail}`),
        ].join("\n")
      : "- 无（全部通过）",
    ""
  );

  const markdown = lines.filter((l) => l !== null).join("\n");
  fs.writeFileSync(path.join(REPORTS, "d3b.md"), markdown);
  fs.writeFileSync(path.join(REPORTS, `d3b-${stampValue}.md`), markdown);
}
