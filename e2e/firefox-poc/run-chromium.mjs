/**
 * Chromium 同夹具对比：用同一 HLS 60 片夹具跑相同任务，采集耗时/CPU/内存。
 * 仅用于 Firefox PoC 对比，不修改 dist/ 原有产物。
 */
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  ProcSampler,
  ROOT,
  findChromeRoots,
  SERVER,
  listDownloadFiles,
  resetServer,
  serverState,
  sleep,
  sleepUntilStable,
  waitFor,
} from "./lib.mjs";

const here = path.join(ROOT, "e2e/firefox-poc");
const artifacts = path.join(here, "artifacts");
const logsDir = path.join(artifacts, "logs");
const dist = path.join(artifacts, "chromium-dist");
const profile = path.join(artifacts, "chromium-profile");
const downloads = path.join(artifacts, "chromium-downloads");
const serverPort = Number(new URL(SERVER).port || 18090);
const segmentDelay = Number(process.env.POC_SEG_DELAY_MS ?? 2000);
const SHARED_SERVER = process.env.POC_SHARED_SERVER === "1";
let serverChild = null;

async function ensureServer() {
  if (SHARED_SERVER) {
    try {
      await serverState();
      return;
    } catch {
      // 继续自行启动
    }
  }
  const { spawn } = await import("node:child_process");
  serverChild = spawn(process.execPath, [path.join(here, "server.mjs"), String(serverPort)], {
    env: { ...process.env, POC_SEG_DELAY_MS: String(segmentDelay) },
    stdio: ["ignore", "ignore", "ignore"],
  });
  await waitFor(async () => {
    try { await serverState(); return true; } catch { return false; }
  }, { timeout: 15_000, interval: 300, label: "poc-server" });
}

await mkdir(logsDir, { recursive: true });
await ensureServer();
await resetServer();
await rm(profile, { recursive: true, force: true });
await rm(downloads, { recursive: true, force: true });
await mkdir(profile, { recursive: true });
await mkdir(downloads, { recursive: true });

// Chromium 产物：用本地授权服务地址单独构建，避免改动 dist/
await rm(dist, { recursive: true, force: true });
execFileSync("npx", ["vite", "build", "--outDir", dist], {
  cwd: ROOT,
  env: { ...process.env, VITE_LICENSE_API_BASE: SERVER },
  stdio: "inherit",
});
await cp(path.join(here, "popup-probe.js"), path.join(dist, "poc-popup-probe.js"));
const indexHtml = await readFile(path.join(dist, "index.html"), "utf8");
await writeFile(
  path.join(dist, "index.html"),
  indexHtml.replace("</body>", '    <script src="/poc-popup-probe.js"></script>\n  </body>')
);

process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(ROOT, ".pw-browsers");
const { chromium } = await import("playwright-core");
const context = await chromium.launchPersistentContext(profile, {
  headless: false,
  channel: process.env.E2E_CHANNEL || "chrome",
  viewport: { width: 1280, height: 900 },
  downloadsPath: downloads,
  ignoreDefaultArgs: ["--disable-extensions"],
  args: ["--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check"],
});

// Chrome 137+ 关闭了命令行 --load-extension，改用 CDP 加载未打包扩展
const cdp = await context.browser().newBrowserCDPSession();
const { id: extensionId } = await cdp.send("Extensions.loadUnpacked", { path: dist });
await cdp.detach().catch(() => {});
let serviceWorker = context.serviceWorkers().find((worker) => worker.url().startsWith(`chrome-extension://${extensionId}/`));
if (!serviceWorker) {
  serviceWorker = await context.waitForEvent("serviceworker", {
    predicate: (worker) => worker.url().startsWith(`chrome-extension://${extensionId}/`),
    timeout: 20_000,
  });
}
console.log("[chromium-poc] extension", extensionId);

const page = await context.newPage();
await page.goto(`${SERVER}/`, { waitUntil: "load" });
await sleep(1500);

// 视频页标签 ID：从 Popup 侧用 chrome.tabs.query 查
const popup = await context.newPage();
await popup.goto(`chrome-extension://${extensionId}/index.html`, { waitUntil: "load" });
const activation = await popup.evaluate(() => chrome.runtime.sendMessage({ type: "ACTIVATE_LICENSE", key: "POC-MEMBER-KEY" }));
console.log("[chromium-poc] license", JSON.stringify(activation));
if (!activation?.ok) throw new Error(`许可证激活失败：${JSON.stringify(activation)}`);
const tabId = await popup.evaluate(async () => {
  const tabs = await chrome.tabs.query({});
  return tabs.find((tab) => (tab.url || "").startsWith("http://127.0.0.1:18090/"))?.id ?? null;
});

const config = {
  scenario: "hls",
  tabId,
  hlsUrl: `${SERVER}/hls/master.m3u8`,
  hlsVariantUrl: `${SERVER}/hls/media.m3u8`,
  filenameStem: "poc-chromium",
  expectedCards: 2,
  saveTs: false,
  closePopup: true,
  timeoutMs: 300000,
};
await popup.evaluate((cfg) => localStorage.setItem("pocPopupConfig", JSON.stringify(cfg)), config);

const sampler = new ProcSampler(profile, {
  findRoots: (dir) => findChromeRoots(dir),
});
sampler.start();
const startedAt = Date.now();
await popup.reload({ waitUntil: "load" });

const final = await waitFor(async () => {
  const state = await serverState();
  const snapshot = state.popupSnapshots.at(-1);
  return snapshot && (snapshot.stage === "done" || snapshot.stage === "error") ? snapshot : null;
}, { timeout: 300_000, interval: 1000, label: "Chromium HLS 任务" });
const durationMs = Date.now() - startedAt;
const metrics = sampler.stop();
const files = await sleepUntilStable(downloads);
const state = await serverState();

const evidence = {
  mode: "chromium",
  finalStage: final.stage,
  durationMs,
  metrics,
  files,
  downloads: final.downloads,
  task: final.task,
  popupSnapshots: state.popupSnapshots.slice(-10),
};
await writeFile(path.join(logsDir, "chromium-main.json"), JSON.stringify(evidence, null, 2));
console.log("[chromium-poc] done", final.stage, "耗时", durationMs, JSON.stringify(metrics), files);

await context.close();
if (serverChild) serverChild.kill("SIGTERM");
setTimeout(() => process.exit(final.stage === "done" ? 0 : 1), 500).unref();
