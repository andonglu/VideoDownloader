/**
 * V0.3.2-G 真实直播验收共享脚手架。
 *
 * 供 v032f.mjs / v032g.mjs 与 live-verify.mjs 复用：
 * ffmpeg 实时推流、播放列表累计、资源回收、报告 upsert。
 * 不进入扩展运行时。
 */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";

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

/** 结束 ffmpeg，Windows 下用 taskkill /T 清理进程树 */
export async function stopProcess(child, timeoutMs = 4000) {
  if (!child || child.exitCode !== null || child.killed) return;

  const finished = new Promise((resolve) => {
    child.once("close", resolve);
  });

  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // 进程可能已经退出
  }

  const timeout = new Promise((resolve) => setTimeout(resolve, timeoutMs));
  await Promise.race([finished, timeout]);

  if (child.exitCode === null && !child.killed) {
    try {
      child.kill("SIGKILL");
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

/** 解析 M3U8，收集 EXTINF / URI / MEDIA-SEQUENCE 身份 */
export function parseM3u8Segments(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  let mediaSequence = 0;
  let targetDuration = 0;
  let extinf = null;
  let hasEndList = false;
  let hasMap = false;
  let mapUri = null;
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
      if (match) mapUri = match[1];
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
        name: uri.split("/").pop(),
        extinf,
        mediaSequence,
      });
      mediaSequence += 1;
      extinf = null;
    }
  }

  return { segments, targetDuration, hasEndList, hasMap, mapUri };
}

/** 轮询累计滚动窗口里出现过的全部分片（含已被 delete_segments 删掉的） */
export function startPlaylistCollector(file) {
  const seen = new Map();
  let lastText = "";

  const tick = () => {
    if (!fs.existsSync(file)) return;
    lastText = fs.readFileSync(file, "utf8");
    const parsed = parseM3u8Segments(lastText);

    for (const segment of parsed.segments) {
      if (!seen.has(segment.mediaSequence)) {
        seen.set(segment.mediaSequence, segment);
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
        parsed: parseM3u8Segments(lastText),
      };
    },
  };
}

export function uniqueMediaHits(hits) {
  const names = [];
  const seen = new Set();

  for (const hit of hits) {
    const name = String(hit.url ?? "")
      .split("?")[0]
      .split("/")
      .pop();

    if (!/\.(ts|m4s)$/i.test(name)) continue;
    if (seen.has(name)) continue;

    seen.add(name);
    names.push(name);
  }

  return names;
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
    stage: "V0.3.2-G",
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
      text: status?.querySelector(".hls-download-text")?.textContent ?? "",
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

  const ffmpeg = spawnLiveFfmpeg(streamDir, buildLiveHlsArgs(segmentType));
  const collector = startPlaylistCollector(playlistFile);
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
        hits.push({
          method: req.method,
          url,
          at: Date.now(),
        });
      },
    });

    const launched = await launchExtension({
      dist: DIST,
      browsersPath: path.join(ROOT, ".pw-browsers"),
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
    const recordedNames = uniqueMediaHits(hits);
    const sourceSegments = snapshot.segments;
    const recordedSegments = recordedNames.map((name) => {
      const found = sourceSegments.find((segment) => segment.name === name);
      return found ?? { name, uri: name, extinf: null, mediaSequence: null };
    });

    upsertLiveReport(LIVE_E2E_JSON, {
      id,
      generatedAt: new Date().toISOString(),
      sourceUrl: `http://localhost:${port}/stream.m3u8`,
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
      hits: hits.map((hit) => hit.url),
    });
  } catch (error) {
    console.error(error);
    check("X0", "真实直播验收执行", false, String(error));

    collector.stop();
    const snapshot = collector.snapshot();

    upsertLiveReport(LIVE_E2E_JSON, {
      id,
      generatedAt: new Date().toISOString(),
      sourceUrl: `http://localhost:${port}/stream.m3u8`,
      segmentType,
      product: fs.existsSync(productPath) ? productPath : null,
      task: saved,
      ffmpeg: ffmpegResult,
      error: String(error),
      sourceSegments: snapshot.segments,
      recordedNames: uniqueMediaHits(hits),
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
