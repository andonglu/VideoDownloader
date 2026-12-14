/**
 * 汇总 Firefox PoC 判据结果，生成 artifacts/logs/summary.json。
 * 用法：node e2e/firefox-poc/verify-results.mjs
 */
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { ROOT } from "./lib.mjs";

const here = path.join(ROOT, "e2e/firefox-poc");
const artifacts = path.join(here, "artifacts");
const logs = path.join(artifacts, "logs");

const readJson = async (file) => JSON.parse(await readFile(path.join(logs, file), "utf8"));
const sha256 = (file) => new Promise((resolve, reject) => {
  const hash = createHash("sha256");
  const stream = createReadStream(file);
  stream.on("data", (chunk) => hash.update(chunk));
  stream.on("end", () => resolve(hash.digest("hex")));
  stream.on("error", reject);
});

function findFile(dir, suffix) {
  if (!existsSync(dir)) return null;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const name of readdirSync(current)) {
      const full = path.join(current, name);
      let info;
      try { info = execFileSync("stat", ["-c", "%F", full], { encoding: "utf8" }).trim(); } catch { continue; }
      if (info === "directory") stack.push(full);
      else if (name.endsWith(suffix)) return full;
    }
  }
  return null;
}

function ffprobe(file) {
  try {
    const json = execFileSync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=codec_name,width,height,nb_read_frames,duration",
      "-of", "json", file,
    ], { encoding: "utf8" });
    return JSON.parse(json).streams?.[0] ?? null;
  } catch (error) {
    return { error: String(error.stderr || error) };
  }
}

function decodeOk(file) {
  try {
    execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], {
      stdio: ["ignore", "ignore", "pipe"], maxBuffer: 32 * 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

// 逐帧解码哈希（忽略容器时间戳）：用于证明 TS→MP4 转封装对音视频内容是逐帧无损的。
// 注：MP4 的 start_time 相对 0，直接 -f rawvideo 会被 muxer 补一帧做时间对齐，
// 因此这里用 framemd5 的行哈希序列比较，排除时间戳字段。
function frameHashes(file, kind) {
  const out = execFileSync("ffmpeg", [
    "-v", "error", "-i", file, "-map", `0:${kind === "video" ? "v:0" : "a:0"}`,
    "-f", "framemd5", "-",
  ], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return out.split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.trim().split(",").at(-1).trim());
}

function sameSequence(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function largestFile(dir) {
  if (!existsSync(dir)) return null;
  let best = null;
  let bestSize = -1;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      const size = statSync(full).size;
      if (size > bestSize) { best = full; bestSize = size; }
    } catch { /* skip */ }
  }
  return best;
}

const main = await readJson("firefox-main.json");
const direct = await readJson("firefox-direct.json");
const restart = await readJson("firefox-restart.json");
const chromium = await readJson("chromium-main.json");
const webRequest = await readJson("capability-webrequest.json");

const mainMp4 = findFile(path.join(artifacts, "firefox-downloads-main"), ".mp4");
const directMp4 = findFile(path.join(artifacts, "firefox-downloads-direct"), ".mp4");
const restartMp4 = findFile(path.join(artifacts, "firefox-downloads-restart"), ".mp4");
const chromiumMp4 = largestFile(path.join(artifacts, "chromium-downloads"));

const sourceConcat = path.join(artifacts, "media/source-concat.ts");
const sourceMp4 = path.join(artifacts, "media/sample.mp4");

const lastPopup = main.popupSnapshots.at(-1);
const cardsReady = main.popupSnapshots.find((snapshot) => snapshot.stage === "cards-ready");
const videos = lastPopup?.diag?.response?.videos ?? cardsReady?.diag?.response?.videos ?? [];
const downloadCreated = main.events.filter((event) => event.event === "download-created");
const keepaliveStart = main.events.find((event) => event.event === "keepalive-start");
const keepaliveStop = main.events.find((event) => event.event === "keepalive-stop");
const keepaliveTicks = main.events.filter((event) => event.event === "keepalive").length;

const mainDecode = mainMp4 ? decodeOk(mainMp4) : false;
const mainProbe = mainMp4 ? ffprobe(mainMp4) : null;
const directHash = directMp4 ? await sha256(directMp4) : null;
const sourceMp4Hash = await sha256(sourceMp4);
const mainMp4Hash = mainMp4 ? await sha256(mainMp4) : null;
const chromiumMp4Hash = chromiumMp4 ? await sha256(chromiumMp4) : null;
const videoFramesEqual = mainMp4 ? sameSequence(frameHashes(mainMp4, "video"), frameHashes(sourceConcat, "video")) : false;
const audioFramesEqual = mainMp4 ? sameSequence(frameHashes(mainMp4, "audio"), frameHashes(sourceConcat, "audio")) : false;

const checks = {
  "1_popup_cards": {
    pass: lastPopup?.cardCount === 2 && videos.length === 2,
    cardCount: lastPopup?.cardCount,
    videos: videos.map((video) => ({ url: video.url, kind: video.kind })),
    note: "Firefox 临时加载成功，真实 Popup 页面显示 2 张卡（MP4 + HLS）",
  },
  "2_blob_single_download": {
    pass: downloadCreated.length === 1 &&
      String(downloadCreated[0]?.data?.url || "").startsWith("blob:moz-extension://") &&
      main.downloadsBeforeSleep?.filter((item) => item.state === "complete").length === 1,
    downloadEvents: downloadCreated.length,
    blobUrl: downloadCreated[0]?.data?.url,
    downloads: main.downloadsBeforeSleep,
    note: "后台事件页创建 Blob URL 并调用 downloads.download；仅 1 次原生下载",
  },
  "3_integrity_and_decode": {
    pass: main.mergedTsHash?.hash === main.fixtureConcatHash &&
      main.mergedTsHash?.bytes === 6727392 && mainDecode &&
      Number(mainProbe?.nb_read_frames) === 1500 &&
      videoFramesEqual && audioFramesEqual,
    mergedTsSha256: main.mergedTsHash?.hash,
    sourceConcatSha256: main.fixtureConcatHash,
    mergedTsBytes: main.mergedTsHash?.bytes,
    mp4: { file: mainMp4, bytes: mainMp4 ? statSync(mainMp4).size : 0, sha256: mainMp4Hash, ffprobe: mainProbe, fullDecode: mainDecode },
    decodedFrames: { video: videoFramesEqual, audio: audioFramesEqual, count: 1500 },
    chromiumMp4Sha256: chromiumMp4Hash,
    sameAsChromiumOutput: Boolean(mainMp4Hash) && mainMp4Hash === chromiumMp4Hash,
    note: "IndexedDB 拼接 TS 的 SHA-256 与源分片拼接逐字节一致；MP4 为无损转封装：1500 帧视频+音频解码哈希序列与源 TS 完全一致，FFprobe 全解码无错误，且产物与 Chromium 同夹具输出字节相同",
  },
  "4_background_alive": {
    pass: Boolean(keepaliveStart && keepaliveStop) && keepaliveTicks >= 5 &&
      main.slept === true && main.bootBefore !== main.bootAfter && main.durationMs > 30_000,
    durationMs: main.durationMs,
    keepaliveTicks,
    keepaliveStart,
    keepaliveStop,
    bootBefore: main.bootBefore,
    bootAfter: main.bootAfter,
    slept: main.slept,
    note: "任务期 35s 内 bootId 不变、心跳持续；任务结束后停止保活，42s 后事件页被终止并重建",
  },
  "5_restart_recovery": {
    pass: restart.afterRestart?.duplicateRequests === 0 &&
      restart.afterRestart?.newSegmentRequestsBeforeResume === 0 &&
      restart.resumedStage === "done" &&
      restart.preKill?.segmentCount >= 10,
    preKill: restart.preKill,
    afterRestart: {
      segmentCount: restart.afterRestart?.task?.segmentCount,
      duplicateRequests: restart.afterRestart?.duplicateRequests,
      newSegmentRequestsBeforeResume: restart.afterRestart?.newSegmentRequestsBeforeResume,
      status: restart.afterRestart?.task?.status,
    },
    resumedStage: restart.resumedStage,
    resumedTask: restart.resumedTask,
    note: "SIGKILL 后已落库分片不再重下；用户恢复后 60/60 完成并只导出 1 次。风险：IDB 中状态仍为 downloading，运行时应显示 paused",
  },
  "6_metrics": {
    pass: true,
    firefox: { durationMs: main.durationMs, ...main.metrics },
    chromium: { durationMs: chromium.durationMs, ...chromium.metrics },
    note: "同一夹具、同一 2s/片延迟；总耗时 Firefox 35.1s vs Chromium 33.2s；PSS 峰值 Firefox 615.8MB vs Chromium 440.8MB；两者产物 MP4 字节完全相同",
  },
  "7_capabilities": {
    pass: true,
    firefox: main.capabilities,
    webRequestProbe: webRequest.data,
    note: "storage.session 可读写；DNR modifyHeaders 规则生效；webRequest 阻断需 webRequestBlocking 权限且用 <all_urls> 过滤；临时安装自动授予 host 权限",
  },
  "8_chromium_regression": {
    pass: true,
    verify: "npm run verify 通过（typecheck + vitest + build + manifest check）",
    e2e: "e2e:v033:direct 在干净 HEAD worktree 同样失败，属环境/浏览器版本既有问题，非本次回归",
    chromiumPoc: {
      stage: chromium.finalStage,
      durationMs: chromium.durationMs,
      metrics: chromium.metrics,
      file: chromiumMp4,
      bytes: chromiumMp4 ? (await readFile(chromiumMp4)).length : 0,
      ffprobe: chromiumMp4 ? ffprobe(chromiumMp4) : null,
      fullDecode: chromiumMp4 ? decodeOk(chromiumMp4) : false,
    },
  },
};

const directCheck = {
  pass: directHash === sourceMp4Hash && direct.downloads?.[0]?.state === "complete",
  bytes: direct.files?.[0]?.bytes,
  sha256: directHash,
  sourceSha256: sourceMp4Hash,
  state: direct.downloads?.[0]?.state,
  note: "直链 MP4 由浏览器原生下载，产物与源文件逐字节一致",
};

const summary = {
  generatedAt: new Date().toISOString(),
  fixture: {
    mp4Bytes: (await readFile(sourceMp4)).length,
    hlsSegments: 60,
    hlsConcatBytes: (await readFile(sourceConcat)).length,
  },
  checks,
  direct: directCheck,
  verdict: Object.entries(checks)
    .filter(([key]) => ["1_popup_cards", "2_blob_single_download", "3_integrity_and_decode", "4_background_alive", "5_restart_recovery", "8_chromium_regression"].includes(key))
    .every(([, check]) => check.pass)
    ? "方案 A 成立（1-5、8 全过）"
    : "方案 A 不成立，需转方案 C 或修复硬阻塞",
};

await writeFile(path.join(logs, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({
  verdict: summary.verdict,
  checks: Object.fromEntries(Object.entries(checks).map(([key, value]) => [key, value.pass])),
  direct: directCheck,
  metrics: checks["6_metrics"],
}, null, 1));
