/**
 * V0.2.4-C 端到端验收：导出与完整性验证（C0–C5）
 *
 * 覆盖：
 * - C1 TS 播放列表合并后自动静默保存，卡片显示「已保存」
 * - C2 落盘文件校验：大小、TS 同步字节 0x47、内容与按序拼接逐字节一致
 * - C3 fMP4 播放列表落盘为 .mp4，含 ftyp box，内容一致
 * - C4 容器头部损坏（首字节非 0x47）时导出失败并给出明确原因
 * - C5 失败时提供「重试保存」，点击后重新尝试并再次报告失败
 *
 * 说明：
 * - chrome.downloads 只有扩展页面可用，因此 Offscreen 生成 blob: URL、
 *   Background 负责落盘；这里在 Popup 上下文查询 chrome.downloads，
 *   再用 Node 读取真实落盘文件做字节级校验。
 * - 断言用的分片内容是合成数据，因此可以把落盘文件与「按序拼接」的
 *   期望字节直接比对，等于同时验证了分片顺序与完整性。
 *
 * 运行：node e2e/v024c.mjs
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
const PORT = 8083;
const BASE = `http://localhost:${PORT}`;

const M3U8 = "application/vnd.apple.mpegurl";

const DIR = "/hls-fixtures/v024c";
const TS_URL = `${DIR}/ts.m3u8`;
const FMP4_URL = `${DIR}/fmp4.m3u8`;
const BAD_URL = `${DIR}/bad.m3u8`;

const SEG_SIZE = 1024;
const TS_SEGMENTS = 3;
const FMP4_SEGMENTS = 2;

fs.mkdirSync(ARTIFACTS, { recursive: true });

// ---------- 合成分片（带真实容器魔数） ----------

/** TS 分片：首字节必须是同步字节 0x47 */
function tsSegment(tag) {
  const body = Buffer.alloc(SEG_SIZE);
  body[0] = 0x47;
  body.write(tag.padEnd(SEG_SIZE - 1, "."), 1, "utf8");
  return body;
}

/** fMP4 初始化段：第 5–8 字节为 ftyp */
function initSegment() {
  const body = Buffer.alloc(SEG_SIZE);
  body.writeUInt32BE(SEG_SIZE, 0);
  body.write("ftyp", 4, "ascii");
  body.write("init".padEnd(SEG_SIZE - 8, "."), 8, "utf8");
  return body;
}

/** fMP4 媒体分片：内容只需可识别，便于逐字节比对顺序 */
function mediaSegment(tag) {
  const body = Buffer.alloc(SEG_SIZE);
  body.write(tag.padEnd(SEG_SIZE, "."), 0, "utf8");
  return body;
}

/** 头部损坏的 TS 分片：首字节不是 0x47 */
function brokenSegment(tag) {
  const body = Buffer.alloc(SEG_SIZE);
  body.write(tag.padEnd(SEG_SIZE - 1, "."), 1, "utf8");
  return body;
}

const t1 = tsSegment("t1");
const t2 = tsSegment("t2");
const t3 = tsSegment("t3");
const initSeg = initSegment();
const m1 = mediaSegment("m1");
const m2 = mediaSegment("m2");
const bad = brokenSegment("b1");

const EXPECTED_TS = Buffer.concat([t1, t2, t3]);
const EXPECTED_FMP4 = Buffer.concat([initSeg, m1, m2]);

// ---------- 播放列表 ----------

const tsPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:5.0,",
  "t1.ts",
  "#EXTINF:5.0,",
  "t2.ts",
  "#EXTINF:5.0,",
  "t3.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const fmp4Playlist = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  '#EXT-X-MAP:URI="init.mp4"',
  "#EXTINF:5.0,",
  "m1.m4s",
  "#EXTINF:5.0,",
  "m2.m4s",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const badPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:5.0,",
  "b1.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const binaryRoute = (body) => ({
  headers: { "content-type": "video/mp2t" },
  body,
});

const routes = {
  [TS_URL]: { headers: { "content-type": M3U8 }, body: tsPlaylist },
  [FMP4_URL]: {
    headers: { "content-type": M3U8 },
    body: fmp4Playlist,
  },
  [BAD_URL]: { headers: { "content-type": M3U8 }, body: badPlaylist },

  [`${DIR}/t1.ts`]: binaryRoute(t1),
  [`${DIR}/t2.ts`]: binaryRoute(t2),
  [`${DIR}/t3.ts`]: binaryRoute(t3),

  [`${DIR}/init.mp4`]: binaryRoute(initSeg),
  [`${DIR}/m1.m4s`]: binaryRoute(m1),
  [`${DIR}/m2.m4s`]: binaryRoute(m2),

  [`${DIR}/b1.ts`]: binaryRoute(bad),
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
    text: (el?.textContent ?? "").trim(),
  };
}

/** 记录某张卡片 data-export-status 的全部变化，用于验证重试真的重新执行 */
function watchExport(frag) {
  const card = [...document.querySelectorAll(".video-card")].find(
    (c) => c.querySelector(".video-url")?.textContent?.includes(frag)
  );
  const el = card?.querySelector(".hls-download");

  if (!card || !el) return "missing";

  window.__vdExportStates = [
    el.getAttribute("data-export-status"),
  ];

  const observer = new MutationObserver(() => {
    const current = card
      .querySelector(".hls-download")
      ?.getAttribute("data-export-status");

    window.__vdExportStates.push(current ?? null);
  });

  observer.observe(card, {
    attributes: true,
    childList: true,
    subtree: true,
    attributeFilter: ["data-export-status"],
  });

  return "watching";
}

function readExportStates() {
  return (window.__vdExportStates ?? []).slice();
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
 * 卡片上的 data-export-filename 断言。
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
console.log("--- 导出与完整性验证 ---");

for (const url of [TS_URL, FMP4_URL, BAD_URL]) {
  await testPage.evaluate(
    (u) => fetch(u).catch(() => {}),
    `${BASE}${url}`
  );
  await testPage.waitForTimeout(200);
}

await refreshFrom(popup, testPage);

const okTs = await waitForCard(
  popup,
  "/v024c/ts.m3u8",
  "媒体播放列表"
);
const okFmp4 = await waitForCard(
  popup,
  "/v024c/fmp4.m3u8",
  "媒体播放列表"
);
const okBad = await waitForCard(
  popup,
  "/v024c/bad.m3u8",
  "媒体播放列表"
);

check(
  "C0",
  "测试页加载并展示 TS / fMP4 / 损坏容器三张卡片",
  okTs && okFmp4 && okBad,
  JSON.stringify({ okTs, okFmp4, okBad })
);

// ---------- C1/C2：TS 下载 → 合并 → 自动保存 ----------
const clickTs = await popup.evaluate(
  clickDownload,
  "/v024c/ts.m3u8"
);
const tsDownloaded = await waitForState(
  popup,
  "/v024c/ts.m3u8",
  "data-task-status",
  "completed",
  `分片下载完成（${TS_SEGMENTS}/${TS_SEGMENTS}`
);

const tsBefore = await maxDownloadId(popup);
const mergeTs = await popup.evaluate(clickAction, {
  frag: "/v024c/ts.m3u8",
  selector: ".hls-download-merge",
});
const tsSaved = await waitForState(
  popup,
  "/v024c/ts.m3u8",
  "data-export-status",
  "saved",
  "已保存（3.0 KB，TS 同步字节 0x47）"
);

const tsCard = await popup.evaluate(readCard, "/v024c/ts.m3u8");

check(
  "C1",
  "TS 合并成功后自动保存，卡片显示已保存与校验结论",
  clickTs === "clicked" &&
    tsDownloaded &&
    mergeTs === "clicked" &&
    tsSaved &&
    tsCard.exportStatus === "saved" &&
    tsCard.mergeStatus === "merged" &&
    tsCard.text.includes("已保存（3.0 KB，TS 同步字节 0x47）"),
  JSON.stringify({ clickTs, mergeTs, tsCard })
);

await shoot(popup, path.join(ARTIFACTS, "v024c-c1-ts-saved.png"));

const tsDownload = await waitForNewDownload(
  popup,
  EXPECTED_TS.length,
  tsBefore
);
const tsFile = tsDownload
  ? fs.readFileSync(tsDownload.filename)
  : Buffer.alloc(0);

check(
  "C2",
  "落盘 TS 文件大小、同步字节与按序拼接内容一致",
  !!tsDownload &&
    tsDownload.state === "complete" &&
    tsCard.exportFilename === "VideoDownloader/ts.ts" &&
    tsFile.length === EXPECTED_TS.length &&
    tsFile[0] === 0x47 &&
    tsFile.equals(EXPECTED_TS),
  JSON.stringify({
    filename: tsDownload?.filename,
    declaredName: tsCard.exportFilename,
    size: tsFile.length,
    expectedSize: EXPECTED_TS.length,
    firstByte: tsFile[0],
    identical: tsFile.equals(EXPECTED_TS),
  })
);

// ---------- C3：fMP4 下载 → 合并 → 自动保存 ----------
const clickFmp4 = await popup.evaluate(
  clickDownload,
  "/v024c/fmp4.m3u8"
);
const fmp4Downloaded = await waitForState(
  popup,
  "/v024c/fmp4.m3u8",
  "data-task-status",
  "completed",
  `分片下载完成（${FMP4_SEGMENTS}/${FMP4_SEGMENTS}`
);

const fmp4Before = await maxDownloadId(popup);
const mergeFmp4 = await popup.evaluate(clickAction, {
  frag: "/v024c/fmp4.m3u8",
  selector: ".hls-download-merge",
});
const fmp4Saved = await waitForState(
  popup,
  "/v024c/fmp4.m3u8",
  "data-export-status",
  "saved",
  "已保存（3.0 KB，MP4 ftyp box）"
);

const fmp4Card = await popup.evaluate(
  readCard,
  "/v024c/fmp4.m3u8"
);

const fmp4Download = await waitForNewDownload(
  popup,
  EXPECTED_FMP4.length,
  fmp4Before
);
const fmp4File = fmp4Download
  ? fs.readFileSync(fmp4Download.filename)
  : Buffer.alloc(0);

const ftyp =
  fmp4File.length >= 8
    ? fmp4File.subarray(4, 8).toString("ascii")
    : "";

check(
  "C3",
  "落盘 fMP4 为 .mp4，含 ftyp box 且内容与按序拼接一致",
  clickFmp4 === "clicked" &&
    fmp4Downloaded &&
    mergeFmp4 === "clicked" &&
    fmp4Saved &&
    fmp4Card.text.includes("已保存（3.0 KB，MP4 ftyp box）") &&
    !!fmp4Download &&
    fmp4Card.exportFilename === "VideoDownloader/fmp4.mp4" &&
    ftyp === "ftyp" &&
    fmp4File.equals(EXPECTED_FMP4),
  JSON.stringify({
    filename: fmp4Download?.filename,
    declaredName: fmp4Card.exportFilename,
    ftyp,
    size: fmp4File.length,
    identical: fmp4File.equals(EXPECTED_FMP4),
  })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v024c-c3-fmp4-saved.png")
);

// ---------- C4：容器头部损坏 → 导出失败 ----------
const clickBad = await popup.evaluate(
  clickDownload,
  "/v024c/bad.m3u8"
);
const badDownloaded = await waitForState(
  popup,
  "/v024c/bad.m3u8",
  "data-task-status",
  "completed",
  "分片下载完成（1/1"
);

const badBefore = await popup.evaluate(searchDownloads);

const mergeBad = await popup.evaluate(clickAction, {
  frag: "/v024c/bad.m3u8",
  selector: ".hls-download-merge",
});
const badFailed = await waitForState(
  popup,
  "/v024c/bad.m3u8",
  "data-export-status",
  "failed",
  "保存失败：TS 容器校验失败"
);

const badCard = await popup.evaluate(readCard, "/v024c/bad.m3u8");

check(
  "C4",
  "容器头部损坏时导出失败并给出明确原因，且未落盘",
  clickBad === "clicked" &&
    badDownloaded &&
    mergeBad === "clicked" &&
    badFailed &&
    badCard.mergeStatus === "merged" &&
    badCard.exportStatus === "failed" &&
    badCard.text.includes(
      "保存失败：TS 容器校验失败：首字节为 0x00，期望 0x47"
    ),
  JSON.stringify({ clickBad, mergeBad, badCard })
);

// Playwright 会把扩展下载重命名成 GUID，无法按文件名识别，
// 这里改用「下载记录条数是否增加」来验证校验失败时未产生落盘。
const badAfter = await popup.evaluate(searchDownloads);
const badExtra = badAfter.filter(
  (item) => !badBefore.some((prev) => prev.id === item.id)
);

check(
  "C4b",
  "校验失败不会产生下载记录",
  badAfter.length === badBefore.length && badExtra.length === 0,
  JSON.stringify({
    before: badBefore.length,
    after: badAfter.length,
    extra: badExtra,
  })
);

// ---------- C5：失败可重试 ----------
const watching = await popup.evaluate(
  watchExport,
  "/v024c/bad.m3u8"
);

// 等一帧，确保观察器已挂载
await popup.waitForTimeout(100);

const retryClick = await popup.evaluate(clickAction, {
  frag: "/v024c/bad.m3u8",
  selector: ".hls-download-export",
});

const badFailedAgain = await waitForState(
  popup,
  "/v024c/bad.m3u8",
  "data-export-status",
  "failed",
  "保存失败：TS 容器校验失败"
);

const states = await popup.evaluate(readExportStates);
const retryCard = await popup.evaluate(
  readCard,
  "/v024c/bad.m3u8"
);

check(
  "C5",
  "失败时提供「重试保存」，点击后重新执行并再次报告失败",
  watching === "watching" &&
    retryClick === "clicked" &&
    badFailedAgain &&
    states.includes("saving") &&
    states.filter((s) => s === "failed").length >= 2 &&
    retryCard.exportStatus === "failed" &&
    retryCard.text.includes("保存失败：TS 容器校验失败"),
  JSON.stringify({ watching, retryClick, states, retryCard })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v024c-c5-retry-save.png")
);

// ---------- 清理落盘的测试文件 ----------
for (const item of [tsDownload, fmp4Download]) {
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
  path.join(ARTIFACTS, "report-v024c.json")
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
