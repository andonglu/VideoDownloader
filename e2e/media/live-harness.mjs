/**
 * V0.3.2-G / H 真实直播验收共享脚手架。
 *
 * 供 v032f.mjs / v032g.mjs 与 live-verify.mjs 复用：
 * ffmpeg 实时推流、播放列表累计、资源回收、报告 upsert。
 * H 阶段补强进程树清理、完整 URI / SHA-256 与请求计量。
 * 不进入扩展运行时。
 */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  refreshFrom,
  shoot,
  createChecker,
} from "../lib.mjs";

export const ROOT = path.resolve(".");
export const DIST = path.join(ROOT, "dist");
export const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
export const REPORTS = path.join(ROOT, "e2e", "media", "reports");
export const LIVE_E2E_JSON = path.join(REPORTS, "live-e2e.json");

const COMMON_FFMPEG = [
  "-hide_banner",
  "-loglevel",
  "error",
  "-re",
  "-f",
  "lavfi",
  "-i",
  "testsrc2=size=640x360:rate=25",
  "-f",
  "lavfi",
  "-i",
  "sine=frequency=440:sample_rate=48000",
  "-t",
  "12",
  "-c:v",
  "libx264",
  "-preset",
  "veryfast",
  "-profile:v",
  "high",
  "-pix_fmt",
  "yuv420p",
  "-g",
  "50",
  "-keyint_min",
  "50",
  "-sc_threshold",
  "0",
  "-c:a",
  "aac",
  "-b:a",
  "96k",
  "-ac",
  "2",
  "-f",
  "hls",
  "-hls_time",
  "1",
  "-hls_list_size",
  "3",
  "-hls_flags",
  "delete_segments",
];

/** 构造实时 HLS 推流参数：fmp4 或 mpegts，滚动窗口 + delete_segments */
export function buildLiveHlsArgs(segmentType) {
  const args = [...COMMON_FFMPEG];

  if (segmentType === "fmp4") {
    args.push(
      "-hls_segment_type",
      "fmp4",
      "-hls_fmp4_init_filename",
      "init.mp4",
      "-hls_segment_filename",
      "seg-%03d.m4s"
    );
  } else if (segmentType === "mpegts") {
    args.push(
      "-hls_segment_type",
      "mpegts",
      "-hls_segment_filename",
      "seg-%03d.ts"
    );
  } else {
    throw new Error(`未知 segmentType：${segmentType}`);
  }

  args.push("stream.m3u8");
  return args;
}

export function spawnLiveFfmpeg(streamDir, args) {
  fs.rmSync(streamDir, { recursive: true, force: true });
  fs.mkdirSync(streamDir, { recursive: true });

  let log = "";
  const child = spawn("ffmpeg", args, {
    cwd: streamDir,
    stdio: ["ignore", "ignore", "pipe"],
    // Linux：独立进程组，便于 stopProcess 对整棵树发信号。
    // Windows 仍走 taskkill /T，不要 detached，以免脱离控制台树。
    // 不要 unref，以免测试进程提前丢掉生命周期。
    ...(process.platform === "win32" ? {} : { detached: true }),
  });

  child.stderr.on("data", (chunk) => {
    log += String(chunk);
  });

  const done = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
    child.on("error", (error) =>
      resolve({ code: -1, signal: String(error) })
    );
  });

  return {
    child,
    done,
    getLog: () => log,
  };
}

/**
 * 判断子进程是否已经退出。
 * 不能使用 child.killed：它只表示 kill() 是否发出过信号，不表示进程已退出。
 */
export function processHasExited(child) {
  if (!child) return true;
  if (child.exitCode !== null || child.signalCode !== null) return true;
  if (child.__exited) return true;
  return false;
}

function markExited(child) {
  if (child) child.__exited = true;
}

function waitForClose(child) {
  if (processHasExited(child)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      markExited(child);
      resolve();
    };
    child.once("close", done);
    child.once("exit", () => markExited(child));
  });
}

function runTaskkill(pid, spawnFn) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      resolve({ code: code ?? (error ? -1 : 0), error: error ?? null });
    };

    try {
      const killer = spawnFn("taskkill", ["/pid", String(pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("close", (code) => finish(code));
      killer.once("error", (error) => finish(-1, error));
    } catch (error) {
      finish(-1, error);
    }

    setTimeout(() => finish(-1, new Error("taskkill timeout")), 5000);
  });
}

async function terminateWindowsTree(child, spawnFn) {
  if (!child?.pid || processHasExited(child)) return;
  const first = await runTaskkill(child.pid, spawnFn);
  if (processHasExited(child)) return;
  // 失败再重试一次（进程已消失时的非 0 也再试一次，代价很小）
  if (first.code !== 0) {
    await runTaskkill(child.pid, spawnFn);
  }
}

function terminatePosixTree(child, signal, { killGroup, killProcess }) {
  if (!child?.pid || processHasExited(child)) return;
  try {
    killGroup(child.pid, signal);
  } catch {
    try {
      killProcess(child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // 进程可能已经退出
      }
    }
  }
}

/**
 * 结束 ffmpeg 及其进程树。
 * Windows 等待 taskkill /T /F 完成；Linux 向进程组发信号。
 */
export async function stopProcess(child, timeoutMs = 4000, options = {}) {
  if (processHasExited(child)) return;

  const platform = options.platform ?? process.platform;
  const spawnFn = options.spawnFn ?? spawn;
  const killGroup =
    options.killGroup ?? ((pid, signal) => process.kill(-pid, signal));
  const killProcess =
    options.killProcess ?? ((pid, signal) => process.kill(pid, signal));

  const finished = waitForClose(child);

  try {
    if (platform === "win32") {
      await terminateWindowsTree(child, spawnFn);
    } else {
      terminatePosixTree(child, "SIGTERM", { killGroup, killProcess });
    }
  } catch {
    // 进程可能已经退出
  }

  if (!processHasExited(child)) {
    await Promise.race([
      finished,
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  if (!processHasExited(child)) {
    try {
      if (platform === "win32") {
        await terminateWindowsTree(child, spawnFn);
      } else {
        terminatePosixTree(child, "SIGKILL", { killGroup, killProcess });
      }
    } catch {
      // ignore
    }
    await Promise.race([
      finished,
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }
}

export function removeTempDirs(dirs) {
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 目录可能被占用，验收结束再尽力清理即可
    }
  }
}

export async function cleanupLiveResources({
  ffmpeg,
  server,
  context,
  tempDirs = [],
} = {}) {
  if (ffmpeg) await stopProcess(ffmpeg);
  if (context) {
    try {
      await context.close();
    } catch {
      // ignore
    }
  }
  if (server) {
    try {
      await closeServer(server);
    } catch {
      // ignore
    }
  }
  removeTempDirs(tempDirs);
}

export async function waitForPlaylist(
  file,
  predicate,
  timeoutMs = 20_000
) {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, "utf8");
      if (predicate(text)) return text;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`ffmpeg 未在 ${timeoutMs}ms 内生成可用 M3U8`);
}

export function toFullUri(url, baseUrl) {
  const raw = String(url ?? "").split("?")[0];
  if (!raw) return raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (!baseUrl) return raw;
  try {
    return new URL(raw, baseUrl).href;
  } catch {
    return raw;
  }
}

export function isMediaSegmentName(name) {
  return /\.(ts|m4s)$/i.test(String(name ?? ""));
}

export function hashBuffer(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? "");
  return {
    sha256: createHash("sha256").update(buf).digest("hex"),
    bytes: buf.length,
  };
}

export function hashFileIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const data = fs.readFileSync(filePath);
    return { ...hashBuffer(data), source: "file" };
  } catch {
    return null;
  }
}

/** 解析 M3U8，收集 EXTINF / URI / MEDIA-SEQUENCE 身份；可展开完整 URI */
export function parseM3u8Segments(text, { baseUrl } = {}) {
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

    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      targetDuration = Number(line.slice("#EXT-X-TARGETDURATION:".length));
      continue;
    }

    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      mediaSequence = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length));
      continue;
    }

    if (line.startsWith("#EXT-X-MAP:")) {
      hasMap = true;
      const match = /URI="([^"]+)"/.exec(line);
      if (match) {
        mapUri = match[1].split("?")[0];
        mapFullUri = toFullUri(mapUri, baseUrl);
      }
      continue;
    }

    if (line.startsWith("#EXTINF:")) {
      extinf = Number(line.slice(8).split(",")[0]);
      continue;
    }

    if (line === "#EXT-X-ENDLIST") {
      hasEndList = true;
      continue;
    }

    if (line && !line.startsWith("#") && extinf != null) {
      const uri = line.split("?")[0];
      segments.push({
        uri,
        fullUri: toFullUri(uri, baseUrl),
        name: uri.split("/").pop(),
        extinf,
        mediaSequence,
      });
      mediaSequence += 1;
      extinf = null;
    }
  }

  return {
    segments,
    targetDuration,
    hasEndList,
    hasMap,
    mapUri,
    mapFullUri,
  };
}

function applyFileHash(segment, streamDir) {
  if (!segment || segment.sha256 || !streamDir) return segment;
  const relative = segment.uri || segment.name;
  if (!relative) return segment;
  const filePath = path.join(streamDir, relative);
  const hashed = hashFileIfExists(filePath);
  if (hashed) {
    segment.sha256 = hashed.sha256;
    segment.bytes = hashed.bytes;
    segment.hashSource = hashed.source;
  }
  return segment;
}

/**
 * 轮询累计滚动窗口里出现过的全部分片（含已被 delete_segments 删掉的）。
 * 首次见到且文件仍在时归档 SHA-256；文件已被删则可由 HTTP 成功响应补档。
 */
export function startPlaylistCollector(file, { baseUrl, streamDir } = {}) {
  const seen = new Map();
  let lastText = "";
  const dir = streamDir ?? (file ? path.dirname(file) : undefined);

  const tick = () => {
    if (!fs.existsSync(file)) return;
    lastText = fs.readFileSync(file, "utf8");
    const parsed = parseM3u8Segments(lastText, { baseUrl });

    for (const segment of parsed.segments) {
      if (!seen.has(segment.mediaSequence)) {
        seen.set(segment.mediaSequence, applyFileHash({ ...segment }, dir));
      } else {
        applyFileHash(seen.get(segment.mediaSequence), dir);
      }
    }
  };

  const timer = setInterval(tick, 200);
  tick();

  return {
    stop() {
      clearInterval(timer);
      tick();
    },
    snapshot() {
      return {
        segments: [...seen.values()].sort(
          (a, b) => a.mediaSequence - b.mediaSequence
        ),
        lastText,
        parsed: parseM3u8Segments(lastText, { baseUrl }),
      };
    },
    archiveFromHttp({ url, status, bytes, sha256 } = {}) {
      if (![200, 206].includes(Number(status))) return null;
      if (!sha256) return null;
      const fullUri = toFullUri(url, baseUrl);
      const name = String(fullUri || url || "")
        .split("?")[0]
        .split("/")
        .pop();
      if (!isMediaSegmentName(name)) return null;

      const segment = [...seen.values()].find(
        (item) => item.fullUri === fullUri || item.name === name
      );
      if (!segment || segment.sha256) return segment ?? null;
      segment.sha256 = sha256;
      segment.bytes = Number.isFinite(Number(bytes)) ? Number(bytes) : null;
      segment.hashSource = "http";
      return segment;
    },
  };
}

export function uniqueMediaSegmentHits(hits = []) {
  const hasStatus = hits.some((hit) => hit && hit.httpStatus != null);
  const selected = [];
  const seen = new Set();

  const successful = (hit) =>
    !hasStatus || [200, 206].includes(Number(hit.httpStatus));

  for (const hit of hits) {
    const url = hit?.fullUri || hit?.url || (typeof hit === "string" ? hit : "");
    const name = String(url)
      .split("?")[0]
      .split("/")
      .pop();

    if (!isMediaSegmentName(name)) continue;
    if (!successful(hit)) continue;

    const key = hit?.fullUri || toFullUri(url) || name;
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push({
      ...((hit && typeof hit === "object") ? hit : { url }),
      name,
      fullUri: hit?.fullUri || toFullUri(url),
    });
  }

  return selected;
}

export function uniqueMediaHits(hits) {
  return uniqueMediaSegmentHits(hits).map((hit) => hit.name);
}

export function findFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findFiles(full));
    else out.push(full);
  }

  return out;
}

export function copyNewestDownload(downloadsPath, destPath) {
  const files = findFiles(downloadsPath).sort(
    (a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs
  );
  const downloaded = files[0];

  if (downloaded) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(downloaded, destPath);
  }

  return {
    downloaded: downloaded ?? null,
    destPath,
    bytes: fs.existsSync(destPath) ? fs.statSync(destPath).size : -1,
  };
}

/**
 * 把一个样本写入 live-e2e.json，不覆盖其它样本。
 * 同时保留顶层 product 等字段，兼容 V0.3.2-F 的旧读取方式。
 */
export function upsertLiveReport(reportPath, sample) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });

  let current = { samples: [] };

  if (fs.existsSync(reportPath)) {
    try {
      current = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    } catch {
      current = { samples: [] };
    }
  }

  let samples = Array.isArray(current.samples) ? [...current.samples] : [];

  if (samples.length === 0 && current.product) {
    samples.push({
      id: "live-fmp4",
      product: current.product,
      sourceUrl: current.sourceUrl,
      task: current.task,
      ffmpeg: current.ffmpeg,
      results: current.results,
    });
  }

  samples = samples.filter((item) => item.id !== sample.id);
  samples.push(sample);

  const out = {
    stage: "V0.3.2-H",
    generatedAt: new Date().toISOString(),
    samples,
  };

  const fmp4 = samples.find((item) => item.id === "live-fmp4");
  const primary = fmp4 ?? samples[0];

  if (primary) {
    out.product = primary.product;
    out.sourceUrl = primary.sourceUrl;
    out.task = primary.task;
    out.ffmpeg = primary.ffmpeg;
    out.results = primary.results;
  }

  fs.writeFileSync(reportPath, JSON.stringify(out, null, 2) + "\n");
  return out;
}

export function readGlobalListFn() {
  return () => {
    const section = document.querySelector(".download-tasks");
    const rows = [...document.querySelectorAll(".download-task")].map(
      (el) => {
        const live = el.querySelector("[data-live-status]");
        const hls = el.querySelector("[data-task-status]");
        const dash = el.querySelector("[data-dash-status]");
        return {
          id: el.getAttribute("data-task-id"),
          kind: el.getAttribute("data-task-kind"),
          binding: el.getAttribute("data-task-binding"),
          liveStatus: live?.getAttribute("data-live-status") ?? null,
          taskStatus: hls?.getAttribute("data-task-status") ?? null,
          dashStatus: dash?.getAttribute("data-dash-status") ?? null,
          rate: (live ?? hls ?? dash)?.getAttribute("data-task-rate") ?? null,
          eta: (live ?? hls ?? dash)?.getAttribute("data-task-eta") ?? null,
          kindLabel: (
            el.querySelector(".download-task-kind")?.textContent ?? ""
          ).trim(),
          text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
        };
      }
    );

    return {
      hasSection: Boolean(section),
      count: rows.length,
      rows,
    };
  };
}

export function readCardFn() {
  return () => {
    const cards = [...document.querySelectorAll(".video-card")];
    const card = cards.find((item) =>
      item
        .querySelector(".video-url")
        ?.textContent?.includes("/stream.m3u8")
    );
    const status = card?.querySelector("[data-live-status]");

    return {
      present: Boolean(card),
      recordButton: Boolean(card?.querySelector(".live-record-btn")),
      status: status?.getAttribute("data-live-status") ?? null,
      merge: status?.getAttribute("data-live-merge") ?? null,
      export: status?.getAttribute("data-live-export") ?? null,
      segments: Number(status?.getAttribute("data-live-segments") ?? 0),
      bytes: Number(status?.getAttribute("data-live-bytes") ?? 0),
      rate: status?.getAttribute("data-task-rate") ?? null,
      eta: status?.getAttribute("data-task-eta") ?? null,
      text: status?.querySelector(".hls-download-text")?.textContent ?? "",
      meta: status?.querySelector(".task-progress-meta")?.textContent ?? "",
    };
  };
}

/**
 * 真实浏览器扩展录制一条 ffmpeg 实时 HLS，并写出 / 更新 live-e2e.json。
 * 成功或失败路径都会关闭 HTTP Server、浏览器、ffmpeg，并清理临时目录。
 * @returns {number} 失败项数量
 */
export async function runLiveRecording({
  id,
  port,
  segmentType,
  pagePath,
  productName,
  streamDir,
  liveDir,
  profilePrefix,
  screenshotName,
  checks,
  sourceReady,
  sourcePass,
} = {}) {
  const { check, finish } = createChecker();
  const playlistFile = path.join(streamDir, "stream.m3u8");
  const productPath = path.join(liveDir, productName);
  const userDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `${profilePrefix}-profile-`)
  );
  const downloadsPath = fs.mkdtempSync(
    path.join(os.tmpdir(), `${profilePrefix}-downloads-`)
  );

  fs.mkdirSync(liveDir, { recursive: true });
  fs.mkdirSync(REPORTS, { recursive: true });

  const sourceUrl = `http://localhost:${port}/stream.m3u8`;
  const ffmpeg = spawnLiveFfmpeg(streamDir, buildLiveHlsArgs(segmentType));
  const collector = startPlaylistCollector(playlistFile, {
    baseUrl: sourceUrl,
    streamDir,
  });
  const hits = [];

  let server;
  let context;
  let saved = null;
  let clicked = false;
  let diagnostic = null;
  let ffmpegResult = { code: null, signal: null };
  let initialPlaylist = "";
  let finalPlaylist = "";
  let exportInfo = { downloaded: null, destPath: productPath, bytes: -1 };

  try {
    initialPlaylist = await waitForPlaylist(playlistFile, sourceReady);
    console.log("ffmpeg stream ready\n");

    server = await startStaticServer({
      root: streamDir,
      port,
      routes: {
        "/": {
          headers: { "content-type": "text/html; charset=utf-8" },
          body: fs.readFileSync(pagePath, "utf8"),
        },
      },
      onRequest(req, url) {
        const hit = {
          method: req.method,
          url,
          fullUri: toFullUri(url, sourceUrl),
          at: Date.now(),
          requestStatus: "issued",
          httpStatus: null,
          downloadedBytes: null,
          sha256: null,
        };
        req._liveHit = hit;
        hits.push(hit);
      },
      onResponse(info) {
        const hit = info.req?._liveHit;
        if (hit) {
          hit.requestStatus = "responded";
          hit.httpStatus = info.status;
          hit.downloadedBytes = info.bytes;
          hit.sha256 = info.sha256;
        }
        collector.archiveFromHttp(info);
      },
    });

    const launched = await launchExtension({
      dist: DIST,
      browsersPath: path.join(ROOT, ".pw-browsers"),
      channel: process.env.VD_BROWSER_CHANNEL || undefined,
      userDataDir,
      downloadsPath,
    });
    context = launched.context;
    const extensionId = launched.extensionId;

    console.log("extension id:", extensionId, "\n");

    const testPage = await context.newPage();
    await testPage.goto(`http://localhost:${port}/`, {
      waitUntil: "load",
    });

    const popup = await openPopup(context, extensionId);
    await refreshFrom(popup, testPage);

    const readCard = readCardFn();

    clicked = await popup
      .waitForFunction(
        () => {
          const cards = [...document.querySelectorAll(".video-card")];
          const card = cards.find((item) =>
            item
              .querySelector(".video-url")
              ?.textContent?.includes("/stream.m3u8")
          );
          const button = card?.querySelector(".live-record-btn");

          if (!(button instanceof HTMLElement)) return false;

          button.click();
          return true;
        },
        { timeout: 25_000 }
      )
      .then(() => true)
      .catch(() => false);

    let liveRate = null;
    if (checks.liveRate) {
      const readRate = () => {
        const cards = [...document.querySelectorAll(".video-card")];
        const card = cards.find((item) =>
          item
            .querySelector(".video-url")
            ?.textContent?.includes("/stream.m3u8")
        );
        const status = card?.querySelector("[data-live-status]");
        const listRow = [...document.querySelectorAll(".download-task")].find(
          (el) => el.getAttribute("data-task-kind") === "hls-live"
        );
        const listStatus = listRow?.querySelector("[data-live-status]");
        const rateHost = status ?? listStatus;
        return {
          cardStatus: status?.getAttribute("data-live-status") ?? null,
          listStatus: listStatus?.getAttribute("data-live-status") ?? null,
          segments: Number(
            (status ?? listStatus)?.getAttribute("data-live-segments") ?? 0
          ),
          bytes: Number(
            (status ?? listStatus)?.getAttribute("data-live-bytes") ?? 0
          ),
          rate: rateHost?.getAttribute("data-task-rate") ?? null,
          eta: rateHost?.getAttribute("data-task-eta") ?? null,
          text: (rateHost?.textContent ?? "").replace(/\s+/g, " ").trim(),
          meta:
            rateHost?.querySelector(".task-progress-meta")?.textContent ?? "",
        };
      };

      try {
        await popup.waitForFunction(
          () => {
            const cards = [...document.querySelectorAll(".video-card")];
            const card = cards.find((item) =>
              item
                .querySelector(".video-url")
                ?.textContent?.includes("/stream.m3u8")
            );
            const status = card?.querySelector("[data-live-status]");
            const listRow = [
              ...document.querySelectorAll(".download-task"),
            ].find((el) => el.getAttribute("data-task-kind") === "hls-live");
            const listStatus = listRow?.querySelector("[data-live-status]");
            const recording =
              status?.getAttribute("data-live-status") === "recording" ||
              listStatus?.getAttribute("data-live-status") === "recording";
            const rate =
              status?.getAttribute("data-task-rate") ||
              listStatus?.getAttribute("data-task-rate");
            const eta =
              status?.getAttribute("data-task-eta") ||
              listStatus?.getAttribute("data-task-eta");
            return Boolean(recording && rate && Number(rate) > 0 && !eta);
          },
          { timeout: 30_000 }
        );
        liveRate = await popup.evaluate(readRate);
      } catch {
        liveRate = await popup.evaluate(readRate).catch(() => null);
      }

      const rateText = `${liveRate?.text ?? ""} ${liveRate?.meta ?? ""}`;
      const rateOk = Boolean(
        liveRate &&
          (liveRate.cardStatus === "recording" ||
            liveRate.listStatus === "recording") &&
          Number(liveRate.rate) > 0 &&
          !liveRate.eta &&
          !rateText.includes("剩余")
      );
      check(
        checks.liveRate.id,
        checks.liveRate.name,
        rateOk,
        JSON.stringify(liveRate)
      );
    }

    const recordedCard = popup.locator(".video-card").filter({ hasText: "/stream.m3u8" });
    await recordedCard.locator('[data-live-status="stopped"]').waitFor({ timeout: 90_000 });
    await recordedCard.locator(".hls-download-merge").click({ timeout: 10_000 });

    saved = await popup
      .waitForFunction(
        () => {
          const cards = [...document.querySelectorAll(".video-card")];
          const card = cards.find((item) =>
            item
              .querySelector(".video-url")
              ?.textContent?.includes("/stream.m3u8")
          );
          const status = card?.querySelector("[data-live-status]");

          return (
            status?.getAttribute("data-live-status") === "stopped" &&
            status?.getAttribute("data-live-merge") === "merged" &&
            status?.getAttribute("data-live-export") === "saved"
          );
        },
        { timeout: 90_000 }
      )
      .then(() => popup.evaluate(readCard))
      .catch(() => null);

    diagnostic = saved ? null : await popup.evaluate(readCard);

    const recordOk = Boolean(
      clicked &&
        saved?.status === "stopped" &&
        saved.merge === "merged" &&
        saved.export === "saved" &&
        saved.segments > 0
    );

    check(
      checks.record.id,
      checks.record.name,
      recordOk,
      JSON.stringify({ clicked, saved, diagnostic })
    );

    let globalList = null;
    if (checks.globalList) {
      await refreshFrom(popup, testPage);
      try {
        await popup.waitForFunction(
          () => {
            const inList = [
              ...document.querySelectorAll(".download-task"),
            ].some((el) => el.getAttribute("data-task-kind") === "hls-live");
            const card = [...document.querySelectorAll(".video-card")].find(
              (item) =>
                item
                  .querySelector(".video-url")
                  ?.textContent?.includes("/stream.m3u8")
            );
            return inList || Boolean(card?.querySelector("[data-live-status]"));
          },
          { timeout: 15_000 }
        );
      } catch {
        // 下面用快照判定，这里只是尽量等到行出现
      }
      globalList = await popup.evaluate(readGlobalListFn());
      const liveRows = (globalList?.rows ?? []).filter(
        (row) => row.kind === "hls-live"
      );
      const liveRow = liveRows[0] ?? null;
      const rowOk = Boolean(
        liveRow &&
          liveRow.id &&
          liveRow.liveStatus &&
          liveRow.kindLabel === "直播" &&
          !String(liveRow.text).includes("下载中") &&
          !String(liveRow.text).includes("剩余") &&
          !liveRow.eta
      );
      // 新 UI：任务绑定进 /stream.m3u8 卡片后不再出现在全局列表，卡片内可见也算通过
      const cardLive = await popup.evaluate(readCard);
      const cardOk = Boolean(
        cardLive?.present &&
          cardLive.status === "stopped" &&
          cardLive.segments > 0 &&
          !String(cardLive.text).includes("下载中") &&
          !String(cardLive.text).includes("剩余") &&
          !cardLive.eta
      );
      const globalOk = Boolean(globalList?.hasSection && (rowOk || cardOk));
      check(
        checks.globalList.id,
        checks.globalList.name,
        globalOk,
        JSON.stringify({ globalList, liveRow, cardLive })
      );
    }

    ffmpegResult = await ffmpeg.done;
    collector.stop();
    finalPlaylist = fs.existsSync(playlistFile)
      ? fs.readFileSync(playlistFile, "utf8")
      : "";

    const sourceOk = Boolean(
      sourcePass(initialPlaylist, finalPlaylist, ffmpegResult)
    );

    check(
      checks.source.id,
      checks.source.name,
      sourceOk,
      JSON.stringify({
        initialHasMap: initialPlaylist.includes("#EXT-X-MAP"),
        finalHasEndList: finalPlaylist.includes("#EXT-X-ENDLIST"),
        ffmpegResult,
        ffmpegLog: ffmpeg.getLog().slice(-500),
      })
    );

    exportInfo = copyNewestDownload(downloadsPath, productPath);

    const exportOk = Boolean(
      exportInfo.downloaded &&
        fs.existsSync(productPath) &&
        fs.statSync(productPath).size > 0
    );

    check(
      checks.exported.id,
      checks.exported.name,
      exportOk,
      JSON.stringify(exportInfo)
    );

    if (screenshotName) {
      await shoot(popup, path.join(ARTIFACTS, screenshotName));
    }

    const snapshot = collector.snapshot();
    const recordedHits = uniqueMediaSegmentHits(hits);
    const recordedNames = recordedHits.map((hit) => hit.name);
    const sourceSegments = snapshot.segments;
    const recordedSegments = recordedHits.map((hit) => {
      const found = sourceSegments.find(
        (segment) =>
          segment.fullUri === hit.fullUri || segment.name === hit.name
      );
      return {
        name: hit.name,
        uri: found?.uri ?? hit.url,
        fullUri: found?.fullUri ?? hit.fullUri,
        extinf: found?.extinf ?? null,
        mediaSequence: found?.mediaSequence ?? null,
        sha256: found?.sha256 ?? null,
        bytes: found?.bytes ?? null,
        hashSource: found?.hashSource ?? null,
        downloadSha256: hit.sha256 ?? null,
        downloadedBytes: hit.downloadedBytes ?? null,
        httpStatus: hit.httpStatus ?? null,
        requestStatus: hit.requestStatus ?? "issued",
      };
    });

    upsertLiveReport(LIVE_E2E_JSON, {
      id,
      generatedAt: new Date().toISOString(),
      sourceUrl,
      segmentType,
      product: productPath,
      task: saved,
      ffmpeg: ffmpegResult,
      initialPlaylist,
      finalPlaylist,
      sourceSegments,
      recordedNames,
      recordedSegments,
      extinfSum: recordedSegments.reduce(
        (sum, segment) => sum + (Number(segment.extinf) || 0),
        0
      ),
      results: [
        { id: checks.record.id, pass: recordOk },
        { id: checks.source.id, pass: sourceOk },
        { id: checks.exported.id, pass: exportOk },
      ],
      hits: hits.map((hit) => ({
        method: hit.method,
        url: hit.url,
        fullUri: hit.fullUri,
        at: hit.at,
        requestStatus: hit.requestStatus,
        httpStatus: hit.httpStatus,
        downloadedBytes: hit.downloadedBytes,
        sha256: hit.sha256,
      })),
    });
  } catch (error) {
    console.error(error);
    check("X0", "真实直播验收执行", false, String(error));

    collector.stop();
    const snapshot = collector.snapshot();

    upsertLiveReport(LIVE_E2E_JSON, {
      id,
      generatedAt: new Date().toISOString(),
      sourceUrl,
      segmentType,
      product: fs.existsSync(productPath) ? productPath : null,
      task: saved,
      ffmpeg: ffmpegResult,
      error: String(error),
      sourceSegments: snapshot.segments,
      recordedNames: uniqueMediaHits(hits),
      recordedSegments: uniqueMediaSegmentHits(hits),
      hits: hits.map((hit) => ({
        method: hit.method,
        url: hit.url,
        fullUri: hit.fullUri,
        at: hit.at,
        requestStatus: hit.requestStatus,
        httpStatus: hit.httpStatus,
        downloadedBytes: hit.downloadedBytes,
        sha256: hit.sha256,
      })),
      results: [{ id: "X0", pass: false }],
    });
  } finally {
    await cleanupLiveResources({
      ffmpeg: ffmpeg.child,
      server,
      context,
      tempDirs: [userDataDir, downloadsPath],
    });
  }

  return finish();
}
