/**
 * V0.3.2-E 端到端验收：直播录制产物合并导出
 *
 * E1 停止后自动合并并保存，卡片状态 merged / saved
 * E2 下载目录文件字节 = 录制分片按录制顺序拼接
 * E3 liveTasks store 持久化了 merge / export 状态
 *
 * 运行：node e2e/v032e.mjs（需先 npm run build）
 */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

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
const PORT = 8093;
const BASE = `http://localhost:${PORT}`;
const PAGE_PATH = "/e2e/v032e-test.html";
const PLAYLIST = "/v032e/live.m3u8";
const M3U8 = "application/vnd.apple.mpegurl";

const TOTAL = 6;
const WINDOW = 3;
const PUBLISH_MS = 1200;
const GRACE_MS = 2500;

const userDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-e-profile-")
);
const downloadsPath = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-e-downloads-")
);

fs.mkdirSync(ARTIFACTS, { recursive: true });

const { check, finish } = createChecker();

const hits = new Map();
const expectedParts = [];
const startedAt = Date.now();

function segmentBody(index) {
  const body = Buffer.concat([
    Buffer.from([0x47]),
    Buffer.from(`live-seg-${index};`, "utf8"),
    Buffer.from(index % 2 ? "aa" : "bb", "utf8"),
  ]);
  expectedParts[index] = body;
  return body;
}

const routes = {
  [PLAYLIST]: {
    handler: (_req, res) => {
      const elapsed = Date.now() - startedAt;
      const published = Math.min(
        TOTAL,
        WINDOW +
          Math.floor(Math.max(0, elapsed - GRACE_MS) / PUBLISH_MS)
      );
      const first = Math.max(0, published - WINDOW);
      const lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:1",
        `#EXT-X-MEDIA-SEQUENCE:${first}`,
        "#EXT-X-PLAYLIST-TYPE:LIVE",
      ];

      for (let i = first; i < published; i += 1) {
        lines.push("#EXTINF:1.0,", `seg-${i}.ts`);
      }

      if (published >= TOTAL) lines.push("#EXT-X-ENDLIST");

      res.writeHead(200, { "content-type": M3U8 });
      res.end(lines.join("\n") + "\n");
    },
  },
};

for (let i = 0; i < TOTAL; i += 1) {
  routes[`/v032e/seg-${i}.ts`] = {
    handler: (req, res) => {
      const name = decodeURIComponent(req.url.split("?")[0])
        .split("/")
        .pop();
      hits.set(name, (hits.get(name) ?? 0) + 1);

      res.writeHead(200, { "content-type": "video/mp2t" });
      res.end(segmentBody(i));
    },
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
  userDataDir,
  downloadsPath,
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

function readCard() {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((item) =>
    item
      .querySelector(".video-url")
      ?.textContent?.includes("/v032e/live.m3u8")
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
    filename:
      status?.getAttribute("data-live-export-filename") ??
      null,
    segments: Number(
      status?.getAttribute("data-live-segments") ?? 0
    ),
    text:
      status?.querySelector(".hls-download-text")
        ?.textContent ?? "",
  };
}

const clicked = await popup.waitForFunction(
  (target) => {
    const cards = [...document.querySelectorAll(".video-card")];
    const card = cards.find((item) =>
      item
        .querySelector(".video-url")
        ?.textContent?.includes(target)
    );
    const button = card?.querySelector(".live-record-btn");

    if (!(button instanceof HTMLElement)) return false;

    button.click();
    return true;
  },
  PLAYLIST,
  { timeout: 25_000 }
).then(() => true).catch(() => false);

const saved = await popup
  .waitForFunction(
    (target) => {
      const cards = [
        ...document.querySelectorAll(".video-card"),
      ];
      const card = cards.find((item) =>
        item
          .querySelector(".video-url")
          ?.textContent?.includes(target)
      );
      const status = card?.querySelector(
        "[data-live-status]"
      );

      return (
        status?.getAttribute("data-live-status") ===
          "stopped" &&
        status?.getAttribute("data-live-merge") ===
          "merged" &&
        status?.getAttribute("data-live-export") ===
          "saved"
      );
    },
    PLAYLIST,
    { timeout: 45_000 }
  )
  .then(() => popup.evaluate(readCard))
  .catch(() => null);

const cardDiagnostic = saved
  ? null
  : await popup.evaluate(readCard);

check(
  "E1",
  "停止后自动合并并保存",
  clicked &&
    saved?.status === "stopped" &&
    saved.merge === "merged" &&
    saved.export === "saved" &&
    saved.segments === TOTAL,
  JSON.stringify({
    clicked,
    saved,
    cardDiagnostic,
    hits: [...hits.entries()],
  })
);

function findFiles(dir) {
  if (!fs.existsSync(dir)) return [];

  const out = [];

  for (const entry of fs.readdirSync(dir, {
    withFileTypes: true,
  })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findFiles(full));
    else out.push(full);
  }

  return out;
}

const expected = Buffer.concat(expectedParts);
const files = findFiles(downloadsPath);
// Playwright 的下载拦截会把文件存成 GUID 名（真实浏览器不会），
// 因此按「最新且字节数正确」定位，而不是拼 filename。
const productFile =
  files.find((file) => {
    try {
      return fs.statSync(file).size === expected.length;
    } catch {
      return false;
    }
  }) ?? files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
const productBytes = productFile
  ? fs.readFileSync(productFile)
  : null;

check(
  "E2",
  "落盘文件字节等于录制分片按序拼接",
  Boolean(productFile) &&
    productBytes?.length === expected.length &&
    productBytes?.equals(expected),
  JSON.stringify({
    filename: saved?.filename,
    files,
    expectedBytes: expected.length,
    actualBytes: productBytes?.length ?? -1,
  })
);

const stored = await popup.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("video-downloader-hls", 3);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const tx = db.transaction("liveTasks", "readonly");
  const rows = await new Promise((resolve, reject) => {
    const request = tx.objectStore("liveTasks").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  db.close();

  return rows.map((row) => ({
    status: row.status,
    merge: row.merge?.status ?? null,
    export: row.export?.status ?? null,
    format: row.merge?.format ?? null,
    segmentCount: row.merge?.segmentCount ?? null,
  }));
});

check(
  "E3",
  "liveTasks store 持久化 merge / export 状态",
  stored.some(
    (row) =>
      row.status === "stopped" &&
      row.merge === "merged" &&
      row.export === "saved" &&
      row.segmentCount === TOTAL
  ),
  JSON.stringify(stored)
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v032e-saved.png")
);

} catch (error) {
  console.error(error);
  check("E0", "验收执行", false, String(error));
} finally {
  if (server) await closeServer(server);
  if (context) {
    try {
      await context.close();
    } catch {
      // ignore
    }
  }
  for (const dir of [userDataDir, downloadsPath]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

const failed = finish();
process.exit(failed ? 1 : 0);
