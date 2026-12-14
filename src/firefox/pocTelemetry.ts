/**
 * Firefox PoC 遥测与守护（仅 Firefox 构建入口引用，不进入 Chromium 产物）。
 *
 * 负责：
 * - 把后台页启动、心跳、下载事件、能力探测上报到本地 PoC 服务器；
 * - 任务运行期间通过周期性扩展 API 调用维持事件页存活，任务结束后停止；
 * - 为 PoC 验收脚本提供 POC_* 控制消息。
 */
import {
  getSegments,
  listTasks,
} from "../services/hlsStorage";

declare const __POC_SERVER__: string;

const POC_SERVER = typeof __POC_SERVER__ === "string" ? __POC_SERVER__ : "http://127.0.0.1:18090";
const KEEPALIVE_MS = 5_000;
const ACTIVE_SCAN_MS = 2_000;
const MAX_LOGS = 800;

type PocEvent = {
  t: number;
  bootId: string;
  event: string;
  data?: unknown;
};

type PocHooks = {
  setLicense: (tier: "member" | "premium" | null) => Promise<void>;
  mediaDebug: (tabId: number) => Promise<unknown>;
};

const bootId = Math.random().toString(36).slice(2, 10);
const events: PocEvent[] = [];
let hooks: PocHooks | null = null;
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
let keepaliveTicks = 0;
let lastTaskActive = false;
let capabilities: Record<string, unknown> = {};
let taskScanBusy = false;

function post(path: string, payload: unknown): void {
  const body = JSON.stringify(payload);
  try {
    // sendBeacon 在后台页卸载时仍尽量送达；失败再退回 fetch。
    if (navigator.sendBeacon?.(`${POC_SERVER}${path}`, new Blob([body], { type: "application/json" }))) {
      return;
    }
  } catch {
    // 退回 fetch
  }
  void fetch(`${POC_SERVER}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    keepalive: true,
  }).catch(() => {});
}

export function pocLog(event: string, data?: unknown): void {
  const entry: PocEvent = { t: Date.now(), bootId, event, data };
  events.push(entry);
  if (events.length > MAX_LOGS) events.splice(0, events.length - MAX_LOGS);
  post("/__poc/log", entry);
}

export function pocError(event: string, error: unknown): void {
  pocLog(event, { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
}

function isActiveStatus(status: unknown): boolean {
  return status === "queued" || status === "downloading" || status === "merging" ||
    status === "saving" || status === "starting" || status === "observing" ||
    status === "recording" || status === "paused";
}

function startKeepalive(reason: string): void {
  if (keepaliveTimer) return;
  keepaliveTicks = 0;
  pocLog("keepalive-start", { reason });
  keepaliveTimer = setInterval(() => {
    // Firefox 事件页在 30s 无活动后休眠；扩展 API 调用会重置空闲计时。
    void chrome.runtime.getPlatformInfo()
      .then(() => {
        keepaliveTicks += 1;
        pocLog("keepalive", { tick: keepaliveTicks });
      })
      .catch((error) => pocError("keepalive-error", error));
  }, KEEPALIVE_MS);
}

function stopKeepalive(reason: string): void {
  if (!keepaliveTimer) return;
  clearInterval(keepaliveTimer);
  keepaliveTimer = null;
  pocLog("keepalive-stop", { reason, ticks: keepaliveTicks });
}

async function scanActiveTasks(): Promise<void> {
  if (taskScanBusy) return;
  taskScanBusy = true;
  try {
    const tasks = await listTasks();
    const active = tasks.some((task) => isActiveStatus((task as { status?: string }).status));
    if (active && !lastTaskActive) {
      lastTaskActive = true;
      startKeepalive("active-task");
    } else if (!active && lastTaskActive) {
      lastTaskActive = false;
      stopKeepalive("task-finished");
    }
  } catch (error) {
    pocError("task-scan-error", error);
  } finally {
    taskScanBusy = false;
  }
}

async function probeCapabilities(): Promise<void> {
  const caps: Record<string, unknown> = {
    offscreen: typeof chrome.offscreen,
    getContexts: typeof chrome.runtime.getContexts,
    storageSession: typeof chrome.storage?.session,
    declarativeNetRequest: typeof chrome.declarativeNetRequest,
    webRequest: typeof chrome.webRequest,
    permissions: typeof chrome.permissions,
  };

  try {
    await chrome.storage.session.set({ __pocProbe: 1 });
    caps.storageSessionReadWrite = (await chrome.storage.session.get("__pocProbe")).__pocProbe === 1;
  } catch (error) {
    caps.storageSessionReadWrite = false;
    caps.storageSessionError = String(error);
  }

  if (chrome.declarativeNetRequest?.updateDynamicRules) {
    try {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [990001],
        addRules: [{
          id: 990001,
          priority: 1,
          action: {
            type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType,
            requestHeaders: [{ header: "x-poc-dnr", operation: "set" as chrome.declarativeNetRequest.HeaderOperation, value: "1" }],
          },
          condition: { urlFilter: "*", resourceTypes: ["xmlhttprequest" as chrome.declarativeNetRequest.ResourceType] },
        }],
      });
      caps.dnrModifyHeadersRule = true;
      const echo = await fetch(`${POC_SERVER}/__echo`, { headers: { "x-poc-fetch": "1" } }).then((r) => r.json());
      caps.dnrHeaderApplied = (echo as { headers?: Record<string, string> }).headers?.["x-poc-dnr"] === "1";
    } catch (error) {
      caps.dnrModifyHeadersRule = false;
      caps.dnrError = String(error);
    }
  }

  try {
    caps.hostPermissionGranted = await chrome.permissions.contains({ origins: ["http://127.0.0.1/*"] });
    caps.allPermissions = await chrome.permissions.getAll();
  } catch (error) {
    caps.permissionsError = String(error);
  }

  capabilities = caps;
  pocLog("capabilities", caps);
}

function taskSummary() {
  return listTasks().then(async (tasks) => Promise.all(tasks.map(async (task) => {
    let segmentCount = 0;
    let segmentIndexes: (string | number)[] = [];
    try {
      const segments = await getSegments(task.taskId);
      segmentCount = segments.length;
      segmentIndexes = segments.map((segment) => segment.index).slice(0, 200);
    } catch {
      segmentCount = -1;
    }
    const raw = task as unknown as Record<string, unknown>;
    return {
      taskId: task.taskId,
      status: raw.status,
      total: raw.total,
      completed: raw.completed,
      bytes: raw.bytes,
      updatedAt: raw.updatedAt,
      startedAt: raw.startedAt,
      outputFormat: raw.outputFormat,
      merge: raw.merge,
      export: raw.export,
      segmentCount,
      segmentIndexes,
    };
  }))).catch(() => []);
}

function installMessageHandler(): void {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (typeof message?.type !== "string" || !message.type.startsWith("POC_")) return false;

    void (async () => {
      switch (message.type) {
        case "POC_STATE": {
          const downloads = await chrome.downloads.search({}).catch(() => []);
          const tasks = await taskSummary();
          return {
            ok: true,
            bootId,
            tabId: sender.tab?.id ?? null,
            sender: {
              tabId: sender.tab?.id ?? null,
              frameId: sender.frameId,
              url: sender.url,
              origin: sender.origin,
              documentId: sender.documentId ?? null,
              documentLifecycle: sender.documentLifecycle ?? null,
            },
            now: Date.now(),
            keepalive: keepaliveTimer !== null,
            keepaliveTicks,
            capabilities,
            tasks,
            downloads: downloads.slice(-50).map((item) => ({
              id: item.id,
              url: item.url?.slice(0, 80),
              filename: item.filename,
              state: item.state,
              bytesReceived: item.bytesReceived,
              totalBytes: item.totalBytes,
              error: item.error,
              exists: item.exists,
            })),
            events: events.slice(-400),
          };
        }
        case "POC_SET_LICENSE": {
          await hooks?.setLicense(message.tier === "premium" ? "premium" : "member");
          pocLog("license-seeded", { tier: message.tier });
          return { ok: true, tier: message.tier };
        }
        case "POC_MEDIA_DEBUG": {
          const tabId = sender.tab?.id;
          if (!Number.isInteger(tabId)) return { ok: false, error: "no-tab" };
          return { ok: true, debug: await hooks?.mediaDebug(tabId as number) };
        }
        case "POC_QUERY_CONTENT": {
          const tabId = sender.tab?.id;
          if (!Number.isInteger(tabId)) return { ok: false, error: "no-tab" };
          const response = await chrome.tabs.sendMessage(tabId as number, { type: "QUERY_VIDEOS" }).catch((error) => ({ error: String(error) }));
          return { ok: true, response };
        }
        case "POC_FIND_TAB": {
          const tabs = await chrome.tabs.query({});
          const wanted = typeof message.url === "string" ? message.url : "";
          const tab = tabs.find((item) => (item.url || "").startsWith(wanted));
          return { ok: Boolean(tab), tabId: tab?.id ?? null };
        }
        case "POC_HASH_TASK": {
          const taskId = typeof message.taskId === "string" ? message.taskId : "";
          const segments = await getSegments(taskId);
          const parts: Uint8Array[] = [];
          let total = 0;
          let nextIndex = 0;
          for (const segment of segments) {
            const buffer = new Uint8Array(await segment.blob.arrayBuffer());
            parts.push(buffer);
            total += buffer.byteLength;
            nextIndex += 1;
          }
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const part of parts) {
            merged.set(part, offset);
            offset += part.byteLength;
          }
          const digest = await crypto.subtle.digest("SHA-256", merged);
          return {
            ok: true,
            taskId,
            count: segments.length,
            bytes: total,
            hash: [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
            types: [...new Set(segments.map((segment) => segment.type))],
            indexes: segments.map((segment) => segment.index).slice(0, 100),
            nextIndex,
          };
        }
        case "POC_SET_POPUP_CONFIG": {
          localStorage.setItem("pocPopupConfig", JSON.stringify(message.config ?? {}));
          return { ok: true };
        }
        case "POC_OPEN_POPUP": {
          const tab = await chrome.tabs.create({
            url: chrome.runtime.getURL("index.html") + (typeof message.hash === "string" ? message.hash : ""),
            active: true,
          });
          pocLog("popup-open", { tabId: tab.id, hash: message.hash });
          return { ok: true, tabId: tab.id };
        }
        case "POC_ACTIVATE_TAB": {
          await chrome.tabs.update(Number(message.tabId), { active: true });
          return { ok: true };
        }
        case "POC_CLOSE_TAB": {
          await chrome.tabs.remove(Number(message.tabId));
          return { ok: true };
        }
        case "POC_RESET_LOGS": {
          events.length = 0;
          pocLog("logs-reset");
          return { ok: true };
        }
        default:
          return { ok: false, error: `未知 POC 消息：${message.type}` };
      }
    })().then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  });
}

function installDownloadTracking(): void {
  chrome.downloads.onCreated.addListener((item) => {
    pocLog("download-created", {
      id: item.id,
      filename: item.filename,
      url: item.url?.slice(0, 120),
      state: item.state,
    });
  });
  chrome.downloads.onChanged.addListener((delta) => {
    if (delta.state) {
      const extended = delta as chrome.downloads.DownloadDelta & {
        bytesReceived?: { current?: number };
        totalBytes?: { current?: number };
      };
      pocLog("download-state", {
        id: delta.id,
        state: delta.state.current,
        bytesReceived: extended.bytesReceived?.current,
        totalBytes: extended.totalBytes?.current,
        error: delta.error?.current,
      });
    }
  });
}

export function installPocTelemetry(pocHooks: PocHooks): void {
  hooks = pocHooks;
  // PoC 期间把后台 console 转发到本地服务器，便于定位 Firefox 差异。
  const originalWarn = console.warn.bind(console);
  const originalError = console.error.bind(console);
  console.warn = (...args: unknown[]) => {
    originalWarn(...args);
    pocLog("console-warn", args.map((arg) => String(arg)).join(" "));
  };
  console.error = (...args: unknown[]) => {
    originalError(...args);
    pocLog("console-error", args.map((arg) => String(arg)).join(" "));
  };
  pocLog("background-boot", {
    url: location.href,
    userAgent: navigator.userAgent,
  });

  self.addEventListener("error", (event) => {
    pocError("window-error", event.message);
  });
  self.addEventListener("unhandledrejection", (event) => {
    pocError("unhandled-rejection", event.reason);
  });

  installMessageHandler();
  installDownloadTracking();
  void probeCapabilities();
  void scanActiveTasks();
  setInterval(() => void scanActiveTasks(), ACTIVE_SCAN_MS);

  // 页面卸载（休眠/重启）时留下最后一条证据。
  self.addEventListener("pagehide", () => pocLog("pagehide", { keepalive: keepaliveTimer !== null }));
}
