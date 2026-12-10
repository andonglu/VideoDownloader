/**
 * V0.3.3-F2 任务锁并发安全真实浏览器验收（独立脚本，不改
 * v032f / v032g / live-verify / v033e-delete）。
 *
 * F0 下载 s1-ts 并合并自动导出，确认只产生 1 个文件
 * F1 连续点击两次「重新导出」，确认只再产生 1 个下载文件
 * F2 两个独立 EXPORT_HLS_DOWNLOAD 同时到达，只执行一次下载，
 *    第二次被拒绝，且进行中的导出不被打断
 *
 * P1 原生下载完成但保存回执丢失：恢复对账，不再次落盘
 * P2 原生下载中断且保存回执丢失：恢复不自动重试，只在点击后落盘
 *
 * MP4（VOD、B 帧 VOD、直播手动停止、直播自然结束）：使用真 TS 样本，模拟 ACK 丢失，
 * 对账后检查文件只落盘一次，并验证音画、解码、浏览器播放与 seek。
 * 无 AUD 的 VOD / 直播：MP4 转封装失败后，显式保存原始 TS，不重新请求分片。
 * $env:E2E_CHANNEL='msedge'; $env:VD_MP4_ONLY='1'; node e2e/v033f2-export.mjs
 * 设置 VD_EXPORT_WORKER_ONLY=1 仅验收原生保存已完成、Worker 回执丢失的场景。
 * MP4 需要 PATH 中的 ffmpeg/ffprobe，或通过 FFMPEG/FFPROBE 指定绝对路径。
 * 集成阶段可走生产消息、无需先打开 UI 门控：$env:VD_MP4_VIA_MESSAGE='1'。
 * --ts-budget-cancel（或 VD_TS_BUDGET_CANCEL_ONLY=1）运行预算/取消专项；
 * 默认用仓库样本和 FFmpeg 进程内存中的小夹具触发 1 MiB 输出上限，不需要外部媒体文件。
 * VD_TS_LARGE_PLAYLIST 指定旧大夹具清单，单独复跑 480 MiB 输出上限
 * （旧大夹具若用 vd-large-accept-20261206/media/all.m3u8，应设 VD_TS_LARGE_SEGMENTS=37；默认 31）。
 * 也可用 VD_RC_DIST 指向已解压的候选扩展。
 * --stream-ts 独立验收流式保存，不需要 FFmpeg；VD_TS_LARGE_PLAYLIST 可追加大 VOD 用例。
 * --stream-ts-capacity <MiB> 只跑单档容量，需 VD_TS_LARGE_PLAYLIST、FFMPEG；
 * VD_TS_CAPACITY_ROOT 指定容量数据目录，E2E_CHANNEL=chrome/msedge 指定浏览器。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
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
const DIST = process.env.VD_RC_DIST || path.join(ROOT, "dist");
if (!path.isAbsolute(DIST) || !fs.existsSync(path.join(DIST, "manifest.json"))) {
  throw new Error(`VD_RC_DIST 必须指向含 manifest.json 的绝对解压路径：${DIST}`);
}
const selected = (process.env.E2E_CHANNEL || "chromium").toLowerCase();
const channels = { chromium: undefined, chrome: "chrome", edge: "msedge", msedge: "msedge" };
if (!Object.hasOwn(channels, selected)) throw new Error(`不支持的 E2E_CHANNEL=${selected}`);
const ARTIFACTS = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-f2-artifacts-")
);
const PORT = Number(process.env.VD_E2E_PORT || 8097);
const BASE = `http://localhost:${PORT}`;
const PAGE = "/e2e/v033f2-export-test.html";
const FRAG = "s1-ts/index.m3u8";
const mp4Only = process.env.VD_MP4_ONLY === "1";
const workerOnly = process.env.VD_EXPORT_WORKER_ONLY === "1";
const tsBudgetOnly = process.argv.includes("--ts-budget-cancel") || process.env.VD_TS_BUDGET_CANCEL_ONLY === "1";
const capacityArg = process.argv.indexOf("--stream-ts-capacity");
const capacityMiB = capacityArg < 0 ? null : Number(process.argv[capacityArg + 1]);
const streamTsOnly = capacityMiB !== null || process.argv.includes("--stream-ts");
const largePlaylist = process.env.VD_TS_LARGE_PLAYLIST;
const capacityRoot = process.env.VD_TS_CAPACITY_ROOT || os.tmpdir();
const channel = selected === "chrome" ? "chrome" : selected === "chromium" ? "chromium" : "msedge";
if (streamTsOnly) fs.mkdirSync(capacityRoot, { recursive: true });
if (capacityMiB !== null) {
  assert.ok([100, 512, 2048, 5120].includes(capacityMiB), "容量须为 100/512/2048/5120 MiB");
  assert.ok(largePlaylist && process.env.FFMPEG, "容量专跑需要 VD_TS_LARGE_PLAYLIST 和 FFMPEG");
  assert.ok(["chrome", "msedge", "edge"].includes(selected), "容量专跑需要 Chrome 或 Edge");
  const { bavail, bsize } = fs.statfsSync(capacityRoot, { bigint: true });
  const free = bavail * bsize;
  const required = BigInt(4 * capacityMiB + 2048) * 1048576n;
  console.log(JSON.stringify({ capacityMiB, capacityRoot, freeBytes: String(free), requiredBytes: String(required) }));
  assert.ok(free >= required, "容量目录磁盘余量不足（源缓存、OPFS、下载和临时写入）");
}
const focused = mp4Only || workerOnly || tsBudgetOnly || streamTsOnly || !!largePlaylist;
const DOWNLOAD_DELAY_MS = 8000;

const userDataDir = fs.mkdtempSync(
  path.join(capacityMiB === null ? os.tmpdir() : capacityRoot, "vd-e2e-f2-export-profile-")
);
const downloadsPath = fs.mkdtempSync(
  path.join(capacityMiB === null ? os.tmpdir() : capacityRoot, "vd-e2e-f2-export-downloads-")
);

// 每次运行唯一标识（mkdtemp 后缀保证唯一），报告与采样文件均不覆盖历史记录。
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${path.basename(userDataDir)}`;

function writeCapacityReport(report) {
  const file = path.join(capacityRoot, `capacity-${capacityMiB}-${channel}-${runId}.json`);
  assert.ok(!fs.existsSync(file), `容量报告已存在，不得覆盖：${file}`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ capacityReport: file, verdict: report.verdict }));
}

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

const SAMPLE_DIR = "/e2e/media/samples/s1-ts";
const NO_AUD_DIR = `${SAMPLE_DIR}-no-aud`;
const BFRAMES_DIR = `${SAMPLE_DIR}-bframes`;
const segmentRequests = new Map();
function readFixturePlaylist(sampleDir) {
  return fs.readFileSync(path.join(ROOT, sampleDir, "index.m3u8"), "utf8");
}

function listFixtureSegments(playlist) {
  return playlist.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.endsWith(".ts"));
}

function concatenateFixture(sampleDir, segments) {
  assert.ok(segments.length > 0, `样本未列出 TS 分片：${sampleDir}`);
  return Buffer.concat(segments.map((name) => fs.readFileSync(path.join(ROOT, sampleDir, name))));
}

// 基准 TS 同时用于 VOD、直播手动停止和直播自然结束。
const tsPlaylist = readFixturePlaylist(SAMPLE_DIR);
const tsFiles = listFixtureSegments(tsPlaylist);
const mp4Cases = [
  { id: "MP4-VOD", filename: "mp4-vod.m3u8" },
  { id: "MP4-LIVE-STOP", filename: "mp4-live-stop.m3u8", live: "stop" },
  { id: "MP4-LIVE-END", filename: "mp4-live-end.m3u8", live: "end" },
  { id: "MP4-VOD-BFRAMES", filename: "mp4-vod-bframes.m3u8", sampleDir: BFRAMES_DIR },
].map((scenario) => ({ ...scenario, terminal: "complete", outputFormat: "mp4" }));
const endedLive = new Set();
const workerCase = { id: "WORKER-EXPORT", filename: "worker-export.m3u8", terminal: "complete", outputFormat: "mp4", workerRestart: true };
const recoveryCases = [
  { id: "P1", filename: "pending-complete.m3u8", terminal: "complete" },
  { id: "P2", filename: "pending-interrupt.m3u8", terminal: "interrupted" },
  ...mp4Cases,
];
const noAudCases = [
  { id: "MP4-VOD-NO-AUD", filename: "mp4-vod-no-aud.m3u8", sampleDir: NO_AUD_DIR },
  { id: "MP4-LIVE-NO-AUD", filename: "mp4-live-no-aud.m3u8", sampleDir: NO_AUD_DIR, live: "stop" },
];
const recoveryRoutes = Object.fromEntries([...recoveryCases, workerCase, ...noAudCases].flatMap(({ filename, live, sampleDir = SAMPLE_DIR }) => [
  [`/e2e/${filename}.html`, {
    headers: { "content-type": "text/html; charset=utf-8" },
    body: `<!doctype html><script>fetch('${sampleDir}/${filename}').then(r => r.text())</script>`,
  }],
  [`${sampleDir}/${filename}`, {
    handler(_request, response) {
      if (sampleDir !== SAMPLE_DIR && !fs.existsSync(path.join(ROOT, sampleDir, "index.m3u8"))) {
        response.writeHead(404).end("Missing fixture");
        return;
      }
      response.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" });
      const playlist = sampleDir === SAMPLE_DIR ? tsPlaylist : readFixturePlaylist(sampleDir);
      response.end(live ? `${playlist.replace(/^#EXT-X-(?:PLAYLIST-TYPE:VOD|ENDLIST)\r?\n?/gm, "")}${endedLive.has(filename) ? "#EXT-X-ENDLIST\n" : ""}`
        : playlist);
    },
  }],
]));

const streamMatrix = [
  { phase: "init-read", action: "cancel" },
  { phase: "prepare", action: "cancel" },
  { phase: "stage-directory", action: "cancel", live: true },
  { phase: "stage-journal", action: "cancel", live: true },
  { phase: "file-handle", action: "cancel" },
  { phase: "writable", action: "cancel", live: true },
  { phase: "segment-read", action: "cancel" },
  { phase: "chunk-read", action: "cancel", live: true },
  { phase: "write", action: "worker-cancel" },
  { phase: "close", action: "cancel", live: true },
  { phase: "file-read", action: "cancel" },
  { phase: "intent-journal", action: "cancel", live: true },
  { phase: "dispatch", action: "late-cancel", live: true },
  { phase: "receipt", action: "late-cancel" },
  { phase: "stage-journal", action: "abort-idb" },
  { phase: "write", action: "quota", live: true },
  { phase: "intent-journal", action: "abort-idb", live: true },
  { phase: "terminal-journal", action: "abort-idb" },
  { phase: "cleanup", action: "remove-failure", live: true },
  { phase: "native", action: "interrupt" },
  { phase: "intent-journal", action: "offscreen-exit" },
  { phase: "writable", action: "browser-restart" },
  { phase: "intent-journal", action: "browser-restart", live: true },
].map((row) => ({ ...row,
  id: `STREAM-TS-${row.action}-${row.phase}`.toUpperCase(),
  filename: `stream-ts-${row.action}-${row.phase}.m3u8`, matrix: true,
}));

const capacityCase = { id: `STREAM-TS-CAPACITY-${capacityMiB}MIB`, filename: "stream-ts-large.m3u8", large: true };
const streamCases = capacityMiB !== null ? [capacityCase] : [
  { id: "STREAM-TS-VOD", filename: "stream-ts-vod.m3u8" },
  { id: "STREAM-TS-LIVE-STOP", filename: "stream-ts-live-stop.m3u8", live: true },
  { id: "STREAM-TS-PENDING", filename: "stream-ts-pending.m3u8", live: true, fault: "receipt" },
  { id: "STREAM-TS-REBUILD", filename: "stream-ts-rebuild.m3u8", fault: "staging" },
  ...streamMatrix,
  ...(largePlaylist ? [{ id: "STREAM-TS-LARGE", filename: "stream-ts-large.m3u8", large: true }] : []),
];
function* nullPackets(bytes) {
  // MPEG-TS PID 0x1fff stuffing; keep original A/V and timestamps intact.
  const block = Buffer.alloc(188 * 256, 0xff);
  for (let i = 0; i < block.length; i += 188) block.set([0x47, 0x1f, 0xff, 0x10], i);
  while (bytes > 0) {
    const count = Math.min(bytes, block.length);
    yield block.subarray(0, count);
    bytes -= count;
  }
}

async function* fixtureChunks(file, padding = 0) {
  yield* fs.createReadStream(file);
  yield* nullPackets(padding);
}

const streamRoutes = {};
const streamMedia = new Map();
for (const { filename, live, large } of streamTsOnly ? streamCases : []) {
  const prefix = `/e2e/stream-ts/${path.parse(filename).name}`;
  const source = large ? fs.readFileSync(largePlaylist, "utf8") : tsPlaylist;
  const dir = large ? path.dirname(path.resolve(largePlaylist)) : path.join(ROOT, SAMPLE_DIR);
  const sourceParts = listFixtureSegments(source);
  const targetBytes = capacityMiB === null ? null : Math.ceil(capacityMiB * 1048576 / 188) * 188;
  let sourceBytes = 0;
  let capacityLimit = 0;
  if (targetBytes !== null) {
    for (const name of sourceParts) {
      assert.match(name, /^[\w.-]+\.ts$/);
      const bytes = fs.statSync(path.join(dir, name)).size;
      if (sourceBytes + bytes > targetBytes) break;
      sourceBytes += bytes;
      capacityLimit++;
    }
    assert.ok(capacityLimit < sourceParts.length || sourceBytes === targetBytes, "真实媒体不足以覆盖容量档");
  }
  const limit = targetBytes !== null ? capacityLimit : large ? Number(process.env.VD_TS_LARGE_SEGMENTS ?? sourceParts.length) : sourceParts.length;
  assert.ok(Number.isSafeInteger(limit) && limit >= 2 && limit <= sourceParts.length, "TS 夹具分片数无效（至少两片）");
  const names = sourceParts.slice(0, limit);
  let entries = 0;
  let playlist = source.replace(/^#EXTINF:[^\r\n]*\r?\n([^\r\n#]+)(?:\r?\n|$)/gm,
    (entry, name) => {
      assert.equal(name.trim(), sourceParts[entries], "TS 夹具必须是直接引用本地 .ts 的媒体清单");
      return ++entries <= limit ? entry : "";
    });
  assert.equal(entries, sourceParts.length);
  if (live) playlist = playlist.replace(/^#EXT-X-(?:PLAYLIST-TYPE:VOD|ENDLIST)\r?\n?/gm, "");
  else assert.match(playlist, /^#EXT-X-ENDLIST\s*$/m, "VOD 夹具必须有 ENDLIST");
  streamRoutes[`/e2e/${filename}.html`] = {
    headers: { "content-type": "text/html; charset=utf-8" },
    body: `<!doctype html><script>fetch('${prefix}/${filename}').then(r => r.text())</script>`,
  };
  streamRoutes[`${prefix}/${filename}`] = {
    headers: { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" }, body: playlist,
  };
  const parts = names.map((name, index) => {
    assert.match(name, /^[\w.-]+\.ts$/, "测试清单应只使用本地 TS 文件名");
    const url = `${prefix}/${name}`;
    const file = path.join(dir, name);
    const fileBytes = fs.statSync(file).size;
    assert.ok(fileBytes > 0 && fileBytes % 188 === 0, `夹具分片未按 TS 包对齐：${file}`);
    // Put the final sub-segment of stuffing on the first part so the tail
    // remains real A/V and the decoder must traverse the whole media timeline.
    const padding = targetBytes !== null && index === 0 ? targetBytes - sourceBytes : 0;
    const size = fileBytes + padding;
    streamRoutes[url] = {
      handler(_request, response) {
        response.writeHead(200, { "content-type": "video/mp2t", "cache-control": "no-store", "content-length": size });
        const stream = padding ? Readable.from(fixtureChunks(file, padding)) : fs.createReadStream(file);
        response.on("close", () => stream.destroy());
        stream.on("error", (error) => response.destroy(error));
        stream.pipe(response);
      },
    };
    return { url, file, size, padding };
  });
  streamMedia.set(filename, parts);
}

const budgetCases = [
  { id: "TS-BUDGET-VOD", filename: "ts-budget-vod.m3u8" },
  { id: "TS-BUDGET-LIVE", filename: "ts-budget-live.m3u8", live: "stop" },
  { id: "TS-CANCEL-WORKER", filename: "ts-cancel-vod.m3u8", restart: "worker" },
  { id: "TS-CANCEL-OFFSCREEN", filename: "ts-cancel-live.m3u8", live: "stop", restart: "offscreen" },
  { id: "TS-CANCEL-VOD-ORIGINAL", filename: "ts-cancel-vod-original.m3u8", restart: "worker", saveOriginal: true },
  { id: "TS-CANCEL-LIVE-ORIGINAL", filename: "ts-cancel-live-original.m3u8", live: "stop", restart: "offscreen", saveOriginal: true },
  { id: "TS-BUDGET-OUTPUT", filename: "ts-budget-output.m3u8", outputLimit: 1 },
];
const largeCase = { id: "TS-BUDGET-480", filename: "ts-budget-480.m3u8", outputLimit: 480 };
const budgetRoutes = {};
const budgetMedia = new Map();
const smallOutputSegment = "output.ts";
let smallOutputTs;
function outputFixture() {
  // 单个 4 秒、无 B 帧的真实 H.264/AAC TS 分片。增大的是可转封装的媒体数据，不是 null packets。
  return smallOutputTs ??= execFileSync(process.env.FFMPEG || "ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000", "-t", "4",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-threads", "1", "-bf", "0",
    "-x264-params", "aud=1", "-c:a", "aac", "-f", "mpegts", "pipe:1",
  ], { maxBuffer: 16 * 1024 ** 2, timeout: 30000 });
}
for (const scenario of streamTsOnly ? [] : largePlaylist ? [largeCase] : mp4Only || workerOnly ? [] : budgetCases) {
  const { filename, live } = scenario;
  const prefix = `/e2e/ts-budget/${path.parse(filename).name}`;
  const source = largePlaylist ? fs.readFileSync(largePlaylist, "utf8") : scenario.outputLimit
    ? `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4,\n${smallOutputSegment}\n#EXT-X-ENDLIST\n`
    : tsPlaylist;
  const segments = listFixtureSegments(source).slice(0, largePlaylist ? Number(process.env.VD_TS_LARGE_SEGMENTS || 31) : undefined);
  assert.ok(segments.length > 0);
  const remaining = new Set(segments);
  // 旧大夹具可只取连续前缀，以避开默认 512 MiB 输入上限。
  let playlist = source.replace(/^#EXTINF:[^\r\n]*\r?\n([^\r\n]+)\r?\n/gm,
    (entry, name) => remaining.has(name.trim()) ? entry : "");
  if (live) playlist = playlist.replace(/^#EXT-X-(?:PLAYLIST-TYPE:VOD|ENDLIST)\r?\n?/gm, "");
  budgetRoutes[`/e2e/${filename}.html`] = {
    headers: { "content-type": "text/html; charset=utf-8" },
    body: `<!doctype html><script>fetch('${prefix}/${filename}').then(r => r.text())</script>`,
  };
  budgetRoutes[`${prefix}/${filename}`] = {
    headers: { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" }, body: playlist,
  };
  const parts = segments.map((name) => {
    assert.equal(name, path.basename(name), "测试清单应只使用本地文件名");
    const url = `${prefix}/${name}`;
    if (largePlaylist) {
      const file = path.join(path.dirname(largePlaylist), name);
      budgetRoutes[url] = {
        handler(_request, response) {
          response.writeHead(200, { "content-type": "video/mp2t", "cache-control": "no-store", "content-length": fs.statSync(file).size });
          const stream = fs.createReadStream(file);
          response.on("close", () => stream.destroy());
          stream.on("error", (error) => response.destroy(error));
          stream.pipe(response);
        },
      };
    } else if (scenario.outputLimit) {
      budgetRoutes[url] = {
        handler(_request, response) {
          const body = outputFixture();
          response.writeHead(200, { "content-type": "video/mp2t", "cache-control": "no-store", "content-length": body.length });
          response.end(body);
        },
      };
    } else {
      // 合法 MPEG-TS null packets：增大输入到 >1 MiB，不改变音画数据或时间戳。
      const packet = Buffer.alloc(188, 0xff);
      packet.set([0x47, 0x1f, 0xff, 0x10]);
      const padding = Buffer.alloc(1000 * packet.length, packet);
      budgetRoutes[url] = {
        headers: { "content-type": "video/mp2t", "cache-control": "no-store" },
        body: Buffer.concat([fs.readFileSync(path.join(ROOT, SAMPLE_DIR, name)), padding]),
      };
    }
    return url;
  });
  budgetMedia.set(filename, parts);
}

async function until(label, read, timeout = 20000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(100);
  } while (Date.now() < end);
  throw new Error(`超时：${label}`);
}

function diskSnapshot() {
  return Object.fromEntries(listDownloadedFiles(downloadsPath).map((name) => {
    const data = fs.readFileSync(path.join(downloadsPath, name));
    return [name, { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") }];
  }));
}

async function persistedTask(popup, taskId, live) {
  return popup.evaluate(({ id, store }) => new Promise((resolve, reject) => {
    const open = indexedDB.open("video-downloader-hls");
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.transaction.abort();
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(store, "readonly");
      const read = tx.objectStore(store).get(id);
      tx.oncomplete = () => { db.close(); resolve(read.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), { id: taskId, store: live ? "liveTasks" : "tasks" });
}

function nativeDownloads(popup) {
  return popup.evaluate(async () => (await chrome.downloads.search({})).map(
    ({ id, state, filename, url, startTime, error, totalBytes }) =>
      ({ id, state, filename, url, startTime, error, totalBytes })
  ).sort((a, b) => a.id - b.id));
}

function verifyNewFile(before, after, record, expected) {
  const name = path.relative(downloadsPath, record.filename);
  assert.ok(name && !name.startsWith("..") && !path.isAbsolute(name), `原生下载路径不在隔离目录：${record.filename}（预期 ${downloadsPath}）`);
  assert.ok(!Object.hasOwn(before, name));
  assert.deepEqual(after, { ...before, [name]: expected });
  assert.equal(record.totalBytes, expected.bytes);
  return { name, ...after[name] };
}

async function attachOffscreen(context, popup, documentUrl) {
  const cdp = await context.newCDPSession(popup);
  let sessionId;
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const target = targetInfos.find((item) => item.url === documentUrl);
    assert.ok(target, `未找到 Offscreen CDP target：${documentUrl}`);
    ({ sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: false }));
    let commandId = 0;
    return {
      async command(method, params = {}) {
        const id = ++commandId;
        let listener;
        let timer;
        try {
          const answer = new Promise((resolve, reject) => {
            listener = (event) => {
              if (event.sessionId !== sessionId) return;
              const reply = JSON.parse(event.message);
              if (reply.id === id) resolve(reply);
            };
            cdp.on("Target.receivedMessageFromTarget", listener);
            timer = setTimeout(() => reject(new Error(`Offscreen ${method} 超时`)), 5000);
          });
          const [, reply] = await Promise.all([
            cdp.send("Target.sendMessageToTarget", {
              sessionId,
              message: JSON.stringify({ id, method, params }),
            }),
            answer,
          ]);
          assert.ok(!reply.error && !reply.result?.exceptionDetails, JSON.stringify(reply));
          return reply.result;
        } finally {
          clearTimeout(timer);
          cdp.off("Target.receivedMessageFromTarget", listener);
        }
      },
      async evaluate(expression) {
        return (await this.command("Runtime.evaluate", { expression, returnByValue: true })).result.value;
      },
      async close() {
        await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
        await cdp.detach();
      },
    };
  } catch (error) {
    await cdp.detach().catch(() => {});
    throw error;
  }
}

async function holdExportReceipt(context, popup, documentUrl, taskId, drop = false) {
  const target = await attachOffscreen(context, popup, documentUrl);
  return { ...target, expression: `(${((id, drop) => {
    const original = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = function (message, ...rest) {
      const response = original.call(this, message, ...rest);
      if (message?.type !== "EXPORT_MERGED_BLOB" || message.taskId !== id) return response;
      chrome.runtime.sendMessage = original;
      globalThis.__vdHeldExportReceipt = { dispatched: true };
      Promise.resolve(response).then(
        () => { globalThis.__vdHeldExportReceipt.settled = true; },
        () => { globalThis.__vdHeldExportReceipt.settled = true; }
      );
      // 只让这一条真实回执无法交付给业务代码。
      return drop ? Promise.resolve(response).then(() => { throw new Error("E2E: native receipt lost"); })
        : new Promise(() => {});
    };
  }).toString()})(${JSON.stringify(taskId)}, ${drop})` };
}

function probeMedia(file) {
  const probe = JSON.parse(execFileSync(process.env.FFPROBE || "ffprobe", [
    "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", file,
  ], { encoding: "utf8", timeout: 30000 }));
  assert.equal(probe.streams.length, 2);
  const audio = probe.streams.find(({ codec_type }) => codec_type === "audio");
  const video = probe.streams.find(({ codec_type }) => codec_type === "video");
  assert.equal(audio?.codec_name, "aac");
  assert.equal(video?.codec_name, "h264");
  return { audio, video, format: probe.format };
}

async function verifyMp4(context, file, sampleDir = SAMPLE_DIR, sourceBytes) {
  const sourceFile = path.join(ARTIFACTS, sourceBytes ? "budget-output-source.ts" : sampleDir === SAMPLE_DIR ? "source.ts" : `${path.basename(sampleDir)}.ts`);
  if (!fs.existsSync(sourceFile)) {
    if (sourceBytes) fs.writeFileSync(sourceFile, sourceBytes);
    else {
      const segments = sampleDir === SAMPLE_DIR ? tsFiles : listFixtureSegments(readFixturePlaylist(sampleDir));
      fs.writeFileSync(sourceFile, concatenateFixture(sampleDir, segments));
    }
  }
  const source = probeMedia(sourceFile);
  const output = probeMedia(file);
  assert.ok(output.format.format_name.split(",").includes("mp4"));
  if (sampleDir === BFRAMES_DIR) {
    assert.ok(Number(source.video.has_b_frames) > 0 && Number(output.video.has_b_frames) > 0, "预期源和产物都有 B 帧");
    assert.equal(Number(source.video.nb_read_frames), 150);
    assert.equal(Number(source.audio.nb_read_frames), 283);
    assert.ok(Math.abs(Number(source.format.duration) - 6) < 0.1, "B 帧样本时长应约为 6 秒");
  }
  for (const track of ["audio", "video"]) {
    const sourceFrames = Number(source[track].nb_read_frames);
    assert.ok(sourceFrames > 0);
    assert.equal(output[track].nb_read_frames, source[track].nb_read_frames, `${track} 样本数变化`);
  }
  const offset = ({ audio, video }) => Number(audio.start_time) - Number(video.start_time);
  assert.ok(Math.abs(offset(output) - offset(source)) < 0.08, "音画起点偏差超出 80ms");
  execFileSync(process.env.FFMPEG || "ffmpeg", [
    "-v", "error", "-xerror", "-i", file, "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-",
  ], { timeout: 30000 });

  // 直接播放扩展落盘的文件，不在测试侧二次转封装。
  const player = await context.newPage();
  try {
    await player.evaluate((data) => {
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const video = document.createElement("video");
      video.muted = true;
      video.src = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
      document.body.append(video);
    }, fs.readFileSync(file).toString("base64"));
    await player.waitForFunction(() => document.querySelector("video").readyState >= 2, null, { timeout: 10000 });
    await player.evaluate(() => document.querySelector("video").play());
    await player.waitForFunction(() => document.querySelector("video").currentTime > 0.15, null, { timeout: 10000 });
    const target = await player.evaluate(() => {
      const video = document.querySelector("video");
      video.pause();
      video.currentTime = video.duration / 2;
      return video.currentTime;
    });
    assert.ok(Number.isFinite(target) && target > 1);
    await player.waitForFunction((time) => {
      const video = document.querySelector("video");
      return !video.error && !video.seeking && Math.abs(video.currentTime - time) < 0.1;
    }, target, { timeout: 10000 });
    await player.evaluate(() => document.querySelector("video").play());
    await player.waitForFunction((time) => document.querySelector("video").currentTime > time + 0.15, target, { timeout: 10000 });
  } finally {
    await player.close();
  }
  const sourceDuration = Number(source.format.duration);
  const outputDuration = Number(output.format.duration);
  assert.ok(Math.abs(outputDuration - sourceDuration) < 0.1,
    `容器时长偏差超出 100ms：TS ${sourceDuration}s，MP4 ${outputDuration}s（播放与跳转已通过）`);
}

async function runRecoveryCase({ context, popup, worker, expected, scenario }) {
  const { id, filename, terminal, live, outputFormat, sampleDir, workerRestart } = scenario;
  if (workerRestart) {
    worker = context.serviceWorkers().at(-1);
    await worker.evaluate(() => {
      globalThis.__vdExportWorkerOriginal = true;
      const download = chrome.downloads.download;
      chrome.downloads.download = async function (options, ...rest) {
        const id = await download.call(this, options, ...rest);
        if (!options.url.startsWith("blob:")) return id;
        // 原生下载照常进行；Worker 终止前，不让业务代码收到原生 ID。
        return new Promise(() => {});
      };
    });
  }
  if (sampleDir) assert.ok(fs.existsSync(path.join(ROOT, sampleDir, "index.m3u8")), `缺少样本：${sampleDir}/index.m3u8`);
  const beforeDisk = diskSnapshot();
  const beforeNative = await nativeDownloads(popup);
  const page = await context.newPage();
  await page.goto(`${BASE}/e2e/${filename}.html`, { waitUntil: "load" });
  await refreshFrom(popup, page);
  const card = popup.locator(".video-card").filter({ hasText: filename });
  const customStem = outputFormat === "mp4" && !workerRestart ? `恢复验收-${path.parse(filename).name}` : undefined;
  if (customStem) await card.getByLabel("文件名（不含扩展名）").fill(`${customStem}.mp4`);
  const waitForExport = (status) => live
    ? card.locator(`[data-live-export="${status}"]`).waitFor({ timeout: 20000 })
    : waitForCardAttr(popup, filename, "data-export-status", status, 20000).then(assert.ok);
  await card.locator(live ? ".live-record-btn" : ".download-btn:not(.live-record-btn)").click({ timeout: 20000 });
  if (live) {
    await card.locator(`[data-live-segments="${tsFiles.length}"]`).waitFor({ timeout: 20000 });
    if (live === "stop") await card.getByRole("button", { name: "停止录制", exact: true }).click();
    else endedLive.add(filename);
    await card.locator('[data-live-status="stopped"]').waitFor({ timeout: 20000 });
  } else {
    assert.ok(await waitForCardAttr(popup, filename, "data-task-status", "completed", 15000), JSON.stringify(await popup.evaluate(readCardStateFn, filename)));
  }
  const taskId = await getTaskId(popup, filename);
  assert.ok(taskId, `缺少恢复测试任务 ID：${filename}`);
  const readTask = () => persistedTask(popup, taskId, live);
  const ready = await until(`${id} 终态已落库`, async () => {
    const task = await readTask();
    return task?.status === (live ? "stopped" : "completed") && task;
  });
  assert.equal(ready.export, undefined);
  assert.equal(ready.outputFormat, undefined);
  assert.deepEqual(await nativeDownloads(popup), beforeNative);
  assert.deepEqual(diskSnapshot(), beforeDisk);

  const contexts = () => worker.evaluate(() => chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }));
  const [oldDocument] = await contexts();
  assert.ok(oldDocument?.documentId);
  const newRecords = async () => (await nativeDownloads(popup)).filter(
    (item) => !beforeNative.some((old) => old.id === item.id)
  );

  const receipt = workerRestart ? null : await holdExportReceipt(context, popup, oldDocument.documentUrl, taskId);
  let intent;
  let native;
  let firstFile;
  try {
    if (receipt) await receipt.evaluate(receipt.expression);
    if (terminal === "interrupted") {
      // 在浏览器原生文件名决定阶段调用 cancel，避免与小 Blob 的落盘速度赛跑。
      // 不覆盖任何下载 API，不提交替代文件名，也不构造 DownloadItem。
      await popup.evaluate(() => {
        const listener = (item) => {
          if (item.byExtensionId !== chrome.runtime.id || !item.url.startsWith("blob:")) return;
          chrome.downloads.onDeterminingFilename.removeListener(listener);
          globalThis.__vdNativeCancel = chrome.downloads.cancel(item.id).then(
            () => ({ id: item.id }),
            (error) => ({ id: item.id, error: String(error) })
          );
          return true;
        };
        chrome.downloads.onDeterminingFilename.addListener(listener);
      });
    }
    if (receipt) console.log(`[INJECT] ${id} task=${taskId}: 仅挂起 Offscreen EXPORT_MERGED_BLOB 回执${terminal === "interrupted" ? "；通过浏览器原生 downloads.cancel 中断" : ""}`);
    else console.log(`[INJECT] ${id} task=${taskId}: 保留真实原生下载，挂起 Worker 内的下载 ID 回执`);
    const waitForReceipt = () => until(`${id} 真实回执已返回但未交付`, () => receipt.evaluate("globalThis.__vdHeldExportReceipt?.settled"));
    if (receipt && outputFormat === "mp4" && process.env.VD_MP4_VIA_MESSAGE === "1") {
      const send = popup.evaluate(({ taskId, live }) => chrome.runtime.sendMessage({
        type: live ? "MERGE_LIVE_RECORDING" : "MERGE_HLS_DOWNLOAD", taskId, outputFormat: "mp4",
      }), { taskId, live });
      await Promise.race([waitForReceipt(), send.then((response) => {
        throw new Error(`持有 ACK 前保存请求已返回：${JSON.stringify(response)}`);
      })]);
    } else {
      if (outputFormat === "mp4") await card.getByLabel("输出格式").selectOption("mp4", { timeout: 10000 });
      await card.locator(".hls-download-merge").click({ timeout: 20000 });
      if (receipt) await waitForReceipt();
    }
    native = await until(`${id} 原生 ${terminal}`, async () => {
      const records = await newRecords();
      assert.ok(records.length <= 1, JSON.stringify(records));
      return records[0]?.state === terminal && records[0];
    });
    assert.ok(native.url.startsWith("blob:"));
    const pending = await readTask();
    intent = pending?.export;
    if (outputFormat) assert.equal(pending.outputFormat, outputFormat);
    assert.equal(intent?.status, "saving");
    assert.ok(Number.isFinite(intent.startedAt));
    assert.ok(Date.parse(native.startTime) >= intent.startedAt);
    assert.equal(intent.attemptUrl, native.url, "落盘前应持久化这次原生下载的精确 Blob URL");
    assert.equal(path.basename(intent.filename), `${customStem ?? path.parse(filename).name}${outputFormat === "mp4" ? ".mp4" : ".ts"}`);
    if (terminal === "interrupted") {
      // 原生取消早于文件名决定时，DownloadItem.filename 可以为空。
      assert.deepEqual(await popup.evaluate(() => globalThis.__vdNativeCancel), { id: native.id });
      assert.equal(native.error, "USER_CANCELED");
      assert.deepEqual(diskSnapshot(), beforeDisk);
    } else {
      assert.equal(path.relative(downloadsPath, native.filename), path.normalize(intent.filename));
      const files = diskSnapshot();
      const relativeFile = path.relative(downloadsPath, native.filename);
      firstFile = verifyNewFile(beforeDisk, files, native, outputFormat === "mp4" ? files[relativeFile] : expected);
    }
  } finally {
    await receipt?.close();
  }

  const beforeRecovery = diskSnapshot();
  if (workerRestart) {
    const cdp = await context.newCDPSession(page);
    try {
      const targets = async () => (await cdp.send("Target.getTargets")).targetInfos
        .filter((item) => item.type === "service_worker" && item.url === worker.url());
      const [original] = await targets();
      assert.ok(original);
      await cdp.send("ServiceWorker.enable");
      await cdp.send("Target.closeTarget", { targetId: original.targetId });
      await cdp.send("ServiceWorker.stopAllWorkers");
      await popup.reload({ waitUntil: "load" });
      await refreshFrom(popup, page);
      // CDP 可能复用 targetId，用 Worker 全局标记区分实际执行实例。
      await until("新 Service Worker 已启动（旧实例标记消失）", async () => {
        const active = context.serviceWorkers().at(-1);
        if (!active) return null;
        const nonce = await Promise.race([
          active.evaluate(() => globalThis.__vdExportWorkerOriginal ?? null).catch(() => "closed"),
          new Promise((resolve) => setTimeout(() => resolve("timeout"), 1000)),
        ]);
        return nonce === null ? active : null;
      });
      assert.equal((await contexts())[0]?.documentId, oldDocument.documentId);
      const recovered = await until("Worker 重启后的保存意图不再卡在 saving", async () => {
        const task = await readTask();
        return ["unknown", "saved"].includes(task?.export?.status) && task;
      });
      await waitForExport(recovered.export.status);
      if (recovered.export.status === "unknown") {
        await card.locator('.hls-download[data-export-status="unknown"] .hls-download-confirm-save').click({ timeout: 20000 });
        await waitForExport("saved");
      }
      const confirmed = await readTask();
      assert.equal(confirmed?.export?.status, "saved");
      assert.equal(confirmed.export.filename, intent.filename);
      assert.deepEqual(await newRecords(), [native]);
      assert.deepEqual(diskSnapshot(), beforeRecovery);
      check(id, "仅重启 Worker 后弹窗脱离保存中，无重复文件", true, JSON.stringify({
        recoveredStatus: recovered.export.status, confirmedStatus: confirmed.export.status,
        original: original.targetId, activeTargets: (await targets()).map((t) => t.targetId),
        documentId: oldDocument.documentId, nativeId: native.id, file: firstFile,
      }));
    } finally {
      await cdp.detach();
      await page.close();
    }
    return;
  }
  await worker.evaluate(() => chrome.offscreen.closeDocument());
  assert.ok(!(await contexts()).some((item) => item.documentId === oldDocument.documentId));
  await worker.evaluate(async () => {
    if (!(await chrome.offscreen.hasDocument())) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E lost export receipt recovery",
      });
    }
  });
  const [newDocument] = await contexts();
  assert.ok(newDocument?.documentId && newDocument.documentId !== oldDocument.documentId);

  const status = terminal === "complete" ? "saved" : "failed";
  const reconciled = await until(`${id} 对账持久化为 ${status}`, async () => {
    const task = await readTask();
    return task?.export?.status === status && task;
  });
  assert.equal(reconciled.export.filename, intent.filename);
  if (outputFormat) assert.equal(reconciled.outputFormat, outputFormat);
  // 重载 Popup，从持久化恢复状态开始验证，而不是依赖旧页面收到广播。
  await popup.reload({ waitUntil: "load" });
  await refreshFrom(popup, page);
  assert.deepEqual(await newRecords(), [native]);
  assert.deepEqual(diskSnapshot(), beforeRecovery);
  if (outputFormat === "mp4") {
    console.log(`[VERIFIED] ${id}: 冷恢复后仅一条原生下载、文件与哈希不变`);
    await verifyMp4(context, native.filename, sampleDir);
    console.log(`[MEDIA OK] ${id}: 解码、播放及跳转通过`);
  }
  await waitForExport(status).catch(async (error) => {
    const cards = await popup.locator(".video-card").evaluateAll((nodes, fragment) => nodes
      .filter((node) => node.querySelector(".video-url")?.textContent?.includes(fragment))
      .map((node) => [...node.querySelectorAll("[data-live-status], [data-task-status]")].map((statusNode) => ({
        status: statusNode.getAttribute("data-live-status") ?? statusNode.getAttribute("data-task-status"),
        export: statusNode.getAttribute("data-live-export") ?? statusNode.getAttribute("data-export-status"),
      }))), filename);
    throw new Error(`${id} 已对账落库为 ${status}，Popup 未显示对应状态：${JSON.stringify(cards)}`, { cause: error });
  });
  assert.equal(await getTaskId(popup, filename), taskId);

  let retry;
  if (terminal === "interrupted") {
    await card.locator(".hls-download-export").click({ timeout: 20000 });
    assert.ok(await waitForCardAttr(popup, filename, "data-export-status", "saved", 20000));
    const [interrupted, completed, ...extra] = await newRecords();
    assert.deepEqual(interrupted, native);
    assert.equal(completed?.state, "complete");
    assert.equal(extra.length, 0);
    assert.ok(completed.url.startsWith("blob:") && completed.url !== native.url);
    assert.equal((await readTask())?.export?.status, "saved");
    retry = { native: completed, file: verifyNewFile(beforeRecovery, diskSnapshot(), completed, expected) };
  }
  check(id, terminal === "complete" ? "已落盘对账不重复下载" : "原生中断后仅显式重试落盘", true, JSON.stringify({
    taskId, oldDocumentId: oldDocument.documentId, newDocumentId: newDocument.documentId,
    intent, native, reconciled, firstFile, retry,
    counts: [Object.keys(beforeDisk).length, Object.keys(beforeRecovery).length, Object.keys(diskSnapshot()).length],
  }));
  await page.close();
}

async function runNoAudCase({ context, popup, scenario }) {
  const { id, filename, live, sampleDir } = scenario;
  const frag = `${sampleDir}/${filename}`;
  const segments = listFixtureSegments(readFixturePlaylist(sampleDir));
  const bytes = concatenateFixture(sampleDir, segments);
  const expected = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const requestCounts = () => segments.map((name) => segmentRequests.get(`${sampleDir}/${name}`) ?? 0);
  const beforeDisk = diskSnapshot();
  const beforeNative = await nativeDownloads(popup);
  const beforeRequests = requestCounts();
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/e2e/${filename}.html`, { waitUntil: "load" });
    await refreshFrom(popup, page);
    const card = popup.locator(".video-card").filter({ hasText: filename });
    const task = card.locator(live ? '[data-live-status="stopped"]' : '[data-task-status="completed"]');
    const customStem = `原始分片-${path.parse(filename).name}`;
    await card.getByLabel("文件名（不含扩展名）").fill(`${customStem}.mp4`);
    await card.locator(live ? ".live-record-btn" : ".download-btn:not(.live-record-btn)").click({ timeout: 20000 });
    if (live) {
      await card.locator(`[data-live-segments="${segments.length}"]`).waitFor({ timeout: 20000 });
      await card.getByRole("button", { name: "停止录制", exact: true }).click();
    }
    await task.waitFor({ timeout: 20000 });
    const taskId = await getTaskId(popup, frag);
    assert.ok(taskId);
    const afterFetch = requestCounts();
    assert.ok(afterFetch.every((count, index) => count > beforeRequests[index]), "应真实下载全部 TS 分片");

    const format = task.getByLabel("输出格式");
    const save = task.locator(".hls-download-merge");
    const viaMessage = process.env.VD_MP4_VIA_MESSAGE === "1";
    const sendAction = (type, outputFormat) => popup.evaluate(({ type, taskId, outputFormat }) => chrome.runtime.sendMessage({
      type, taskId, ...(outputFormat ? { outputFormat } : {}),
    }), { type, taskId, outputFormat });
    const audError = /\bAUD\b/i;
    assert.equal(await task.locator(".hls-download-save-original-ts").count(), 0);
    if (viaMessage) {
      const response = await sendAction(live ? "MERGE_LIVE_RECORDING" : "MERGE_HLS_DOWNLOAD", "mp4");
      assert.equal(response?.ok, false);
      assert.match(response?.error ?? "", audError);
    } else {
      await format.selectOption("mp4", { timeout: 10000 });
      await save.click({ timeout: 20000 });
      // Popup 顶部状态来自操作回执：在发送下一次保存请求前等待合并锁释放。
      await popup.locator(".status").filter({ hasText: audError }).waitFor({ timeout: 20000 });
    }
    const error = task.locator('.hls-download-text').filter({ hasText: /合并失败.*\bAUD\b/i });
    await error.waitFor({ timeout: 20000 });
    const errorText = await error.innerText();
    const failed = await until(`${id} 转封装失败已落库`, async () => {
      const record = await persistedTask(popup, taskId, live);
      return record?.merge?.status === "failed" && record;
    });
    assert.equal(failed?.outputFormat, "mp4");
    assert.equal(failed?.merge?.status, "failed");
    assert.equal(failed?.merge?.failureStage, "transmux");
    assert.equal(failed?.export, undefined);
    assert.deepEqual(await nativeDownloads(popup), beforeNative, "转封装失败不应创建原生下载");
    assert.deepEqual(diskSnapshot(), beforeDisk, "转封装失败不应落盘");
    assert.deepEqual(requestCounts(), afterFetch, "转封装失败期间不应重拉分片");

    const fallback = task.getByRole("button", { name: "保存原始 TS（无需重新下载）", exact: true });
    await fallback.waitFor({ timeout: 20000 });
    if (viaMessage) {
      const response = await sendAction(live ? "SAVE_LIVE_ORIGINAL_TS" : "SAVE_HLS_ORIGINAL_TS");
      assert.equal(response?.ok, true, JSON.stringify(response));
    } else {
      await fallback.click({ timeout: 20000 });
    }
    await task.and(card.locator(live ? '[data-live-export="saved"]' : '[data-export-status="saved"]')).waitFor({ timeout: 20000 });
    assert.equal(await fallback.count(), 0);
    const native = await until("原始 TS 原生下载完成", async () => {
      const records = (await nativeDownloads(popup)).filter((item) => !beforeNative.some((old) => old.id === item.id));
      assert.ok(records.length <= 1, JSON.stringify(records));
      return records[0]?.state === "complete" && records[0];
    });
    assert.ok(native.url.startsWith("blob:"));
    assert.equal(path.basename(native.filename), `${customStem}.ts`);
    const file = verifyNewFile(beforeDisk, diskSnapshot(), native, expected);
    assert.ok(fs.readFileSync(native.filename).equals(bytes), "原始 TS 必须与按清单顺序拼接的分片逐字节相同");
    assert.equal(await getTaskId(popup, frag), taskId);
    const saved = await until("同一任务的原始 TS 已落库", async () => {
      const record = await persistedTask(popup, taskId, live);
      return record?.export?.status === "saved" && record;
    });
    assert.equal(saved.outputFormat, "original");
    assert.deepEqual(requestCounts(), afterFetch, "保存原始 TS 不应重拉分片");
    check(id, "无 AUD 时 MP4 未落盘，同任务原始 TS 无需重拉且字节一致", true,
      JSON.stringify({ taskId, error: errorText, native, file, segmentRequests: afterFetch }));
  } finally {
    await page.close();
  }
}

async function setTsBudget(popup, field, value) {
  // v0.5.1 已删除预算面板；旧面板的保存逻辑就是直接写 chrome.storage.local。
  await popup.evaluate(async ({ field, value }) => {
    const { tsExportBudgetMiB } = await chrome.storage.local.get("tsExportBudgetMiB");
    const next = { segment: 64, input: 512, output: 1024, ...tsExportBudgetMiB, [field]: value };
    await chrome.storage.local.set({ tsExportBudgetMiB: next });
  }, { field, value });
  // 重载后从 storage 读回，避免把内存中的临时值当成已保存。
  await popup.reload({ waitUntil: "load" });
  const budget = await popup.evaluate(async () => (await chrome.storage.local.get("tsExportBudgetMiB")).tsExportBudgetMiB);
  assert.equal(budget?.[field], value);
}

function persistedParts(popup, taskId, hash) {
  return popup.evaluate(({ taskId, hash }) => new Promise((resolve, reject) => {
    const open = indexedDB.open("video-downloader-hls");
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.transaction.abort();
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("segments", "readonly");
      const read = tx.objectStore("segments").index("taskId").getAll(taskId);
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.oncomplete = () => {
        db.close();
        const describe = async ({ type, index, blob }) => ({
          type, index, size: blob.size,
          sha256: hash ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())))
            .map((byte) => byte.toString(16).padStart(2, "0")).join("") : undefined,
        });
        const sequential = async () => {
          const parts = [];
          for (const part of read.result) parts.push(await describe(part));
          return parts;
        };
        (hash === "sequential" ? sequential() : Promise.all(read.result.map(describe))).then(resolve, reject);
      };
    };
  }), { taskId, hash });
}

const offscreenContexts = (popup) => popup.evaluate(() => chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }));

async function fingerprintFiles(files) {
  const hash = createHash("sha256");
  let bytes = 0;
  for (const entry of files) {
    const { file, padding } = typeof entry === "string" ? { file: entry } : entry;
    for await (const chunk of fixtureChunks(file, padding)) {
      bytes += chunk.length;
      hash.update(chunk);
    }
  }
  return { bytes, sha256: hash.digest("hex") };
}

async function streamDiskSnapshot() {
  const files = {};
  for (const name of listDownloadedFiles(downloadsPath)) {
    files[name] = await fingerprintFiles([path.join(downloadsPath, name)]);
  }
  return files;
}

function listStreamStages(popup) {
  return popup.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    try {
      const dir = await root.getDirectoryHandle("stream-ts");
      const names = [];
      for await (const name of dir.keys()) names.push(name);
      return names.sort();
    } catch (error) {
      if (error.name === "NotFoundError") return [];
      throw error;
    }
  });
}

async function armStreamMatrixGate(context, popup, documentUrl, config) {
  const target = await attachOffscreen(context, popup, documentUrl);
  try {
    await target.evaluate(`(${(({ taskId, phase, action, sizes, store }) => {
      const gate = globalThis.__vdStreamMatrix = { sent: [], revoked: [], aborts: 0 };
      const undo = [];
      let resume;
      const stageName = (name) => /^[a-f0-9-]{36}\.ts$/i.test(name);
      const patch = (object, method, wrapper) => {
        const original = object[method];
        object[method] = wrapper(original);
        undo.push(() => { object[method] = original; });
      };
      const enter = (detail = {}) => { gate.hit = { phase, ...detail }; };
      const pause = (detail) => { enter(detail); return new Promise((resolve) => { resume = resolve; }); };
      gate.release = () => { resume?.(); return true; };
      gate.dispose = () => { while (undo.length) undo.pop()(); return gate.release(); };
      patch(chrome.runtime, "sendMessage", (original) => function (message, ...args) {
        if (message?.type !== "EXPORT_MERGED_BLOB" || message.taskId !== taskId) {
          return original.call(this, message, ...args);
        }
        const dispatch = () => {
          gate.sent.push({ url: message.url, filename: message.filename });
          return original.call(this, message, ...args);
        };
        if (phase === "dispatch" && !gate.hit) return pause({ url: message.url }).then(dispatch);
        const reply = dispatch();
        if (phase !== "receipt" || gate.hit) return reply;
        return Promise.resolve(reply).then(async (value) => { await pause({ reply: value }); return value; });
      });
      patch(URL, "revokeObjectURL", (original) => function (url) {
        gate.revoked.push(url);
        return original.call(this, url);
      });
      if (phase === "prepare") {
        patch(StorageManager.prototype, "getDirectory", (original) => async function (...args) {
          const root = await original.apply(this, args);
          if (!gate.hit) await pause();
          return root;
        });
      }
      if (phase === "stage-directory") {
        patch(FileSystemDirectoryHandle.prototype, "getDirectoryHandle", (original) => async function (name, ...args) {
          const directory = await original.call(this, name, ...args);
          if (name === "stream-ts" && !gate.hit) await pause();
          return directory;
        });
      }
      if (phase === "file-handle") {
        patch(FileSystemDirectoryHandle.prototype, "getFileHandle", (original) => async function (name, ...args) {
          const handle = await original.call(this, name, ...args);
          if (this.name === "stream-ts" && stageName(name) && !gate.hit) await pause({ stage: name });
          return handle;
        });
      }
      patch(FileSystemFileHandle.prototype, "createWritable", (original) => async function (...args) {
        const writable = await original.apply(this, args);
        if (!stageName(this.name)) return writable;
        const stage = this.name;
        const abort = writable.abort.bind(writable);
        const write = writable.write.bind(writable);
        const close = writable.close.bind(writable);
        writable.abort = (...params) => { gate.aborts++; return abort(...params); };
        writable.write = async (chunk) => {
          if (phase === "write" && !gate.hit && action === "quota") {
            enter({ stage });
            throw new DOMException("E2E: quota", "QuotaExceededError");
          }
          await write(chunk);
          if (phase === "write" && !gate.hit) await pause({ stage, bytes: chunk.byteLength });
        };
        writable.close = async () => {
          await close();
          if (phase === "close" && !gate.hit) await pause({ stage });
        };
        if (phase === "writable" && !gate.hit) await pause({ stage });
        return writable;
      });
      if (phase === "file-read") {
        patch(FileSystemFileHandle.prototype, "getFile", (original) => async function (...args) {
          const file = await original.apply(this, args);
          if (stageName(this.name) && !gate.hit) await pause({ stage: this.name, bytes: file.size });
          return file;
        });
      }
      if (phase === "chunk-read") {
        patch(Blob.prototype, "arrayBuffer", (original) => async function (...args) {
          const buffer = await original.apply(this, args);
          if (!gate.hit && sizes.includes(buffer.byteLength)) await pause({ bytes: buffer.byteLength });
          return buffer;
        });
      }
      // 只推迟真实 IDB 回调，不保持事务打开；其他连接仍可读取已提交的记录。
      const deferCallback = (object, prototype, property, detail) => {
        const { get, set } = Object.getOwnPropertyDescriptor(prototype, property);
        Object.defineProperty(object, property, {
          get() { return get.call(this); },
          set(callback) {
            set.call(this, function (event) { void pause(detail).then(() => callback.call(this, event)); });
          },
        });
      };
      if (phase === "segment-read" || phase === "init-read") {
        patch(IDBObjectStore.prototype, "get", (original) => function (key) {
          const request = original.call(this, key);
          const type = phase === "init-read" ? "init" : "media";
          if (this.name === "segments" && key?.[0] === taskId && key[1] === type && !gate.hit) {
            deferCallback(request, IDBRequest.prototype, "onsuccess", { index: key[2] });
          }
          return request;
        });
      }
      if (phase.endsWith("-journal")) {
        patch(IDBObjectStore.prototype, "put", (original) => function (record, ...args) {
          const request = original.call(this, record, ...args);
          const state = record?.export;
          if (gate.hit || this.name !== store || record?.taskId !== taskId || !state?.streamStage) return request;
          const boundary = state.status === "saved" ? "terminal-journal" : state.status === "saving" ?
            (state.attemptUrl ? "intent-journal" : "stage-journal") : null;
          if (boundary !== phase) return request;
          const detail = { stage: state.streamStage, url: state.attemptUrl };
          if (action === "abort-idb") {
            enter(detail);
            this.transaction.abort();
          } else {
            deferCallback(this.transaction, IDBTransaction.prototype, "oncomplete", detail);
          }
          return request;
        });
      }
      if (phase === "cleanup") {
        patch(FileSystemDirectoryHandle.prototype, "removeEntry", (original) => function (name, ...args) {
          if (this.name === "stream-ts" && stageName(name) && !gate.hit) {
            enter({ stage: name });
            return Promise.reject(new DOMException("E2E: removeEntry", "NoModificationAllowedError"));
          }
          return original.call(this, name, ...args);
        });
      }
      return true;
    }).toString()})(${JSON.stringify(config)})`);
    return target;
  } catch (error) {
    await target.close();
    throw error;
  }
}

async function capacitySampler(context, popup) {
  const query = promisify(execFile);
  const browser = selected === "chrome" ? "chrome" : "msedge";
  const cdp = await context.browser().newBrowserCDPSession();
  let browserVersion, pid;
  try {
    browserVersion = (await cdp.send("Browser.getVersion")).product;
    pid = (await cdp.send("SystemInfo.getProcessInfo")).processInfo.find(({ type }) => type === "browser")?.id;
    assert.ok(pid, "CDP 未返回浏览器根 PID");
  } finally { await cdp.detach(); }
  // 基线阶段即确保 Offscreen 存在，避免 baseline 缺少 Heap 样本。
  const worker = context.serviceWorkers()[0];
  assert.ok(worker, "容量采样需要扩展 Service Worker");
  await worker.evaluate(async () => {
    if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({
      url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E capacity measurement",
    });
  });
  const command = `
    $ErrorActionPreference = 'Stop'
    $rows = @(Get-CimInstance Win32_Process -Filter "Name = '${browser}.exe' OR Name = 'crashpad_handler.exe'")
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    [void]$ids.Add(${pid})
    do {
      $before = $ids.Count
      foreach ($row in $rows) { if ($ids.Contains($row.ParentProcessId)) { [void]$ids.Add($row.ProcessId) } }
    } until ($before -eq $ids.Count)
    $processes = @(Get-Process -Id @($ids) -ErrorAction SilentlyContinue)
    if (${pid} -notin $processes.Id) { throw 'browser root not found' }
    @{processes=$processes.Count; workingSetBytes=($processes.WorkingSet64 | Measure-Object -Sum).Sum; privateBytes=($processes.PrivateMemorySize64 | Measure-Object -Sum).Sum} | ConvertTo-Json -Compress
  `;
  const samples = path.join(capacityRoot, `samples-${capacityMiB}-${channel}-${runId}.ndjson`);
  let phase = "baseline", target, attach, pending, timer, watching = false, stopped = false, measurement;
  const peaks = {};
  const opfs = { peakUsageBytes: 0, last: undefined };
  const log = (record) => fs.appendFileSync(samples, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
  // 共享 attach Promise，防止两个探针并发创建两个 CDP 会话。
  function ensureTarget() {
    attach ??= attachOffscreen(context, popup, new URL("offscreen.html", popup.url()).href)
      .catch((error) => { attach = undefined; throw error; });
    return attach.then((value) => (target = value));
  }
  async function sample() {
    const started = Date.now();
    const label = phase;
    const row = { phase: label, elapsedMs: started };
    await Promise.all([
      query("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], { timeout: 10000, windowsHide: true })
        .then(({ stdout }) => Object.assign(row, JSON.parse(stdout)))
        .catch((error) => { row.processError = error.message; }),
      (async () => {
        try {
          const heap = await (await ensureTarget()).command("Runtime.getHeapUsage");
          row.offscreenHeapUsedBytes = heap.usedSize;
          row.offscreenBackingStorageBytes = heap.backingStorageSize;
        } catch (error) { row.heapUnavailable = error.message; }
      })(),
      (async () => {
        if (!watching) return;
        try {
          const reply = await (await ensureTarget()).command("Runtime.evaluate", {
            expression: "(async () => ({ progress: globalThis.__vdCapacityProgress ?? {}, estimate: await navigator.storage.estimate() }))()",
            awaitPromise: true, returnByValue: true,
          });
          row.opfs = reply.result.value;
        } catch (error) { row.opfsError = error.message; }
      })(),
    ]);
    row.elapsedMs = Date.now() - started;
    const peak = peaks[label] ??= { samples: 0, processSamples: 0, heapSamples: 0, opfsAttempts: 0, opfsSamples: 0 };
    peak.samples++;
    if (row.workingSetBytes !== undefined) peak.processSamples++;
    if (row.offscreenHeapUsedBytes !== undefined) peak.heapSamples++;
    for (const key of ["workingSetBytes", "privateBytes", "offscreenHeapUsedBytes", "offscreenBackingStorageBytes"]) {
      if (row[key] !== undefined) peak[key] = Math.max(peak[key] ?? 0, row[key]);
    }
    if (watching) {
      peak.opfsAttempts++;
      if (row.opfs) {
        peak.opfsSamples++;
        const usage = row.opfs.estimate?.usage;
        if (usage !== undefined) {
          peak.opfsUsageBytes = Math.max(peak.opfsUsageBytes ?? 0, usage);
          opfs.peakUsageBytes = Math.max(opfs.peakUsageBytes, usage);
        }
        let stageBytes = 0;
        for (const item of Object.values(row.opfs.progress ?? {})) {
          stageBytes = Math.max(stageBytes, item.writtenBytes ?? 0, item.fileBytes ?? 0);
        }
        peak.opfsStageBytes = Math.max(peak.opfsStageBytes ?? 0, stageBytes);
      }
    }
    if (row.opfs) opfs.last = row.opfs;
    log(row);
  }
  // 硬判据：每阶段必须有有效进程/Heap 样本，成功率≥95%；export 阶段另需 OPFS 样本。
  function summarize() {
    const errors = [];
    const phases = {};
    const rate = (ok, total) => (total ? ok / total : 0);
    for (const [label, peak] of Object.entries(peaks)) {
      const processRate = rate(peak.processSamples, peak.samples);
      const heapRate = rate(peak.heapSamples, peak.samples);
      const opfsRate = rate(peak.opfsSamples, peak.opfsAttempts);
      phases[label] = { ...peak, processRate, heapRate, opfsRate };
      if (peak.processSamples < 1) errors.push(`${label} 无有效浏览器进程样本`);
      if (peak.heapSamples < 1) errors.push(`${label} 无有效 Offscreen Heap 样本`);
      if (processRate < 0.95) errors.push(`${label} 浏览器进程采样率 ${(processRate * 100).toFixed(1)}% 低于 95%`);
      if (heapRate < 0.95) errors.push(`${label} Offscreen Heap 采样率 ${(heapRate * 100).toFixed(1)}% 低于 95%`);
      if (label === "export") {
        if (peak.opfsSamples < 1) errors.push("export 无有效 OPFS 样本");
        if (opfsRate < 0.95) errors.push(`export OPFS 采样率 ${(opfsRate * 100).toFixed(1)}% 低于 95%`);
      }
    }
    return { verdict: errors.length ? "fail" : "pass", errors, phases, ndjson: samples };
  }
  log({ browserVersion, pid });
  await sample();
  return {
    peaks, samples, log, opfs, browserVersion,
    async phase(value) {
      clearInterval(timer);
      await pending;
      phase = value;
      const tick = () => { pending = sample().finally(() => { pending = undefined; }); };
      tick();
      timer = setInterval(() => { if (!pending) tick(); }, 1000);
    },
    async watchStage() {
      const current = await ensureTarget();
      // 纯观察补丁：记录暂存生命周期与写入量，不延迟导出、不绕过生产清理。
      await current.evaluate(`(${(() => {
        const progress = globalThis.__vdCapacityProgress ??= {};
        const stageName = (name) => /^[a-f0-9-]{36}\.ts$/i.test(name);
        const entry = (name) => (progress[name] ??= {});
        const sizeOf = (data) => {
          if (data == null) return 0;
          if (typeof data === "string") return data.length;
          if (data instanceof Blob) return data.size;
          if (ArrayBuffer.isView(data)) return data.byteLength;
          if (data instanceof ArrayBuffer) return data.byteLength;
          if (typeof data === "object" && data.type === "write") return sizeOf(data.data);
          return 0;
        };
        const origGetFileHandle = FileSystemDirectoryHandle.prototype.getFileHandle;
        FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) {
          if (this.name === "stream-ts" && stageName(name) && options?.create) entry(name).createdAt = Date.now();
          return origGetFileHandle.call(this, name, options);
        };
        const origGetFile = FileSystemFileHandle.prototype.getFile;
        FileSystemFileHandle.prototype.getFile = async function (...args) {
          const file = await origGetFile.apply(this, args);
          if (stageName(this.name)) {
            globalThis.__vdCapacityStage = { name: this.name, bytes: file.size };
            const item = entry(this.name);
            item.openedAt = Date.now();
            item.fileBytes = file.size;
          }
          return file;
        };
        const origCreateWritable = FileSystemFileHandle.prototype.createWritable;
        FileSystemFileHandle.prototype.createWritable = async function (...args) {
          const writable = await origCreateWritable.apply(this, args);
          if (!stageName(this.name)) return writable;
          const item = entry(this.name);
          const origWrite = writable.write.bind(writable);
          writable.write = async (data) => {
            const result = await origWrite(data);
            item.writtenBytes = (item.writtenBytes ?? 0) + sizeOf(data);
            return result;
          };
          const origClose = writable.close.bind(writable);
          writable.close = async () => {
            const result = await origClose();
            item.closedAt = Date.now();
            return result;
          };
          return writable;
        };
        const origRemoveEntry = FileSystemDirectoryHandle.prototype.removeEntry;
        FileSystemDirectoryHandle.prototype.removeEntry = async function (name, ...args) {
          const result = await origRemoveEntry.call(this, name, ...args);
          if (this.name === "stream-ts" && stageName(name)) entry(name).removedAt = Date.now();
          return result;
        };
      }).toString()})()`);
      watching = true;
    },
    async stage() { return (await ensureTarget()).evaluate("globalThis.__vdCapacityStage"); },
    async stop() {
      if (stopped) return measurement;
      stopped = true;
      clearInterval(timer);
      await pending;
      await target?.close();
      measurement = summarize();
      console.log(JSON.stringify({ browserVersion, pid, memory: peaks, opfs: { peakUsageBytes: opfs.peakUsageBytes }, measurement }));
      if (measurement.verdict !== "pass") throw new Error(`容量测量不完整：${measurement.errors.join("；")}`);
      return measurement;
    },
  };
}

async function runStreamTsCase({ context, popup, scenario }) {
  const { id, filename, live, fault, large } = scenario;
  const timeout = capacityMiB !== null ? 600000 : large ? 180000 : 30000;
  const parts = streamMedia.get(filename);
  const expected = await fingerprintFiles(parts);
  if (capacityMiB !== null) console.log(JSON.stringify({ expected, segments: parts.length, paddingBytes: parts[0].padding }));
  const requestCounts = () => parts.map(({ url }) => segmentRequests.get(url) ?? 0);
  const beforeDisk = await streamDiskSnapshot();
  const beforeNative = await nativeDownloads(popup);
  const beforeStages = await listStreamStages(popup);
  const previousIds = new Set(beforeNative.map(({ id }) => id));
  const newNative = async () => (await nativeDownloads(popup)).filter(({ id }) => !previousIds.has(id));
  const page = await context.newPage();
  let hook, sampler, stage, exportMs, decode, fetchStarted, exportStarted, fetchMs, storageBefore, reportWritten, file, measurement;
  try {
    await page.goto(`${BASE}/e2e/${filename}.html`, { waitUntil: "load" });
    await refreshFrom(popup, page);
    const card = popup.locator(".video-card").filter({ hasText: filename });
    const status = live ? "stopped" : "completed";
    const task = card.locator(live ? '[data-live-status="stopped"]' : '[data-task-status="completed"]');
    const exportNode = (state) => task.and(card.locator(live ? `[data-live-export="${state}"]` : `[data-export-status="${state}"]`));
    const stem = path.parse(filename).name;
    await card.getByLabel("文件名（不含扩展名）").fill(stem, { timeout });
    if (capacityMiB !== null) {
      sampler = await capacitySampler(context, popup);
      await sampler.phase("fetch");
      fetchStarted = Date.now();
    }
    await card.locator(live ? ".live-record-btn" : ".download-btn:not(.live-record-btn)").click({ timeout });
    if (live) {
      await card.locator(`[data-live-segments="${parts.length}"]`).waitFor({ timeout });
      await card.getByRole("button", { name: "停止录制", exact: true }).click({ timeout });
    }
    await task.waitFor({ timeout });
    const taskId = await getTaskId(popup, filename);
    assert.ok(taskId, `${id} 缺少任务 ID`);
    const readTask = () => persistedTask(popup, taskId, live);
    const waitTask = (label, predicate) => until(`${id} ${label}`, async () => {
      const record = await readTask();
      return record?.status === status && predicate(record.export) && record;
    }, timeout);
    await waitTask("任务终态已落库且未自动保存", (state) => state === undefined);
    if (sampler) {
      await sampler.phase("source-check");
      fetchMs = Date.now() - fetchStarted;
      storageBefore = await popup.evaluate(() => navigator.storage.estimate());
      console.log(JSON.stringify({ phase: "fetch-complete", ms: fetchMs, storage: storageBefore }));
    }
    assert.deepEqual(await newNative(), []);
    assert.deepEqual(listDownloadedFiles(downloadsPath), Object.keys(beforeDisk));
    const fetched = requestCounts();
    assert.ok(fetched.every((count) => count > 0), "应实际请求每个源分片");
    // 大夹具也逐片校验哈希，避免同时把所有 IDB Blob 读入内存。
    const readParts = () => persistedParts(popup, taskId, "sequential");
    const stored = await readParts();
    assert.deepEqual(stored.map(({ size }) => size).sort((a, b) => a - b), parts.map(({ size }) => size).sort((a, b) => a - b));
    const assertSourceRetained = async () => {
      assert.equal(await getTaskId(popup, filename), taskId);
      assert.equal((await readTask())?.status, status);
      assert.deepEqual(await readParts(), stored, "保存/恢复不得改变 IDB 中的源分片");
      assert.deepEqual(requestCounts(), fetched, "保存/恢复不得重拉源分片");
    };
    const send = () => popup.evaluate((message) => chrome.runtime.sendMessage(message), {
      type: "STREAM_ORIGINAL_TS", taskId, engine: live ? "live" : "hls",
    });
    const start = () => withinStreamTime(`${id} 流式保存回执`, send(), timeout);
    const waitNative = () => until(`${id} 原生下载完成`, async () => {
      const records = await newNative();
      assert.ok(records.length <= 1, JSON.stringify(records));
      assert.notEqual(records[0]?.state, "interrupted", JSON.stringify(records));
      return records[0]?.state === "complete" && records[0];
    }, timeout);
    const assertIntent = (intent, native) => {
      assert.ok(native.url.startsWith(`blob:${popup.url().split("/index.html")[0]}/`));
      assert.equal(intent.attemptUrl, native.url);
      assert.equal(intent.bytes, expected.bytes);
      assert.ok(Number.isFinite(intent.startedAt) && Date.parse(native.startTime) >= intent.startedAt);
      assert.equal(path.basename(intent.filename), `${stem}.ts`);
      assert.equal(path.relative(downloadsPath, native.filename), path.normalize(intent.filename));
    };

    let native;
    if (fault) {
      const [oldDocument] = await offscreenContexts(popup);
      assert.ok(oldDocument?.documentId);
      const recreate = async () => {
        const worker = context.serviceWorkers().at(-1);
        assert.ok(worker, "Offscreen 重建需要扩展 Service Worker");
        await worker.evaluate(async () => {
          await chrome.offscreen.closeDocument();
          if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({
            url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E stream TS recovery",
          });
        });
        const [next] = await offscreenContexts(popup);
        assert.ok(next?.documentId && next.documentId !== oldDocument.documentId);
      };
      if (fault === "receipt") {
        // 丢弃这一条真实原生回执，保留实际落盘、原生记录和所有对账 API。
        hook = await holdExportReceipt(context, popup, oldDocument.documentUrl, taskId, true);
        await hook.evaluate(hook.expression);
        const reply = await start();
        assert.equal(reply?.ok, false, JSON.stringify(reply));
        assert.match(reply?.error ?? "", /待确认/);
        assert.equal(await hook.evaluate("globalThis.__vdHeldExportReceipt?.settled"), true);
        await hook.close();
        hook = undefined;
        const pending = (await waitTask("原生结果待确认已落库", (state) => state?.status === "unknown")).export;
        await exportNode("unknown").waitFor({ timeout });
        native = await waitNative();
        assertIntent(pending, native);
        assert.match(pending.streamStage ?? "", /\.ts$/);
        assert.ok((await listStreamStages(popup)).includes(pending.streamStage));
        const pendingDisk = await streamDiskSnapshot();
        verifyNewFile(beforeDisk, pendingDisk, native, expected);
        const retry = await start();
        assert.equal(retry?.ok, false, "待确认阶段不得再次保存");
        assert.match(retry?.error ?? "", /确认/);
        await assertSourceRetained();
        await recreate();
        await waitTask("Offscreen 重建后原生对账并清除暂存引用", (state) => state?.status === "saved" && !state.streamStage);
        assert.deepEqual(await streamDiskSnapshot(), pendingDisk, "对账不得重写或新增文件");
      } else {
        // OPFS 文件句柄已创建；在获取写入锁及发起任何原生下载前销毁文档。
        hook = await attachOffscreen(context, popup, oldDocument.documentUrl);
        await hook.evaluate(`(${(() => {
          const original = FileSystemFileHandle.prototype.createWritable;
          FileSystemFileHandle.prototype.createWritable = function (...args) {
            if (!/^[a-f0-9-]{36}\.ts$/i.test(this.name)) return original.apply(this, args);
            FileSystemFileHandle.prototype.createWritable = original;
            globalThis.__vdPausedStreamStage = this.name;
            return new Promise(() => {});
          };
        }).toString()})()`);
        const interrupted = send().catch((error) => ({ error: String(error) }));
        const stage = await until(`${id} 真实 OPFS 暂存文件已创建`, () => hook.evaluate("globalThis.__vdPausedStreamStage"), timeout);
        const writing = (await waitTask("暂存中已落库", (state) => state?.status === "saving")).export;
        assert.equal(writing.streamStage, stage);
        assert.equal(writing.attemptUrl, undefined);
        assert.ok((await listStreamStages(popup)).includes(stage));
        assert.deepEqual(await newNative(), []);
        assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
        await hook.close();
        hook = undefined;
        await recreate();
        const reply = await withinStreamTime(`${id} 被中断的保存请求结束`, interrupted, timeout);
        assert.notEqual(reply?.ok, true);
        const failed = await waitTask("重建后清理未完成暂存", (state) => state?.status === "failed" && !state.streamStage);
        assert.match(failed.export.error ?? "", /暂存未完成.*源分片已保留/);
        assert.deepEqual(await newNative(), []);
        assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
        assert.ok(!(await listStreamStages(popup)).includes(stage));
        await assertSourceRetained();
        // 恢复不自动重试；仅显式发起同任务的流式保存。
        const retried = await start();
        assert.equal(retried?.ok, true, JSON.stringify(retried));
      }
    } else if (!large) {
      await card.getByRole("button", { name: "流式保存原始 TS", exact: true }).click({ timeout });
    } else {
      if (sampler) {
        await sampler.watchStage();
        await sampler.phase("export");
        exportStarted = Date.now();
      }
      const reply = await start();
      assert.equal(reply?.ok, true, JSON.stringify(reply));
    }
    native ??= await waitNative();
    const saved = await waitTask("已保存且暂存引用已清除", (state) => state?.status === "saved" && !state.streamStage);
    if (sampler) {
      exportMs = Date.now() - exportStarted;
      stage = await sampler.stage();
      await sampler.phase("verify");
      assert.equal(stage?.bytes, expected.bytes, "实际 OPFS 暂存文件长度");
      console.log(JSON.stringify({ phase: "export-complete", exportMs, stage, native }));
    }
    assertIntent(saved.export, native);
    assert.equal(saved.export.chromeDownloadId, native.id);
    assert.match(saved.export.integrity ?? "", /TS 包同步与暂存字节数/);
    await popup.reload({ waitUntil: "load" });
    await refreshFrom(popup, page);
    await exportNode("saved").waitFor({ timeout });
    await assertSourceRetained();
    assert.deepEqual(await newNative(), [native]);
    assert.ok((await listStreamStages(popup)).every((name) => beforeStages.includes(name)));
    // 比较按清单顺序产生的完整 SHA-256 和字节数；同时断言隔离目录恰好多一个文件。
    file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, expected);
    if (large && process.env.FFMPEG) {
      const args = ["-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", "-progress", "pipe:1", "-i", native.filename,
        "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"];
      const started = Date.now();
      const { stdout } = await promisify(execFile)(process.env.FFMPEG, args, { encoding: "utf8", timeout });
      assert.match(stdout, /^progress=end\s*$/m);
      const frames = Number([...stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]);
      const durationUs = Number([...stdout.matchAll(/^out_time_us=(\d+)/gm)].at(-1)?.[1]);
      assert.ok(frames > 0 && durationUs > 0);
      decode = { frames, durationUs, ms: Date.now() - started };
    }
    // 测量硬判据先于用例判定：采样不完整时 stop() 抛错，用例不得静默通过。
    if (capacityMiB !== null) measurement = await sampler.stop();
    check(id, "原生只落盘一份 .ts，字节及顺序一致，保留源分片", true, JSON.stringify({ taskId, fault, nativeId: native.id, file, segmentRequests: fetched, decode, exportMs, stage }));
    if (capacityMiB !== null) {
      const orphanStages = (await listStreamStages(popup)).filter((name) => !beforeStages.includes(name));
      writeCapacityReport({
        runId, at: new Date().toISOString(), channel, browserVersion: sampler.browserVersion,
        capacityMiB, verdict: "pass",
        inputBytes: expected.bytes, expectedSha256: expected.sha256,
        outputBytes: file.bytes, outputSha256: file.sha256,
        segments: parts.length, segmentRequests: fetched, fetchMs, exportMs, decode,
        nativeDownloadCount: (await newNative()).length,
        memory: measurement.phases,
        measurement: { verdict: measurement.verdict, errors: measurement.errors, ndjson: measurement.ndjson },
        opfs: {
          beforeUsageBytes: storageBefore?.usage, quotaBytes: storageBefore?.quota,
          peakUsageBytes: sampler.opfs.peakUsageBytes,
          finalUsageBytes: sampler.opfs.last?.estimate?.usage,
          finalQuotaBytes: sampler.opfs.last?.estimate?.quota,
          stages: sampler.opfs.last?.progress ?? {},
          orphanStages,
        },
      });
      reportWritten = true;
    }
  } catch (error) {
    // 失败也留下独立报告（含已采集的部分指标），不覆盖、不静默。
    if (capacityMiB !== null && !reportWritten) {
      try {
        measurement = await sampler?.stop();
      } catch (measureError) {
        measurement = { verdict: "fail", errors: [String(measureError.message ?? measureError)], phases: {} };
      }
      writeCapacityReport({
        runId, at: new Date().toISOString(), channel, browserVersion: sampler?.browserVersion,
        capacityMiB, verdict: "fail", error: error.stack ?? String(error),
        inputBytes: expected.bytes, expectedSha256: expected.sha256,
        outputBytes: file?.bytes, outputSha256: file?.sha256,
        segments: parts.length, fetchMs, exportMs, decode,
        memory: measurement?.phases ?? {},
        measurement: measurement && { verdict: measurement.verdict, errors: measurement.errors, ndjson: measurement.ndjson },
        opfs: sampler && {
          beforeUsageBytes: storageBefore?.usage, quotaBytes: storageBefore?.quota,
          peakUsageBytes: sampler.opfs.peakUsageBytes,
          finalUsageBytes: sampler.opfs.last?.estimate?.usage,
          finalQuotaBytes: sampler.opfs.last?.estimate?.quota,
          stages: sampler.opfs.last?.progress ?? {},
        },
      });
      reportWritten = true;
    }
    throw error;
  } finally {
    await sampler?.stop();
    await hook?.close();
    await page.close();
  }
}

async function runStreamTsMatrixCase({ context, popup, scenario }) {
  const { id, filename, phase, action, live } = scenario;
  const engine = live ? "live" : "hls";
  const timeout = 30000;
  const parts = streamMedia.get(filename);
  const expected = await fingerprintFiles(parts.map(({ file }) => file));
  const requestCounts = () => parts.map(({ url }) => segmentRequests.get(url) ?? 0);
  const beforeDisk = await streamDiskSnapshot();
  const beforeStages = await listStreamStages(popup);
  const previousIds = new Set((await nativeDownloads(popup)).map(({ id }) => id));
  const newNative = async () => (await nativeDownloads(popup)).filter(({ id }) => !previousIds.has(id));
  const page = await context.newPage();
  let gate;
  let pending;
  const dispose = async () => {
    if (!gate) return;
    const current = gate;
    gate = undefined;
    try { await current.evaluate("globalThis.__vdStreamMatrix.dispose()"); }
    finally { await current.close(); }
  };
  const inspect = () => gate.evaluate("(({ hit, sent, revoked, aborts }) => ({ hit, sent, revoked, aborts }))(globalThis.__vdStreamMatrix)");
  try {
    await page.goto(`${BASE}/e2e/${filename}.html`, { waitUntil: "load" });
    await refreshFrom(popup, page);
    const card = popup.locator(".video-card").filter({ hasText: filename });
    const status = live ? "stopped" : "completed";
    const task = card.locator(live ? '[data-live-status="stopped"]' : '[data-task-status="completed"]');
    const cancelButton = card.getByRole("button", { name: "取消流式保存", exact: true });
    await card.getByLabel("文件名（不含扩展名）").fill(path.parse(filename).name, { timeout });
    await card.locator(live ? ".live-record-btn" : ".download-btn:not(.live-record-btn)").click({ timeout });
    if (live) {
      await card.locator(`[data-live-segments="${parts.length}"]`).waitFor({ timeout });
      await card.getByRole("button", { name: "停止录制", exact: true }).click({ timeout });
    }
    await task.waitFor({ timeout });
    const taskId = await getTaskId(popup, filename);
    assert.ok(taskId);
    const readTask = () => persistedTask(popup, taskId, live);
    const waitState = (label, predicate) => until(`${id} ${label}`, async () => {
      const record = await readTask();
      return record?.status === status && predicate(record.export) && record;
    }, timeout);
    await waitState("源任务已落库", (state) => state === undefined);
    const fetched = requestCounts();
    assert.ok(fetched.every((count) => count > 0));
    const stored = await persistedParts(popup, taskId, "sequential");
    assert.deepEqual(stored.map(({ size }) => size).sort((a, b) => a - b), parts.map(({ size }) => size).sort((a, b) => a - b));
    const assertSource = async () => {
      assert.equal((await readTask())?.status, status);
      assert.deepEqual(await persistedParts(popup, taskId, "sequential"), stored);
      assert.deepEqual(requestCounts(), fetched, "保存或恢复不得重拉分片");
    };
    const assertNoFile = async (records = []) => {
      assert.deepEqual(await newNative(), records);
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
    };
    const send = (type, extra) => withinStreamTime(`${id} ${type}`, popup.evaluate(
      (message) => chrome.runtime.sendMessage(message), { type, taskId, engine, ...extra },
    ), timeout);
    const start = () => send("STREAM_ORIGINAL_TS");
    const expectOk = (reply) => assert.equal(reply?.ok, true, JSON.stringify(reply));
    const expectRejected = (reply) => assert.equal(reply?.ok, false, JSON.stringify(reply));
    const confirm = () => send(live ? "CONFIRM_LIVE_EXPORT" : "CONFIRM_HLS_EXPORT");
    const readAttempt = () => popup.evaluate(async (id) => {
      const reply = await chrome.runtime.sendMessage({ type: "GET_ALL_UNIFIED_TASKS" });
      const item = reply?.tasks?.find(({ task }) => task?.id === id);
      if (!item) throw new Error(`运行时缺少任务 ${id}`);
      return item.task.tsExportAttempt ?? null;
    }, taskId);
    const [document] = await offscreenContexts(popup);
    assert.ok(document?.documentId);
    if (action === "interrupt") {
      // 在原生决定文件名时取消，不替换 downloads API、文件名或 DownloadItem。
      await popup.evaluate(() => {
        let handled = false;
        const listener = (item, suggest) => {
          if (handled || item.byExtensionId !== chrome.runtime.id || !item.url.startsWith("blob:")) return;
          handled = true;
          globalThis.__vdStreamNativeCancel = chrome.downloads.cancel(item.id).then(
            () => ({ id: item.id }), (error) => ({ id: item.id, error: String(error) }),
          ).finally(() => suggest());
          return true;
        };
        globalThis.__vdStreamRemoveListener = () => chrome.downloads.onDeterminingFilename.removeListener(listener);
        chrome.downloads.onDeterminingFilename.addListener(listener);
      });
    }
    const arm = (gatePhase, gateAction) => armStreamMatrixGate(context, page, document.documentUrl, {
      taskId, phase: gatePhase, action: gateAction, store: live ? "liveTasks" : "tasks",
      sizes: stored.map(({ size }) => Math.min(size, Math.floor(4 * 1024 * 1024 / 188) * 188)),
    });
    gate = await arm(phase, action);
    console.log(`[INJECT] ${id} task=${taskId}: ${phase}/${action}；使用真实任务、IDB、OPFS 和 downloads（仅指定边界注入）`);
    pending = start().then((reply) => ({ reply }), (error) => ({ error }));
    const finish = async (allowDisconnect = false) => {
      const { reply, error } = await pending;
      if (error && !allowDisconnect) throw error;
      return reply;
    };
    const waitGate = () => until(`${id} ${phase} 门闩`, async () => (await inspect()).hit, timeout);
    const cancel = (attemptId, extras) => send("CANCEL_TS_EXPORT", { attemptId, ...extras });
    const cancellable = action === "cancel" || action === "worker-cancel";
    const beforeJournal = ["init-read", "prepare", "stage-directory"].includes(phase);
    let interrupted = [];
    let firstAttempt;
    if (cancellable || action === "late-cancel" || action === "offscreen-exit") {
      const hit = await waitGate();
      const attempt = await until(`${id} 运行时尝试`, readAttempt, timeout);
      firstAttempt = attempt;
      assert.equal(attempt.mode, "stream");
      assert.equal(attempt.cancellable, action !== "late-cancel");
      const atGate = (await readTask())?.export;
      assert.equal((await readTask()).tsExportAttempt, undefined);
      if (beforeJournal) assert.equal(atGate, undefined);
      else {
        assert.equal(atGate?.status, "saving");
        assert.equal(atGate.streamStage, `${attempt.id}.ts`);
        if (hit.stage) assert.equal(atGate.streamStage, hit.stage);
        assert.equal((await listStreamStages(popup)).includes(atGate.streamStage), phase !== "stage-journal");
        if (["intent-journal", "dispatch", "receipt"].includes(phase)) {
          assert.ok(atGate.attemptUrl?.startsWith("blob:"));
          assert.equal(atGate.bytes, expected.bytes);
        } else assert.equal(atGate.attemptUrl, undefined);
      }
      if (action === "late-cancel") {
        if (phase === "dispatch") {
          assert.equal(hit.url, atGate.attemptUrl);
          await assertNoFile();
        } else {
          expectOk(hit.reply);
          const [native] = await newNative();
          assert.equal(native?.state, "complete");
          assert.equal(native.url, atGate.attemptUrl);
        }
        assert.equal((await inspect()).sent.length, phase === "dispatch" ? 0 : 1);
        assert.deepEqual((await inspect()).revoked, []);
        await cancelButton.waitFor({ state: "hidden", timeout });
        expectRejected(await cancel(attempt.id));
        expectRejected(await start());
      } else {
        await assertNoFile();
        assert.deepEqual((await inspect()).sent, []);
        if (action === "offscreen-exit") {
          // 已落库意图、尚未派发：销毁真实文档，不释放旧门闩。
          await gate.close();
          gate = undefined;
          await context.serviceWorkers().at(-1).evaluate(async () => {
            await chrome.offscreen.closeDocument();
            if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({
              url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E recovery after committed stream intent",
            });
          });
          const [next] = await offscreenContexts(popup);
          assert.ok(next?.documentId && next.documentId !== document.documentId);
          assert.notEqual((await finish(true))?.ok, true);
          const unknown = (await waitState("恢复为待确认", (state) => state?.status === "unknown")).export;
          assert.equal(unknown.attemptUrl, atGate.attemptUrl);
          assert.equal(unknown.streamStage, atGate.streamStage);
          expectRejected(await cancel(attempt.id));
          expectRejected(await start());
          expectOk(await confirm());
          assert.equal((await readTask()).export.status, "unknown", "没有精确原生记录时不可猜测终态");
          assert.deepEqual(await listStreamStages(popup), [...beforeStages, unknown.streamStage].sort());
          await assertSource();
          await assertNoFile();
          check(id, "重建后保留待确认意图，不重派或误删暂存", true, JSON.stringify({ taskId, stage: unknown.streamStage }));
          return;
        }
        if (action === "worker-cancel") {
          await restartTsWorker(context, popup, page);
          assert.equal((await offscreenContexts(popup))[0]?.documentId, document.documentId);
          assert.deepEqual(await readAttempt(), attempt);
        }
        await cancelButton.waitFor({ timeout });
        expectRejected(await cancel(`${attempt.id}-stale`));
        expectRejected(await cancel(attempt.id, { engine: live ? "hls" : "live" }));
        expectRejected(await start());
        if (action === "worker-cancel") {
          // 此行走真实按钮；观察已接受的取消，再释放写入门闩。
          await cancelButton.click({ timeout });
          await until(`${id} 按钮取消已接受`, async () => (await readAttempt())?.cancellable === false, timeout);
        } else expectOk(await cancel(attempt.id));
        expectRejected(await cancel(attempt.id));
      }
      await gate.evaluate("globalThis.__vdStreamMatrix.release()");
    }
    const reply = await finish(action === "worker-cancel");
    const result = await inspect();
    if (action !== "interrupt") assert.equal(result.hit?.phase, phase);
    if (cancellable) {
      if (action !== "worker-cancel") expectOk(reply);
      const done = (await waitState("取消已清理", (state) => !state?.streamStage && (
        beforeJournal ? state === undefined : state?.status === "failed"
      ))).export;
      if (done) assert.match(done.error, /取消流式保存.*源分片已保留/);
      assert.deepEqual(result.sent, []);
      assert.equal(result.aborts, beforeJournal || ["stage-journal", "file-handle", "intent-journal"].includes(phase) ? 0 : 1);
      if (phase === "intent-journal") assert.deepEqual(result.revoked, [result.hit.url]);
    } else if (action === "abort-idb" && phase === "terminal-journal") {
      expectRejected(reply);
      const unknown = (await waitState("终态提交失败后待确认", (state) => state?.status === "unknown")).export;
      const [native] = await newNative();
      assert.equal(native?.state, "complete");
      assert.equal(unknown.chromeDownloadId, native.id);
      assert.equal(unknown.attemptUrl, native.url);
      assert.equal(unknown.attemptUrl, result.sent[0]?.url);
      assert.equal(unknown.streamStage, result.hit.stage);
      assert.deepEqual(result.revoked, []);
      assert.ok((await listStreamStages(popup)).includes(unknown.streamStage));
      expectRejected(await start());
      expectOk(await confirm());
    } else if (action === "remove-failure") {
      expectOk(reply);
      const retained = (await waitState("删除失败仍保留引用", (state) => state?.status === "saved" && state.streamStage)).export;
      assert.equal(retained.streamStage, result.hit.stage);
      assert.ok((await listStreamStages(popup)).includes(retained.streamStage));
      expectOk(await confirm());
    } else if (action === "late-cancel") expectOk(reply);
    else if (action === "interrupt") {
      expectRejected(reply);
      const cancelResult = await popup.evaluate(() => globalThis.__vdStreamNativeCancel);
      assert.ok(cancelResult?.id !== undefined && !cancelResult.error, JSON.stringify(cancelResult));
      interrupted = await newNative();
      assert.equal(interrupted.length, 1);
      assert.equal(interrupted[0].state, "interrupted");
      assert.equal(interrupted[0].id, cancelResult.id);
      assert.equal(interrupted[0].url, result.sent[0]?.url);
      const failed = (await waitState("原生中断已落库", (state) => state?.status === "failed" && !state.streamStage)).export;
      assert.equal(failed.chromeDownloadId, cancelResult.id);
    } else {
      expectRejected(reply);
      assert.deepEqual(result.sent, []);
      if (action === "quota") {
        const failed = (await waitState("配额错误已清理", (state) => state?.status === "failed" && !state.streamStage)).export;
        assert.match(failed.error, /空间不足.*源分片已保留/);
        assert.equal(result.aborts, 1);
      } else if (phase === "stage-journal") {
        assert.equal((await readTask()).export, undefined);
      } else {
        await waitState("意图事务回滚后已清理", (state) => state?.status === "failed" && !state.streamStage);
        assert.deepEqual(result.revoked, [result.hit.url]);
      }
    }
    assert.deepEqual(await listStreamStages(popup), beforeStages);
    await assertSource();
    await until(`${id} 运行时尝试已清除`, async () => !(await readAttempt()), timeout);
    const alreadySaved = ["late-cancel", "remove-failure"].includes(action) || phase === "terminal-journal";
    if (!alreadySaved) {
      await assertNoFile(interrupted);
      if (action === "worker-cancel") {
        await dispose();
        gate = await arm("write", "cancel");
        pending = start().then((reply) => ({ reply }), (error) => ({ error }));
        await waitGate();
        const retry = await until(`${id} 新尝试`, readAttempt, timeout);
        assert.notEqual(retry.id, firstAttempt.id);
        assert.equal(retry.cancellable, true);
        expectRejected(await cancel(firstAttempt.id));
        assert.deepEqual(await readAttempt(), retry);
        await gate.evaluate("globalThis.__vdStreamMatrix.release()");
        expectOk(await finish());
      } else expectOk(await start());
    }
    const saved = (await waitState("成功保存且已清理", (state) => state?.status === "saved" && !state.streamStage)).export;
    expectRejected(await start()); // saved 不可再次派发
    const records = await newNative();
    assert.equal(records.length, interrupted.length + 1);
    assert.deepEqual(records.slice(0, interrupted.length), interrupted);
    const native = records.at(-1);
    assert.equal(native.state, "complete");
    assert.equal(saved.chromeDownloadId, native.id);
    assert.equal(saved.attemptUrl, native.url);
    assert.equal(saved.bytes, expected.bytes);
    assert.match(saved.integrity ?? "", /TS 包同步与暂存字节数/);
    assert.deepEqual(await listStreamStages(popup), beforeStages);
    await assertSource();
    const file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, expected);
    const final = await inspect();
    assert.equal(final.sent.length, interrupted.length + 1);
    assert.ok(final.revoked.includes(native.url), "终态提交后必须撤销 Blob URL");
    check(id, "门闩、状态/暂存、重复请求和实盘哈希符合预期", true, JSON.stringify({ taskId, phase, action, nativeId: native.id, file }));
  } finally {
    try { await dispose(); }
    finally {
      if (action === "interrupt") await popup.evaluate(() => globalThis.__vdStreamRemoveListener?.());
      await page.close();
    }
  }
}

// 浏览器彻底退出（关闭整个持久化上下文）后用同一 userDataDir 重开：
// IDB / OPFS 按扩展 ID 留在 profile 中，运行时尝试与 Blob URL 随进程消失。
// replace() 立即把主循环切换到新会话，后续断言失败也不影响其余用例。
async function runStreamTsBrowserRestartCase({ context, popup, scenario, replace }) {
  const { id, filename, phase, live } = scenario;
  const engine = live ? "live" : "hls";
  const timeout = 30000;
  const restartTimeout = 60000;
  const parts = streamMedia.get(filename);
  const expected = await fingerprintFiles(parts.map(({ file }) => file));
  const requestCounts = () => parts.map(({ url }) => segmentRequests.get(url) ?? 0);
  const beforeDisk = await streamDiskSnapshot();
  const beforeStages = await listStreamStages(popup);
  const previousIds = new Set((await nativeDownloads(popup)).map(({ id }) => id));
  const extensionId = new URL(popup.url()).hostname;
  const page = await context.newPage();
  let gate;
  let nextPage;
  try {
    await page.goto(`${BASE}/e2e/${filename}.html`, { waitUntil: "load" });
    await refreshFrom(popup, page);
    const card = popup.locator(".video-card").filter({ hasText: filename });
    const status = live ? "stopped" : "completed";
    const task = card.locator(live ? '[data-live-status="stopped"]' : '[data-task-status="completed"]');
    await card.getByLabel("文件名（不含扩展名）").fill(path.parse(filename).name, { timeout });
    await card.locator(live ? ".live-record-btn" : ".download-btn:not(.live-record-btn)").click({ timeout });
    if (live) {
      await card.locator(`[data-live-segments="${parts.length}"]`).waitFor({ timeout });
      await card.getByRole("button", { name: "停止录制", exact: true }).click({ timeout });
    }
    await task.waitFor({ timeout });
    const taskId = await getTaskId(popup, filename);
    assert.ok(taskId);
    const readTask = () => persistedTask(popup, taskId, live);
    await until(`${id} 源任务已落库`, async () => {
      const record = await readTask();
      return record?.status === status && record.export === undefined && record;
    }, timeout);
    const fetched = requestCounts();
    assert.ok(fetched.every((count) => count > 0));
    const stored = await persistedParts(popup, taskId, "sequential");
    assert.deepEqual(stored.map(({ size }) => size).sort((a, b) => a - b), parts.map(({ size }) => size).sort((a, b) => a - b));
    const send = (target, type, extra) => withinStreamTime(`${id} ${type}`, target.evaluate(
      (message) => chrome.runtime.sendMessage(message), { type, taskId, engine, ...extra },
    ), timeout);
    const readAttempt = (target) => target.evaluate(async (task) => {
      const reply = await chrome.runtime.sendMessage({ type: "GET_ALL_UNIFIED_TASKS" });
      return reply?.tasks?.find(({ task: item }) => item?.id === task)?.task.tsExportAttempt ?? null;
    }, taskId);
    const readView = (target) => target.evaluate(async (task) => {
      const reply = await chrome.runtime.sendMessage({ type: "GET_ALL_UNIFIED_TASKS" });
      return reply?.tasks?.find(({ task: item }) => item?.id === task)?.task.export ?? null;
    }, taskId);
    const [document] = await offscreenContexts(popup);
    assert.ok(document?.documentId);
    gate = await armStreamMatrixGate(context, popup, document.documentUrl, {
      taskId, phase, action: "cancel", store: live ? "liveTasks" : "tasks",
      sizes: stored.map(({ size }) => Math.min(size, Math.floor(4 * 1024 * 1024 / 188) * 188)),
    });
    console.log(`[INJECT] ${id} task=${taskId}: ${phase}/browser-restart；门闩命中后彻底关闭浏览器并以同一 profile 重开`);
    const pending = send(popup, "STREAM_ORIGINAL_TS").then((reply) => ({ reply }), (error) => ({ error }));
    await until(`${id} ${phase} 门闩`, async () => (await gate.evaluate("(({ hit }) => ({ hit }))(globalThis.__vdStreamMatrix)")).hit, timeout);
    const attempt = await until(`${id} 运行时尝试`, () => readAttempt(popup), timeout);
    assert.equal(attempt.mode, "stream");
    const atGate = (await readTask()).export;
    assert.equal(atGate?.status, "saving");
    assert.equal(atGate.streamStage, `${attempt.id}.ts`);
    if (phase === "intent-journal") {
      assert.ok(atGate.attemptUrl?.startsWith("blob:"));
      assert.equal(atGate.bytes, expected.bytes);
    } else assert.equal(atGate.attemptUrl, undefined);
    assert.deepEqual((await nativeDownloads(popup)).filter(({ id }) => !previousIds.has(id)), []);
    assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
    const stageName = atGate.streamStage;
    const attemptUrl = atGate.attemptUrl;

    // 彻底退出：整个浏览器进程树关闭，门闩与在途保存请求随进程消失。
    await context.close();
    gate = undefined;
    await pending;
    const relaunched = selected === "chrome" ? await launchChromeStable() : await launchExtension({
      dist: DIST, browsersPath: path.join(ROOT, ".pw-browsers"), userDataDir, downloadsPath, channel: channels[selected],
    });
    assert.equal(relaunched.extensionId, extensionId, "同一 profile 重开后扩展 ID 必须一致");
    const nextContext = relaunched.context;
    const nextPopup = await openPopup(nextContext, relaunched.extensionId);
    replace({ context: nextContext, popup: nextPopup });
    const downloadCdp = await nextContext.newCDPSession(nextPopup);
    try {
      await downloadCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsPath });
    } finally { await downloadCdp.detach(); }
    nextPage = await nextContext.newPage();
    // 新 UI 按 URL 绑定任务：重开夹具页会让旧任务绑进卡片而离开全局列表。
    // 导航到无媒体页面，保持任务未绑定、留在全局列表。
    await nextPage.goto("about:blank", { waitUntil: "load" });
    await refreshFrom(nextPopup, nextPage);
    const readRestored = () => persistedTask(nextPopup, taskId, live);
    const waitRestored = (label, predicate) => until(`${id} ${label}`, async () => {
      const record = await readRestored();
      return record?.status === status && predicate(record.export) && record.export;
    }, restartTimeout);
    const assertSource = async () => {
      assert.equal((await readRestored())?.status, status);
      assert.deepEqual(await persistedParts(nextPopup, taskId, "sequential"), stored);
      assert.deepEqual(requestCounts(), fetched, "重启或恢复不得重拉分片");
    };
    assert.equal(await readAttempt(nextPopup), null, "重启后运行时尝试必须消失");
    // 重启后 Offscreen 不会自动创建：统一视图按恢复规则显示「待确认」，
    // 持久化记录仍保留 saving 与暂存引用，直到真实用户操作唤起引擎。
    const view = await until(`${id} 重启后视图待确认`, async () => {
      const state = await readView(nextPopup);
      return state?.status === "unknown" && state;
    }, restartTimeout);
    assert.equal(view.streamStage, stageName);
    assert.equal((await readRestored())?.export?.status, "saving");
    // 真实用户路径：点「确认保存结果」创建 Offscreen 并触发暂存恢复。
    const wake = await send(nextPopup, live ? "CONFIRM_LIVE_EXPORT" : "CONFIRM_HLS_EXPORT");
    assert.equal(wake?.ok, true, JSON.stringify(wake));
    if (phase === "writable") {
      const failed = await waitRestored("重启后清理未完成暂存", (state) => state?.status === "failed" && !state.streamStage);
      assert.match(failed.error ?? "", /暂存未完成.*源分片已保留/);
      assert.deepEqual(await listStreamStages(nextPopup), beforeStages);
      await assertSource();
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
      const basename = `${path.parse(filename).name}.ts`;
      assert.ok(!(await nativeDownloads(nextPopup)).some(({ filename: name }) => name && path.basename(name) === basename), "重启不得补发下载");
      const sessionIds = new Set((await nativeDownloads(nextPopup)).map(({ id }) => id));
      const retry = await send(nextPopup, "STREAM_ORIGINAL_TS");
      assert.equal(retry?.ok, true, JSON.stringify(retry));
      const saved = await waitRestored("重启后重试已保存", (state) => state?.status === "saved" && !state.streamStage);
      const records = (await nativeDownloads(nextPopup)).filter(({ id }) => !sessionIds.has(id));
      assert.equal(records.length, 1);
      const native = records[0];
      assert.equal(native.state, "complete");
      assert.equal(saved.chromeDownloadId, native.id);
      assert.equal(saved.attemptUrl, native.url);
      assert.equal(saved.bytes, expected.bytes);
      assert.match(saved.integrity ?? "", /TS 包同步与暂存字节数/);
      assert.deepEqual(await listStreamStages(nextPopup), beforeStages);
      await assertSource();
      const file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, expected);
      await nextPopup.reload({ waitUntil: "load" });
      await refreshFrom(nextPopup, nextPage);
      // 重启后标签页为无媒体的 about:blank，任务未绑定任何可见视频 URL，
      // 按设计留在「其他下载任务」全局列表，不进入检测卡片。
      const savedInList = await nextPopup.waitForFunction(
        (id) => {
          const item = [...document.querySelectorAll(".download-task")]
            .find((node) => node.dataset.taskId === id);
          const el = item?.querySelector(".hls-download");
          return el?.getAttribute("data-export-status") === "saved";
        },
        taskId,
        { timeout },
      ).then(() => true, () => false);
      assert.ok(savedInList, "重启后全局任务列表应显示已保存");
      check(id, "浏览器彻底重启后清理未完成暂存，重试仅落盘一份", true, JSON.stringify({ taskId, phase, nativeId: native.id, file }));
    } else {
      const unknown = await waitRestored("重启后保留待确认意图", (state) => state?.status === "unknown" && state.streamStage === stageName);
      assert.equal(unknown.attemptUrl, attemptUrl);
      assert.ok((await listStreamStages(nextPopup)).includes(stageName));
      await assertSource();
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
      assert.ok(!(await nativeDownloads(nextPopup)).some(({ url }) => url === attemptUrl), "重启后不得自动重派");
      const confirm = await send(nextPopup, live ? "CONFIRM_LIVE_EXPORT" : "CONFIRM_HLS_EXPORT");
      assert.equal(confirm?.ok, true, JSON.stringify(confirm));
      assert.equal((await readRestored()).export.status, "unknown", "没有精确原生记录时不可猜测终态");
      assert.equal((await send(nextPopup, "STREAM_ORIGINAL_TS"))?.ok, false);
      assert.equal((await send(nextPopup, "CANCEL_TS_EXPORT", { attemptId: attempt.id }))?.ok, false);
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
      check(id, "浏览器彻底重启后保留待确认意图与暂存，不重派或误删", true, JSON.stringify({ taskId, phase, stage: stageName }));
    }
  } finally {
    if (gate) {
      await gate.evaluate("globalThis.__vdStreamMatrix.dispose()").catch(() => {});
      await gate.close().catch(() => {});
    }
    await page.close().catch(() => {});
    await nextPage?.close().catch(() => {});
  }
}

async function withinStreamTime(label, promise, timeout) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`超时：${label}`)), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function pauseTsRead(context, popup, documentUrl, sizes) {
  const target = await attachOffscreen(context, popup, documentUrl);
  try {
    await target.evaluate(`(${((sizes) => {
      const originalSend = chrome.runtime.sendMessage;
      const originalRead = Blob.prototype.arrayBuffer;
      const gate = globalThis.__vdTsRead = { bytes: 0 };
      chrome.runtime.sendMessage = function (message, ...args) {
        const response = originalSend.call(this, message, ...args);
        if (message?.type === "GET_TS_EXPORT_BUDGET") {
          return Promise.resolve(response).then((value) => { gate.budget = value; return value; });
        }
        return response;
      };
      Blob.prototype.arrayBuffer = async function (...args) {
        const bytes = await originalRead.apply(this, args);
        if (gate.budget?.ok === true && !gate.bytes && sizes.includes(this.size)) {
          gate.bytes = bytes.byteLength;
          await new Promise((resolve) => { gate.resume = resolve; });
        }
        return bytes;
      };
      gate.release = () => {
        chrome.runtime.sendMessage = originalSend;
        Blob.prototype.arrayBuffer = originalRead;
        gate.resume?.();
      };
    }).toString()})(${JSON.stringify(sizes)})`);
    return target;
  } catch (error) {
    await target.close();
    throw error;
  }
}

async function restartTsWorker(context, popup, page) {
  const worker = context.serviceWorkers().at(-1);
  await worker.evaluate(() => { globalThis.__vdTsWorkerBeforeRestart = true; });
  const cdp = await context.newCDPSession(page);
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const target = targetInfos.find((item) => item.type === "service_worker" && item.url === worker.url());
    assert.ok(target);
    await cdp.send("ServiceWorker.enable");
    await cdp.send("Target.closeTarget", { targetId: target.targetId });
    await cdp.send("ServiceWorker.stopAllWorkers");
    await popup.reload({ waitUntil: "load" });
    await refreshFrom(popup, page);
    await until("TS Service Worker 新实例", async () => {
      const active = context.serviceWorkers().at(-1);
      return active && (await Promise.race([
        active.evaluate(() => globalThis.__vdTsWorkerBeforeRestart ?? null).catch(() => false),
        delay(1000, false),
      ])) === null && active;
    });
  } finally {
    await cdp.detach();
  }
}

async function runTsBudgetCase({ context, popup, scenario }) {
  const { id, filename, live, restart, saveOriginal, outputLimit } = scenario;
  const isLarge = scenario === largeCase;
  const timeout = isLarge ? 180000 : 20000;
  const parts = budgetMedia.get(filename);
  const outputSource = outputLimit && !isLarge ? outputFixture() : undefined;
  const requestCounts = () => parts.map((name) => segmentRequests.get(name) ?? 0);
  const beforeDisk = diskSnapshot();
  const beforeNative = await nativeDownloads(popup);
  const page = await context.newPage();
  let gate;
  try {
    const field = outputLimit ? "output" : "input";
    await setTsBudget(popup, field, outputLimit ?? (restart ? 512 : 1));
    await page.goto(`${BASE}/e2e/${filename}.html`, { waitUntil: "load" });
    await refreshFrom(popup, page);
    const card = popup.locator(".video-card").filter({ hasText: filename });
    const status = live ? "stopped" : "completed";
    const task = card.locator(live ? '[data-live-status="stopped"]' : '[data-task-status="completed"]');
    const cancel = card.getByRole("button", { name: "取消转封装", exact: true });
    const merge = task.locator(".hls-download-merge");
    const clickMp4 = async () => {
      const format = task.getByLabel("输出格式");
      await merge.waitFor({ timeout });
      if (await format.count()) await format.selectOption("mp4", { timeout });
      // 转封装失败后 UI 可能保留 MP4 格式，只显示「重试保存 MP4」。
      await merge.and(task.getByRole("button", { name: /^(?:重试)?保存 MP4$/ })).click({ timeout });
    };
    await card.locator(live ? ".live-record-btn" : ".download-btn:not(.live-record-btn)").click({ timeout });
    if (live) {
      await card.locator(`[data-live-segments="${parts.length}"]`).waitFor({ timeout });
      await card.getByRole("button", { name: "停止录制", exact: true }).click();
    }
    await task.waitFor({ timeout });
    const taskId = await getTaskId(popup, filename);
    assert.ok(taskId);
    const readTask = () => persistedTask(popup, taskId, live);
    const readAttempt = () => popup.evaluate(async (id) => {
      const response = await chrome.runtime.sendMessage({ type: "GET_ALL_UNIFIED_TASKS" });
      const item = response?.tasks?.find(({ task }) => task?.id === id);
      if (!item) throw new Error(`缺少运行时任务 ${id}`);
      return item.task.tsExportAttempt ?? null;
    }, taskId);
    const ready = await until(`${id} 已持久化 ${status}`, async () => {
      const record = await readTask();
      return record?.status === status && record;
    }, timeout);
    const afterFetch = requestCounts();
    assert.ok(afterFetch.every((count) => count > 0), "每个媒体分片都应真实请求");
    const stored = await persistedParts(popup, taskId, !isLarge);
    assert.equal(stored.length, parts.length);
    const inputBytes = stored.reduce((sum, part) => sum + part.size, 0);
    assert.ok(inputBytes > (outputLimit ?? 1) * 1024 ** 2 && inputBytes <= 512 * 1024 ** 2);
    const assertPartsAndRequestsUnchanged = async () => {
      assert.deepEqual(await persistedParts(popup, taskId, !isLarge), stored, "IDB 中的实际分片未变化");
      assert.deepEqual(requestCounts(), afterFetch, "不应重新请求分片");
    };
    const assertUnchanged = async () => {
      await assertPartsAndRequestsUnchanged();
      assert.deepEqual(await nativeDownloads(popup), beforeNative, "不应新增原生下载");
      assert.deepEqual(diskSnapshot(), beforeDisk, "不应新增文件");
    };

    let budgetError;
    if (!restart) {
      await clickMp4();
      const error = outputLimit ? /超过 MP4 输出字节上限/ : /超过累计 TS 输入字节上限/;
      await task.locator(".hls-download-text").filter({ hasText: error }).waitFor({ timeout });
      await popup.locator(".status").filter({ hasText: error }).waitFor({ timeout });
      const failed = await readTask();
      assert.equal(failed?.merge?.status, "failed");
      assert.equal(failed.merge.failureStage, "transmux");
      assert.match(failed.merge.error ?? "", error);
      assert.equal(failed.export, undefined);
      await assertUnchanged();
      if (isLarge) {
        check(id, "480 MiB 输出预算拒绝旧 TS 夹具，未保存文件", true, JSON.stringify({ taskId, inputBytes, error: failed.merge.error }));
        return;
      }
      budgetError = failed.merge.error;
      await setTsBudget(popup, field, outputLimit ? 16 : 512);
      await refreshFrom(popup, page);
    } else {
      const [oldDocument] = await offscreenContexts(popup);
      assert.ok(oldDocument?.documentId);
      const startPausedAttempt = async () => {
        gate = await pauseTsRead(context, popup, oldDocument.documentUrl, stored.map(({ size }) => size));
        await clickMp4();
        const paused = await until(`${id} 已收到真实预算并读完首个 TS Blob`, () => gate.evaluate(
          "globalThis.__vdTsRead.bytes && ({ bytes: globalThis.__vdTsRead.bytes, budget: globalThis.__vdTsRead.budget })"
        ));
        assert.equal(paused.budget.ok, true);
        assert.equal(paused.budget.budget?.input, 512);
        await cancel.waitFor({ timeout });
        const attempt = await until(`${id} 可取消尝试`, async () => {
          const attempt = await readAttempt();
          return attempt?.cancellable === true && attempt.id && attempt;
        });
        assert.equal((await readTask()).tsExportAttempt, undefined, "尝试 ID 仅属于运行时");
        return attempt;
      };
      const first = await startPausedAttempt();
      if (restart === "worker") {
        await restartTsWorker(context, popup, page);
        assert.equal((await offscreenContexts(popup))[0]?.documentId, oldDocument.documentId);
        await cancel.waitFor({ timeout });
        assert.deepEqual(await readAttempt(), first, "仅重启 Worker 应恢复同一尝试");
      }
      // 只观察真实按钮发出的请求/回执；等取消被接受，再释放实际读片结果。
      await popup.evaluate(() => {
        const original = chrome.runtime.sendMessage;
        chrome.runtime.sendMessage = function (message, ...args) {
          const response = original.call(this, message, ...args);
          if (message?.type !== "CANCEL_TS_EXPORT") return response;
          chrome.runtime.sendMessage = original;
          return Promise.resolve(response).then((reply) => {
            globalThis.__vdTsCancel = { message, reply };
            return reply;
          });
        };
      });
      await cancel.click({ timeout });
      const cancelled = await until(`${id} UI 取消回执`, () => popup.evaluate(() => globalThis.__vdTsCancel));
      assert.equal(cancelled.message.taskId, taskId);
      assert.equal(cancelled.message.attemptId, first.id);
      assert.equal(cancelled.reply?.ok, true, JSON.stringify(cancelled.reply));
      await gate.evaluate("globalThis.__vdTsRead.release()");
      await gate.close();
      gate = undefined;
      const waitIdle = async () => {
        await until(`${id} 转封装锁释放`, async () => (await readAttempt()) === null);
        await cancel.waitFor({ state: "hidden", timeout });
        await merge.waitFor({ timeout });
        const record = await readTask();
        assert.equal(record.status, status);
        assert.deepEqual(record.merge, ready.merge);
        assert.deepEqual(record.export, ready.export);
        assert.doesNotMatch(await task.innerText(), /(?:合并|转封装|保存)失败/);
        await assertUnchanged();
      };
      await waitIdle();
      if (restart === "offscreen") {
        const second = await startPausedAttempt();
        assert.notEqual(second.id, first.id);
        const worker = context.serviceWorkers().at(-1);
        await gate.close();
        gate = undefined;
        await worker.evaluate(async () => {
          await chrome.offscreen.closeDocument();
          await chrome.offscreen.createDocument({
            url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E interrupted TS conversion recovery",
          });
        });
        await popup.reload({ waitUntil: "load" });
        await refreshFrom(popup, page);
        const [newDocument] = await offscreenContexts(popup);
        assert.ok(newDocument?.documentId && newDocument.documentId !== oldDocument.documentId);
        await waitIdle();
      }
    }

    let source;
    if (saveOriginal) {
      // 取消不是转封装失败：使用正常的格式选择器，而非失败专用的兜底入口。
      assert.equal(await task.locator(".hls-download-save-original-ts").count(), 0);
      source = Buffer.concat(parts.map((name) => budgetRoutes[name].body));
      assert.equal(inputBytes, source.length);
      await task.getByLabel("输出格式").selectOption("original", { timeout });
      await merge.and(task.getByRole("button", { name: "保存原格式（TS）", exact: true })).click({ timeout });
    } else {
      await clickMp4();
    }
    await task.and(card.locator(live ? '[data-live-export="saved"]' : '[data-export-status="saved"]')).waitFor({ timeout });
    const native = await until(`${id} 原生 ${saveOriginal ? "TS" : "MP4"} 下载完成`, async () => {
      const records = (await nativeDownloads(popup)).filter((item) => !beforeNative.some((old) => old.id === item.id));
      assert.ok(records.length <= 1, JSON.stringify(records));
      return records[0]?.state === "complete" && records[0];
    }, timeout);
    assert.ok(native.url.startsWith("blob:") && native.filename.endsWith(saveOriginal ? ".ts" : ".mp4") && native.totalBytes > 0);
    const afterDisk = diskSnapshot();
    const expected = source
      ? { bytes: source.length, sha256: createHash("sha256").update(source).digest("hex") }
      : afterDisk[path.relative(downloadsPath, native.filename)];
    const file = verifyNewFile(beforeDisk, afterDisk, native, expected);
    if (source) {
      assert.ok(fs.readFileSync(native.filename).equals(source), "保存的 TS 必须与清单顺序拼接的源分片逐字节相同");
    } else {
      if (outputLimit) assert.ok(file.bytes > outputLimit * 1024 ** 2, "提高预算后，产物必须确实超过原输出限额");
      await verifyMp4(context, native.filename, SAMPLE_DIR, outputSource);
    }
    await assertPartsAndRequestsUnchanged();
    assert.equal(await getTaskId(popup, filename), taskId);
    const saved = await readTask();
    assert.equal(saved.export?.status, "saved");
    assert.equal(saved.outputFormat, saveOriginal ? "original" : "mp4");
    assert.deepEqual(await nativeDownloads(popup), [...beforeNative, native]);
    assert.deepEqual(diskSnapshot(), afterDisk);
    const detail = saveOriginal ? "取消后零新增；显式保存原始 TS，仅一次原生下载且字节一致"
      : outputLimit ? "1 MiB 输出限额拒绝 MP4；调高后用同一批分片仅保存一次"
      : "真实 UI 导出、保留分片与显式重试仅保存一次";
    check(id, detail, true, JSON.stringify({ taskId, inputBytes, outputLimit, budgetError,
      segmentRequests: afterFetch, nativeId: native.id, file }));
  } finally {
    if (gate) {
      await gate.evaluate("globalThis.__vdTsRead.release()").catch(() => {});
      await gate.close();
    }
    await page.close();
  }
}

async function launchChromeStable() {
  const { chromium } = await import("playwright-core");
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chrome",
    headless: false,
    viewport: { width: 420, height: 900 },
    downloadsPath,
    ignoreDefaultArgs: ["--disable-extensions"],
    // Chrome Stable ignores --load-extension. Playwright uses a local CDP pipe.
    args: ["--enable-unsafe-extension-debugging"],
  });
  try {
    const browserCdp = await context.browser().newBrowserCDPSession();
    try {
      const { product } = await browserCdp.send("Browser.getVersion");
      const { id: extensionId } = await browserCdp.send("Extensions.loadUnpacked", { path: DIST });
      const isExtensionWorker = (worker) => worker.url().startsWith(`chrome-extension://${extensionId}/`);
      const worker = context.serviceWorkers().find(isExtensionWorker) ?? await context.waitForEvent("serviceworker", {
        predicate: isExtensionWorker, timeout: 20000,
      });
      const actualVersion = await worker.evaluate(() => chrome.runtime.getManifest().version);
      assert.equal(actualVersion, JSON.parse(fs.readFileSync(path.join(DIST, "manifest.json"), "utf8")).version);
      console.log(`${product}; worker=${worker.url()}; extensionVersion=${actualVersion}`);
      return { context, extensionId };
    } finally {
      await browserCdp.detach();
    }
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

const staticServer = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes: streamTsOnly ? streamRoutes : { ...recoveryRoutes, ...budgetRoutes },
  onRequest(_request, pathname) {
    if ((pathname.startsWith(`${NO_AUD_DIR}/`) || pathname.startsWith("/e2e/ts-budget/") ||
        pathname.startsWith("/e2e/stream-ts/")) && pathname.endsWith(".ts")) {
      segmentRequests.set(pathname, (segmentRequests.get(pathname) ?? 0) + 1);
    }
  },
});
let session;

try {
  // Chromium 的真实文件名模式由浏览器处理目标路径；预先为隔离 profile 指定下载根目录。
  const defaultProfile = path.join(userDataDir, "Default");
  fs.mkdirSync(defaultProfile);
  fs.writeFileSync(path.join(defaultProfile, "Preferences"), JSON.stringify({
    download: { default_directory: downloadsPath, prompt_for_download: false },
  }));
  session = selected === "chrome" ? await launchChromeStable() : await launchExtension({
    dist: DIST,
    browsersPath: path.join(ROOT, ".pw-browsers"),
    userDataDir,
    downloadsPath,
    channel: channels[selected],
  });

  console.log(`channel=${selected}; dist=${DIST}; downloads=${downloadsPath}; artifacts=${ARTIFACTS}`);
  console.log("extension id:", session.extensionId);

  let popup = await openPopup(session.context, session.extensionId);
  let expected;
  if (!focused) {
  const testPage = await session.context.newPage();
  await testPage.goto(`${BASE}${PAGE}`, { waitUntil: "load" });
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
  const savedCard = await popup.evaluate(readCardStateFn, FRAG);
  check("F1", "已保存的任务不再展示重复保存入口", savedCard.exportStatus === "saved" && !savedCard.hasReexport, JSON.stringify(savedCard));

  const taskId = await getTaskId(popup, FRAG);
  const dual = await popup.evaluate(async (id) => Promise.all([
    chrome.runtime.sendMessage({ type: "EXPORT_HLS_DOWNLOAD", taskId: id }),
    chrome.runtime.sendMessage({ type: "EXPORT_HLS_DOWNLOAD", taskId: id }),
  ]), taskId);
  const afterMessages = listDownloadedFiles(downloadsPath);
  const msgHook = await readDownloadHook(session.context);
  check("F2", "已保存的任务收到并发重试时不再派发下载", Boolean(taskId) && msgHook?.calls === 0 &&
    JSON.stringify(afterMessages) === JSON.stringify(afterAuto), JSON.stringify({ dual, msgHook, afterMessages }));

  await shoot(popup, path.join(ARTIFACTS, "v033f2-export.png"));
  expected = diskSnapshot()[afterAuto[0]];
  assert.ok(expected?.bytes > 0, "缺少原用例的真实合并导出基准");
  }

  // Playwright 默认用 allowAndName（GUID 文件名），会绕开产品按文件名对账。
  // 切到 Chromium 原生命名，但仍只允许写入本次运行的隔离下载目录。
  const downloadCdp = await session.context.newCDPSession(popup);
  try {
    await downloadCdp.send("Browser.setDownloadBehavior", {
      behavior: "allow", downloadPath: downloadsPath,
    });
  } finally {
    await downloadCdp.detach();
  }

  const worker = session.context.serviceWorkers()[0];
  if (!focused) await worker.evaluate(() => {
    chrome.downloads.download = globalThis.__vdOrigDownload;
    globalThis.__vdDownloadHookInstalled = false;
  });
  for (const scenario of streamTsOnly ? streamCases : []) {
    try {
      const run = scenario.matrix ? scenario.action === "browser-restart" ? runStreamTsBrowserRestartCase : runStreamTsMatrixCase : runStreamTsCase;
      await run({ context: session.context, popup, scenario, replace: (next) => { session.context = next.context; popup = next.popup; } });
    } catch (error) {
      check(scenario.id, "流式保存原始 TS E2E", false, error.stack ?? String(error));
    }
  }
  for (const scenario of streamTsOnly || largePlaylist || tsBudgetOnly ? [] : workerOnly ? [workerCase] : mp4Only ? mp4Cases : recoveryCases) {
    try {
      await runRecoveryCase({ context: session.context, popup, worker, expected, scenario });
    } catch (error) {
      check(scenario.id, "导出待确认 E2E", false, error.stack ?? String(error));
    }
  }
  for (const scenario of streamTsOnly || workerOnly || tsBudgetOnly || largePlaylist ? [] : noAudCases) {
    try {
      await runNoAudCase({ context: session.context, popup, scenario });
    } catch (error) {
      check(scenario.id, "MP4 失败并保存原始 TS", false, error.stack ?? String(error));
    }
  }
  for (const scenario of streamTsOnly ? [] : largePlaylist ? [largeCase] : mp4Only || workerOnly ? [] : budgetCases) {
    try {
      await runTsBudgetCase({ context: session.context, popup, scenario });
    } catch (error) {
      check(scenario.id, "TS 转封装预算与取消 E2E", false, error.stack ?? String(error));
    }
  }
} catch (error) {
  check("FX", "脚本执行", false, String(error));
} finally {
  await session?.context.close().catch(() => {});
  await closeServer(staticServer);
  const reportPath = streamTsOnly && capacityMiB === null
    ? path.join(capacityRoot, `matrix-${channel}-${runId}.json`)
    : undefined;
  const failed = finish(reportPath);
  process.exit(failed ? 1 : 0);
}
