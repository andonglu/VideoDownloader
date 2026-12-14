/**
 * Firefox Pod 主流程：临时加载 dist-firefox，跑通直链 MP4 / HLS 60 片下载与 TS→MP4。
 *
 * 用法：
 *   node e2e/firefox-poc/run-firefox.mjs --mode main
 *   node e2e/firefox-poc/run-firefox.mjs --mode direct
 *   node e2e/firefox-poc/run-firefox.mjs --mode restart
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  Gecko,
  ProcSampler,
  ROOT,
  SERVER,
  createProfile,
  findFirefoxRoots,
  listDownloadFiles,
  resetServer,
  serverState,
  sha256,
  sleep,
  sleepUntilStable,
  waitFor,
} from "./lib.mjs";

const mode = process.argv.includes("--mode")
  ? process.argv[process.argv.indexOf("--mode") + 1]
  : "main";
const here = path.join(ROOT, "e2e/firefox-poc");
const distFirefox = path.join(ROOT, "dist-firefox");
const artifacts = path.join(here, "artifacts");
const mediaRoot = path.join(artifacts, "media");
const logsDir = path.join(artifacts, "logs");
const profileDir = path.join(artifacts, `firefox-profile-${mode}`);
const downloadsDir = path.join(artifacts, `firefox-downloads-${mode}`);
const serverPort = Number(new URL(SERVER).port || 18090);
const segmentDelay = Number(process.env.POC_SEG_DELAY_MS ?? 2000);

await mkdir(logsDir, { recursive: true });

function log(...args) {
  console.log(`[firefox-poc:${mode}]`, ...args);
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function ffprobe(file) {
  const json = execFileSync("ffprobe", [
    "-v", "error", "-count_frames",
    "-select_streams", "v:0",
    "-show_entries", "stream=codec_name,width,height,nb_read_frames,duration",
    "-of", "json", file,
  ], { encoding: "utf8" });
  return JSON.parse(json).streams?.[0] ?? null;
}

function fullDecode(file) {
  try {
    execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], {
      stdio: ["ignore", "ignore", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, stderr: String(error.stderr || error).slice(0, 2000) };
  }
}

function elementaryHash(file, kind) {
  const args = kind === "video"
    ? ["-v", "error", "-i", file, "-map", "0:v:0", "-c", "copy", "-f", "h264", "-"]
    : ["-v", "error", "-i", file, "-map", "0:a:0", "-c", "copy", "-f", "adts", "-"];
  return sha256Buffer(execFileSync("ffmpeg", args, { maxBuffer: 256 * 1024 * 1024 }));
}

function killProfile(profile) {
  const roots = findFirefoxRoots(profile);
  for (const pid of roots) {
    try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ }
  }
  // 清理崩溃残留的 profile 锁
  for (const lock of ["lock", ".parentlock"]) {
    const file = path.join(profile, lock);
    if (existsSync(file)) {
      try { execFileSync("rm", ["-f", file]); } catch { /* ignore */ }
    }
  }
  return roots;
}

async function ensureServer() {
  try {
    const state = await serverState();
    log("复用已运行服务器", state.segmentDelay);
    return null;
  } catch {
    log("启动本地服务器，分片延迟", segmentDelay, "ms");
    const child = spawn(process.execPath, [path.join(here, "server.mjs"), String(serverPort)], {
      env: { ...process.env, POC_SEG_DELAY_MS: String(segmentDelay) },
      stdio: ["ignore", "ignore", "ignore"],
    });
    await waitFor(async () => {
      try { await serverState(); return true; } catch { return false; }
    }, { timeout: 15_000, interval: 300, label: "poc-server" });
    return child;
  }
}

async function latestPopup() {
  const state = await serverState();
  return state.popupSnapshots.at(-1) || null;
}

function popupHash(config) {
  return `#poc=${encodeURIComponent(JSON.stringify(config))}`;
}

async function boot({ clean = true } = {}) {
  if (clean) {
    await rm(profileDir, { recursive: true, force: true });
    await rm(downloadsDir, { recursive: true, force: true });
  }
  createProfile(profileDir, downloadsDir);
  const gecko = new Gecko({ logFile: path.join(logsDir, "geckodriver.log") });
  await gecko.start();
  const session = await gecko.newSession({ profile: profileDir });
  await session.connectBidi();
  const extensionId = await session.installExtension(distFirefox);
  log("扩展已临时加载", extensionId);
  const nav = await session.navigate(`${SERVER}/`);
  if (nav?.value?.error) throw new Error(`打开测试页失败：${JSON.stringify(nav)}`);
  await waitFor(async () => {
    const pong = await session.pageCall("POC_STATE");
    return pong?.ok === true;
  }, { timeout: 20_000, interval: 400, label: "内容脚本 POC 桥" });
  const tabId = await session.execute("return window.__pocTabId ?? null");
  return { gecko, session, extensionId, tabId: tabId ?? null };
}

async function currentTabId(session) {
  // 内容脚本没有暴露 tabId；从 POC_OPEN_POPUP 返回值和 chrome.tabs.query 都由后台处理。
  // 这里在页面里没有 tabs API，改为让后台打开 confirm 页后再取。
  const result = await session.pageCall("POC_STATE");
  return result?.tabId ?? null;
}

async function runMain() {
  const serverChild = await ensureServer();
  await resetServer();
  let gecko = null;
  let exitCode = 0;
  try {
    const first = await boot();
    gecko = first.gecko;
    const { session } = first;

    // 内容脚本所在标签页 ID：通过后台 tabs.query 匹配当前 URL。
    const tabInfo = await session.pageCall("POC_FIND_TAB", { url: `${SERVER}/` });
    const tabId = tabInfo?.tabId;
    if (!Number.isInteger(tabId)) throw new Error(`找不到测试页标签：${JSON.stringify(tabInfo)}`);

    const license = await session.pageCall("POC_SET_LICENSE", { tier: "member" });
    log("许可证播种", JSON.stringify(license));

    const sampler = new ProcSampler(profileDir);
    sampler.start();
    const startedAt = Date.now();
    const config = {
      scenario: "hls",
      tabId,
      hlsUrl: `${SERVER}/hls/master.m3u8`,
      hlsVariantUrl: `${SERVER}/hls/media.m3u8`,
      filenameStem: "poc-hls",
      expectedCards: 2,
      saveTs: false,
      closePopup: true,
      timeoutMs: 300000,
    };
    await session.pageCall("POC_SET_POPUP_CONFIG", { config });
    const popup = await session.pageCall("POC_OPEN_POPUP", {});
    log("弹窗已打开", JSON.stringify(popup));

    const final = await waitFor(async () => {
      const snapshot = await latestPopup();
      if (snapshot && (snapshot.stage === "done" || snapshot.stage === "error")) return snapshot;
      if (snapshot && Date.now() - startedAt > 10_000) {
        log("进度", snapshot.stage, `${snapshot.task?.completed ?? 0}/${snapshot.task?.total ?? 0}`, snapshot.errors?.[0] || "");
      }
      return null;
    }, { timeout: 300_000, interval: 1000, label: "HLS 任务完成" });
    const durationMs = Date.now() - startedAt;
    const metrics = sampler.stop();
    log("任务结束", final.stage, "耗时", durationMs, "ms", JSON.stringify(metrics));

    const merged = await session.pageCall("POC_HASH_TASK", { taskId: final.taskId || final.task?.id });
    const fixtureHash = await sha256(path.join(mediaRoot, "source-concat.ts"));
    await sleep(2000);
    const filesBeforeSleep = await sleepUntilStable(downloadsDir);
    const before = await session.pageCall("POC_STATE");
    const bootBefore = before.bootId;

    // 等待事件页休眠：任务结束后无保活，35s 后发消息应触发新的 bootId。
    log("等待事件页休眠…");
    await sleep(42_000);
    const after = await session.pageCall("POC_STATE");
    const slept = after.bootId !== bootBefore;

    const evidence = {
      mode,
      finalStage: final.stage,
      popupSnapshots: (await serverState()).popupSnapshots,
      durationMs,
      metrics,
      mergedTsHash: merged,
      fixtureConcatHash: fixtureHash,
      bootBefore,
      bootAfter: after.bootId,
      slept,
      events: before.events,
      eventsAfterSleep: after.events,
      capabilities: after.capabilities,
      tasks: before.tasks,
      tasksAfterSleep: after.tasks,
      downloadsBeforeSleep: before.downloads,
      downloads: after.downloads,
      downloadsDir,
      files: filesBeforeSleep,
    };
    await writeFile(path.join(logsDir, `firefox-${mode}.json`), JSON.stringify(evidence, null, 2));
    log("证据已写入", path.join(logsDir, `firefox-${mode}.json`));
    log("下载文件", JSON.stringify(filesBeforeSleep));

    if (final.stage !== "done") exitCode = 1;
  } catch (error) {
    log("失败", error);
    await writeFile(path.join(logsDir, `firefox-${mode}-error.txt`), String(error?.stack || error));
    exitCode = 1;
  } finally {
    killProfile(profileDir);
    if (gecko) await gecko.stop();
    if (serverChild) serverChild.kill("SIGTERM");
  }
  process.exit(exitCode);
}

async function runDirect() {
  const serverChild = await ensureServer();
  await resetServer();
  let gecko = null;
  try {
    const first = await boot();
    gecko = first.gecko;
    const { session } = first;
    const tabInfo = await session.pageCall("POC_FIND_TAB", { url: `${SERVER}/` });
    const tabId = tabInfo?.tabId;
    await session.pageCall("POC_SET_LICENSE", { tier: "member" });
    const sampler = new ProcSampler(profileDir);
    sampler.start();
    const startedAt = Date.now();
    const config = {
      scenario: "direct",
      tabId,
      directUrl: `${SERVER}/sample.mp4`,
      filenameStem: "poc-direct",
      expectedCards: 2,
      closePopup: true,
      timeoutMs: 120000,
    };
    await session.pageCall("POC_SET_POPUP_CONFIG", { config });
    const popup = await session.pageCall("POC_OPEN_POPUP", {});
    log("弹窗已打开", JSON.stringify(popup));
    const final = await waitFor(async () => {
      const snapshot = await latestPopup();
      return snapshot && (snapshot.stage === "done" || snapshot.stage === "error") ? snapshot : null;
    }, { timeout: 120_000, interval: 800, label: "直链下载完成" });
    const durationMs = Date.now() - startedAt;
    const metrics = sampler.stop();
    const files = await sleepUntilStable(downloadsDir);
    const state = await session.pageCall("POC_STATE");
    const evidence = {
      mode,
      finalStage: final.stage,
      durationMs,
      metrics,
      files,
      downloads: state.downloads,
      tasks: state.tasks,
      events: state.events,
    };
    await writeFile(path.join(logsDir, `firefox-${mode}.json`), JSON.stringify(evidence, null, 2));
    log("直链结果", final.stage, JSON.stringify(files), "耗时", durationMs);
    if (final.stage !== "done") process.exitCode = 1;
  } catch (error) {
    log("失败", error);
    await writeFile(path.join(logsDir, `firefox-${mode}-error.txt`), String(error?.stack || error));
    process.exitCode = 1;
  } finally {
    killProfile(profileDir);
    if (gecko) await gecko.stop();
    if (serverChild) serverChild.kill("SIGTERM");
  }
}

async function runRestart() {
  const serverChild = await ensureServer();
  await resetServer();
  let gecko = null;
  let phase1 = null;
  try {
    const first = await boot();
    gecko = first.gecko;
    phase1 = first.session;
    const tabInfo = await phase1.pageCall("POC_FIND_TAB", { url: `${SERVER}/` });
    const tabId = tabInfo?.tabId;
    await phase1.pageCall("POC_SET_LICENSE", { tier: "member" });
    const sampler = new ProcSampler(profileDir);
    sampler.start();

    await phase1.pageCall("POC_SET_POPUP_CONFIG", {
      config: {
        scenario: "hls",
        tabId,
        hlsUrl: `${SERVER}/hls/master.m3u8`,
        hlsVariantUrl: `${SERVER}/hls/media.m3u8`,
        filenameStem: "poc-hls-restart",
        expectedCards: 2,
        saveTs: false,
        closePopup: true,
        timeoutMs: 300000,
      },
    });
    await phase1.pageCall("POC_OPEN_POPUP", {});

    // 等下载到 ~20 片后强杀浏览器
    const preKillHits = await waitFor(async () => {
      const state = await serverState();
      const segmentHits = state.hits.filter((hit) => /\/hls\/seg\d+\.ts$/.test(hit.path));
      return segmentHits.length >= 20 ? state : null;
    }, { timeout: 90_000, interval: 500, label: "下载到 20 片" });

    const preState = await phase1.pageCall("POC_STATE");
    const hitsAtKill = preKillHits.hits.length;
    const preSnapshot = (await serverState()).popupSnapshots.at(-1);
    const taskId = preSnapshot?.task?.id;
    log("强杀前", { taskId, completed: preSnapshot?.task?.completed, total: preSnapshot?.task?.total });
    const killed = killProfile(profileDir);
    sampler.stop();
    log("已强杀 Firefox", killed);
    await sleep(1500);

    // 重启浏览器，重新临时加载扩展；先释放 geckodriver 端口
    await phase1.close();
    await gecko.stop();
    await sleep(1200);
    gecko = new Gecko({ logFile: path.join(logsDir, "geckodriver.log") });
    await gecko.start();
    const session = await gecko.newSession({ profile: profileDir });
    await session.connectBidi();
    await session.installExtension(distFirefox);
    await session.navigate(`${SERVER}/`);
    await waitFor(async () => (await session.pageCall("POC_STATE"))?.ok === true,
      { timeout: 20_000, interval: 400, label: "重启后 POC 桥" });
    await sleep(3000);

    const afterRestart = await session.pageCall("POC_STATE");
    const tabInfo2 = await session.pageCall("POC_FIND_TAB", { url: `${SERVER}/` });
    const tabId2 = tabInfo2?.tabId;
    const restartHits = (await serverState()).hits
      .slice(hitsAtKill)
      .filter((hit) => /\/hls\/seg\d+\.ts$/.test(hit.path));

    const persistedTask = afterRestart.tasks.find((task) => task.taskId === taskId) || afterRestart.tasks[0];
    const persistedIndexes = new Set((persistedTask?.segmentIndexes || []).map((index) => String(index)));
    const duplicateSegments = restartHits
      .map((hit) => /seg(\d+)\.ts$/.exec(hit.path)?.[1])
      .filter((index) => index !== undefined && persistedIndexes.has(String(Number(index))));

    log("重启后任务", {
      taskId: persistedTask?.taskId,
      status: persistedTask?.status,
      segmentCount: persistedTask?.segmentCount,
      duplicateRequests: duplicateSegments.length,
    });

    // 继续任务并完成，验证"可恢复"
    let resumed = null;
    if (Number.isInteger(tabId2) && persistedTask?.taskId) {
      await session.pageCall("POC_SET_LICENSE", { tier: "member" });
      await session.pageCall("POC_SET_POPUP_CONFIG", {
        config: {
          scenario: "hls",
          mode: "resume",
          resumeTaskId: persistedTask.taskId,
          tabId: tabId2,
          hlsUrl: `${SERVER}/hls/master.m3u8`,
          hlsVariantUrl: `${SERVER}/hls/media.m3u8`,
          filenameStem: "poc-hls-restart",
          expectedCards: 2,
          saveTs: false,
          closePopup: true,
          timeoutMs: 300000,
        },
      });
      await session.pageCall("POC_OPEN_POPUP", {});
      resumed = await waitFor(async () => {
        const snapshot = await latestPopup();
        return snapshot && (snapshot.stage === "done" || snapshot.stage === "error") ? snapshot : null;
      }, { timeout: 300_000, interval: 1000, label: "恢复后完成" });
    }
    const files = await sleepUntilStable(downloadsDir);
    const evidence = {
      mode,
      taskId,
      preKill: {
        completed: preSnapshot?.task?.completed,
        total: preSnapshot?.task?.total,
        hits: preKillHits.hits.filter((hit) => /\/hls\/seg\d+\.ts$/.test(hit.path)).length,
        totalHits: hitsAtKill,
        segmentCount: preState.tasks.find((task) => task.taskId === taskId)?.segmentCount,
      },
      afterRestart: {
        bootId: afterRestart.bootId,
        task: persistedTask,
        duplicateRequests: duplicateSegments.length,
        newSegmentRequestsBeforeResume: restartHits.length,
        events: afterRestart.events.filter((event) => event.event === "background-boot"),
      },
      resumedStage: resumed?.stage ?? null,
      resumedTask: resumed?.task ?? null,
      files,
      finalDownloads: (await session.pageCall("POC_STATE")).downloads,
    };
    await writeFile(path.join(logsDir, `firefox-${mode}.json`), JSON.stringify(evidence, null, 2));
    log("重启证据已写入", path.join(logsDir, `firefox-${mode}.json`));
    if (resumed && resumed.stage !== "done") process.exitCode = 1;
  } catch (error) {
    log("失败", error);
    await writeFile(path.join(logsDir, `firefox-${mode}-error.txt`), String(error?.stack || error));
    process.exitCode = 1;
  } finally {
    killProfile(profileDir);
    if (gecko) await gecko.stop();
    if (serverChild) serverChild.kill("SIGTERM");
  }
}

if (!existsSync(distFirefox)) {
  throw new Error("缺少 dist-firefox，请先运行 node e2e/firefox-poc/build-firefox.mjs");
}

if (mode === "main") await runMain();
else if (mode === "direct") await runDirect();
else if (mode === "restart") await runRestart();
else throw new Error(`未知 mode：${mode}`);

// 确保残留的 WebSocket / 子进程不会阻塞退出。
setTimeout(() => process.exit(process.exitCode ?? 0), 1000).unref();
