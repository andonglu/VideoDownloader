/**
 * V0.2.5-C 端到端验收：TS 视频 + 独立音轨不复用（C1–C3）
 *
 * 覆盖：
 * - C1 变体声明 AUDIO 组时，独立音轨被识别并随视频轨一起下载完成
 * - C2 视频是 TS（无 EXT-X-MAP）时不做复用，视频与音轨分别导出
 * - C3 落盘为两个文件：视频 TS 与音轨 fMP4，内容各自正确
 *
 * 说明：
 * - 与 v025a 相反，这里视频轨是 TS 容器，音轨是 fMP4；只有两者都是 fMP4
 *   才会复用，因此这里必须保留两个产物、且卡片不出现「已复用」状态。
 * - Playwright 会把扩展发起的下载重定向到临时目录并改成 GUID 文件名，
 *   因此「哪个文件」按「新增记录 + 字节数」定位，应用声明的文件名改用
 *   卡片上的 data-*-export-filename 属性断言。
 *
 * 运行：node e2e/v025c.mjs
 */
import path from "node:path";
import fs from "node:fs";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  setExtensionUiLanguage,
  refreshFrom,
  waitForCard,
  shoot,
  createChecker,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const PORT = 8085;
const BASE = `http://localhost:${PORT}`;

const M3U8 = "application/vnd.apple.mpegurl";

const DIR = "/hls-fixtures/v025c";
const PODCAST_URL = `${DIR}/podcast.m3u8`;

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- ISO BMFF box 合成（音轨用） ----------

function u32(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0, 0);
  return out;
}

function str4(text) {
  return Buffer.from(text, "ascii");
}

function box(type, payload) {
  return Buffer.concat([u32(8 + payload.length), str4(type), payload]);
}

function ftyp() {
  return box(
    "ftyp",
    Buffer.concat([str4("isom"), u32(0), str4("isom"), str4("mp42")])
  );
}

function mvhd(nextTrackId) {
  const payload = Buffer.alloc(100);
  payload.writeUInt32BE(nextTrackId, 96);
  return box("mvhd", payload);
}

function tkhd(trackId) {
  const payload = Buffer.alloc(84);
  payload.writeUInt32BE(trackId, 12);
  return box("tkhd", payload);
}

function trak(trackId, marker) {
  return box(
    "trak",
    Buffer.concat([
      tkhd(trackId),
      box("mdia", Buffer.from(marker, "ascii")),
    ])
  );
}

function trex(trackId) {
  const payload = Buffer.alloc(24);
  payload.writeUInt32BE(trackId, 4);
  return box("trex", payload);
}

function moov(nextTrackId, traks, mvexParts) {
  return box(
    "moov",
    Buffer.concat([
      mvhd(nextTrackId),
      ...traks,
      box("mvex", Buffer.concat(mvexParts)),
    ])
  );
}

function mfhd(sequence) {
  const payload = Buffer.alloc(8);
  payload.writeUInt32BE(sequence, 4);
  return box("mfhd", payload);
}

function tfhd(trackId) {
  const payload = Buffer.alloc(8);
  payload.writeUInt32BE(trackId, 4);
  return box("tfhd", payload);
}

/** 媒体分片：一个 moof 紧邻一个 mdat */
function fragment(trackId, sequence, marker) {
  const moof = box(
    "moof",
    Buffer.concat([mfhd(sequence), box("traf", tfhd(trackId))])
  );
  const mdat = box("mdat", Buffer.from(marker, "ascii"));

  return Buffer.concat([moof, mdat]);
}

/** TS 分片：首字节必须是同步字节 0x47 */
function tsSegment(tag) {
  const body = Buffer.alloc(1024);
  body[0] = 0x47;
  body.write(tag.padEnd(body.length - 1, "."), 1, "utf8");
  return body;
}

const v1 = tsSegment("v1");
const v2 = tsSegment("v2");
const EXPECTED_VIDEO = Buffer.concat([v1, v2]);

// 音轨是 fMP4，但与 TS 视频并存时不做复用
const audioInit = Buffer.concat([
  ftyp(),
  moov(2, [trak(1, "audio")], [trex(1)]),
]);
const a1 = fragment(1, 0, "a1");
const a2 = fragment(1, 1, "a2");
const a3 = fragment(1, 2, "a3");
const EXPECTED_AUDIO = Buffer.concat([audioInit, a1, a2, a3]);

// ---------- 播放列表 ----------

/** 主播放列表：目标变体通过 AUDIO 属性关联一条独立音轨 */
const podcastPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="zh",LANGUAGE="zh",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=960x540,AUDIO="audio"',
  "video.m3u8",
  "",
].join("\n");

/** 视频子播放列表：TS（没有 EXT-X-MAP，故不满足复用的前提） */
const videoPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:5.0,",
  "v1.ts",
  "#EXTINF:5.0,",
  "v2.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

/** 音轨子播放列表：fMP4 */
const audioPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  '#EXT-X-MAP:URI="a-init.mp4"',
  "#EXTINF:5.0,",
  "a1.m4s",
  "#EXTINF:5.0,",
  "a2.m4s",
  "#EXTINF:5.0,",
  "a3.m4s",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const playlistRoute = (body) => ({
  headers: { "content-type": M3U8 },
  body,
});

const tsRoute = (body) => ({
  headers: { "content-type": "video/mp2t" },
  body,
});

const mp4Route = (body) => ({
  headers: { "content-type": "video/mp4" },
  body,
});

const routes = {
  [PODCAST_URL]: playlistRoute(podcastPlaylist),
  [`${DIR}/video.m3u8`]: playlistRoute(videoPlaylist),
  [`${DIR}/audio.m3u8`]: playlistRoute(audioPlaylist),

  [`${DIR}/v1.ts`]: tsRoute(v1),
  [`${DIR}/v2.ts`]: tsRoute(v2),

  [`${DIR}/a-init.mp4`]: mp4Route(audioInit),
  [`${DIR}/a1.m4s`]: mp4Route(a1),
  [`${DIR}/a2.m4s`]: mp4Route(a2),
  [`${DIR}/a3.m4s`]: mp4Route(a3),
};

const { check, finish } = createChecker();

const server = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes,
});

console.log(`static server: ${BASE}\n`);

const { context, extensionId } = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
});

console.log("extension id:", extensionId, "\n");

const testPage = await context.newPage();
await testPage.goto(`${BASE}/hls-network-test.html`, {
  waitUntil: "load",
});

// 用例沿用 0.2.5-C 的默认文件名期望；夹具页标题固定为 podcast，避免页面标题后续变更。
await testPage.evaluate(() => {
  document.title = "podcast";
});

await setExtensionUiLanguage(context, "zh");
const popup = await openPopup(context, extensionId);

// ---------- 浏览器上下文内执行的自包含函数 ----------

function clickDownload(frag) {
  const card = [...document.querySelectorAll(".video-card")].find(
    (c) => c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(".download-btn");

  if (!(btn instanceof HTMLButtonElement)) return "missing";
  if (btn.disabled) return "disabled";

  btn.click();

  return "clicked";
}

function clickAction({ frag, selector }) {
  const card = [...document.querySelectorAll(".video-card")].find(
    (c) => c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const btn = card?.querySelector(selector);

  if (!(btn instanceof HTMLButtonElement)) return "missing";

  btn.click();

  return "clicked";
}

function readCard(frag) {
  const card = [...document.querySelectorAll(".video-card")].find(
    (c) => c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");

  return {
    present: !!el,
    status: el?.getAttribute("data-task-status") ?? null,
    mergeStatus: el?.getAttribute("data-merge-status") ?? null,
    mergeRemuxed: el?.getAttribute("data-merge-remuxed") ?? null,
    exportStatus: el?.getAttribute("data-export-status") ?? null,
    exportFilename: el?.getAttribute("data-export-filename") ?? null,
    audioStatus: el?.getAttribute("data-audio-status") ?? null,
    audioExportStatus:
      el?.getAttribute("data-audio-export-status") ?? null,
    audioExportFilename:
      el?.getAttribute("data-audio-export-filename") ?? null,
    hasAudioRow: !!el?.querySelector(".hls-download-audio"),
    audioText:
      el?.querySelector(".hls-download-audio")?.textContent?.trim() ??
      null,
    text: (el?.textContent ?? "").trim(),
  };
}

function searchDownloads() {
  return chrome.downloads
    .search({ orderBy: ["-startTime"], limit: 10 })
    .then((items) =>
      items.map((item) => ({
        id: item.id,
        filename: item.filename,
        state: item.state,
        totalBytes: item.totalBytes,
        error: item.error,
      }))
    );
}

function eraseDownload(id) {
  return chrome.downloads.erase({ id });
}

async function waitFor(popup, predicate, timeout = 30000, interval = 100) {
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    const value = await predicate();

    if (value) return value;

    await popup.waitForTimeout(interval);
  }

  return null;
}

async function maxDownloadId(popup) {
  const items = await popup.evaluate(searchDownloads);

  return items.reduce((max, item) => Math.max(max, item.id), 0);
}

async function waitForNewDownload(popup, expectedBytes, afterId) {
  return waitFor(popup, async () => {
    const items = await popup.evaluate(searchDownloads);
    const match = items.find(
      (item) =>
        item.id > afterId &&
        item.totalBytes === expectedBytes &&
        (item.state === "complete" ||
          item.state === "interrupted")
    );

    return match ?? null;
  });
}

async function newDownloads(popup, afterId) {
  const items = await popup.evaluate(searchDownloads);

  return items.filter((item) => item.id > afterId);
}

async function waitForState(
  popup,
  frag,
  attribute,
  value,
  textFrag,
  timeout = 30000
) {
  try {
    await popup.waitForFunction(
      ({ f, a, v, t }) => {
        const card = [...document.querySelectorAll(".video-card")].find(
          (c) =>
            c.querySelector(".video-url")?.textContent?.includes(f)
        );

        const el = card?.querySelector(`.hls-download[${a}="${v}"]`);

        if (!el) return false;
        if (!t) return true;

        return (el.textContent ?? "").includes(t);
      },
      { f: frag, a: attribute, v: value, t: textFrag ?? null },
      { timeout }
    );

    return true;
  } catch {
    return false;
  }
}

// ---------- 准备 ----------
console.log("--- TS 视频 + 独立音轨不复用 ---");

await testPage.evaluate(
  (u) => fetch(u).catch(() => {}),
  `${BASE}${PODCAST_URL}`
);
await testPage.waitForTimeout(200);

await refreshFrom(popup, testPage);

const okPodcast = await waitForCard(
  popup,
  "/v025c/podcast.m3u8",
  "主播放列表"
);

check(
  "C0",
  "测试页加载：带独立音轨的主播放列表出现一张卡片",
  okPodcast,
  JSON.stringify({ okPodcast })
);

// ---------- C1：识别独立音轨并随视频轨一起下载 ----------
const clickPodcast = await popup.evaluate(
  clickDownload,
  "/v025c/podcast.m3u8"
);
const videoDownloaded = await waitForState(
  popup,
  "/v025c/podcast.m3u8",
  "data-task-status",
  "completed",
  "分片下载完成（2/2，2.0 KB）"
);
const audioDownloaded = await waitForState(
  popup,
  "/v025c/podcast.m3u8",
  "data-audio-status",
  "completed",
  "独立音轨 zh（3/3，467 B）"
);

const downloadedCard = await popup.evaluate(
  readCard,
  "/v025c/podcast.m3u8"
);

check(
  "C1",
  "变体声明 AUDIO 组时，独立音轨被识别并随视频轨一起下载完成",
  clickPodcast === "clicked" &&
    videoDownloaded &&
    audioDownloaded &&
    downloadedCard.hasAudioRow &&
    downloadedCard.audioStatus === "completed",
  JSON.stringify({ clickPodcast, videoDownloaded, audioDownloaded, downloadedCard })
);

await shoot(popup, path.join(ARTIFACTS, "v025c-c1-audio-downloaded.png"));

// ---------- C2：TS 视频不复用，两个产物分别导出 ----------
const before = await maxDownloadId(popup);

const mergePodcast = await popup.evaluate(clickAction, {
  frag: "/v025c/podcast.m3u8",
  selector: ".hls-download-merge",
});

const videoSaved = await waitForState(
  popup,
  "/v025c/podcast.m3u8",
  "data-export-status",
  "saved",
  "已合并（2 个分片，2.0 KB）· TS · 已保存（2.0 KB，TS 同步字节 0x47）"
);
const audioSaved = await waitForState(
  popup,
  "/v025c/podcast.m3u8",
  "data-audio-export-status",
  "saved",
  "独立音轨 zh（3/3，467 B） · 已保存（467 B，MP4 ftyp box）"
);

const savedCard = await popup.evaluate(readCard, "/v025c/podcast.m3u8");

check(
  "C2",
  "视频是 TS 时不做复用，视频与音轨分别导出为两个文件",
  mergePodcast === "clicked" &&
    videoSaved &&
    audioSaved &&
    savedCard.mergeStatus === "merged" &&
    savedCard.mergeRemuxed === "" &&
    savedCard.exportStatus === "saved" &&
    savedCard.audioExportStatus === "saved" &&
    savedCard.exportFilename === "VideoDownloader/podcast.ts" &&
    savedCard.audioExportFilename ===
      "VideoDownloader/podcast.audio.m4a",
  JSON.stringify({ mergePodcast, videoSaved, audioSaved, savedCard })
);

await shoot(popup, path.join(ARTIFACTS, "v025c-c2-both-saved.png"));

// ---------- C3：落盘两个文件且内容正确 ----------
const videoDownload = await waitForNewDownload(
  popup,
  EXPECTED_VIDEO.length,
  before
);
const audioDownload = await waitForNewDownload(
  popup,
  EXPECTED_AUDIO.length,
  before
);

const allNew = await newDownloads(popup, before);

const videoFile = videoDownload
  ? fs.readFileSync(videoDownload.filename)
  : Buffer.alloc(0);
const audioFile = audioDownload
  ? fs.readFileSync(audioDownload.filename)
  : Buffer.alloc(0);

check(
  "C3",
  "落盘为视频 TS 与音轨 fMP4 两个文件，内容与按序拼接结果一致",
  !!videoDownload &&
    !!audioDownload &&
    videoDownload.id !== audioDownload.id &&
    allNew.length === 2 &&
    videoFile.equals(EXPECTED_VIDEO) &&
    audioFile.equals(EXPECTED_AUDIO),
  JSON.stringify({
    downloads: allNew.map((item) => ({
      id: item.id,
      size: item.totalBytes,
    })),
    video: {
      size: videoFile.length,
      expected: EXPECTED_VIDEO.length,
      identical: videoFile.equals(EXPECTED_VIDEO),
    },
    audio: {
      size: audioFile.length,
      expected: EXPECTED_AUDIO.length,
      identical: audioFile.equals(EXPECTED_AUDIO),
    },
  })
);

// ---------- 清理落盘的测试文件 ----------
for (const item of allNew) {
  await popup.evaluate(eraseDownload, item.id).catch(() => {});

  try {
    if (item.filename && fs.existsSync(item.filename)) {
      fs.unlinkSync(item.filename);
    }
  } catch {
    // 清理失败不影响验收结论
  }
}

await context.close();
await closeServer(server);

const failed = finish(path.join(ARTIFACTS, "report-v025c.json"));

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
