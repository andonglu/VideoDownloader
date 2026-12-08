#!/usr/bin/env node
/**
 * V0.5.0 阶段 0：fMP4 内存路径量测基线（真实浏览器，单 run 单档位）。
 *
 * 用法：
 *   node e2e/v05-fmp4-baseline.mjs --case hls-single|dash-single|dash-dual|hls-dual --mib N
 *   E2E_CHANNEL=chrome|msedge（必填）；FFMPEG/FFPROBE 或 PATH 提供 FFmpeg 9.x。
 *   单轨档位 100/512/2048 MiB；DASH 双轨 100/512/1024/2048 MiB；HLS 双轨 100/512/1024 MiB。
 *   夹具先由 e2e/v05-fmp4-fixtures.mjs 生成。
 *
 * 记录：Offscreen Heap/Backing 峰值、进程树 WorkingSet/Private 峰值（分开）、
 * IDB 占用（Offscreen 内 navigator.storage.estimate）、下载/导出耗时、
 * OOM/崩溃、输出 SHA-256、FFmpeg 完整解码。GiB 级产物不做 base64 浏览器播放。
 * 采样硬判据：每阶段进程+Heap 有效样本 ≥1 且采样率 ≥95%；
 * download/export 阶段另需 storage 样本 ≥1 且 ≥95%，否则判测量失败。
 * 失败如实记录（报告与 NDJSON 保留，profile 保留供事后分析）；
 * 通过的 run 把产物移入 runs/ 后清理 profile 与下载目录。
 * 报告/采样文件唯一命名，不覆盖历史。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  refreshFrom,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = process.env.VD_RC_DIST || path.join(ROOT, "dist");
assert.ok(fs.existsSync(path.join(DIST, "manifest.json")), `缺少 dist：${DIST}`);
const distVersion = JSON.parse(fs.readFileSync(path.join(DIST, "manifest.json"), "utf8")).version;
assert.ok(distVersion.startsWith("0.4."), `阶段 0 基线量测期间版本必须保持 0.4.x，实际 ${distVersion}`);

const selected = (process.env.E2E_CHANNEL || "").toLowerCase();
assert.ok(["chrome", "msedge", "edge"].includes(selected), "阶段 0 量测必须 E2E_CHANNEL=chrome 或 msedge");
const channel = selected === "chrome" ? "chrome" : "msedge";

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i < 0 ? null : process.argv[i + 1];
}
const caseId = argValue("--case");
const mib = Number(argValue("--mib"));
assert.ok(["hls-single", "dash-single", "dash-dual", "hls-dual"].includes(caseId), "--case 须为 hls-single/dash-single/dash-dual/hls-dual");
const dualTiers = caseId === "hls-dual" ? [100, 512, 1024] : [100, 512, 1024, 2048];
assert.ok((caseId.endsWith("-dual") ? dualTiers : [100, 512, 2048]).includes(mib), "--mib 档位不合法");

const DATA_ROOT = process.env.VD_FMP4_BASELINE_ROOT || path.join(ROOT, ".git", "v05-fmp4-baseline");
const FIX = path.join(DATA_ROOT, "fixture");
const RUNS = path.join(DATA_ROOT, "runs");
fs.mkdirSync(RUNS, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(FIX, "manifest.json"), "utf8"));
const tierKey = `${caseId}-${mib}`;
const tier = manifest.tiers[tierKey];
assert.ok(tier, `夹具缺少档位 ${tierKey}，请先运行 v05-fmp4-fixtures.mjs`);

const MiB = 1048576;
{
  const { bavail, bsize } = fs.statfsSync(DATA_ROOT, { bigint: true });
  const free = bavail * bsize;
  const required = BigInt(4 * mib + 2048) * BigInt(MiB);
  console.log(JSON.stringify({ caseId, mib, channel, freeBytes: String(free), requiredBytes: String(required) }));
  assert.ok(free >= required, "量测目录磁盘余量不足（IDB、下载与临时写入）");
}

const userDataDir = fs.mkdtempSync(path.join(RUNS, `vd-v05-profile-${caseId}-${mib}-${channel}-`));
const downloadsPath = fs.mkdtempSync(path.join(RUNS, `vd-v05-downloads-${caseId}-${mib}-${channel}-`));
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${path.basename(userDataDir).slice(-8)}`;
const reportFile = path.join(RUNS, `baseline-${caseId}-${mib}-${channel}-${runId}.json`);
const samplesFile = path.join(RUNS, `samples-${caseId}-${mib}-${channel}-${runId}.ndjson`);
assert.ok(!fs.existsSync(reportFile) && !fs.existsSync(samplesFile), "报告/采样文件已存在，不得覆盖");

const PORT = Number(process.env.VD_E2E_PORT || 8099);
const BASE = `http://localhost:${PORT}`;
const PAGE_PATH = "/v05-test.html";
const stem = `v05-${caseId}-${mib}-${channel}`;
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const FFPROBE = process.env.FFPROBE || "ffprobe";
const heavyTimeout = mib >= 512 ? 900000 : 300000;

// ---------- 工具 ----------
function sha256File(file) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(8 * MiB);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

function probe(file, countFrames = true) {
  return JSON.parse(execFileSync(FFPROBE, [
    "-v", "error", ...(countFrames ? ["-count_frames"] : []), "-show_streams", "-show_format", "-of", "json", file,
  ], { encoding: "utf8", maxBuffer: 64 * MiB, timeout: 900000 }));
}

function fullDecode(file, maps) {
  execFileSync(FFMPEG, ["-v", "error", "-xerror", "-i", file, ...maps, "-f", "null", "-"],
    { timeout: 900000, stdio: ["ignore", "pipe", "pipe"] });
}

function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(dir, full));
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * 档位声明时长（分片数 × 10s）与实际媒体时长的允许漂移：FFmpeg 分片器在
 * 相邻分片边界累积约 3 ms 的 PTS 差（夹具实测 21 片 +64 ms、42 片 +128 ms），
 * 帧数仍精确，因此时长断言按片数放余量。
 */
function durationTolerance(segments) {
  return 0.005 * segments + 0.1;
}

// ---------- Offscreen CDP（沿用 v033f2 的 attach 方式） ----------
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
            cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method, params }) }),
            answer,
          ]);
          assert.ok(!reply.error && !reply.result?.exceptionDetails, JSON.stringify(reply));
          return reply.result;
        } finally {
          clearTimeout(timer);
          cdp.off("Target.receivedMessageFromTarget", listener);
        }
      },
      async close() {
        await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
        await cdp.detach().catch(() => {});
      },
    };
  } catch (error) {
    await cdp.detach().catch(() => {});
    throw error;
  }
}

/**
 * fMP4 容量采样：每 1s 并行采进程树（WorkingSet/Private 分开）与
 * Offscreen Heap + storage.estimate（IDB）。Offscreen 会话失效即重建，
 * 失败如实计数，由硬判据裁决。
 */
async function fmp4Sampler(context, popup) {
  const query = promisify(execFile);
  const processCdp = await context.browser().newBrowserCDPSession();
  let browserVersion, pid;
  try {
    browserVersion = (await processCdp.send("Browser.getVersion")).product;
    pid = (await processCdp.send("SystemInfo.getProcessInfo")).processInfo.find(({ type }) => type === "browser")?.id;
    assert.ok(pid, "CDP 未返回浏览器根 PID");
  } catch (error) {
    await processCdp.detach().catch(() => {});
    throw error;
  }
  const worker = context.serviceWorkers()[0];
  assert.ok(worker, "容量采样需要扩展 Service Worker");
  // 基线阶段即确保 Offscreen 存在，避免 baseline 缺少 Heap 样本。
  await worker.evaluate(async () => {
    if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({
      url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E fMP4 baseline measurement",
    });
  });
  // WMI（Get-CimInstance）在导出高负载下会偶发数十秒无响应，导致进程样本丢失；
  // 改为每 1s 用 CDP 返回的 Chromium 进程列表，仅用 Get-Process 读内存。
  // crashpad_handler 不在 CDP 列表里，启动时按父进程识别一次后固定计入。
  const crashpad = await query("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
    `@(Get-CimInstance Win32_Process -Filter "Name = 'crashpad_handler.exe'" | Where-Object ParentProcessId -eq ${pid} | ForEach-Object ProcessId) -join ','`],
    { timeout: 20000, windowsHide: true }).then(({ stdout }) => stdout.trim(), () => "");
  async function processTreeIds() {
    const { processInfo } = await processCdp.send("SystemInfo.getProcessInfo");
    const ids = new Set([pid, ...processInfo.map(({ id }) => id)]);
    for (const value of crashpad.split(",")) {
      const id = Number(value);
      if (Number.isSafeInteger(id) && id > 0) ids.add(id);
    }
    return [...ids];
  }
  async function sampleProcess() {
    let lastError;
    // 单次失败通常是进程启动抖动；重试一次再如实记账。
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ids = await processTreeIds();
        const command = `
          $ErrorActionPreference = 'Stop'
          $processes = @(Get-Process -Id @(${ids.join(",")}) -ErrorAction SilentlyContinue)
          if (${pid} -notin $processes.Id) { throw 'browser root not found' }
          @{processes=$processes.Count; workingSetBytes=($processes.WorkingSet64 | Measure-Object -Sum).Sum; privateBytes=($processes.PrivateMemorySize64 | Measure-Object -Sum).Sum} | ConvertTo-Json -Compress
        `;
        const { stdout } = await query("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command],
          { timeout: 20000, windowsHide: true });
        const parsed = JSON.parse(stdout);
        if (typeof parsed?.workingSetBytes === "number") return parsed;
        lastError = new Error(`进程样本缺少内存字段：${stdout.trim().slice(0, 200)}`);
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw lastError;
  }
  let phase = "baseline", target, attach, pending, timer, stopped = false, measurement;
  const peaks = {};
  const log = (record) => fs.appendFileSync(samplesFile, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
  const offscreenUrl = new URL("offscreen.html", popup.url()).href;
  function ensureTarget() {
    attach ??= attachOffscreen(context, popup, offscreenUrl)
      .catch((error) => { attach = undefined; throw error; });
    return attach.then((value) => (target = value));
  }
  function invalidate() {
    const old = target;
    target = undefined;
    attach = undefined;
    old?.close().catch(() => {});
  }
  async function sample() {
    const started = Date.now();
    const label = phase;
    const row = { phase: label };
    await Promise.all([
      sampleProcess()
        .then((value) => Object.assign(row, value))
        .catch((error) => { row.processError = error.message; }),
      (async () => {
        try {
          const current = await ensureTarget();
          const heap = await current.command("Runtime.getHeapUsage");
          row.offscreenHeapUsedBytes = heap.usedSize;
          row.offscreenBackingStorageBytes = heap.backingStorageSize;
          try {
            const reply = await current.command("Runtime.evaluate", {
              expression: "(async () => await navigator.storage.estimate())()",
              awaitPromise: true, returnByValue: true,
            });
            row.storage = reply.result.value;
          } catch (error) {
            row.storageError = error.message;
            invalidate();
          }
        } catch (error) {
          row.heapUnavailable = error.message;
          invalidate();
        }
      })(),
    ]);
    row.elapsedMs = Date.now() - started;
    const peak = peaks[label] ??= { samples: 0, processSamples: 0, heapSamples: 0, storageSamples: 0 };
    peak.samples++;
    if (row.workingSetBytes !== undefined) peak.processSamples++;
    if (row.offscreenHeapUsedBytes !== undefined) peak.heapSamples++;
    if (row.storage?.usage !== undefined) peak.storageSamples++;
    for (const key of ["workingSetBytes", "privateBytes", "offscreenHeapUsedBytes", "offscreenBackingStorageBytes"]) {
      if (row[key] !== undefined) peak[key] = Math.max(peak[key] ?? 0, row[key]);
    }
    if (row.storage?.usage !== undefined) {
      peak.idbUsageBytes = Math.max(peak.idbUsageBytes ?? 0, row.storage.usage);
      peak.storageQuotaBytes = row.storage.quota;
    }
    log(row);
  }
  // 硬判据：每阶段进程+Heap 有效样本 ≥1 且 ≥95%；download/export 另需 storage ≥1 且 ≥95%。
  function summarize() {
    const errors = [];
    const phases = {};
    const rate = (ok, total) => (total ? ok / total : 0);
    for (const [label, peak] of Object.entries(peaks)) {
      const processRate = rate(peak.processSamples, peak.samples);
      const heapRate = rate(peak.heapSamples, peak.samples);
      const storageRate = rate(peak.storageSamples, peak.samples);
      phases[label] = { ...peak, processRate, heapRate, storageRate };
      if (peak.processSamples < 1) errors.push(`${label} 无有效浏览器进程样本`);
      if (peak.heapSamples < 1) errors.push(`${label} 无有效 Offscreen Heap 样本`);
      if (processRate < 0.95) errors.push(`${label} 进程采样率 ${(processRate * 100).toFixed(1)}% 低于 95%`);
      if (heapRate < 0.95) errors.push(`${label} Heap 采样率 ${(heapRate * 100).toFixed(1)}% 低于 95%`);
      if (label === "download" || label === "export") {
        if (peak.storageSamples < 1) errors.push(`${label} 无有效 storage（IDB）样本`);
        if (storageRate < 0.95) errors.push(`${label} storage 采样率 ${(storageRate * 100).toFixed(1)}% 低于 95%`);
      }
    }
    return { verdict: errors.length ? "fail" : "pass", errors, phases, ndjson: samplesFile };
  }
  log({ browserVersion, pid, caseId, mib, channel, runId });
  await sample();
  return {
    peaks, browserVersion, log,
    async phase(value) {
      clearInterval(timer);
      await pending;
      phase = value;
      const tick = () => { pending = sample().finally(() => { pending = undefined; }); };
      tick();
      timer = setInterval(() => { if (!pending) tick(); }, 1000);
    },
    async stop() {
      if (stopped) return measurement;
      stopped = true;
      clearInterval(timer);
      await pending;
      await target?.close().catch(() => {});
      await processCdp.detach().catch(() => {});
      measurement = summarize();
      console.log(JSON.stringify({ browserVersion, pid, memory: peaks, measurement }));
      return measurement;
    },
  };
}

// ---------- 浏览器启动 ----------
async function launch() {
  fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, "Default", "Preferences"), JSON.stringify({
    download: { default_directory: downloadsPath, prompt_for_download: false },
  }));
  if (channel === "msedge") {
    return launchExtension({
      dist: DIST, userDataDir, downloadsPath,
      browsersPath: path.join(ROOT, ".pw-browsers"), channel: "msedge",
    });
  }
  const { chromium } = await import("playwright-core");
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chrome", headless: false, viewport: { width: 420, height: 900 },
    downloadsPath,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging"],
  });
  try {
    const browserCdp = await context.browser().newBrowserCDPSession();
    try {
      const { id: extensionId } = await browserCdp.send("Extensions.loadUnpacked", { path: DIST });
      const isWorker = (w) => w.url().startsWith(`chrome-extension://${extensionId}/`);
      const worker = context.serviceWorkers().find(isWorker)
        ?? await context.waitForEvent("serviceworker", { predicate: isWorker, timeout: 20000 });
      assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().version), distVersion);
      return { context, extensionId };
    } finally { await browserCdp.detach(); }
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

// ---------- UI 辅助 ----------
const cardStateFn = ({ frag, kind }) => {
  const card = [...document.querySelectorAll(".video-card")].find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag));
  const el = card?.querySelector(kind === "dash" ? "[data-dash-status]" : ".hls-download");
  if (!el) return null;
  const attrs = {};
  for (const a of el.attributes) if (a.name.startsWith("data-")) attrs[a.name] = a.value;
  return { attrs, text: (el.textContent ?? "").trim() };
};

async function clickCardButton(popup, frag, selector, timeout = 30000) {
  await popup.waitForFunction(({ f, s }) => {
    const card = [...document.querySelectorAll(".video-card")].find((c) =>
      c.querySelector(".video-url")?.textContent?.includes(f));
    const btn = card?.querySelector(s);
    if (!(btn instanceof HTMLButtonElement) || btn.disabled) return false;
    btn.click();
    return true;
  }, { f: frag, s: selector }, { timeout, polling: 50 });
}

async function waitAttr(popup, frag, kind, attribute, values, timeout) {
  try {
    const handle = await popup.waitForFunction(({ f, k, a, vs }) => {
      const card = [...document.querySelectorAll(".video-card")].find((c) =>
        c.querySelector(".video-url")?.textContent?.includes(f));
      const el = card?.querySelector(k === "dash" ? "[data-dash-status]" : ".hls-download");
      const value = el?.getAttribute(a);
      return vs.includes(value) ? value : false;
    }, { f: frag, k: kind, a: attribute, vs: values }, { timeout, polling: 200 });
    return handle.jsonValue();
  } catch {
    return null;
  }
}

// ---------- 主流程 ----------
const segmentRequests = new Map();
const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>V0.5.0 fMP4 基线</title></head>
<body><h2>fMP4 量测基线</h2><pre id="result">加载中…</pre>
<script>
  fetch(${JSON.stringify(tier.url)}).then((r) => {
    document.getElementById("result").textContent = "HTTP " + r.status;
  }).catch((e) => {
    document.getElementById("result").textContent = "ERR " + e;
  });
</script></body></html>`;

const server = await startStaticServer({
  root: FIX,
  port: PORT,
  routes: { [PAGE_PATH]: { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: PAGE } },
  onRequest(req, url) {
    if (req.method === "GET" && (url.endsWith(".m4s") || url.endsWith(".mp4"))) {
      segmentRequests.set(url, (segmentRequests.get(url) ?? 0) + 1);
    }
  },
});

const report = {
  caseId, mib, channel, runId, distVersion, tierKey,
  startedAt: new Date().toISOString(),
  fixture: { bytes: tier.bytes, segments: tier.segments, durationSec: tier.durationSec, sha256: tier.sha256 ?? null, reference: tier.reference ?? null },
  notes: ["GiB 级产物不做 base64 浏览器播放验证，正确性以 SHA-256（单轨）与 FFmpeg 完整解码/对照（全部）为准"],
  errors: [],
};
let context, sampler, measurement, popup;
let downloadMs, exportMs, exportStarted;
const kind = caseId.startsWith("dash") ? "dash" : "hls";
const frag = tier.url;

try {
  const session = await launch();
  context = session.context;
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsPath });
  await cdp.detach();
  await page.goto(`${BASE}${PAGE_PATH}`, { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("result")?.textContent === "HTTP 200", { timeout: 20000 });
  popup = await openPopup(context, session.extensionId);
  await refreshFrom(popup, page);
  const card = popup.locator(".video-card").filter({ hasText: frag });
  await card.getByLabel("文件名（不含扩展名）").fill(stem, { timeout: 30000 });

  const beforeNative = await popup.evaluate(async () =>
    (await chrome.downloads.search({})).map(({ id }) => id));
  const beforeDisk = listFiles(downloadsPath);

  sampler = await fmp4Sampler(context, popup);
  await sampler.phase("download");
  const downloadStarted = Date.now();
  await clickCardButton(popup, frag, ".download-btn");

  const completedAttr = kind === "dash" ? "data-dash-status" : "data-task-status";
  const completed = await waitAttr(popup, frag, kind, completedAttr, ["completed", "failed"], heavyTimeout);
  downloadMs = Date.now() - downloadStarted;
  if (completed !== "completed") {
    const state = await popup.evaluate(cardStateFn, { frag, kind }).catch(() => null);
    throw new Error(`下载未达 completed（${completed ?? "超时/崩溃"}）：${JSON.stringify(state)}`);
  }

  await sampler.phase("export");
  exportStarted = Date.now();
  if (kind === "hls") {
    // fMP4 无格式选择，按钮为「保存原格式」，合并+导出一体。
    await clickCardButton(popup, frag, ".hls-download-merge", 60000);
  }
  const exportAttr = kind === "dash" ? "data-dash-export" : "data-export-status";
  const exportState = await waitAttr(popup, frag, kind, exportAttr, ["saved", "failed"], heavyTimeout);
  exportMs = Date.now() - exportStarted;
  report.finalCardState = await popup.evaluate(cardStateFn, { frag, kind }).catch(() => null);
  if (exportState !== "saved") {
    throw new Error(`导出未达 saved（${exportState ?? "超时/崩溃"}）：${JSON.stringify(report.finalCardState)}`);
  }

  // 下载对账：恰好 1 条新 complete 记录 + 磁盘恰好 1 个新文件。
  const native = await popup.evaluate(async () =>
    (await chrome.downloads.search({})).map(({ id, state, filename, totalBytes, error }) =>
      ({ id, state, filename, totalBytes, error })));
  const fresh = native.filter(({ id }) => !beforeNative.includes(id));
  assert.equal(fresh.length, 1, `原生下载新记录应恰好 1 条，实际 ${fresh.length}`);
  const record = fresh[0];
  assert.equal(record.state, "complete", `原生下载状态 ${record.state}（error=${record.error}）`);
  const afterDisk = listFiles(downloadsPath);
  const newFiles = afterDisk.filter((f) => !beforeDisk.includes(f));
  assert.deepEqual(newFiles, [path.relative(downloadsPath, record.filename)], "磁盘新文件与原生记录不一致");
  const outputFile = record.filename;
  const outputBytes = fs.statSync(outputFile).size;
  assert.equal(record.totalBytes, outputBytes);
  if (!caseId.endsWith("-dual")) assert.equal(outputBytes, tier.bytes, "单轨输出字节应等于 init+分片拼接");
  report.output = {
    filename: path.basename(outputFile), bytes: outputBytes,
    sha256: sha256File(outputFile), nativeId: record.id,
  };
  report.downloadMs = downloadMs;
  report.exportMs = exportMs;

  // FFmpeg 校验
  const outputProbe = probe(outputFile);
  const video = outputProbe.streams.find((s) => s.codec_type === "video");
  const audio = outputProbe.streams.find((s) => s.codec_type === "audio");
  assert.equal(video?.codec_name, "h264");
  const verification = {
    videoFrames: Number(video.nb_read_frames),
    duration: Number(outputProbe.format.duration),
  };
  assert.equal(verification.videoFrames, tier.segments * 250, "视频帧数应精确等于 分片数×250");
  if (caseId.endsWith("-dual")) {
    assert.equal(audio?.codec_name, "aac");
    const ref = tier.reference;
    verification.audioFrames = Number(audio.nb_read_frames);
    verification.startOffset = Number(audio.start_time) - Number(video.start_time);
    verification.reference = ref;
    assert.equal(verification.videoFrames, ref.videoFrames, "双轨视频帧数与参考不一致");
    assert.equal(verification.audioFrames, ref.audioFrames, "双轨音频帧数与参考不一致");
    // 时长与音画起点以真正的源 fMP4 轨为参考：TS 参考是 ffmpeg 重封装产物，
    // 音轨时长由 TS 估算会截断，且已把源 elst 的合成偏移归零，只用于帧数对账。
    const dash = caseId === "dash-dual";
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-v05-src-"));
    try {
      const sourceTracks = {};
      for (const [kind, track] of [["video", 0], ["audio", 1]]) {
        const dir = dash ? "dash" : (track === 0 ? "hls" : path.join("hls", "audio"));
        const names = [dash ? `init-${track}.m4s` : "init.mp4",
          ...Array.from({ length: tier.segments }, (_, i) => (dash
            ? `seg-${track}-${String(i + 1).padStart(5, "0")}.m4s`
            : `seg-${String(i).padStart(5, "0")}.m4s`))];
        const file = path.join(srcDir, `${kind}.mp4`);
        const out = fs.openSync(file, "w");
        try {
          for (const name of names) fs.appendFileSync(out, fs.readFileSync(path.join(FIX, dir, name)));
        } finally { fs.closeSync(out); }
        const stream = probe(file, false).streams[0];
        sourceTracks[kind] = { duration: Number(stream.duration), startTime: Number(stream.start_time) };
      }
      const tolerance = durationTolerance(tier.segments);
      verification.sourceTracks = sourceTracks;
      verification.trackDurations = { video: Number(video.duration), audio: Number(audio.duration) };
      for (const [kind, stream] of [["video", video], ["audio", audio]]) {
        assert.ok(Math.abs(Number(stream.duration) - sourceTracks[kind].duration) <= tolerance,
          `${kind} 轨时长与源偏差超容差（${stream.duration} vs ${sourceTracks[kind].duration}）`);
      }
      const sourceOffset = sourceTracks.audio.startTime - sourceTracks.video.startTime;
      assert.ok(Math.abs(verification.startOffset - sourceOffset) < 0.08, "双轨音画起点与源偏差超 80ms");
    } finally {
      fs.rmSync(srcDir, { recursive: true, force: true });
    }
    fullDecode(outputFile, ["-map", "0:v:0", "-map", "0:a:0"]);
  } else {
    assert.equal(outputProbe.streams.length, 1, "单轨输出应只有视频轨");
    assert.ok(Math.abs(verification.duration - tier.durationSec) <= durationTolerance(tier.segments),
      `单轨时长偏差超容差（${verification.duration} vs ${tier.durationSec}）`);
    assert.equal(report.output.sha256, tier.sha256, "单轨输出 SHA-256 与独立预测不一致");
    fullDecode(outputFile, ["-map", "0:v:0"]);
  }
  verification.fullDecode = "pass";
  report.verification = verification;

  report.segmentRequests = {
    total: [...segmentRequests.values()].reduce((a, b) => a + b, 0),
    distinct: segmentRequests.size,
    repeated: [...segmentRequests.entries()].filter(([, n]) => n > 1),
  };
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  if (downloadMs !== undefined) report.downloadMs = downloadMs;
  if (exportMs !== undefined) report.exportMs = exportMs;
  try {
    if (popup && !popup.isClosed()) {
      report.finalCardState = await popup.evaluate(cardStateFn, { frag, kind });
    }
  } catch { /* 崩溃后取证失败不影响报告 */ }
} finally {
  try { measurement = await sampler?.stop(); } catch (error) { report.errors.push(`采样停止失败：${error}`); }
  report.measurement = measurement ?? { verdict: "fail", errors: ["采样器未启动或未完成"] };
  report.verdict = report.errors.length === 0 && report.measurement.verdict === "pass" ? "pass" : "fail";
  report.finishedAt = new Date().toISOString();
  await context?.close().catch(() => {});
  await closeServer(server);
  // 通过的 run：产物移入 runs/ 留证，清理 profile 与下载目录；失败保留现场。
  if (report.verdict === "pass" && report.output) {
    try {
      const src = path.join(downloadsPath, report.output.filename);
      const kept = path.join(RUNS, `output-${caseId}-${mib}-${channel}-${runId}${path.extname(report.output.filename)}`);
      fs.renameSync(src, kept);
      report.output.keptPath = kept;
      fs.rmSync(userDataDir, { recursive: true, force: true });
      fs.rmSync(downloadsPath, { recursive: true, force: true });
      report.cleaned = true;
    } catch (error) {
      report.cleanupError = String(error);
    }
  } else {
    report.preserved = { userDataDir, downloadsPath };
  }
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ report: reportFile, verdict: report.verdict, errors: report.errors }));
}
process.exit(report.verdict === "pass" ? 0 : 1);