/**
 * Firefox PoC 弹窗探针（仅注入 dist-firefox/index.html）。
 *
 * 在真实 Popup 页面里观察卡片数量，并按场景发送与 UI 相同的扩展消息：
 * START_HLS_DOWNLOAD / MERGE_HLS_DOWNLOAD / SAVE_HLS_ORIGINAL_TS / DOWNLOAD_VIDEO。
 * 结果通过 sendBeacon 上报到本地 PoC 服务器，便于 Selenium/脚本读取。
 */
(() => {
  const DEFAULT_SERVER = "http://127.0.0.1:18090";
  let cfg = {};
  try {
    const hashRaw = location.hash.startsWith("#poc=") ? decodeURIComponent(location.hash.slice(5)) : "";
    // 用不带 hash 的 index.html 打开真实 Popup，保证 background 的 fromPopup 判定成立；
    // 配置通过扩展同源的 localStorage 传入。
    const raw = hashRaw || localStorage.getItem("pocPopupConfig") || "";
    cfg = raw ? JSON.parse(raw) : {};
  } catch {
    cfg = {};
  }
  const server = cfg.server || DEFAULT_SERVER;
  const scenario = cfg.scenario || "hls";
  const tabId = Number(cfg.tabId);
  const expectedCards = Number(cfg.expectedCards || 2);
  const deadline = Date.now() + Number(cfg.timeoutMs || 360000);

  const state = {
    stage: "boot",
    cardCount: 0,
    taskId: null,
    task: null,
    downloads: [],
    startedAt: Date.now(),
    errors: [],
  };
  let tickBusy = false;
  let lastReport = 0;
  let ownTabId = null;

  function summarizeTask(task) {
    if (!task) return null;
    return {
      id: task.id,
      status: task.status,
      completed: task.completed,
      total: task.total,
      bytes: task.bytes,
      failed: task.failed,
      retries: task.retries,
      error: task.error,
      merge: task.merge ? { status: task.merge.status, remuxed: task.merge.remuxed, bytes: task.merge.bytes } : null,
      export: task.export ? {
        status: task.export.status,
        filename: task.export.filename,
        actualFilename: task.export.actualFilename,
        chromeDownloadId: task.export.chromeDownloadId,
        bytes: task.export.bytes,
        integrity: task.export.integrity,
        error: task.export.error,
      } : null,
    };
  }

  function report(force) {
    const now = Date.now();
    if (!force && now - lastReport < 800) return;
    lastReport = now;
    const payload = {
      t: now,
      scenario,
      tabId,
      stage: state.stage,
      cardCount: state.cardCount,
      taskId: state.taskId,
      bodyText: (document.body?.innerText || "").slice(0, 2500),
      task: summarizeTask(state.task),
      downloads: state.downloads,
      diag: state.diag || null,
      diagTasks: state.diagTasks || null,
      errors: state.errors,
      elapsedMs: now - state.startedAt,
    };
    try {
      navigator.sendBeacon(`${server}/__poc/popup`, new Blob([JSON.stringify(payload)], { type: "application/json" }));
    } catch {
      void fetch(`${server}/__poc/popup`, { method: "POST", body: JSON.stringify(payload) }).catch(() => {});
    }
  }

  function send(type, extra) {
    return chrome.runtime.sendMessage({ type, ...(extra || {}) });
  }

  async function refreshDownloads() {
    const items = await chrome.downloads.search({}).catch(() => []);
    state.downloads = items.map((item) => ({
      id: item.id,
      filename: item.filename,
      state: item.state,
      bytesReceived: item.bytesReceived,
      totalBytes: item.totalBytes,
      error: item.error,
      exists: item.exists,
      url: String(item.url || "").slice(0, 100),
    })).slice(-10);
  }

  async function findTask() {
    const response = await send("GET_ALL_UNIFIED_TASKS", {});
    const entries = Array.isArray(response?.tasks) ? response.tasks : [];
    const tasks = entries.map((entry) => entry?.task ?? entry);
    state.diagTasks = entries.map((entry) => {
      const task = entry?.task ?? entry;
      return { kind: entry?.kind, id: task?.id, status: task?.status, completed: task?.completed, total: task?.total, bytes: task?.bytes };
    });
    return tasks.find((task) => task?.id === state.taskId) || null;
  }

  async function step() {
    if (tickBusy) return;
    tickBusy = true;
    try {
      state.cardCount = document.querySelectorAll(".video-card").length;
      await refreshDownloads();
      try {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        const media = await send("GET_TAB_MEDIA", { tabId: active?.id });
        state.diag = {
          activeTab: active ? { id: active.id, url: active.url } : null,
          response: media?.response ?? null,
        };
      } catch (error) {
        state.diag = { error: String(error) };
      }

      if (Date.now() > deadline && !["done", "error"].includes(state.stage)) {
        state.errors.push("timeout");
        state.stage = "error";
        report(true);
        return;
      }

      switch (state.stage) {
        case "boot": {
          report(true);
          await new Promise((resolve) => setTimeout(resolve, 600));
          if (Number.isInteger(tabId)) {
            await chrome.tabs.update(tabId, { active: true }).catch((error) => {
              state.errors.push(`activate:${String(error)}`);
            });
          }
          state.stage = "wait-cards";
          report(true);
          break;
        }
        case "wait-cards": {
          report();
          if (state.cardCount >= expectedCards) {
            state.stage = "cards-ready";
            report(true);
            if (scenario === "hls" && cfg.mode === "resume" && cfg.resumeTaskId) {
              state.taskId = cfg.resumeTaskId;
              const result = await send("RESUME_HLS_DOWNLOAD", {
                taskId: state.taskId,
                tabId,
              });
              if (!result?.ok) {
                state.errors.push(`resume:${result?.error || "unknown"}`);
                state.stage = "error";
                report(true);
                break;
              }
              state.stage = "hls-downloading";
              report(true);
            } else if (scenario === "hls") {
              const result = await send("START_HLS_DOWNLOAD", {
                tabId,
                url: cfg.hlsUrl,
                filenameStem: cfg.filenameStem || "poc-hls",
                variantUri: null,
              });
              if (!result?.ok) {
                state.errors.push(`start-hls:${result?.error || "unknown"}`);
                state.stage = "error";
                report(true);
                break;
              }
              state.taskId = result.task?.id || result.taskId || null;
              state.stage = "hls-downloading";
              report(true);
            } else if (scenario === "direct") {
              const result = await send("DOWNLOAD_VIDEO", {
                tabId,
                url: cfg.directUrl,
                filenameStem: cfg.filenameStem || "poc-direct",
                kind: "file",
                format: cfg.format,
              });
              if (!result?.ok) {
                state.errors.push(`start-direct:${result?.error || "unknown"}`);
                state.stage = "error";
                report(true);
                break;
              }
              state.stage = "direct-started";
              report(true);
            } else {
              state.stage = "done";
              report(true);
            }
          }
          break;
        }
        case "hls-downloading": {
          state.task = await findTask();
          report();
          if (state.task?.status === "completed") {
            state.stage = cfg.saveTs ? "ts-requested" : (cfg.mp4 === false ? "done" : "mp4-requested");
            report(true);
          } else if (state.task?.status === "failed" || state.task?.status === "canceled") {
            state.errors.push(`hls-${state.task.status}`);
            state.stage = "error";
            report(true);
          }
          break;
        }
        case "ts-requested": {
          const result = await send("SAVE_HLS_ORIGINAL_TS", {
            taskId: state.taskId,
            tabId,
          });
          if (!result?.ok) {
            state.errors.push(`save-ts:${result?.error || "unknown"}`);
            state.stage = "error";
            report(true);
            break;
          }
          state.stage = "ts-saving";
          report(true);
          break;
        }
        case "ts-saving": {
          state.task = await findTask();
          report();
          const exported = state.task?.export;
          if (exported?.status === "saved" && /\.ts$/i.test(exported.filename || "")) {
            state.stage = cfg.mp4 === false ? "done" : "mp4-requested";
            report(true);
          } else if (exported?.status === "failed") {
            state.errors.push(`ts-export:${exported.error || "unknown"}`);
            state.stage = "error";
            report(true);
          }
          break;
        }
        case "mp4-requested": {
          const result = await send("MERGE_HLS_DOWNLOAD", {
            taskId: state.taskId,
            tabId,
            outputFormat: "mp4",
          });
          if (!result?.ok) {
            state.errors.push(`merge:${result?.error || "unknown"}`);
            state.stage = "error";
            report(true);
            break;
          }
          state.stage = "mp4-merging";
          report(true);
          break;
        }
        case "mp4-merging": {
          state.task = await findTask();
          report();
          const exported = state.task?.export;
          if (exported?.status === "saved" && /\.mp4$/i.test(exported.filename || "")) {
            state.stage = "done";
            report(true);
          } else if (exported?.status === "failed") {
            state.errors.push(`mp4-export:${exported.error || "unknown"}`);
            state.stage = "error";
            report(true);
          }
          break;
        }
        case "direct-started": {
          report();
          const done = state.downloads.find((item) =>
            item.state === "complete" && /\.(mp4|webm|m4v)$/i.test(item.filename || ""));
          if (done) {
            state.stage = "done";
            report(true);
          } else if (state.downloads.some((item) => item.state === "interrupted")) {
            state.errors.push("direct-interrupted");
            state.stage = "error";
            report(true);
          }
          break;
        }
        case "done":
        case "error": {
          report(true);
          if (!state.closed) {
            state.closed = true;
            setTimeout(async () => {
              // 关闭弹窗标签，让后台页在任务结束后可以正常休眠。
              const current = await chrome.tabs.getCurrent().catch(() => null);
              ownTabId = current?.id ?? null;
              const target = ownTabId ?? cfg.popupTabId;
              if (cfg.closePopup !== false && Number.isInteger(target)) {
                await chrome.tabs.remove(target).catch(() => {});
              }
            }, 1500);
          }
          clearInterval(timer);
          break;
        }
      }
    } catch (error) {
      state.errors.push(String(error));
      report(true);
    } finally {
      tickBusy = false;
    }
  }

  report(true);
  const timer = setInterval(() => void step(), 700);
  void step();
  window.addEventListener("pagehide", () => clearInterval(timer));
})();
