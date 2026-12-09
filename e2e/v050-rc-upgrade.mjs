#!/usr/bin/env node
/**
 * P1/P3: node e2e/v050-rc-upgrade.mjs <clean-tag-worktree>/dist [candidate-dist]
 * Prepare baseline with git worktree add --detach <worktree> v0.4.0, npm ci, npm run build.
 * E2E_CHANNEL=chrome|msedge (default: both); VD_RC_DIST also overrides candidate dist.
 * VD_RC_REPORT_ROOT / VD_RC_P0_REPORT / FFMPEG / FFPROBE / VD_FFMPEG_BIN are optional.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { startStaticServer, closeServer, launchExtension, openPopup, refreshFrom } from "./lib.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TAG = "8afa9329395128dc592e5d878adf3a18154e885a";
const require = createRequire(import.meta.url);
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
const runRoot = path.resolve(process.env.VD_RC_REPORT_ROOT || path.join(ROOT, "e2e", "media", "reports"), `rc-upgrade-${runId}`);
fs.mkdirSync(runRoot, { recursive: true });
console.log(`P1/P3 evidence: ${runRoot}`);
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fingerprint = (file) => {
  const bytes = fs.readFileSync(file);
  return { bytes: bytes.length, sha256: sha(bytes) };
};
const logLine = (file, item) => fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...item }) + "\n");
function cmd(file, args, { cwd = ROOT, log } = {}) {
  const result = spawnSync(file, args, { cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  if (log) fs.writeFileSync(log, JSON.stringify({ file, args, cwd, ...result }, null, 2));
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${file} ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}
function tool(name) {
  const bin = process.env.VD_FFMPEG_BIN || (process.platform === "win32" ? "D:\\Temp\\lu\\vd-ffmpeg\\ffmpeg-9.1-essentials_build\\bin" : "");
  const exe = path.join(bin, `${name}${process.platform === "win32" ? ".exe" : ""}`);
  return process.env[name.toUpperCase()] || (bin && fs.existsSync(exe) ? exe : name);
}
const ffmpeg = tool("ffmpeg");
const ffprobe = tool("ffprobe");
function buildInfo(dir) {
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort().map((file) => ({ file, ...fingerprint(path.join(dir, file)) }));
  const { version, version_name: versionName } = readJson(path.join(dir, "manifest.json"));
  return { dir, version, versionName, treeSha256: sha(JSON.stringify(files)), files };
}
const sameBuild = (dir, expected) => assert.equal(buildInfo(dir).treeSha256, expected.treeSha256);
async function until(label, read, timeout = 20_000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(150);
  } while (Date.now() < end);
  throw new Error(`超时：${label}`);
}

// A single readonly transaction captures task and Blob references together. No schema creation or writes.
function idb(popup, id) {
  return popup.evaluate((taskId) => new Promise((resolve, reject) => {
    const req = indexedDB.open("video-downloader-hls");
    req.onupgradeneeded = () => req.transaction.abort();
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(["liveTasks", "segments"], "readonly");
      const task = tx.objectStore("liveTasks").get(taskId);
      const parts = tx.objectStore("segments").index("taskId").getAll(taskId);
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.oncomplete = async () => {
        db.close();
        try {
          const segments = await Promise.all(parts.result.map(async ({ blob, ...meta }) => ({
            ...meta, blobSize: blob.size, sha256: Array.from(new Uint8Array(
              await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
            ), (byte) => byte.toString(16).padStart(2, "0")).join(""),
          })));
          resolve({ dbVersion: db.version, task: task.result ?? null, segments });
        } catch (error) { reject(error); }
      };
    };
  }), id);
}
const downloads = (popup) => popup.evaluate(async () => (await chrome.downloads.search({})).sort((a, b) => a.id - b.id));
function downloadFingerprint(items, dir) {
  return items.filter((item) => item.state === "complete").map((item) => {
    const relative = path.relative(dir, item.filename);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), item.filename);
    return { id: item.id, file: item.filename, ...fingerprint(item.filename) };
  });
}
function nativeIdentity(items) {
  // Compare durable evidence. Browser-derived fields (e.g. estimatedEndTime) aren't history keys.
  return items.map(({ id, url, finalUrl, filename, state, exists, bytesReceived, totalBytes, fileSize, startTime, endTime }) =>
    ({ id, url, finalUrl, filename, state, exists, bytesReceived, totalBytes, fileSize, startTime, endTime }));
}
const stableTask = ({ task }) => {
  assert.ok(task);
  const { taskId, sourceUrl, playlistUrl, filenameStem, status, video, segments, bytes, startedAt, stopReason } = task;
  return { taskId, sourceUrl, playlistUrl, filenameStem, status, video, segments, bytes, startedAt, stopReason };
};
const mediaPath = (url) => /^\/(stream\.m3u8|init\.mp4|seg-\d+\.m4s)$/.test(url);

async function run(channel, linkage) {
  const dir = path.join(runRoot, channel);
  const buildDir = path.join(dir, "extension");
  const profile = path.join(dir, "profile");
  const downloadsDir = path.join(dir, "downloads");
  const mediaDir = path.join(dir, "source");
  fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
  fs.mkdirSync(mediaDir);
  fs.mkdirSync(downloadsDir);
  fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({
    download: { default_directory: downloadsDir, prompt_for_download: false },
  }));
  const reportFile = path.join(dir, "report.json");
  const log = (event, details = {}) => logLine(path.join(dir, "events.ndjson"), { event, ...details });
  const report = { channel, profile, buildDir, downloadsDir, mediaDir, linkage: path.join(runRoot, "build-linkage.json"), pass: false };
  let context, popup, server, ff, browserPid, taskId, phase = "prepare", blocked = false;
  const requests = [];
  const counts = () => Object.fromEntries([...new Set(requests.filter(mediaPath))].sort()
    .map((key) => [key, requests.filter((url) => url === key).length]));
  const archive = async (label) => {
    const history = await downloads(popup);
    const snapshot = { ...(await idb(popup, taskId)), history, disk: downloadFingerprint(history, downloadsDir), requests: counts() };
    json(path.join(dir, `${label}.json`), snapshot);
    return snapshot;
  };
  const attachLogs = (page) => {
    page.on("console", (msg) => log("console", { level: msg.type(), message: msg.text(), url: page.url() }));
    page.on("pageerror", (error) => log("pageerror", { stack: error.stack, url: page.url() }));
    page.on("requestfailed", (req) => log("requestfailed", { url: req.url(), failure: req.failure() }));
  };
  async function launch(build) {
    const env = await launchExtension({ dist: buildDir, userDataDir: profile, channel, downloadsPath: downloadsDir,
      browsersPath: path.join(ROOT, ".pw-browsers") });
    context = env.context;
    context.setDefaultTimeout(20_000);
    context.on("page", attachLogs);
    const attachWorker = (w) => w.on("console", (m) => log("sw-console", { level: m.type(), message: m.text() }));
    context.on("serviceworker", attachWorker);
    for (const w of context.serviceWorkers()) attachWorker(w);
    // 监视 Offscreen 目标生命周期：附着到 offscreen 目标抓 JS 异常与崩溃证据。
    const watch = await context.browser().newBrowserCDPSession();
    const targetUrls = new Map();
    const attached = new Set();
    const parsedScripts = [];
    const sendTo = (targetId, method, params = {}) => watch.send("Target.sendMessageToTarget",
      { targetId, message: JSON.stringify({ id: 1, method, params }) }).catch(() => {});
    watch.on("Target.targetCreated", async ({ targetInfo }) => {
      targetUrls.set(targetInfo.targetId, targetInfo.url);
      log("target-created", { targetId: targetInfo.targetId, type: targetInfo.type, url: targetInfo.url });
      if (targetInfo.url.includes("offscreen.html") && !attached.has(targetInfo.targetId)) {
        attached.add(targetInfo.targetId);
        await watch.send("Target.attachToTarget", { targetId: targetInfo.targetId, flatten: false })
          .catch((error) => log("attach-error", { message: String(error) }));
        await sendTo(targetInfo.targetId, "Runtime.enable");
        await sendTo(targetInfo.targetId, "Log.enable");
      }
      // SW 目标：Debugger.scriptParsed 列出运行中 SW 实际加载的脚本，核对是否为修复后的 chunk。
      if (targetInfo.type === "service_worker" && targetInfo.url.includes("service-worker-loader") && !attached.has(targetInfo.targetId)) {
        attached.add(targetInfo.targetId);
        await watch.send("Target.attachToTarget", { targetId: targetInfo.targetId, flatten: false })
          .catch((error) => log("attach-error", { message: String(error) }));
        await sendTo(targetInfo.targetId, "Debugger.enable");
        await sendTo(targetInfo.targetId, "Runtime.enable");
      }
    });
    watch.on("Target.targetDestroyed", ({ targetId }) => {
      const url = targetUrls.get(targetId);
      if (url?.includes("offscreen")) log("offscreen-target-destroyed", { targetId, url });
    });
    watch.on("Target.targetCrashed", ({ targetId }) => log("target-crashed", { targetId, url: targetUrls.get(targetId) }));
    watch.on("Target.receivedMessageFromTarget", ({ targetId, message }) => {
      const inner = JSON.parse(message);
      if (inner.method === "Runtime.exceptionThrown") log("target-exception", { targetId, url: targetUrls.get(targetId), details: inner.params });
      else if (inner.method === "Log.entryAdded") log("offscreen-log", { targetId, entry: inner.params?.entry });
      else if (inner.method === "Inspector.targetCrashed") log("offscreen-crashed", { targetId });
      else if (inner.method === "Debugger.scriptParsed" && inner.params?.url?.startsWith("chrome-extension://")) {
        parsedScripts.push({ at: Date.now(), url: inner.params.url });
        log("sw-script", { targetId, url: inner.params.url, hash: inner.params.hash });
      }
    });
    await watch.send("Target.setDiscoverTargets", { discover: true });
    await watch.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: false }).catch(() => {});
    const cd = await context.browser().newBrowserCDPSession();
    try {
      const { processInfo } = await cd.send("SystemInfo.getProcessInfo");
      browserPid = processInfo.find((p) => p.type === "browser")?.id;
      assert.ok(browserPid, "CDP 未报告浏览器 PID");
      const browser = await cd.send("Browser.getVersion");
      await cd.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsDir });
      popup = await openPopup(context, env.extensionId);
      const runtime = await popup.evaluate(() => {
        const { version, version_name: versionName } = chrome.runtime.getManifest();
        return { id: chrome.runtime.id, version, versionName, userAgent: navigator.userAgent };
      });
      report[phase] = { browser, browserPid, runtime, swScripts: parsedScripts };
      log("launched", { phase, ...report[phase] });
      assert.equal(runtime.id, env.extensionId);
      assert.equal(runtime.version, build.version);
      assert.equal(runtime.versionName, build.versionName);
      return runtime;
    } finally { await cd.detach().catch(() => {}); }
  }
  async function fullClose() {
    const pid = browserPid;
    await context.close();
    context = undefined;
    popup = undefined;
    await until(`浏览器 PID ${pid} 完整退出`, () => {
      try { process.kill(pid, 0); return false; }
      catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }, 10_000);
    log("browser-exited", { phase, pid });
  }
  try {
    const marker = Buffer.from(`Real browser download before extension upgrade: ${runId} ${channel}\n`);
    const ffLog = fs.openSync(path.join(dir, "ffmpeg-live.log"), "w");
    const args = ["-hide_banner", "-loglevel", "info", "-nostdin", "-re", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "50", "-map", "0:v", "-map", "1:a",
      "-c:v", "libx264", "-preset", "veryfast", "-g", "25", "-keyint_min", "25", "-sc_threshold", "0", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-f", "hls", "-hls_time", "1", "-hls_list_size", "6", "-hls_flags", "temp_file",
      "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "seg-%03d.m4s", "stream.m3u8"];
    ff = spawn(ffmpeg, args, { cwd: mediaDir, stdio: ["ignore", ffLog, ffLog], windowsHide: true });
    fs.closeSync(ffLog);
    ff.on("error", (error) => log("ffmpeg-error", { stack: error.stack }));
    ff.on("exit", (code, signal) => log("ffmpeg-exit", { code, signal }));
    log("ffmpeg-start", { ffmpeg, args });
    server = await startStaticServer({ root: mediaDir, port: 0, routes: {
      "/record": { headers: { "content-type": "text/html" }, body: fs.readFileSync(path.join(ROOT, "e2e", "v032f-test.html")) },
      "/history": { headers: { "content-type": "text/html; charset=utf-8" }, body: '<a href="/predates-upgrade.txt">下载旧版证据文件</a>' },
      "/predates-upgrade.txt": { headers: { "content-type": "text/plain", "content-disposition": 'attachment; filename="predates-upgrade.txt"' }, body: marker },
      "/stream.m3u8": { handler(_req, res) {
        if (blocked) return res.writeHead(410).end();
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" });
        res.end(fs.readFileSync(path.join(mediaDir, "stream.m3u8")));
      } },
    }, onRequest(req, url) {
      requests.push(url);
      logLine(path.join(dir, "http.ndjson"), { event: "request", phase, url, method: req.method, range: req.headers.range });
    }, onResponse({ url, status, bytes, sha256 }) {
      logLine(path.join(dir, "http.ndjson"), { event: "response", phase, url, status, bytes, sha256 });
    } });
    const base = `http://localhost:${server.address().port}`;
    fs.cpSync(linkage.baseline.dir, buildDir, { recursive: true });
    sameBuild(buildDir, linkage.baseline);
    phase = "old";
    const old = await launch(linkage.baseline);
    const history = await context.newPage();
    await history.goto(`${base}/history`);
    await history.getByRole("link", { name: "下载旧版证据文件" }).click();
    const historic = await until("旧版原生下载完成", async () => (await downloads(popup)).find((item) => item.state === "complete"));
    assert.equal(historic.url, `${base}/predates-upgrade.txt`);
    assert.equal(fingerprint(historic.filename).sha256, sha(marker));
    await history.close();
    await until("直播清单含至少三个分片", () => {
      const file = path.join(mediaDir, "stream.m3u8");
      if (!fs.existsSync(file)) return false;
      const text = fs.readFileSync(file, "utf8");
      return !text.includes("#EXT-X-ENDLIST") && (text.match(/\.m4s/g) ?? []).length >= 3;
    });
    const page = await context.newPage();
    await page.goto(`${base}/record`);
    await page.waitForFunction(() => document.querySelector("#result")?.textContent.includes("#EXT-X-MAP"));
    await refreshFrom(popup, page);
    const card = popup.locator(".video-card").filter({ hasText: "/stream.m3u8" });
    const stem = `legacy-fmp4-${channel}`;
    await card.getByLabel("文件名（不含扩展名）").fill(stem);
    await card.locator(".live-record-btn").click();
    const recording = card.locator('[data-live-status="recording"]');
    taskId = await recording.getAttribute("data-live-task");
    assert.ok(taskId);
    report.taskId = taskId;
    await until("旧版至少持久化三片", async () => (await idb(popup, taskId)).task?.segments >= 3);
    await card.getByRole("button", { name: "停止录制", exact: true }).click();
    await card.locator('[data-live-status="stopped"]').waitFor();
    await popup.screenshot({ path: path.join(dir, "old-stopped.png"), fullPage: true });
    await page.close();
    const before = await archive("before-upgrade");
    assert.equal(before.task.status, "stopped");
    assert.equal(before.task.stopReason, "user");
    assert.equal(before.task.filenameStem, stem);
    assert.ok(!before.task.volumes && !before.task.export && !before.task.audio);
    assert.equal(before.history.length, 1);
    assert.equal(before.disk.length, 1);
    const init = before.segments.filter((row) => row.type === "init");
    assert.equal(init.length, 1);
    assert.equal(init[0].index, "init");
    assert.equal(init[0].uri, `${base}/init.mp4`);
    assert.ok(before.requests["/init.mp4"] >= 1);
    const mediaPaths = Object.keys(before.requests).filter((key) => /^\/seg-\d+\.m4s$/.test(key))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    assert.ok(mediaPaths.length >= 3);
    assert.equal(before.task.segments, mediaPaths.length);
    assert.equal(before.segments.length, 1 + mediaPaths.length);
    const records = before.task.video.index.records;
    assert.equal(records.length, mediaPaths.length);
    assert.deepEqual(records.map((r) => new URL(r.fragment.uri).pathname).sort(), [...mediaPaths].sort());
    assert.ok(records.every((r) => r.segment.map?.uri === `${base}/init.mp4`));
    const sourcePaths = ["/init.mp4", ...mediaPaths];
    for (const key of sourcePaths) {
      const rows = before.segments.filter((row) => row.uri === `${base}${key}`);
      assert.equal(rows.length, 1, key);
      const expected = fingerprint(path.join(mediaDir, key.slice(1)));
      assert.ok(rows[0].blobSize > 0, key);
      assert.equal(rows[0].size, expected.bytes, key);
      assert.deepEqual({ bytes: rows[0].blobSize, sha256: rows[0].sha256 }, expected, key);
    }
    const assembled = path.join(dir, "expected-from-http-source.mp4");
    fs.writeFileSync(assembled, Buffer.concat(sourcePaths.map((key) => fs.readFileSync(path.join(mediaDir, key.slice(1))))));
    report.expected = { file: assembled, sourcePaths, ...fingerprint(assembled) };
    phase = "old-close";
    await fullClose();
    report.closedRequests = counts();
    assert.deepEqual(report.closedRequests, before.requests);
    assert.deepEqual(downloadFingerprint(before.history, downloadsDir), before.disk, "旧版退出后历史文件仍在磁盘");
    blocked = true;
    // Chromium 对 unpacked 扩展会跨「替换文件 + 重启」复用 SW ScriptCache（Debugger.scriptParsed 证实运行旧 chunk）。
    // 清除 SW 注册与脚本缓存（不含扩展 IDB / 下载历史），让 SW 按新 manifest 重新注册取脚本；
    // 只删 ScriptCache 会使注册库引用悬空导致 SW 启动崩溃，必须整目录清除。
    const swStore = path.join(profile, "Default", "Service Worker");
    if (fs.existsSync(swStore)) {
      fs.rmSync(swStore, { recursive: true, force: true });
      log("sw-store-cleared", { path: swStore });
    }
    fs.renameSync(buildDir, path.join(dir, "old-build"));
    fs.cpSync(linkage.candidate.dir, buildDir, { recursive: true });
    sameBuild(buildDir, linkage.candidate);
    log("replaced-extension-files", { buildDir, profile });
    phase = "candidate";
    const candidate = await launch(linkage.candidate);
    assert.equal(candidate.id, old.id);
    assert.notEqual(candidate.version, old.version);
    const candidateChunk = linkage.candidate.files.find((f) => /^assets\/background\.ts-.*\.js$/.test(f.file)).file;
    await until("候选版运行新 SW chunk", () =>
      (report.candidate.swScripts || []).some((s) => s.url.endsWith(candidateChunk)));
    // Recovery is through the real global task UI on a new extension tab, without revisiting source.
    const row = popup.locator(`.download-task[data-task-kind="hls-live"][data-task-id="${taskId}"]`);
    await row.locator('[data-live-status="stopped"]').waitFor();
    assert.equal(await row.locator(".download-task-url").innerText(), before.task.sourceUrl);
    const recovered = await archive("after-upgrade-before-export");
    assert.deepEqual(stableTask(recovered), stableTask(before));
    assert.deepEqual(recovered.segments, before.segments);
    assert.deepEqual(nativeIdentity(recovered.history), nativeIdentity(before.history));
    assert.deepEqual(recovered.disk, before.disk);
    assert.deepEqual(recovered.requests, before.requests, "升级恢复期间不得重取清单、init 或分片");
    await popup.screenshot({ path: path.join(dir, "candidate-recovered.png"), fullPage: true });
    phase = "export";
    // 冷重启后导出前记录 Offscreen 文档是否存在（merge/retry-save 派发依赖它）。
    report.offscreenBeforeExport = await popup.evaluate(() =>
      chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }).then((list) => list.length));
    log("offscreen-before-export", { count: report.offscreenBeforeExport });
    const rememberedIds = new Set(before.history.map((item) => item.id));
    const freshItems = (items) => items.filter((item) => !rememberedIds.has(item.id));
    // Native fMP4 export is labeled “保存原格式”; the resulting file must be MP4.
    await row.getByRole("button", { name: "保存原格式", exact: true }).click();
    // 纯观测：轮询导出是否启动 + SW 视角的 Offscreen 文档数量变化，不代发消息、不创建文档。
    const worker = () => context.serviceWorkers().at(-1);
    const swContexts = () => {
      const w = worker();
      return w ? w.evaluate(() => chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })
        .then((list) => list.map((c) => ({ url: c.documentUrl, documentId: c.documentId })))) : Promise.resolve(null);
    };
    let early = null, lastCount = -1;
    const watchEnd = Date.now() + 8_000;
    while (Date.now() < watchEnd) {
      early = (await idb(popup, taskId)).task;
      const contexts = await swContexts().catch((error) => ({ throw: String(error) }));
      const count = Array.isArray(contexts) ? contexts.length : -1;
      if (count !== lastCount) { log("offscreen-watch", { count, contexts }); lastCount = count; }
      if (early?.export || early?.merge) break;
      await delay(200);
    }
    report.uiExportStarted = Boolean(early?.export || early?.merge);
    if (!report.uiExportStarted) {
      // 导出未启动：逐步取证（每步带时间戳）。retryMerge 是用户动作的原样重发，仅用于定位。
      const step = async (name, fn) => {
        const at = Date.now();
        const value = await fn().catch((error) => ({ throw: String(error) }));
        log("probe-step", { step: name, at, value });
        return value;
      };
      report.exportProbe = {
        swResources: await step("swResources", () => worker()?.evaluate(() =>
          performance.getEntriesByType("resource").map((entry) => entry.name).filter((name) => name.includes("background"))) ?? null),
        swContexts: await step("swContexts", swContexts),
        ping: await step("ping", () => popup.evaluate(() =>
          chrome.runtime.sendMessage({ type: "OFFSCREEN_PING" }).then((response) => response ?? null))),
        retryMerge: await step("retryMerge", () => popup.evaluate((id) =>
          chrome.runtime.sendMessage({ type: "MERGE_LIVE_RECORDING", taskId: id }).then((response) => response ?? null), taskId)),
        swContextsAfter: await step("swContextsAfter", swContexts),
      };
      log("export-probe", report.exportProbe);
    }
    // The export action returns task completion directly. Compare export.task state and
    // native-download history as independent signals instead of expecting a toast attribute.
    await until("唯一原生导出完成", async () => {
      const snapshot = await archive("export-progress");
      const fresh = freshItems(snapshot.history);
      assert.ok(fresh.length <= 1, "产生了重复原生下载");
      if (snapshot.task.export?.status === "failed") throw new Error(`导出失败：${snapshot.task.export.error ?? "未知原因"}`);
      return snapshot.task.export?.status === "saved" && fresh[0]?.state === "complete";
    }, 60_000);
    await popup.screenshot({ path: path.join(dir, "candidate-saved.png"), fullPage: true });
    const after = await archive("after-export");
    assert.deepEqual(stableTask(after), stableTask(before));
    assert.deepEqual(after.segments, before.segments);
    assert.deepEqual(after.requests, before.requests, "导出期间不得重取清单、init 或分片");
    assert.deepEqual(nativeIdentity(after.history.filter((item) => rememberedIds.has(item.id))), nativeIdentity(before.history));
    assert.deepEqual(after.disk.filter((item) => rememberedIds.has(item.id)), before.disk);
    const fresh = freshItems(after.history);
    assert.equal(fresh.length, 1);
    const output = fresh[0];
    assert.equal(output.state, "complete");
    assert.equal(after.task.export?.status, "saved");
    assert.equal(after.task.export?.chromeDownloadId, output.id);
    assert.equal(path.relative(downloadsDir, output.filename), path.join("VideoDownloader", `${stem}.mp4`));
    report.output = { nativeId: output.id, file: output.filename, ...fingerprint(output.filename) };
    assert.equal(report.output.bytes, report.expected.bytes);
    assert.equal(report.output.sha256, report.expected.sha256);
    const streams = JSON.parse(cmd(ffprobe, ["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", output.filename],
      { log: path.join(dir, "ffprobe.json") })).streams;
    assert.deepEqual(streams.map((stream) => stream.codec_type).sort(), ["audio", "video"]);
    cmd(ffmpeg, ["-hide_banner", "-nostdin", "-loglevel", "error", "-xerror", "-err_detect", "explode", "-i", output.filename,
      "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"], { log: path.join(dir, "ffmpeg-strict-decode.json") });
    const settled = await archive("settled");
    assert.deepEqual(nativeIdentity(settled.history), nativeIdentity(after.history), "解码对账结束时仍只有一次原生导出");
    assert.deepEqual(settled.disk, after.disk);
    assert.deepEqual(settled.requests, before.requests);
    phase = "candidate-close";
    await fullClose();
    assert.deepEqual(downloadFingerprint(settled.history, downloadsDir), settled.disk);
    assert.deepEqual(counts(), before.requests);
    report.streams = streams;
    report.newNativeDownloads = 1;
    report.mediaRefetches = 0;
    assert.ok(report.uiExportStarted, "UI 点击未启动导出；探针辅助完成不计入验收 PASS");
    report.pass = true;
  } catch (error) {
    report.error = { phase, message: error.message, stack: error.stack };
    log("failure", report.error);
    if (popup && !popup.isClosed()) {
      await popup.screenshot({ path: path.join(dir, "failure.png"), fullPage: true, timeout: 3000 }).catch(() => {});
      const diagnostic = { text: await popup.locator("body").innerText({ timeout: 3000 }).catch(String),
        history: await downloads(popup).catch(String), idb: taskId ? await idb(popup, taskId).catch(String) : null, requests: counts() };
      json(path.join(dir, "failure-state.json"), diagnostic);
    }
  } finally {
    await context?.close().catch((error) => log("close-error", { stack: error.stack }));
    if (ff?.pid && ff.exitCode === null && ff.signalCode === null) ff.kill();
    if (server) await closeServer(server);
    report.requests = counts();
    json(reportFile, report);
    console.log(`${report.pass ? "PASS" : "FAIL"} ${channel}: ${reportFile}${report.error ? ` — ${report.error.phase}: ${report.error.message}` : ""}`);
  }
  return { channel, pass: report.pass, report: reportFile };
}

try {
  assert.ok(process.argv[2], "用法：node e2e/v050-rc-upgrade.mjs <v0.4.0 worktree>/dist [candidate-dist]");
  const oldDir = fs.realpathSync(process.argv[2]);
  const oldRoot = path.dirname(oldDir);
  const candidateDir = fs.realpathSync(process.argv[3] || process.env.VD_RC_DIST || path.join(ROOT, "dist"));
  const git = (args, cwd = ROOT) => cmd("git", args, { cwd }).trim();
  assert.equal(git(["rev-parse", "v0.4.0^{commit}"]), TAG);
  assert.equal(git(["rev-parse", "HEAD"], oldRoot), TAG);
  assert.equal(git(["status", "--porcelain=v1"], oldRoot), "", "旧版构建必需来自干净 tag worktree");
  const baseline = buildInfo(oldDir);
  const candidate = buildInfo(candidateDir);
  assert.equal(baseline.version, "0.4.0");
  assert.equal(baseline.versionName, "0.4.0 (8afa932)");
  assert.notEqual(candidate.version, baseline.version);
  const zip = path.join(ROOT, "VideoDownloader-0.4.0.zip");
  let localZip = null;
  if (fs.existsSync(zip)) {
    const manifest = JSON.parse(cmd("tar", ["-xOf", zip, "manifest.json"]));
    localZip = { file: zip, ...fingerprint(zip), version: manifest.version, versionName: manifest.version_name,
      used: false, provenance: "本地 ZIP，正式分发来源未证实，不作为基线" };
  }
  const trackedDiff = cmd("git", ["diff", "--binary", "HEAD", "--", "src", "manifest.json", "package.json", "package-lock.json", "vite.config.ts"]);
  fs.writeFileSync(path.join(runRoot, "candidate-source.diff"), trackedDiff);
  const p0 = process.env.VD_RC_P0_REPORT ? fs.realpathSync(process.env.VD_RC_P0_REPORT) : null;
  const linkage = { baseline: { ...baseline, tag: "v0.4.0", commit: TAG, worktree: oldRoot, clean: true,
    lockfile: fingerprint(path.join(oldRoot, "package-lock.json")), buildLogs: path.dirname(oldRoot) },
    candidate: { ...candidate, sourceHead: git(["rev-parse", "HEAD"]), trackedSourcePatchSha256: sha(trackedDiff), p0ReportDirectory: p0 },
    localZip, harness: fingerprint(fileURLToPath(import.meta.url)), tools: { node: process.version, npm: process.env.VD_RC_NPM_VERSION || null,
      git: git(["--version"]), playwrightCore: require("playwright-core/package.json").version,
      ffmpeg: { path: ffmpeg, version: cmd(ffmpeg, ["-version"]).split(/\r?\n/)[0] },
      ffprobe: { path: ffprobe, version: cmd(ffprobe, ["-version"]).split(/\r?\n/)[0] } } };
  json(path.join(runRoot, "build-linkage.json"), linkage);
  const channels = process.env.E2E_CHANNEL ? [process.env.E2E_CHANNEL] : ["chrome", "msedge"];
  assert.ok(channels.every((channel) => ["chrome", "msedge"].includes(channel)), "E2E_CHANNEL=chrome|msedge");
  const results = [];
  for (const channel of channels) results.push(await run(channel, linkage));
  json(path.join(runRoot, "summary.json"), { runId, pass: results.every((result) => result.pass), results });
  if (results.some((result) => !result.pass)) process.exitCode = 1;
} catch (error) {
  json(path.join(runRoot, "setup-failure.json"), { message: error.message, stack: error.stack });
  console.error(error);
  process.exitCode = 1;
}
