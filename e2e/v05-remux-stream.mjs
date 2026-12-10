/**
 * V0.5.0 阶段 2：双 fMP4 轨（视频 + 音频）增量 remux 流式保存真实浏览器验收
 * （独立脚本，不改阶段 1 的单轨路径）。
 *
 * 用法：
 *   E2E_CHANNEL=chrome|msedge node e2e/v05-remux-stream.mjs --matrix
 *   E2E_CHANNEL=chrome|msedge node e2e/v05-remux-stream.mjs --capacity <100|512|1024|2048> [--source dash|hls]
 *
 * 矩阵（--matrix）：
 *   - HLS 双轨（视频 fMP4 + EXT-X-MEDIA fMP4 音轨，2 片小清单）：
 *     3 个功能用例（真实 UI「保存原格式」、原生回执丢失对账、暂存中断恢复）
 *     + 23 个故障用例，沿用 V0.4.0 17 相位框架（各阶段取消、IDB 失败、配额不足、
 *     原生下载中断、Offscreen 重建、Worker 重启、浏览器重启、回执丢失、清理失败）。
 *     流式保存通过生产消息 STREAM_ORIGINAL_TS（format=remux）触发，与真实 UI
 *     「保存原格式」走同一 mergeTask 路由。
 *   - DASH 双轨（视频 + 音频 AdaptationSet，2 片 MPD）：下载完成后自动合并导出，
 *     因此用静态服务器「扣住最后一个分片」在下载完成前布置故障闸门，再放行
 *     触发真实自动导出；覆盖合并中断、暂存中断、回执丢失、浏览器重启、配额不足。
 *   故障注入只推迟/中断指定边界，任务、IDB、OPFS 与 downloads 均为真实链路。
 *
 * 容量（--capacity，默认 dash+hls 各跑一次，--source 可只跑一种）：
 *   DASH 双轨 100/512/1024/2048 MiB、HLS 双轨 100/512/1024 MiB × Chrome/Edge，
 *   全部走真实 UI 下载 + 保存。输出字节与 SHA-256 必须等于夹具阶段用旧全量
 *   remuxFmp4 独立算出的预期产物（逐字节对账）；FFmpeg 完整解码视频/音频帧数、
 *   时长与源参考一致；音画同步取首/尾 PTS 偏移并写入报告；原生下载恰 1 次，
 *   每个源分片恰请求 1 次，暂存生命周期齐全且无孤立暂存；内存采样硬判据
 *   不通过即失败。
 *
 * 夹具：先运行 e2e/v05-fmp4-fixtures.mjs --extend；数据根 VD_FMP4_BASELINE_ROOT，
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
import { pathToFileURL } from "node:url";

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
assert.ok(distVersion.startsWith("0.4."), `阶段 2 期间版本必须保持 0.4.x，实际 ${distVersion}`);

const selected = (process.env.E2E_CHANNEL || "chromium").toLowerCase();
assert.ok(["chromium", "chrome", "msedge", "edge"].includes(selected), `不支持的 E2E_CHANNEL=${selected}`);
const channel = selected === "chrome" ? "chrome" : selected === "chromium" ? "chromium" : "msedge";

const capacityArg = process.argv.indexOf("--capacity");
const capacityMiB = capacityArg < 0 ? null : Number(process.argv[capacityArg + 1]);
const matrixOnly = process.argv.includes("--matrix");
const sourceArg = process.argv.indexOf("--source");
const onlySource = sourceArg < 0 ? null : process.argv[sourceArg + 1];
assert.ok(onlySource === null || ["dash", "hls"].includes(onlySource), "--source 须为 dash 或 hls");
const capacitySources = onlySource ? [onlySource] : ["dash", "hls"];
assert.ok(matrixOnly || capacityMiB !== null, "请指定 --matrix 或 --capacity <MiB>");
assert.ok(!(matrixOnly && capacityMiB !== null), "--matrix 与 --capacity 不能同时使用");
if (capacityMiB !== null) {
  assert.ok([100, 512, 1024, 2048].includes(capacityMiB), "容量须为 100/512/1024/2048 MiB");
  assert.ok(["chrome", "msedge"].includes(channel), "容量专跑需要 Chrome 或 Edge");
  assert.ok(process.env.FFMPEG, "容量专跑需要 FFMPEG");
  if (capacityMiB === 2048) assert.ok(onlySource !== "hls", "HLS 双轨夹具最高 1024 MiB");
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

/** 按类型归并 IDB 源分片：init / audio-init / media / audio（只取大小，避免大档读入内存）。 */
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
  const byType = (type) => parts.filter((part) => part.type === type)
    .sort((a, b) => Number(a.index) - Number(b.index));
  const init = byType("init");
  const audioInit = byType("audio-init");
  const media = byType("media");
  const audio = byType("audio");
  const other = parts.filter((part) => !["init", "audio-init", "media", "audio"].includes(part.type));
  return { init, audioInit, media, audio, other, all: parts };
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
      let attemptPublished = false;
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
        // 尝试已发布 = 恢复读取已结束、prepare 即将开始，用于区分同名 IDB 读取。
        if (message?.task?.id === taskId && message.task.tsExportAttempt) attemptPublished = true;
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
          // 双轨：init-read 命中视频 init（先于音频 init 读取），segment-read 命中视频媒体分片
          const types = phase === "init-read" ? ["init", "audio-init"] : ["media", "audio"];
          if (this.name === "segments" && key?.[0] === taskId && types.includes(key[1]) && !gate.hit) {
            deferCallback(request, IDBRequest.prototype, "onsuccess", { index: key[2] });
          }
          return request;
        });
        // remux 路径用 getSegments(taskId)（taskId 索引 getAll）一次性取回分片记录，
        // 媒体分片的真实读取边界在该请求上，而不是逐片 get。导出请求会先跑一次
        // 任务恢复（同样按 taskId 索引 getAll），只在尝试发布后才拦截 prepare 的读取。
        if (phase === "segment-read") {
          patch(IDBIndex.prototype, "getAll", (original) => function (key, ...args) {
            const request = original.call(this, key, ...args);
            if (attemptPublished && this.objectStore.name === "segments" && this.name === "taskId" &&
                key === taskId && !gate.hit) {
              deferCallback(request, IDBRequest.prototype, "onsuccess", { index: "all" });
            }
            return request;
          });
        }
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

// ---------- 夹具中的双轨 fMP4 矩阵素材 ----------
const hlsDir = path.join(FIX, "hls");
const hlsAudioDir = path.join(hlsDir, "audio");
const dashDir = path.join(FIX, "dash");
const remuxBundle = path.join(FIX, "ref", "remux", "mp4Remux.bundle.mjs");
assert.ok(fs.existsSync(remuxBundle), "缺少 ref/remux/mp4Remux.bundle.mjs，请先运行夹具 --extend");

/** 解析 FFmpeg 生成的 fMP4 VOD 清单：头（含 EXT-X-MAP）与 EXTINF/URI 对 */
function readPlaylist(dir) {
  const lines = fs.readFileSync(path.join(dir, "index.m3u8"), "utf8").split(/\r?\n/);
  const header = [];
  const pairs = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const uri = lines[i + 1];
      assert.ok(uri && !uri.startsWith("#"), `HLS 清单 EXTINF 后缺分片 URI：${i}`);
      pairs.push({ extinf: line, uri, size: fs.statSync(path.join(dir, uri)).size });
      i += 1;
    } else if (line.startsWith("#EXT-X-ENDLIST")) {
      continue;
    } else if (pairs.length === 0) {
      header.push(line);
    }
  }
  assert.ok(pairs.length >= 24, `矩阵夹具至少需要 24 个 fMP4 分片：${dir}`);
  return { header, pairs };
}
const hlsVideoPool = readPlaylist(hlsDir);
const hlsAudioPool = readPlaylist(hlsAudioDir);
// 矩阵使用 2 片小清单，兼顾 init/媒体阶段与总耗时。
const matrixPairs = 2;
const playlistOf = (pool, count) => [
  ...pool.header,
  ...pool.pairs.slice(0, count).flatMap((pair) => [pair.extinf, pair.uri]),
  "#EXT-X-ENDLIST", "",
].join("\n");
const hlsMatrixParts = {
  video: [
    { url: "/hls/init.mp4", file: path.join(hlsDir, "init.mp4") },
    ...hlsVideoPool.pairs.slice(0, matrixPairs).map((pair) => ({ url: `/hls/${pair.uri}`, file: path.join(hlsDir, pair.uri) })),
  ],
  audio: [
    { url: "/hls/audio/init.mp4", file: path.join(hlsAudioDir, "init.mp4") },
    ...hlsAudioPool.pairs.slice(0, matrixPairs).map((pair) => ({ url: `/hls/audio/${pair.uri}`, file: path.join(hlsAudioDir, pair.uri) })),
  ],
};
const dashMatrixParts = {
  video: ["init-0.m4s", "seg-0-00001.m4s", "seg-0-00002.m4s"]
    .map((name) => ({ url: `/dash/${name}`, file: path.join(dashDir, name) })),
  audio: ["init-1.m4s", "seg-1-00001.m4s", "seg-1-00002.m4s"]
    .map((name) => ({ url: `/dash/${name}`, file: path.join(dashDir, name) })),
};
// 2 片 DASH 双轨 MPD：沿用夹具 MPD，只把呈现时长裁到 2 片。
const dashMatrixMpd = fs.readFileSync(path.join(dashDir, "dual-100.mpd"), "utf8")
  .replace(/mediaPresentationDuration="[^"]+"/, 'mediaPresentationDuration="PT20S"');
assert.match(dashMatrixMpd, /PT20S/);

// 矩阵小清单的预期产物：用夹具阶段打包的旧全量 remuxFmp4 在 Node 中独立计算，
// 浏览器流式导出必须逐字节一致。
const { remuxFmp4 } = await import(pathToFileURL(remuxBundle).href);
const readAllFiles = (files) => {
  const chunks = files.map((file) => fs.readFileSync(file));
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
};
const remuxExpectedOf = (parts) => {
  const out = remuxFmp4(readAllFiles(parts.video.map(({ file }) => file)), readAllFiles(parts.audio.map(({ file }) => file)));
  return { bytes: out.length, sha256: createHash("sha256").update(out).digest("hex") };
};
const hlsMatrixExpected = remuxExpectedOf(hlsMatrixParts);
const dashMatrixExpected = remuxExpectedOf(dashMatrixParts);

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
  id: `STREAM-REMUX-${row.action}-${row.phase}`.toUpperCase(),
  filename: `stream-remux-${row.action}-${row.phase}.m3u8`,
  matrix: true,
}));

// DASH 双轨：下载完成即自动合并导出，故障闸门必须在下载完成前布置（服务器扣住
// 末分片）；DASH 流式导出没有取消信号，因此覆盖 IDB 中断 / 配额不足 /
// Offscreen 退出 / 浏览器重启 / 回执丢失 / 原生下载中断，恢复走真实 UI「重新保存」。
const dashMatrixCases = [
  { phase: "stage-journal", action: "abort-idb" },
  { phase: "write", action: "quota" },
  { phase: "write", action: "offscreen-exit" },
  { phase: "writable", action: "browser-restart" },
  { phase: "receipt", action: "late-cancel" },
  { phase: "native", action: "interrupt" },
].map((row) => ({
  ...row,
  id: `DASH-REMUX-${row.action}-${row.phase}`.toUpperCase(),
  filename: `dash-remux-${row.action}-${row.phase}.mpd`,
  matrix: true,
  source: "dash",
}));

const functionalCases = [
  { id: "STREAM-REMUX-VOD", filename: "stream-remux-vod.m3u8" },
  { id: "STREAM-REMUX-PENDING", filename: "stream-remux-pending.m3u8", fault: "receipt" },
  { id: "STREAM-REMUX-REBUILD", filename: "stream-remux-rebuild.m3u8", fault: "staging" },
  ...matrixCases,
  ...dashMatrixCases,
];

// 容量档位来自夹具清单。
const capacityTiers = capacityMiB === null ? {} : Object.fromEntries(
  capacitySources.map((source) => {
    const key = `${source}-dual-${capacityMiB}`;
    const tier = manifest.tiers[key];
    assert.ok(tier, `夹具缺少档位 ${key}，请先运行夹具 --extend`);
    assert.ok(tier.segments > 0 && tier.bytes > 0 && tier.remuxExpected?.sha256, `${key} 缺少预期产物`);
    return [source, tier];
  }),
);
const capacityStem = capacityMiB === null ? null : `v05-remux-${capacityMiB}-${channel}`;

// ---------- 静态服务器 ----------
const segmentRequests = new Map();
const initRequests = new Map();
const routes = {};
const pageHtml = (url) => ({
  headers: { "content-type": "text/html; charset=utf-8" },
  body: `<!doctype html><script>fetch(${JSON.stringify(url)}).then((r) => { document.body.dataset.status = r.status; })</script>`,
});
/**
 * DASH 矩阵：下载完成即自动合并导出，故障闸门必须在下载完成前布置。
 * 静态服务器扣住两轨末分片（不响应），用例拿到 taskId、布置好闸门后再放行。
 */
const dashHolds = [];
function holdDashSegments(paths) {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  const state = { requested: 0, release: () => release() };
  dashHolds.push(state);
  for (const pathname of paths) {
    routes[pathname] = {
      async handler(_req, res) {
        state.requested += 1;
        await promise;
        const data = fs.readFileSync(path.join(FIX, pathname.slice(1)));
        res.writeHead(200, { "content-type": "video/mp4", "content-length": String(data.length) });
        res.end(data);
      },
    };
  }
  return state;
}
const m3u8Headers = { "content-type": "application/vnd.apple.mpegurl" };
if (capacityMiB !== null) {
  for (const source of capacitySources) {
    const url = source === "dash" ? `/dash/dual-${capacityMiB}.mpd` : `/hls/dual-${capacityMiB}.m3u8`;
    routes[`/e2e/remux-capacity-${source}.html`] = pageHtml(url);
  }
} else {
  for (const scenario of functionalCases) {
    const stem = path.parse(scenario.filename).name;
    if (scenario.source === "dash") {
      routes[`/e2e/${scenario.filename}.html`] = pageHtml(`/dash/${scenario.filename}`);
      routes[`/dash/${scenario.filename}`] = { headers: { "content-type": "application/dash+xml" }, body: dashMatrixMpd };
      continue;
    }
    // 主清单（EXT-X-MEDIA 音轨）→ 视频清单 + 音频清单（各自 EXT-X-MAP init.mp4）。
    routes[`/e2e/${scenario.filename}.html`] = pageHtml(`/hls/${scenario.filename}`);
    routes[`/hls/${scenario.filename}`] = {
      headers: m3u8Headers,
      body: [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="audio/${stem}.m3u8"`,
        '#EXT-X-STREAM-INF:BANDWIDTH=22100000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
        `${stem}-video.m3u8`,
        "",
      ].join("\n"),
    };
    routes[`/hls/${stem}-video.m3u8`] = { headers: m3u8Headers, body: playlistOf(hlsVideoPool, matrixPairs) };
    routes[`/hls/audio/${stem}.m3u8`] = { headers: m3u8Headers, body: playlistOf(hlsAudioPool, matrixPairs) };
  }
}

const staticServer = await startStaticServer({
  root: FIX,
  port: PORT,
  routes,
  onRequest(_request, pathname) {
    if (!pathname.startsWith("/hls/") && !pathname.startsWith("/dash/")) return;
    const isInit = /\/init(-\d)?\.(mp4|m4s)$/.test(pathname);
    if (!isInit && !pathname.endsWith(".m4s")) return;
    segmentRequests.set(pathname, (segmentRequests.get(pathname) ?? 0) + 1);
    if (isInit) initRequests.set(pathname, (initRequests.get(pathname) ?? 0) + 1);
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
async function capacitySampler(context, popup, source) {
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
  const opfs = { peakUsageBytes: 0, last: undefined, progress: {} };
  // 暂存生命周期按观察到的字段累计合并：单次采样可能落在写入中途或清理之前，
  // 只取最后一次快照会漏掉 close/remove 记录（导出很快时尤其明显）。
  function mergeProgress(progress) {
    for (const [name, item] of Object.entries(progress ?? {})) {
      const entry = (opfs.progress[name] ??= {});
      for (const [key, value] of Object.entries(item ?? {})) {
        if (key === "writtenBytes" || key === "fileBytes") entry[key] = Math.max(entry[key] ?? 0, value);
        else entry[key] ??= value;
      }
    }
    return opfs.progress;
  }
  const samples = path.join(REPORT_ROOT, `samples-remux-${source}-${capacityMiB}-${channel}-${runId}.ndjson`);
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
        mergeProgress(row.opfs.progress);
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
    // 报告落盘前再读一次暂存进度并合并，避免采样与报告组装之间的竞态漏掉清理记录。
    async stageProgress() {
      try {
        const current = await ensureTarget();
        mergeProgress(await current.evaluate("globalThis.__vdCapacityProgress ?? {}"));
      } catch { /* 目标已失效时退回累计观察结果 */ }
      return opfs.progress;
    },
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
  const matrixParts = [...hlsMatrixParts.video, ...hlsMatrixParts.audio];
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
    assert.ok(fetched.every((count) => count > 0), "应实际请求每个源分片（两轨 init + 媒体分片）");
    assert.ok((initRequests.get("/hls/init.mp4") ?? 0) > 0, "应实际请求视频 fMP4 初始化段");
    assert.ok((initRequests.get("/hls/audio/init.mp4") ?? 0) > 0, "应实际请求音频 fMP4 初始化段");
    const stored = await storedSegments(popup, taskId);
    assert.equal(stored.init.length, 1, "应恰有 1 个视频初始化段");
    assert.equal(stored.audioInit.length, 1, "应恰有 1 个音频初始化段");
    assert.deepEqual(stored.media.map(({ size }) => size), hlsMatrixParts.video.slice(1).map(({ file }) => fs.statSync(file).size));
    assert.deepEqual(stored.audio.map(({ size }) => size), hlsMatrixParts.audio.slice(1).map(({ file }) => fs.statSync(file).size));
    assert.equal(stored.init[0].size, fs.statSync(hlsMatrixParts.video[0].file).size);
    assert.equal(stored.audioInit[0].size, fs.statSync(hlsMatrixParts.audio[0].file).size);
    const assertSourceRetained = async () => {
      assert.equal(await getTaskId(popup, filename), taskId);
      assert.equal((await readTask())?.status, "completed");
      const now = await storedSegments(popup, taskId);
      assert.deepEqual(now.media.map(({ size }) => size), stored.media.map(({ size }) => size));
      assert.deepEqual(now.audio.map(({ size }) => size), stored.audio.map(({ size }) => size));
      assert.equal(now.init[0]?.size, stored.init[0].size);
      assert.equal(now.audioInit[0]?.size, stored.audioInit[0].size);
      assert.deepEqual(matrixParts.map(({ url }) => segmentRequests.get(url) ?? 0), fetched, "保存/恢复不得重拉源分片");
    };
    const send = (type, extra) => withinStreamTime(`${id} ${type}`, popup.evaluate(
      (message) => chrome.runtime.sendMessage(message), { type, taskId, engine: "hls", ...extra },
    ), timeout);
    const start = () => send("STREAM_ORIGINAL_TS", { format: "remux" });
    const waitNative = () => until(`${id} 原生下载完成`, async () => {
      const records = await newNative();
      assert.ok(records.length <= 1, JSON.stringify(records));
      assert.notEqual(records[0]?.state, "interrupted", JSON.stringify(records));
      return records[0]?.state === "complete" && records[0];
    }, timeout);
    const assertIntent = (intent, native) => {
      assert.ok(native.url.startsWith(`blob:${popup.url().split("/index.html")[0]}/`));
      assert.equal(intent.attemptUrl, native.url);
      assert.equal(intent.bytes, hlsMatrixExpected.bytes);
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
      return verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, hlsMatrixExpected);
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
      verifyNewFile(beforeDisk, pendingDisk, native, hlsMatrixExpected);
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
        taskId, nativeId: native.id, bytes: hlsMatrixExpected.bytes,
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
  const matrixParts = [...hlsMatrixParts.video, ...hlsMatrixParts.audio];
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
    assert.equal(stored.audioInit.length, 1);
    // 只把两轨媒体分片的写块长度作为 chunk-read 门闩：prepareVodRemux 会为去 CENC
    // 读取两个 init Blob，若把 init 长度也算进去会在暂存前误命中。
    const sizes = [...hlsMatrixParts.video.slice(1), ...hlsMatrixParts.audio.slice(1)]
      .map(({ file }) => fs.statSync(file).size);
    const assertSource = async () => {
      assert.equal((await readTask())?.status, "completed");
      const now = await storedSegments(popup, taskId);
      assert.deepEqual(now.media.map(({ size }) => size), stored.media.map(({ size }) => size));
      assert.deepEqual(now.audio.map(({ size }) => size), stored.audio.map(({ size }) => size));
      assert.equal(now.init.length, 1);
      assert.equal(now.audioInit.length, 1);
      assert.deepEqual(matrixParts.map(({ url }) => segmentRequests.get(url) ?? 0), fetched, "保存或恢复不得重拉分片");
    };
    const assertNoFile = async (records = []) => {
      assert.deepEqual(await newNative(), records);
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
    };
    const send = (type, extra) => withinStreamTime(`${id} ${type}`, popup.evaluate(
      (message) => chrome.runtime.sendMessage(message), { type, taskId, engine: "hls", ...extra },
    ), timeout);
    const start = () => send("STREAM_ORIGINAL_TS", { format: "remux" });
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
    // remux 的分片记录读取（getSegments）发生在 prepare 内，早于暂存日志落库。
    const beforeJournal = ["init-read", "segment-read", "prepare", "stage-directory"].includes(phase);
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
          assert.equal(atGate.bytes, hlsMatrixExpected.bytes);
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
    assert.equal(saved.bytes, hlsMatrixExpected.bytes);
    assert.match(saved.integrity ?? "", /MP4 ftyp\/styp\/moof 容器校验通过/);
    assert.deepEqual(await listStreamStages(popup), beforeStages);
    await assertSource();
    const file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, hlsMatrixExpected);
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
    const matrixParts = [...hlsMatrixParts.video, ...hlsMatrixParts.audio];
    const fetched = matrixParts.map(({ url }) => segmentRequests.get(url) ?? 0);
    assert.ok(fetched.every((count) => count > 0));
    const stored = await storedSegments(popup, taskId);
    assert.equal(stored.init.length, 1);
    assert.equal(stored.audioInit.length, 1);
    // 只把两轨媒体分片的写块长度作为 chunk-read 门闩：流式 remux 会先读
    // init Blob 重组头部，若把 init 长度也算进去会在暂存前误命中。
    const sizes = [...stored.media, ...stored.audio].map(({ size }) => size);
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
    const pending = send(popup, "STREAM_ORIGINAL_TS", { format: "remux" }).then((reply) => ({ reply }), (error) => ({ error }));
    await until(`${id} ${phase} 门闩`, async () => (await gate.evaluate("(({ hit }) => ({ hit }))(globalThis.__vdStreamMatrix)")).hit, timeout);
    const attempt = await until(`${id} 运行时尝试`, () => readAttempt(popup), timeout);
    assert.equal(attempt.mode, "stream");
    const atGate = (await readTask()).export;
    assert.equal(atGate?.status, "saving");
    assert.equal(atGate.streamStage, `${attempt.id}.mp4`);
    if (phase === "intent-journal") {
      assert.ok(atGate.attemptUrl?.startsWith("blob:"));
      assert.equal(atGate.bytes, hlsMatrixExpected.bytes);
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
      assert.equal(now.audioInit.length, 1);
      assert.deepEqual(now.media.map(({ size }) => size), stored.media.map(({ size }) => size));
      assert.deepEqual(now.audio.map(({ size }) => size), stored.audio.map(({ size }) => size));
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
      const retry = await send(nextPopup, "STREAM_ORIGINAL_TS", { format: "remux" });
      assert.equal(retry?.ok, true, JSON.stringify(retry));
      const saved = await waitRestored("重启后重试已保存", (state) => state?.status === "saved" && !state.streamStage);
      const records = (await nativeDownloads(nextPopup)).filter(({ id }) => !sessionIds.has(id));
      assert.equal(records.length, 1);
      const native = records[0];
      assert.equal(native.state, "complete");
      assert.equal(saved.chromeDownloadId, native.id);
      assert.equal(saved.attemptUrl, native.url);
      assert.equal(saved.bytes, hlsMatrixExpected.bytes);
      assert.match(saved.integrity ?? "", /MP4 ftyp\/styp\/moof 容器校验通过/);
      assert.deepEqual(await listStreamStages(nextPopup), beforeStages);
      await assertSource();
      const file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, hlsMatrixExpected);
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
      assert.equal((await send(nextPopup, "STREAM_ORIGINAL_TS", { format: "remux" }))?.ok, false);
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
  const file = path.join(REPORT_ROOT, `capacity-remux-${report.source}-${capacityMiB}-${channel}-${runId}.json`);
  assert.ok(!fs.existsSync(file), `容量报告已存在，不得覆盖：${file}`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ capacityReport: file, verdict: report.verdict }));
}

function persistedDashTask(popup, taskId) {
  return popup.evaluate((id) => new Promise((resolve, reject) => {
    const open = indexedDB.open("video-downloader-hls");
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.transaction.abort();
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("dashTasks", "readonly");
      const read = tx.objectStore("dashTasks").get(id);
      tx.oncomplete = () => { db.close(); resolve(read.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), taskId);
}

/** 首/尾音画同步：视频与音频各自首个/末个包的 PTS 差（音频 − 视频，毫秒）。 */
function avSyncOffsets(file) {
  const { packets } = JSON.parse(execFileSync(FFPROBE, [
    "-v", "error", "-show_packets", "-show_entries", "packet=codec_type,pts_time,duration_time", "-of", "json", file,
  ], { encoding: "utf8", maxBuffer: 256 * MiB, timeout: 1800000 }));
  const pick = (type) => packets.filter((packet) => packet.codec_type === type
    && packet.pts_time !== undefined && packet.pts_time !== "N/A");
  const video = pick("video");
  const audio = pick("audio");
  assert.ok(video.length > 0 && audio.length > 0, "媒体缺少视频或音频包");
  const end = (list) => Number(list.at(-1).pts_time) + Number(list.at(-1).duration_time ?? 0);
  return {
    startOffsetMs: (Number(audio[0].pts_time) - Number(video[0].pts_time)) * 1000,
    endOffsetMs: (end(audio) - end(video)) * 1000,
    videoPackets: video.length,
    audioPackets: audio.length,
  };
}

/** 单轨 fMP4 的首/尾包 PTS（秒）与包数。 */
function trackBounds(file) {
  const { packets } = JSON.parse(execFileSync(FFPROBE, [
    "-v", "error", "-show_packets", "-show_entries", "packet=pts_time,duration_time", "-of", "json", file,
  ], { encoding: "utf8", maxBuffer: 256 * MiB, timeout: 1800000 }));
  const list = packets.filter((packet) => packet.pts_time !== undefined && packet.pts_time !== "N/A");
  assert.ok(list.length > 0, "源轨没有可用媒体包");
  return {
    first: Number(list[0].pts_time),
    end: Number(list.at(-1).pts_time) + Number(list.at(-1).duration_time ?? 0),
    packets: list.length,
  };
}

async function runCapacityCase({ context, popup, source }) {
  const timeout = 1800000;
  const tierInfo = capacityTiers[source];
  const expected = { bytes: tierInfo.remuxExpected.bytes, sha256: tierInfo.remuxExpected.sha256 };
  const dash = source === "dash";
  const segmentUrl = (track, index) => (dash
    ? `/dash/seg-${track}-${String(index + 1).padStart(5, "0")}.m4s`
    : `${track === 0 ? "/hls" : "/hls/audio"}/seg-${String(index).padStart(5, "0")}.m4s`);
  const mediaUrls = [0, 1].flatMap((track) => Array.from({ length: tierInfo.segments }, (_, i) => segmentUrl(track, i)));
  const initUrls = dash ? ["/dash/init-0.m4s", "/dash/init-1.m4s"] : ["/hls/init.mp4", "/hls/audio/init.mp4"];
  const requestCounts = () => mediaUrls.map((url) => segmentRequests.get(url) ?? 0);
  const stem = `${capacityStem}-${source}`;
  const caseId = `REMUX-CAPACITY-${source.toUpperCase()}-${capacityMiB}MIB`;
  const referenceFile = path.join(FIX, tierInfo.reference.path);
  const beforeDisk = await streamDiskSnapshot();
  const previousIds = new Set((await nativeDownloads(popup)).map(({ id }) => id));
  const newNative = async () => (await nativeDownloads(popup)).filter(({ id }) => !previousIds.has(id));
  const beforeStages = await listStreamStages(popup);
  const page = await context.newPage();
  let sampler;
  let measurement;
  let fetchMs;
  let exportMs;
  let storageBefore;
  let stage;
  let file;
  let srcDir;
  const report = {
    format: "remux", source, caseId, runId, channel, capacityMiB, tier: `${source}-dual-${capacityMiB}`,
    distVersion, startedAt: new Date().toISOString(),
    fixture: {
      bytes: tierInfo.bytes, initBytes: tierInfo.initBytes, audioInitBytes: tierInfo.audioInitBytes,
      segments: tierInfo.segments, videoBytes: tierInfo.videoBytes, audioBytes: tierInfo.audioBytes,
      expected: { ...expected, headBytes: tierInfo.remuxExpected.headBytes },
      reference: { ...tierInfo.reference },
    },
    notes: [
      "双 fMP4 轨增量 remux：产物字节与 SHA-256 必须等于夹具阶段用旧全量 remuxFmp4 独立算出的预期产物",
      "音画同步：产物与源 fMP4 轨（按轨拼回）分别取首/尾视频、音频包 PTS 偏移，两者之差须小于 80ms；TS 参考偏移另行记录",
      "时长判据按视频/音频轨媒体时长与源参考比对；容器 format.duration 含源自带的编辑列表偏移，仅记录",
    ],
    errors: [],
  };
  try {
    await page.goto(`${BASE}/e2e/remux-capacity-${source}.html`, { waitUntil: "load" });
    await refreshFrom(popup, page);
    const card = popup.locator(".video-card").filter({ hasText: tierInfo.url });
    await card.getByLabel("文件名（不含扩展名）").fill(stem, { timeout });
    sampler = await capacitySampler(context, popup, source);
    // DASH 下载完成即自动导出：暂存观察补丁必须在下载开始前装好。
    await sampler.watchStage();
    await sampler.phase("fetch");
    const fetchStarted = Date.now();
    await card.locator(".download-btn:not(.live-record-btn)").click({ timeout });
    const taskId = await until("容量任务已创建", () => getTaskId(popup, tierInfo.url), timeout);
    const readTask = () => (dash ? persistedDashTask(popup, taskId) : persistedTask(popup, taskId));
    // DASH 下载完成即自动导出：以持久化状态为准切换采样相位，避免漏掉导出起点。
    const downloadDone = async () => {
      const end = Date.now() + timeout;
      do {
        const record = await readTask();
        if (record?.status === "failed") throw new Error(`下载失败：${record.error}`);
        if (record?.status === "completed" && (dash || record.export === undefined)) return record;
        await delay(50);
      } while (Date.now() < end);
      throw new Error("超时：容量任务下载完成");
    };
    await downloadDone();
    fetchMs = Date.now() - fetchStarted;
    if (dash) {
      await sampler.phase("export");
      exportMs = -Date.now();
    }
    if (!dash) await sampler.phase("source-check");
    storageBefore = await popup.evaluate(() => navigator.storage.estimate());
    const fetched = requestCounts();
    assert.equal(fetched.length, tierInfo.segments * 2);
    assert.ok(fetched.every((count) => count === 1), `每个媒体分片应恰请求 1 次：${JSON.stringify(fetched)}`);
    for (const url of initUrls) assert.equal(initRequests.get(url) ?? 0, 1, `${url} 应恰请求 1 次`);
    const assertSource = async () => {
      assert.equal((await readTask())?.status, "completed");
      const now = await storedSegments(popup, taskId);
      assert.equal(now.init.length, 1, "应恰有 1 个视频初始化段");
      assert.equal(now.audioInit.length, 1, "应恰有 1 个音频初始化段");
      assert.equal(now.other.length, 0, "不应存在其他类型分片");
      assert.equal(now.media.length, tierInfo.segments, "IDB 视频分片数应与清单一致");
      assert.equal(now.audio.length, tierInfo.segments, "IDB 音频分片数应与清单一致");
      assert.deepEqual(requestCounts(), fetched, "保存不得重拉源分片");
      return now;
    };
    const stored = await assertSource();
    const sum = (parts) => parts.reduce((total, part) => total + part.size, 0);
    assert.equal(stored.init[0].size, tierInfo.initBytes, "视频初始化段字节应等于夹具声明");
    assert.equal(stored.audioInit[0].size, tierInfo.audioInitBytes, "音频初始化段字节应等于夹具声明");
    // 夹具的 videoBytes/audioBytes 含各自初始化段，bytes 为两轨（含 init）总字节。
    assert.equal(sum(stored.media), tierInfo.videoBytes - tierInfo.initBytes, "IDB 视频媒体分片总字节应等于夹具声明");
    assert.equal(sum(stored.audio), tierInfo.audioBytes - tierInfo.audioInitBytes, "IDB 音频媒体分片总字节应等于夹具声明");
    assert.equal(sum(stored.all), tierInfo.bytes, "IDB 源分片总字节应等于夹具声明");

    if (!dash) {
      await sampler.phase("export");
      exportMs = -Date.now();
      // 真实 UI「保存原格式」：双 fMP4 轨走增量 remux 流式写入（与旧全量产物逐字节一致）。
      await card.locator(".hls-download-merge").click({ timeout });
    }
    const savedState = await until("容量任务已保存且暂存引用已清除", async () => {
      const record = await readTask();
      if (record?.export?.status === "failed") throw new Error(`导出失败：${record.export.error}`);
      return record?.status === "completed" && record.export?.status === "saved" && !record.export.streamStage && record;
    }, timeout).then((record) => record.export);
    exportMs += Date.now();
    stage = await sampler.stage();
    await sampler.phase("verify");
    assert.equal(stage?.bytes, expected.bytes, "实际 OPFS 暂存文件长度");
    assert.equal(savedState.bytes, expected.bytes);
    assert.equal(savedState.filename && path.basename(savedState.filename), `${stem}.mp4`);
    assert.match(savedState.integrity ?? "", /MP4 ftyp\/styp\/moof 容器校验通过/);

    const records = await newNative();
    assert.equal(records.length, 1, `原生下载新记录应恰好 1 条，实际 ${records.length}`);
    const native = records[0];
    assert.equal(native.state, "complete");
    file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, expected);
    assert.equal(savedState.chromeDownloadId, native.id);
    assert.equal(savedState.attemptUrl, native.url);
    await assertSource();
    const orphanStages = (await listStreamStages(popup)).filter((name) => !beforeStages.includes(name));
    assert.deepEqual(orphanStages, [], "导出后不得存在孤立暂存");
    const storageAfter = await popup.evaluate(() => navigator.storage.estimate());
    report.nativeDownloadCount = records.length;
    report.segments = tierInfo.segments * 2;
    report.segmentRequests = fetched;
    report.initRequests = initUrls.map((url) => initRequests.get(url) ?? 0);
    report.integrity = savedState.integrity;
    report.orphanStages = orphanStages;
    report.stages = await sampler.stageProgress();
    report.storageAfter = storageAfter;
    report.peakUsageBytes = sampler.opfs.peakUsageBytes;
    report.browserVersion = sampler.browserVersion;

    const outputFile = path.join(downloadsPath, file.name);
    const outputProbe = probe(outputFile, false);
    const video = outputProbe.streams.find((stream) => stream.codec_type === "video");
    const audio = outputProbe.streams.find((stream) => stream.codec_type === "audio");
    assert.equal(outputProbe.streams.length, 2, "双轨输出应恰有视频与音频两条轨道");
    assert.equal(video?.codec_name, "h264");
    assert.equal(audio?.codec_name, "aac");
    const duration = Number(outputProbe.format.duration);
    const expectedDuration = tierInfo.reference.duration;
    // 时长与音画同步都以真正的源 fMP4 轨为参考：按轨把 init + 媒体分片拼回临时文件。
    // TS 参考是 ffmpeg 重封装产物，容器/轨时长由 TS 估算得出会截断（音轨约 -0.19s），
    // 且已把源 elst 的合成偏移归零，只用于帧数对账，不作时长/同步判据。
    srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-remux-src-"));
    const sourceFiles = {};
    for (const [kind, track] of [["video", 0], ["audio", 1]]) {
      const parts = [initUrls[track], ...Array.from({ length: tierInfo.segments }, (_, i) => segmentUrl(track, i))];
      const file = path.join(srcDir, `${kind}.mp4`);
      const out = fs.openSync(file, "w");
      const buf = Buffer.alloc(8 * MiB);
      try {
        for (const url of parts) {
          const input = fs.openSync(path.join(FIX, url.slice(1)), "r");
          try {
            let n;
            while ((n = fs.readSync(input, buf, 0, buf.length, null)) > 0) fs.writeSync(out, buf, 0, n);
          } finally { fs.closeSync(input); }
        }
      } finally { fs.closeSync(out); }
      sourceFiles[kind] = file;
    }
    const tsProbe = probe(referenceFile, false);
    const tolerance = durationTolerance(tierInfo.segments);
    const trackDurations = {};
    for (const [kind, stream] of [["video", video], ["audio", audio]]) {
      const wanted = Number(probe(sourceFiles[kind], false).streams[0].duration);
      const tsStream = tsProbe.streams.find((item) => item.codec_type === kind);
      const actual = Number(stream.duration);
      trackDurations[kind] = { output: actual, reference: wanted, tsReference: Number(tsStream?.duration) };
      assert.ok(Math.abs(actual - wanted) <= tolerance,
        `${kind} 轨时长偏差超容差（${actual} vs 源 ${wanted}）`);
    }
    assert.ok(Math.abs(Number(video.duration) - expectedDuration) <= tolerance
      && Math.abs(Number(audio.duration) - expectedDuration) <= tolerance,
      `轨道时长与档位声明时长偏差超容差（${JSON.stringify(trackDurations)} vs ${expectedDuration}）`);
    const args = ["-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", "-progress", "pipe:1",
      "-i", outputFile, "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"];
    const decodeStarted = Date.now();
    const { stdout } = await promisify(execFile)(FFMPEG, args, { encoding: "utf8", timeout });
    assert.match(stdout, /^progress=end\s*$/m);
    const decodedFrames = Number([...stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]);
    const durationUs = Number([...stdout.matchAll(/^out_time_us=(\d+)/gm)].at(-1)?.[1]);
    assert.ok(decodedFrames > 0 && durationUs > 0);
    assert.equal(decodedFrames, tierInfo.reference.videoFrames, "完整解码视频帧数应与源参考一致");
    const audioProbe = JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-select_streams", "a:0", "-count_frames",
      "-show_entries", "stream=nb_read_frames", "-of", "json", outputFile], { encoding: "utf8", timeout }));
    const decodedAudioFrames = Number(audioProbe.streams?.[0]?.nb_read_frames);
    assert.equal(decodedAudioFrames, tierInfo.reference.audioFrames, "完整解码音频帧数应与源参考一致");
    const decode = { videoFrames: decodedFrames, audioFrames: decodedAudioFrames, durationUs, ms: Date.now() - decodeStarted };
    // 源视频 init 的 elst 带空编辑（合成延迟），TS 参考已把该偏移归零，
    // 因此音画同步同样以上面拼回的源 fMP4 轨为准，取首/尾 PTS。
    const bounds = {};
    for (const kind of ["video", "audio"]) bounds[kind] = trackBounds(sourceFiles[kind]);
    const sourceSync = {
      startOffsetMs: (bounds.audio.first - bounds.video.first) * 1000,
      endOffsetMs: (bounds.audio.end - bounds.video.end) * 1000,
      videoPackets: bounds.video.packets,
      audioPackets: bounds.audio.packets,
    };
    const avSync = {
      thresholdMs: 80,
      product: avSyncOffsets(outputFile),
      reference: sourceSync,
      tsReference: avSyncOffsets(referenceFile),
    };
    const startDelta = avSync.product.startOffsetMs - avSync.reference.startOffsetMs;
    const endDelta = avSync.product.endOffsetMs - avSync.reference.endOffsetMs;
    assert.ok(Math.abs(startDelta) < avSync.thresholdMs, `首包音画偏移 ${startDelta.toFixed(1)}ms 超阈值`);
    assert.ok(Math.abs(endDelta) < avSync.thresholdMs, `尾包音画偏移 ${endDelta.toFixed(1)}ms 超阈值`);
    avSync.startDeltaMs = Number(startDelta.toFixed(3));
    avSync.endDeltaMs = Number(endDelta.toFixed(3));
    report.output = {
      name: file.name, bytes: expected.bytes, sha256: expected.sha256, headBytes: tierInfo.remuxExpected.headBytes,
      streams: outputProbe.streams.map(({ codec_type, codec_name, width, height, sample_rate, channels }) =>
        ({ codec_type, codec_name, width, height, sample_rate, channels })),
      duration, trackDurations, decode, avSync,
    };
    measurement = await sampler.stop();
    report.memory = measurement;
    report.storage = {
      before: storageBefore, after: storageAfter, peakUsageBytes: sampler.opfs.peakUsageBytes,
      cleanup: "导出完成后暂存目录无新文件，原生下载目录恰 1 个新文件",
    };
    report.timings = { fetchMs, exportMs };
    report.verdict = "pass";
    check(caseId, "双 fMP4 轨增量 remux 流式保存 E2E", true, JSON.stringify({
      bytes: expected.bytes, sha256: expected.sha256, decode, avSync: { startDeltaMs: avSync.startDeltaMs, endDeltaMs: avSync.endDeltaMs },
    }));
  } catch (error) {
    report.errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
    report.verdict = "fail";
    throw error;
  } finally {
    measurement ??= await sampler?.stop();
    if (measurement) report.memory = measurement;
    report.timings ??= { fetchMs, exportMs };
    await page.close().catch(() => {});
    if (srcDir) fs.rmSync(srcDir, { recursive: true, force: true });
    if (report.output) {
      for (const name of listFiles(downloadsPath)) {
        if (!Object.hasOwn(beforeDisk, name)) fs.rmSync(path.join(downloadsPath, name));
      }
    }
    writeCapacityReport(report);
  }
}

// ---------- DASH 双轨矩阵用例（下载完成后自动导出，无取消接线） ----------
async function runDashCase({ context, popup, scenario, replace }) {
  const { id, filename, phase, action } = scenario;
  const timeout = 30000;
  const restartTimeout = 120000;
  const expected = dashMatrixExpected;
  const beforeDisk = await streamDiskSnapshot();
  const beforeStages = await listStreamStages(popup);
  let previousIds = new Set((await nativeDownloads(popup)).map(({ id: downloadId }) => downloadId));
  const page = await context.newPage();
  const hold = holdDashSegments(["/dash/seg-0-00002.m4s", "/dash/seg-1-00002.m4s"]);
  const mediaParts = [...dashMatrixParts.video, ...dashMatrixParts.audio]
    .filter(({ file }) => !path.basename(file).startsWith("init"));
  const mediaSizes = mediaParts.map(({ file }) => fs.statSync(file).size);
  const mediaUrls = mediaParts.map(({ url }) => url);
  // 同一批 DASH 分片 URL 在多个用例间共享，请求计数按用例增量对账。
  const requestsBefore = mediaUrls.map((url) => segmentRequests.get(url) ?? 0);
  const extensionId = new URL(popup.url()).hostname;
  let gate;
  let hook;
  let view = popup;
  let pageView = page;
  let taskId;
  const fresh = async () => (await nativeDownloads(view)).filter(({ id: downloadId }) => !previousIds.has(downloadId));
  const card = () => view.locator(".video-card").filter({ hasText: filename });
  const exportState = () => card().locator(".hls-download[data-dash-export]").getAttribute("data-dash-export");
  const waitExport = (label, states) => until(`${id} ${label}`, async () => {
    const value = await exportState();
    return states.includes(value) ? value : null;
  }, timeout);
  const readDash = () => persistedDashTask(view, taskId);
  const waitRecord = (label, predicate, limit = timeout) => until(`${id} ${label}`, async () => {
    const record = await readDash();
    return record?.status === "completed" && predicate(record.export) && record;
  }, limit);
  const send = (type, target = view, limit = timeout) => withinStreamTime(`${id} ${type}`, target.evaluate(
    (message) => chrome.runtime.sendMessage(message), { type, taskId },
  ), limit);
  const clickAction = (selector) => card().locator(selector).click({ timeout });
  const assertNoProduct = async () => {
    assert.deepEqual(await fresh(), [], "失败或中断的导出不得产生原生下载");
    assert.deepEqual(await streamDiskSnapshot(), beforeDisk, "失败或中断的导出不得落盘文件");
  };
  const assertSource = async () => {
    assert.equal((await readDash())?.status, "completed");
    const now = await storedSegments(view, taskId);
    assert.equal(now.init.length, 1);
    assert.equal(now.audioInit.length, 1);
    assert.deepEqual(now.media.map(({ size }) => size), mediaSizes.slice(0, 2));
    assert.deepEqual(now.audio.map(({ size }) => size), mediaSizes.slice(2));
    assert.deepEqual(mediaUrls.map((url) => (segmentRequests.get(url) ?? 0)),
      requestsBefore.map((count) => count + 1), "保存或恢复不得重拉分片");
  };
  const dispose = async () => {
    if (!gate) return;
    const current = gate;
    gate = undefined;
    try { await current.evaluate("globalThis.__vdStreamMatrix.dispose()"); }
    finally { await current.close(); }
  };
  const assertSaved = async (native, saved) => {
    assert.equal(native.state, "complete");
    assert.equal(saved.chromeDownloadId, native.id);
    assert.equal(saved.attemptUrl, native.url);
    assert.equal(saved.bytes, expected.bytes);
    assert.match(saved.integrity ?? "", /MP4 ftyp\/styp\/moof 容器校验通过/);
    assert.equal(path.basename(saved.filename ?? ""), `${path.parse(filename).name}.mp4`);
    assert.deepEqual(await listStreamStages(view), beforeStages, "保存后不得留下暂存");
    return verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, expected);
  };
  const finishSaved = async (label, exclude = new Set()) => {
    const saved = (await waitRecord(label, (state) => state?.status === "saved" && !state.streamStage)).export;
    const records = (await fresh()).filter(({ id: downloadId }) => !exclude.has(downloadId));
    assert.equal(records.length, 1, `应恰有 1 个原生下载，实际 ${records.length}`);
    const file = await assertSaved(records[0], saved);
    await assertSource();
    return { saved, native: records[0], file };
  };
  try {
    await pageView.goto(`${BASE}/e2e/${filename}.html`, { waitUntil: "load" });
    await refreshFrom(view, pageView);
    await card().getByLabel("文件名（不含扩展名）").fill(path.parse(filename).name, { timeout });
    if (action === "interrupt") {
      // 在原生决定文件名时取消，不替换 downloads API、文件名或 DownloadItem。
      await view.evaluate(() => {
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
    await card().locator(".download-btn:not(.live-record-btn)").click({ timeout });
    // 最后两片被扣住：下载未完成，自动导出尚未开始，故障闸门可以先就位。
    await until(`${id} 末分片已扣住`, () => hold.requested >= 2, timeout);
    taskId = await until(`${id} 任务已创建`, () => getTaskId(view, filename), timeout);
    const [document] = await offscreenContexts(view);
    assert.ok(document?.documentId);
    if (action === "late-cancel") {
      // DASH 流式导出没有取消接线：以「原生回执丢失」覆盖 receipt 相位。
      hook = await holdExportReceipt(context, view, document.documentUrl, taskId, true);
      await hook.evaluate(hook.expression);
    } else if (action !== "interrupt") {
      gate = await armStreamMatrixGate(context, view, document.documentUrl, {
        taskId, phase, action, sizes: chunkSizes(mediaSizes), store: "dashTasks",
      });
    }
    console.log(`[INJECT] ${id} task=${taskId}: ${phase}/${action}；放行末分片触发真实自动导出（仅指定边界注入）`);
    hold.release();
    await waitRecord("下载完成", () => true);
    const hitGate = () => until(`${id} ${phase} 门闩`, () => gate.evaluate("(({ hit }) => ({ hit }))(globalThis.__vdStreamMatrix)"), timeout)
      .then(({ hit }) => hit);
    if (action === "late-cancel") {
      await waitExport("原生结果待确认", ["unknown"]);
      const pending = (await waitRecord("待确认已落库", (state) => state?.status === "unknown")).export;
      assert.equal((await readDash()).export.streamStage, pending.streamStage);
      assert.ok((await listStreamStages(view)).includes(pending.streamStage), "待确认期间暂存必须保留");
      const [native, ...rest] = await fresh();
      assert.equal(native?.state, "complete");
      assert.deepEqual(rest, []);
      assert.equal(pending.attemptUrl, native.url);
      const file = verifyNewFile(beforeDisk, await streamDiskSnapshot(), native, expected);
      await clickAction(".hls-download-confirm-save");
      const saved = (await waitRecord("确认后保存完成", (state) => state?.status === "saved" && !state.streamStage)).export;
      assert.deepEqual(await fresh(), [native], "确认不得重复下载");
      assert.equal(saved.chromeDownloadId, native.id);
      assert.ok(!(await listStreamStages(view)).includes(pending.streamStage), "确认后暂存必须清理");
      await assertSource();
      check(id, "DASH 回执丢失进入待确认，确认结果后不重复下载且清理暂存", true, JSON.stringify({
        taskId, phase, nativeId: native.id, file,
      }));
    } else if (action === "abort-idb" || action === "quota") {
      const hit = await hitGate();
      assert.equal(hit.phase, phase);
      // quota 门闩直接抛错，命中时失败处理可能已清理暂存并清除引用。
      if (action === "quota") assert.match(hit.stage ?? "", /\.mp4$/);
      await dispose();
      // 暂存登记失败会回滚导出状态（视图显示可重新保存），配额不足则记录 failed。
      await card().locator(".hls-download-retry-save").waitFor({ timeout });
      const failed = (await waitRecord("导出未成功落库", (state) => state === undefined
        || (state.status === "failed" && !state.streamStage))).export;
      if (action === "quota") assert.match(failed.error ?? "", /空间不足.*源分片已保留/);
      else assert.equal(failed, undefined);
      await assertNoProduct();
      assert.deepEqual(await listStreamStages(view), beforeStages, "失败后不得留下暂存");
      await assertSource();
      await clickAction(".hls-download-retry-save");
      const { file, native } = await finishSaved("重试保存完成");
      check(id, `DASH ${action === "quota" ? "配额不足" : "暂存登记中断"}不误报成功，UI 重试仅落盘一份`, true, JSON.stringify({
        taskId, phase, nativeId: native.id, file,
      }));
    } else if (action === "offscreen-exit") {
      const hit = await hitGate();
      assert.equal(hit.phase, phase);
      const writing = (await readDash()).export;
      assert.equal(writing.status, "saving");
      assert.equal(writing.streamStage, hit.stage);
      assert.equal(writing.attemptUrl, undefined);
      assert.ok((await listStreamStages(view)).includes(hit.stage));
      await assertNoProduct();
      // 不释放旧门闩：销毁真实文档，在途写入随进程消失。
      await gate.close();
      gate = undefined;
      await context.serviceWorkers().at(-1).evaluate(async () => {
        await chrome.offscreen.closeDocument();
        if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({
          url: "offscreen.html", reasons: ["BLOBS"], justification: "E2E recovery after interrupted dash remux write",
        });
      });
      const [next] = await offscreenContexts(view);
      assert.ok(next?.documentId && next.documentId !== document.documentId);
      const failed = (await waitRecord("重建后清理未完成暂存", (state) => state?.status === "failed" && !state.streamStage)).export;
      assert.match(failed.error ?? "", /暂存未完成.*源分片已保留/);
      await assertNoProduct();
      assert.deepEqual(await listStreamStages(view), beforeStages);
      await assertSource();
      await clickAction(".hls-download-retry-save");
      const { file, native } = await finishSaved("重试保存完成");
      check(id, "DASH 写入期 Offscreen 重建清理暂存，重试仅落盘一份", true, JSON.stringify({
        taskId, phase, nativeId: native.id, file,
      }));
    } else if (action === "interrupt") {
      await waitExport("原生中断已落库", ["failed"]);
      const cancelResult = await view.evaluate(() => globalThis.__vdStreamNativeCancel);
      assert.ok(cancelResult?.id !== undefined && !cancelResult.error, JSON.stringify(cancelResult));
      const [interrupted, ...rest] = await fresh();
      assert.equal(interrupted?.state, "interrupted");
      assert.equal(interrupted.id, cancelResult.id);
      assert.deepEqual(rest, []);
      const failed = (await readDash()).export;
      assert.equal(failed.chromeDownloadId, cancelResult.id);
      assert.deepEqual(await streamDiskSnapshot(), beforeDisk);
      assert.deepEqual(await listStreamStages(view), beforeStages);
      await assertSource();
      await clickAction(".hls-download-retry-save");
      // 中断的那条原生记录保留在历史中，重试只允许再产生 1 条完整下载。
      const { file, native } = await finishSaved("重试保存完成", new Set([cancelResult.id]));
      check(id, "DASH 原生下载中断不误报成功，UI 重试仅落盘一份", true, JSON.stringify({
        taskId, phase, interruptedId: cancelResult.id, nativeId: native.id, file,
      }));
    } else if (action === "browser-restart") {
      const hit = await hitGate();
      assert.equal(hit.phase, phase);
      const writing = (await readDash()).export;
      assert.equal(writing.status, "saving");
      assert.equal(writing.streamStage, hit.stage);
      assert.equal(writing.attemptUrl, undefined);
      assert.ok((await listStreamStages(view)).includes(hit.stage));
      await assertNoProduct();
      const stageName = writing.streamStage;
      // 彻底退出：整个浏览器进程树关闭，门闩与在途导出随进程消失。
      await pageView.close();
      await context.close();
      gate = undefined;
      const relaunched = channel === "chrome" ? await launchChromeStable() : await launchExtension({
        dist: DIST, browsersPath: path.join(ROOT, ".pw-browsers"), userDataDir, downloadsPath,
        channel: channels[selected],
      });
      assert.equal(relaunched.extensionId, extensionId, "同一 profile 重开后扩展 ID 必须一致");
      const nextContext = relaunched.context;
      const nextPopup = await openPopup(nextContext, relaunched.extensionId);
      replace({ context: nextContext, popup: nextPopup });
      await setDownloadBehavior(nextContext, nextPopup);
      view = nextPopup;
      pageView = await nextContext.newPage();
      await pageView.goto(`${BASE}/e2e/${filename}.html`, { waitUntil: "load" });
      await refreshFrom(nextPopup, pageView);
      // 重启后原生下载 ID 从新会话重新分配：以重启后的记录为基线。
      previousIds = new Set((await nativeDownloads(nextPopup)).map(({ id: downloadId }) => downloadId));
      // 重启后 Offscreen 不会自动创建：持久化记录仍为 saving + 暂存引用。
      const restored = await until(`${id} 重启后记录待恢复`, async () => {
        const record = await readDash();
        return record?.export?.status === "saving" && record;
      }, restartTimeout).then((record) => record.export);
      assert.equal(restored.streamStage, stageName);
      assert.ok((await listStreamStages(nextPopup)).includes(stageName));
      await assertSource();
      await assertNoProduct();
      // 真实用户路径：点「确认保存结果」创建 Offscreen 并触发暂存恢复。
      const wake = await send("CONFIRM_DASH_EXPORT", nextPopup);
      assert.equal(wake?.ok, true, JSON.stringify(wake));
      const failed = (await waitRecord("重启后清理未完成暂存", (state) => state?.status === "failed" && !state.streamStage, restartTimeout)).export;
      assert.match(failed.error ?? "", /暂存未完成.*源分片已保留/);
      assert.deepEqual(await listStreamStages(nextPopup), beforeStages);
      await assertSource();
      await assertNoProduct();
      const retry = await send("EXPORT_DASH_DOWNLOAD", nextPopup);
      assert.equal(retry?.ok, true, JSON.stringify(retry));
      const { file, native } = await finishSaved("重启后重试保存完成");
      check(id, "DASH 浏览器彻底重启后清理未完成暂存，重试仅落盘一份", true, JSON.stringify({
        taskId, phase, nativeId: native.id, file,
      }));
    } else {
      throw new Error(`未覆盖的 DASH 用例：${action}/${phase}`);
    }
  } finally {
    await view.evaluate(() => globalThis.__vdStreamRemoveListener?.()).catch(() => {});
    await dispose();
    await hook?.close().catch(() => {});
    await pageView.close().catch(() => {});
  }
}

// ---------- 主流程 ----------
let session;
const matrixReportPath = capacityMiB === null
  ? path.join(REPORT_ROOT, `matrix-remux-${channel}-${runId}.json`)
  : undefined;
try {
  console.log(`channel=${selected}; dist=${DIST}; fixture=${FIX}; reports=${REPORT_ROOT}; downloads=${downloadsPath}`);
  session = await launch();
  let popup = await openPopup(session.context, session.extensionId);
  await setDownloadBehavior(session.context, popup);
  const only = (process.env.VD_FMP4_ONLY ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const scenarios = (capacityMiB === null ? functionalCases
    : capacitySources.map((source) => ({ id: `REMUX-CAPACITY-${source.toUpperCase()}-${capacityMiB}MIB`, mode: "capacity", source })))
    .filter((scenario) => only.length === 0 || only.includes(scenario.id));
  for (const scenario of scenarios) {
    const id = scenario.id;
    try {
      if (scenario.mode === "capacity") {
        await runCapacityCase({ context: session.context, popup, source: scenario.source });
      } else if (scenario.matrix && scenario.source === "dash") {
        await runDashCase({
          context: session.context, popup, scenario,
          replace: (next) => { session.context = next.context; popup = next.popup; },
        });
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
      check(id, "双 fMP4 轨增量 remux 流式保存 E2E", false, error.stack ?? String(error));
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
