#!/usr/bin/env node
/** V0.3.4: real extension lifecycle, not playback/codec validation.
 * First run --probe against existing dist; full acceptance only after the owner builds.
 * E2E_CHANNEL=chromium|chrome|edge, PLAYWRIGHT_BROWSERS_PATH optional.
 * Use --p2 for popup task filters, bulk clearing and native-file retention.
 * All browser data, downloads and evidence are isolated under TEMP.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID, createHash } from "node:crypto";
import { startStaticServer, closeServer, launchExtension, openPopup, createChecker } from "./lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS = fs.mkdtempSync(path.join(os.tmpdir(), "vd-v034-lifecycle-"));
const PROFILE = path.join(ARTIFACTS, "profile");
const DOWNLOADS = path.join(ARTIFACTS, "downloads");
fs.mkdirSync(DOWNLOADS);
const PROBE = process.argv.includes("--probe");
const P2 = process.argv.includes("--p2");
if (P2 && PROBE) throw new Error("Use --p2 or --probe, not both");
if (P2) {
  const defaultProfile = path.join(PROFILE, "Default");
  fs.mkdirSync(defaultProfile, { recursive: true });
  fs.writeFileSync(path.join(defaultProfile, "Preferences"), JSON.stringify({
    download: { default_directory: DOWNLOADS, prompt_for_download: false },
  }));
}
const selected = (process.env.E2E_CHANNEL ?? "chromium").toLowerCase();
const channels = { chromium: undefined, chrome: "chrome", edge: "msedge", msedge: "msedge" };
if (!(selected in channels)) throw new Error(`Unsupported E2E_CHANNEL=${selected}`);
const { check, finish } = createChecker();
const evidence = { mode: PROBE ? "availability-only" : P2 ? "p2-task-management" : "acceptance", channel: selected, artifacts: ARTIFACTS, events: [] };
const hits = [];
const pending = new Set();
const gates = { hls: false, dash: false, queue: false };
const routes = {
  "/": { headers: { "content-type": "text/html" }, body: "<!doctype html><title>V034 isolated lifecycle fixture</title><h1>V034 lifecycle fixture</h1>" },
};
// These deterministic transport bytes exercise fetch/IDB recovery only; no codec claim.
const payload = Buffer.alloc(188 * 4, 0x47);
if (P2) {
  routes["/p2-direct.mp4"] = { headers: { "content-type": "video/mp4" }, body: payload };
  routes["/p2-failed.mp4"] = { status: 404 };
  for (const kind of ["saved", "pending"]) {
    routes[`/p2-${kind}.m3u8`] = {
      headers: { "content-type": "application/vnd.apple.mpegurl" },
      body: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\np2-segment.ts\n#EXT-X-ENDLIST\n",
    };
  }
  routes["/p2-segment.ts"] = { body: payload };
}
const hls = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-PLAYLIST-TYPE:VOD\n" +
  Array.from({ length: 8 }, (_, i) => `#EXTINF:2,\nseg${i}.ts\n`).join("") + "#EXT-X-ENDLIST\n";
routes["/hls/index.m3u8"] = { headers: { "content-type": "application/vnd.apple.mpegurl" }, body: hls };
routes["/queue/index.m3u8"] = { headers: { "content-type": "application/vnd.apple.mpegurl" }, body: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg0.ts\n#EXT-X-ENDLIST\n" };
routes["/dash/manifest.mpd"] = {
  headers: { "content-type": "application/dash+xml" },
  body: '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT16S" minBufferTime="PT1S"><Period><AdaptationSet mimeType="video/mp4" contentType="video"><Representation id="v0" bandwidth="100000" codecs="avc1.42c01e" width="320" height="180"><SegmentList timescale="1" duration="2"><Initialization sourceURL="init.mp4"/>' + Array.from({ length: 8 }, (_, i) => `<SegmentURL media="seg${i}.m4s"/>`).join("") + '</SegmentList></Representation></AdaptationSet></Period></MPD>',
};
for (const kind of ["hls", "dash", "queue"]) {
  for (let i = 0; i < (kind === "queue" ? 1 : 8); i++) {
    const url = `/${kind}/seg${i}.${kind === "dash" ? "m4s" : "ts"}`;
    routes[url] = { handler(_req, res) {
      hits.push({ url, at: Date.now() });
      const send = () => { if (!res.destroyed) { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(payload); } };
      if (gates[kind] || (kind !== "queue" && i < 2)) send();
      else {
        const item = { kind, res, send };
        pending.add(item);
        res.on("close", () => pending.delete(item));
      }
    } };
  }
}
routes["/dash/init.mp4"] = { body: payload };
function release(kind) {
  gates[kind] = true;
  for (const item of pending) if (item.kind === kind) { pending.delete(item); item.send(); }
}
async function until(label, fn, timeout = 15000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`${label}: timeout (${JSON.stringify(last)})`);
}
function requireCheck(id, name, ok, detail) {
  check(id, name, Boolean(ok), JSON.stringify(detail));
  if (!ok) throw new Error(`${id}: ${name}`);
}
let session, browserCdp, worker, popup;
const server = await startStaticServer({ root: ARTIFACTS, port: 0, routes });
const BASE = `http://127.0.0.1:${server.address().port}`;
const message = data => popup.evaluate(data => chrome.runtime.sendMessage(data), data);
async function tasks() {
  const result = await message({ type: "GET_ALL_UNIFIED_TASKS" });
  if (!Array.isArray(result?.tasks)) throw new Error(`Unexpected task response ${JSON.stringify(result)}`);
  return result.tasks.map(item => item.task);
}
async function snapshot(id, kind) {
  return worker.evaluate(async ({ id, kind }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("video-downloader-hls");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    try {
      const get = (store, key) => new Promise((resolve, reject) => {
        const req = db.transaction(store).objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
      const segments = await new Promise((resolve, reject) => {
        const req = db.transaction("segments").objectStore("segments").index("taskId").getAll(id);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const keys = [];
      for (const s of segments) {
        const data = s.data ?? s.blob;
        let bytes = null;
        if (data instanceof Blob) bytes = new Uint8Array(await data.arrayBuffer());
        else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
        else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const hash = bytes ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(x => x.toString(16).padStart(2, "0")).join("") : null;
        keys.push({ type: s.type, index: s.index, uri: s.uri, hash, size: bytes?.length ?? null });
      }
      keys.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return { record: await get(kind === "hls" ? "tasks" : "dashTasks", id), segments: keys };
    } finally { db.close(); }
  }, { id, kind });
}
async function identity() {
  const targets = (await browserCdp.send("Target.getTargets")).targetInfos;
  const target = targets.find(t => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${session.extensionId}/`));
  const nonce = await worker.evaluate(() => globalThis.__v034WorkerNonce);
  if (!target) throw new Error("Extension worker CDP target missing");
  return { targetId: target.targetId, nonce };
}
async function offscreenContext() {
  return worker.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] })).map(c => ({ documentId: c.documentId, documentUrl: c.documentUrl })));
}
async function acceptTaskManagement(tabId) {
  const start = async (file, direct = false) => {
    const result = await message({
      type: direct ? "DOWNLOAD_VIDEO" : "START_HLS_DOWNLOAD",
      ...(direct ? { kind: "mp4" } : {}),
      tabId, url: BASE + file,
    });
    const id = result?.taskId ?? result?.task?.id;
    if (!result?.ok || !id) throw new Error(`Cannot start ${file}: ${JSON.stringify(result)}`);
    return id;
  };
  const section = popup.getByRole("region", { name: "全局下载任务" });
  const filter = section.getByLabel("状态筛选");
  const rows = section.locator(".download-task");
  const row = id => rows.and(section.locator(`[data-task-id="${id}"]`));
  const clear = section.getByRole("button", { name: /^清理已完成记录/ });
  const confirm = section.getByRole("group", { name: "确认清理已完成记录" });
  const listIds = () => rows.evaluateAll(nodes => nodes.map(n => n.dataset.taskId).sort());
  const waitForIds = async (label, expected) => {
    const target = [...expected].sort();
    return until(label, async () => {
      const actual = await listIds();
      return JSON.stringify(actual) === JSON.stringify(target) && actual;
    });
  };
  const select = async (value, expected, clearCount) => {
    await filter.selectOption(value);
    const ids = await waitForIds(value, expected);
    const button = await clear.innerText();
    const disabled = await clear.isDisabled();
    const count = await section.getByText(`显示 ${ids.length} 项`, { exact: true }).count();
    requireCheck(`p2-filter-${value}`, "实际 UI 筛选的任务 ID、显示数量与可清理数正确", count === 1 && button === `清理已完成记录（${clearCount}）` && disabled === (clearCount === 0), { ids, button, disabled });
  };
  const save = async (id, switchToCompleted = false) => {
    await row(id).getByLabel("输出格式").selectOption("original", { timeout: 15000 });
    await row(id).locator(".hls-download-merge").click();
    if (switchToCompleted) await filter.selectOption("completed");
    await row(id).locator('[data-export-status="saved"]').waitFor({ timeout: 20000 });
  };
  const nativeProducts = async () => {
    const records = await popup.evaluate(async () => (await chrome.downloads.search({ state: "complete" }))
      .map(({ id, filename, exists, state }) => ({ id, filename, exists, state })).sort((a, b) => a.id - b.id));
    return records.map(record => {
      const relative = path.relative(DOWNLOADS, record.filename);
      if (!record.exists || !relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`File missing or not isolated: ${JSON.stringify(record)}`);
      }
      const bytes = fs.readFileSync(record.filename);
      return { ...record, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    });
  };

  const direct = await start("/p2-direct.mp4", true);
  const saved = await start("/p2-saved.m3u8");
  const unsaved = await start("/p2-pending.m3u8");
  await row(direct).locator('[data-task-status="completed"]').waitFor({ timeout: 20000 });
  for (const id of [saved, unsaved]) {
    await row(id).locator('[data-task-status="completed"]').waitFor({ timeout: 20000 });
  }
  await save(saved);
  const failed = await start("/p2-failed.mp4", true);
  const running = await start("/queue/index.m3u8");
  await row(failed).locator('[data-task-status="failed"]').waitFor({ timeout: 20000 });
  await row(running).locator('[data-task-status="downloading"]').waitFor({ timeout: 20000 });
  await until("running request held", () => hits.some(h => h.url === "/queue/seg0.ts"));
  const all = [direct, saved, unsaved, failed, running];
  const survivors = [unsaved, failed, running];
  evidence.taskIds = { direct, saved, unsaved, failed, running };
  const before = await nativeProducts();
  const expectedHash = createHash("sha256").update(payload).digest("hex");
  requireCheck("p2-before", "直链和已保存 HLS 均已真实落盘", before.length === 2 && before.every(file => file.bytes === payload.length && file.sha256 === expectedHash), before);
  const savedCache = await snapshot(saved, "hls");
  const unsavedCache = await snapshot(unsaved, "hls");
  requireCheck("p2-cache-before", "两条 HLS 均已真实缓存分片", savedCache.segments.length === 1 && unsavedCache.segments.length === 1, { saved: savedCache.segments, unsaved: unsavedCache.segments });

  await select("all", all, 2);
  await select("in-progress", [running], 0);
  await select("pending-save", [unsaved], 0);
  await select("failed", [failed], 0);
  await select("completed", [direct, saved], 2);
  await clear.click();
  const text = await confirm.innerText();
  const beforeCancel = await listIds();
  requireCheck("p2-confirm", "确认区展示范围、数量、分片和文件／原生记录的影响，确认前不删除", text.includes("「已完成」") && text.includes("2 项任务") && text.includes("分片缓存") && text.includes("不会删除已保存的文件，也不会清除浏览器下载历史") && beforeCancel.length === 2, { text, ids: beforeCancel });
  await confirm.getByRole("button", { name: "取消", exact: true }).click();
  await confirm.waitFor({ state: "hidden" });
  await select("all", all, 2);
  requireCheck("p2-cancel", "取消确认后 5 项任务均保留", (await listIds()).length === 5);

  await clear.click();
  await filter.selectOption("pending-save");
  await waitForIds("pending filter during confirmation", [unsaved]);
  const locked = await confirm.innerText();
  requireCheck("p2-locked-scope", "确认期间切换筛选不改变原批次", locked.includes("「全部」") && locked.includes("2 项任务"), locked);
  await confirm.getByRole("button", { name: "确认清理", exact: true }).click();
  const summary = section.getByText("清理完成：成功 2 项，跳过 0 项，失败 0 项。", { exact: true });
  await summary.waitFor({ timeout: 20000 });
  await select("all", survivors, 0);
  const remaining = (await tasks()).map(task => task.id).sort();
  requireCheck("p2-clear", "后台和 UI 均只清除 2 条合格记录", JSON.stringify(remaining) === JSON.stringify([...survivors].sort()), { summary: await summary.innerText(), remaining });
  await popup.reload();
  await waitForIds("survivors after reopening popup", survivors);
  const clearedCache = await snapshot(saved, "hls");
  const keptCache = await snapshot(unsaved, "hls");
  requireCheck("p2-cache-after", "重开 UI 后只保留 3 项；已清流媒体缓存删除，未保存分片完好", clearedCache.record === null && clearedCache.segments.length === 0 && keptCache.record?.taskId === unsaved && JSON.stringify(keptCache.segments) === JSON.stringify(unsavedCache.segments), { cleared: clearedCache, kept: keptCache.segments });
  const after = await nativeProducts();
  requireCheck("p2-retain-native", "两份已落盘文件哈希及两条原生下载记录在批清后均不变", JSON.stringify(before) === JSON.stringify(after), { before, after });

  await select("pending-save", [unsaved], 0);
  await save(unsaved, true);
  await select("completed", [unsaved], 1);
  const final = await nativeProducts();
  const added = final.filter(file => !before.some(prior => prior.id === file.id));
  requireCheck("p2-export-after-clear", "未保存 HLS 可从实际 UI 导出；新增 1 个文件和原生记录，原有两份不变", final.length === 3 && added.length === 1 && added[0].sha256 === expectedHash && JSON.stringify(final.filter(file => file.id !== added[0].id)) === JSON.stringify(before), { added, final });
  evidence.nativeProducts = { before, after, final };
  evidence.finalTaskIds = (await tasks()).map(task => task.id).sort();
}
try {
  evidence.manifestSha256 = createHash("sha256").update(fs.readFileSync(path.join(ROOT, "dist/manifest.json"))).digest("hex");
  session = await launchExtension({ dist: path.join(ROOT, "dist"), browsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(process.env.LOCALAPPDATA ?? os.homedir(), "ms-playwright"), userDataDir: PROFILE, downloadsPath: DOWNLOADS, channel: channels[selected] });
  evidence.browserVersion = session.context.browser()?.version();
  evidence.buildSha256 = Object.fromEntries(fs.readdirSync(path.join(ROOT, "dist", "assets")).filter(name => /^(background|offscreen).*\.js$/.test(name)).map(name => [name, createHash("sha256").update(fs.readFileSync(path.join(ROOT, "dist", "assets", name))).digest("hex")]));
  worker = session.context.serviceWorkers()[0];
  const page = await session.context.newPage();
  await page.goto(BASE);
  popup = await openPopup(session.context, session.extensionId);
  const pageCdp = await session.context.newCDPSession(page);
  browserCdp = pageCdp;
  const sentinel = randomUUID();
  await worker.evaluate(nonce => {
    globalThis.__v034WorkerNonce = nonce;
    globalThis.__v034Dispatches = [];
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (...args) => {
      const m = args[0];
      if (/^OFFSCREEN_(START|RESUME)/.test(m?.type ?? "")) globalThis.__v034Dispatches.push({ type: m.type, taskId: m.taskId, at: Date.now() });
      return original(...args);
    };
  }, sentinel);
  const initialIdentity = await identity();
  const tabId = await popup.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === `${url}/`)?.id, BASE);
  requireCheck("P1", "真实扩展Worker/CDP与隔离fixture可用", tabId && initialIdentity.nonce === sentinel && (await page.title()).includes("V034"), { extensionId: session.extensionId, initialIdentity, tabId });
  for (const url of ["/hls/index.m3u8", "/dash/manifest.mpd", "/hls/seg0.ts", "/dash/init.mp4", "/dash/seg0.m4s"]) {
    const res = await fetch(BASE + url);
    requireCheck(`P-fixture-${url}`, "本地fixture响应可用", res.ok && (await res.arrayBuffer()).byteLength > 0, { url, status: res.status });
  }
  if (PROBE) {
    evidence.boundary = "Only browser launch, real extension worker/CDP and fixture availability checked. No lifecycle fix acceptance; existing dist was not rebuilt.";
  } else if (P2) {
    await acceptTaskManagement(tabId);
  } else {
    hits.length = 0;
    const ids = {};
    for (const kind of ["hls", "dash"]) {
      const res = await message({ type: `START_${kind.toUpperCase()}_DOWNLOAD`, tabId, url: BASE + (kind === "hls" ? "/hls/index.m3u8" : "/dash/manifest.mpd") });
      ids[kind] = res?.taskId ?? res?.task?.id;
      requireCheck(`start-${kind}`, "启动真实部分下载", res?.ok === true && ids[kind], res);
      await until(`${kind} partial IDB`, async () => {
        const s = await snapshot(ids[kind], kind);
        return [0, 1].every(i => s.segments.some(x => x.uri?.endsWith(`/seg${i}.${kind === "hls" ? "ts" : "m4s"}`) && x.hash)) && s;
      });
    }
    const q = await message({ type: "START_HLS_DOWNLOAD", tabId, url: BASE + "/queue/index.m3u8" });
    ids.queue = q?.taskId ?? q?.task?.id;
    const queued = (await tasks()).find(t => t.id === ids.queue);
    requireCheck("Q0", "第三个任务真实排队", q?.ok === true && queued?.status === "queued", { q, queued });
    const before = {};
    for (const kind of ["hls", "dash"]) before[kind] = await snapshot(ids[kind], kind);
    for (let cycle = 1; cycle <= 2; cycle++) {
      const oldDocument = await offscreenContext();
      await worker.evaluate(() => chrome.offscreen.closeDocument());
      requireCheck(`R${cycle}-closed`, "真实Offscreen文档已关闭", (await offscreenContext()).length === 0, oldDocument);
      if (cycle === 1) {
        const exited = await until("accepted tasks paused after Offscreen exit", async () => {
          const list = await tasks();
          return [ids.hls, ids.dash].every(id => list.some(t => t.id === id && t.status === "paused")) && list;
        });
        requireCheck("exit-paused", "退出后经统一查询对账可暂停已接管任务", !!exited, exited);
      }
      if ((await offscreenContext()).length === 0) {
        await worker.evaluate(() => chrome.offscreen.createDocument({ url: "offscreen.html", reasons: [chrome.offscreen.Reason.BLOBS], justification: "V034 isolated lifecycle acceptance" }));
      }
      const nextDocument = await until("new offscreen context", async () => {
        const contexts = await offscreenContext();
        return contexts.length && contexts[0].documentId !== oldDocument[0]?.documentId && contexts;
      });
      for (const kind of ["hls", "dash"]) {
        const paused = await until(`${kind} paused after rebuild ${cycle}`, async () => (await tasks()).find(t => t.id === ids[kind] && t.status === "paused"));
        const after = await snapshot(ids[kind], kind);
        const statusAttr = kind === "dash" ? "data-dash-status" : "data-task-status";
        const ui = popup.locator(`.download-task[data-task-id="${ids[kind]}"] [${statusAttr}]`).first();
        await ui.waitFor({ state: "visible" });
        await until(`${kind} popup paused`, async () => (await ui.getAttribute(statusAttr)) === "paused");
        const uiState = await ui.getAttribute(statusAttr);
        requireCheck(`R${cycle}-${kind}`, "重建后UI/任务均paused且原记录与IDB分片保留", uiState === "paused" && JSON.stringify(after.segments) === JSON.stringify(before[kind].segments) && after.record?.taskId === ids[kind] && ["downloading", "paused"].includes(after.record?.status), { paused, uiState, before: before[kind], after });
      }
      const current = await identity();
      requireCheck(`R${cycle}-worker`, "重建不重启Worker，target与nonce保持", JSON.stringify(current) === JSON.stringify(initialIdentity), { current, initialIdentity, nextDocument });
      // Repeated queries must not dispatch a queued task twice.
      for (let i = 0; i < 5; i++) await tasks();
      await until("queued task dispatched", async () => (await worker.evaluate(() => globalThis.__v034Dispatches)).filter(d => d.taskId === ids.queue).length > 0);
      await until("queued task transport request", async () => hits.some(h => h.url === "/queue/seg0.ts"));
      const dispatches = await worker.evaluate(() => globalThis.__v034Dispatches);
      const queueTask = (await tasks()).find(t => t.id === ids.queue);
      requireCheck(`R${cycle}-queue-once`, "排队任务恰好派发一次且引擎实际请求分片", dispatches.filter(d => d.taskId === ids.queue).length === 1 && !!queueTask, { dispatches, queueTask });
      evidence.events.push({ cycle, current, nextDocument, dispatches });
    }
    const dispatchesBefore = await worker.evaluate(() => globalThis.__v034Dispatches);
    requireCheck("no-auto-replay", "重建没有自动重派原HLS/DASH任务", [ids.hls, ids.dash].every(id => dispatchesBefore.filter(d => d.taskId === id).length === 1), dispatchesBefore);
    for (const kind of ["hls", "dash"]) {
      const oldHits = hits.filter(h => h.url.startsWith(`/${kind}/`));
      const retained = [0, 1].map(i => `/${kind}/seg${i}.${kind === "hls" ? "ts" : "m4s"}`);
      requireCheck(`pre-resume-${kind}`, "重建期间未自动重抓已保存分片", retained.every(url => oldHits.filter(h => h.url === url).length === 1), oldHits);
      const offset = hits.length;
      release(kind);
      const res = await message({ type: `RESUME_${kind.toUpperCase()}_DOWNLOAD`, taskId: ids[kind], tabId });
      requireCheck(`resume-${kind}`, "用户手动继续成功", res?.ok === true, res);
      await until(`${kind} complete`, async () => (await tasks()).find(t => t.id === ids[kind] && t.status === "completed"), 30000);
      const newHits = hits.slice(offset).filter(h => h.url.startsWith(`/${kind}/`));
      requireCheck(`missing-only-${kind}`, "手动继续只请求缺失媒体分片", retained.every(url => !newHits.some(h => h.url === url)) && Array.from({ length: 6 }, (_, n) => n + 2).every(i => newHits.some(h => h.url === `/${kind}/seg${i}.${kind === "hls" ? "ts" : "m4s"}`)), { oldHits, newHits });
    }
    evidence.dispatchesBeforeResume = dispatchesBefore;
    const finalDispatches = await worker.evaluate(() => globalThis.__v034Dispatches);
    requireCheck("Q-final", "继续完成后排队任务仍仅派发一次", finalDispatches.filter(d => d.taskId === ids.queue).length === 1, finalDispatches);
    evidence.finalTasks = await tasks();
  }
} catch (error) {
  evidence.error = String(error?.stack ?? error);
  if (popup && worker) {
    try {
      evidence.failureTasks = await tasks();
      evidence.failureUi = await popup.locator('[data-task-id], [data-dash-task]').evaluateAll(nodes => nodes.map(n => ({ taskId: n.getAttribute('data-task-id'), dashTask: n.getAttribute('data-dash-task'), status: n.getAttribute('data-task-status') ?? n.getAttribute('data-dash-status'), text: n.textContent?.slice(0, 180) })));
      evidence.failureContexts = await offscreenContext();
      evidence.failureIdentity = await identity();
      evidence.failureDispatches = await worker.evaluate(() => globalThis.__v034Dispatches);
    } catch (inspectionError) {
      evidence.inspectionError = String(inspectionError);
    }
  }
  check("ERROR", "运行未抛异常", false, evidence.error);
} finally {
  evidence.hits = hits;
  await session?.context.close().catch(error => {
    evidence.closeError = String(error);
    check("cleanup", "隔离浏览器正常关闭", false, evidence.closeError);
  });
  for (const item of pending) item.res.destroy();
  server.closeAllConnections();
  await closeServer(server);
  fs.writeFileSync(path.join(ARTIFACTS, "evidence.json"), JSON.stringify(evidence, null, 2));
  const failed = finish(path.join(ARTIFACTS, "checks.json"));
  console.log(`ARTIFACTS=${ARTIFACTS}`);
  console.log(PROBE ? "Availability probe only; lifecycle acceptance NOT run." : `${P2 ? "P2 task management" : "Lifecycle"} acceptance run; see checks/evidence for result.`);
  process.exitCode = failed ? 1 : 0;
}
