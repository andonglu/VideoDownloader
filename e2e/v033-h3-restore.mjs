/**
 * V0.3.3-H3 真实浏览器恢复验收。
 *
 * H3-D1 启动一个带非默认清晰度 / 音轨的 DASH 任务并让分片挂起，
 * 关闭浏览器后用同一 userDataDir 重新打开，立刻点「继续」（不先睡眠数秒），
 * 不得返回「任务不存在」，且恢复后仍使用原来的 representation ID。
 *
 * H3-L1 直播选择非默认 Variant，暂停后关闭浏览器，重新打开后立刻继续，
 * 仍应请求原来的 Variant。
 *
 * 运行：先 npm run build，再 npm run e2e:v033:h3-restore
 *
 * 重启方式与 v025d / queue-persist 相同：关闭浏览器 + 复用同一 userDataDir。
 */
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
const DIST = path.resolve(process.env.VD_RC_DIST || path.join(ROOT, "dist"));
const CHANNEL = process.env.E2E_CHANNEL || undefined;
const COMMITTED = process.env.VD_RESTORE_COMMITTED === "1";
const ARTIFACTS = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-h3-restore-artifacts-")
);
const PORT = 8103;
const BASE = `http://localhost:${PORT}`;
const PAGE = "/e2e/v033-h3-restore-test.html";
const DASH_SAMPLE = "e2e/media/dash-samples/d1-template";
const DASH_PREFIX = "/e2e/h3-restore/dash";
const LIVE_PREFIX = "/e2e/h3-restore/live";

const dashHits = { mpd: 0, chosenVideo: 0, otherVideo: 0, chosenAudio: 0, otherAudio: 0 };
const liveHits = { master: 0, high: 0, low: 0, committed: 0, next: 0 };
const dashCommittedHits = { video: 0, audio: 0 };
let liveAfterRestart = false;

function sendSegment(res, filename, contentType) {
  res.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
  res.end(fs.readFileSync(filename));
}

const LIVE_MEDIA = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:1",
  "#EXTINF:5.0,",
  "seg.ts",
  "",
].join("\n");
const LIVE_MEDIA_EXTENDED = `${LIVE_MEDIA}#EXTINF:5.0,\nnext.ts\n`;

const LIVE_MASTER = [
  "#EXTM3U",
  "#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720",
  "high.m3u8",
  "#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360",
  "low.m3u8",
  "",
].join("\n");

function parseDashRepresentations(mpdText) {
  const sets = [];
  const setRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g;
  let setMatch;
  while ((setMatch = setRe.exec(mpdText))) {
    const attrs = setMatch[1] ?? "";
    const body = setMatch[2] ?? "";
    const contentType = /contentType="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const mimeType = /mimeType="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const reps = [];
    const repRe = /<Representation\b([^>]*)>/g;
    let repMatch;
    while ((repMatch = repRe.exec(body))) {
      const repAttrs = repMatch[1] ?? "";
      const id = /(?:\sid|id)="([^"]+)"/.exec(repAttrs)?.[1];
      const bandwidth = Number(/bandwidth="([^"]+)"/.exec(repAttrs)?.[1] ?? 0);
      if (id) reps.push({ id, bandwidth });
    }
    const kind = contentType.includes("audio") || mimeType.includes("audio")
      ? "audio"
      : contentType.includes("video") || mimeType.includes("video")
        ? "video"
        : "other";
    if (reps.length) sets.push({ kind, reps: reps.sort((a, b) => b.bandwidth - a.bandwidth) });
  }
  const video = sets.find((item) => item.kind === "video")?.reps ?? [];
  const audio = sets.find((item) => item.kind === "audio")?.reps ?? [];
  const defaultVideo = video[0]?.id ?? null;
  const chosenVideo = video.length > 1 ? video[video.length - 1].id : defaultVideo;
  const defaultAudio = audio[0]?.id ?? null;
  const chosenAudio = audio.length > 1 ? audio[audio.length - 1].id : defaultAudio;
  return { video, audio, defaultVideo, chosenVideo, defaultAudio, chosenAudio };
}

const dashDir = path.join(ROOT, DASH_SAMPLE);
// 用同一套真实媒体为两个轨道各提供一个默认选项，确保恢复误选默认 ID 会被发现。
const dashManifest = fs.readFileSync(path.join(dashDir, "manifest.mpd"), "utf8")
  .replace(/<Representation id="([01])"[\s\S]*?<\/Representation>/g, (representation, id) => {
    const alternative = representation.replace(`id="${id}"`, `id="${Number(id) + 2}"`)
      .replace(/bandwidth="(\d+)"/, (_match, bandwidth) => `bandwidth="${Number(bandwidth) * 2}"`);
    return `${alternative}\n${representation}`;
  });
const dashChoice = parseDashRepresentations(dashManifest);

const dashRoutes = {};
for (const name of fs.readdirSync(dashDir)) {
  const otherName = name.replace(/^(init|seg)-([01])/, (_match, kind, id) => `${kind}-${Number(id) + 2}`);
  const url = `${DASH_PREFIX}/${name}`;
  if (otherName !== name) {
    dashRoutes[`${DASH_PREFIX}/${otherName}`] = {
      handler: (_req, res) => {
        if (name.startsWith("seg-")) dashHits[name.startsWith("seg-0-") ? "otherVideo" : "otherAudio"] += 1;
        sendSegment(res, path.join(dashDir, name), "video/iso.segment");
      },
    };
  }
  if (/^seg-/i.test(name)) {
    dashRoutes[url] = {
      handler: (req, res) => {
        const isVideo = /seg-0-/.test(name);
        const isAudio = /seg-1-/.test(name);
        if (isVideo) {
          if (String(dashChoice.chosenVideo) === "0" || name.includes(`-${dashChoice.chosenVideo}-`)) {
            dashHits.chosenVideo += 1;
          } else {
            dashHits.otherVideo += 1;
          }
        } else if (isAudio) {
          if (String(dashChoice.chosenAudio) === "1" || name.includes(`-${dashChoice.chosenAudio}-`)) {
            dashHits.chosenAudio += 1;
          } else {
            dashHits.otherAudio += 1;
          }
        }
        if (name.endsWith("-00001.m4s")) {
          dashCommittedHits[isVideo ? "video" : "audio"] += 1;
          if (COMMITTED) sendSegment(res, path.join(dashDir, name), "video/iso.segment");
        }
      },
    };
  }
}
dashRoutes[`${DASH_PREFIX}/manifest.mpd`] = {
  handler: (req, res) => {
    dashHits.mpd += 1;
    res.writeHead(200, { "content-type": "application/dash+xml" });
    res.end(dashManifest);
  },
};

const liveLowUri = `${BASE}${LIVE_PREFIX}/low.m3u8`;
const liveRoutes = {
  [`${LIVE_PREFIX}/master.m3u8`]: {
    handler: (_req, res) => {
      liveHits.master += 1;
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end(LIVE_MASTER);
    },
  },
  [`${LIVE_PREFIX}/high.m3u8`]: {
    handler: (_req, res) => {
      liveHits.high += 1;
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end(LIVE_MEDIA);
    },
  },
  [`${LIVE_PREFIX}/low.m3u8`]: {
    handler: (_req, res) => {
      liveHits.low += 1;
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" });
      res.end(liveAfterRestart && COMMITTED ? LIVE_MEDIA_EXTENDED : LIVE_MEDIA);
    },
  },
  [`${LIVE_PREFIX}/seg.ts`]: { handler: (_req, res) => {
    liveHits.committed += 1;
    if (COMMITTED) sendSegment(res, path.join(ROOT, "e2e/media/samples/s1-ts/seg000.ts"), "video/mp2t");
  } },
  [`${LIVE_PREFIX}/next.ts`]: { handler: (_req, res) => {
    liveHits.next += 1;
    if (liveAfterRestart && COMMITTED) sendSegment(res, path.join(ROOT, "e2e/media/samples/s1-ts/seg001.ts"), "video/mp2t");
  } },
};

const routes = { ...dashRoutes, ...liveRoutes };

async function activeTabId(popup) {
  return popup.evaluate(async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0]?.id ?? null;
  });
}

async function startDash(popup, tabId, url, videoRepresentationId, audioRepresentationId) {
  return popup.evaluate(
    async ({ tabId: id, url: source, videoRepresentationId: videoId, audioRepresentationId: audioId }) =>
      chrome.runtime.sendMessage({
        type: "START_DASH_DOWNLOAD",
        tabId: id,
        url: source,
        videoRepresentationId: videoId,
        audioRepresentationId: audioId,
      }),
    { tabId, url, videoRepresentationId, audioRepresentationId }
  );
}

async function startLive(popup, tabId, url, variantUri = null) {
  return popup.evaluate(
    async ({ tabId: id, url: source, variantUri: variant }) =>
      chrome.runtime.sendMessage({
        type: "START_LIVE_RECORDING",
        tabId: id,
        url: source,
        variantUri: variant,
      }),
    { tabId, url, variantUri }
  );
}

async function control(popup, type, taskId) {
  return popup.evaluate(
    async ({ type: msg, taskId: id }) =>
      chrome.runtime.sendMessage({ type: msg, taskId: id }),
    { type, taskId }
  );
}

async function listAll(popup) {
  return popup.evaluate(async () => {
    const res = await chrome.runtime.sendMessage({
      type: "GET_ALL_UNIFIED_TASKS",
    });
    return res?.tasks ?? [];
  });
}

function findByUrl(tasks, frag) {
  return tasks.find((item) =>
    String(item.task?.sourceUrl ?? "").includes(frag)
  );
}

async function waitForStatus(popup, frag, statuses, timeout = 20000) {
  const wanted = Array.isArray(statuses) ? statuses : [statuses];
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeout) {
    const tasks = await listAll(popup);
    last = findByUrl(tasks, frag) ?? null;
    if (wanted.includes(last?.task?.status)) return last;
    if (last?.task?.status === "failed" || last?.task?.status === "canceled") {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return last;
}

async function readStoreRecord(session, storeName, taskId) {
  const workers = session.context.serviceWorkers();
  const worker = workers[workers.length - 1];
  if (!worker) throw new Error("missing service worker");
  return worker.evaluate(async ({ storeName: store, taskId: id }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("video-downloader-hls");
      req.onerror = () => reject(req.error ?? new Error("idb open failed"));
      req.onsuccess = () => resolve(req.result);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(store, "readonly");
        const objectStore = tx.objectStore(store);
        const get = store === "segments" ? objectStore.index("taskId").getAll(id) : objectStore.get(id);
        get.onerror = () => reject(get.error ?? new Error("idb get failed"));
        get.onsuccess = () => resolve(store === "segments"
          ? get.result.map(({ uri, blob }) => ({ uri, bytes: blob.size }))
          : get.result ?? null);
      });
    } finally {
      db.close();
    }
  }, { storeName, taskId });
}

async function waitForCommitted(session, taskId, suffixes) {
  const deadline = Date.now() + 10000;
  let records;
  do {
    records = await readStoreRecord(session, "segments", taskId);
    if (suffixes.every((suffix) => records.some(({ uri, bytes }) => bytes > 0 && uri.endsWith(suffix)))) {
      return { found: true, records };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  return { found: false, records };
}

async function relaunch(userDataDir) {
  return launchExtension({
    dist: DIST,
    userDataDir,
    channel: CHANNEL,
    browsersPath: path.join(ROOT, ".pw-browsers"),
  });
}

const staticServer = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes,
});

async function runDashImmediateContinue() {
  const userDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "vd-e2e-h3-dash-")
  );
  let session;
  try {
    session = await launchExtension({
      dist: DIST,
      channel: CHANNEL,
      browsersPath: path.join(ROOT, ".pw-browsers"),
      userDataDir,
    });
    const testPage = await session.context.newPage();
    await testPage.goto(`${BASE}${PAGE}`, { waitUntil: "load" });
    let popup = await openPopup(session.context, session.extensionId);
    await refreshFrom(popup, testPage);
    const tabId = await activeTabId(popup);
    check("D0a", "获得测试页 tabId，并解析出 DASH representation", Boolean(tabId) && Boolean(dashChoice.chosenVideo), JSON.stringify({ tabId, dashChoice }));

    dashHits.mpd = 0;
    dashHits.chosenVideo = 0;
    dashHits.otherVideo = 0;
    dashHits.chosenAudio = 0;
    dashHits.otherAudio = 0;

    const started = await startDash(
      popup,
      tabId,
      `${BASE}${DASH_PREFIX}/manifest.mpd`,
      dashChoice.chosenVideo,
      dashChoice.chosenAudio
    );
    const taskId = started?.taskId ?? started?.task?.id;
    const running = await waitForStatus(popup, "h3-restore/dash", ["downloading", "paused"], 30000);
    check(
      "D0b",
      "DASH 任务已开始（下载中或已暂停）",
      started?.ok !== false && Boolean(taskId) && ["downloading", "paused"].includes(running?.task?.status),
      JSON.stringify({ started, taskId, running: running?.task })
    );

    if (COMMITTED) {
      const suffixes = [dashChoice.chosenVideo, dashChoice.chosenAudio]
        .filter(Boolean).map((id) => `/seg-${id}-00001.m4s`);
      const evidence = await waitForCommitted(session, taskId, suffixes);
      check("D-commit", "重启前已实存 DASH 视频与音频分片", evidence.found, JSON.stringify(evidence));
    }
    if (running?.task?.status === "downloading") {
      const paused = await control(popup, "PAUSE_DASH_DOWNLOAD", taskId);
      const afterPause = await waitForStatus(popup, "h3-restore/dash", "paused", 10000);
      check(
        "D0c",
        "关闭前可将 DASH 任务暂停",
        paused?.ok === true && afterPause?.task?.status === "paused",
        JSON.stringify({ paused, afterPause: afterPause?.task })
      );
    } else {
      check("D0c", "任务在关闭前已是可继续的暂停状态", running?.task?.status === "paused", JSON.stringify(running?.task));
    }

    const storedBefore = await readStoreRecord(session, "dashTasks", taskId);
    check(
      "D0d",
      "IndexedDB 已提交暂停状态并保留所选清晰度与音轨",
      storedBefore?.status === "paused" &&
        storedBefore?.videoRepresentationId === dashChoice.chosenVideo &&
        (dashChoice.chosenAudio == null || storedBefore?.audioRepresentationId === dashChoice.chosenAudio),
      JSON.stringify({ storedBefore, dashChoice })
    );

    const hitsBeforeRestart = { ...dashHits };
    const committedHitsBefore = { ...dashCommittedHits };

    await popup.close();
    await session.context.close();
    session = await relaunch(userDataDir);

    // 立刻继续：只打开 Popup 以便发送消息，不先 list、不加数秒等待。
    popup = await openPopup(session.context, session.extensionId);
    const resumed = await control(popup, "RESUME_DASH_DOWNLOAD", taskId);
    check(
      "D1",
      "重启后立即继续，不得返回「任务不存在」",
      resumed?.ok === true && !String(resumed?.error ?? "").includes("任务不存在"),
      JSON.stringify({ resumed, taskId, elapsedHint: "no extra sleep after popup open" })
    );

    // 立即读记录，不额外等待数秒。分片被故意挂起后，长时间等待可能把任务拖进失败，
    // 与「立刻继续能找到任务并沿用清晰度」不是同一件事。
    const hasChosenAudio = Boolean(dashChoice.chosenAudio);
    const hasOtherVideo = dashChoice.video.length > 1;
    const hasOtherAudio = dashChoice.audio.length > 1;
    const waitHitsFrom = Date.now();
    while (Date.now() - waitHitsFrom < 15000) {
      if (dashHits.chosenVideo > hitsBeforeRestart.chosenVideo &&
          (!hasChosenAudio || dashHits.chosenAudio > hitsBeforeRestart.chosenAudio)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    const storedAfter = await readStoreRecord(session, "dashTasks", taskId);
    const after = findByUrl(await listAll(popup), "h3-restore/dash");
    const listed = after?.task;
    const videoId = listed?.videoRepresentationId ?? storedAfter?.videoRepresentationId;
    const audioId = listed?.audioRepresentationId ?? storedAfter?.audioRepresentationId;
    check(
      "D2",
      "继续后任务可找到，沿用原清晰度 / 音轨，并实际请求所选分片",
      listed?.id === taskId &&
        videoId === dashChoice.chosenVideo &&
        (dashChoice.chosenAudio == null || audioId === dashChoice.chosenAudio) &&
        dashHits.chosenVideo > hitsBeforeRestart.chosenVideo &&
        (!hasChosenAudio || dashHits.chosenAudio > hitsBeforeRestart.chosenAudio) &&
        (!hasOtherVideo || dashHits.otherVideo === hitsBeforeRestart.otherVideo) &&
        (!hasOtherAudio || dashHits.otherAudio === hitsBeforeRestart.otherAudio),
      JSON.stringify({
        after: listed,
        storedAfter,
        hits: { ...dashHits },
        hitsBeforeRestart,
        trackCounts: {
          video: dashChoice.video.length,
          audio: dashChoice.audio.length,
        },
      })
    );

    if (COMMITTED) {
      check("D-no-refetch", "DASH 下载缺失分片时未重抓已提交分片",
        dashHits.chosenVideo > hitsBeforeRestart.chosenVideo &&
        (!hasChosenAudio || dashHits.chosenAudio > hitsBeforeRestart.chosenAudio) &&
        dashCommittedHits.video === committedHitsBefore.video &&
        dashCommittedHits.audio === committedHitsBefore.audio,
        JSON.stringify({ committedHitsBefore, after: dashCommittedHits }));
    }
    await shoot(popup, path.join(ARTIFACTS, "v033-h3-dash-resume.png"));
  } catch (error) {
    check("D-error", "DASH 重启用例未抛出异常", false, String(error?.stack ?? error));
  } finally {
    if (session?.context) await session.context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

async function runLiveVariantRestart() {
  const userDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "vd-e2e-h3-live-")
  );
  let session;
  try {
    session = await launchExtension({
      dist: DIST,
      channel: CHANNEL,
      browsersPath: path.join(ROOT, ".pw-browsers"),
      userDataDir,
    });
    const testPage = await session.context.newPage();
    await testPage.goto(`${BASE}${PAGE}`, { waitUntil: "load" });
    let popup = await openPopup(session.context, session.extensionId);
    await refreshFrom(popup, testPage);
    const tabId = await activeTabId(popup);

    liveHits.master = 0;
    liveHits.high = 0;
    liveHits.low = 0;

    const started = await startLive(
      popup,
      tabId,
      `${BASE}${LIVE_PREFIX}/master.m3u8`,
      liveLowUri
    );
    const taskId = started?.task?.id ?? started?.taskId;
    const running = await waitForStatus(popup, "h3-restore/live", ["recording", "downloading", "paused"], 30000);
    check(
      "L0a",
      "直播任务已开始（录制中或已暂停）",
      started?.ok !== false && Boolean(taskId) && Boolean(running?.task),
      JSON.stringify({ started, taskId, running: running?.task, hits: { ...liveHits } })
    );

    if (COMMITTED) {
      const evidence = await waitForCommitted(session, taskId, ["/seg.ts"]);
      check("L-commit", "重启前已实存 Live 分片", evidence.found, JSON.stringify(evidence));
    }
    if (running?.task?.status && running.task.status !== "paused") {
      const paused = await control(popup, "PAUSE_LIVE_RECORDING", taskId);
      const afterPause = await waitForStatus(popup, "h3-restore/live", ["paused", "observing"], 20000);
      const storedPause = await readStoreRecord(session, "liveTasks", taskId);
      const phase = storedPause?.recording?.phase ?? storedPause?.status;
      check(
        "L0b",
        "关闭前可将直播任务暂停",
        paused?.ok === true &&
          (afterPause?.task?.status === "paused" ||
            phase === "paused" ||
            storedPause?.status === "paused"),
        JSON.stringify({ paused, afterPause: afterPause?.task, storedPauseStatus: storedPause?.status, phase })
      );
    } else {
      check("L0b", "任务在关闭前已是可继续的暂停状态", running?.task?.status === "paused", JSON.stringify(running?.task));
    }

    const storedBefore = await readStoreRecord(session, "liveTasks", taskId);
    check(
      "L0c",
      "IndexedDB 已提交暂停状态与所选直播 Variant",
      storedBefore?.status === "paused" && storedBefore?.variantUri === liveLowUri,
      JSON.stringify({ storedBefore, liveLowUri, hits: { ...liveHits } })
    );

    const hitsBefore = { ...liveHits };
    await popup.close();
    await session.context.close();
    session = await relaunch(userDataDir);

    liveAfterRestart = true;
    popup = await openPopup(session.context, session.extensionId);
    const resumed = await control(popup, "RESUME_LIVE_RECORDING", taskId);
    check(
      "L1",
      "重启后立即继续直播，不得返回「任务不存在」",
      resumed?.ok === true && !String(resumed?.error ?? "").includes("任务不存在"),
      JSON.stringify({ resumed, taskId })
    );

    const startedAt = Date.now();
    let after = null;
    while (Date.now() - startedAt < 15000) {
      after = findByUrl(await listAll(popup), "h3-restore/live");
      if (liveHits.low > hitsBefore.low) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const storedAfter = await readStoreRecord(session, "liveTasks", taskId);
    check(
      "L2",
      "继续后仍使用原来的低码率 Variant，且未改去高码率",
      after?.task?.id === taskId && storedAfter?.variantUri === liveLowUri &&
        liveHits.master === hitsBefore.master &&
        liveHits.low > hitsBefore.low &&
        liveHits.high === hitsBefore.high,
      JSON.stringify({ after: after?.task, storedAfter, hits: { ...liveHits }, hitsBefore })
    );

    if (COMMITTED) {
      const evidence = await waitForCommitted(session, taskId, ["/seg.ts", "/next.ts"]);
      check("L-no-refetch", "Live 落库新分片且未重抓已提交分片",
        evidence.found && liveHits.next > hitsBefore.next && liveHits.committed === hitsBefore.committed,
        JSON.stringify({ evidence, hits: liveHits, hitsBefore }));
    }
    await shoot(popup, path.join(ARTIFACTS, "v033-h3-live-resume.png"));
  } catch (error) {
    check("L-error", "Live 重启用例未抛出异常", false, String(error?.stack ?? error));
  } finally {
    if (session?.context) await session.context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

const { check, finish } = createChecker();

try {
  await runDashImmediateContinue();
  await runLiveVariantRestart();
} catch (error) {
  check("HX", "脚本执行", false, String(error));
} finally {
  await closeServer(staticServer);
  const failed = finish();
  console.log(`artifacts at ${ARTIFACTS}`);
  process.exit(failed ? 1 : 0);
}
