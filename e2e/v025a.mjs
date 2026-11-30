/**
 * V0.2.5-A 端到端验收：音轨处理（A0–A4）
 *
 * 覆盖：
 * - A0 带音轨 / 不带音轨的主播放列表各解析出一张卡片
 * - A1 变体声明 AUDIO 组时，独立音轨被识别并随视频轨一起下载完成
 * - A2 合并后视频与音轨各自自动导出，卡片分别上报保存结果
 * - A3 落盘为两个文件，容器签名与按序拼接内容均正确
 * - A4 变体未声明独立音轨时不产生音轨状态与多余文件
 *
 * 说明：
 * - chrome.downloads 只有扩展页面可用，因此 Offscreen 生成 blob: URL、
 *   Background 负责落盘；这里在 Popup 上下文查询 chrome.downloads，
 *   再用 Node 读取真实落盘文件做字节级校验。
 * - Playwright 会把扩展发起的下载重定向到临时目录并改成 GUID 文件名，
 *   因此「哪个文件」只能按「新增记录 + 字节数」定位，应用声明的文件名
 *   改用卡片上的 data-*-export-filename 属性断言。
 * - 两个轨道使用不同的分片数量（视频 1+2、音轨 1+3），落盘字节数因此
 *   互不相同，可据此区分两次下载。
 *
 * 运行：node e2e/v025a.mjs
 */
import path from "node:path";
import fs from "node:fs";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  refreshFrom,
  waitForCard,
  shoot,
  createChecker,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const PORT = 8084;
const BASE = `http://localhost:${PORT}`;

const M3U8 = "application/vnd.apple.mpegurl";

const DIR = "/hls-fixtures/v025a";
const MOVIE_URL = `${DIR}/movie.m3u8`;
const PLAIN_URL = `${DIR}/plain.m3u8`;

const SEG_SIZE = 1024;

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- 合成分片（带真实容器魔数） ----------

/** fMP4 初始化段：第 5–8 字节为 ftyp */
function initSegment(tag) {
  const body = Buffer.alloc(SEG_SIZE);
  body.writeUInt32BE(SEG_SIZE, 0);
  body.write("ftyp", 4, "ascii");
  body.write(tag.padEnd(SEG_SIZE - 8, "."), 8, "utf8");
  return body;
}

/** fMP4 媒体分片：内容只需可识别，便于逐字节比对顺序 */
function mediaSegment(tag) {
  const body = Buffer.alloc(SEG_SIZE);
  body.write(tag.padEnd(SEG_SIZE, "."), 0, "utf8");
  return body;
}

/** TS 分片：首字节必须是同步字节 0x47 */
function tsSegment(tag) {
  const body = Buffer.alloc(SEG_SIZE);
  body[0] = 0x47;
  body.write(tag.padEnd(SEG_SIZE - 1, "."), 1, "utf8");
  return body;
}

const vInit = initSegment("vinit");
const v1 = mediaSegment("v1");
const v2 = mediaSegment("v2");

const aInit = initSegment("ainit");
const a1 = mediaSegment("a1");
const a2 = mediaSegment("a2");
const a3 = mediaSegment("a3");

const p1 = tsSegment("p1");

const EXPECTED_VIDEO = Buffer.concat([vInit, v1, v2]);
const EXPECTED_AUDIO = Buffer.concat([aInit, a1, a2, a3]);
const EXPECTED_PLAIN = p1;

// ---------- 播放列表 ----------

/** 主播放列表：目标变体通过 AUDIO 属性关联一条独立音轨 */
const moviePlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="zh",LANGUAGE="zh",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="audio"',
  "video.m3u8",
  "",
].join("\n");

/** 视频子播放列表：fMP4（EXT-X-MAP 声明初始化段） */
const videoPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  '#EXT-X-MAP:URI="v-init.mp4"',
  "#EXTINF:5.0,",
  "v1.m4s",
  "#EXTINF:5.0,",
  "v2.m4s",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

/** 音轨子播放列表：fMP4，分片数量与视频不同以便区分产物 */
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

/** 无独立音轨的主播放列表：变体不带 AUDIO 属性 */
const plainPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360",
  "plain-video.m3u8",
  "",
].join("\n");

const plainVideoPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:5.0,",
  "p1.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const playlistRoute = (body) => ({
  headers: { "content-type": M3U8 },
  body,
});

const videoRoute = (body) => ({
  headers: { "content-type": "video/mp4" },
  body,
});

const audioRoute = (body) => ({
  headers: { "content-type": "audio/mp4" },
  body,
});

const tsRoute = (body) => ({
  headers: { "content-type": "video/mp2t" },
  body,
});

const routes = {
  [MOVIE_URL]: playlistRoute(moviePlaylist),
  [`${DIR}/video.m3u8`]: playlistRoute(videoPlaylist),
  [`${DIR}/audio.m3u8`]: playlistRoute(audioPlaylist),
  [PLAIN_URL]: playlistRoute(plainPlaylist),
  [`${DIR}/plain-video.m3u8`]: playlistRoute(plainVideoPlaylist),

  [`${DIR}/v-init.mp4`]: videoRoute(vInit),
  [`${DIR}/v1.m4s`]: videoRoute(v1),
  [`${DIR}/v2.m4s`]: videoRoute(v2),

  [`${DIR}/a-init.mp4`]: audioRoute(aInit),
  [`${DIR}/a1.m4s`]: audioRoute(a1),
  [`${DIR}/a2.m4s`]: audioRoute(a2),
  [`${DIR}/a3.m4s`]: audioRoute(a3),

  [`${DIR}/p1.ts`]: tsRoute(p1),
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

const popup = await openPopup(context, extensionId);

// ---------- 浏览器上下文内执行的自包含函数 ----------
// 注意：page.evaluate 只序列化被传入的那一个函数，
// 因此每个函数内部的卡片查找都必须内联，不能引用外部辅助函数。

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

/** 查询最近的下载记录（chrome.downloads 仅扩展页面可用） */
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

async function waitFor(
  popup,
  predicate,
  timeout = 30000,
  interval = 100
) {
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    const value = await predicate();

    if (value) return value;

    await popup.waitForTimeout(interval);
  }

  return null;
}

/** 当前下载记录里的最大 id，用于区分「本次新增的下载」 */
async function maxDownloadId(popup) {
  const items = await popup.evaluate(searchDownloads);

  return items.reduce((max, item) => Math.max(max, item.id), 0);
}

/**
 * 找出本次新增（id 大于 afterId）、已完成且字节数匹配的下载项。
 *
 * Playwright 会把扩展发起的下载重定向到自己的临时目录并改成 GUID 文件名，
 * 因此不能按文件名匹配，只能按「新增 + 大小」定位；应用声明的文件名改用
 * 卡片上的 data-*-export-filename 断言。
 */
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

/** 本次新增的全部下载记录 */
async function newDownloads(popup, afterId) {
  const items = await popup.evaluate(searchDownloads);

  return items.filter((item) => item.id > afterId);
}

/** 等卡片上某个属性变为指定值 */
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
        const card = [
          ...document.querySelectorAll(".video-card"),
        ].find((c) =>
          c
            .querySelector(".video-url")
            ?.textContent?.includes(f)
        );

        const el = card?.querySelector(
          `.hls-download[${a}="${v}"]`
        );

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
console.log("--- 音轨处理 ---");

for (const url of [MOVIE_URL, PLAIN_URL]) {
  await testPage.evaluate(
    (u) => fetch(u).catch(() => {}),
    `${BASE}${url}`
  );
  await testPage.waitForTimeout(200);
}

await refreshFrom(popup, testPage);

const okMovie = await waitForCard(
  popup,
  "/v025a/movie.m3u8",
  "主播放列表"
);
const okPlain = await waitForCard(
  popup,
  "/v025a/plain.m3u8",
  "主播放列表"
);

check(
  "A0",
  "测试页加载：带音轨与不带音轨的主播放列表各一张卡片",
  okMovie && okPlain,
  JSON.stringify({ okMovie, okPlain })
);

// ---------- A1：识别独立音轨并随视频轨一起下载 ----------
const clickMovie = await popup.evaluate(
  clickDownload,
  "/v025a/movie.m3u8"
);
const movieDownloaded = await waitForState(
  popup,
  "/v025a/movie.m3u8",
  "data-task-status",
  "completed",
  "分片下载完成（2/2"
);
const movieAudioDownloaded = await waitForState(
  popup,
  "/v025a/movie.m3u8",
  "data-audio-status",
  "completed",
  "独立音轨 zh（3/3，4.0 KB）"
);

const movieCard = await popup.evaluate(readCard, "/v025a/movie.m3u8");

check(
  "A1",
  "变体声明 AUDIO 组时，独立音轨被识别并随视频轨一起下载完成",
  clickMovie === "clicked" &&
    movieDownloaded &&
    movieAudioDownloaded &&
    movieCard.hasAudioRow &&
    movieCard.audioStatus === "completed" &&
    movieCard.text.includes("独立音轨 zh（3/3，4.0 KB）"),
  JSON.stringify({ clickMovie, movieDownloaded, movieAudioDownloaded, movieCard })
);

await shoot(popup, path.join(ARTIFACTS, "v025a-a1-audio-downloaded.png"));

// ---------- A2：合并后视频与音轨各自导出 ----------
const movieBefore = await maxDownloadId(popup);

const mergeMovie = await popup.evaluate(clickAction, {
  frag: "/v025a/movie.m3u8",
  selector: ".hls-download-merge",
});

const videoSaved = await waitForState(
  popup,
  "/v025a/movie.m3u8",
  "data-export-status",
  "saved",
  "已保存（3.0 KB，MP4 ftyp box）"
);
const audioSaved = await waitForState(
  popup,
  "/v025a/movie.m3u8",
  "data-audio-export-status",
  "saved",
  "独立音轨 zh（3/3，4.0 KB） · 已保存（4.0 KB，MP4 ftyp box）"
);

const savedCard = await popup.evaluate(readCard, "/v025a/movie.m3u8");

check(
  "A2",
  "合并后视频与音轨各自自动导出，卡片分别上报保存结果",
  mergeMovie === "clicked" &&
    videoSaved &&
    audioSaved &&
    savedCard.mergeStatus === "merged" &&
    savedCard.exportStatus === "saved" &&
    savedCard.audioExportStatus === "saved" &&
    savedCard.exportFilename === "VideoDownloader/movie.mp4" &&
    savedCard.audioExportFilename ===
      "VideoDownloader/movie.audio.m4a",
  JSON.stringify({ mergeMovie, videoSaved, audioSaved, savedCard })
);

await shoot(popup, path.join(ARTIFACTS, "v025a-a2-both-saved.png"));

// ---------- A3：落盘两个文件且内容正确 ----------
const videoDownload = await waitForNewDownload(
  popup,
  EXPECTED_VIDEO.length,
  movieBefore
);
const audioDownload = await waitForNewDownload(
  popup,
  EXPECTED_AUDIO.length,
  movieBefore
);

const videoFile = videoDownload
  ? fs.readFileSync(videoDownload.filename)
  : Buffer.alloc(0);
const audioFile = audioDownload
  ? fs.readFileSync(audioDownload.filename)
  : Buffer.alloc(0);

const videoFtyp =
  videoFile.length >= 8
    ? videoFile.subarray(4, 8).toString("ascii")
    : "";
const audioFtyp =
  audioFile.length >= 8
    ? audioFile.subarray(4, 8).toString("ascii")
    : "";

check(
  "A3",
  "落盘为视频 / 音轨两个文件，容器签名与按序拼接内容一致",
  !!videoDownload &&
    !!audioDownload &&
    videoDownload.id !== audioDownload.id &&
    videoFtyp === "ftyp" &&
    audioFtyp === "ftyp" &&
    videoFile.equals(EXPECTED_VIDEO) &&
    audioFile.equals(EXPECTED_AUDIO),
  JSON.stringify({
    video: {
      filename: videoDownload?.filename,
      size: videoFile.length,
      expected: EXPECTED_VIDEO.length,
      ftyp: videoFtyp,
      identical: videoFile.equals(EXPECTED_VIDEO),
    },
    audio: {
      filename: audioDownload?.filename,
      size: audioFile.length,
      expected: EXPECTED_AUDIO.length,
      ftyp: audioFtyp,
      identical: audioFile.equals(EXPECTED_AUDIO),
    },
  })
);

// ---------- A4：无独立音轨时不产生音轨产物 ----------
const clickPlain = await popup.evaluate(
  clickDownload,
  "/v025a/plain.m3u8"
);
const plainDownloaded = await waitForState(
  popup,
  "/v025a/plain.m3u8",
  "data-task-status",
  "completed",
  "分片下载完成（1/1"
);

const plainBefore = await maxDownloadId(popup);

const mergePlain = await popup.evaluate(clickAction, {
  frag: "/v025a/plain.m3u8",
  selector: ".hls-download-merge",
});
const plainSaved = await waitForState(
  popup,
  "/v025a/plain.m3u8",
  "data-export-status",
  "saved",
  "已保存（1.0 KB，TS 同步字节 0x47）"
);

const newAfterMerge = await newDownloads(popup, plainBefore);
const plainCard = await popup.evaluate(readCard, "/v025a/plain.m3u8");

check(
  "A4",
  "变体未声明独立音轨时不产生音轨状态与多余文件",
  clickPlain === "clicked" &&
    plainDownloaded &&
    mergePlain === "clicked" &&
    plainSaved &&
    !plainCard.hasAudioRow &&
    plainCard.audioStatus === "" &&
    plainCard.audioExportFilename === "" &&
    newAfterMerge.length === 1 &&
    newAfterMerge[0]?.totalBytes === EXPECTED_PLAIN.length,
  JSON.stringify({
    plainCard,
    newDownloads: newAfterMerge.map((item) => ({
      id: item.id,
      size: item.totalBytes,
    })),
  })
);

await shoot(popup, path.join(ARTIFACTS, "v025a-a4-no-audio.png"));

// ---------- 清理落盘的测试文件 ----------
for (const item of newAfterMerge) {
  await popup.evaluate(eraseDownload, item.id).catch(() => {});

  try {
    if (item.filename && fs.existsSync(item.filename)) {
      fs.unlinkSync(item.filename);
    }
  } catch {
    // 清理失败不影响验收结论
  }
}

for (const item of [videoDownload, audioDownload]) {
  if (!item) continue;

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

const failed = finish(
  path.join(ARTIFACTS, "report-v025a.json")
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
