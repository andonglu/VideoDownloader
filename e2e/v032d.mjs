/**
 * V0.3.2-D 端到端验收：暂停 / 继续、断流重试、崩溃续录
 *
 * D1 暂停后分片数与请求数不再增长，继续后恢复增长
 * D2 播放列表连续两次 503 后任务保持 recording，retries >= 2 并继续下载
 * D3 关闭浏览器再用同一 userDataDir 打开，任务自动续录且旧分片不重下
 *
 * 运行：node e2e/v032d.mjs（需先 npm run build）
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
const PORT = 8092;
const BASE = `http://localhost:${PORT}`;
const PAGE_PATH = "/e2e/v032d-test.html";
const M3U8 = "application/vnd.apple.mpegurl";

const SAMPLES = {
  pause: "/v032d/pause.m3u8",
  retry: "/v032d/retry.m3u8",
  recover: "/v032d/recover.m3u8",
};

const WINDOW = 3;
const TOTAL = 16;
const PUBLISH_MS = 1200;
const GRACE_MS = 3000;

const userDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "vd-e2e-d-")
);

fs.mkdirSync(ARTIFACTS, { recursive: true });

const { check, finish } = createChecker();

const hits = { p: new Map(), r: new Map(), c: new Map() };
let failRemaining = 0;
const startedAt = Date.now();

function playlist(prefix) {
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
    lines.push("#EXTINF:1.0,", `${prefix}-${i}.ts`);
  }

  return lines.join("\n") + "\n";
}

function playlistRoute(prefix) {
  return (_req, res) => {
    if (prefix === "r" && failRemaining > 0) {
      failRemaining -= 1;
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("temporarily unavailable");
      return;
    }

    res.writeHead(200, { "content-type": M3U8 });
    res.end(playlist(prefix));
  };
}

function segmentRoute(counter, prefix) {
  return (req, res) => {
    const name = decodeURIComponent(req.url.split("?")[0])
      .split("/")
      .pop();
    counter.set(name, (counter.get(name) ?? 0) + 1);

    res.writeHead(200, { "content-type": "video/mp2t" });
    res.end(
      Buffer.from(`${prefix}:${name}:${"y".repeat(128)}`, "utf8")
    );
  };
}

const routes = {
  [SAMPLES.pause]: { handler: playlistRoute("p") },
  [SAMPLES.retry]: { handler: playlistRoute("r") },
  [SAMPLES.recover]: { handler: playlistRoute("c") },
  "/v032d/arm-fail": {
    handler: (_req, res) => {
      failRemaining = 2;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("armed");
    },
  },
};

for (let i = 0; i < TOTAL; i += 1) {
  routes[`/v032d/p-${i}.ts`] = {
    handler: segmentRoute(hits.p, "p"),
  };
  routes[`/v032d/r-${i}.ts`] = {
    handler: segmentRoute(hits.r, "r"),
  };
  routes[`/v032d/c-${i}.ts`] = {
    handler: segmentRoute(hits.c, "c"),
  };
}

let server;
let context;
let extensionId;
try {
server = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes,
});

console.log(`static server: ${BASE}\n`);

({ context, extensionId } = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
  userDataDir,
}));

console.log("extension id:", extensionId, "\n");

let testPage = await context.newPage();
await testPage.goto(`${BASE}${PAGE_PATH}`, {
  waitUntil: "load",
});

let popup = await openPopup(context, extensionId);
await refreshFrom(popup, testPage);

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
    status: status?.getAttribute("data-live-status") ?? null,
    segments: Number(
      status?.getAttribute("data-live-segments") ?? 0
    ),
    retries: Number(
      status?.getAttribute("data-live-retries") ?? 0
    ),
    text:
      status?.querySelector(".hls-download-text")
        ?.textContent ?? "",
  };
}

const clickWhen = (frag, selector, wantStatus, minSegments) =>
  popup
    .waitForFunction(
      ({ target, cls, want, min }) => {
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
        const segments = Number(
          status?.getAttribute("data-live-segments") ?? 0
        );

        if (want && want !== phase) return false;
        if (min && segments < min) return false;

        button.click();
        return true;
      },
      {
        target: frag,
        cls: selector,
        want: wantStatus,
        min: minSegments ?? 0,
      },
      { timeout: 30_000 }
    )
    .then(() => true)
    .catch(() => false);

const waitStatus = (frag, predicate, minSegments = 0) =>
  popup
    .waitForFunction(
      ({ target, min }) => {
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
        const phase =
          status?.getAttribute("data-live-status") ?? null;
        const segments = Number(
          status?.getAttribute("data-live-segments") ?? 0
        );

        if (segments < min) return false;

        if (min === -1) return phase === "recording";

        return phase !== null;
      },
      { target: frag, min: minSegments },
      { timeout: 45_000 }
    )
    .then(() => popup.evaluate(readCard, frag))
    .catch(() => null);

// ---------- D1：暂停 / 继续 ----------

const startedPause = await clickWhen(
  SAMPLES.pause,
  "live-record-btn",
  null,
  0
);
const beforePause = await waitStatus(
  SAMPLES.pause,
  null,
  1
);
const paused = await clickWhen(
  SAMPLES.pause,
  "hls-download-pause",
  "recording",
  1
);

const pauseState = await popup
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
        "paused"
      );
    },
    SAMPLES.pause,
    { timeout: 15_000 }
  )
  .then(() => popup.evaluate(readCard, SAMPLES.pause))
  .catch(() => null);

const hitsDuringPause = [...hits.p.values()].reduce(
  (sum, n) => sum + n,
  0
);

await new Promise((resolve) => setTimeout(resolve, 2600));

const afterWait = await popup.evaluate(
  readCard,
  SAMPLES.pause
);
const hitsAfterWait = [...hits.p.values()].reduce(
  (sum, n) => sum + n,
  0
);

const resumed = await clickWhen(
  SAMPLES.pause,
  "hls-download-resume",
  "paused",
  0
);

const afterResume = await popup
  .waitForFunction(
    ({ frag, before }) => {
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
      const segments = Number(
        status?.getAttribute("data-live-segments") ?? 0
      );

      return (
        status?.getAttribute("data-live-status") ===
          "recording" &&
        segments > before
      );
    },
    { frag: SAMPLES.pause, before: pauseState?.segments ?? 0 },
    { timeout: 20_000 }
  )
  .then(() => popup.evaluate(readCard, SAMPLES.pause))
  .catch(() => null);

check(
  "D1",
  "暂停后不再下载，继续后分片数恢复增长",
  startedPause &&
    beforePause?.segments >= 1 &&
    paused &&
    pauseState?.status === "paused" &&
    afterWait.segments === pauseState.segments &&
    hitsAfterWait === hitsDuringPause &&
    resumed &&
    afterResume?.segments > pauseState.segments,
  JSON.stringify({
    beforePause,
    pauseState,
    afterWait,
    hitsDuringPause,
    hitsAfterWait,
    resumed,
    afterResume,
  })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v032d-paused.png")
);

// ---------- D2：断流重试 ----------

const startedRetry = await clickWhen(
  SAMPLES.retry,
  "live-record-btn",
  null,
  0
);

await waitStatus(SAMPLES.retry, null, 1);
await testPage.evaluate(async () => {
  await fetch("http://localhost:8092/v032d/arm-fail");
});

const retrying = await popup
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
        Number(
          status?.getAttribute("data-live-retries") ?? 0
        ) >= 2 &&
        status?.getAttribute("data-live-status") ===
          "recording"
      );
    },
    SAMPLES.retry,
    { timeout: 20_000 }
  )
  .then(() => popup.evaluate(readCard, SAMPLES.retry))
  .catch(() => null);

const retryRecovered = await popup
  .waitForFunction(
    ({ frag, before }) => {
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
      const segments = Number(
        status?.getAttribute("data-live-segments") ?? 0
      );

      return (
        status?.getAttribute("data-live-status") ===
          "recording" &&
        segments > before
      );
    },
    {
      frag: SAMPLES.retry,
      before: retrying?.segments ?? 0,
    },
    { timeout: 25_000 }
  )
  .then(() => popup.evaluate(readCard, SAMPLES.retry))
  .catch(() => null);

check(
  "D2",
  "播放列表两次 503 后仍在录制并继续下载",
  startedRetry &&
    retrying?.retries >= 2 &&
    retrying.status === "recording" &&
    retryRecovered?.segments > retrying.segments,
  JSON.stringify({ retrying, retryRecovered })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v032d-retry-recovered.png")
);

// ---------- D3：浏览器重启后续录 ----------

const startedRecover = await clickWhen(
  SAMPLES.recover,
  "live-record-btn",
  null,
  0
);

const beforeRestart = await waitStatus(
  SAMPLES.recover,
  null,
  2
);

const storedBefore = await popup.evaluate(async () => {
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
      String(row.uri).includes("/v032d/c-")
    )
    .map((row) => String(row.uri));
});

const hitsBeforeRestart = new Map(hits.c);

await popup.close();
await context.close();

({ context, extensionId } = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
  userDataDir,
}));

testPage = await context.newPage();
await testPage.goto(`${BASE}${PAGE_PATH}`, {
  waitUntil: "load",
});

popup = await openPopup(context, extensionId);
await refreshFrom(popup, testPage);

const afterRestart = await waitStatus(
  SAMPLES.recover,
  null,
  beforeRestart.segments + 1
);

const restartDiagnostic = afterRestart
  ? null
  : await popup.evaluate(async () => {
      const cards = [...document.querySelectorAll(".video-card")];

      const runtime = await chrome.runtime.sendMessage({
        type: "GET_LIVE_RECORDINGS",
      });

      return {
        cards: cards.map((card) => ({
          url:
            card
              .querySelector(".video-url")
              ?.textContent ?? "",
          live:
            card
              .querySelector("[data-live-status]")
              ?.getAttribute("data-live-status") ?? null,
        })),
        tasks: runtime?.tasks ?? [],
      };
    });

const duplicateHits = storedBefore.filter((uri) => {
  const name = uri.split("/").pop();
  return (
    (hits.c.get(name) ?? 0) !==
    (hitsBeforeRestart.get(name) ?? 0)
  );
});

check(
  "D3",
  "浏览器重启后自动续录，已下载分片不重复请求",
  startedRecover &&
    beforeRestart?.segments >= 2 &&
    afterRestart?.status === "recording" &&
    afterRestart.segments > beforeRestart.segments &&
    duplicateHits.length === 0,
  JSON.stringify({
    beforeRestart,
    afterRestart,
    storedBefore: storedBefore.length,
    duplicateHits,
    restartDiagnostic,
    hits: [...hits.c.entries()],
  })
);

await shoot(
  popup,
  path.join(ARTIFACTS, "v032d-after-restart.png")
);

} catch (error) {
  console.error(error);
  check("D0", "验收执行", false, String(error));
} finally {
  if (server) await closeServer(server);
  if (context) {
    try {
      await context.close();
    } catch {
      // ignore
    }
  }
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

const failed = finish();
process.exit(failed ? 1 : 0);
