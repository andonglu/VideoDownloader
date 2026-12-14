/**
 * Firefox PoC 测试库：WebDriver/BiDi、内容页桥、进程指标、服务器状态。
 */
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import path from "node:path";

export const ROOT = "/workspace/VideoDownloader-zvhrc5sr";
export const FIREFOX_BIN = process.env.FIREFOX_BIN || "/tmp/ffpoc/firefox/firefox";
export const GECKO_BIN = process.env.GECKO_BIN || "/tmp/ffpoc/geckodriver";
export const SERVER = process.env.POC_SERVER || "http://127.0.0.1:18090";
export const WD_PORT = Number(process.env.POC_WD_PORT || 4444);
export const WS_PORT = Number(process.env.POC_WS_PORT || 9333);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export { sleep };

export async function serverState() {
  const response = await fetch(`${SERVER}/__state`);
  return response.json();
}

export async function resetServer() {
  await fetch(`${SERVER}/__reset`, { method: "POST" });
}

export async function waitFor(fn, { timeout = 120_000, interval = 500, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}`);
}

async function httpJson(url, method = "GET", body) {
  const response = await fetch(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text, status: response.status };
  }
}

export class Gecko {
  constructor({ port = WD_PORT, wsPort = WS_PORT, logFile } = {}) {
    this.port = port;
    this.wsPort = wsPort;
    this.logFile = logFile || path.join(ROOT, "e2e/firefox-poc/artifacts/logs/geckodriver.log");
    this.child = null;
  }

  async start() {
    await mkdir(path.dirname(this.logFile), { recursive: true });
    const out = await open(this.logFile, "a");
    this.child = spawn(GECKO_BIN, ["--port", String(this.port), "--websocket-port", String(this.wsPort)], {
      stdio: ["ignore", out.fd, out.fd],
    });
    await waitFor(async () => {
      try {
        const status = await httpJson(`http://127.0.0.1:${this.port}/status`);
        return status?.value?.ready === true;
      } catch {
        return false;
      }
    }, { timeout: 15_000, interval: 300, label: "geckodriver" });
  }

  async stop() {
    this.child?.kill("SIGTERM");
    this.child = null;
    await sleep(300);
  }

  async newSession({ profile }) {
    const result = await httpJson(`http://127.0.0.1:${this.port}/session`, "POST", {
      capabilities: {
        alwaysMatch: {
          browserName: "firefox",
          "moz:firefoxOptions": {
            binary: FIREFOX_BIN,
            args: ["-headless", "-no-remote", "-profile", profile],
          },
          webSocketUrl: true,
        },
      },
    });
    if (result?.value?.error) throw new Error(`创建 Firefox 会话失败：${JSON.stringify(result)}`);
    return new Session(this, result);
  }
}

export class Session {
  constructor(gecko, result) {
    this.gecko = gecko;
    this.id = result.value.sessionId;
    this.wsUrl = result.value.capabilities.webSocketUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
  }

  url(suffix = "") {
    return `http://127.0.0.1:${this.gecko.port}/session/${this.id}${suffix}`;
  }

  async connectBidi() {
    const { default: WS } = await import(pathToFileURL(path.join(ROOT, "node_modules/ws/index.js")).href);
    this.ws = new WS(this.wsUrl, { perMessageDeflate: false });
    await new Promise((resolve, reject) => {
      this.ws.on("open", resolve);
      this.ws.on("error", reject);
    });
    this.ws.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.id && this.pending.has(message.id)) {
        this.pending.get(message.id)(message);
        this.pending.delete(message.id);
      }
    });
  }

  bidi(method, params) {
    return new Promise((resolve) => {
      const id = ++this.seq;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          resolve({ error: "timeout", method });
        }
      }, 30_000);
    });
  }

  async installExtension(extensionPath) {
    const result = await this.bidi("webExtension.install", {
      extensionData: { type: "path", path: extensionPath },
    });
    if (result?.error) throw new Error(`安装扩展失败：${JSON.stringify(result)}`);
    return result.result?.extension;
  }

  async navigate(url) {
    return httpJson(this.url("/url"), "POST", { url });
  }

  async close() {
    try {
      if (this.ws) this.ws.close();
      await httpJson(this.url(), "DELETE");
    } catch {
      // 浏览器可能已被强制终止
    }
  }

  /** 在内容页执行异步脚本；用于访问页面 DOM 与 POC postMessage 桥。 */
  async executeAsync(script, args = []) {
    const result = await httpJson(this.url("/execute/async"), "POST", { script, args });
    if (result?.value?.error && result.value.stacktrace) {
      throw new Error(`executeAsync 失败：${JSON.stringify(result.value)}`);
    }
    return result?.value;
  }

  async execute(script, args = []) {
    const result = await httpJson(this.url("/execute/sync"), "POST", { script, args });
    if (result?.value?.error && result.value.stacktrace) {
      throw new Error(`execute 失败：${JSON.stringify(result.value)}`);
    }
    return result?.value;
  }

  async pageCall(type, extra = {}) {
    const payload = JSON.stringify({ type, ...extra });
    const script = `
      const done = arguments[arguments.length - 1];
      const id = String(Math.random());
      const onMessage = (event) => {
        if (event.data && event.data.__pocResult && event.data.id === id) {
          window.removeEventListener("message", onMessage);
          done(event.data.result);
        }
      };
      window.addEventListener("message", onMessage);
      window.postMessage(Object.assign({ __pocCommand: true, id }, ${payload}), "*");
      setTimeout(() => done({ ok: false, error: "page-bridge-timeout" }), 30000);
    `;
    return this.executeAsync(script);
  }
}

export function createProfile(dir, downloadsDir) {
  mkdirSync(dir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });
  const prefs = [
    `user_pref("browser.download.folderList", 2);`,
    `user_pref("browser.download.dir", ${JSON.stringify(downloadsDir)});`,
    `user_pref("browser.download.useDownloadDir", true);`,
    `user_pref("browser.download.manager.showWhenStarting", false);`,
    `user_pref("browser.download.always_ask_before_handling_new_types", false);`,
    `user_pref("browser.helperApps.neverAsk.saveToDisk", "video/mp4,video/mp2t,application/octet-stream,application/vnd.apple.mpegurl");`,
    `user_pref("browser.startup.page", 0);`,
    `user_pref("browser.startup.homepage", "about:blank");`,
    `user_pref("browser.shell.checkDefaultBrowser", false);`,
    `user_pref("browser.tabs.warnOnClose", false);`,
    `user_pref("toolkit.telemetry.enabled", false);`,
    `user_pref("datareporting.policy.dataSubmissionEnabled", false);`,
    `user_pref("devtools.console.stdout.content", true);`,
    `user_pref("pdfjs.disabled", true);`,
    `user_pref("extensions.autoDisableScopes", 0);`,
  ].join("\n");
  writeFileSync(path.join(dir, "user.js"), `${prefs}\n`);
  return dir;
}

function readStat(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    const rest = text.slice(close + 2).split(" ");
    return {
      pids: Number(text.slice(0, text.indexOf(" "))),
      state: rest[0],
      ppid: Number(rest[1]),
      cpuTicks: Number(rest[11]) + Number(rest[12]),
      rssPages: Number(rest[21]),
    };
  } catch {
    return null;
  }
}

function readPss(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const match = /^Pss:\s+(\d+) kB/m.exec(text);
    return match ? Number(match[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

function allPids() {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number);
}

export function findChromeRoots(profilePath) {
  const roots = [];
  for (const pid of allPids()) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
      if (/chrome/.test(cmd) && cmd.includes(`--user-data-dir=${profilePath}`) && !cmd.includes("--type=")) {
        roots.push(pid);
      }
    } catch {
      // 进程已退出
    }
  }
  return roots;
}

export function findFirefoxRoots(profilePath) {
  const roots = [];
  for (const pid of allPids()) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
      if (cmd.includes("firefox") && cmd.includes(profilePath)) roots.push(pid);
    } catch {
      // 进程已退出
    }
  }
  return roots;
}

export class ProcSampler {
  constructor(profilePath, { interval = 500, findRoots } = {}) {
    this.profilePath = profilePath;
    this.findRoots = findRoots || ((profile) => findFirefoxRoots(profile));
    this.interval = interval;
    this.samples = [];
    this.timer = null;
  }

  snapshot() {
    const roots = this.findRoots(this.profilePath);
    if (!roots.length) return null;
    const stats = new Map();
    for (const pid of allPids()) {
      const stat = readStat(pid);
      if (stat) stats.set(pid, stat);
    }
    const tree = new Set(roots);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [pid, stat] of stats) {
        if (!tree.has(pid) && tree.has(stat.ppid)) {
          tree.add(pid);
          changed = true;
        }
      }
    }
    let rssBytes = 0;
    let pssBytes = 0;
    let cpuTicks = 0;
    let count = 0;
    for (const pid of tree) {
      const stat = stats.get(pid);
      if (!stat || stat.state === "Z") continue;
      rssBytes += stat.rssPages * 4096;
      pssBytes += readPss(pid);
      cpuTicks += stat.cpuTicks;
      count += 1;
    }
    return { at: Date.now(), rssBytes, pssBytes: pssBytes || rssBytes, cpuTicks, processes: count };
  }

  start() {
    this.samples = [];
    let last = this.snapshot();
    if (last) this.samples.push(last);
    this.timer = setInterval(() => {
      const sample = this.snapshot();
      if (!sample) return;
      const prev = this.samples[this.samples.length - 1];
      sample.cpuPercent = prev && sample.at > prev.at
        ? Math.max(0, ((sample.cpuTicks - prev.cpuTicks) / 100) / ((sample.at - prev.at) / 1000) * 100)
        : 0;
      this.samples.push(sample);
    }, this.interval);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const rss = this.samples.map((sample) => sample.rssBytes);
    const pss = this.samples.map((sample) => sample.pssBytes);
    const cpu = this.samples.map((sample) => sample.cpuPercent ?? 0);
    return {
      samples: this.samples.length,
      peakRssMb: rss.length ? Math.round(Math.max(...rss) / 1024 / 1024 * 10) / 10 : 0,
      avgRssMb: rss.length ? Math.round(rss.reduce((a, b) => a + b, 0) / rss.length / 1024 / 1024 * 10) / 10 : 0,
      peakPssMb: pss.length ? Math.round(Math.max(...pss) / 1024 / 1024 * 10) / 10 : 0,
      avgPssMb: pss.length ? Math.round(pss.reduce((a, b) => a + b, 0) / pss.length / 1024 / 1024 * 10) / 10 : 0,
      peakCpuPercent: cpu.length ? Math.round(Math.max(...cpu)) : 0,
      avgCpuPercent: cpu.length ? Math.round(cpu.reduce((a, b) => a + b, 0) / cpu.length) : 0,
    };
  }
}

export async function listDownloadFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const name of readdirSync(dir)) {
    if (name.endsWith(".part")) continue;
    const full = path.join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      files.push(...await listDownloadFiles(full, base));
    } else {
      files.push({ name, namePath: path.relative(base, full), path: full, bytes: info.size, mtime: info.mtimeMs });
    }
  }
  return files.sort((a, b) => a.mtime - b.mtime);
}

export async function readJsonl(file) {
  try {
    const text = await readFile(file, "utf8");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

export function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

export async function sleepUntilStable(dir, stableMs = 1500, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  let last = -1;
  let lastChange = Date.now();
  while (Date.now() < deadline) {
    const files = await listDownloadFiles(dir);
    const size = files.reduce((sum, file) => sum + file.bytes, 0) + files.length;
    if (size !== last) {
      last = size;
      lastChange = Date.now();
    } else if (Date.now() - lastChange > stableMs) {
      return files;
    }
    await sleep(300);
  }
  return listDownloadFiles(dir);
}
