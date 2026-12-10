#!/usr/bin/env node
/**
 * V0.5.0 阶段 1：HLS fMP4 单轨流式保存真实浏览器验收（独立脚本，不改
 * v033f2 的 TS 流式路径）。
 *
 * 用法：
 *   E2E_CHANNEL=chrome|msedge node e2e/v05-fmp4-stream.mjs --matrix
 *   E2E_CHANNEL=chrome|msedge node e2e/v05-fmp4-stream.mjs --capacity <100|512|2048|5120>
 *
 * 矩阵（--matrix）：
 *   - 3 个功能用例：真实 UI「保存原格式」、原生回执丢失对账、暂存中断恢复；
 *   - 23 个故障用例：沿用 V0.4.0 17 相位框架，覆盖各阶段取消、IDB 失败、
 *     配额不足、原生下载中断、Offscreen 重建、Worker 重启、浏览器重启、
 *     回执丢失与清理失败。
 *   故障注入只推迟/中断指定边界，任务、IDB、OPFS 与 downloads 均为真实链路；
 *   流式保存通过生产消息 STREAM_ORIGINAL_TS（format=fmp4）触发，
 *   与真实 UI「保存原格式」走同一 mergeTask 路由。
 *
 * 容量（--capacity）：
 *   100/512/2048/5120 MiB × Chrome/Edge，输入=init+分片，输出 SHA 与夹具
 *   独立预测一致，FFmpeg 完整解码 frames>0，原生下载恰 1 次，每个源分片
 *   恰请求 1 次，暂存生命周期齐全且无孤立暂存；内存采样硬判据不通过即失败。
 *
 * 夹具：先运行 e2e/v05-fmp4-fixtures.mjs；数据根 VD_FMP4_BASELINE_ROOT，
 * 报告根 VD_FMP4_REPORT_ROOT（默认 <数据根>/runs）。FFmpeg 通过
 * FFMPEG/FFPROBE 环境变量或 PATH 提供（容量档必需）。
 * 报告/采样文件唯一命名，不覆盖历史；任何用例失败退出码非 0。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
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
assert.equal(distVersion, "0.4.0", "阶段 1 期间版本必须保持 0.4.0");

const selected = (process.env.E2E_CHANNEL || "chromium").toLowerCase();
assert.ok(["chromium", "chrome", "msedge", "edge"].includes(selected), `不支持的 E2E_CHANNEL=${selected}`);
const channel = selected === "chrome" ? "chrome" : selected === "chromium" ? "chromium" : "msedge";

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i < 0 ? null : process.argv[i + 1];
}
const capacityArg = process.argv.indexOf("--capacity");
const capacityMiB = capacityArg < 0 ? null : Number(process.argv[capacityArg + 1]);
const matrixOnly = process.argv.includes("--matrix");
assert.ok(matrixOnly || capacityMiB !== null, "请指定 --matrix 或 --capacity <MiB>");
assert.ok(!(matrixOnly && capacityMiB !== null), "--matrix 与 --capacity 不能同时使用");
if (capacityMiB !== null) {
  assert.ok([100, 512, 2048, 5120].includes(capacityMiB), "容量须为 100/512/2048/5120 MiB");
  assert.ok(["chrome", "msedge"].includes(channel), "容量专跑需要 Chrome 或 Edge");
  assert.ok(process.env.FFMPEG, "容量专跑需要 FFMPEG");
}

const MiB = 1048576;
const DATA_ROOT = process.env.VD_FMP4_BASELINE_ROOT || path.join(ROOT, ".git", "v05-fmp4-baseline");
const FIX = path.join(DATA_ROOT, "fixture");
const REPORT_ROOT = process.env.VD_FMP4_REPORT_ROOT || path.join(DATA_ROOT, "runs");
fs.mkdirSync(REPORT_ROOT, { recursive: true });
const manifestFile = path.join(FIX, "manifest.json");
assert.ok(fs.existsSync(manifestFile), `缺少夹具清单，请先运行 e2e/v05-fmp4-fixtures.mjs：${manifestFile}`);
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const FFPROBE = process.env.FFPROBE || "ffprobe";
const heavyTimeout = capacityMiB !== null ? 1200000 : 300000;

if (capacityMiB !== null) {
  const { bavail, bsize } = fs.statfsSync(DATA_ROOT, { bigint: true });
  const free = bavail * bsize;
  const required = BigInt(4 * capacityMiB + 2048) * BigInt(MiB);
  console.log(JSON.stringify({ capacityMiB, channel, freeBytes: String(free), requiredBytes: String(required) }));
  assert.ok(free >= required, "容量目录磁盘余量不足（源缓存、OPFS、下载和临时写入）");
}

const PORT = Number(process.env.VD_E2E_PORT || 8098);
const BASE = `http://localhost:${PORT}`;
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
const userDataDir = fs.mkdtempSync(path.join(REPORT_ROOT, `vd-v05s-profile-${channel}-`));
const downloadsPath = fs.mkdtempSync(path.join(REPORT_ROOT, `vd-v05s-downloads-${channel}-`));
const { check, finish } = createChecker();

// ---------- 通用工具 ----------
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

function fingerprint(files) {
  const hash = createHash("sha256");
  let bytes = 0;
  for (const file of files) {
    const data = fs.readFileSync(file);
    bytes += data.length;
    hash.update(data);
  }
  return { bytes, sha256: hash.digest("hex") };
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

async function streamDiskSnapshot() {
  const files = {};
  for (const name of listFiles(downloadsPath)) {
    const file = path.join(downloadsPath, name);
    files[name] = { bytes: fs.statSync(file).size, sha256: sha256File(file) };
  }
  return files;
}

function verifyNewFile(before, after, record, expected) {
  const name = path.relative(downloadsPath, record.filename);
  assert.ok(name && !name.startsWith("..") && !path.isAbsolute(name),
    `原生下载路径不在隔离目录：${record.filename}（预期 ${downloadsPath}）`);
  assert.ok(!Object.hasOwn(before, name), `不得覆盖已有文件：${name}`);
  assert.deepEqual(Object.keys(after), [...Object.keys(before), name].sort());
  assert.equal(after[name].bytes, expected.bytes, "落盘字节数应与输入一致");
  assert.equal(after[name].sha256, expected.sha256, "落盘 SHA-256 应与输入一致");
  assert.equal(record.totalBytes, expected.bytes);
  return { name, ...after[name] };
}

function probe(file, countFrames = true) {
  return JSON.parse(execFileSync(FFPROBE, [
    "-v", "error", ...(countFrames ? ["-count_frames"] : []), "-show_streams", "-show_format", "-of", "json", file,
  ], { encoding: "utf8", maxBuffer: 64 * MiB, timeout: 1800000 }));
}

/** 档位声明时长（分片数 × 10s）与实际媒体时长的允许漂移（同夹具生成器）。 */
function durationTolerance(segments) {
  return 0.005 * segments + 0.1;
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

async function getTaskId(popup, frag) {
  const tasks = await popup.evaluate(async () => {
    const res = await chrome.runtime.sendMessage({ type: "GET_ALL_UNIFIED_TASKS" });
    return res?.tasks ?? [];
  });
  return tasks.find((item) => (item.task?.sourceUrl ?? "").includes(frag))?.task?.id;
}

function persistedTask(popup, taskId) {
  return popup.evaluate((id) => new Promise((resolve, reject) => {
    const open = indexedDB.open("video-downloader-hls");
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.transaction.abort();
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("tasks", "readonly");
      const read = tx.objectStore("tasks").get(id);
      tx.oncomplete = () => { db.close(); resolve(read.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), taskId);
}

/** 按类型归并 IDB 源分片：恰 1 个 init + 顺序 media（只取大小，避免大档读入内存）。 */
async function storedSegments(popup, taskId) {
  const parts = await popup.evaluate((id) => new Promise((resolve, reject) => {
    const open = indexedDB.open("video-downloader-hls");
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.transaction.abort();
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("segments", "readonly");
      const read = tx.objectStore("segments").index("taskId").getAll(id);
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.oncomplete = () => {
        db.close();
        resolve(read.result.map(({ type, index, blob }) => ({ type, index, size: blob.size })));
      };
    };
  }), taskId);
  const init = parts.filter((part) => part.type === "init").sort((a, b) => Number(a.index) - Number(b.index));
  const media = parts.filter((part) => part.type === "media").sort((a, b) => Number(a.index) - Number(b.index));
  const other = parts.filter((part) => part.type !== "init" && part.type !== "media");
  return { init, media, other, all: parts };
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
      async evaluate(expression) {
        const reply = await this.command("Runtime.evaluate", {
          expression, awaitPromise: true, returnByValue: true,
        });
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

// ---------- fMP4 故障门闩（仅暂存名后缀与容器校验不同） ----------
async function armStreamMatrixGate(context, popup, documentUrl, config) {
  const target = await attachOffscreen(context, popup, documentUrl);
  try {
    await target.evaluate(`(${(({ taskId, phase, action, sizes, store }) => {
      const gate = globalThis.__vdStreamMatrix = { sent: [], revoked: [], aborts: 0 };
      const undo = [];
      let resume;
      const stageName = (name) => /^[a-f0-9-]{36}\.mp4$/i.test(name);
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

/** 生产写块大小集合：init/每个媒体分片按 4 MiB 切片后的去重长度。 */
function chunkSizes(sizes) {
  const set = new Set();
  for (const size of sizes) {
    for (let offset = 0; offset < size; offset += 4 * MiB) set.add(Math.min(4 * MiB, size - offset));
  }
  return [...set].sort((a, b) => a - b);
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

// ---------- 夹具中的单轨 fMP4 矩阵素材 ----------
const hlsDir = path.join(FIX, "hls");
const indexLines = fs.readFileSync(path.join(hlsDir, "index.m3u8"), "utf8").split(/\r?\n/);
const hlsHeader = [];
const hlsPairs = [];
for (let i = 0; i < indexLines.length; i++) {
  const line = indexLines[i];
  if (!line) continue;
  if (line.startsWith("#EXTINF:")) {
    const uri = indexLines[i + 1];
    assert.ok(uri && !uri.startsWith("#"), `HLS 清单 EXTINF 后缺分片 URI：${i}`);
    hlsPairs.push({ extinf: line, uri, size: fs.statSync(path.join(hlsDir, uri)).size });
    i++;
  } else if (line.startsWith("#EXT-X-ENDLIST")) {
    continue;
  } else if (hlsPairs.length === 0) {
    hlsHeader.push(line);
  }
}
const initFile = path.join(hlsDir, "init.mp4");
const initBytes = fs.statSync(initFile).size;
assert.ok(hlsPairs.length >= 24, "矩阵夹具至少需要 24 个 fMP4 分片");
// 矩阵使用 2 片小清单，兼顾 init/媒体阶段与总耗时。
const matrixPairs = hlsPairs.slice(0, 2);
const matrixPlaylist = [
  ...hlsHeader,
  ...matrixPairs.flatMap((pair) => [pair.extinf, pair.uri]),
  "#EXT-X-ENDLIST", "",
].join("\n");
const matrixParts = [
  { url: "/hls/init.mp4", file: initFile, size: initBytes },
  ...matrixPairs.map((pair) => ({
    url: `/hls/${pair.uri}`, file: path.join(hlsDir, pair.uri), size: pair.size,
  })),
];
const matrixExpected = fingerprint([initFile, ...matrixPairs.map((pair) => path.join(hlsDir, pair.uri))]);

const matrixCases = [
  { phase: "init-read", action: "cancel" },
  { phase: "prepare", action: "cancel" },
  { phase: "stage-directory", action: "cancel" },
  { phase: "stage-journal", action: "cancel" },
  { phase: "file-handle", action: "cancel" },
  { phase: "writable", action: "cancel" },
  { phase: "segment-read", action: "cancel" },
  { phase: "chunk-read", action: "cancel" },
  { phase: "write", action: "worker-cancel" },
  { phase: "close", action: "cancel" },
  { phase: "file-read", action: "cancel" },
  { phase: "intent-journal", action: "cancel" },
  { phase: "dispatch", action: "late-cancel" },
  { phase: "receipt", action: "late-cancel" },
  { phase: "stage-journal", action: "abort-idb" },
  { phase: "write", action: "quota" },
  { phase: "intent-journal", action: "abort-idb" },
  { phase: "terminal-journal", action: "abort-idb" },
  { phase: "cleanup", action: "remove-failure" },
  { phase: "native", action: "interrupt" },
  { phase: "intent-journal", action: "offscreen-exit" },
  { phase: "writable", action: "browser-restart" },
  { phase: "intent-journal", action: "browser-restart" },
].map((row) => ({
  ...row,
  id: `STREAM-FMP4-${row.action}-${row.phase}`.toUpperCase(),
  filename: `stream-fmp4-${row.action}-${row.phase}.m3u8`,
  matrix: true,
}));

const capacityCase = capacityMiB === null ? null : {
  id: `STREAM-FMP4-CAPACITY-${capacityMiB}MIB`,
  mode: "capacity",
};
const functionalCases = capacityMiB !== null ? [capacityCase] : [
  { id: "STREAM-FMP4-VOD", filename: "stream-fmp4-vod.m3u8" },
  { id: "STREAM-FMP4-PENDING", filename: "stream-fmp4-pending.m3u8", fault: "receipt" },
  { id: "STREAM-FMP4-REBUILD", filename: "stream-fmp4-rebuild.m3u8", fault: "staging" },
  ...matrixCases,
];

// 容量档位来自夹具清单；矩阵/功能用例共享小清单路由。
const tier = capacityMiB === null ? null : manifest.tiers[`hls-single-${capacityMiB}`];
if (capacityMiB !== null) {
  assert.ok(tier, `夹具缺少档位 hls-single-${capacityMiB}，请重建夹具`);
  assert.ok(tier.segments > 0 && tier.bytes > 0);
}
const capacityStem = capacityMiB === null ? null : `v05-fmp4-${capacityMiB}-${channel}`;

// ---------- 静态服务器 ----------
const segmentRequests = new Map();
const initRequests = new Map();
const routes = {};
const capacityHtmlPath = "/e2e/fmp4-capacity.html";
if (capacityMiB !== null) {
  routes[capacityHtmlPath] = {
    headers: { "content-type": "text/html; charset=utf-8" },
    body: `<!doctype html><script>fetch(${JSON.stringify(tier.url)}).then((r) => { document.body.dataset.status = r.status; })</script>`,
  };
} else {
  for (const scenario of functionalCases) {
    routes[`/e2e/${scenario.filename}.html`] = {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: `<!doctype html><script>fetch('/hls/${scenario.filename}').then((r) => { document.body.dataset.status = r.status; })</script>`,
    };
    routes[`/hls/${scenario.filename}`] = {
      headers: { "content-type": "application/vnd.apple.mpegurl" },
      body: matrixPlaylist,
    };
  }
}

const staticServer = await startStaticServer({
  root: FIX,
  port: PORT,
  routes,
  onRequest(_request, pathname) {
    if (!pathname.startsWith("/hls/")) return;
    if (pathname === "/hls/init.mp4") {
      initRequests.set(pathname, (initRequests.get(pathname) ?? 0) + 1);
      segmentRequests.set(pathname, (segmentRequests.get(pathname) ?? 0) + 1);
    } else if (pathname.endsWith(".m4s")) {
      segmentRequests.set(pathname, (segmentRequests.get(pathname) ?? 0) + 1);
    }
  },
});

// ---------- 浏览器启动 ----------
const channels = { chromium: undefined, chrome: "chrome", edge: "msedge", msedge: "msedge" };

async function launchChromeStable() {
  const { chromium } = await import("playwright-core");
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chrome",
    headless: false,
    viewport: { width: 420, height: 900 },
    downloadsPath,
    ignoreDefaultArgs: ["--disable-extensions"],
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
      assert.equal(actualVersion, distVersion);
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

async function launch() {
  fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, "Default", "Preferences"), JSON.stringify({
    download: { default_directory: downloadsPath, prompt_for_download: false },
  }));
  return channel === "chrome" ? launchChromeStable() : launchExtension({
    dist: DIST, userDataDir, downloadsPath,
    browsersPath: path.join(ROOT, ".pw-browsers"), channel: channels[selected],
  });
}

// ---------- 容量采样（进程树 + Offscreen Heap + OPFS） ----------
async function capacitySampler(context, popup) {
  const query = promisify(execFile);
  const browserProcess = channel === "chrome" ? "chrome" : "msedge";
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
      url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E fMP4 capacity measurement",
    });
  });
  // 导出高负载下 WMI 会偶发无响应；进程列表改走 CDP，仅用 Get-Process 读内存。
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
      await delay(150);
    }
    throw lastError;
  }
  let phase = "baseline", target, attach, pending, timer, watching = false, stopped = false, measurement;
  const peaks = {};
  const opfs = { peakUsageBytes: 0, last: undefined };
  const samples = path.join(REPORT_ROOT, `samples-fmp4-${capacityMiB}-${channel}-${runId}.ndjson`);
  const log = (record) => fs.appendFileSync(samples, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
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
          if (watching) {
            try {
              row.opfs = await current.evaluate(
                "(async () => ({ progress: globalThis.__vdCapacityProgress ?? {}, estimate: await navigator.storage.estimate() }))()");
            } catch (error) {
              row.opfsError = error.message;
              invalidate();
            }
          }
        } catch (error) {
          row.heapUnavailable = error.message;
          invalidate();
        }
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
        opfs.last = row.opfs;
      }
    }
    log(row);
  }
  // 硬判据：每阶段进程 + Heap 有效样本 ≥1 且成功率 ≥95%；export 另需 OPFS 样本。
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
  log({ browserVersion, pid, browserProcess, capacityMiB, channel, runId });
  await sample();
  return {
    peaks, samples, log, opfs, browserVersion, measurement: () => measurement,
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
        const stageName = (name) => /^[a-f0-9-]{36}\.mp4$/i.test(name);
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
      await target?.close().catch(() => {});
      await processCdp.detach().catch(() => {});
      measurement = summarize();
      console.log(JSON.stringify({ browserVersion, pid, memory: peaks, opfs: { peakUsageBytes: opfs.peakUsageBytes }, measurement }));
      return measurement;
    },
  };
}

// ---------- 浏览器下载行为（原生文件名） ----------
async function setDownloadBehavior(context, popup) {
  const cdp = await context.newCDPSession(popup);
  try {
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsPath });
  } finally {
    await cdp.detach();
  }
}

// ---------- 功能用例：真实 UI / 回执丢失 / 暂存中断 ----------
async function runFunctionalCase({ context, popup, scenario }) {
  const { id, filename, fault } = scenario;
  const timeout = 60000;
  const beforeDisk = await streamDiskSnapshot();
  const beforeNative = await nativeDownloads(popup);
  const beforeStages = await listStreamStages(popup);
  const previousIds = new Set(beforeNative.map(({ id }) => id));
  const newNative = async () => (await nativeDownloads(popup)).filter(({ id }) => !previousIds.has(id));
  const page = await context.newPage();
  let hook;
  const stem = path.parse(filename).name;
  try {
    await page.goto(`${BASE}/e2e/${filename}.html`, { waitUntil: "load" });
    await refreshFrom(popup, page);
    const card = popup.locator(".video-card").filter({ hasText: filename });
    const task = card.locator('[data-task-status="completed"]');
    const exportNode = (state) => task.and(card.locator(`[data-export-status="${state}"]`));
    await card.getByLabel("文件名（不含扩展名）").fill(stem, { timeout });
    await card.locator(".download-btn:not(.live-record-btn)").click({ timeout });
    await task.waitFor({ timeout });
    const taskId = await getTaskId(popup, filename);
    assert.ok(taskId, `${id} 缺少任务 ID`);
    const readTask = () => persistedTask(popup, taskId);
    const waitTask = (label, predicate) => until(`${id} ${label}`, async () => {
      const record = await readTask();
      return record?.status === "completed" && predicate(record.export) && record;
    }, timeout);
    await waitTask("任务终态已落库且未自动保存", (state) => state === undefined);
    const fetched = matrixParts.map(({ url }) => segmentRequests.get(url) ?? 0);
    assert.ok(fetched.every((count) => count > 0), "应实际请求每个源分片");
    assert.ok((initRequests.get("/hls/init.mp4") ?? 0) > 0, "应实际请求 fMP4 初始化段");
    const stored = await storedSegments(popup, taskId);
    assert.equal(stored.init.length, 1, "应恰有 1 个初始化段");
    assert.deepEqual(stored.media.map(({ size }) => size), matrixPairs.map(({ size }) => size));
    assert.equal(stored.init[0].size, initBytes);
    const assertSourceRetained = async () => {
      assert.equal(await getTaskId(popup, filename), taskId);
      assert.equal((await readTask())?.status, "completed");
      const now = await storedSegments(popup, taskId);
      assert.deepEqual(now.media.map(({ size }) => size), stored.media.map(({ size }) => size));
      assert.equal(now.init[0]?.size, initBytes);
      assert.deepEqual(matrixParts.map(({ url }) => segmentRequests.get(url) ?? 0), fetched, "保存/恢复不得重拉源分片");
    };
    const send = (type, extra) => withinStreamTime(`${id} ${type}`, popup.evaluate(
      (message) => chrome.runtime.sendMessage(message), { type, taskId, engine: "hls", ...extra },
    ), timeout);
    const start = () => send("STREAM_ORIGINAL_TS", { format: "fmp4" });
    const waitNative = () => until(`${id} 原生下载完成`, async () => {
      const records = await newNative();
      assert.ok(records.length <= 1, JSON.stringify(records));
      assert.notEqual(records[0]?.state, "interrupted", JSON.stringify(records));
      return records[0]?.state === "complete" && records[0];
    }, timeout);
    const assertIntent = (intent, native) => {
      assert.ok(native.url.startsWith(`blob:${popup.url().split("/index.html")[0]}/`));
      assert.equal(intent.attemptUrl, native.url);
      assert.equal(intent.bytes, matrixExpected.bytes);
      assert.ok(Number.isFinite(intent.startedAt) && Date.parse(native.startTime) >= intent.startedAt);
      assert.equal(path.basename(intent.filename), `${stem}.mp4`);
      assert.equal(path.relative(downloadsPath, native.filename), path.normalize(intent.filename));
    };
    const assertSaved = async (record, native) => {
      const saved = (await waitTask("已保存且暂存引用已清除", (state) => state?.status === "saved" && !state.streamStage)).export;
      assertIntent(saved, native);
      assert.equal(saved.chromeDownloadId, native.id);
      assert.match(saved.integrity ?? "", /MP4 ftyp\/styp\/moof 容器校验通过/);
      assert.equal(record, undefined);
      await popup.reload({ waitUntil: "load" });
      await refreshFrom(popup, page);
      await exportNode("saved").waitFor({ timeout });
      await assertSourceRetained();
      assert.deepEqual(await newNative(), [native]);
      assert.deepEqual((await listStreamStages(popup)).filter((name) => !beforeStages.includes(name)), []);
      return verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, matrixExpected);
    };
    const recreateOffscreen = async (oldDocument) => {
      const worker = context.serviceWorkers().at(-1);
      assert.ok(worker, "Offscreen 重建需要扩展 Service Worker");
      await worker.evaluate(async () => {
        await chrome.offscreen.closeDocument();
        if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({
          url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E fmp4 recovery",
        });
      });
      const [next] = await offscreenContexts(popup);
      assert.ok(next?.documentId && next.documentId !== oldDocument.documentId);
    };

    let native;
    if (fault === "receipt") {
      // 丢弃这一条真实原生回执，保留实际落盘、原生记录与所有对账 API。
      const [oldDocument] = await offscreenContexts(popup);
      assert.ok(oldDocument?.documentId);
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
      assert.match(pending.streamStage ?? "", /\.mp4$/);
      assert.ok((await listStreamStages(popup)).includes(pending.streamStage));
      const pendingDisk = await streamDiskSnapshot();
      verifyNewFile(beforeDisk, pendingDisk, native, matrixExpected);
      const retry = await start();
      assert.equal(retry?.ok, false, "待确认阶段不得再次保存");
      assert.match(retry?.error ?? "", /确认/);
      await assertSourceRetained();
      await recreateOffscreen(oldDocument);
      const saved = await waitTask("重建后原生对账并清除暂存引用", (state) => state?.status === "saved" && !state.streamStage);
      assert.match(saved.export.integrity ?? "", /MP4 ftyp\/styp\/moof 容器校验通过/);
      assert.deepEqual(await streamDiskSnapshot(), pendingDisk, "对账不得重写或新增文件");
      await assertSourceRetained();
      check(id, "回执丢失后经原生记录对账，只落盘一份 .mp4", true, JSON.stringify({
        taskId, nativeId: native.id, bytes: matrixExpected.bytes,
      }));
      return;
    }

    if (fault === "staging") {
      // OPFS 文件句柄已创建；在获取写入锁及发起任何原生下载前销毁文档。
      const [oldDocument] = await offscreenContexts(popup);
      assert.ok(oldDocument?.documentId);
      hook = await attachOffscreen(context, popup, oldDocument.documentUrl);
      await hook.evaluate(`(${(() => {
        const original = FileSystemFileHandle.prototype.createWritable;
        FileSystemFileHandle.prototype.createWritable = function (...args) {
          if (!/^[a-f0-9-]{36}\.mp4$/i.test(this.name)) return original.apply(this, args);
          FileSystemFileHandle.prototype.createWritable = original;
          globalThis.__vdPausedStreamStage = this.name;
          return new Promise(() => {});
        };
      }).toString()})()`);
      const interrupted = start().catch((error) => ({ error: String(error) }));
      const stage = await until(`${id} 真实 OPFS 暂存文件已创建`, () => hook.evaluate("globalThis.__vdPausedStreamStage"), timeout);
      const writing = (await waitTask("暂存中已落库", (state) => state?.status === "saving")).export;
      assert.equal(writing.streamStage, stage);
      assert.equal(writing.attemptUrl, undefined);
      assert.ok((await listStreamStages(popup)).includes(stage));
      assert.deepEqual(await newNative(), []);
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
      await hook.close();
      hook = undefined;
      await recreateOffscreen(oldDocument);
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
      native = await waitNative();
      const file = await assertSaved(undefined, native);
      check(id, "暂存中断重建后清理，显式重试只落盘一份 .mp4", true, JSON.stringify({
        taskId, nativeId: native.id, file,
      }));
      return;
    }

    // 真实 UI：fMP4 无「流式保存原始 TS」按钮，「保存原格式」直接走流式写入。
    await card.getByRole("button", { name: "保存原格式", exact: true }).click({ timeout });
    native = await waitNative();
    const file = await assertSaved(undefined, native);
    check(id, "真实 UI 保存原格式只落盘一份 .mp4 且保留源分片", true, JSON.stringify({
      taskId, nativeId: native.id, file,
    }));
  } finally {
    await hook?.close().catch(() => {});
    await page.close().catch(() => {});
  }
}

// ---------- 故障矩阵用例 ----------
async function runMatrixCase({ context, popup, scenario }) {
  const { id, filename, phase, action } = scenario;
  const timeout = 30000;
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
    const task = card.locator('[data-task-status="completed"]');
    const cancelButton = card.getByRole("button", { name: "取消流式保存", exact: true });
    await card.getByLabel("文件名（不含扩展名）").fill(path.parse(filename).name, { timeout });
    await card.locator(".download-btn:not(.live-record-btn)").click({ timeout });
    await task.waitFor({ timeout });
    const taskId = await getTaskId(popup, filename);
    assert.ok(taskId);
    const readTask = () => persistedTask(popup, taskId);
    const waitState = (label, predicate) => until(`${id} ${label}`, async () => {
      const record = await readTask();
      return record?.status === "completed" && predicate(record.export) && record;
    }, timeout);
    await waitState("源任务已落库", (state) => state === undefined);
    const fetched = matrixParts.map(({ url }) => segmentRequests.get(url) ?? 0);
    assert.ok(fetched.every((count) => count > 0));
    const stored = await storedSegments(popup, taskId);
    assert.equal(stored.init.length, 1);
    // 只把媒体分片的写块长度作为 chunk-read 门闩：prepareVodFmp4 会为去 CENC
    // 读取 init Blob，若把 init 长度也算进去会在暂存前误命中。
    const sizes = matrixPairs.map(({ size }) => size);
    const assertSource = async () => {
      assert.equal((await readTask())?.status, "completed");
      const now = await storedSegments(popup, taskId);
      assert.deepEqual(now.media.map(({ size }) => size), stored.media.map(({ size }) => size));
      assert.equal(now.init.length, 1);
      assert.deepEqual(matrixParts.map(({ url }) => segmentRequests.get(url) ?? 0), fetched, "保存或恢复不得重拉分片");
    };
    const assertNoFile = async (records = []) => {
      assert.deepEqual(await newNative(), records);
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
    };
    const send = (type, extra) => withinStreamTime(`${id} ${type}`, popup.evaluate(
      (message) => chrome.runtime.sendMessage(message), { type, taskId, engine: "hls", ...extra },
    ), timeout);
    const start = () => send("STREAM_ORIGINAL_TS", { format: "fmp4" });
    const expectOk = (reply) => assert.equal(reply?.ok, true, JSON.stringify(reply));
    const expectRejected = (reply) => assert.equal(reply?.ok, false, JSON.stringify(reply));
    const confirm = () => send("CONFIRM_HLS_EXPORT");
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
      taskId, phase: gatePhase, action: gateAction, store: "tasks",
      sizes: chunkSizes(sizes),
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
        assert.equal(atGate.streamStage, `${attempt.id}.mp4`);
        if (hit.stage) assert.equal(atGate.streamStage, hit.stage);
        assert.equal((await listStreamStages(popup)).includes(atGate.streamStage), phase !== "stage-journal");
        if (["intent-journal", "dispatch", "receipt"].includes(phase)) {
          assert.ok(atGate.attemptUrl?.startsWith("blob:"));
          assert.equal(atGate.bytes, matrixExpected.bytes);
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
              url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E recovery after committed fmp4 stream intent",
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
        expectRejected(await cancel(attempt.id, { engine: "live" }));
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
    assert.equal(saved.bytes, matrixExpected.bytes);
    assert.match(saved.integrity ?? "", /MP4 ftyp\/styp\/moof 容器校验通过/);
    assert.deepEqual(await listStreamStages(popup), beforeStages);
    await assertSource();
    const file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, matrixExpected);
    const final = await inspect();
    assert.equal(final.sent.length, interrupted.length + 1);
    assert.ok(final.revoked.includes(native.url), "终态提交后必须撤销 Blob URL");
    check(id, "门闩、状态/暂存、重复请求和实盘哈希符合预期", true, JSON.stringify({
      taskId, phase, action, nativeId: native.id, file,
    }));
  } finally {
    try { await dispose(); }
    finally {
      if (action === "interrupt") await popup.evaluate(() => globalThis.__vdStreamRemoveListener?.());
      await page.close();
    }
  }
}

// ---------- 浏览器彻底重启用例 ----------
// IDB / OPFS 按扩展 ID 留在 profile 中，运行时尝试与 Blob URL 随进程消失。
async function runBrowserRestartCase({ context, popup, scenario, replace }) {
  const { id, filename, phase } = scenario;
  const timeout = 30000;
  const restartTimeout = 90000;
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
    const task = card.locator('[data-task-status="completed"]');
    await card.getByLabel("文件名（不含扩展名）").fill(path.parse(filename).name, { timeout });
    await card.locator(".download-btn:not(.live-record-btn)").click({ timeout });
    await task.waitFor({ timeout });
    const taskId = await getTaskId(popup, filename);
    assert.ok(taskId);
    const readTask = () => persistedTask(popup, taskId);
    await until(`${id} 源任务已落库`, async () => {
      const record = await readTask();
      return record?.status === "completed" && record.export === undefined && record;
    }, timeout);
    const fetched = matrixParts.map(({ url }) => segmentRequests.get(url) ?? 0);
    assert.ok(fetched.every((count) => count > 0));
    const stored = await storedSegments(popup, taskId);
    assert.equal(stored.init.length, 1);
    // 只把媒体分片的写块长度作为 chunk-read 门闩：prepareVodFmp4 会为去 CENC
    // 读取 init Blob，若把 init 长度也算进去会在暂存前误命中。
    const sizes = matrixPairs.map(({ size }) => size);
    const send = (target, type, extra) => withinStreamTime(`${id} ${type}`, target.evaluate(
      (message) => chrome.runtime.sendMessage(message), { type, taskId, engine: "hls", ...extra },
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
      taskId, phase, action: "cancel", store: "tasks", sizes: chunkSizes(sizes),
    });
    console.log(`[INJECT] ${id} task=${taskId}: ${phase}/browser-restart；门闩命中后彻底关闭浏览器并以同一 profile 重开`);
    const pending = send(popup, "STREAM_ORIGINAL_TS", { format: "fmp4" }).then((reply) => ({ reply }), (error) => ({ error }));
    await until(`${id} ${phase} 门闩`, async () => (await gate.evaluate("(({ hit }) => ({ hit }))(globalThis.__vdStreamMatrix)")).hit, timeout);
    const attempt = await until(`${id} 运行时尝试`, () => readAttempt(popup), timeout);
    assert.equal(attempt.mode, "stream");
    const atGate = (await readTask()).export;
    assert.equal(atGate?.status, "saving");
    assert.equal(atGate.streamStage, `${attempt.id}.mp4`);
    if (phase === "intent-journal") {
      assert.ok(atGate.attemptUrl?.startsWith("blob:"));
      assert.equal(atGate.bytes, matrixExpected.bytes);
    } else assert.equal(atGate.attemptUrl, undefined);
    assert.deepEqual((await nativeDownloads(popup)).filter(({ id }) => !previousIds.has(id)), []);
    assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
    const stageName = atGate.streamStage;
    const attemptUrl = atGate.attemptUrl;

    // 彻底退出：整个浏览器进程树关闭，门闩与在途保存请求随进程消失。
    await context.close();
    gate = undefined;
    await pending;
    const relaunched = channel === "chrome" ? await launchChromeStable() : await launchExtension({
      dist: DIST, browsersPath: path.join(ROOT, ".pw-browsers"), userDataDir, downloadsPath,
      channel: channels[selected],
    });
    assert.equal(relaunched.extensionId, extensionId, "同一 profile 重开后扩展 ID 必须一致");
    const nextContext = relaunched.context;
    const nextPopup = await openPopup(nextContext, relaunched.extensionId);
    replace({ context: nextContext, popup: nextPopup });
    await setDownloadBehavior(nextContext, nextPopup);
    nextPage = await nextContext.newPage();
    // 新 UI：夹具页自动 fetch 会让同 URL 卡片重现，恢复任务被绑定进卡片、
    // 移出全局列表；改用无媒体页面，保持「重启后任务留在全局列表」的断言意图。
    await nextPage.goto("about:blank", { waitUntil: "load" });
    await refreshFrom(nextPopup, nextPage);
    const readRestored = () => persistedTask(nextPopup, taskId);
    const waitRestored = (label, predicate) => until(`${id} ${label}`, async () => {
      const record = await readRestored();
      return record?.status === "completed" && predicate(record.export) && record.export;
    }, restartTimeout);
    const assertSource = async () => {
      assert.equal((await readRestored())?.status, "completed");
      const now = await storedSegments(nextPopup, taskId);
      assert.equal(now.init.length, 1);
      assert.deepEqual(now.media.map(({ size }) => size), stored.media.map(({ size }) => size));
      assert.deepEqual(matrixParts.map(({ url }) => segmentRequests.get(url) ?? 0), fetched, "重启或恢复不得重拉分片");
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
    const wake = await send(nextPopup, "CONFIRM_HLS_EXPORT");
    assert.equal(wake?.ok, true, JSON.stringify(wake));
    if (phase === "writable") {
      const failed = await waitRestored("重启后清理未完成暂存", (state) => state?.status === "failed" && !state.streamStage);
      assert.match(failed.error ?? "", /暂存未完成.*源分片已保留/);
      assert.deepEqual(await listStreamStages(nextPopup), beforeStages);
      await assertSource();
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
      const basename = `${path.parse(filename).name}.mp4`;
      assert.ok(!(await nativeDownloads(nextPopup)).some(({ filename: name }) => name && path.basename(name) === basename), "重启不得补发下载");
      const sessionIds = new Set((await nativeDownloads(nextPopup)).map(({ id }) => id));
      const retry = await send(nextPopup, "STREAM_ORIGINAL_TS", { format: "fmp4" });
      assert.equal(retry?.ok, true, JSON.stringify(retry));
      const saved = await waitRestored("重启后重试已保存", (state) => state?.status === "saved" && !state.streamStage);
      const records = (await nativeDownloads(nextPopup)).filter(({ id }) => !sessionIds.has(id));
      assert.equal(records.length, 1);
      const native = records[0];
      assert.equal(native.state, "complete");
      assert.equal(saved.chromeDownloadId, native.id);
      assert.equal(saved.attemptUrl, native.url);
      assert.equal(saved.bytes, matrixExpected.bytes);
      assert.match(saved.integrity ?? "", /MP4 ftyp\/styp\/moof 容器校验通过/);
      assert.deepEqual(await listStreamStages(nextPopup), beforeStages);
      await assertSource();
      const file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, matrixExpected);
      await nextPopup.reload({ waitUntil: "load" });
      await refreshFrom(nextPopup, nextPage);
      // 浏览器重启后 Tab ID 变化，恢复任务按设计保留原 tabId；nextPage 为
      // 无媒体页面，任务未绑定卡片，仍显示在「其他下载任务」全局列表（见 v025d21）。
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
      check(id, "浏览器彻底重启后清理未完成暂存，重试仅落盘一份", true, JSON.stringify({
        taskId, phase, nativeId: native.id, file,
      }));
    } else {
      const unknown = await waitRestored("重启后保留待确认意图", (state) => state?.status === "unknown" && state.streamStage === stageName);
      assert.equal(unknown.attemptUrl, attemptUrl);
      assert.ok((await listStreamStages(nextPopup)).includes(stageName));
      await assertSource();
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
      assert.ok(!(await nativeDownloads(nextPopup)).some(({ url }) => url === attemptUrl), "重启后不得自动重派");
      const confirm = await send(nextPopup, "CONFIRM_HLS_EXPORT");
      assert.equal(confirm?.ok, true, JSON.stringify(confirm));
      assert.equal((await readRestored()).export.status, "unknown", "没有精确原生记录时不可猜测终态");
      assert.equal((await send(nextPopup, "STREAM_ORIGINAL_TS", { format: "fmp4" }))?.ok, false);
      assert.equal((await send(nextPopup, "CANCEL_TS_EXPORT", { attemptId: attempt.id }))?.ok, false);
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
      check(id, "浏览器彻底重启后保留待确认意图与暂存，不重派或误删", true, JSON.stringify({
        taskId, phase, stage: stageName,
      }));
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

// ---------- 容量用例 ----------
function writeCapacityReport(report) {
  const file = path.join(REPORT_ROOT, `capacity-fmp4-${capacityMiB}-${channel}-${runId}.json`);
  assert.ok(!fs.existsSync(file), `容量报告已存在，不得覆盖：${file}`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ capacityReport: file, verdict: report.verdict }));
}

async function runCapacityCase({ context, popup }) {
  const timeout = 1800000;
  const tierInfo = tier;
  const expected = { bytes: tierInfo.bytes, sha256: tierInfo.sha256 };
  const mediaUrls = Array.from({ length: tierInfo.segments }, (_, i) =>
    `/hls/seg-${String(i).padStart(5, "0")}.m4s`);
  const requestCounts = () => mediaUrls.map((url) => segmentRequests.get(url) ?? 0);
  const beforeDisk = await streamDiskSnapshot();
  const beforeNative = await nativeDownloads(popup);
  const beforeStages = await listStreamStages(popup);
  const previousIds = new Set(beforeNative.map(({ id }) => id));
  const newNative = async () => (await nativeDownloads(popup)).filter(({ id }) => !previousIds.has(id));
  const stem = capacityStem;
  const page = await context.newPage();
  let sampler;
  let measurement;
  let fetchMs, exportMs, fetchStarted, exportStarted, storageBefore, stage, file;
  try {
    await page.goto(`${BASE}${capacityHtmlPath}`, { waitUntil: "load" });
    await refreshFrom(popup, page);
    const card = popup.locator(".video-card").filter({ hasText: tierInfo.url });
    const task = card.locator('[data-task-status="completed"]');
    await card.getByLabel("文件名（不含扩展名）").fill(stem, { timeout });
    sampler = await capacitySampler(context, popup);
    await sampler.phase("fetch");
    fetchStarted = Date.now();
    await card.locator(".download-btn:not(.live-record-btn)").click({ timeout });
    await task.waitFor({ timeout });
    const taskId = await getTaskId(popup, tierInfo.url);
    assert.ok(taskId, "容量用例缺少任务 ID");
    const readTask = () => persistedTask(popup, taskId);
    await until("容量任务已落库且未自动保存", async () => {
      const record = await readTask();
      return record?.status === "completed" && record.export === undefined && record;
    }, timeout);
    await sampler.phase("source-check");
    fetchMs = Date.now() - fetchStarted;
    storageBefore = await popup.evaluate(() => navigator.storage.estimate());
    const fetched = requestCounts();
    assert.equal(fetched.length, tierInfo.segments);
    assert.ok(fetched.every((count) => count === 1), `每个媒体分片应恰请求 1 次：${JSON.stringify(fetched)}`);
    assert.equal(initRequests.get("/hls/init.mp4") ?? 0, 1, "初始化段应恰请求 1 次");
    const stored = await storedSegments(popup, taskId);
    assert.equal(stored.init.length, 1, "应恰有 1 个初始化段");
    assert.equal(stored.other.length, 0, "不应存在其他类型分片");
    assert.equal(stored.media.length, tierInfo.segments, "IDB 媒体分片数应与清单一致");
    assert.equal(stored.init[0].size + stored.media.reduce((sum, part) => sum + part.size, 0), tierInfo.bytes,
      "IDB 源分片总字节应等于夹具声明");
    const assertSourceRetained = async () => {
      assert.equal((await readTask())?.status, "completed");
      const now = await storedSegments(popup, taskId);
      assert.equal(now.media.length, tierInfo.segments);
      assert.deepEqual(now.media.map(({ size }) => size), stored.media.map(({ size }) => size));
      assert.deepEqual(requestCounts(), fetched, "保存不得重拉源分片");
    };
    await sampler.watchStage();
    await sampler.phase("export");
    exportStarted = Date.now();
    // 真实 UI「保存原格式」：fMP4 单轨走同一流式写入路由。
    await card.getByRole("button", { name: "保存原格式", exact: true }).click({ timeout });
    const saved = await until("容量任务已保存且暂存引用已清除", async () => {
      const record = await readTask();
      return record?.status === "completed" && record.export?.status === "saved" && !record.export.streamStage && record;
    }, timeout).then((record) => record.export);
    exportMs = Date.now() - exportStarted;
    stage = await sampler.stage();
    await sampler.phase("verify");
    assert.equal(stage?.bytes, expected.bytes, "实际 OPFS 暂存文件长度");

    const records = await newNative();
    assert.equal(records.length, 1, `原生下载新记录应恰好 1 条，实际 ${records.length}`);
    const native = records[0];
    assert.equal(native.state, "complete");
    file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, expected);
    assert.equal(saved.chromeDownloadId, native.id);
    assert.equal(saved.attemptUrl, native.url);
    assert.equal(saved.bytes, expected.bytes);
    assert.match(saved.integrity ?? "", /MP4 ftyp\/styp\/moof 容器校验通过/);
    assert.equal(path.basename(saved.filename), `${stem}.mp4`);
    await assertSourceRetained();
    assert.deepEqual(await listStreamStages(popup), beforeStages, "保存后不得遗留孤立暂存");

    // 帧数由下面一次完整解码取得，避免对 5 GiB 级产物再做一遍 -count_frames。
    const outputFile = path.join(downloadsPath, file.name);
    const outputProbe = probe(outputFile, false);
    const video = outputProbe.streams.find((stream) => stream.codec_type === "video");
    assert.equal(outputProbe.streams.length, 1, "单轨输出应只有视频轨");
    assert.equal(video?.codec_name, "h264");
    const duration = Number(outputProbe.format.duration);
    assert.ok(Math.abs(duration - tierInfo.durationSec) <= durationTolerance(tierInfo.segments),
      `时长偏差超容差（${duration} vs ${tierInfo.durationSec}）`);
    const args = ["-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", "-progress", "pipe:1",
      "-i", outputFile, "-map", "0:v:0", "-f", "null", "-"];
    const started = Date.now();
    const { stdout } = await promisify(execFile)(FFMPEG, args, { encoding: "utf8", timeout });
    assert.match(stdout, /^progress=end\s*$/m);
    const decodedFrames = Number([...stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]);
    const durationUs = Number([...stdout.matchAll(/^out_time_us=(\d+)/gm)].at(-1)?.[1]);
    assert.ok(decodedFrames > 0 && durationUs > 0);
    assert.equal(decodedFrames, tierInfo.segments * 250, "完整解码帧数应精确等于 分片数×250");
    const decode = { frames: decodedFrames, durationUs, ms: Date.now() - started };

    measurement = await sampler.stop();
    assert.equal(measurement.verdict, "pass", (measurement.errors ?? []).join("；"));
    const orphanStages = (await listStreamStages(popup)).filter((name) => !beforeStages.includes(name));
    assert.deepEqual(orphanStages, [], "导出后不得存在孤立暂存");
    writeCapacityReport({
      format: "fmp4", runId, at: new Date().toISOString(), channel, browserVersion: sampler.browserVersion,
      capacityMiB, verdict: "pass", tier: `hls-single-${capacityMiB}`,
      inputBytes: expected.bytes, expectedSha256: expected.sha256,
      outputBytes: file.bytes, outputSha256: file.sha256,
      segments: tierInfo.segments, segmentRequests: fetched,
      initRequests: initRequests.get("/hls/init.mp4") ?? 0,
      fetchMs, exportMs, decode, nativeDownloadCount: records.length,
      integrity: saved.integrity,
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
    check(`STREAM-FMP4-CAPACITY-${capacityMiB}MIB`, "四档容量：字节/SHA/解码/下载/分片/暂存全部达标", true,
      JSON.stringify({ file, fetchMs, exportMs, decode, heap: measurement.phases.export?.offscreenHeapUsedBytes }));
  } catch (error) {
    try {
      measurement ??= await sampler?.stop();
    } catch (measureError) {
      measurement = { verdict: "fail", errors: [String(measureError.message ?? measureError)], phases: {} };
    }
    writeCapacityReport({
      format: "fmp4", runId, at: new Date().toISOString(), channel, browserVersion: sampler?.browserVersion,
      capacityMiB, verdict: "fail", error: error.stack ?? String(error),
      inputBytes: expected.bytes, expectedSha256: expected.sha256,
      outputBytes: file?.bytes, outputSha256: file?.sha256,
      segments: tierInfo.segments, fetchMs, exportMs,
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
    check(`STREAM-FMP4-CAPACITY-${capacityMiB}MIB`, "四档容量验收", false, error.stack ?? String(error));
  } finally {
    await sampler?.stop().catch(() => {});
    await page.close().catch(() => {});
  }
}

// ---------- 主流程 ----------
let session;
const matrixReportPath = capacityMiB === null
  ? path.join(REPORT_ROOT, `matrix-fmp4-${channel}-${runId}.json`)
  : undefined;
try {
  console.log(`channel=${selected}; dist=${DIST}; fixture=${FIX}; reports=${REPORT_ROOT}; downloads=${downloadsPath}`);
  session = await launch();
  let popup = await openPopup(session.context, session.extensionId);
  await setDownloadBehavior(session.context, popup);
  const only = (process.env.VD_FMP4_ONLY ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const scenarios = (capacityMiB === null ? functionalCases : [capacityCase])
    .filter((scenario) => only.length === 0 || only.includes(scenario.id));
  for (const scenario of scenarios) {
    const id = scenario.id;
    try {
      if (scenario.mode === "capacity") {
        await runCapacityCase({ context: session.context, popup });
      } else if (scenario.matrix && scenario.action === "browser-restart") {
        await runBrowserRestartCase({
          context: session.context, popup, scenario,
          replace: (next) => { session.context = next.context; popup = next.popup; },
        });
      } else if (scenario.matrix) {
        await runMatrixCase({ context: session.context, popup, scenario });
      } else {
        await runFunctionalCase({ context: session.context, popup, scenario });
      }
    } catch (error) {
      check(id, "fMP4 流式保存 E2E", false, error.stack ?? String(error));
    }
  }
} catch (error) {
  check("FX", "脚本执行", false, String(error));
} finally {
  await session?.context.close().catch(() => {});
  await closeServer(staticServer);
  const failed = finish(matrixReportPath);
  process.exit(failed ? 1 : 0);
}
