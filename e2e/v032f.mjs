/**
 * V0.3.2-F：真实 HLS 直播样本端到端
 *
 * ffmpeg 实时推送 fMP4 HLS → 扩展录制到 ENDLIST → 自动合并导出 →
 * 产物另存稳定路径，交给 live-verify.mjs 做 ffprobe / 解码 / 播放验收。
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
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const STREAM_DIR = path.join(ARTIFACTS, "live-stream");
const LIVE_DIR = path.join(ARTIFACTS, "live");
const REPORTS = path.join(ROOT, "e2e", "media", "reports");
const PORT = 8094;
const BASE = `http://localhost:${PORT}`;
const PAGE_PATH = path.join(ROOT, "e2e", "v032f-test.html");

const userDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-f-profile-")
);
const downloadsPath = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-f-downloads-")
);

fs.rmSync(STREAM_DIR, { recursive: true, force: true });
fs.mkdirSync(STREAM_DIR, { recursive: true });
fs.mkdirSync(LIVE_DIR, { recursive: true });
fs.mkdirSync(REPORTS, { recursive: true });

const { check, finish } = createChecker();
const hits = new Map();

const ffmpegArgs = [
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
  "-hls_segment_type",
  "fmp4",
  "-hls_fmp4_init_filename",
  "init.mp4",
  "-hls_segment_filename",
  "seg-%03d.m4s",
  "stream.m3u8",
];

let ffmpegLog = "";
const ffmpeg = spawn("ffmpeg", ffmpegArgs, {
  cwd: STREAM_DIR,
  stdio: ["ignore", "ignore", "pipe"],
});

ffmpeg.stderr.on("data", (chunk) => {
  ffmpegLog += String(chunk);
});

const ffmpegDone = new Promise((resolve) => {
  ffmpeg.on("close", (code, signal) => resolve({ code, signal }));
  ffmpeg.on("error", (error) => resolve({ code: -1, signal: String(error) }));
});

async function waitForPlaylist(timeoutMs = 20_000) {
  const file = path.join(STREAM_DIR, "stream.m3u8");
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, "utf8");
      if (text.includes("#EXTINF") && text.includes("#EXT-X-MAP")) {
        return text;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`ffmpeg 未在 ${timeoutMs}ms 内生成可用 M3U8`);
}

function findFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findFiles(full));
    else out.push(full);
  }

  return out;
}

let server;
let context;

try {
  const initialPlaylist = await waitForPlaylist();
  console.log("ffmpeg stream ready\n");

  server = await startStaticServer({
    root: STREAM_DIR,
    port: PORT,
    routes: {
      "/": {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: fs.readFileSync(PAGE_PATH, "utf8"),
      },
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
  await testPage.goto(`${BASE}/`, { waitUntil: "load" });

  const popup = await openPopup(context, extensionId);
  await refreshFrom(popup, testPage);

  function readCard() {
    const cards = [...document.querySelectorAll(".video-card")];
    const card = cards.find((item) =>
      item
        .querySelector(".video-url")
        ?.textContent?.includes("/stream.m3u8")
    );
    const status = card?.querySelector("[data-live-status]");

    return {
      present: Boolean(card),
      recordButton: Boolean(
        card?.querySelector(".live-record-btn")
      ),
      status: status?.getAttribute("data-live-status") ?? null,
      merge: status?.getAttribute("data-live-merge") ?? null,
      export: status?.getAttribute("data-live-export") ?? null,
      segments: Number(
        status?.getAttribute("data-live-segments") ?? 0
      ),
      text:
        status?.querySelector(".hls-download-text")
          ?.textContent ?? "",
    };
  }

  const clicked = await popup
    .waitForFunction(
      () => {
        const cards = [
          ...document.querySelectorAll(".video-card"),
        ];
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

  const saved = await popup
    .waitForFunction(
      () => {
        const cards = [
          ...document.querySelectorAll(".video-card"),
        ];
        const card = cards.find((item) =>
          item
            .querySelector(".video-url")
            ?.textContent?.includes("/stream.m3u8")
        );
        const status = card?.querySelector("[data-live-status]");

        return (
          status?.getAttribute("data-live-status") ===
            "stopped" &&
          status?.getAttribute("data-live-merge") ===
            "merged" &&
          status?.getAttribute("data-live-export") ===
            "saved"
        );
      },
      { timeout: 90_000 }
    )
    .then(() => popup.evaluate(readCard))
    .catch(() => null);

  const diagnostic = saved
    ? null
    : await popup.evaluate(readCard);

  check(
    "F1",
    "真实直播录制到 ENDLIST 并自动合并导出",
    clicked &&
      saved?.status === "stopped" &&
      saved.merge === "merged" &&
      saved.export === "saved" &&
      saved.segments > 0,
    JSON.stringify({ clicked, saved, diagnostic })
  );

  const ffmpegResult = await ffmpegDone;
  const finalPlaylist = fs.existsSync(
    path.join(STREAM_DIR, "stream.m3u8")
  )
    ? fs.readFileSync(path.join(STREAM_DIR, "stream.m3u8"), "utf8")
    : "";

  check(
    "F2",
    "源流是真实 fMP4 HLS 且以 ENDLIST 正常收尾",
    initialPlaylist.includes("#EXT-X-MAP") &&
      finalPlaylist.includes("#EXT-X-ENDLIST") &&
      ffmpegResult.code === 0,
    JSON.stringify({
      initialHasMap: initialPlaylist.includes("#EXT-X-MAP"),
      finalHasEndList: finalPlaylist.includes("#EXT-X-ENDLIST"),
      ffmpegResult,
      ffmpegLog: ffmpegLog.slice(-500),
    })
  );

  const files = findFiles(downloadsPath).sort(
    (a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs
  );
  const downloaded = files[0];
  const productPath = path.join(LIVE_DIR, "product.mp4");

  if (downloaded) fs.copyFileSync(downloaded, productPath);

  check(
    "F3",
    "导出产物已另存到稳定路径",
    Boolean(downloaded) &&
      fs.existsSync(productPath) &&
      fs.statSync(productPath).size > 0,
    JSON.stringify({
      downloaded,
      productPath,
      bytes: fs.existsSync(productPath)
        ? fs.statSync(productPath).size
        : -1,
    })
  );

  await shoot(
    popup,
    path.join(ARTIFACTS, "v032f-saved.png")
  );

  fs.writeFileSync(
    path.join(REPORTS, "live-e2e.json"),
    JSON.stringify(
      {
        stage: "V0.3.2-F",
        generatedAt: new Date().toISOString(),
        sourceUrl: `${BASE}/stream.m3u8`,
        product: productPath,
        task: saved,
        ffmpeg: ffmpegResult,
        results: [
          {
            id: "F1",
            pass: Boolean(
              clicked &&
                saved?.status === "stopped" &&
                saved.merge === "merged" &&
                saved.export === "saved" &&
                saved.segments > 0
            ),
          },
          {
            id: "F2",
            pass: Boolean(
              initialPlaylist.includes("#EXT-X-MAP") &&
                finalPlaylist.includes("#EXT-X-ENDLIST") &&
                ffmpegResult.code === 0
            ),
          },
          {
            id: "F3",
            pass: Boolean(
              downloaded &&
                fs.existsSync(productPath) &&
                fs.statSync(productPath).size > 0
            ),
          },
        ],
        hits: [...hits.entries()],
      },
      null,
      2
    )
  );
} catch (error) {
  console.error(error);
  check("F0", "真实直播验收执行", false, String(error));
} finally {
  if (ffmpeg.exitCode === null) ffmpeg.kill("SIGTERM");
  if (server) await closeServer(server);
  if (context) await context.close();
}

const failed = finish();
process.exit(failed ? 1 : 0);
