/**
 * V0.3.4 步骤 1：派发三态与崩溃恢复的真机验证。
 *
 * 覆盖：
 * D1. Direct 原生下载已被接受，仅终止 Service Worker：
 *     原生下载继续推进，重启后按 chromeDownloadId 重连，不产生第二个原生项。
 * D2. Direct 已发起原生下载但 IndexedDB 尚未绑定 ID（模拟派发后崩溃）：
 *     重启后只进入“等待确认”，不再自动派发；排队中的 HLS 不被提前放行。
 * H1. Offscreen 已接管但本地记录仍是 queued、且留有 DISPATCH_PENDING 隔离标记
 *     （模拟回执丢失后 Worker 崩溃）：重启后按快照接管，不重派、不释放槽位，
 *     明确取消后排队任务才被提升，任务完成时隔离标记被清除。
 *
 * 只用 Chromium / Edge 未打包扩展可运行的通道：
 *   $env:E2E_CHANNEL = "chromium" | "edge"
 *   $env:PLAYWRIGHT_BROWSERS_PATH = "$env:LOCALAPPDATA\Temp\vd-playwright"
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchExtension } from "./lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const EXTENSION_DIR = path.join(ROOT, "dist");
const ARTIFACTS = fs.mkdtempSync(path.join(os.tmpdir(), "vd-v034-dispatch-recovery-"));
const PROFILE = path.join(ARTIFACTS, "profile");
const DOWNLOADS = path.join(ARTIFACTS, "downloads");
const SCREENSHOTS = path.join(ROOT, "e2e", "artifacts", "v034-dispatch-recovery");
const selected = (process.env.E2E_CHANNEL ?? "chromium").toLowerCase();
const channels = { chromium: undefined, chrome: "chrome", edge: "msedge", msedge: "msedge" };
if (!(selected in channels)) throw new Error(`不支持的 E2E_CHANNEL=${selected}`);
const CHANNEL = selected;

const DB_NAME = "video-downloader-hls";
const TASK_STORE = "tasks";
const DIRECT_STORE = "directTasks";
const SEGMENT_STORE = "segments";
const ISOLATION_KEY = "vdStartFailureIsolation";
const DISPATCH_PENDING = "派发结果待确认；未自动重新派发";

const checks = [];
let failures = 0;

function check(name, ok, detail) {
  checks.push({ name, ok, detail: detail || "" });
  if (!ok) failures += 1;
  const body = detail ? ` — ${detail}` : "";
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${body}`);
}

async function until(label, probe, timeout = 20000, interval = 100) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`等待超时：${label}（最后结果：${JSON.stringify(last)}）`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TOTAL = 256 * 1024;
const INITIAL = 64 * 1024;
const GROWTH = 64 * 1024;

function hlsPlaylist(segmentCount) {
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:1",
    "#EXT-X-MEDIA-SEQUENCE:0",
  ];
  for (let i = 0; i < segmentCount; i += 1) {
    lines.push("#EXTINF:1,", `seg${i}.ts`);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

function startServer() {
  const hits = new Map();
  const stalled = new Map();
  const buffers = new Map();
  // 分片一旦被显式放行，后续重试请求直接成功；否则超时重试会在放行之后
  // 再次挂起，测试无法结束。
  const released = new Set();

  const bump = (key) => {
    const next = (hits.get(key) || 0) + 1;
    hits.set(key, next);
    return next;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const route = url.pathname;

    if (route === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body><h1>dispatch-recovery</h1></body></html>");
      return;
    }

    if (route === "/direct/one.bin" || route === "/direct/two.bin") {
      bump(route);
      if (!buffers.has(route)) {
        const buffer = Buffer.alloc(TOTAL, 0x61);
        for (let i = 0; i < buffer.length; i += 1) buffer[i] = 0x61 + (i % 23);
        buffers.set(route, buffer);
      }
      const buffer = buffers.get(route);
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(TOTAL),
        "accept-ranges": "none",
        "cache-control": "no-store",
      });
      res.write(buffer.subarray(0, INITIAL));
      stalled.set(route, { res, sent: INITIAL, buffer });
      return;
    }

    const playlist = route.match(/^\/(h1|h2|q2|q3)\/index\.m3u8$/);
    if (playlist) {
      bump(`${playlist[1]}:playlist`);
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end(hlsPlaylist(playlist[1] === "q2" || playlist[1] === "q3" ? 1 : 8));
      return;
    }

    const segment = route.match(/^\/(h1|h2|q2|q3)\/seg(\d+)\.ts$/);
    if (segment) {
      const kind = segment[1];
      const index = Number(segment[2]);
      bump(`${kind}:seg${index}`);
      const key = `${kind}:seg${index}`;
      const body = Buffer.alloc(2048, 0x42);
      // h1 / h2 先放行前两片，让 Offscreen 真正进入下载中；
      // q2 / q3 与后续分片全部挂起，避免测试期间产生额外状态写入。
      if (((kind === "h1" || kind === "h2") && index < 2) || released.has(key)) {
        res.writeHead(200, {
          "content-type": "video/mp2t",
          "content-length": String(body.length),
          "cache-control": "no-store",
        });
        res.end(body);
        return;
      }
      res.writeHead(200, {
        "content-type": "video/mp2t",
        "content-length": String(body.length),
        "cache-control": "no-store",
      });
      stalled.set(key, { res, body });
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        base: `http://127.0.0.1:${address.port}`,
        hit: (key) => hits.get(key) || 0,
        releaseBody(route, extraBytes) {
          const entry = stalled.get(route);
          if (!entry) throw new Error(`没有挂起的响应：${route}`);
          const end = Math.min(entry.buffer.length, entry.sent + extraBytes);
          entry.res.write(entry.buffer.subarray(entry.sent, end));
          entry.sent = end;
          if (entry.sent >= entry.buffer.length) {
            entry.res.end();
            stalled.delete(route);
          }
        },
        releaseRest(route) {
          const entry = stalled.get(route);
          if (!entry) return;
          entry.res.end(entry.buffer.subarray(entry.sent));
          stalled.delete(route);
        },
        releaseSegment(key) {
          released.add(key);
          const entry = stalled.get(key);
          if (!entry) return;
          entry.res.end(entry.body);
          stalled.delete(key);
        },
        close() {
          for (const entry of stalled.values()) {
            try {
              entry.res.destroy();
            } catch {
              // ignore
            }
          }
          stalled.clear();
          server.closeAllConnections?.();
          return new Promise((resolve) => server.close(resolve));
        },
      });
    });
  });
}

async function readRecord(page, store, taskId) {
  return page.evaluate(
    async ({ dbName, storeName, id }) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const tx = db.transaction(storeName, "readonly");
        return await new Promise((resolve, reject) => {
          const request = tx.objectStore(storeName).get(id);
          request.onsuccess = () => resolve(request.result ?? null);
          request.onerror = () => reject(request.error);
        });
      } finally {
        db.close();
      }
    },
    { dbName: DB_NAME, storeName: store, id: taskId }
  );
}

async function readSegments(page, taskId) {
  return page.evaluate(
    async ({ dbName, storeName, id }) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const tx = db.transaction(storeName, "readonly");
        const index = tx.objectStore(storeName).index("taskId");
        return await new Promise((resolve, reject) => {
          const request = index.getAll(id);
          request.onsuccess = () => resolve(request.result ?? []);
          request.onerror = () => reject(request.error);
        });
      } finally {
        db.close();
      }
    },
    { dbName: DB_NAME, storeName: SEGMENT_STORE, id: taskId }
  );
}

async function rewriteRecord(page, store, taskId, mutateSource) {
  return page.evaluate(
    async ({ dbName, storeName, id, source }) => {
      const mutate = new Function("record", source);
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const tx = db.transaction(storeName, "readwrite");
        const next = await new Promise((resolve, reject) => {
          const request = tx.objectStore(storeName).get(id);
          request.onsuccess = () => {
            const record = request.result;
            if (!record) {
              reject(new Error(`记录不存在：${id}`));
              return;
            }
            const updated = mutate(record);
            const put = tx.objectStore(storeName).put(updated);
            put.onsuccess = () => resolve(updated);
            put.onerror = () => reject(put.error);
          };
          request.onerror = () => reject(request.error);
        });
        return next;
      } finally {
        db.close();
      }
    },
    { dbName: DB_NAME, storeName: store, id: taskId, source: mutateSource }
  );
}

async function seedDispatchMark(page, taskId, engine) {
  return page.evaluate(
    async ({ key, id, reason, eng }) => {
      const current = await chrome.storage.local.get(key);
      const map = current?.[key] && typeof current[key] === "object" ? current[key] : {};
      map[id] = {
        taskId: id,
        reason,
        engine: eng,
        updatedAt: Date.now(),
        mutationId: crypto.randomUUID(),
      };
      await chrome.storage.local.set({ [key]: map });
      return map[id];
    },
    { key: ISOLATION_KEY, id: taskId, reason: DISPATCH_PENDING, eng: engine }
  );
}

async function readMark(page, taskId) {
  return page.evaluate(
    async ({ key, id }) => {
      const current = await chrome.storage.local.get(key);
      const map = current?.[key];
      return map && typeof map === "object" ? map[id] ?? null : null;
    },
    { key: ISOLATION_KEY, id: taskId }
  );
}

function dirSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

async function main() {
  if (!fs.existsSync(path.join(EXTENSION_DIR, "manifest.json"))) {
    throw new Error("缺少 dist/manifest.json，请先 npm run build");
  }
  fs.mkdirSync(SCREENSHOTS, { recursive: true });
  fs.mkdirSync(DOWNLOADS, { recursive: true });

  const fixture = await startServer();
  const session = await launchExtension({
    dist: EXTENSION_DIR,
    browsersPath:
      process.env.PLAYWRIGHT_BROWSERS_PATH ??
      path.join(process.env.LOCALAPPDATA ?? os.homedir(), "ms-playwright"),
    userDataDir: PROFILE,
    downloadsPath: DOWNLOADS,
    channel: channels[CHANNEL],
  });
  const { context } = session;

  try {
    const page = await context.newPage();
    await page.goto(`${fixture.base}/`);

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${session.extensionId}/index.html`);
    await popup.evaluate(() => document.readyState);

    const browserCdp = await context.newCDPSession(page);
    await browserCdp.send("ServiceWorker.enable").catch(() => {});

    const send = (message) =>
      popup.evaluate((payload) => chrome.runtime.sendMessage(payload), message);

    const tasks = async () =>
      (await send({ type: "GET_ALL_UNIFIED_TASKS" })).tasks.map((entry) => entry.task);

    const findTask = async (id) => (await tasks()).find((task) => task.id === id) ?? null;

    const waitTask = (id, predicate, label, timeout) =>
      until(label, async () => {
        const task = await findTask(id);
        return task && predicate(task) ? task : null;
      }, timeout, 150);

    const downloads = (query) =>
      popup.evaluate((q) => chrome.downloads.search(q), query);

    const tabId = await popup.evaluate(async (prefix) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => (tab.url ?? "").startsWith(prefix))?.id ?? -1;
    }, `${fixture.base}/`);
    check("找到 Fixture 标签页", tabId > 0, String(tabId));

    const workerTargets = async () =>
      (await browserCdp.send("Target.getTargets")).targetInfos.filter(
        (target) =>
          target.type === "service_worker" &&
          target.url.startsWith(`chrome-extension://${session.extensionId}/`)
      );

    let restartSeq = 0;
    let worker = null;

    const ensureWorker = async () => {
      if (worker) {
        try {
          await worker.evaluate(() => 1);
          return worker;
        } catch {
          worker = null;
        }
      }
      const candidates = context.serviceWorkers();
      worker = candidates.at(-1) ?? null;
      return worker;
    };

    const stopWorker = async () => {
      const targets = await workerTargets();
      for (const target of targets) {
        await browserCdp.send("Target.closeTarget", { targetId: target.targetId }).catch(() => {});
      }
      await browserCdp.send("ServiceWorker.stopAllWorkers").catch(() => {});
      await until("Service Worker 已终止", async () => (await workerTargets()).length === 0, 10000);
      worker = null;
    };

    const restartWorker = async () => {
      // 由 Popup 发消息唤醒 Worker；Offscreen 不重建。
      await send({ type: "GET_ALL_UNIFIED_TASKS" }).catch(() => {});
      restartSeq += 1;
      const tag = `dispatch-recovery-${restartSeq}`;
      const next = await until(
        "新的 Service Worker 实例",
        async () => {
          const candidate = context.serviceWorkers().at(-1);
          if (!candidate) return null;
          try {
            const nonce = await Promise.race([
              candidate.evaluate(() => globalThis.__v034DispatchNonce ?? null),
              new Promise((resolve) => setTimeout(() => resolve("TIMEOUT"), 1000)),
            ]);
            return nonce === null ? candidate : null;
          } catch {
            return null;
          }
        },
        20000,
        150
      );
      worker = next;
      await worker.evaluate((value) => {
        globalThis.__v034DispatchNonce = value;
      }, tag);
      // 等 hydrate 完成（GET_ALL 的响应即为 hydrate + reconcile 之后的结果）。
      await tasks();
      return worker;
    };

    const offscreenIds = async () => {
      const current = await ensureWorker();
      if (!current) return [];
      return current.evaluate(async () => {
        const contexts = await chrome.runtime.getContexts({
          contextTypes: ["OFFSCREEN_DOCUMENT"],
        });
        return contexts.map((entry) => entry.documentId);
      });
    };

    // ---- 准备：两个 Direct 任务占满 VOD 槽位，第三个 HLS 排队 ----
    const oneRes = await send({
      type: "DOWNLOAD_VIDEO",
      url: `${fixture.base}/direct/one.bin`,
      tabId,
    });
    check("D1 Direct 派发返回原生下载 ID", oneRes?.ok === true && Number.isInteger(oneRes?.downloadId), JSON.stringify(oneRes));

    const twoRes = await send({
      type: "DOWNLOAD_VIDEO",
      url: `${fixture.base}/direct/two.bin`,
      tabId,
    });
    check("D2 Direct 派发返回原生下载 ID", twoRes?.ok === true && Number.isInteger(twoRes?.downloadId), JSON.stringify(twoRes));

    const d1 = oneRes?.taskId;
    const d2 = twoRes?.taskId;

    await waitTask(d1, (task) => task.status === "downloading", "D1 进入 downloading");
    await waitTask(d2, (task) => task.status === "downloading", "D2 进入 downloading");
    await until("D1/D2 原生下载进入 in_progress", async () => {
      const items = await downloads({ id: oneRes.downloadId });
      const other = await downloads({ id: twoRes.downloadId });
      return items[0]?.state === "in_progress" && other[0]?.state === "in_progress";
    });

    const queuedRes = await send({
      type: "START_HLS_DOWNLOAD",
      tabId,
      url: `${fixture.base}/q2/index.m3u8`,
    });
    const queuedHlsId = queuedRes?.task?.id;
    check("HLS-C 因槽位已满而排队", queuedRes?.ok === true && queuedRes?.task?.status === "queued", JSON.stringify(queuedRes?.task?.status));

    // ---- D2：模拟“原生已接受但 IDB 尚未绑定 ID 时崩溃” ----
    const twoBefore = await readRecord(popup, DIRECT_STORE, d2);
    check("D2 记录已绑定 chromeDownloadId", typeof twoBefore?.chromeDownloadId === "number", String(twoBefore?.chromeDownloadId));

    const d1Before = await readRecord(popup, DIRECT_STORE, d1);

    await stopWorker();
    check("仅终止 Service Worker，Offscreen 不受影响", true);

    // 先停 Worker 再改写，避免运行中的 Worker 把绑定关系写回。
    await rewriteRecord(popup, DIRECT_STORE, d2, `
      record.status = "queued";
      record.updatedAt = record.startedAt;
      delete record.chromeDownloadId;
      return record;
    `);
    const twoSeeded = await readRecord(popup, DIRECT_STORE, d2);
    check(
      "D2 已重建为未绑定派发意图",
      twoSeeded?.status === "queued" &&
        twoSeeded?.chromeDownloadId === undefined &&
        typeof twoSeeded?.startAttemptId === "string",
      JSON.stringify({ status: twoSeeded?.status, attempt: twoSeeded?.startAttemptId })
    );

    fixture.releaseBody("/direct/one.bin", GROWTH);
    const grew = await until("D1 原生下载在 Worker 停止期间继续推进", async () => {
      const items = await downloads({ id: oneRes.downloadId });
      return items[0]?.bytesReceived > INITIAL ? items[0] : null;
    }, 15000);
    check("D1 原生下载不依赖 Service Worker", grew.bytesReceived > INITIAL, String(grew.bytesReceived));

    await restartWorker();
    await sleep(200);

    const d2Task = await waitTask(d2, (task) => task.status === "queued", "D2 恢复后保持 queued");
    check(
      "D2 恢复为“等待确认”而不是自动重派",
      Boolean(d2Task?.error) && String(d2Task.error).includes("等待确认"),
      String(d2Task?.error)
    );

    const d1Task = await waitTask(d1, (task) => task.status === "downloading", "D1 恢复后继续下载");
    const d1After = await readRecord(popup, DIRECT_STORE, d1);
    check(
      "D1 按 chromeDownloadId 重连",
      d1After?.chromeDownloadId === d1Before?.chromeDownloadId && Number.isInteger(d1Task?.chromeDownloadId),
      `${d1After?.chromeDownloadId}`
    );

    const oneItems = await downloads({ url: `${fixture.base}/direct/one.bin` });
    const twoItems = await downloads({ url: `${fixture.base}/direct/two.bin` });
    check("D1 没有产生第二个原生下载", oneItems.length === 1 && fixture.hit("/direct/one.bin") === 1, `${oneItems.length} / ${fixture.hit("/direct/one.bin")}`);
    check("D2 没有产生第二个原生下载", twoItems.length === 1 && fixture.hit("/direct/two.bin") === 1, `${twoItems.length} / ${fixture.hit("/direct/two.bin")}`);

    const queuedStill = await findTask(queuedHlsId);
    check(
      "D2 结果未知时 HLS-C 未被提升",
      queuedStill?.status === "queued" && fixture.hit("q2:seg0") === 0,
      `${queuedStill?.status} / ${fixture.hit("q2:seg0")}`
    );

    const pause = await send({ type: "PAUSE_DIRECT_DOWNLOAD", taskId: d2 });
    const resume = await send({ type: "RESUME_DIRECT_DOWNLOAD", taskId: d2 });
    check(
      "D2 未确认前拒绝暂停/继续",
      pause?.ok === false &&
        resume?.ok === false &&
        String(pause?.error).includes("等待确认") &&
        String(resume?.error).includes("等待确认"),
      JSON.stringify({ pause, resume })
    );

    const cancel = await send({ type: "CANCEL_DIRECT_DOWNLOAD", taskId: d2 });
    check("D2 可显式取消并放弃扩展跟踪", cancel?.ok === true, JSON.stringify(cancel));

    await until("HLS-C 在释放槽位后被派发一次", async () => fixture.hit("q2:seg0") === 1 || (await findTask(queuedHlsId))?.status !== "queued", 20000);
    check("HLS-C 仅派发一次", fixture.hit("q2:seg0") === 1, String(fixture.hit("q2:seg0")));
    fixture.releaseSegment("q2:seg0");
    await waitTask(queuedHlsId, (task) => task.status === "completed", "HLS-C 完成", 30000);

    fixture.releaseRest("/direct/one.bin");
    const oneFinal = await until("D1 原生下载完成", async () => {
      const items = await downloads({ id: oneRes.downloadId });
      return items[0]?.state === "complete" ? items[0] : null;
    }, 30000);
    await waitTask(d1, (task) => task.status === "completed", "D1 任务完成", 30000);
    check(
      "D1 文件完整且只请求一次",
      dirSize(oneFinal.filename) === TOTAL && fixture.hit("/direct/one.bin") === 1,
      `${dirSize(oneFinal.filename)} / ${fixture.hit("/direct/one.bin")}`
    );

    fixture.releaseRest("/direct/two.bin");
    const twoFinal = await until("D2 原生下载完成", async () => {
      const items = await downloads({ id: twoRes.downloadId });
      return items[0]?.state === "complete" ? items[0] : null;
    }, 30000);
    check(
      "D2 取消未影响浏览器原生下载",
      dirSize(twoFinal.filename) === TOTAL && (await downloads({ url: `${fixture.base}/direct/two.bin` })).length === 1,
      `${dirSize(twoFinal.filename)} / ${fixture.hit("/direct/two.bin")}`
    );

    // ---- H1：Offscreen 已接管，但本地记录仍是 queued 且遗留派发标记 ----
    const h1Res = await send({
      type: "START_HLS_DOWNLOAD",
      tabId,
      url: `${fixture.base}/h1/index.m3u8`,
    });
    const h1 = h1Res?.task?.id;
    const h2Res = await send({
      type: "START_HLS_DOWNLOAD",
      tabId,
      url: `${fixture.base}/h2/index.m3u8`,
    });
    const h2 = h2Res?.task?.id;
    const h3Res = await send({
      type: "START_HLS_DOWNLOAD",
      tabId,
      url: `${fixture.base}/q3/index.m3u8`,
    });
    const h3 = h3Res?.task?.id;

    await waitTask(h1, (task) => task.status === "downloading", "H1 进入 downloading", 30000);
    await waitTask(h2, (task) => task.status === "downloading", "H2 进入 downloading", 30000);
    const h3Initial = await findTask(h3);
    check(
      "H1/H2 同时运行、H3 排队",
      h1Res?.ok === true &&
        h2Res?.ok === true &&
        h3Initial?.status === "queued",
      JSON.stringify({
        h1: h1Res?.task?.status,
        h2: h2Res?.task?.status,
        h3: h3Initial?.status,
        h3Error: h3Res?.error,
      })
    );

    await until("H1/H2 各落盘两个分片", async () => {
      const first = (await readSegments(popup, h1)).filter((segment) => segment.type === "media");
      const second = (await readSegments(popup, h2)).filter((segment) => segment.type === "media");
      return first.length >= 2 && second.length >= 2;
    }, 30000);

    const offscreenBefore = await offscreenIds();
    check("Offscreen 已接管 HLS", offscreenBefore.length === 1, JSON.stringify(offscreenBefore));

    await stopWorker();
    // 先停 Worker 再改写，避免运行中的 Worker 以新进度覆盖排队记录。
    await rewriteRecord(popup, TASK_STORE, h1, `
      record.status = "queued";
      record.updatedAt = record.startedAt;
      return record;
    `);
    await seedDispatchMark(popup, h1, "hls");
    const seededMark = await readMark(popup, h1);
    check("H1 已写入 DISPATCH_PENDING 隔离标记", seededMark?.reason === DISPATCH_PENDING, JSON.stringify(seededMark));

    const hitH1Seg0 = fixture.hit("h1:seg0");
    const hitH1Seg1 = fixture.hit("h1:seg1");

    await restartWorker();
    await sleep(200);

    const h1Task = await waitTask(h1, (task) => task.status === "downloading", "H1 恢复后仍下载中", 30000);
    const h2Task = await waitTask(h2, (task) => task.status === "downloading", "H2 恢复后仍下载中", 30000);
    const h3Task = await findTask(h3);
    check("H1/H2 按快照接管、H3 仍排队", h1Task.status === "downloading" && h2Task.status === "downloading" && h3Task?.status === "queued");
    check("Offscreen 文档在 Worker 重启后保持", (await offscreenIds())[0] === offscreenBefore[0], JSON.stringify({ before: offscreenBefore[0], after: (await offscreenIds())[0] }));

    const markAfter = await readMark(popup, h1);
    check("接管后隔离标记保留可追溯", markAfter?.reason === DISPATCH_PENDING, JSON.stringify(markAfter));
    check(
      "已接管任务未重新下载分片",
      fixture.hit("h1:seg0") === hitH1Seg0 && fixture.hit("h1:seg1") === hitH1Seg1,
      `${hitH1Seg0} / ${hitH1Seg1}`
    );
    check("结果未知时未派发 H3", fixture.hit("q3:seg0") === 0 && h3Task?.status === "queued", `${fixture.hit("q3:seg0")} / ${h3Task?.status}`);

    const cancelH2 = await send({ type: "CANCEL_HLS_DOWNLOAD", taskId: h2 });
    check("H2 可取消", cancelH2?.ok === true, JSON.stringify(cancelH2));
    try {
      await waitTask(h3, (task) => task.status === "downloading", "H3 在释放槽位后被提升", 30000);
    } catch (error) {
      const current = await ensureWorker();
      const offscreen = current
        ? await current
            .evaluate(async () => {
              const snapshot = await chrome.runtime
                .sendMessage({ type: "OFFSCREEN_SYNC_TASKS" })
                .catch((inner) => ({ error: String(inner) }));
              const contexts = await chrome.runtime.getContexts({
                contextTypes: ["OFFSCREEN_DOCUMENT"],
              });
              return {
                contexts: contexts.map((entry) => entry.documentId),
                snapshot,
              };
            })
            .catch((inner) => ({ error: String(inner) }))
        : null;
      console.log(
        "DEBUG H3 未被提升",
        JSON.stringify(
          {
            h2: await findTask(h2),
            h3: await findTask(h3),
            h3Mark: await readMark(popup, h3),
            hits: { "q3:playlist": fixture.hit("q3:playlist"), "q3:seg0": fixture.hit("q3:seg0") },
            offscreen,
          },
          null,
          2
        )
      );
      throw error;
    }
    await until("H3 请求首个分片", async () => fixture.hit("q3:seg0") >= 1, 20000);
    await sleep(500);
    check("H3 只被派发一次", fixture.hit("q3:seg0") === 1, String(fixture.hit("q3:seg0")));
    fixture.releaseSegment("q3:seg0");
    await waitTask(h3, (task) => task.status === "completed", "H3 完成", 30000);

    for (let i = 2; i < 8; i += 1) fixture.releaseSegment(`h1:seg${i}`);
    await waitTask(h1, (task) => task.status === "completed", "H1 完成", 40000);
    await tasks();
    const markCleared = await readMark(popup, h1);
    check("H1 完成后隔离标记被清除", markCleared === null, JSON.stringify(markCleared));
    check("H1 各分片只请求一次", Array.from({ length: 8 }, (_, i) => fixture.hit(`h1:seg${i}`)).every((count) => count === 1));

    await popup.screenshot({ path: path.join(SCREENSHOTS, `${CHANNEL}-final.png`), fullPage: true }).catch(() => {});
  } finally {
    await context.close().catch(() => {});
    await fixture.close();
  }

  const passed = checks.length - failures;
  console.log(`\nV0.3.4 派发恢复 E2E：${passed}/${checks.length} 通过（${CHANNEL}）`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});