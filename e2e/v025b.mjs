/**
 * V0.2.5-B 端到端验收：AES-128 分片解密（B0–B3）
 *
 * 覆盖：
 * - B0 三张卡片（显式 IV / 缺省 IV / SAMPLE-AES）均解析成功
 * - B1 显式 IV 的 AES-128 播放列表下载后自动解密，落盘内容与明文一致
 * - B2 未声明 IV 时按媒体序号推导 IV，同样解出正确明文
 * - B3 SAMPLE-AES 在规划阶段失败，并给出明确原因
 *
 * 说明：
 * - 分片密文在 Node 侧用 AES-128-CBC（PKCS7）生成，与 HLS 规范一致，
 *   因此「落盘文件 === 明文按序拼接」即证明解密与顺序都正确。
 * - Playwright 会把扩展发起的下载重定向到临时目录并改成 GUID 文件名，
 *   因此按「新增记录 + 字节数」定位落盘文件。
 * - 显式 IV 与缺省 IV 两个用例的明文长度相同，用「下载前的最大 id」
 *   作为水位线区分各自的产物。
 *
 * 运行：node e2e/v025b.mjs
 */
import path from "node:path";
import fs from "node:fs";
import { createCipheriv } from "node:crypto";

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
const PORT = 8085;
const BASE = `http://localhost:${PORT}`;

const M3U8 = "application/vnd.apple.mpegurl";

const DIR = "/hls-fixtures/v025b";
const EXPLICIT_URL = `${DIR}/enc-explicit.m3u8`;
const IMPLICIT_URL = `${DIR}/enc-implicit.m3u8`;
const SAMPLE_URL = `${DIR}/sample-aes.m3u8`;

const SEG_SIZE = 1024;

const KEY = Buffer.from(
  "000102030405060708090a0b0c0d0e0f",
  "hex"
);

const EXPLICIT_IV = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
/** 缺省 IV 按媒体序号推导：0 → 全 0，1 → 末字节为 1 */
const IMPLICIT_IV_0 = "00000000000000000000000000000000";
const IMPLICIT_IV_1 = "00000000000000000000000000000001";

fs.mkdirSync(ARTIFACTS, { recursive: true });

/** 用 Node 加密，模拟服务端下发的 AES-128-CBC（PKCS7）密文 */
function encrypt(plain, ivHex) {
  const cipher = createCipheriv(
    "aes-128-cbc",
    KEY,
    Buffer.from(ivHex, "hex")
  );

  return Buffer.concat([
    cipher.update(plain),
    cipher.final(),
  ]);
}

/** TS 分片：首字节必须是同步字节 0x47 */
function tsSegment(tag) {
  const body = Buffer.alloc(SEG_SIZE);
  body[0] = 0x47;
  body.write(tag.padEnd(SEG_SIZE - 1, "."), 1, "utf8");
  return body;
}

const e1 = tsSegment("e1");
const e2 = tsSegment("e2");
const i1 = tsSegment("i1");
const i2 = tsSegment("i2");
const s1 = tsSegment("s1");

const EXPLICIT_PLAIN = Buffer.concat([e1, e2]);
const IMPLICIT_PLAIN = Buffer.concat([i1, i2]);

const e1Cipher = encrypt(e1, EXPLICIT_IV);
const e2Cipher = encrypt(e2, EXPLICIT_IV);
const i1Cipher = encrypt(i1, IMPLICIT_IV_0);
const i2Cipher = encrypt(i2, IMPLICIT_IV_1);
const s1Cipher = encrypt(s1, EXPLICIT_IV);

// ---------- 播放列表 ----------

const explicitPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  `#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${EXPLICIT_IV}`,
  "#EXTINF:5.0,",
  "e1.ts",
  "#EXTINF:5.0,",
  "e2.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const implicitPlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
  "#EXTINF:5.0,",
  "i1.ts",
  "#EXTINF:5.0,",
  "i2.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const samplePlaylist = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:5",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin",IV=0x${EXPLICIT_IV}`,
  "#EXTINF:5.0,",
  "s1.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const playlistRoute = (body) => ({
  headers: { "content-type": M3U8 },
  body,
});

const binaryRoute = (body) => ({
  headers: { "content-type": "video/mp2t" },
  body,
});

const routes = {
  [EXPLICIT_URL]: playlistRoute(explicitPlaylist),
  [IMPLICIT_URL]: playlistRoute(implicitPlaylist),
  [SAMPLE_URL]: playlistRoute(samplePlaylist),

  [`${DIR}/key.bin`]: {
    headers: { "content-type": "application/octet-stream" },
    body: KEY,
  },

  [`${DIR}/e1.ts`]: binaryRoute(e1Cipher),
  [`${DIR}/e2.ts`]: binaryRoute(e2Cipher),
  [`${DIR}/i1.ts`]: binaryRoute(i1Cipher),
  [`${DIR}/i2.ts`]: binaryRoute(i2Cipher),
  [`${DIR}/s1.ts`]: binaryRoute(s1Cipher),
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

async function waitFor(popup, predicate, timeout = 30000, interval = 100) {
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
 * 找出本次新增（id 大于 afterId）、已结束且字节数匹配的下载项。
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
        const card = [...document.querySelectorAll(".video-card")].find(
          (c) => c.querySelector(".video-url")?.textContent?.includes(f)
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

/**
 * 走完「下载 → 合并 → 导出」并校验落盘内容与明文一致。
 * 返回断言所需的中间结果。
 */
async function runDecryptFlow(popup, frag, expected) {
  const click = await popup.evaluate(clickDownload, frag);

  const downloaded = await waitForState(
    popup,
    frag,
    "data-task-status",
    "completed",
    "分片下载完成（2/2，2.0 KB）"
  );

  const before = await maxDownloadId(popup);

  const merge = await popup.evaluate(clickAction, {
    frag,
    selector: ".hls-download-merge",
  });

  const saved = await waitForState(
    popup,
    frag,
    "data-export-status",
    "saved",
    "已保存（2.0 KB，TS 同步字节 0x47）"
  );

  const download = await waitForNewDownload(
    popup,
    expected.length,
    before
  );

  const file = download
    ? fs.readFileSync(download.filename)
    : Buffer.alloc(0);

  const card = await popup.evaluate(readCard, frag);

  return {
    click,
    downloaded,
    merge,
    saved,
    download,
    identical: file.equals(expected),
    size: file.length,
    expectedSize: expected.length,
    firstByte: file.length > 0 ? file[0] : null,
    card,
  };
}

// ---------- 准备 ----------
console.log("--- AES-128 分片解密 ---");

for (const url of [EXPLICIT_URL, IMPLICIT_URL, SAMPLE_URL]) {
  await testPage.evaluate(
    (u) => fetch(u).catch(() => {}),
    `${BASE}${url}`
  );
  await testPage.waitForTimeout(150);
}

await refreshFrom(popup, testPage);

const cards = await Promise.all([
  waitForCard(popup, "/v025b/enc-explicit.m3u8", "媒体播放列表"),
  waitForCard(popup, "/v025b/enc-implicit.m3u8", "媒体播放列表"),
  waitForCard(popup, "/v025b/sample-aes.m3u8", "媒体播放列表"),
]);

check(
  "B0",
  "三张卡片（显式 IV / 缺省 IV / SAMPLE-AES）均解析成功",
  cards.every(Boolean),
  JSON.stringify({ cards })
);

// ---------- B1：显式 IV ----------
const explicit = await runDecryptFlow(
  popup,
  "/v025b/enc-explicit.m3u8",
  EXPLICIT_PLAIN
);

check(
  "B1",
  "显式 IV 的 AES-128 分片解密后落盘内容与明文一致",
  explicit.click === "clicked" &&
    explicit.downloaded &&
    explicit.merge === "clicked" &&
    explicit.saved &&
    !!explicit.download &&
    explicit.firstByte === 0x47 &&
    explicit.identical &&
    explicit.card.exportFilename ===
      "VideoDownloader/enc-explicit.ts",
  JSON.stringify(explicit)
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v025b-b1-explicit-iv.png")
);

// ---------- B2：缺省 IV 按媒体序号推导 ----------
const implicit = await runDecryptFlow(
  popup,
  "/v025b/enc-implicit.m3u8",
  IMPLICIT_PLAIN
);

check(
  "B2",
  "缺省 IV 时按媒体序号推导并解出正确明文",
  implicit.click === "clicked" &&
    implicit.downloaded &&
    implicit.merge === "clicked" &&
    implicit.saved &&
    !!implicit.download &&
    implicit.firstByte === 0x47 &&
    implicit.identical &&
    implicit.card.exportFilename ===
      "VideoDownloader/enc-implicit.ts",
  JSON.stringify(implicit)
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v025b-b2-implicit-iv.png")
);

// ---------- B3：SAMPLE-AES 不支持 ----------
const clickSample = await popup.evaluate(
  clickDownload,
  "/v025b/sample-aes.m3u8"
);

const sampleFailed = await waitForState(
  popup,
  "/v025b/sample-aes.m3u8",
  "data-task-status",
  "failed",
  "暂不支持 SAMPLE-AES 加密"
);

const sampleCard = await popup.evaluate(
  readCard,
  "/v025b/sample-aes.m3u8"
);

check(
  "B3",
  "SAMPLE-AES 在规划阶段失败并给出明确原因",
  clickSample === "clicked" &&
    sampleFailed &&
    sampleCard.status === "failed" &&
    sampleCard.text.includes("暂不支持 SAMPLE-AES 加密") &&
    sampleCard.exportStatus === "",
  JSON.stringify({ clickSample, sampleFailed, sampleCard })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v025b-b3-sample-aes.png")
);

// ---------- 清理落盘的测试文件 ----------
for (const item of [explicit.download, implicit.download]) {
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
  path.join(ARTIFACTS, "report-v025b.json")
);

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
