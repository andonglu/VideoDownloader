#!/usr/bin/env node
/**
 * V0.5.0 直播自动分卷真实浏览器验收（自包含脚本，不改生产代码）。
 *
 * 用法：
 *   node e2e/v05-live-volume.mjs --long     长录场景（TS / fMP4，约 190s 推流）
 *   node e2e/v05-live-volume.mjs --matrix   分卷与故障矩阵 M1..M14
 *   node e2e/v05-live-volume.mjs --compat   兼容场景 C0..C4
 *   node e2e/v05-live-volume.mjs --p0       MAP 刷新拒绝及显式刷新对照
 *   缺省（无参数）跑全部；开关可组合。
 *
 * 环境变量：
 *   E2E_CHANNEL=chrome|msedge  缺省用 Playwright 自带 Chromium
 *   VD_LIVE_PORT               静态服务器端口（默认 8099）
 *   VD_LIVE_ONLY=M1,M2,...     按场景 id 过滤（逗号分隔）
 *   VD_LIVE_REPORT_ROOT        报告根（默认 e2e/media/reports）
 *   FFMPEG / FFPROBE / VD_FFMPEG_BIN  工具链定位
 *
 * 每个场景独立 ffmpeg 推流 + 静态服务器 + 浏览器 profile；失败也清理资源。
 * 报告 live-volume-{scenario}-{channel}-{runId}.json 与采样 NDJSON
 * live-volume-samples-{scenario}-{channel}-{runId}.ndjson，runId 唯一，不覆盖历史。
 * 长录场景另有内存采样 live-volume-memory-{scenario}-{channel}-{runId}.ndjson
 * （Offscreen Heap/Backing + 浏览器进程树 WorkingSet/Private，每秒一次）。
 * 退出码 = 失败断言数。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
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
  createChecker,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = process.env.VD_RC_DIST || path.join(ROOT, "dist");
assert.ok(fs.existsSync(path.join(DIST, "manifest.json")), `缺少 dist：${DIST}`);
const distVersion = JSON.parse(fs.readFileSync(path.join(DIST, "manifest.json"), "utf8")).version;

const selected = (process.env.E2E_CHANNEL || "chromium").toLowerCase();
assert.ok(["chromium", "chrome", "msedge", "edge"].includes(selected), `不支持的 E2E_CHANNEL=${selected}`);
const channel = selected === "edge" ? "msedge" : selected;

const wantLong = process.argv.includes("--long");
const wantMatrix = process.argv.includes("--matrix");
const wantCompat = process.argv.includes("--compat");
const wantP0 = process.argv.includes("--p0");
const wantAll = !wantLong && !wantMatrix && !wantCompat && !wantP0;

const PORT = Number(process.env.VD_LIVE_PORT || 8099);
const BASE = `http://localhost:${PORT}`;
const REPORT_ROOT = process.env.VD_LIVE_REPORT_ROOT || path.join(ROOT, "e2e", "media", "reports");
fs.mkdirSync(REPORT_ROOT, { recursive: true });
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const ONLY = (process.env.VD_LIVE_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
const { check, finish } = createChecker();

// ---------- FFmpeg / FFprobe 定位 ----------
const defaultBin = process.platform === "win32"
  ? "D:\\Temp\\lu\\vd-ffmpeg\\ffmpeg-9.1-essentials_build\\bin" : "";
function tool(name) {
  const envKey = name.toUpperCase();
  if (process.env[envKey]) return process.env[envKey];
  const bin = process.env.VD_FFMPEG_BIN ?? defaultBin;
  if (bin) {
    const candidate = path.join(bin, process.platform === "win32" ? `${name}.exe` : name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}
const FFMPEG = tool("ffmpeg");
const FFPROBE = tool("ffprobe");

// ---------- 通用工具 ----------
async function until(label, read, timeout = 20000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= end) throw new Error(`超时：${label}`);
    await delay(150);
  }
}

function sha256File(file) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(4 * 1048576);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

/** 按顺序拼接文件内容，得到字节数与 SHA-256（分卷产物对账基准）。 */
function fingerprint(files, prefix) {
  const hash = createHash("sha256");
  let bytes = 0;
  if (prefix) {
    hash.update(prefix);
    bytes += prefix.length;
  }
  for (const file of files) {
    const data = fs.readFileSync(file);
    bytes += data.length;
    hash.update(data);
  }
  return { bytes, sha256: hash.digest("hex") };
}

// ---------- IDB / 运行时读取 ----------
function persistedLiveTask(popup, taskId) {
  return popup.evaluate((id) => new Promise((resolve, reject) => {
    const open = indexedDB.open("video-downloader-hls");
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.transaction.abort();
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("liveTasks", "readonly");
      const read = tx.objectStore("liveTasks").get(id);
      tx.oncomplete = () => { db.close(); resolve(read.result ?? null); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), taskId);
}

/** 直播分片元数据（不搬 Blob 本体）：type / index(identityKey) / size / uri。 */
function liveSegmentsMeta(popup, taskId, withHash = false) {
  return popup.evaluate(({ id, withHash }) => new Promise((resolve, reject) => {
    const open = indexedDB.open("video-downloader-hls");
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.transaction.abort();
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("segments", "readonly");
      const read = tx.objectStore("segments").index("taskId").getAll(id);
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.oncomplete = async () => {
        db.close();
        try {
          resolve(await Promise.all(read.result.map(async ({ type, index, blob, uri, identityKey }) => ({
            type, index, size: blob.size, uri, identityKey,
            ...(withHash && { sha256: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
              (byte) => byte.toString(16).padStart(2, "0")).join("") }),
          }))));
        } catch (error) { reject(error); }
      };
    };
  }), { id: taskId, withHash });
}

function nativeDownloads(popup) {
  return popup.evaluate(async () => (await chrome.downloads.search({})).map(
    ({ id, state, filename, url, startTime, error, totalBytes }) =>
      ({ id, state, filename, url, startTime, error, totalBytes })
  ).sort((a, b) => a.id - b.id));
}

const offscreenContexts = (popup) => popup.evaluate(() =>
  chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }));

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

const send = (popup, message) => popup.evaluate((m) => chrome.runtime.sendMessage(m), message);

async function setVolumeSettings(env, settings) {
  const worker = env.context.serviceWorkers().at(-1);
  assert.ok(worker, "缺少扩展 Service Worker");
  await worker.evaluate((value) => chrome.storage.local.set({ liveVolumeSettings: value }), settings);
  const readBack = await worker.evaluate(() => chrome.storage.local.get("liveVolumeSettings"));
  assert.deepEqual(readBack?.liveVolumeSettings, settings, `分卷设置写入未生效：${JSON.stringify(readBack)}`);
}

async function getLiveTaskId(popup) {
  const tasks = await popup.evaluate(async () => {
    const res = await chrome.runtime.sendMessage({ type: "GET_ALL_UNIFIED_TASKS" });
    return res?.tasks ?? [];
  });
  return tasks.find((item) => (item.task?.sourceUrl ?? "").includes("/stream.m3u8"))?.task?.id;
}

async function liveView(env, taskId) {
  const res = await send(env.popup, { type: "GET_LIVE_RECORDINGS" });
  return (res?.tasks ?? []).find((t) => t.taskId === taskId || t.id === taskId) ?? null;
}

// ---------- Offscreen CDP 附着与故障门闩 ----------
async function attachOffscreen(context, popup, documentUrl) {
  const cdp = await context.newCDPSession(popup);
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const target = targetInfos.find((item) => item.url === documentUrl);
    assert.ok(target, `未找到 Offscreen CDP target：${documentUrl}`);
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: false });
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
            timer = setTimeout(() => reject(new Error(`Offscreen ${method} 超时`)), 8000);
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
      async evaluate(expression) {
        const reply = await this.command("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        return reply.result?.value;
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
 * 直播分卷故障门闩（改编 v05-fmp4-stream 的 armStreamMatrixGate）。
 * 只推迟/中断指定边界，任务、IDB、OPFS 与 downloads 均走真实链路。
 * phase：
 *   stage-write       卷暂存首次写入（action=quota 抛 QuotaExceededError）
 *   staging-journal   卷 saving+streamStage 的 IDB put（action=abort-idb）
 *   terminal-journal  卷 saved 终态 journal 的 IDB put（abort-idb 或 pause）
 *   cleanup           暂存 removeEntry（reject 一次）
 * 直播分片进 IDB 不进 OPFS，录制期首个暂存写入即卷 1，按 ordinal 精确定位。
 */
async function armLiveGate(env, { phase, action = "cancel", ordinal = 1, journalFaults }) {
  const contexts = await offscreenContexts(env.popup);
  assert.ok(contexts.length, "缺少 Offscreen 文档");
  const target = await attachOffscreen(env.context, env.popup, contexts[0].documentUrl);
  const config = { taskId: env.taskId, phase, action, ordinal, journalFaults };
  try {
    await target.evaluate(`(${(({ taskId, phase, action, ordinal, journalFaults }) => {
      const gate = globalThis.__vdLiveGate = { hits: [] };
      const undo = [];
      let resume;
      const stageName = (name) => /^[a-f0-9-]{36}\.(ts|mp4)$/i.test(name);
      const patch = (object, method, wrapper) => {
        const original = object[method];
        object[method] = wrapper(original);
        undo.push(() => { object[method] = original; });
      };
      const enter = (detail = {}) => { gate.hits.push(gate.hit = { phase, ...detail }); };
      const pause = (detail) => { enter(detail); return new Promise((resolve) => { resume = resolve; }); };
      gate.release = () => { resume?.(); return true; };
      gate.dispose = () => { while (undo.length) undo.pop()(); return gate.release(); };
      const faults = journalFaults ?? [{ phase, ordinal }];
      patch(FileSystemFileHandle.prototype, "createWritable", (original) => async function (...args) {
        const writable = await original.apply(this, args);
        if (!stageName(this.name)) return writable;
        const stage = this.name;
        const write = writable.write.bind(writable);
        writable.write = async (chunk) => {
          if (phase === "stage-write" && !gate.hit && action === "quota") {
            enter({ stage });
            throw new DOMException("E2E: quota", "QuotaExceededError");
          }
          await write(chunk);
        };
        return writable;
      });
      const deferCallback = (object, prototype, property, detail) => {
        const { get, set } = Object.getOwnPropertyDescriptor(prototype, property);
        Object.defineProperty(object, property, {
          get() { return get.call(this); },
          set(callback) {
            set.call(this, function (event) { void pause(detail).then(() => callback.call(this, event)); });
          },
        });
      };
      if (faults.some((fault) => fault.phase.endsWith("-journal"))) {
        patch(IDBObjectStore.prototype, "put", (original) => function (record, ...args) {
          const request = original.call(this, record, ...args);
          if (this.name !== "liveTasks" || record?.taskId !== taskId) return request;
          for (const fault of faults) {
            if (gate.hits.some((hit) => hit.ordinal === fault.ordinal && hit.phase === fault.phase)) continue;
            const state = record.volumes?.find((v) => v.ordinal === fault.ordinal)?.export;
            if (!state?.streamStage) continue;
            const boundary = state.status === "saved" ? "terminal-journal"
              : state.status === "saving" && !state.attemptUrl ? "staging-journal" : null;
            if (boundary !== fault.phase) continue;
            const detail = { phase: boundary, ordinal: fault.ordinal, stage: state.streamStage, url: state.attemptUrl };
            if (action === "abort-idb") {
              enter(detail);
              this.transaction.abort();
            } else {
              deferCallback(this.transaction, IDBTransaction.prototype, "oncomplete", detail);
            }
            break;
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
    return {
      target,
      hit: () => target.evaluate("globalThis.__vdLiveGate?.hit ?? null"),
      hits: () => target.evaluate("globalThis.__vdLiveGate.hits"),
      release: () => target.evaluate("globalThis.__vdLiveGate?.release() ?? false"),
      async dispose() {
        await target.evaluate("globalThis.__vdLiveGate?.dispose() ?? false").catch(() => {});
        await target.close().catch(() => {});
      },
    };
  } catch (error) {
    await target.close();
    throw error;
  }
}

/** M8：原生下载在 background worker 发起，补丁 worker 的 chrome.downloads.download。 */
async function armNativeCancel(env, stem) {
  const worker = env.context.serviceWorkers().at(-1);
  await worker.evaluate((prefix) => {
    const gate = globalThis.__vdLiveNative = { hits: [] };
    const original = chrome.downloads.download.bind(chrome.downloads);
    chrome.downloads.download = async (options) => {
      const id = await original(options);
      if (!gate.hits.length && String(options?.filename ?? "").includes(`${prefix}-v1.`)) {
        gate.hits.push({ id, filename: options.filename });
        await chrome.downloads.cancel(id);
      }
      return id;
    };
    gate.dispose = () => { chrome.downloads.download = original; };
  }, stem);
  return {
    hits: () => worker.evaluate(() => globalThis.__vdLiveNative?.hits ?? []),
    dispose: () => worker.evaluate(() => globalThis.__vdLiveNative?.dispose()).catch(() => {}),
  };
}

async function setDownloadBehavior(context, popup, downloadsPath) {
  const cdp = await context.newCDPSession(popup);
  try {
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsPath });
  } finally {
    await cdp.detach();
  }
}

/** 重启扩展 Service Worker（不杀 Offscreen 录制）。 */
async function restartWorker(env) {
  const worker = env.context.serviceWorkers().at(-1);
  await worker.evaluate(() => { globalThis.__vdLiveWorkerBeforeRestart = true; });
  const cdp = await env.context.newCDPSession(env.page);
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const target = targetInfos.find((item) => item.type === "service_worker" && item.url === worker.url());
    assert.ok(target, "未找到 Service Worker target");
    await cdp.send("ServiceWorker.enable");
    await cdp.send("Target.closeTarget", { targetId: target.targetId });
    await cdp.send("ServiceWorker.stopAllWorkers");
    await env.popup.reload({ waitUntil: "load" });
    await refreshFrom(env.popup, env.page);
    await until("Service Worker 新实例", async () => {
      const active = env.context.serviceWorkers().at(-1);
      return active && (await Promise.race([
        active.evaluate(() => globalThis.__vdLiveWorkerBeforeRestart ?? null).catch(() => false),
        delay(1000, false),
      ])) === null && active;
    });
  } finally {
    await cdp.detach();
  }
}

/** 重建 Offscreen 文档（生产先置 paused，hydration 随后自动准入 resume）。 */
async function rebuildOffscreen(env) {
  const worker = env.context.serviceWorkers().at(-1);
  await worker.evaluate(async () => {
    if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
    await chrome.offscreen.createDocument({
      url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E live volume offscreen rebuild",
    });
  });
}

// ---------- ffmpeg 进程与资源回收 ----------
function spawnFfmpeg(streamDir, args) {
  fs.rmSync(streamDir, { recursive: true, force: true });
  fs.mkdirSync(streamDir, { recursive: true });
  let log = "";
  const child = spawn(FFMPEG, args, {
    cwd: streamDir,
    stdio: ["ignore", "ignore", "pipe"],
    ...(process.platform === "win32" ? {} : { detached: true }),
  });
  child.stderr.on("data", (chunk) => { log += String(chunk); });
  const done = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
    child.on("error", (error) => resolve({ code: -1, signal: String(error) }));
  });
  return { child, done, getLog: () => log };
}

function processHasExited(child) {
  return !child || child.exitCode !== null || child.signalCode !== null || Boolean(child.__exited);
}

async function stopProcess(child, timeoutMs = 4000) {
  if (processHasExited(child)) return;
  const finished = new Promise((resolve) => {
    const done = () => { child.__exited = true; resolve(); };
    child.once("close", done);
    child.once("exit", () => { child.__exited = true; });
  });
  const killTree = () => {
    if (process.platform === "win32") {
      return new Promise((resolve) => {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
        killer.once("close", resolve);
        killer.once("error", resolve);
        setTimeout(resolve, 5000);
      });
    }
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* 已退出 */ } }
    return Promise.resolve();
  };
  await killTree();
  if (!processHasExited(child)) await Promise.race([finished, delay(timeoutMs)]);
  if (!processHasExited(child)) {
    if (process.platform === "win32") await killTree();
    else { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } } }
    await Promise.race([finished, delay(1000)]);
  }
}

async function cleanupLiveResources({ ffmpeg, server, context, tempDirs = [] } = {}) {
  if (ffmpeg) await stopProcess(ffmpeg);
  if (context) { try { await context.close(); } catch { /* ignore */ } }
  if (server) { try { await closeServer(server); } catch { /* ignore */ } }
  for (const dir of tempDirs) {
    if (!dir) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 占用时尽力清理 */ }
  }
}

async function waitForPlaylist(file, predicate, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, "utf8");
      if (predicate(text)) return text;
    }
    await delay(100);
  }
  throw new Error(`ffmpeg 未在 ${timeoutMs}ms 内生成可用 M3U8：${file}`);
}

// ---------- M3U8 解析 / 播放列表累计 / 注入 ----------
function toFullUri(url, baseUrl) {
  const raw = String(url ?? "").split("?")[0];
  if (!raw) return raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (!baseUrl) return raw;
  try { return new URL(raw, baseUrl).href; } catch { return raw; }
}

const isMediaSegmentName = (name) => /\.(ts|m4s)$/i.test(String(name ?? ""));

function hashBuffer(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? "");
  return { sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length };
}

function hashFileIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try { return { ...hashBuffer(fs.readFileSync(filePath)), source: "file" }; } catch { return null; }
}

function parseM3u8Segments(text, { baseUrl } = {}) {
  const lines = String(text ?? "").split(/\r?\n/);
  let mediaSequence = 0;
  let targetDuration = 0;
  let extinf = null;
  let hasEndList = false;
  let hasMap = false;
  let mapUri = null;
  let mapFullUri = null;
  const segments = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("#EXT-X-TARGETDURATION:")) { targetDuration = Number(line.slice("#EXT-X-TARGETDURATION:".length)); continue; }
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) { mediaSequence = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length)); continue; }
    if (line.startsWith("#EXT-X-MAP:")) {
      hasMap = true;
      const match = /URI="([^"]+)"/.exec(line);
      if (match) { mapUri = match[1].split("?")[0]; mapFullUri = toFullUri(mapUri, baseUrl); }
      continue;
    }
    if (line.startsWith("#EXTINF:")) { extinf = Number(line.slice(8).split(",")[0]); continue; }
    if (line === "#EXT-X-ENDLIST") { hasEndList = true; continue; }
    if (line && !line.startsWith("#") && extinf != null) {
      const uri = line.split("?")[0];
      segments.push({ uri, fullUri: toFullUri(uri, baseUrl), name: uri.split("/").pop(), extinf, mediaSequence });
      mediaSequence += 1;
      extinf = null;
    }
  }
  return { segments, targetDuration, hasEndList, hasMap, mapUri, mapFullUri };
}

function applyFileHash(segment, streamDir) {
  if (!segment || segment.sha256 || !streamDir) return segment;
  const relative = segment.uri || segment.name;
  if (!relative) return segment;
  const hashed = hashFileIfExists(path.join(streamDir, relative));
  if (!hashed) return segment;
  segment.sha256 = hashed.sha256;
  segment.bytes = hashed.bytes;
  segment.hashSource = "file";
  return segment;
}

/** 播放列表累计采集（改编 live-harness.createPlaylistCollector）。 */
function startPlaylistCollector(file, { baseUrl, streamDir } = {}) {
  const snapshots = [];
  const seen = new Map();
  let timer = null;
  let stopped = false;
  const tick = () => {
    if (stopped || !fs.existsSync(file)) return;
    const text = fs.readFileSync(file, "utf8");
    const parsed = parseM3u8Segments(text, { baseUrl });
    const at = Date.now();
    for (const segment of parsed.segments) {
      applyFileHash(segment, streamDir);
      const prev = seen.get(segment.fullUri);
      if (!prev) { seen.set(segment.fullUri, { ...segment, firstSeenAt: at }); continue; }
      // HTTP 响应可能先于播放列表 tick 归档（缺 mediaSequence 等身份），后续 tick 必须补齐。
      if (prev.mediaSequence == null) {
        prev.uri = segment.uri;
        prev.name = segment.name;
        prev.extinf = segment.extinf;
        prev.mediaSequence = segment.mediaSequence;
      }
      if (!prev.sha256 && segment.sha256) {
        prev.sha256 = segment.sha256;
        prev.bytes = segment.bytes;
        prev.hashSource = segment.hashSource;
      }
    }
    snapshots.push({ at, text, targetDuration: parsed.targetDuration, hasEndList: parsed.hasEndList, segments: parsed.segments });
  };
  timer = setInterval(tick, 200);
  tick();
  return {
    snapshots,
    stop() { stopped = true; if (timer) clearInterval(timer); timer = null; tick(); },
    snapshot() {
      tick();
      return {
        snapshots: snapshots.length,
        segments: [...seen.values()].sort((a, b) => a.firstSeenAt - b.firstSeenAt),
        hasEndList: snapshots.some((s) => s.hasEndList),
      };
    },
    archiveFromHttp({ url, status, bytes, sha256 }) {
      if (status !== 200 || !isMediaSegmentName(url)) return;
      const fullUri = toFullUri(url, baseUrl);
      const existing = seen.get(fullUri);
      if (existing) {
        if (!existing.sha256 && sha256) { existing.sha256 = sha256; existing.bytes = bytes; existing.hashSource = "http"; }
        return;
      }
      const name = String(url).split("/").pop();
      seen.set(fullUri, { uri: String(url).split("?")[0], fullUri, name, firstSeenAt: Date.now(), sha256, bytes, hashSource: "http" });
    },
  };
}

function uniqueMediaSegmentHits(hits) {
  const byUri = new Map();
  for (const hit of hits) {
    const url = hit.fullUri || hit.url;
    if (!isMediaSegmentName(url) || byUri.has(url)) continue;
    byUri.set(url, hit);
  }
  return [...byUri.values()];
}

/**
 * 播放列表注入（矩阵加速）：
 * - cuts：在首个绝对序号 ≥ cut 的分片 EXTINF 前插 #EXT-X-DISCONTINUITY；
 *   窗口整体滑过 cut 后仍插在窗口首片前，保证 discontinuitySequence 稳定。
 * - gapAt：仅对绝对序号恰等于 gapAt 的分片 EXTINF 后插 #EXT-X-GAP（HLS 规范无值）。
 */
const CHANGED_INIT = "init-v2.mp4";
const RANGED_INIT = "init-ranges.mp4";

function makeRangedInit(streamDir, switches) {
  const first = fs.readFileSync(path.join(streamDir, "init.mp4"));
  // 两段都是可独立使用的 init；合法 free box 使第二段长度和哈希不同。
  const second = Buffer.concat([first, Buffer.from("0000000866726565", "hex")]);
  return { switches, first, second, resource: Buffer.concat([first, second]), responses: [] };
}

function injectRangedInitPlaylist(text, { switches: [secondAt, returnAt], first, second }) {
  const uri = `#EXT-X-MAP:URI="${RANGED_INIT}",BYTERANGE=`;
  const firstMap = `${uri}"${first.length}@0"`;
  let sequence = 0;
  return text.split(/\r?\n/).flatMap((line) => {
    // 磁盘的 ENDLIST 用于等待夹具就绪；HTTP 保持直播状态，显式点击停止以封末卷。
    if (line === "#EXT-X-ENDLIST") return [];
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) sequence = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length));
    if (line.startsWith("#EXT-X-MAP:")) return firstMap;
    if (!line.startsWith("#EXTINF:")) return line;
    const seq = sequence++;
    if (seq === secondAt) return [`${uri}"${second.length}"`, line];
    if (seq === returnAt) return [firstMap, line];
    return line;
  }).join("\n");
}

function makeMapRefresh(text, rangedInit, explicit) {
  const { segments, targetDuration } = parseM3u8Segments(text);
  assert.ok(segments.length >= 5, "MAP 刷新需要至少五个真实分片");
  const [before, after] = [segments.slice(0, 3), segments.slice(3, 5)];
  const playlist = (entries, range) => [
    "#EXTM3U", "#EXT-X-VERSION:7", `#EXT-X-TARGETDURATION:${targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${entries[0].mediaSequence}`,
    `#EXT-X-MAP:URI="${RANGED_INIT}",BYTERANGE="${range}"`,
    ...entries.flatMap(({ extinf, uri }) => [`#EXTINF:${extinf},`, uri]), "",
  ].join("\n");
  return {
    explicit, phase: "startup", before, after, targetDuration, responses: [],
    initial: playlist(before.slice(0, 2), `${rangedInit.first.length}@0`),
    startup: playlist(before.slice(1), `${rangedInit.first.length}@0`),
    refresh: playlist(after, `${rangedInit.second.length}${explicit ? `@${rangedInit.first.length}` : ""}`),
  };
}

function injectPlaylist(text, { cuts = [], gapAt = null, initAt = null } = {}) {
  if (!cuts.length && gapAt == null && initAt == null) return text;
  const out = [];
  let mediaSequence = 0;
  let segIndex = 0;
  const inserted = new Set();
  let gapInserted = false;
  let initInserted = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      mediaSequence = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length));
      out.push(line);
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const absSeq = mediaSequence + segIndex;
      if (initAt != null && absSeq >= initAt && !initInserted) {
        out.push(`#EXT-X-MAP:URI="${CHANGED_INIT}"`);
        initInserted = true;
      }
      for (const cut of cuts) {
        if (absSeq >= cut && !inserted.has(cut)) { out.push("#EXT-X-DISCONTINUITY"); inserted.add(cut); }
      }
      out.push(line);
      if (gapAt != null && absSeq === gapAt && !gapInserted) { out.push("#EXT-X-GAP"); gapInserted = true; }
      segIndex += 1;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** 推流参数：保留全部分片（去掉 delete_segments）供磁盘 SHA-256 对账。 */
function buildVolumeArgs({ segmentType, durationSec, keyframeSec = 1, dualTrack = false, highBitrate = false, keepPlaylist = false }) {
  const g = String(Math.round(25 * keyframeSec));
  const args = [
    "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", String(durationSec),
    "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high", "-pix_fmt", "yuv420p",
    "-g", g, "-keyint_min", g, "-sc_threshold", "0",
    "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ...(highBitrate ? ["-b:v", "36M", "-minrate", "36M", "-maxrate", "36M", "-bufsize", "36M", "-x264-params", "nal-hrd=cbr"] : []),
    "-f", "hls", "-hls_time", "1", "-hls_list_size", keepPlaylist ? "0" : "3",
  ];
  if (dualTrack) {
    args.push("-map", "0:v", "-map", "1:a",
      "-var_stream_map", "v:0,agroup:aud a:0,agroup:aud", "-master_pl_name", "master.m3u8",
      "-hls_segment_filename", "%v/seg-%03d.ts", "%v/index.m3u8");
    return args;
  }
  if (segmentType === "fmp4") {
    args.push("-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "seg-%03d.m4s");
  } else {
    args.push("-hls_segment_type", "mpegts", "-hls_segment_filename", "seg-%03d.ts");
  }
  args.push("stream.m3u8");
  return args;
}

// ---------- 场景服务器 / 浏览器 / UI ----------
const TEST_HTML = fs.readFileSync(path.join(ROOT, "e2e", "v032f-test.html"), "utf8");

async function startScenarioServer({ streamDir, dualTrack, cuts, gapAt, initAt, rangedInit, mapRefresh, collector, requestHits }) {
  const playlistDisk = path.join(streamDir, dualTrack ? "master.m3u8" : "stream.m3u8");
  return startStaticServer({
    root: streamDir,
    port: PORT,
    routes: {
      "/e2e/v032f-test.html": { headers: { "content-type": "text/html; charset=utf-8" }, body: TEST_HTML },
      "/stream.m3u8": {
        handler(req, res) {
          if (!fs.existsSync(playlistDisk)) { res.writeHead(404).end("Not Found"); return; }
          const text = fs.readFileSync(playlistDisk, "utf8");
          // Start with a real sliding window so the recorder identifies LIVE, not a static observation.
          const hasInitialMedia = mapRefresh && mapRefresh.before.slice(0, 2).every(({ uri }) =>
            requestHits.some(({ url }) => url === `/${uri}`));
          const body = mapRefresh ? (hasInitialMedia ? mapRefresh[mapRefresh.phase] : mapRefresh.initial)
            : rangedInit ? injectRangedInitPlaylist(text, rangedInit)
            : dualTrack ? text : injectPlaylist(text, { cuts, gapAt, initAt });
          res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" });
          res.end(body);
        },
      },
      ...(rangedInit && { [`/${RANGED_INIT}`]: {
        handler(req, res) {
          const { resource } = rangedInit;
          const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
          const start = Number(match?.[1]);
          const end = Number(match?.[2]);
          if (!match || start > end || end >= resource.length) {
            res.writeHead(416, { "content-range": `bytes */${resource.length}`, "cache-control": "no-store" }).end();
            return;
          }
          res.writeHead(206, {
            "content-type": "video/mp4", "accept-ranges": "bytes", "cache-control": "no-store",
            "content-range": `bytes ${start}-${end}/${resource.length}`, "content-length": end - start + 1,
          });
          res.end(resource.subarray(start, end + 1));
        },
      } }),
    },
    onRequest(req, clean) {
      const hit = { url: clean, fullUri: `${BASE}${clean}`, at: Date.now(), method: req.method };
      if (rangedInit && clean === `/${RANGED_INIT}`) hit.range = req.headers.range ?? null;
      if (mapRefresh) Object.assign(hit, { phase: mapRefresh.phase, rawUrl: req.url, range: req.headers.range ?? null });
      requestHits.push(hit);
    },
    onResponse({ req, url, status, bytes, sha256 }) {
      if (mapRefresh && url === "/stream.m3u8") {
        mapRefresh.responses.push({ at: Date.now(), status, bytes, sha256 });
      }
      if (rangedInit && url === `/${RANGED_INIT}`) {
        rangedInit.responses.push({ range: req.headers.range ?? null, status, bytes, sha256 });
      }
      collector.archiveFromHttp({ url, status, bytes, sha256 });
    },
  });
}

async function launchBrowser(userDataDir, downloadsPath) {
  fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, "Default", "Preferences"), JSON.stringify({
    download: { default_directory: downloadsPath, prompt_for_download: false },
  }));
  const browsersPath = path.join(ROOT, ".pw-browsers");
  if (channel !== "chrome") {
    return launchExtension({
      dist: DIST, userDataDir, downloadsPath, browsersPath,
      channel: channel === "msedge" ? "msedge" : undefined,
    });
  }
  // Chrome 通道：Extensions.loadUnpacked（沿用 v05-fmp4-stream 的稳定启动逻辑）。
  // 注意：Extensions 域命令只在 browser 级 CDP 会话可用，page 级会报 Method not available。
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= browsersPath;
  const { chromium } = await import("playwright-core");
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chrome", headless: false, viewport: { width: 420, height: 900 },
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging"], downloadsPath,
  });
  const deadline = Date.now() + 60000;
  for (;;) {
    let cdp;
    try {
      cdp = await context.browser().newBrowserCDPSession();
      const { id: extensionId } = await cdp.send("Extensions.loadUnpacked", { path: DIST });
      const isExtensionWorker = (worker) => worker.url().startsWith(`chrome-extension://${extensionId}/`);
      const worker = context.serviceWorkers().find(isExtensionWorker)
        ?? await context.waitForEvent("serviceworker", { predicate: isExtensionWorker, timeout: 20000 });
      const actualVersion = await worker.evaluate(() => chrome.runtime.getManifest().version);
      assert.equal(actualVersion, distVersion);
      return { context, extensionId };
    } catch (error) {
      if (Date.now() >= deadline) { await context.close().catch(() => {}); throw error; }
      await delay(1000);
    } finally {
      await cdp?.detach().catch(() => {});
    }
  }
}

async function startRecording(env) {
  await refreshFrom(env.popup, env.page);
  const card = env.popup.locator(".video-card").filter({ hasText: "/stream.m3u8" });
  await card.getByLabel("文件名（不含扩展名）").fill(env.stem);
  await card.locator(".live-record-btn").click({ timeout: 20000 });
  await card.locator('[data-live-status="recording"]').waitFor({ timeout: 20000 });
  return card;
}

/** 停止/流结束后末卷自动保存是异步的：等全部卷 export=saved 再对账（补时序，不放宽断言）。 */
async function waitAllVolumesSaved(env, timeout = 60000) {
  return until("停止后全部卷自动保存完成", async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    const vols = rec?.volumes ?? [];
    return rec?.status === "stopped" && vols.every((v) => v.export?.status === "saved") ? rec : null;
  }, timeout);
}

async function stopRecording(env, timeout = 60000) {
  await env.card.getByRole("button", { name: "停止录制", exact: true }).click({ timeout: 20000 });
  await env.card.locator('[data-live-status="stopped"]').waitFor({ timeout });
  await waitAllVolumesSaved(env, timeout);
}

async function waitStopped(env, timeout = 60000) {
  await env.card.locator('[data-live-status="stopped"]').waitFor({ timeout });
  await waitAllVolumesSaved(env, timeout);
}

async function waitVolumeExport(env, ordinal, statuses, timeout = 30000) {
  return until(`卷 ${ordinal} export ∈ ${statuses.join("/")}`, async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    const vol = rec?.volumes?.find((v) => v.ordinal === ordinal);
    return vol?.export && statuses.includes(vol.export.status) ? vol : null;
  }, timeout);
}

async function waitVolumes(env, count, timeout = 60000) {
  return until(`卷数 ≥ ${count}`, async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    return (rec?.volumes?.length ?? 0) >= count ? rec : null;
  }, timeout);
}

// ---------- 下载 / 字节级 / 媒体对账 ----------
/** 扩展导出统一带 VideoDownloader/ 前缀（hlsExporter 约定），落盘在下载目录的该子目录下。 */
const downloadedFile = (env, name) => path.join(env.downloadsDir, "VideoDownloader", name);
/**
 * 逐卷对账：原生下载恰 1 次、intent 口径一致、落盘字节数与 SHA-256 等于
 * 磁盘源分片按 segmentKeys 顺序拼接（fMP4 卷前置 init.mp4）。
 * strictUnion：全部卷的分片序号并集恰等于采集到的全部源分片（无重启丢片场景）。
 */
async function reconcileVolumes(env, rec, { strictUnion = false } = {}) {
  const ext = env.segmentType === "fmp4" ? "mp4" : "ts";
  const natives = await nativeDownloads(env.popup);
  const completed = natives.filter((n) => n.state === "complete");
  assert.equal(completed.length, rec.volumes.length, "已完成原生下载数应等于卷数");
  const snapshot = env.collector.snapshot();
  const bySeq = new Map(snapshot.segments.map((s) => [s.mediaSequence, s]));
  const allSeqs = [];
  const evidence = [];
  for (const vol of rec.volumes) {
    const expectedName = `${env.stem}-v${vol.ordinal}.${ext}`;
    const native = completed.find((n) => path.basename(n.filename) === expectedName);
    assert.ok(native, `缺少卷 ${vol.ordinal} 的原生下载：${expectedName}`);
    assert.equal(path.relative(env.downloadsDir, native.filename), path.join("VideoDownloader", expectedName), "下载须落在隔离目录的 VideoDownloader 子目录");
    const exportState = vol.export;
    assert.equal(exportState?.status, "saved", `卷 ${vol.ordinal} 应为 saved`);
    assert.ok(exportState.attemptUrl?.startsWith("blob:"), "attemptUrl 应为 blob URL");
    assert.equal(exportState.attemptUrl, native.url, "intent.attemptUrl 应等于原生 url");
    assert.equal(exportState.chromeDownloadId, native.id, "chromeDownloadId 应一致");
    assert.ok(Date.parse(native.startTime) >= exportState.startedAt,
      `原生下载不得早于 intent：卷 ${vol.ordinal} native.startTime=${native.startTime} intent.startedAt=${exportState.startedAt}（${new Date(exportState.startedAt).toISOString()}）差值=${Date.parse(native.startTime) - exportState.startedAt}ms`);
    const initName = env.initAt != null && JSON.parse(vol.segmentKeys[0])[3] >= env.initAt ? CHANGED_INIT : "init.mp4";
    let initBytes;
    if (env.rangedInit) {
      const { switches: [secondAt, returnAt], first, second } = env.rangedInit;
      const seq = JSON.parse(vol.segmentKeys[0])[3];
      initBytes = seq >= secondAt && seq < returnAt ? second : first;
    }
    const files = env.segmentType === "fmp4" && !initBytes ? [path.join(env.streamDir, initName)] : [];
    let prevSeq = -1;
    let mediaBytes = 0;
    for (const key of vol.segmentKeys) {
      const identity = JSON.parse(key);
      const seq = identity[3];
      assert.ok(seq > prevSeq, `卷 ${vol.ordinal} 分片序号须严格递增`);
      prevSeq = seq;
      const seg = bySeq.get(seq);
      assert.ok(seg, `采集器缺少分片序号 ${seq}`);
      applyFileHash(seg, env.streamDir);
      assert.ok(seg.sha256, `分片 ${seq} 缺少磁盘哈希`);
      files.push(path.join(env.streamDir, seg.uri));
      mediaBytes += seg.bytes;
      allSeqs.push(seq);
    }
    assert.equal(vol.bytes, mediaBytes, `卷 ${vol.ordinal} bytes 应等于分片字节和`);
    const expected = fingerprint(files, initBytes);
    assert.equal(exportState.bytes, expected.bytes, `卷 ${vol.ordinal} intent.bytes 应等于拼接字节`);
    assert.equal(native.totalBytes, expected.bytes, `卷 ${vol.ordinal} 原生 totalBytes 应一致`);
    const file = downloadedFile(env, expectedName);
    assert.ok(fs.existsSync(file), `缺少落盘文件 ${expectedName}`);
    assert.equal(fs.statSync(file).size, expected.bytes, "落盘字节数应一致");
    assert.equal(sha256File(file), expected.sha256, "落盘 SHA-256 应与源分片拼接一致");
    evidence.push({ ordinal: vol.ordinal, name: expectedName, bytes: expected.bytes, sha256: expected.sha256, segments: vol.segmentKeys.length, sealReason: vol.sealReason, gaps: vol.gaps, startTime: native.startTime, startedAt: exportState.startedAt });
  }
  if (strictUnion) {
    // 采集器含录制启动前滚过的分片；并集口径取扩展实际请求过的分片集合。
    const byUri = new Map(snapshot.segments.map((s) => [s.fullUri, s]));
    const expectedSeqs = uniqueMediaSegmentHits(env.requestHits)
      .map((hit) => byUri.get(hit.fullUri)?.mediaSequence)
      .filter((seq) => seq != null)
      .sort((a, b) => a - b);
    assert.deepEqual(allSeqs, expectedSeqs, "分卷分片并集应覆盖扩展实际下载的全部源分片且保序");
  }
  assert.deepEqual(await listStreamStages(env.popup), [], "结束后不得残留 OPFS 暂存");
  // P2 计划要求逐卷严格解码 + 首尾音视频包 PTS 实测。导出字节与源分片拼接
  // 逐字节一致（上方 SHA-256 断言），故实测偏移即源自身偏移，扩展附加漂移为 0。
  env.evidence.media = evidence.map(({ ordinal, name }) => ({
    ordinal, ...verifyVolumeMedia(downloadedFile(env, name), `${env.id}-v${ordinal}`),
  }));
  return evidence;
}

function probeFile(file) {
  return JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file],
    { encoding: "utf8", maxBuffer: 64 * 1048576, timeout: 120000 }));
}

function probePackets(file, stream) {
  const result = JSON.parse(execFileSync(FFPROBE, [
    "-v", "error", "-select_streams", stream, "-show_packets",
    "-show_entries", "packet=pts_time,dts_time,duration_time", "-of", "json", file,
  ], { encoding: "utf8", maxBuffer: 128 * 1048576, timeout: 120000 }));
  return result.packets ?? [];
}

/** 连续性：视频用 dts_time（B 帧），音频用 pts_time；允许微小乱序，不允许大跳。 */
function checkContinuity(packets, { maxGapSec = 0.5, backwardsToleranceSec = -0.05 } = {}) {
  let previous = null;
  let maxGap = 0;
  const issues = [];
  for (const [index, packet] of packets.entries()) {
    const raw = packet.dts_time ?? packet.pts_time;
    if (raw == null || raw === "N/A") continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    if (previous != null) {
      const gap = value - previous;
      maxGap = Math.max(maxGap, gap);
      if (gap < backwardsToleranceSec) issues.push({ index, kind: "backwards", gap });
      else if (gap > maxGapSec) issues.push({ index, kind: "gap", gap });
    }
    previous = value;
  }
  return { packets: packets.length, maxGap, issues };
}

/** 每卷媒体校验：编码参数、音画同步、时长差、连续性、完整严格解码。 */
function verifyVolumeMedia(file, label, { strictDecode = true } = {}) {
  const probe = probeFile(file);
  const video = probe.streams.find((s) => s.codec_type === "video");
  const audio = probe.streams.find((s) => s.codec_type === "audio");
  assert.ok(video && audio, `${label} 应含音视频流`);
  assert.equal(video.codec_name, "h264", `${label} 视频编码`);
  assert.equal(video.width, 640); assert.equal(video.height, 360);
  assert.equal(video.r_frame_rate, "25/1", `${label} 帧率`);
  assert.equal(audio.codec_name, "aac", `${label} 音频编码`);
  assert.equal(Number(audio.sample_rate), 48000); assert.equal(audio.channels, 2);
  const vPackets = probePackets(file, "v:0");
  const aPackets = probePackets(file, "a:0");
  assert.ok(vPackets.length > 0 && aPackets.length > 0, `${label} 应有音视频包`);
  const vCont = checkContinuity(vPackets);
  const aCont = checkContinuity(aPackets);
  assert.deepEqual(vCont.issues, [], `${label} 视频连续性`);
  assert.deepEqual(aCont.issues, [], `${label} 音频连续性`);
  const first = (packets) => Number(packets.find((p) => (p.pts_time ?? p.dts_time) != null && (p.pts_time ?? p.dts_time) !== "N/A")?.pts_time ?? 0);
  const last = (packets) => {
    const values = packets.map((p) => Number(p.dts_time ?? p.pts_time)).filter(Number.isFinite);
    return values.length ? values[values.length - 1] : 0;
  };
  const avStartDiff = Math.abs(first(vPackets) - first(aPackets));
  assert.ok(avStartDiff <= 0.5, `${label} 首包音画 PTS 差 ${avStartDiff}s 应 ≤ 0.5s`);
  const vSpan = last(vPackets) - first(vPackets);
  const aSpan = last(aPackets) - first(aPackets);
  assert.ok(Math.abs(vSpan - aSpan) <= 0.5, `${label} 音视频时长差应 ≤ 0.5s`);
  const avEndDiff = Math.abs(last(vPackets) - last(aPackets));
  execFileSync(FFMPEG, ["-v", "error", ...(strictDecode ? ["-xerror"] : []), "-i", file,
    ...(strictDecode ? ["-map", "0:v:0", "-map", "0:a:0"] : []), "-f", "null", "-"],
  { timeout: 300000, maxBuffer: 16 * 1048576 });
  return { avStartDiff, avEndDiff, durationDiff: Math.abs(vSpan - aSpan), videoPackets: vCont.packets, audioPackets: aCont.packets, maxVideoGap: vCont.maxGap, maxAudioGap: aCont.maxGap };
}

// ---------- 每秒采样（NDJSON）与已封卷不可变检查 ----------
function startSampler(env) {
  const file = path.join(REPORT_ROOT, `live-volume-samples-${env.id}-${channel}-${runId}.ndjson`);
  const state = { file, count: 0, violations: [], sealed: new Map(), pending: null };
  const tick = async () => {
    try {
      const rec = await persistedLiveTask(env.popup, env.taskId);
      if (!rec) return;
      const row = {
        at: new Date().toISOString(), status: rec.status, recording: rec.recording,
        segments: rec.segments, audioSegments: rec.audioSegments, bytes: rec.bytes,
        volumes: (rec.volumes ?? []).map((v) => ({
          ordinal: v.ordinal, segments: v.segmentKeys.length, bytes: v.bytes,
          duration: v.duration, gaps: v.gaps, sealReason: v.sealReason ?? null, export: v.export?.status ?? null,
        })),
      };
      fs.appendFileSync(file, JSON.stringify(row) + "\n");
      state.count += 1;
      if (env.immutability) {
        for (const v of rec.volumes ?? []) {
          if (!v.sealReason) continue;
          const cur = { segments: v.segmentKeys.length, bytes: v.bytes };
          const prev = state.sealed.get(v.ordinal);
          if (prev && (prev.segments !== cur.segments || prev.bytes !== cur.bytes)) {
            state.violations.push({ ordinal: v.ordinal, prev, cur, at: row.at });
          }
          state.sealed.set(v.ordinal, cur);
        }
      }
    } catch (error) {
      fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), error: String(error?.message ?? error) }) + "\n");
    }
  };
  const timer = setInterval(() => {
    if (!state.pending) state.pending = tick().finally(() => { state.pending = null; });
  }, 1000);
  state.stop = async () => {
    if (state.stopped) return state;
    state.stopped = true;
    clearInterval(timer);
    await state.pending;
    await tick();
    return state;
  };
  return state;
}

// ---------- 长录内存采样（仅 long 组） ----------
/**
 * 手法改编 v05-fmp4-stream.capacitySampler：
 * - Offscreen Heap/Backing：CDP attach 后每秒 Runtime.getHeapUsage；失败即失效，下一秒重附。
 * - 进程树：SystemInfo.getProcessInfo 取浏览器进程树 PID，Get-Process 汇总
 *   WorkingSet64 / PrivateMemorySize64（每秒一次）。
 * 独立 NDJSON：live-volume-memory-{scenario}-{channel}-{runId}.ndjson。
 * stop() 汇总峰值/采样率/采样窗口与 Heap 前后半程有界性数据，并 detach 全部
 * CDP 会话（Offscreen attach + browser 级会话），避免泄漏导致 cleanup 挂起。
 */
async function startMemorySampler(env) {
  const query = promisify(execFile);
  const processCdp = await env.context.browser().newBrowserCDPSession();
  let pid;
  try {
    pid = (await processCdp.send("SystemInfo.getProcessInfo")).processInfo.find(({ type }) => type === "browser")?.id;
    assert.ok(pid, "CDP 未返回浏览器根 PID");
  } catch (error) {
    await processCdp.detach().catch(() => {});
    throw error;
  }
  const file = path.join(REPORT_ROOT, `live-volume-memory-${env.id}-${channel}-${runId}.ndjson`);
  const offscreenUrl = new URL("offscreen.html", env.popup.url()).href;
  const state = {
    file, samples: 0, processSamples: 0, heapSamples: 0,
    peaks: {}, heapSeries: [], startedAt: Date.now(), finishedAt: null,
    pending: null, stopped: false, summary: null,
  };
  let target;
  let attach;
  const log = (row) => fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n");
  function ensureTarget() {
    attach ??= attachOffscreen(env.context, env.popup, offscreenUrl)
      .catch((error) => { attach = undefined; throw error; });
    return attach.then((value) => (target = value));
  }
  function invalidate() {
    const old = target;
    target = undefined;
    attach = undefined;
    old?.close().catch(() => {});
  }
  async function sampleProcess() {
    const { processInfo } = await processCdp.send("SystemInfo.getProcessInfo");
    const ids = [...new Set([pid, ...processInfo.map(({ id }) => id)])];
    const command = `
      $ErrorActionPreference = 'Stop'
      $processes = @(Get-Process -Id @(${ids.join(",")}) -ErrorAction SilentlyContinue)
      if (${pid} -notin $processes.Id) { throw 'browser root not found' }
      @{processes=$processes.Count; workingSetBytes=($processes.WorkingSet64 | Measure-Object -Sum).Sum; privateBytes=($processes.PrivateMemorySize64 | Measure-Object -Sum).Sum} | ConvertTo-Json -Compress
    `;
    const { stdout } = await query("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command],
      { timeout: 20000, windowsHide: true });
    const parsed = JSON.parse(stdout);
    assert.equal(typeof parsed?.workingSetBytes, "number", `进程样本缺少内存字段：${stdout.trim().slice(0, 200)}`);
    return parsed;
  }
  const tick = async () => {
    const row = {};
    await Promise.all([
      sampleProcess()
        .then((value) => Object.assign(row, value))
        .catch((error) => { row.processError = String(error?.message ?? error); }),
      (async () => {
        try {
          const heap = await (await ensureTarget()).command("Runtime.getHeapUsage");
          row.offscreenHeapUsedBytes = heap.usedSize;
          row.offscreenHeapTotalBytes = heap.totalSize;
          if (heap.backingStorageSize !== undefined) row.offscreenBackingStorageBytes = heap.backingStorageSize;
        } catch (error) {
          row.heapError = String(error?.message ?? error);
          invalidate();
        }
      })(),
    ]);
    state.samples += 1;
    if (row.workingSetBytes !== undefined) state.processSamples += 1;
    if (row.offscreenHeapUsedBytes !== undefined) {
      state.heapSamples += 1;
      state.heapSeries.push({ at: Date.now(), used: row.offscreenHeapUsedBytes });
    }
    for (const key of ["workingSetBytes", "privateBytes", "offscreenHeapUsedBytes", "offscreenHeapTotalBytes", "offscreenBackingStorageBytes"]) {
      if (row[key] !== undefined) state.peaks[key] = Math.max(state.peaks[key] ?? 0, row[key]);
    }
    log(row);
  };
  log({ event: "start", pid, scenario: env.id, channel, runId });
  await tick();
  const timer = setInterval(() => {
    if (!state.pending) state.pending = tick().finally(() => { state.pending = null; });
  }, 1000);
  state.stop = async () => {
    if (state.stopped) return state.summary;
    state.stopped = true;
    clearInterval(timer);
    await state.pending;
    state.finishedAt = Date.now();
    const current = await attach?.catch(() => null);
    await (current ?? target)?.close().catch(() => {});
    await processCdp.detach().catch(() => {});
    const rate = (ok) => (state.samples ? ok / state.samples : 0);
    const mid = state.startedAt + (state.finishedAt - state.startedAt) / 2;
    const first = state.heapSeries.filter((p) => p.at <= mid).map((p) => p.used);
    const second = state.heapSeries.filter((p) => p.at > mid).map((p) => p.used);
    const peak = (arr) => (arr.length ? Math.max(...arr) : 0);
    const firstHalfHeapPeakBytes = peak(first);
    const secondHalfHeapPeakBytes = peak(second);
    // 有界性验收阈值（不调产品内存预算）：后半程峰值 ≤ 前半程峰值 × 1.5 + 64MiB。
    const heapBoundBytes = Math.round(firstHalfHeapPeakBytes * 1.5 + 64 * 1048576);
    state.summary = {
      file: state.file,
      samples: state.samples,
      processSamples: state.processSamples,
      heapSamples: state.heapSamples,
      processRate: rate(state.processSamples),
      heapRate: rate(state.heapSamples),
      peaks: state.peaks,
      window: {
        startedAt: new Date(state.startedAt).toISOString(),
        finishedAt: new Date(state.finishedAt).toISOString(),
        durationMs: state.finishedAt - state.startedAt,
      },
      heapBoundedness: {
        firstHalfHeapPeakBytes, secondHalfHeapPeakBytes, heapBoundBytes,
        firstHalfSamples: first.length, secondHalfSamples: second.length,
        rule: "secondHalfPeak <= firstHalfPeak * 1.5 + 64MiB",
      },
    };
    log({ event: "stop", summary: state.summary });
    return state.summary;
  };
  return state;
}

// ---------- 故障矩阵 M1..M10 ----------
/** M1：卷 1 OPFS 暂存配额失败 → failed → UI 重试成功。 */
async function runM1(env) {
  const gate = await armLiveGate(env, { phase: "stage-write", action: "quota", ordinal: 1 });
  env.gate = gate;
  const hit = await until("M1 暂存配额门闩命中", () => gate.hit(), 40000);
  const failed = await waitVolumeExport(env, 1, ["failed"], 30000);
  env.evidence.gateHit = hit;
  env.evidence.beforeRetry = failed.export;
  await gate.dispose(); env.gate = null;
  const retry = env.card.locator('[data-live-volume="1"] .hls-download-retry-save');
  await retry.waitFor({ timeout: 10000 });
  await retry.click();
  const saved = await waitVolumeExport(env, 1, ["saved"], 30000);
  env.evidence.afterRetry = saved.export;
  await stopRecording(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(rec.volumes.length >= 2, "重试后继续录制应产生后续卷");
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"), "全部卷应 saved");
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
}

/** M2：卷 1 staging journal 的 IDB put 失败 → failed → UI 重试成功。 */
async function runM2(env) {
  const gate = await armLiveGate(env, { phase: "staging-journal", action: "abort-idb", ordinal: 1 });
  env.gate = gate;
  const hit = await until("M2 staging journal 门闩命中", () => gate.hit(), 40000);
  const failed = await waitVolumeExport(env, 1, ["failed"], 30000);
  env.evidence.gateHit = hit;
  env.evidence.beforeRetry = failed.export;
  await gate.dispose(); env.gate = null;
  const retry = env.card.locator('[data-live-volume="1"] .hls-download-retry-save');
  await retry.waitFor({ timeout: 10000 });
  await retry.click();
  const saved = await waitVolumeExport(env, 1, ["saved"], 30000);
  env.evidence.afterRetry = saved.export;
  await stopRecording(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(rec.volumes.length >= 2);
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"));
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
}

/** M3：两次 discontinuity 强制切卷 → 3 卷（discontinuity×2 + stop），全部自动保存。 */
async function runM3(env) {
  await waitStopped(env, 90000);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.equal(rec.status, "stopped");
  assert.equal(rec.volumes.length, 3, "两刀 discontinuity 应产生 3 卷");
  assert.deepEqual(rec.volumes.map((v) => v.sealReason), ["discontinuity", "discontinuity", "stop"]);
  assert.ok(rec.volumes.every((v) => v.gaps === 0), "无丢片场景 gaps 应为 0");
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"));
  env.evidence.volumes = rec.volumes.map((v) => ({ ordinal: v.ordinal, sealReason: v.sealReason, segments: v.segmentKeys.length, bytes: v.bytes }));
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
}

/** M4：卷 1 保存后重启 Service Worker，录制不中断，续录封卷。 */
async function runM4(env) {
  await waitVolumeExport(env, 1, ["saved"], 40000);
  const before = await persistedLiveTask(env.popup, env.taskId);
  await restartWorker(env);
  const view = await until("M4 重启后仍 recording", async () => {
    const t = await liveView(env, env.taskId);
    return t?.status === "recording" ? t : null;
  }, 15000);
  assert.equal(view.status, "recording", "Worker 重启不得中断 Offscreen 录制");
  await until("M4 重启后分片继续增长", async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    return rec.segments > before.segments ? rec : null;
  }, 30000);
  await stopRecording(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(rec.volumes.length >= 2);
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"));
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
}

/**
 * M5：Offscreen 重建（Worker 存活）→ 恢复为暂停态等准入（既有生产语义：
 * 自动准入 resume 只发生在 Worker 启动 hydration；冷恢复不广播，需刷新 popup）
 * → UI「继续」续录，已保存卷不回退。
 */
async function runM5(env) {
  await waitVolumeExport(env, 1, ["saved"], 40000);
  const before = await persistedLiveTask(env.popup, env.taskId);
  await rebuildOffscreen(env);
  const transitions = [];
  const view = await until("M5 重建后恢复为 paused", async () => {
    const t = await liveView(env, env.taskId);
    if (t && transitions.at(-1)?.status !== t.status) transitions.push({ status: t.status, at: Date.now() });
    return t?.status === "paused" ? t : null;
  }, 30000);
  env.evidence.statusTransitions = transitions;
  assert.equal(view.status, "paused", "Worker 存活时重建 Offscreen 应恢复为暂停态等用户继续");
  const v1Persisted = (await persistedLiveTask(env.popup, env.taskId)).volumes.find((v) => v.ordinal === 1);
  assert.equal(v1Persisted.export.status, "saved", "重建不得回退已保存卷");
  await refreshFrom(env.popup, env.page);
  await env.card.locator('[data-live-status="paused"]').waitFor({ timeout: 10000 });
  await env.card.getByRole("button", { name: "继续", exact: true }).click({ timeout: 10000 });
  await until("M5 继续后恢复 recording", async () => (await liveView(env, env.taskId))?.status === "recording", 30000);
  await until("M5 续录后分片继续增长", async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    return rec.segments > before.segments ? rec : null;
  }, 30000);
  await stopRecording(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(rec.volumes.length >= 2);
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"), "重建后续录各卷应 saved");
  const v1 = rec.volumes.find((v) => v.ordinal === 1);
  assert.equal(v1.export.status, "saved", "重建前已保存卷不得回退");
  env.evidence.downloads = await reconcileVolumes(env, rec);
}

/** M6：终态 journal 中止 + 浏览器重启 → 恢复对账（自动或确认）→ 续录，不得重复落盘。 */
async function runM6(env) {
  const gate = await armLiveGate(env, { phase: "terminal-journal", action: "abort-idb", ordinal: 1 });
  env.gate = gate;
  const hit = await until("M6 终态 journal 门闩命中", () => gate.hit(), 40000);
  const unknown = await waitVolumeExport(env, 1, ["unknown", "saving"], 30000);
  assert.ok(unknown.export.attemptUrl, "中止终态 journal 后应保留 intent");
  const nativesBefore = await nativeDownloads(env.popup);
  const v1Native = nativesBefore.find((n) => path.basename(n.filename) === `${env.stem}-v1.ts` && n.state === "complete");
  assert.ok(v1Native, "门闩命中时原生下载应已完成");
  env.evidence.gateHit = hit;
  env.evidence.beforeRestart = unknown.export;
  await gate.dispose(); env.gate = null;
  await env.context.close();
  const launched = await launchBrowser(env.profileDir, env.downloadsDir);
  env.context = launched.context;
  env.popup = await openPopup(env.context, launched.extensionId);
  await setDownloadBehavior(env.context, env.popup, env.downloadsDir);
  await send(env.popup, { type: "GET_ALL_UNIFIED_TASKS" });
  const transitions = [];
  const view = await until("M6 重启后任务恢复", async () => {
    const t = await liveView(env, env.taskId);
    if (t && transitions.at(-1)?.status !== t.status) transitions.push({ status: t.status, at: Date.now() });
    return t && ["recording", "paused", "stopped"].includes(t.status) ? t : null;
  }, 30000);
  env.evidence.afterRestartView = { status: view.status, volumes: view.volumes?.length ?? 0, transitions };
  const persisted = await persistedLiveTask(env.popup, env.taskId);
  const persistedV1 = persisted.volumes.find((v) => v.ordinal === 1);
  env.evidence.afterRestartV1 = persistedV1.export;
  // restore 链路可能已自动对账为 saved；此时必须对账到原下载，不得重复派发。
  assert.ok(["unknown", "saving", "saved"].includes(persistedV1.export.status), `重启后卷 1 导出状态异常：${persistedV1.export.status}`);
  if (persistedV1.export.status === "saved") {
    assert.equal(persistedV1.export.chromeDownloadId, v1Native.id, "自动对账必须命中原下载");
  }
  const confirm = await send(env.popup, { type: "CONFIRM_LIVE_VOLUME_EXPORT", taskId: env.taskId, volumeOrdinal: 1 });
  assert.ok(confirm?.ok !== false, `确认保存结果失败：${JSON.stringify(confirm)}`);
  const saved = await waitVolumeExport(env, 1, ["saved"], 30000);
  assert.equal(saved.export.chromeDownloadId, v1Native.id, "确认应对账到原下载，不得重复派发");
  const nativesAfter = await nativeDownloads(env.popup);
  assert.equal(nativesAfter.filter((n) => n.state === "complete").length, nativesBefore.filter((n) => n.state === "complete").length, "确认不得新增下载");
  env.evidence.afterConfirm = saved.export;
  const resume = await send(env.popup, { type: "RESUME_LIVE_RECORDING", taskId: env.taskId });
  assert.ok(resume?.ok, `续录失败：${JSON.stringify(resume)}`);
  await until("M6 续录恢复 recording 或流已结束", async () => {
    const s = (await liveView(env, env.taskId))?.status;
    return s === "recording" || s === "stopped" ? s : null;
  }, 30000);
  const segBefore = (await persistedLiveTask(env.popup, env.taskId)).segments;
  await until("M6 续录后分片增长或流结束", async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    return rec.segments > segBefore || rec.status === "stopped" ? rec : null;
  }, 40000);
  const cur = await persistedLiveTask(env.popup, env.taskId);
  if (cur.status !== "stopped") {
    const stop = await send(env.popup, { type: "STOP_LIVE_RECORDING", taskId: env.taskId });
    assert.ok(stop?.ok, `停止失败：${JSON.stringify(stop)}`);
  }
  await until("M6 最终 stopped", async () => (await persistedLiveTask(env.popup, env.taskId))?.status === "stopped", 40000);
  const rec = await waitAllVolumesSaved(env, 40000);
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"));
  env.evidence.downloads = await reconcileVolumes(env, rec);
}

/** M7：暂存 removeEntry 失败残留 → 恢复链路清理，导出保持 saved。 */
async function runM7(env) {
  const gate = await armLiveGate(env, { phase: "cleanup", ordinal: 1 });
  env.gate = gate;
  const hit = await until("M7 清理失败门闩命中", () => gate.hit(), 40000);
  await waitVolumeExport(env, 1, ["saved"], 30000);
  const stages = await listStreamStages(env.popup);
  assert.ok(stages.includes(hit.stage), `清理失败后暂存应残留：${hit.stage}`);
  const withStage = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(withStage.volumes.find((v) => v.ordinal === 1).export.streamStage, "saved journal 应保留 streamStage 引用");
  env.evidence.gateHit = hit;
  env.evidence.orphanStage = hit.stage;
  await gate.dispose(); env.gate = null;
  // 录制中重建 Offscreen：新文档 restore 链路清理残留暂存；Worker 存活时
  // 恢复为暂停态等准入（既有生产语义），刷新 popup 后 UI「继续」续录。
  await rebuildOffscreen(env);
  await until("M7 恢复链路清理残留暂存", async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    const v1 = rec.volumes.find((v) => v.ordinal === 1);
    return (await listStreamStages(env.popup)).length === 0 && v1.export.status === "saved" && !v1.export.streamStage ? true : null;
  }, 30000);
  await until("M7 重建后恢复为 paused", async () => (await liveView(env, env.taskId))?.status === "paused", 30000);
  await refreshFrom(env.popup, env.page);
  await env.card.locator('[data-live-status="paused"]').waitFor({ timeout: 10000 });
  await env.card.getByRole("button", { name: "继续", exact: true }).click({ timeout: 10000 });
  await until("M7 继续后恢复 recording", async () => (await liveView(env, env.taskId))?.status === "recording", 30000);
  await stopRecording(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"));
  env.evidence.downloads = await reconcileVolumes(env, rec);
}

/** M8：原生下载被取消（-v1）→ failed → UI 重试成功，不重复落盘。 */
async function runM8(env) {
  const cancel = await armNativeCancel(env, env.stem);
  env.nativeGate = cancel;
  const hits = await until("M8 原生取消命中", async () => {
    const list = await cancel.hits();
    return list.length ? list : null;
  }, 40000);
  const failed = await waitVolumeExport(env, 1, ["failed"], 30000);
  env.evidence.cancelHits = hits;
  env.evidence.beforeRetry = failed.export;
  await cancel.dispose(); env.nativeGate = null;
  const natives = await nativeDownloads(env.popup);
  assert.ok(natives.some((n) => n.id === hits[0].id && n.state === "interrupted"), "应存在被取消的原生下载记录");
  const retry = env.card.locator('[data-live-volume="1"] .hls-download-retry-save');
  await retry.waitFor({ timeout: 10000 });
  await retry.click();
  const saved = await waitVolumeExport(env, 1, ["saved"], 30000);
  env.evidence.afterRetry = saved.export;
  await stopRecording(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"));
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
  const after = await nativeDownloads(env.popup);
  assert.equal(after.filter((n) => n.state === "interrupted").length, 1, "取消记录应恰 1 条");
}

/** M9：终态 journal 暂停（defer oncomplete）→ saved 已提交但暂存未清理；释放后清理完成。 */
async function runM9(env) {
  const gate = await armLiveGate(env, { phase: "terminal-journal", action: "pause", ordinal: 1 });
  env.gate = gate;
  const hit = await until("M9 终态 journal 门闩命中", () => gate.hit(), 40000);
  // defer 只推迟业务回调，事务本身已提交：暂停点可观测边界是 saved+streamStage 且暂存仍在。
  const atGate = await waitVolumeExport(env, 1, ["saved"], 30000);
  assert.ok(atGate.export.streamStage, "暂停点 saved journal 应仍引用暂存");
  const stages = await listStreamStages(env.popup);
  assert.ok(stages.includes(hit.stage), "暂停点暂存文件应仍在");
  const natives = await nativeDownloads(env.popup);
  assert.ok(natives.some((n) => n.url === atGate.export.attemptUrl && n.state === "complete"), "暂停点原生下载应已完成");
  env.evidence.gateHit = hit;
  env.evidence.atGate = atGate.export;
  await gate.release();
  await until("M9 释放后暂存清理", async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    const v1 = rec.volumes.find((v) => v.ordinal === 1);
    return (await listStreamStages(env.popup)).length === 0 && v1.export.status === "saved" && !v1.export.streamStage ? true : null;
  }, 20000);
  const saved = await persistedLiveTask(env.popup, env.taskId);
  env.evidence.afterRelease = saved.volumes.find((v) => v.ordinal === 1).export;
  await gate.dispose(); env.gate = null;
  await stopRecording(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"));
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
}

/** M10：EXT-X-GAP 只计 gaps，不切卷；gap 分片照常下载落库。 */
async function runM10(env) {
  await waitStopped(env, 90000);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.equal(rec.volumes.length, 1, "gap 不得触发切卷");
  const vol = rec.volumes[0];
  assert.equal(vol.gaps, 1, "gap 计数应为 1");
  assert.equal(vol.sealReason, "stop");
  assert.equal(vol.export?.status, "saved");
  const seqs = vol.segmentKeys.map((k) => JSON.parse(k)[3]);
  assert.ok(seqs.includes(env.gapAt), "gap 分片应照常下载落库");
  env.evidence.volume = { ordinal: vol.ordinal, gaps: vol.gaps, segments: seqs.length, sealReason: vol.sealReason };
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
}

async function verifyReviewVolumes(env, rec) {
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
  assert.equal((await nativeDownloads(env.popup)).length, rec.volumes.length, "不得有额外原生下载派发");
}

// M11：以真实的高码率 TS 达到 UI 支持的最低字节阈值，不降低生产下限。
async function runM11(env) {
  await waitVolumeExport(env, 1, ["saved"], 40000);
  const active = await persistedLiveTask(env.popup, env.taskId);
  assert.equal(active.status, "recording");
  assert.equal(active.volumes[0].sealReason, "bytes");
  await waitStopped(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.equal(rec.volumeSettings.maxBytesMiB, 64);
  const threshold = 64 * 1024 * 1024;
  assert.deepEqual(rec.volumes.map((v) => v.sealReason), ["bytes", "stop"]);
  const [first, tail] = rec.volumes;
  const segment = (await liveSegmentsMeta(env.popup, env.taskId)).find((s) => s.identityKey === first.segmentKeys.at(-1));
  assert.ok(segment?.size > 0, "必须找到触发封卷的末片");
  assert.ok(first.bytes >= threshold && first.bytes - segment.size < threshold, "达到字节阈值的首片应结束本卷");
  assert.ok(first.duration < rec.volumeSettings.maxDurationMin * 60 && tail.bytes < threshold);
  env.evidence.threshold = { bytes: threshold, beforeLastSegment: first.bytes - segment.size, afterLastSegment: first.bytes, duration: first.duration };
  await verifyReviewVolumes(env, rec);
}

// M12：仅切换 EXT-X-MAP，不注入 discontinuity；按卷验证对应 init 的真实字节。
async function runM12(env) {
  await waitVolumeExport(env, 1, ["saved"], 40000);
  const active = await persistedLiveTask(env.popup, env.taskId);
  assert.equal(active.status, "recording");
  assert.equal(active.volumes[0].sealReason, "init");
  await waitStopped(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.deepEqual(rec.volumes.map((v) => v.sealReason), ["init", "stop"]);
  const [before, after] = rec.volumes;
  const sequence = (key) => JSON.parse(key)[3];
  assert.equal(sequence(before.segmentKeys.at(-1)), env.initAt - 1);
  assert.equal(sequence(after.segmentKeys[0]), env.initAt);
  const stored = await liveSegmentsMeta(env.popup, env.taskId);
  const natives = await nativeDownloads(env.popup);
  const bySeq = new Map(env.collector.snapshot().segments.map((s) => [s.mediaSequence, s]));
  env.evidence.inits = rec.volumes.map((vol, i) => {
    const name = i === 0 ? "init.mp4" : CHANGED_INIT;
    const init = stored.find((s) => s.index === vol.initIndex);
    const expectedUri = `${BASE}/${name}`;
    const { bytes, sha256 } = fingerprint([path.join(env.streamDir, name)]);
    const expectedFile = fingerprint([name, ...vol.segmentKeys.map((key) => bySeq.get(sequence(key)).uri)]
      .map((relative) => path.join(env.streamDir, relative)));
    const native = natives.find((n) => n.id === vol.export.chromeDownloadId);
    const output = downloadedFile(env, `${env.stem}-v${vol.ordinal}.mp4`);
    return {
      ordinal: vol.ordinal, sealReason: vol.sealReason, index: vol.initIndex,
      firstSequence: sequence(vol.segmentKeys[0]), lastSequence: sequence(vol.segmentKeys.at(-1)),
      expectedUri, expectedInitBytes: bytes, expectedInitSha256: sha256, storedUri: init?.uri, storedBytes: init?.size,
      requested: env.requestHits.some((hit) => hit.fullUri === expectedUri && hit.method === "GET"),
      nativeId: native?.id, nativeState: native?.state, expectedFile,
      actualFile: { bytes: fs.statSync(output).size, sha256: sha256File(output) },
    };
  });
  assert.notEqual(env.evidence.inits[0].expectedInitSha256, env.evidence.inits[1].expectedInitSha256);
  for (const init of env.evidence.inits) {
    assert.deepEqual(init.actualFile, init.expectedFile, `卷 ${init.ordinal} 的落盘字节必须含对应的初始化段`);
    assert.equal(init.storedUri, init.expectedUri);
    assert.equal(init.storedBytes, init.expectedInitBytes);
    assert.equal(init.requested, true);
  }
  assert.notEqual(before.initIndex, after.initIndex);
  await verifyReviewVolumes(env, rec);
}

// M14：同一 URI 的显式 A → 隐式 B → 显式 A；切回必须复用已落库的 A。
async function runM14(env) {
  const { switches: [secondAt, returnAt], first, second, resource } = env.rangedInit;
  const finalized = await waitForPlaylist(path.join(env.streamDir, "stream.m3u8"),
    (text) => parseM3u8Segments(text).hasEndList, 40000);
  const { segments } = parseM3u8Segments(finalized);
  assert.ok(segments.length > returnAt, "夹具必须覆盖两次 MAP 切换");
  await until("M14 完整录入夹具分片", async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    return rec?.segments >= segments.length ? rec : null;
  }, 40000);
  await waitVolumeExport(env, 1, ["saved"], 40000);
  await waitVolumeExport(env, 2, ["saved"], 40000);
  assert.equal((await persistedLiveTask(env.popup, env.taskId)).status, "recording");
  await stopRecording(env);

  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.deepEqual(rec.volumes.map((v) => v.sealReason), ["init", "init", "stop"]);
  const seqsByVolume = rec.volumes.map((v) => v.segmentKeys.map((key) => JSON.parse(key)[3]));
  const seqs = segments.map((s) => s.mediaSequence);
  assert.deepEqual(seqsByVolume, [seqs.slice(0, secondAt), seqs.slice(secondAt, returnAt), seqs.slice(returnAt)],
    "每个源分片应恰好落入对应 MAP 的卷，且不重不漏");

  const initUri = `${BASE}/${RANGED_INIT}`;
  const expectedRanges = [`bytes=0-${first.length - 1}`, `bytes=${first.length}-${resource.length - 1}`];
  env.evidence.initRequests = env.requestHits.filter(({ url }) => url === `/${RANGED_INIT}` || url === "/init.mp4");
  assert.deepEqual(env.evidence.initRequests.map(({ fullUri, method, range }) => ({ fullUri, method, range })),
    expectedRanges.map((range) => ({ fullUri: initUri, method: "GET", range })),
    "初始化资源总共只应收到两次 GET，各范围恰一次，切回 A 不得重取");
  const expectedInits = [first, second].map(hashBuffer);
  assert.notEqual(expectedInits[0].sha256, expectedInits[1].sha256);
  env.evidence.initResponses = env.rangedInit.responses;
  assert.deepEqual(env.evidence.initResponses, expectedInits.map((init, i) => ({
    range: expectedRanges[i], status: 206, ...init,
  })));

  const [a, b, aAgain] = rec.volumes.map((v) => v.initIndex);
  assert.ok(a && b && a !== b, "同 URI 的不同字节范围必须有不同 init 索引");
  assert.equal(aAgain, a, "末卷必须复用第一卷的 init 索引");
  const stored = (await liveSegmentsMeta(env.popup, env.taskId)).filter((s) => s.type === "init");
  assert.equal(stored.length, 2, "只应落库两份 init");
  env.evidence.inits = [a, b].map((index, i) => {
    const init = stored.find((s) => s.index === index);
    assert.equal(init?.uri, initUri);
    assert.equal(init.size, expectedInits[i].bytes);
    return { index, uri: init.uri, ...expectedInits[i] };
  });
  await verifyReviewVolumes(env, rec);
}

const MAP_REFRESH_ERROR = "EXT-X-MAP 的隐式 BYTERANGE 缺少前序同资源范围";

async function runMapRefresh(env) {
  const refresh = env.mapRefresh;
  const { first, second, responses: initResponses } = env.rangedInit;
  const initUri = `${BASE}/${RANGED_INIT}`;
  const ranges = [`bytes=0-${first.length - 1}`, `bytes=${first.length}-${first.length + second.length - 1}`];
  const expectedInits = [first, second].map(hashBuffer);
  const boundMs = 8000;
  const quietMs = Math.max(5000, refresh.targetDuration * 3000);
  const ui = env.card.locator(`[data-live-task="${env.taskId}"]`);
  const summarize = async () => {
    const task = await persistedLiveTask(env.popup, env.taskId);
    return {
      task: task && { status: task.status, recording: task.recording, error: task.error ?? null,
        stopReason: task.stopReason ?? null, segments: task.segments, retries: task.retries, volumes: task.volumes },
      popup: { url: env.popup.url(), status: await ui.getAttribute("data-live-status", { timeout: 2000 }),
        visible: await ui.isVisible(), text: await ui.innerText({ timeout: 2000 }) },
      stored: await liveSegmentsMeta(env.popup, env.taskId, true),
    };
  };
  const assertStored = (stored, entries, count) => {
    const inits = stored.filter((item) => item.type === "init");
    assert.deepEqual(inits.map(({ uri, size, sha256 }) => ({ uri, bytes: size, sha256 }))
      .sort((a, b) => a.bytes - b.bytes), expectedInits.slice(0, count).map((init) => ({ uri: initUri, ...init })));
    const media = stored.filter((item) => item.type !== "init");
    assert.deepEqual(media.map(({ uri, size, sha256 }) => ({ uri, bytes: size, sha256 })).sort((a, b) => a.uri.localeCompare(b.uri)),
      entries.map(({ uri, fullUri }) => ({ uri: fullUri, ...hashBuffer(fs.readFileSync(path.join(env.streamDir, uri))) })));
  };
  const assertMediaRequests = (phase, entries, range) => {
    const actual = env.requestHits.filter((hit) => hit.phase === phase && !["/stream.m3u8", "/e2e/v032f-test.html", "/favicon.ico"].includes(hit.url));
    const expected = [...(range ? [{ rawUrl: `/${RANGED_INIT}`, range, method: "GET" }] : []),
      ...entries.map(({ uri }) => ({ rawUrl: `/${uri}`, range: null, method: "GET" }))];
    const byUrl = (a, b) => a.rawUrl.localeCompare(b.rawUrl);
    assert.deepEqual(actual.map(({ rawUrl, range, method }) => ({ rawUrl, range, method })).sort(byUrl), expected.sort(byUrl));
  };
  const evidence = env.evidence.mapRefresh = {
    taskId: env.taskId, explicit: refresh.explicit, boundMs, quietMs, expectedInits, ranges,
    initial: refresh.initial, startup: refresh.startup, refresh: refresh.refresh, requests: env.requestHits,
    playlistResponses: refresh.responses, initResponses,
  };
  try {
    await until("显式 MAP 首窗口及滑动窗口的分片已落库", async () => {
      const task = await persistedLiveTask(env.popup, env.taskId);
      return task?.status === "recording" && task.segments === refresh.before.length;
    });
    const before = evidence.before = await summarize();
    assert.equal(before.task.status, "recording");
    assert.equal(before.popup.status, "recording");
    assert.equal(before.popup.visible, true);
    const withUris = (entries) => entries.map((entry) => ({ ...entry, fullUri: `${BASE}/${entry.uri}` }));
    assertStored(before.stored, withUris(refresh.before), 1);
    assertMediaRequests("startup", refresh.before, ranges[0]);
    assert.deepEqual(initResponses, [{ range: ranges[0], status: 206, ...expectedInits[0] }]);

    // 固定首窗口直至验证落库；仅此处推进窗口，随后持续提供同一刷新响应。
    const switchedAt = evidence.switchedAt = Date.now();
    refresh.phase = "refresh";
    const refreshed = hashBuffer(refresh.refresh);
    const response = evidence.firstRefresh = await until("服务器实际发出刷新清单", () => refresh.responses.find(
      ({ at, sha256, status }) => at >= switchedAt && sha256 === refreshed.sha256 && status === 200), boundMs);
    if (refresh.explicit) {
      await until("显式刷新仍录制并写入新分片", async () => {
        const task = await persistedLiveTask(env.popup, env.taskId);
        return task?.status === "recording" && task.segments === refresh.before.length + refresh.after.length;
      }, boundMs);
      await until("显式刷新分片数显示在弹窗", async () => Number(await ui.getAttribute("data-live-segments")) === refresh.before.length + refresh.after.length, boundMs);
      const after = evidence.after = await summarize();
      assert.equal(after.popup.status, "recording");
      assert.equal(after.popup.visible, true);
      assert.equal(after.task.error, null);
      assertStored(after.stored, withUris([...refresh.before, ...refresh.after]), 2);
      assertMediaRequests("refresh", refresh.after, ranges[1]);
      assert.deepEqual(initResponses, expectedInits.map((init, i) => ({ range: ranges[i], status: 206, ...init })));
      await stopRecording(env);
    } else {
      // 即使未停止（或弹窗未显示原因），也保留整个观察窗内的请求和最终状态。
      const terminal = await until("刷新后任务与可见弹窗离开录制", async () => {
        const task = await persistedLiveTask(env.popup, env.taskId);
        const status = await ui.getAttribute("data-live-status", { timeout: 2000 });
        return ["failed", "stopped"].includes(task?.status) && status === task.status && await ui.isVisible();
      }, boundMs).catch((error) => { evidence.terminalWaitError = String(error); });
      const observedAt = Date.now();
      const after = evidence.after = await summarize();
      evidence.exitMs = terminal ? observedAt - response.at : null;
      const count = env.requestHits.length;
      const quietStartedAt = Date.now();
      await delay(quietMs); // 观察窗必须跨越多个正常刷新周期。
      evidence.quiet = { startedAt: quietStartedAt, elapsedMs: Date.now() - quietStartedAt, hits: env.requestHits.slice(count) };
      evidence.final = await summarize();
      await env.popup.screenshot({ path: evidence.screenshot = path.join(REPORT_ROOT, `live-volume-popup-${env.id}-${channel}-${runId}.png`) });
      assert.ok(terminal && evidence.exitMs <= boundMs, `刷新后须在 ${boundMs}ms 内退出录制；证据：${JSON.stringify(evidence.terminalWaitError ?? evidence.exitMs)}`);
      assert.equal(after.task.recording.phase, "failed");
      assert.equal(after.task.error, MAP_REFRESH_ERROR);
      assert.equal(after.task.retries, before.task.retries, "确定性的偏移解析错误不得计入重试");
      const reason = ui.getByText(`录制失败：${MAP_REFRESH_ERROR}`, { exact: true });
      assert.equal(await reason.isVisible(), true, "实际弹窗应显示准确且可见的 MAP 失败原因");
      evidence.visibleReason = await reason.innerText();
      assert.deepEqual(evidence.final.stored, before.stored);
      assert.equal(evidence.final.task.status, after.task.status);
      assert.equal(evidence.final.task.segments, before.task.segments);
      assertMediaRequests("refresh", [], null);
      assert.deepEqual(initResponses, [{ range: ranges[0], status: 206, ...expectedInits[0] }]);
      assert.equal(env.requestHits.filter(({ phase, url }) => phase === "refresh" && url === "/stream.m3u8").length, 1);
      assert.deepEqual(evidence.quiet.hits, [], "退出后不得继续请求夹具");
    }
  } finally {
    evidence.last = await summarize().catch((error) => ({ readError: String(error) }));
  }
}

// M13：相邻两卷分别在派发前、派发后中断 journal，独立重试/确认。
async function runM13(env) {
  const journalFaults = [{ phase: "staging-journal", ordinal: 1 }, { phase: "terminal-journal", ordinal: 2 }];
  const gate = env.gate = await armLiveGate(env, { action: "abort-idb", journalFaults });
  const failed = await waitVolumeExport(env, 1, ["failed"], 40000);
  const unknown = await waitVolumeExport(env, 2, ["unknown"], 40000);
  const hits = await gate.hits();
  env.evidence.beforeRecovery = { hits, first: failed.export, second: unknown.export };
  assert.deepEqual(hits.map(({ ordinal, phase }) => ({ ordinal, phase })), journalFaults);
  assert.ok(!failed.export.attemptUrl && unknown.export.attemptUrl === hits[1].url);
  const before = await nativeDownloads(env.popup);
  assert.equal(before.length, 1, "卷 1 未派发；卷 2 应已派发一次");
  assert.equal(before[0].state, "complete");
  assert.equal(before[0].url, unknown.export.attemptUrl);
  assert.equal(path.basename(before[0].filename), `${env.stem}-v2.ts`);
  await gate.dispose(); env.gate = null;
  await env.card.getByRole("button", { name: "重试保存卷 1", exact: true }).click();
  const retried = await waitVolumeExport(env, 1, ["saved"]);
  const stillUnknown = await persistedLiveTask(env.popup, env.taskId);
  assert.equal(stillUnknown.status, "recording");
  assert.deepEqual(stillUnknown.volumes[1].export, unknown.export, "重试卷 1 不改变卷 2 的回执");
  const afterRetry = await nativeDownloads(env.popup);
  assert.deepEqual(afterRetry.map((n) => n.id).sort(), [before[0].id, retried.export.chromeDownloadId].sort());
  await env.card.getByRole("button", { name: "确认卷 2 保存结果", exact: true }).click();
  const confirmed = await waitVolumeExport(env, 2, ["saved"]);
  assert.equal(confirmed.export.chromeDownloadId, before[0].id);
  assert.deepEqual(await nativeDownloads(env.popup), afterRetry, "确认卷 2 不得再次派发");
  env.evidence.recovery = { originalDownloadId: before[0].id, retried: retried.export, confirmed: confirmed.export };
  await stopRecording(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.deepEqual(rec.volumes.map((vol) => vol.sealReason), ["discontinuity", "discontinuity", "stop"]);
  assert.equal(rec.volumes[0].export.chromeDownloadId, retried.export.chromeDownloadId);
  assert.equal(rec.volumes[1].export.chromeDownloadId, before[0].id);
  await verifyReviewVolumes(env, rec);
}

// ---------- 长录场景 ----------
async function runLong(env) {
  await waitStopped(env, (env.duration + 90) * 1000);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.equal(rec.status, "stopped");
  const volumes = rec.volumes ?? [];
  assert.ok(volumes.length >= 4, `长录应 ≥4 卷，实际 ${volumes.length}`);
  const durationSeals = volumes.filter((v) => v.sealReason === "duration");
  assert.ok(durationSeals.length >= 3, "应 ≥3 次 duration 封卷");
  assert.equal(volumes[volumes.length - 1].sealReason, "stop", "末卷应为 stop 封卷");
  assert.ok(volumes.every((v) => v.export?.status === "saved"), "长录各卷应自动保存成功");
  const samples = await env.sampler.stop();
  assert.deepEqual(samples.violations, [], "已封卷的 bytes/分片数在录制期间不得变化");
  assert.ok(samples.count >= 60, "每秒采样应覆盖录制过程");
  // 内存采样：采样率 ≥95% + Offscreen Heap 前后半程有界性（阈值随证据写入报告）。
  const memory = await env.memorySampler.stop();
  env.evidence.memory = memory;
  assert.ok(memory.processRate >= 0.95, `浏览器进程内存采样率 ${(memory.processRate * 100).toFixed(1)}% 低于 95%`);
  assert.ok(memory.heapRate >= 0.95, `Offscreen Heap 采样率 ${(memory.heapRate * 100).toFixed(1)}% 低于 95%`);
  assert.ok(memory.heapBoundedness.firstHalfSamples >= 1 && memory.heapBoundedness.secondHalfSamples >= 1,
    "Heap 前后半程都应有样本");
  assert.ok(memory.heapBoundedness.secondHalfHeapPeakBytes <= memory.heapBoundedness.heapBoundBytes,
    `Offscreen Heap 后半程峰值 ${memory.heapBoundedness.secondHalfHeapPeakBytes}B 超界 ${memory.heapBoundedness.heapBoundBytes}B（${memory.heapBoundedness.rule}）`);
  env.evidence.volumes = volumes.map((v) => ({ ordinal: v.ordinal, sealReason: v.sealReason, segments: v.segmentKeys.length, bytes: v.bytes, duration: v.duration }));
  env.evidence.samples = { count: samples.count, file: samples.file };
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  await env.popup.screenshot({ path: path.join(ARTIFACTS, `v05-live-volume-${env.id}-${channel}-${runId}.png`), fullPage: true });
}

// ---------- 兼容场景 C1..C4 ----------
/** C1/C3 共用：enabled=false → 单文件流式保存，无 volumes。 */
async function compatSingleFileFlow(env) {
  await until("兼容场景录制分片 ≥6", async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    return rec.segments >= 6 ? rec : null;
  }, 40000);
  await stopRecording(env);
  let rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(!rec.volumes?.length, `关闭分卷不得产生 volumes：settings=${JSON.stringify(rec.volumeSettings)}`);
  assert.equal(rec.volumeSettings?.enabled, false, "录制启动应快照 enabled=false");
  assert.equal(await env.card.locator("[data-live-volume]").count(), 0, "UI 不得渲染卷节点");
  // 单文件保存走卡片「保存」按钮：合并完成后自动导出落盘。
  await env.card.locator(".hls-download-merge").click();
  rec = await until("单文件合并并保存", async () => {
    const r = await persistedLiveTask(env.popup, env.taskId);
    return r?.merge?.status === "merged" && r?.export?.status === "saved" ? r : null;
  }, 60000);
  const natives = await nativeDownloads(env.popup);
  const completed = natives.filter((n) => n.state === "complete");
  assert.equal(completed.length, 1, "单文件应恰 1 次原生下载");
  const native = completed[0];
  const expectedName = `${env.stem}.ts`;
  assert.equal(path.basename(native.filename), expectedName);
  assert.equal(rec.export.attemptUrl, native.url);
  const snapshot = env.collector.snapshot();
  // 单文件只含扩展实际下载的分片；采集器里录制启动前的分片不参与对账。
  const byUri = new Map(snapshot.segments.map((s) => [s.fullUri, s]));
  const downloaded = uniqueMediaSegmentHits(env.requestHits)
    .map((hit) => byUri.get(hit.fullUri))
    .filter(Boolean)
    .sort((a, b) => a.mediaSequence - b.mediaSequence);
  const expected = fingerprint(downloaded.map((s) => path.join(env.streamDir, s.uri)));
  assert.equal(rec.export.bytes, expected.bytes);
  assert.equal(native.totalBytes, expected.bytes);
  const file = downloadedFile(env, expectedName);
  assert.equal(fs.statSync(file).size, expected.bytes);
  assert.equal(sha256File(file), expected.sha256);
  assert.deepEqual(await listStreamStages(env.popup), [], "单文件保存后不得残留暂存");
  env.evidence.singleFile = { name: expectedName, bytes: expected.bytes, sha256: expected.sha256 };
  return rec;
}

async function runC1(env) {
  await compatSingleFileFlow(env);
}

/** C2：音视频双轨（master + EXT-X-MEDIA）→ 不自动分卷，双轨照常录制。 */
async function runC2(env) {
  await until("C2 双轨分片增长", async () => {
    const rec = await persistedLiveTask(env.popup, env.taskId);
    return rec.segments >= 4 && rec.audioSegments >= 4 ? rec : null;
  }, 40000);
  await stopRecording(env);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.equal(rec.hasAudio, true, "双轨任务应标记 hasAudio");
  assert.ok(rec.audioSegments > 0, "音频分片应落库");
  assert.ok(!rec.volumes?.length, "独立音轨任务不得自动分卷");
  assert.equal(await env.card.locator("[data-live-volume]").count(), 0);
  env.evidence.dualTrack = { segments: rec.segments, audioSegments: rec.audioSegments, hasAudio: rec.hasAudio };
}

/** C3：旧格式（无 volumes 字段）任务同 profile 重启后仍可见、saved、文件 intact。 */
async function runC3(env) {
  const before = await compatSingleFileFlow(env);
  const file = downloadedFile(env, `${env.stem}.ts`);
  const shaBefore = sha256File(file);
  await env.context.close();
  const launched = await launchBrowser(env.profileDir, env.downloadsDir);
  env.context = launched.context;
  env.popup = await openPopup(env.context, launched.extensionId);
  await setDownloadBehavior(env.context, env.popup, env.downloadsDir);
  const tasks = await env.popup.evaluate(async () =>
    (await chrome.runtime.sendMessage({ type: "GET_ALL_UNIFIED_TASKS" }))?.tasks ?? []);
  const item = tasks.find((t) => t.task?.id === env.taskId);
  assert.ok(item, "重启后全局列表应仍可见旧格式任务");
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(rec, "重启后 IDB 任务应可读");
  assert.ok(!rec.volumes, "旧任务不得凭空出现 volumes 字段");
  assert.equal(rec.export?.status, "saved", "重启后导出状态应保持 saved");
  assert.equal(rec.export?.bytes, before.export.bytes);
  assert.ok(fs.existsSync(file), "重启不得影响已落盘文件");
  assert.equal(sha256File(file), shaBefore);
  env.evidence.afterRestart = { status: rec.status, export: rec.export?.status, bytes: rec.export?.bytes };
}

/** C4：分卷任务的任务级 merge / 保存被守卫拒绝。 */
async function runC4(env) {
  await waitVolumeExport(env, 1, ["saved"], 40000);
  await stopRecording(env);
  // 停止会封末卷并自动保存；任务级 IO 锁须等全部卷落盘后再探测守卫。
  await until("C4 全部卷自动保存完成", async () => {
    const r = await persistedLiveTask(env.popup, env.taskId);
    return r?.status === "stopped" && r.volumes?.length >= 2 && r.volumes.every((v) => v.export?.status === "saved");
  }, 60000);
  const merge = await send(env.popup, { type: "MERGE_LIVE_RECORDING", taskId: env.taskId, outputFormat: "mp4" });
  assert.equal(merge?.ok, false, "分卷任务任务级 merge 应被拒绝");
  assert.ok(String(merge?.error ?? "").includes("已分卷任务请逐卷保存"), `守卫文案不符：${JSON.stringify(merge)}`);
  const save = await send(env.popup, { type: "SAVE_LIVE_ORIGINAL_TS", taskId: env.taskId });
  assert.equal(save?.ok, false, "分卷任务任务级保存应被拒绝");
  assert.ok(String(save?.error ?? "").includes("已分卷任务请逐卷保存"), `守卫文案不符：${JSON.stringify(save)}`);
  const rec = await persistedLiveTask(env.popup, env.taskId);
  assert.ok(rec.volumes.length >= 2);
  assert.ok(rec.volumes.every((v) => v.export?.status === "saved"), "守卫拒绝不得破坏已保存卷");
  env.evidence.guard = { merge: merge.error, save: save.error };
  env.evidence.downloads = await reconcileVolumes(env, rec, { strictUnion: true });
}

// ---------- 场景表与主流程 ----------
const MATRIX_SETTINGS = { enabled: true, maxBytesMiB: 2048, maxDurationMin: 30 };
const SCENARIOS = [
  { id: "long-ts", group: "long", segmentType: "mpegts", duration: 190, keyframeSec: 2, immutability: true, timeout: 480000, settings: { enabled: true, maxBytesMiB: 2048, maxDurationMin: 1 }, run: runLong },
  { id: "long-fmp4", group: "long", segmentType: "fmp4", duration: 190, keyframeSec: 2, immutability: true, timeout: 480000, settings: { enabled: true, maxBytesMiB: 2048, maxDurationMin: 1 }, run: runLong },
  { id: "M1", group: "matrix", segmentType: "mpegts", duration: 30, cuts: [8], settings: MATRIX_SETTINGS, run: runM1 },
  { id: "M2", group: "matrix", segmentType: "mpegts", duration: 30, cuts: [8], settings: MATRIX_SETTINGS, run: runM2 },
  { id: "M3", group: "matrix", segmentType: "mpegts", duration: 22, cuts: [8, 16], settings: MATRIX_SETTINGS, run: runM3 },
  { id: "M4", group: "matrix", segmentType: "mpegts", duration: 30, cuts: [8], settings: MATRIX_SETTINGS, run: runM4 },
  { id: "M5", group: "matrix", segmentType: "mpegts", duration: 40, cuts: [8], settings: MATRIX_SETTINGS, run: runM5 },
  { id: "M6", group: "matrix", segmentType: "mpegts", duration: 60, cuts: [8], timeout: 300000, settings: MATRIX_SETTINGS, run: runM6 },
  { id: "M7", group: "matrix", segmentType: "mpegts", duration: 40, cuts: [8], settings: MATRIX_SETTINGS, run: runM7 },
  { id: "M8", group: "matrix", segmentType: "mpegts", duration: 30, cuts: [8], settings: MATRIX_SETTINGS, run: runM8 },
  { id: "M9", group: "matrix", segmentType: "mpegts", duration: 30, cuts: [8], settings: MATRIX_SETTINGS, run: runM9 },
  { id: "M10", group: "matrix", segmentType: "mpegts", duration: 18, gapAt: 10, settings: MATRIX_SETTINGS, run: runM10 },
  { id: "M11", group: "matrix", segmentType: "mpegts", duration: 27, highBitrate: true, settings: { enabled: true, maxBytesMiB: 64, maxDurationMin: 1 }, run: runM11 },
  { id: "M12", group: "matrix", segmentType: "fmp4", duration: 22, initAt: 10, settings: MATRIX_SETTINGS, run: runM12 },
  { id: "M13", group: "matrix", segmentType: "mpegts", duration: 30, cuts: [8, 16], settings: MATRIX_SETTINGS, run: runM13 },
  { id: "M14", group: "matrix", segmentType: "fmp4", duration: 22, mapRangeSwitches: [6, 12], settings: MATRIX_SETTINGS, run: runM14 },
  { id: "P0-implicit", group: "p0", segmentType: "fmp4", duration: 5, mapRefresh: "implicit", settings: MATRIX_SETTINGS, run: runMapRefresh },
  { id: "P0-explicit", group: "p0", segmentType: "fmp4", duration: 5, mapRefresh: "explicit", settings: MATRIX_SETTINGS, run: runMapRefresh },
  { id: "C0", group: "compat", segmentType: "mpegts", duration: 14, run: runC1 },
  { id: "C1", group: "compat", segmentType: "mpegts", duration: 14, settings: { enabled: false, maxBytesMiB: 2048, maxDurationMin: 30 }, run: runC1 },
  { id: "C2", group: "compat", segmentType: "mpegts", duration: 14, dualTrack: true, settings: MATRIX_SETTINGS, run: runC2 },
  { id: "C3", group: "compat", segmentType: "mpegts", duration: 14, timeout: 300000, settings: { enabled: false, maxBytesMiB: 2048, maxDurationMin: 30 }, run: runC3 },
  { id: "C4", group: "compat", segmentType: "mpegts", duration: 30, cuts: [8], settings: MATRIX_SETTINGS, run: runC4 },
];

async function withTimeout(promise, timeout, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`超时：${label}`)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

async function runScenario(sc) {
  const env = {
    id: sc.id, segmentType: sc.segmentType, duration: sc.duration,
    stem: `v05vol-${sc.id.toLowerCase()}`, gapAt: sc.gapAt ?? null, initAt: sc.initAt, evidence: {},
  };
  const report = { scenario: sc.id, channel, runId, distVersion, port: PORT, startedAt: new Date().toISOString(), ok: false };
  const tempDirs = [];
  let ffmpeg = null;
  let server = null;
  let collector = null;
  try {
    await withTimeout((async () => {
      env.streamDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-live-vol-stream-"));
      env.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-live-vol-profile-"));
      env.downloadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-live-vol-downloads-"));
      tempDirs.push(env.streamDir, env.profileDir, env.downloadsDir);
      const args = buildVolumeArgs({ segmentType: sc.segmentType, durationSec: sc.duration, keyframeSec: sc.keyframeSec ?? 1, dualTrack: sc.dualTrack, highBitrate: sc.highBitrate, keepPlaylist: Boolean(sc.mapRangeSwitches || sc.mapRefresh) });
      ffmpeg = spawnFfmpeg(env.streamDir, args);
      const playlistRel = sc.dualTrack ? "0/index.m3u8" : "stream.m3u8";
      await waitForPlaylist(path.join(env.streamDir, playlistRel), (t) => parseM3u8Segments(t).segments.length > 0, 30000);
      if (sc.initAt != null) {
        // 添加合法 free box，使第二个 init 的字节不同且仍兼容同一批媒体片段。
        const init = fs.readFileSync(path.join(env.streamDir, "init.mp4"));
        fs.writeFileSync(path.join(env.streamDir, CHANGED_INIT), Buffer.concat([init, Buffer.from("0000000866726565", "hex")]));
      }
      if (sc.mapRangeSwitches) {
        // 非滑动清单让每个含隐式 MAP 的快照都保有前序显式 MAP。
        env.rangedInit = makeRangedInit(env.streamDir, sc.mapRangeSwitches);
      }
      if (sc.mapRefresh) {
        const text = await waitForPlaylist(path.join(env.streamDir, playlistRel),
          (value) => parseM3u8Segments(value).hasEndList, 30000);
        env.rangedInit = makeRangedInit(env.streamDir);
        env.mapRefresh = makeMapRefresh(text, env.rangedInit, sc.mapRefresh === "explicit");
      }
      collector = startPlaylistCollector(path.join(env.streamDir, playlistRel), {
        baseUrl: `${BASE}/${playlistRel}`,
        streamDir: path.join(env.streamDir, sc.dualTrack ? "0" : ""),
      });
      env.collector = collector;
      env.requestHits = [];
      server = await startScenarioServer({ streamDir: env.streamDir, dualTrack: sc.dualTrack, cuts: sc.cuts ?? [], gapAt: sc.gapAt ?? null, initAt: sc.initAt, rangedInit: env.rangedInit, mapRefresh: env.mapRefresh, collector, requestHits: env.requestHits });
      const launched = await launchBrowser(env.profileDir, env.downloadsDir);
      env.context = launched.context;
      env.popup = await openPopup(env.context, launched.extensionId);
      await setDownloadBehavior(env.context, env.popup, env.downloadsDir);
      env.page = await env.context.newPage();
      await env.page.goto(`${BASE}/e2e/v032f-test.html`, { waitUntil: "load" });
      if (sc.settings) {
        await setVolumeSettings(env, sc.settings);
      } else {
        const settingsPanel = env.popup.locator("[data-live-volume-settings]");
        await settingsPanel.locator("summary").click();
        const enabled = settingsPanel.getByRole("checkbox", { name: "启用直播自动分卷" });
        await enabled.waitFor({ state: "visible" });
        assert.equal(await enabled.isChecked(), false, "全新配置默认不勾选分卷");
        assert.match(await settingsPanel.innerText(), /仅支持无独立音轨/);
      }
      env.card = await startRecording(env);
      env.taskId = await until("直播任务 id", () => getLiveTaskId(env.popup), 20000);
      env.immutability = Boolean(sc.immutability);
      env.sampler = startSampler(env);
      if (sc.group === "long") env.memorySampler = await startMemorySampler(env);
      await sc.run(env);
      report.ok = true;
      check(`${sc.id}/scenario`, `场景 ${sc.id}`, true, JSON.stringify(env.evidence).slice(0, 4000));
    })(), sc.timeout ?? 180000, `场景 ${sc.id}`);
  } catch (error) {
    if (sc.mapRefresh && !env.evidence.mapRefresh && env.mapRefresh) {
      env.evidence.startupFailure = { initial: env.mapRefresh.initial, startup: env.mapRefresh.startup,
        requests: env.requestHits, playlistResponses: env.mapRefresh.responses, initResponses: env.rangedInit.responses };
      if (env.popup) {
        env.evidence.startupFailure.popup = await env.popup.locator("body").innerText({ timeout: 2000 }).catch(String);
      }
    }
    report.error = String(error?.stack ?? error);
    check(`${sc.id}/scenario`, `场景 ${sc.id}`, false, String(error?.message ?? error));
  } finally {
    try {
      if (env.sampler) {
        const s = await env.sampler.stop();
        report.samples = { file: s.file, count: s.count, violations: s.violations };
      }
    } catch { /* 采样收尾失败不影响清理 */ }
    try {
      if (env.memorySampler) {
        const m = await env.memorySampler.stop();
        env.evidence.memory ??= m;
      }
    } catch { /* 内存采样收尾失败不影响清理 */ }
    try { if (env.gate) await env.gate.dispose(); } catch { /* ignore */ }
    try { if (env.nativeGate) await env.nativeGate.dispose(); } catch { /* ignore */ }
    try { collector?.stop(); } catch { /* ignore */ }
    report.evidence = env.evidence;
    report.finishedAt = new Date().toISOString();
    report.ffmpegLog = sc.mapRefresh ? ffmpeg?.getLog?.() ?? "" : ffmpeg?.getLog?.().slice(-4000) ?? "";
    await cleanupLiveResources({ ffmpeg: ffmpeg?.child, server, context: env.context, tempDirs });
    const reportPath = path.join(REPORT_ROOT, `live-volume-${sc.id}-${channel}-${runId}.json`);
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ scenario: sc.id, ok: report.ok, report: reportPath }));
  }
}

const groups = [];
if (wantAll || wantLong) groups.push("long");
if (wantAll || wantMatrix) groups.push("matrix");
if (wantAll || wantCompat) groups.push("compat");
if (wantAll || wantP0) groups.push("p0");
const selectedScenarios = SCENARIOS.filter((sc) => groups.includes(sc.group) && (!ONLY.length || ONLY.includes(sc.id)));
assert.ok(selectedScenarios.length, "没有匹配的场景（检查 --long/--matrix/--compat/--p0 与 VD_LIVE_ONLY）");
console.log(JSON.stringify({ runId, channel, distVersion, port: PORT, scenarios: selectedScenarios.map((s) => s.id) }));
for (const sc of selectedScenarios) await runScenario(sc);
const failures = finish(path.join(REPORT_ROOT, `live-volume-summary-${channel}-${runId}.json`));
process.exit(failures);