/**
 * V0.3.1-D 端到端验收：DASH 合并与导出（D1–D4）
 *
 * 覆盖：
 * - D1 正常样本：下载完成 → 自动合并 → 自动落盘，状态 merged / saved
 * - D2 落盘文件确实写出，字节数 = 初始化段 + 各媒体分片之和
 * - D3 异常样本（桩分片不是合法 fMP4）：合并**必须明确失败**，
 *      不能静默产出「看起来完整」的文件，也不能标记 saved
 * - D4 合并失败后提供「重新合并」入口
 *
 * 说明：
 * - 桩分片只保证结构足够跑通合并 / 校验流程，不是可播放的媒体；
 *   真实样本的播放器验收属 V0.3.1-E。
 * - 导出会把文件真的写进 `e2e/artifacts/downloads`，不碰用户真实下载目录。
 *
 * 运行：node e2e/v031d.mjs（需先 npm run build）
 */
import path from "node:path";
import fs from "node:fs";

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
const DOWNLOADS = path.join(ARTIFACTS, "downloads");
const PORT = 8092;
const BASE = `http://localhost:${PORT}`;

const PAGE_PATH = "/dash-merge-test.html";
const OK_MPD = "/v031d/ok/manifest.mpd";
const BAD_MPD = "/v031d/bad/manifest.mpd";
const DUAL_MPD = "/v031d/dual/manifest.mpd";

const CHANNEL = process.env.VD_BROWSER_CHANNEL || undefined;

fs.mkdirSync(ARTIFACTS, { recursive: true });
fs.rmSync(DOWNLOADS, { recursive: true, force: true });
fs.mkdirSync(DOWNLOADS, { recursive: true });

// ---------- 素材 ----------

/**
 * 视频轨 MPD。`withAudio` 为 true 时加一条音轨——
 * 音轨的存在会触发 remux，异常样本靠它验证「复用失败要响」。
 */
function mpd(withAudio) {
  const audio = withAudio
    ? `    <AdaptationSet id="1" contentType="audio" mimeType="audio/mp4" lang="zh">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number%05d$.m4s"/>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
`
    : "";

  return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"
     type="static"
     mediaPresentationDuration="PT4.0S"
     minBufferTime="PT2.0S">
  <Period id="0">
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4" frameRate="25/1">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number%05d$.m4s"/>
      <Representation id="v720" bandwidth="2500000" codecs="avc1.64001f"
        width="1280" height="720"/>
    </AdaptationSet>
${audio}  </Period>
</MPD>
`;
}

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>DASH 合并测试</title></head>
<body>
  <h2>Video Downloader DASH 合并测试</h2>
  <pre id="result">加载中…</pre>
  <script>
    Promise.all([
      fetch("${OK_MPD}").then((r) => r.status),
      fetch("${BAD_MPD}").then((r) => r.status),
      fetch("${DUAL_MPD}").then((r) => r.status),
    ]).then((codes) => {
      document.getElementById("result").textContent =
        "HTTP " + codes.join(" / ");
    });
  </script>
</body>
</html>`;

/** 大端 32 位写入 */
function writeU32(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function u32(value) {
  const out = new Uint8Array(4);
  writeU32(out, 0, value);
  return out;
}

function str(text) {
  return new TextEncoder().encode(text);
}

function concat(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);

  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }

  return out;
}

function box(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  writeU32(out, 0, out.length);

  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);

  out.set(payload, 8);
  return out;
}

function ftyp() {
  return box(
    "ftyp",
    concat([str("iso5"), u32(512), str("iso5"), str("iso6")])
  );
}

function trak(marker) {
  const tkhd = new Uint8Array(84);
  writeU32(tkhd, 12, 1);

  return box(
    "trak",
    concat([box("tkhd", tkhd), box("mdia", str(marker))])
  );
}

function mvex() {
  const trex = new Uint8Array(24);
  writeU32(trex, 4, 1);

  return box("mvex", box("trex", trex));
}

/** 初始化段：结构合法的 ftyp + moov，能过 ftyp 校验 */
function initSegment(marker) {
  const mvhd = new Uint8Array(100);
  writeU32(mvhd, 12, 1000);
  writeU32(mvhd, 96, 2);

  return concat([
    ftyp(),
    box(
      "moov",
      concat([box("mvhd", mvhd), trak(marker), mvex()])
    ),
  ]);
}

/** 媒体分片：moof + mdat */
function mediaSegment(marker) {
  const tfhd = new Uint8Array(8);
  writeU32(tfhd, 4, 1);

  const mfhd = new Uint8Array(8);
  writeU32(mfhd, 4, 1);

  return concat([
    box(
      "moof",
      concat([
        box("mfhd", mfhd),
        box(
          "traf",
          concat([box("tfhd", tfhd), box("trun", str("r"))])
        ),
      ])
    ),
    box("mdat", str(marker)),
  ]);
}

const OK_INIT = initSegment("video");
const OK_SEGMENTS = [mediaSegment("v0"), mediaSegment("v1")];

/** 写入一条「结构合法」的轨道（init + 2 个分片），供合并 / 复用验收 */
function addValidTrack(mode, rep, marker, segments) {
  routes[`/v031d/${mode}/${rep}/init.mp4`] = {
    status: 200,
    headers: { "content-type": "video/iso.segment" },
    body: Buffer.from(initSegment(marker)),
  };

  segments.forEach((bytes, index) => {
    routes[
      `/v031d/${mode}/${rep}/seg-${String(index + 1).padStart(5, "0")}.m4s`
    ] = {
      status: 200,
      headers: { "content-type": "video/iso.segment" },
      body: Buffer.from(bytes),
    };
  });
}

const routes = {
  [PAGE_PATH]: {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: PAGE,
  },
  [OK_MPD]: {
    status: 200,
    headers: { "content-type": "application/dash+xml" },
    body: mpd(false),
  },
  [BAD_MPD]: {
    status: 200,
    headers: { "content-type": "application/dash+xml" },
    body: mpd(true),
  },
  [DUAL_MPD]: {
    status: 200,
    headers: { "content-type": "application/dash+xml" },
    body: mpd(true),
  },
};

// 单视频轨：验证「不 remux 的合并 + 落盘」
addValidTrack("ok", "v720", "video", OK_SEGMENTS);

// 双轨：验证 remux 复用（音轨 track_ID 顺延、moov 合并）
const DUAL_VIDEO = [mediaSegment("v0"), mediaSegment("v1")];
const DUAL_AUDIO = [mediaSegment("a0"), mediaSegment("a1")];

addValidTrack("dual", "v720", "video", DUAL_VIDEO);
addValidTrack("dual", "a128", "audio", DUAL_AUDIO);

// 异常样本：桩字节不是合法 fMP4，合并必须在 remux 阶段报错
for (const rep of ["v720", "a128"]) {
  routes[`/v031d/bad/${rep}/init.mp4`] = {
    status: 200,
    headers: { "content-type": "video/iso.segment" },
    body: Buffer.from(`stub-bad-${rep}-init`.padEnd(64, "."), "utf8"),
  };

  for (let i = 1; i <= 2; i++) {
    routes[
      `/v031d/bad/${rep}/seg-${String(i).padStart(5, "0")}.m4s`
    ] = {
      status: 200,
      headers: { "content-type": "video/iso.segment" },
      body: Buffer.from(
        `stub-bad-${rep}-${i}`.padEnd(64, "."),
        "utf8"
      ),
    };
  }
}

// ---------- 页面辅助 ----------

const readCard = (mpdPath) => {
  const cards = [...document.querySelectorAll(".video-card")];

  const card = cards.find((item) =>
    item.querySelector(".video-url")?.textContent?.includes(mpdPath)
  );

  if (!card) return null;

  const status = card.querySelector("[data-dash-status]");

  // 属性始终渲染，空串表示「没有这个状态」，统一归一为 null
  const attr = (name) => {
    const value = status?.getAttribute(name);
    return value ? value : null;
  };

  return {
    status: attr("data-dash-status"),
    merge: attr("data-dash-merge"),
    remuxed: attr("data-dash-remuxed"),
    export: attr("data-dash-export"),
    filename: attr("data-dash-export-filename"),
    text: status?.querySelector(".hls-download-text")?.textContent ?? "",
    canMerge: Boolean(card.querySelector(".hls-download-merge")),
    canRetrySave: Boolean(
      card.querySelector(".hls-download-retry-save")
    ),
  };
};

const server = await startStaticServer({ root: ROOT, port: PORT, routes });
const { check, finish } = createChecker();

const { context, extensionId } = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
  channel: CHANNEL,
  downloadsPath: DOWNLOADS,
});

const page = await context.newPage();
await page.goto(`${BASE}${PAGE_PATH}`, { waitUntil: "load" });
await page.waitForFunction(
  () =>
    document
      .getElementById("result")
      ?.textContent?.startsWith("HTTP 200"),
  { timeout: 15000 }
);

const popup = await openPopup(context, extensionId);
await refreshFrom(popup, page);

await popup
  .waitForFunction(
    () => {
      const cards = [...document.querySelectorAll(".video-card")];
      return (
        cards.filter((item) => item.querySelector(".dash-panel"))
          .length >= 2
      );
    },
    { timeout: 20000 }
  )
  .catch(() => {});

/**
 * 等目标卡片的下载按钮可用后点击。
 *
 * 点击与判定放在同一次 evaluate 里：三张卡片并发解析 MPD，
 * 「先等按钮出现、再另发一次点击」会撞上按钮仍处于 disabled 的窗口
 * （点了等于没点），V0.3.1-C 的 C4 已经踩过一次同样的坑。
 */
const clickDownload = (mpdPath) =>
  popup
    .waitForFunction(
      (target) => {
        const cards = [...document.querySelectorAll(".video-card")];
        const card = cards.find((item) =>
          item
            .querySelector(".video-url")
            ?.textContent?.includes(target)
        );

        const button = card?.querySelector(".download-btn");

        if (!(button instanceof HTMLElement)) return false;
        if (button.hasAttribute("disabled")) return false;

        button.click();
        return true;
      },
      mpdPath,
      { timeout: 30000, polling: 50 }
    )
    .then(() => true)
    .catch(() => false);

/** 等某张卡片进入指定合并状态 */
const waitMerge = (mpdPath, status, timeout = 40000) =>
  popup
    .waitForFunction(
      ({ target, expected }) => {
        const cards = [...document.querySelectorAll(".video-card")];
        const card = cards.find((item) =>
          item
            .querySelector(".video-url")
            ?.textContent?.includes(target)
        );

        return (
          card
            ?.querySelector("[data-dash-status]")
            ?.getAttribute("data-dash-merge") === expected
        );
      },
      { target: mpdPath, expected: status },
      { timeout }
    )
    .then(() => true)
    .catch(() => false);

// ---------- D1/D2：正常样本合并 + 落盘 ----------
console.log("\n--- D1 合并并导出 ---");

const clickedOk = await clickDownload(OK_MPD);

const merged = await waitMerge(OK_MPD, "merged");

if (!merged) {
  const dump = await popup.evaluate(() => ({
    status: document.querySelector(".status")?.textContent ?? null,
    cards: [...document.querySelectorAll(".video-card")].map(
      (card) => ({
        url: card
          .querySelector(".video-url")
          ?.textContent?.split("/")
          .slice(-2)
          .join("/"),
        panel: Boolean(card.querySelector(".dash-panel")),
        dashStatus:
          card
            .querySelector("[data-dash-status]")
            ?.getAttribute("data-dash-status") ?? null,
        disabled:
          card
            .querySelector(".download-btn")
            ?.hasAttribute("disabled") ?? null,
      })
    ),
  }));

  console.log("  诊断：clicked=" + clickedOk);
  console.log("  " + JSON.stringify(dump, null, 1));

  const offscreenTasks = await popup.evaluate(async () => {
    const res = await chrome.runtime.sendMessage({
      type: "GET_DASH_DOWNLOAD_TASKS",
    });

    return (res?.tasks ?? []).map((item) => ({
      id: String(item.id).slice(0, 14),
      url: String(item.sourceUrl).split("/").slice(-2).join("/"),
      status: item.status,
      video: item.video,
      audio: item.audio,
      error: item.error ?? null,
    }));
  });

  console.log(
    "  诊断（Offscreen 侧任务）：" +
      JSON.stringify(offscreenTasks)
  );
}

const okState = await popup
  .waitForFunction(
    () => {
      const cards = [...document.querySelectorAll(".video-card")];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes("/v031d/ok/manifest.mpd")
      );

      const status = card?.querySelector("[data-dash-status]");

      return (
        status?.getAttribute("data-dash-export") === "saved" ||
        status?.getAttribute("data-dash-export") === "failed"
      );
    },
    { timeout: 40000 }
  )
  .then(() => popup.evaluate(readCard, OK_MPD))
  .catch(() => null);

const expectedBytes = concat([OK_INIT, ...OK_SEGMENTS]).length;

/**
 * Playwright 的下载拦截会把落盘文件存成 GUID 名（真实浏览器不会），
 * 因此按「最新文件」定位，而不是拼 filename。落盘路径本身仍由扩展决定。
 */
function newestFile(dir) {
  let best = null;

  for (const entry of fs.readdirSync(dir, {
    withFileTypes: true,
  })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      const nested = newestFile(full);
      if (nested && (!best || nested.mtimeMs > best.mtimeMs)) {
        best = nested;
      }
      continue;
    }

    const stat = fs.statSync(full);

    if (!best || stat.mtimeMs > best.mtimeMs) {
      best = { file: full, size: stat.size, mtimeMs: stat.mtimeMs };
    }
  }

  return best;
}

const saved = newestFile(DOWNLOADS);
const savedBytes = saved?.size ?? -1;

check(
  "D1",
  "下载完成后自动合并为单个 MP4 并落盘",
  merged &&
    okState?.status === "completed" &&
    okState?.merge === "merged" &&
    okState?.remuxed === null &&
    okState?.export === "saved" &&
    // 清单名 manifest.mpd 应变成 manifest.mp4，而不是 manifest.mpd.mp4
    okState?.filename === "VideoDownloader/manifest.mp4",  JSON.stringify({
    merged,
    status: okState?.status,
    merge: okState?.merge,
    remuxed: okState?.remuxed,
    export: okState?.export,
    filename: okState?.filename,
    text: okState?.text,
  })
);

check(
  "D2",
  "落盘文件字节数 = 初始化段 + 全部分片",
  savedBytes === expectedBytes,
  JSON.stringify({
    file: saved?.file ?? null,
    savedBytes,
    expectedBytes,
  })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v031d-dash-saved.png")
);

// ---------- D3/D4：异常样本必须失败，且给出重试入口 ----------
console.log("\n--- D3 合并失败要响 ---");

await clickDownload(BAD_MPD);

const mergeFailed = await waitMerge(BAD_MPD, "failed");

const badState = await popup.evaluate(readCard, BAD_MPD);

check(
  "D3",
  "非法 fMP4 分片：合并明确失败，且不标记为已保存",
  mergeFailed &&
    badState?.status === "completed" &&
    badState?.merge === "failed" &&
    badState?.export === null &&
    (badState?.text ?? "").includes("合并失败"),
  JSON.stringify({
    mergeFailed,
    status: badState?.status,
    merge: badState?.merge,
    export: badState?.export,
    text: badState?.text,
  })
);

check(
  "D4",
  "合并失败后提供「重新合并」入口",
  badState?.canMerge === true,
  JSON.stringify({
    canMerge: badState?.canMerge,
    canRetrySave: badState?.canRetrySave,
  })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v031d-dash-merge-failed.png")
);

// ---------- D5：双轨复用 ----------
console.log("\n--- D5 双轨复用 ---");

await clickDownload(DUAL_MPD);

const dualMerged = await waitMerge(DUAL_MPD, "merged");

const dualState = await popup
  .waitForFunction(
    () => {
      const cards = [...document.querySelectorAll(".video-card")];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes("/v031d/dual/manifest.mpd")
      );

      return (
        card
          ?.querySelector("[data-dash-status]")
          ?.getAttribute("data-dash-export") === "saved"
      );
    },
    { timeout: 40000 }
  )
  .then(() => popup.evaluate(readCard, DUAL_MPD))
  .catch(() => null);

check(
  "D5",
  "双轨样本复用为单个 MP4（remuxed）并落盘",
  dualMerged &&
    dualState?.merge === "merged" &&
    dualState?.remuxed === "true" &&
    dualState?.export === "saved" &&
    (dualState?.text ?? "").includes("已复用"),
  JSON.stringify({
    dualMerged,
    merge: dualState?.merge,
    remuxed: dualState?.remuxed,
    export: dualState?.export,
    text: dualState?.text,
  })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v031d-dash-remuxed.png")
);

await context.close();
await closeServer(server);

const failed = finish(path.join(ARTIFACTS, "report-v031d.json"));

console.log("截图与报告：" + ARTIFACTS);
console.log("导出目录：" + DOWNLOADS);

process.exit(failed ? 1 : 0);
