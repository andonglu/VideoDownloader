#!/usr/bin/env node
/**
 * D3-E 浏览器播放自检（Chrome / Edge）。
 *
 * 读取 `reports/playback.json` 中另存的产物（`e2e/artifacts/playback/<样本>/`），
 * 用系统安装的 Chrome / Edge 经本地 HTTP 逐个加载并调用 `<video>` / `<audio>.play()`，
 * 判定是否**真正解码播放**（而不仅是 200 响应）。
 *
 * 判定：
 *   - `playing` 且 `currentTime` 在观测窗口内实际推进 → `通过`
 *   - 不可播且为 MPEG-TS（`.ts`）产物                → `不适用`（Chromium 内核无 MPEG-TS 解复用器）
 *   - 其余（含 `playing` 但 `currentTime` 未推进）    → `失败`
 *
 * 运行：
 *   node e2e/media/playback-browser.mjs                  # Chrome + Edge
 *   node e2e/media/playback-browser.mjs --browser chrome
 *   node e2e/media/playback-browser.mjs --browser chromium  # 本地 Playwright Chromium
 *   node e2e/media/playback-browser.mjs --write          # 结果写回输入 records
 *   node e2e/media/playback-browser.mjs --json e2e/media/reports/dash-playback.json \
 *        --report dash-playback-browser                   # V0.3.1-E 真实 DASH 产物
 *
 * 产物：
 *   e2e/media/reports/<report>.json                      机器可读结果
 *   e2e/media/reports/<report>.md                        可读结果（按样本 × 浏览器）
 *
 * 前置：`node e2e/media/playback.mjs`（生成另存产物与 records）。
 * 说明：Playwright 仅作开发 / 测试工具，不进扩展运行时依赖。
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const REPORTS = path.join(HERE, "reports");
const PLAYBACK_DIR = path.join(ROOT, "e2e", "artifacts", "playback");

const PORT = 8097;
const DEFAULT_BROWSERS = ["chrome", "edge"];

const MIME = {
  ".mp4": "video/mp4",
  ".m4a": "audio/mp4",
  ".ts": "video/mp2t",
};

// ---------- 参数解析 ----------

const argv = process.argv.slice(2);
const browsers = [];
let write = false;
let only = null;
let playbackJson = path.join(REPORTS, "playback.json");
let reportName = "playback-browser";

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--browser") browsers.push(argv[++i]);
  else if (a === "--write") write = true;
  else if (a === "--json") playbackJson = path.resolve(argv[++i]);
  else if (a === "--report") reportName = argv[++i];
  else if (a === "--only") {
    only = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  } else {
    console.error(`未知参数：${a}`);
    process.exit(2);
  }
}

if (browsers.length === 0) browsers.push(...DEFAULT_BROWSERS);

// ---------- 前置检查 ----------

if (!fs.existsSync(playbackJson)) {
  console.error(
    `未找到 ${path.relative(process.cwd(), playbackJson)}，` +
      "请先生成对应的 records（HLS: playback.mjs / DASH: dash-e2e.mjs）"
  );
  process.exit(2);
}

const playback = JSON.parse(fs.readFileSync(playbackJson, "utf8"));
const records = (playback.records ?? []).filter(
  (r) => !only || only.includes(r.id)
);

if (records.length === 0) {
  console.error("playback.json 中没有可测样本（或 --only 未匹配）。");
  process.exit(2);
}

// 展开为待测文件项（视频 / 音轨各一项）
const items = [];
for (const r of records) {
  if (r.outputs?.video?.file) {
    items.push({ id: r.id, role: "video", name: r.outputs.video.name, file: r.outputs.video.file });
  }
  if (r.outputs?.audio?.file) {
    items.push({ id: r.id, role: "audio", name: r.outputs.audio.name, file: r.outputs.audio.file });
  }
}

const missing = items.filter((it) => !fs.existsSync(it.file));
if (missing.length) {
  console.error(
    "以下产物文件不存在，请先执行 `node e2e/media/playback.mjs`：\n" +
      missing.map((m) => `  ${m.id} ${m.name}`).join("\n")
  );
  process.exit(2);
}

// ---------- 本地 HTTP 服务（播放器页 + 产物） ----------

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script>
const q = new URLSearchParams(location.search);
const tag = q.get("tag") || "video";
const m = document.createElement(tag);
m.id = "m";
m.src = q.get("src");
m.muted = true;
m.controls = true;
m.style.width = "320px";
document.body.appendChild(m);
window.__events = [];
for (const e of ["loadedmetadata", "loadeddata", "canplay", "playing", "error"]) {
  m.addEventListener(e, () => window.__events.push(e));
}
const play = document.createElement("button");
play.textContent = "播放";
play.addEventListener("click", () => {
  m.play().catch((e) => (window.__playErr = String(e)));
});
document.body.appendChild(play);
</script></body></html>`;

// 以产物绝对路径为键建立 URL 映射，避免路径穿越
const urlOf = new Map();
items.forEach((it, i) => urlOf.set(`/m${i}`, it.file));

const server = http.createServer((req, res) => {
  const clean = decodeURIComponent(req.url.split("?")[0]);
  if (clean === "/" || clean === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
    return;
  }
  const file = urlOf.get(clean);
  if (!file) {
    res.writeHead(404).end("not found");
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
      "accept-ranges": "bytes",
      "content-length": data.length,
    });
    res.end(data);
  });
});
await new Promise((r) => server.listen(PORT, r));

const results = {}; // { browser: { available, items: [...], records: { id: verdict } } }

try {

// ---------- 浏览器 ----------

process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(ROOT, ".pw-browsers");
const { chromium } = await import("playwright-core");

/** 判定产物的可播结果 */
function verdictOf(item, playable) {
  if (playable) return "通过";
  if (path.extname(item.name).toLowerCase() === ".ts") return "不适用";
  return "失败";
}

// 观测窗口：`playing` 后等待此时长，再看 currentTime 是否推进（毫秒）
const ADVANCE_WINDOW_MS = 1000;
// 判定「推进」的最小位移（秒），避免把几乎不动误判为推进
const ADVANCE_MIN_SEC = 0.1;

async function testItem(page, item, index) {
  const isAudio = item.role === "audio";
  const tag = isAudio ? "audio" : "video";
  const url = `http://localhost:${PORT}/?tag=${tag}&src=${encodeURIComponent(
    `/m${index}`
  )}`;

  await page.goto(url, { waitUntil: "load" });
  await page.getByRole("button", { name: "播放", exact: true }).click();

  return page.evaluate(
    ([windowMs, minSec]) =>
      new Promise((resolve) => {
        const start = Date.now();
        const snapshot = (extra) => {
          const m = document.getElementById("m");
          return {
            readyState: m?.readyState ?? -1,
            duration:
              m && Number.isFinite(m.duration) ? +m.duration.toFixed(3) : null,
            width: m?.videoWidth ?? 0,
            height: m?.videoHeight ?? 0,
            currentTime: m ? +m.currentTime.toFixed(3) : null,
            errorCode: m?.error?.code ?? null,
            errorMessage: m?.error?.message ?? "",
            playError: window.__playErr ?? null,
            elapsedMs: Date.now() - start,
            ...extra,
          };
        };

        const tick = () => {
          const m = document.getElementById("m");
          const ev = window.__events || [];

          if (ev.includes("error") || window.__playErr || Date.now() - start > 10000) {
            resolve(snapshot({ events: ev, advanced: false, advanceDelta: 0 }));
            return;
          }

          // 进入播放态：记 t1，等待观测窗口后再取 t2，据位移判断是否真正推进
          if (ev.includes("playing")) {
            const t1 = m ? m.currentTime : 0;
            setTimeout(() => {
              const t2 = m ? m.currentTime : 0;
              const delta = +(t2 - t1).toFixed(3);
              resolve(
                snapshot({
                  events: window.__events || [],
                  advanced: delta > minSec,
                  advanceDelta: delta,
                })
              );
            }, windowMs);
            return;
          }

          setTimeout(tick, 250);
        };

        tick();
      }),
    [ADVANCE_WINDOW_MS, ADVANCE_MIN_SEC]
  );
}

for (const name of browsers) {
  const channel = name === "edge" ? "msedge" : name;
  const browserOptions = name === "chromium"
    ? { executablePath: chromium.executablePath() }
    : { channel };
  console.log(`\n--- 浏览器：${name} ---`);

  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...browserOptions });
  } catch (error) {
    const launchError = String(error).split("\n")[0];
    console.log(`  启动失败：${launchError}`);
    results[name] = {
      available: false,
      channel,
      launchError,
      items: [],
      records: {},
    };
    continue;
  }

  const entry = { available: true, channel, items: [], records: {} };

  try {
    const page = await browser.newPage();

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const r = await testItem(page, item, i);
      const played = r.events.includes("playing");
      const playable = played && r.advanced === true;
      const verdict = verdictOf(item, playable);
      entry.items.push({ ...item, played, playable, verdict, ...r });
      console.log(
        `  [${verdict}] ${item.id} ${item.name} ${
          playable
            ? `dur=${r.duration}s ${r.width}x${r.height} Δ=${r.advanceDelta}s`
            : played
              ? "playing 但 currentTime 未推进"
              : r.errorMessage || r.playError || "无事件"
        }`
      );
    }

    await page.close();

    // 按样本归并（以视频产物为准；音频与视频一致时同判）
    for (const item of entry.items) {
      const prev = entry.records[item.id];
      if (!prev || item.role === "video") entry.records[item.id] = item.verdict;
    }

    results[name] = entry;
  } finally {
    try {
      await browser.close();
    } catch {
      // ignore
    }
  }
}
} finally {
  await new Promise((r) => server.close(r));
}

// ---------- 写出结果 ----------

const generatedAt = new Date().toISOString();
const report = {
  stage: "V0.2.6.1-C",
  kind: "playback-browser",
  generatedAt,
  browsers,
  records: records.map((r) => ({
    id: r.id,
    title: r.title,
    outputs: {
      video: r.outputs?.video?.name ?? null,
      audio: r.outputs?.audio?.name ?? null,
    },
    browsers: Object.fromEntries(
      browsers.map((b) => [
        b,
        results[b]?.available === false
          ? "启动失败"
          : results[b]?.records?.[r.id] ?? "未测",
      ])
    ),
  })),
};

fs.mkdirSync(REPORTS, { recursive: true });
fs.writeFileSync(
  path.join(REPORTS, reportName + ".json"),
  JSON.stringify({ ...report, detail: results }, null, 2) + "\n"
);

const md = [
  "# D3-E 浏览器播放自检（Chrome / Edge）",
  "",
  `- 生成时间：${generatedAt}`,
  "- 方式：经本地 HTTP 逐个加载产物并调用 `play()`，以 `playing` 且 `currentTime` 在观测窗口内实际推进判定",
  "",
  "> 取值：`通过` / `失败` / `不适用`（Chromium 内核不支持 MPEG-TS） / `未测` / `启动失败`。",
  "> 用 `--write` 可把结果合并进 `reports/playback.json` 的 `chrome` / `edge` 字段。",
  "",
  "| 样本 | 产物 | " + browsers.map((b) => b).join(" | ") + " |",
  "| --- | --- | " + browsers.map(() => "---").join(" | ") + " |",
  ...report.records.map((r) => {
    const name = r.outputs.video ?? r.outputs.audio ?? "-";
    return `| ${r.id} | \`${name}\` | ${browsers
      .map((b) => r.browsers[b])
      .join(" | ")} |`;
  }),
  "",
  "## 明细",
  "",
  ...browsers.flatMap((b) => {
    const e = results[b];
    if (!e.available) return [`### ${b}`, "", `- **启动失败**：${e.launchError || "未安装 / 无法启动"}`, ""];
    return [
      `### ${b}`,
      "",
      "| 样本 | 产物 | 角色 | 结果 | 时长 | 分辨率 | 推进 | Δ (s) | 事件 | 错误 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...e.items.map(
        (it) =>
          `| ${it.id} | \`${it.name}\` | ${it.role} | ${it.verdict} | ${
            it.duration ?? "-"
          } | ${it.width ? `${it.width}x${it.height}` : "-"} | ${
            it.advanced ? "是" : "否"
          } | ${it.advanceDelta ?? "-"} | ${
            it.events.join(",") || "-"
          } | ${it.errorMessage || it.playError || ""} |`
      ),
      "",
    ];
  }),
].join("\n");

fs.writeFileSync(path.join(REPORTS, reportName + ".md"), md + "\n");

console.log("\n结果：" + path.join(REPORTS, reportName + ".json"));
console.log("报告：" + path.join(REPORTS, reportName + ".md"));

// ---------- 可选：写回 playback.json ----------

if (write) {
  const KEY = { chrome: "chrome", edge: "edge" };
  const note = "浏览器不支持 MPEG-TS，需用 VLC/PotPlayer";

  for (const r of playback.records ?? []) {
    for (const b of browsers) {
      const key = KEY[b];
      const v =
        results[b]?.available === false
          ? "启动失败"
          : results[b]?.records?.[r.id];
      if (!key || !v) continue;
      r.results[key] = v;
    }
    const anyNA = browsers.some((b) => results[b]?.records?.[r.id] === "不适用");
    if (anyNA && !(r.notes ?? "").includes("MPEG-TS")) {
      r.notes = r.notes ? `${r.notes}；${note}` : note;
    }
  }

  fs.writeFileSync(
    playbackJson,
    JSON.stringify(playback, null, 2) + "\n"
  );
  console.log("已写回：" + playbackJson);
}
