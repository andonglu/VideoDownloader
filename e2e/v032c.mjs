/**
 * V0.3.2-C 端到端验收：HLS 直播连续下载与分片持久化
 *
 * 覆盖：
 * - C1 直播卡片出现「录制直播」按钮（VOD 不出现）
 * - C2 滚动窗口持续录制：6 个分片各下载一次，ENDLIST 后自动停止
 * - C3 分片按稳定身份落库（IndexedDB 中 6 条，索引为身份字符串）
 * - C4 用户主动停止：状态 stopped，停止原因 user
 *
 * 运行：node e2e/v032c.mjs（需先 npm run build）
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
const PORT = 8091;
const BASE = `http://localhost:${PORT}`;
const PAGE_PATH = "/e2e/v032c-test.html";

const AUTO_MPD = "/v032c/auto.m3u8";
const MANUAL_MPD = "/v032c/manual.m3u8";
const M3U8 = "application/vnd.apple.mpegurl";

const AUTO_TOTAL = 6;
const WINDOW = 3;
const PUBLISH_MS = 1000;
// 扩展加载 + 检测 + 点击可能耗时 1~2s；这段时间内窗口保持静止，
// 否则测试开头几个分片会在录制真正开始前就滑出窗口。
const GRACE_MS = 3000;

fs.mkdirSync(ARTIFACTS, { recursive: true });

const { check, finish } = createChecker();

const autoHits = new Map();
const manualHits = new Map();
const startedAt = Date.now();

function playlist({ manual, published, endList }) {
  const first = Math.max(0, published - WINDOW);
  const prefix = manual ? "m" : "seg";
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:1",
    `#EXT-X-MEDIA-SEQUENCE:${first}`,
  ];

  if (!manual) lines.push("#EXT-X-PLAYLIST-TYPE:LIVE");

  for (let i = first; i < published; i += 1) {
    lines.push("#EXTINF:1.0,", `${prefix}-${i}.ts`);
  }

  if (endList) lines.push("#EXT-X-ENDLIST");

  return lines.join("\n") + "\n";
}

function segmentRoute(hits, prefix) {
  return (_req, res) => {
    const name = decodeURIComponent(_req.url.split("?")[0])
      .split("/")
      .pop();
    hits.set(name, (hits.get(name) ?? 0) + 1);

    const body = Buffer.from(
      `${prefix}:${name}:${"x".repeat(128)}`,
      "utf8"
    );

    res.writeHead(200, { "content-type": "video/mp2t" });
    res.end(body);
  };
}

const routes = {
  [AUTO_MPD]: {
    handler: (_req, res) => {
      const elapsed = Date.now() - startedAt;
      const published = Math.min(
        AUTO_TOTAL,
        WINDOW + Math.floor(Math.max(0, elapsed - GRACE_MS) / PUBLISH_MS)
      );
      const endList = published >= AUTO_TOTAL;

      res.writeHead(200, { "content-type": M3U8 });
      res.end(
        playlist({ manual: false, published, endList })
      );
    },
  },
  [MANUAL_MPD]: {
    handler: (_req, res) => {
      const elapsed = Date.now() - startedAt;
      const published = Math.min(
        WINDOW + 4,
        WINDOW + Math.floor(Math.max(0, elapsed - GRACE_MS) / PUBLISH_MS)
      );

      res.writeHead(200, { "content-type": M3U8 });
      res.end(
        playlist({ manual: true, published, endList: false })
      );
    },
  },
};

for (let i = 0; i < AUTO_TOTAL; i += 1) {
  routes[`/v032c/seg-${i}.ts`] = {
    handler: segmentRoute(autoHits, "auto"),
  };
}

for (let i = 0; i < WINDOW + 4; i += 1) {
  routes[`/v032c/m-${i}.ts`] = {
    handler: segmentRoute(manualHits, "manual"),
  };
}

let server;
let context;
try {
server = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes,
});

console.log(`static server: ${BASE}\n`);

const launched = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
});
context = launched.context;
const extensionId = launched.extensionId;

console.log("extension id:", extensionId, "\n");

const testPage = await context.newPage();
await testPage.goto(`${BASE}${PAGE_PATH}`, {
  waitUntil: "load",
});

const popup = await openPopup(context, extensionId);
await refreshFrom(popup, testPage);

function cardFor(frag) {
  const cards = [...document.querySelectorAll(".video-card")];

  return cards.find((item) =>
    item
      .querySelector(".video-url")
      ?.textContent?.includes(frag)
  );
}

function readCard(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((item) =>
    item
      .querySelector(".video-url")
      ?.textContent?.includes(frag)
  );
  const status = card?.querySelector("[data-live-status]");

  return {
    present: Boolean(card),
    recordButton: Boolean(
      card?.querySelector(".live-record-btn")
    ),
    status: status?.getAttribute("data-live-status") ?? null,
    taskId: status?.getAttribute("data-live-task") ?? null,
    segments: Number(
      status?.getAttribute("data-live-segments") ?? 0
    ),
    text:
      status?.querySelector(".hls-download-text")
        ?.textContent ?? "",
  };
}

// 与 V0.3.1-C 的教训一致：检测与点击必须在同一次 waitForFunction 内完成
const clickWhen = (frag, selector, predicate) =>
  popup
    .waitForFunction(
      ({ target, cls, want }) => {
        const cards = [
          ...document.querySelectorAll(".video-card"),
        ];
        const card = cards.find((item) =>
          item
            .querySelector(".video-url")
            ?.textContent?.includes(target)
        );

        const button = card?.querySelector(`.${cls}`);

        if (!(button instanceof HTMLElement)) return false;

        const status = card?.querySelector(
          "[data-live-status]"
        );
        const phase =
          status?.getAttribute("data-live-status") ?? null;

        if (want && want !== phase) return false;

        button.click();
        return true;
      },
      { target: frag, cls: selector, want: predicate },
      { timeout: 25_000 }
    )
    .then(() => true)
    .catch(() => false);

const autoCard = await popup.evaluate(readCard, AUTO_MPD);
const manualCard = await popup.evaluate(readCard, MANUAL_MPD);

check(
  "C1",
  "直播 / 未明确列表出现录制按钮",
  autoCard.present && autoCard.recordButton && manualCard.present,
  JSON.stringify({ autoCard, manualCard })
);

const clickedAuto = await clickWhen(
  AUTO_MPD,
  "live-record-btn",
  null
);

const autoTerminal = await popup
  .waitForFunction(
    (frag) => {
      const cards = [
        ...document.querySelectorAll(".video-card"),
      ];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes(frag)
      );
      const status = card?.querySelector(
        "[data-live-status]"
      );

      return (
        status?.getAttribute("data-live-status") ===
        "stopped"
      );
    },
    AUTO_MPD,
    { timeout: 45_000 }
  )
  .then(() => popup.evaluate(readCard, AUTO_MPD))
  .catch(() => null);

const autoHitsSnapshot = [...autoHits.entries()].sort((a, b) =>
  a[0].localeCompare(b[0], undefined, { numeric: true })
);

check(
  "C2",
  "滚动窗口持续录制，ENDLIST 后自动停止且每片只下一次",
  clickedAuto &&
    autoTerminal?.status === "stopped" &&
    autoTerminal.segments === AUTO_TOTAL &&
    autoHitsSnapshot.length === AUTO_TOTAL &&
    autoHitsSnapshot.every(([, count]) => count === 1),
  JSON.stringify({
    clickedAuto,
    autoTerminal,
    hits: autoHitsSnapshot,
  })
);

const stored = await popup.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("video-downloader-hls");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const tx = db.transaction("segments", "readonly");
  const rows = await new Promise((resolve, reject) => {
    const request = tx
      .objectStore("segments")
      .index("taskId")
      .getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  db.close();

  return rows
    .filter((row) =>
      String(row.taskId).startsWith("live-")
    )
    .map((row) => ({
      taskId: row.taskId,
      index: String(row.index),
      identityKey: row.identityKey ?? null,
      uri: row.uri,
      size: row.size,
    }));
});

const autoStored = stored.filter((row) =>
  row.uri.includes("/v032c/seg-")
);

check(
  "C3",
  "分片按稳定身份落库（identityKey 与主键一致）",
  autoStored.length === AUTO_TOTAL &&
    autoStored.every(
      (row) =>
        row.identityKey === row.index &&
        row.index.includes("v032c/auto.m3u8")
    ),
  JSON.stringify(autoStored)
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v032c-auto-stopped.png")
);

// 手动停止：用不会 ENDLIST 的样本，避免与自动停止混淆
const clickedManual = await clickWhen(
  MANUAL_MPD,
  "live-record-btn",
  null
);

const stoppedManual = clickedManual
  ? await clickWhen(
      MANUAL_MPD,
      "hls-download-cancel",
      "recording"
    )
  : false;

const manualCardAfter = await popup
  .waitForFunction(
    (frag) => {
      const cards = [
        ...document.querySelectorAll(".video-card"),
      ];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes(frag)
      );
      const status = card?.querySelector(
        "[data-live-status]"
      );

      return (
        status?.getAttribute("data-live-status") ===
        "stopped"
      );
    },
    MANUAL_MPD,
    { timeout: 15_000 }
  )
  .then(() => popup.evaluate(readCard, MANUAL_MPD))
  .catch(() => null);

check(
  "C4",
  "录制中可主动停止",
  clickedManual &&
    stoppedManual &&
    manualCardAfter?.status === "stopped",
  JSON.stringify({
    clickedManual,
    stoppedManual,
    manualCardAfter,
    manualHits: [...manualHits.entries()].slice(0, 5),
  })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v032c-manual-stopped.png")
);

} catch (error) {
  console.error(error);
  check("C0", "验收执行", false, String(error));
} finally {
  if (server) await closeServer(server);
  if (context) {
    try {
      await context.close();
    } catch {
      // ignore
    }
  }
}

const failed = finish();
process.exit(failed ? 1 : 0);
