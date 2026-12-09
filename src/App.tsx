import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { VideoList } from "./components/VideoList";
import {
  DashDownloadStatus,
  DirectDownloadStatus,
  HlsDownloadStatus,
  LiveRecordingStatus,
  PendingTsExportCancels,
  StreamOriginalTs,
  canStreamOriginalTs,
  type DirectDownloadAction,
} from "./components/VideoCard";
import {
  acceptUnifiedTasks,
  filterTaskManagementTasks,
  type TaskManagementFilter,
  unifiedTaskBindingKey,
  unifiedTaskKindLabel,
  unifiedTaskListKey,
  upsertUnifiedTask,
  wrapDashTask,
  wrapDirectTask,
  wrapHlsTask,
  wrapLiveTask,
} from "./services/taskListView";

import {
  type DetectedVideo,
  type VideoQueryResponse,
  type VideoSizeResponse,
  type TabVideosUpdatedMessage,
} from "./types/video";

import type {
  HlsFetchResult,
  TabHlsUpdatedMessage,
} from "./types/hls";

import type {
  DashDownloadAction,
  DashDownloadTask,
  DashDownloadUpdatedMessage,
  DashFetchResult,
} from "./types/dash";

import type {
  CancelTsExportMessage,
  HlsDownloadAction,
  HlsDownloadTask,
  HlsDownloadUpdatedMessage,
  HlsOutputFormat,
} from "./types/download";

import type {
  LiveRecordingAction,
  LiveRecordingTask,
  LiveRecordingUpdatedMessage,
} from "./types/live";

import {
  unifiedTaskId,
  type DirectDownloadTask,
  type DownloadEngineKind,
  type UnifiedDownloadTask,
} from "./types/task";
import { canBulkClearUnifiedTask, removeTaskById } from "./services/taskHistory";
import { normalizeTsExportBudget, TS_EXPORT_BUDGET_KEY, TS_EXPORT_MAX_MIB } from "./services/tsTransmux";
import { LIVE_VOLUME_SETTINGS_KEY, normalizeLiveVolumeSettings } from "./services/liveVolumes";

const TS_BUDGET_FIELDS = [
  ["segment", "单个 TS 分片"], ["input", "累计 TS 输入"], ["output", "累计 MP4 输出"],
] as const;

function TsExportSettings() {
  const [budget, setBudget] = useState<ReturnType<typeof normalizeTsExportBudget> | null>(null);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void chrome.storage.local.get(TS_EXPORT_BUDGET_KEY).then(
      (saved) => setBudget(normalizeTsExportBudget(saved[TS_EXPORT_BUDGET_KEY])),
      () => setMessage("无法读取转封装设置。")
    );
  }, []);

  return (
    <details>
      <summary>高级：TS 转封装预算</summary>
      <p>单位 MiB，仅在下一次转封装时生效，不是内存占用上限。</p>
      {budget && <form onSubmit={async (event) => {
        event.preventDefault();
        if (saving) return;
        const form = new FormData(event.currentTarget);
        const value = Object.fromEntries(TS_BUDGET_FIELDS.map(([key]) => [key, Number(form.get(key))]));
        setSaving(true);
        setMessage("");
        try {
          await chrome.storage.local.set({ [TS_EXPORT_BUDGET_KEY]: normalizeTsExportBudget(value) });
          setMessage("已保存转封装预算。");
        } catch {
          setMessage("无法保存转封装预算。");
        } finally {
          setSaving(false);
        }
      }}>
        {TS_BUDGET_FIELDS.map(([key, label]) => <div key={key}><label>{label}{" "}
          <input name={key} type="number" defaultValue={budget[key]} min={1} max={TS_EXPORT_MAX_MIB[key]} step={1} required />
        </label></div>)}
        <button type="submit" disabled={saving}>保存预算</button>
      </form>}
      {message && <p role="status">{message}</p>}
    </details>
  );
}

function LiveVolumeSettings() {
  const [settings, setSettings] = useState<ReturnType<typeof normalizeLiveVolumeSettings> | null>(null);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void chrome.storage.local.get(LIVE_VOLUME_SETTINGS_KEY).then(
      (saved) => setSettings(normalizeLiveVolumeSettings(saved[LIVE_VOLUME_SETTINGS_KEY])),
      () => setMessage("无法读取直播分卷设置。")
    );
  }, []);

  return (
    <details data-live-volume-settings>
      <summary>高级：直播自动分卷</summary>
      <p>默认关闭，沿用单文件录制。勾选启用并保存后，从下一次录制生效。</p>
      <p>仅支持无独立音轨的 HLS TS／fMP4 直播（同一轨可含音视频）；有独立音轨的直播仍走原有单文件流程。达到任一阈值后，在分片边界封卷并自动保存原格式。</p>
      {settings && <form onSubmit={async (event) => {
        event.preventDefault();
        if (saving) return;
        const form = new FormData(event.currentTarget);
        const value = {
          enabled: form.get("enabled") === "on",
          maxBytesMiB: Number(form.get("maxBytesMiB")),
          maxDurationMin: Number(form.get("maxDurationMin")),
        };
        setSaving(true);
        setMessage("");
        try {
          await chrome.storage.local.set({ [LIVE_VOLUME_SETTINGS_KEY]: normalizeLiveVolumeSettings(value) });
          setMessage("已保存直播分卷设置。");
        } catch {
          setMessage("无法保存直播分卷设置。");
        } finally {
          setSaving(false);
        }
      }}>
        <div><label><input name="enabled" type="checkbox" defaultChecked={settings.enabled} /> 启用直播自动分卷</label></div>
        <div><label>单卷字节上限（MiB）{" "}
          <input name="maxBytesMiB" type="number" defaultValue={settings.maxBytesMiB} min={64} max={8192} step={1} required />
        </label></div>
        <div><label>单卷时长上限（分钟）{" "}
          <input name="maxDurationMin" type="number" defaultValue={settings.maxDurationMin} min={1} max={180} step={1} required />
        </label></div>
        <button type="submit" disabled={saving}>保存分卷设置</button>
      </form>}
      {message && <p role="status">{message}</p>}
    </details>
  );
}

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.4.1";
const APP_GIT_SHA = typeof __APP_GIT_SHA__ === "string" ? __APP_GIT_SHA__ : "";
const APP_BUILD_LABEL = APP_GIT_SHA ? `${APP_VERSION} · ${APP_GIT_SHA}` : APP_VERSION;

const TASK_FILTER_LABELS: Record<TaskManagementFilter, string> = {
  all: "全部",
  "in-progress": "进行中",
  "pending-save": "待保存／确认",
  completed: "已完成",
  failed: "失败／取消",
};

type BulkClearTarget = { kind: DownloadEngineKind; taskId: string };
type BulkClearResult =
  | { ok: true; cleared: number; skipped: number; failed: number }
  | { ok: false; error?: string };

const KIND_ORDER: Record<DetectedVideo["kind"], number> = {
  file: 0,
  unknown: 1,
  hls: 2,
  dash: 3,
  mse: 4,
};

export default function App() {
  const [videos, setVideos] = useState<DetectedVideo[]>([]);
  const [pageUrl, setPageUrl] = useState("");
  const editPage = useRef<{ tabId: number; pageUrl: string; documentId?: string } | null>(null);
  const [filenameDrafts, setFilenameDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const mediaRefresh = useRef(0);
  const mediaUpdate = useRef(0);
  const [status, setStatus] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] =
    useState<string | null>(null);

  const [currentTabId, setCurrentTabId] =
    useState<number | null>(null);

  const [networkTabId, setNetworkTabId] = useState<number | null>(null);
  const [networkBusy, setNetworkBusy] = useState(false);
  const [networkError, setNetworkError] = useState<string | null>(null);

  const toggleNetwork = async () => {
    if (currentTabId === null || networkBusy) return;
    const tabId = currentTabId;
    const enabled = networkTabId !== tabId;
    setNetworkBusy(true);
    setNetworkError(null);
    try {
      // 必须在点击回调里直接发起请求，不能先 await 其它 API。
      if (enabled && !await chrome.permissions.request({ permissions: ["webRequest"] })) {
        setNetworkError("未授予网络识别权限，常规检测不受影响。");
        return;
      }
      const result = await chrome.runtime.sendMessage({
        type: "SET_TAB_NETWORK_MEDIA", tabId, enabled,
      }) as { ok: boolean; error?: string };
      if (!result?.ok) setNetworkError(result?.error ?? "无法切换网络识别。");
    } catch {
      setNetworkError("无法切换网络识别，请重试。");
    } finally {
      setNetworkBusy(false);
    }
  };

  useEffect(() => {
    let changed = false;
    const listener = (message: { type?: string; tabId?: number | null }) => {
      if (message?.type !== "NETWORK_MEDIA_TARGET_CHANGED") return;
      changed = true;
      setNetworkTabId(message.tabId ?? null);
    };
    chrome.runtime.onMessage.addListener(listener);
    void chrome.runtime.sendMessage({ type: "GET_NETWORK_MEDIA_TARGET" })
      .then((result: { tabId: number | null } | undefined) => {
        if (!changed) setNetworkTabId(result?.tabId ?? null);
      }).catch(() => {});
    return () => {
      changed = true;
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, []);

  // 按 M3U8 URL 保存解析结果
  const [hlsResults, setHlsResults] = useState<
    Map<string, HlsFetchResult>
  >(() => new Map());

  // 按 MPD URL 保存解析结果
  const [dashResults, setDashResults] = useState<
    Map<string, DashFetchResult>
  >(() => new Map());

  // DASH 轨道选择：Key 为 `${视频URL}|${video|audio}`，值为 Representation@id
  const [selectedRepresentations, setSelectedRepresentations] =
    useState<Map<string, string>>(() => new Map());

  // DASH 分片下载任务（Key 为 MPD 地址）
  const [dashTasks, setDashTasks] = useState<
    Map<string, DashDownloadTask>
  >(() => new Map());

  // 防止同一 MPD 重复请求
  const dashRequested = useRef(new Set<string>());

  // 每张卡片当前选中的 Variant URI（Key 为卡片/M3U8 的 URL）
  const [selectedVariants, setSelectedVariants] = useState<
    Map<string, string>
  >(() => new Map());

  // HLS 分片下载任务（Key 为卡片/M3U8 的 URL）
  const [downloadTasks, setDownloadTasks] = useState<
    Map<string, HlsDownloadTask>
  >(() => new Map());

  // HLS 直播录制任务（Key 为卡片/M3U8 的 URL）
  const [liveTasks, setLiveTasks] = useState<
    Map<string, LiveRecordingTask>
  >(() => new Map());

  // 全部下载任务（不依赖当前 tabId）
  //
  // 浏览器重启后标签页 ID 会变化，仅按 tabId 查询会丢失历史任务；这里保存
  // 全局任务列表，与「当前页面检测结果」完全分离，避免两者混淆。
  const [globalTasks, setGlobalTasks] = useState<
    UnifiedDownloadTask[]
  >([]);

  const [taskFilter, setTaskFilter] = useState<TaskManagementFilter>("all");
  const [bulkClearConfirmation, setBulkClearConfirmation] = useState<{
    filter: TaskManagementFilter;
    tasks: BulkClearTarget[];
  } | null>(null);
  const [isBulkClearing, setIsBulkClearing] = useState(false);
  const [bulkClearMessage, setBulkClearMessage] = useState<string | null>(null);
  const globalTaskRequest = useRef(0);
  const pendingTsCancelsRef = useRef(new Map<string, string>());
  const [pendingTsCancels, setPendingTsCancels] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [tsCancelError, setTsCancelError] = useState<string | null>(null);
  const pendingStreamRequests = useRef(new Set<string>());
  const [pendingStreams, setPendingStreams] = useState<ReadonlySet<string>>(() => new Set());

  const clearPendingTsCancel = useCallback((key: string, attemptId: string) => {
    if (pendingTsCancelsRef.current.get(key) !== attemptId) return false;
    pendingTsCancelsRef.current.delete(key);
    setPendingTsCancels(new Map(pendingTsCancelsRef.current));
    return true;
  }, []);

  const syncPendingTsCancel = useCallback((engine: CancelTsExportMessage["engine"], task: HlsDownloadTask | LiveRecordingTask) => {
    const key = `${engine}:${task.id}`;
    const pendingId = pendingTsCancelsRef.current.get(key);
    if (pendingId !== undefined && task.tsExportAttempt?.id !== pendingId) clearPendingTsCancel(key, pendingId);
  }, [clearPendingTsCancel]);

  // 防止重复查询同一资源的文件大小
  const sizeRequested = useRef(new Set<string>());

  const updateEditPage = useCallback((tabId: number, pageUrl: string, documentId?: string) => {
    const previous = editPage.current;
    if (previous?.tabId === tabId && previous.pageUrl === pageUrl && previous.documentId === documentId) {
      return;
    }
    editPage.current = { tabId, pageUrl, documentId };
    setFilenameDrafts(new Map());
  }, []);

  const changeFilenameDraft = useCallback((url: string, draft: string | null) => {
    setFilenameDrafts((old) => {
      const next = new Map(old);
      if (draft === null) next.delete(url);
      else next.set(url, draft);
      return next;
    });
  }, []);

  const applyResponse = useCallback(
    (tabId: number, response: VideoQueryResponse) => {
      const list = [...response.videos].sort(
        (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
      );
      const url = response.pageUrl || editPage.current?.pageUrl || "";
      updateEditPage(tabId, url, response.documentId);
      setVideos(list);
      setPageUrl(url);
      setStatus(null);
    },
    [updateEditPage]
  );

  // 合并后台返回的 HLS 缓存
  const applyHlsResults = useCallback(
    (results: HlsFetchResult[]) => {
      setHlsResults((old) => {
        const next = new Map(old);
        for (const result of results) {
          next.set(result.url, result);
        }
        return next;
      });
    },
    []
  );

  // 合并单条 HLS 更新
  const applyHlsResult = useCallback(
    (result: HlsFetchResult) => {
      setHlsResults((old) => {
        const next = new Map(old);
        next.set(result.url, result);
        return next;
      });
    },
    []
  );

  // 合并单条 DASH 解析结果
  const applyDashResult = useCallback(
    (result: DashFetchResult) => {
      setDashResults((old) => {
        const next = new Map(old);
        next.set(result.url, result);
        return next;
      });
    },
    []
  );

  // 合并后台返回的 DASH 缓存
  const applyDashResults = useCallback(
    (results: DashFetchResult[]) => {
      setDashResults((old) => {
        const next = new Map(old);
        for (const result of results) {
          next.set(result.url, result);
        }
        return next;
      });
    },
    []
  );

  // 合并 DASH 任务快照（Key 为 MPD 地址）
  const applyDashTasks = useCallback(
    (tasks: DashDownloadTask[]) => {
      const next = new Map<string, DashDownloadTask>();

      for (const task of tasks) {
        next.set(task.sourceUrl, task);
      }

      setDashTasks(next);
    },
    []
  );

  // 单条 DASH 任务更新
  const upsertDashTask = useCallback(
    (task: DashDownloadTask) => {
      setDashTasks((old) => {
        const next = new Map(old);
        next.set(task.sourceUrl, task);
        return next;
      });
    },
    []
  );

  // 选择 DASH 轨道：id 为 null 表示恢复自动（最高码率）
  const selectRepresentation = useCallback(
    (
      videoUrl: string,
      kind: "video" | "audio",
      id: string | null
    ) => {
      setSelectedRepresentations((old) => {
        const next = new Map(old);
        const key = `${videoUrl}|${kind}`;

        if (id === null) {
          next.delete(key);
        } else {
          next.set(key, id);
        }

        return next;
      });
    },
    []
  );

  // 用后台的任务快照重建下载任务表
  const applyTasks = useCallback(
    (tasks: HlsDownloadTask[]) => {
      const next = new Map<string, HlsDownloadTask>();

      for (const task of tasks) {
        next.set(task.sourceUrl, task);
      }

      setDownloadTasks(next);
    },
    []
  );

  const applyLiveTasks = useCallback(
    (tasks: LiveRecordingTask[]) => {
      const next = new Map<string, LiveRecordingTask>();

      for (const task of tasks) {
        next.set(task.sourceUrl, task);
      }

      setLiveTasks(next);
    },
    []
  );

  const upsertLiveTask = useCallback(
    (task: LiveRecordingTask) => {
      setLiveTasks((old) => {
        const next = new Map(old);
        next.set(task.sourceUrl, task);
        return next;
      });
    },
    []
  );

  // 合并一条全局统一任务快照（按 kind + id 覆盖，保持 updatedAt 降序）
  const upsertGlobalTask = useCallback(
    (item: UnifiedDownloadTask) => {
      setGlobalTasks((old) => upsertUnifiedTask(old, item));
    },
    []
  );

  // 拉取全部下载任务（与当前标签页无关）：HLS + Live + DASH + Direct
  const refreshGlobalTasks = useCallback(async () => {
    const request = ++globalTaskRequest.current;
    try {
      const res = (await chrome.runtime.sendMessage({
        type: "GET_ALL_UNIFIED_TASKS",
      })) as { tasks?: UnifiedDownloadTask[] };

      const accepted = acceptUnifiedTasks(res?.tasks);
      if (accepted && request === globalTaskRequest.current) {
        for (const item of accepted) {
          if (item.kind === "hls") syncPendingTsCancel("hls", item.task);
          if (item.kind === "hls-live") syncPendingTsCancel("live", item.task);
        }
        setGlobalTasks(accepted);
      }
    } catch {
      // 拉取失败时保留已有列表，避免界面闪烁
    }
  }, [syncPendingTsCancel]);

  // 请求某个 M3U8（例如 Variant 对应的子播放列表）
  const requestPlaylist = useCallback(
    async (url: string) => {
      if (currentTabId === null) return;

      try {
        const res = (await chrome.runtime.sendMessage({
          type: "GET_HLS_PLAYLIST",
          tabId: currentTabId,
          url,
        })) as { result?: HlsFetchResult };

        if (res?.result) {
          applyHlsResult(res.result);
        }
      } catch (err) {
        // 消息通道异常时也落一条失败结果，避免一直停留在加载中
        applyHlsResult({
          ok: false,
          url,
          error: String(err),
          fetchedAt: Date.now(),
        });
      }
    },
    [currentTabId, applyHlsResult]
  );

  // 选择清晰度：uri 为 null 表示恢复自动选择
  const selectVariant = useCallback(
    (videoUrl: string, uri: string | null) => {
      setSelectedVariants((old) => {
        const next = new Map(old);

        if (uri === null) {
          next.delete(videoUrl);
        } else {
          next.set(videoUrl, uri);
        }

        return next;
      });
    },
    []
  );

  const refresh = useCallback(async () => {
    const request = ++mediaRefresh.current;
    let update = mediaUpdate.current;
    setStatus(null);

    // 全局任务列表与当前标签页无关，始终刷新
    void refreshGlobalTasks();

    try {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });

      if (request !== mediaRefresh.current) return;
      if (!tab?.id) {
        setStatus("找不到当前标签页");
        return;
      }

      const previous = editPage.current;
      const url = tab.url || (previous?.tabId === tab.id ? previous.pageUrl : "");
      if (previous?.tabId !== tab.id || previous.pageUrl !== url) {
        updateEditPage(tab.id, url);
        setVideos([]);
      }

      // 标签页切换时清理旧数据
      if (previous?.tabId !== tab.id) {
        sizeRequested.current.clear();
        dashRequested.current.clear();
        setHlsResults(new Map());
        setDashResults(new Map());
        setSelectedVariants(new Map());
        setSelectedRepresentations(new Map());
        setDownloadTasks(new Map());
        setCurrentTabId(tab.id);
      }

      setPageUrl(url);

      update = mediaUpdate.current;
      const { response } = await chrome.runtime.sendMessage({
        type: "GET_TAB_MEDIA",
        tabId: tab.id,
      }) as { response: VideoQueryResponse | null };

      if (request !== mediaRefresh.current) return;
      if (response?.type === "VIDEOS_FOUND") {
        // 查询期间若已收到实时推送，不用较早的快照覆盖页面身份。
        if (update === mediaUpdate.current) applyResponse(tab.id, response);

        // 获取当前 Tab 已缓存的 HLS 解析结果
        const hlsResponse = await chrome.runtime.sendMessage({
          type: "GET_TAB_HLS_INFO",
          tabId: tab.id,
        }) as {
          results?: HlsFetchResult[];
        };

        if (Array.isArray(hlsResponse?.results)) {
          applyHlsResults(hlsResponse.results);
        }

        // 获取当前 Tab 已缓存的 DASH 解析结果
        const dashResponse = await chrome.runtime.sendMessage({
          type: "GET_TAB_DASH_INFO",
          tabId: tab.id,
        }) as {
          results?: DashFetchResult[];
        };

        if (Array.isArray(dashResponse?.results)) {
          applyDashResults(dashResponse.results);
        }

        // 恢复当前 Tab 的 DASH 下载任务（任务只活在 Offscreen 内存）
        const dashTaskResponse = await chrome.runtime.sendMessage({
          type: "GET_DASH_DOWNLOAD_TASKS",
        }) as {
          tasks?: DashDownloadTask[];
        };

        if (Array.isArray(dashTaskResponse?.tasks)) {
          applyDashTasks(dashTaskResponse.tasks);
        }

        // 恢复当前 Tab 的下载任务进度
        const taskResponse = await chrome.runtime.sendMessage({
          type: "GET_DOWNLOAD_TASKS",
          tabId: tab.id,
        }) as {
          tasks?: HlsDownloadTask[];
        };

        if (Array.isArray(taskResponse?.tasks)) {
          applyTasks(taskResponse.tasks);
        }

        // 恢复当前 Tab 的直播录制任务
        const liveResponse = await chrome.runtime.sendMessage({
          type: "GET_LIVE_RECORDINGS",
          tabId: tab.id,
        }) as {
          tasks?: LiveRecordingTask[];
        };

        if (Array.isArray(liveResponse?.tasks)) {
          applyLiveTasks(liveResponse.tasks);
        }
      } else if (update === mediaUpdate.current) {
        setVideos([]);
        setStatus("当前页面暂不支持检测，请确认页面已加载完成。");
      }
    } catch {
      if (request !== mediaRefresh.current || update !== mediaUpdate.current) return;
      setVideos([]);
      setStatus("当前页面暂不支持检测，请确认页面已加载完成。");
    }
  }, [
    applyResponse,
    updateEditPage,
    applyHlsResults,
    applyDashResults,
    applyDashTasks,
    applyTasks,
    applyLiveTasks,
    refreshGlobalTasks,
  ]);

  // 初始化
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 监听后台实时推送
  useEffect(() => {
    const listener = (
      message: TabVideosUpdatedMessage
    ) => {
      if (message?.type !== "TAB_VIDEOS_UPDATED") {
        return;
      }

      if (message.tabId !== editPage.current?.tabId) {
        return;
      }

      mediaUpdate.current++;
      applyResponse(message.tabId, message.response);
    };

    chrome.runtime.onMessage.addListener(listener);

    return () => {
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, [applyResponse]);

  // 监听 Background 推送的 HLS 解析结果
  useEffect(() => {
    const listener = (
      message: TabHlsUpdatedMessage
    ) => {
      if (message?.type !== "TAB_HLS_UPDATED") {
        return;
      }

      // 只接收当前 Tab 的数据
      if (message.tabId !== currentTabId) {
        return;
      }

      applyHlsResult(message.result);
    };

    chrome.runtime.onMessage.addListener(listener);

    return () => {
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, [currentTabId, applyHlsResult]);

  // 对页面上识别出的 MPD 逐个请求解析（每个 URL 只请求一次）
  useEffect(() => {
    if (currentTabId === null) return;

    for (const video of videos) {
      if (video.kind !== "dash") continue;
      if (dashResults.has(video.url)) continue;
      if (dashRequested.current.has(video.url)) continue;

      dashRequested.current.add(video.url);

      void chrome.runtime
        .sendMessage({
          type: "GET_DASH_MANIFEST",
          tabId: currentTabId,
          url: video.url,
        })
        .then((res: { result?: DashFetchResult } | undefined) => {
          if (res?.result) {
            applyDashResult(res.result);
          }
        })
        .catch((err) => {
          // 消息通道异常时落一条失败结果，避免一直停留在加载中
          applyDashResult({
            ok: false,
            url: video.url,
            error: String(err),
            fetchedAt: Date.now(),
          });
        });
    }
  }, [videos, currentTabId, dashResults, applyDashResult]);

  // 监听 DASH 分片下载进度
  useEffect(() => {
    const listener = (message: DashDownloadUpdatedMessage) => {
      if (message?.type !== "DASH_DOWNLOAD_UPDATED") {
        return;
      }

      upsertDashTask(message.task);
      upsertGlobalTask(wrapDashTask(message.task));
    };

    chrome.runtime.onMessage.addListener(listener);

    return () => {
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, [upsertDashTask, upsertGlobalTask]);

  // 监听 HLS 分片下载任务进度
  useEffect(() => {
    const listener = (
      message: HlsDownloadUpdatedMessage
    ) => {
      if (message?.type !== "HLS_DOWNLOAD_UPDATED") {
        return;
      }

      const task = message.task;

      // 全局任务列表与 Tab 无关，任何任务的更新都要反映到列表
      syncPendingTsCancel("hls", task);
      upsertGlobalTask(wrapHlsTask(task));

      // 当前页面卡片只关心当前 Tab 的任务
      if (task.tabId !== currentTabId) {
        return;
      }

      setDownloadTasks((old) => {
        const next = new Map(old);
        next.set(task.sourceUrl, task);
        return next;
      });
    };

    chrome.runtime.onMessage.addListener(listener);

    return () => {
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, [currentTabId, syncPendingTsCancel, upsertGlobalTask]);

  // 监听 HLS 直播录制进度
  useEffect(() => {
    const listener = (
      message: LiveRecordingUpdatedMessage
    ) => {
      if (message?.type !== "LIVE_RECORDING_UPDATED") {
        return;
      }

      // 不按 tabId 过滤：重启后标签页 ID 变了，但录制任务要继续显示
      syncPendingTsCancel("live", message.task);
      upsertLiveTask(message.task);
      upsertGlobalTask(wrapLiveTask(message.task));
    };

    chrome.runtime.onMessage.addListener(listener);

    return () => {
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, [syncPendingTsCancel, upsertLiveTask, upsertGlobalTask]);

  useEffect(() => {
    const listener = (message: {
      type?: string;
      task?: DirectDownloadTask;
    }) => {
      if (message.type !== "DIRECT_DOWNLOAD_UPDATED" || !message.task) {
        return;
      }
      upsertGlobalTask(wrapDirectTask(message.task));
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => {
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, [upsertGlobalTask]);

  useEffect(() => {
    const listener = (
      message: { type?: string; kind?: string; taskId?: string; sourceUrl?: string }
    ) => {
      if (message.type !== "UNIFIED_TASK_DELETED") return;
      const taskId = message.taskId;
      if (!taskId) return;
      if (message.kind === "live") {
        setLiveTasks((prev) => removeTaskById(prev, taskId));
      } else if (message.kind === "hls") {
        setDownloadTasks((prev) => removeTaskById(prev, taskId));
      } else if (message.kind === "dash") {
        setDashTasks((prev) => removeTaskById(prev, taskId));
      }
      const kind = message.kind === "live" ? "hls-live" : message.kind;
      // 旧快照不能把刚被确认删除的任务加回列表。
      globalTaskRequest.current++;
      setGlobalTasks((prev) =>
        prev.filter((item) => item.kind !== kind || unifiedTaskId(item) !== taskId)
      );
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => {
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, []);

  // Popup 打开期间切换浏览器标签页
  useEffect(() => {
    const onActivated = () => {
      void refresh();
    };

    chrome.tabs.onActivated.addListener(onActivated);

    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
    };
  }, [refresh]);

  // 查询文件大小
  useEffect(() => {
    for (const video of videos) {
      if (video.kind !== "file") continue;
      if (video.sizeStatus === "known") continue;

      if (sizeRequested.current.has(video.url)) {
        continue;
      }

      sizeRequested.current.add(video.url);

      void chrome.runtime.sendMessage({
        type: "GET_VIDEO_SIZE",
        url: video.url,
        tabId: currentTabId,
      }).then((result: VideoSizeResponse) => {
        if (!result?.ok || !result.sizeBytes) return;

        setVideos((old) =>
          old.map((item) =>
            item.url === video.url
              ? {
                  ...item,
                  sizeBytes: result.sizeBytes,
                  sizeStatus: result.sizeStatus,
                  updatedAt: Date.now(),
                }
              : item
          )
        );
      }).catch(() => {
        // 大小查询失败不影响检测和下载
      });
    }
  }, [videos, currentTabId]);

  // 下载
  const handleDownload = useCallback(
    async (video: DetectedVideo, filenameStem: string) => {
      setDownloadingId(video.id);
      setStatus(null);

      try {
        // MSE：后台重新探测分片后合成单轨清单，走 DASH 分片下载链路
        if (video.kind === "mse") {
          if (currentTabId === null) {
            setStatus("找不到当前标签页");
            return;
          }

          const result = (await chrome.runtime.sendMessage({
            type: "START_MSE_DOWNLOAD",
            tabId: currentTabId,
            url: video.url,
            sizeBytes: video.sizeBytes,
            filenameStem,
          })) as { ok?: boolean; error?: string };

          if (!result?.ok) {
            setStatus(result?.error ?? "启动 MSE 分片下载失败");
          } else {
            setStatus("已开始下载 MSE 分片…");
          }

          return;
        }

        // DASH：把当前选中的视频 / 音频 Representation 一起交给后台
        if (video.kind === "dash") {
          if (currentTabId === null) {
            setStatus("找不到当前标签页");
            return;
          }

          const result = (await chrome.runtime.sendMessage({
            type: "START_DASH_DOWNLOAD",
            tabId: currentTabId,
            url: video.url,
            filenameStem,
            videoRepresentationId:
              selectedRepresentations.get(`${video.url}|video`) ??
              null,
            audioRepresentationId:
              selectedRepresentations.get(`${video.url}|audio`) ??
              null,
          })) as { ok?: boolean; error?: string };

          if (!result?.ok) {
            setStatus(result?.error ?? "启动 DASH 下载失败");
          } else {
            setStatus("已开始下载 DASH 分片…");
          }

          return;
        }

        // HLS：走分片下载引擎，手动选择的清晰度会覆盖自动选择
        if (video.kind === "hls") {
          if (currentTabId === null) {
            setStatus("找不到当前标签页");
            return;
          }

          const result = (await chrome.runtime.sendMessage({
            type: "START_HLS_DOWNLOAD",
            tabId: currentTabId,
            url: video.url,
            filenameStem,
            variantUri: selectedVariants.get(video.url) ?? null,
          })) as { ok?: boolean; error?: string };

          if (!result?.ok) {
            setStatus(result?.error ?? "启动 HLS 下载失败");
          } else {
            setStatus("已开始下载 HLS 分片…");
          }

          return;
        }

        const result = (await chrome.runtime.sendMessage({
          type: "DOWNLOAD_VIDEO",
          url: video.url,
          filenameStem,
          kind: video.kind,
          format: video.format,
          tabId: currentTabId,
        })) as {
          ok?: boolean;
          error?: string;
          queued?: boolean;
        };

        if (!result?.ok) {
          setStatus(result?.error ?? "下载失败");
        } else if (result.queued) {
          setStatus("已加入下载队列，点播空位出来后会自动开始。");
        } else {
          setStatus("已开始下载，可在下方「下载任务（全部）」中查看进度。");
        }
      } catch (err) {
        setStatus(`下载失败：${String(err)}`);
      } finally {
        setDownloadingId(null);
      }
    },
    [currentTabId, selectedVariants, selectedRepresentations]
  );

  // 启动 HLS 直播录制
  const handleLiveRecord = useCallback(
    async (
      video: DetectedVideo,
      variantUri: string | null,
      filenameStem: string
    ) => {
      if (currentTabId === null) {
        setStatus("找不到当前标签页");
        return;
      }

      setStatus(null);

      try {
        const result = (await chrome.runtime.sendMessage({
          type: "START_LIVE_RECORDING",
          tabId: currentTabId,
          url: video.url,
          variantUri,
          filenameStem,
        })) as { ok?: boolean; error?: string };

        if (!result?.ok) {
          setStatus(result?.error ?? "启动直播录制失败");
        } else {
          setStatus("已开始录制直播…");
        }
      } catch (err) {
        setStatus(`启动直播录制失败：${String(err)}`);
      }
    },
    [currentTabId]
  );

  const streamOriginalTs = useCallback(async (
    engine: CancelTsExportMessage["engine"],
    task: HlsDownloadTask | LiveRecordingTask
  ) => {
    const key = `${engine}:${task.id}`;
    if (!canStreamOriginalTs(task) || pendingStreamRequests.current.has(key)) return;

    pendingStreamRequests.current.add(key);
    setPendingStreams(new Set(pendingStreamRequests.current));
    setStatus(null);
    setTsCancelError(null);
    try {
      const result = await chrome.runtime.sendMessage({
        type: "STREAM_ORIGINAL_TS", taskId: task.id, engine,
      }) as { ok?: boolean; error?: string } | undefined;
      if (!result?.ok) setStatus(result?.error || "流式保存原始 TS 失败，请重试。");
    } catch (err) {
      setStatus(`流式保存原始 TS 失败：${String(err)}`);
    } finally {
      pendingStreamRequests.current.delete(key);
      setPendingStreams(new Set(pendingStreamRequests.current));
    }
  }, []);

  const cancelTsExport = useCallback(async (
    engine: CancelTsExportMessage["engine"],
    task: HlsDownloadTask | LiveRecordingTask
  ) => {
    const attempt = task.tsExportAttempt;
    const key = `${engine}:${task.id}`;
    if (!attempt?.cancellable || pendingTsCancelsRef.current.has(key)) return;

    const operation = attempt.mode === "stream" ? "流式保存" : "转封装";
    pendingTsCancelsRef.current.set(key, attempt.id);
    setPendingTsCancels(new Map(pendingTsCancelsRef.current));
    setTsCancelError(null);
    try {
      const message: CancelTsExportMessage = {
        type: "CANCEL_TS_EXPORT", taskId: task.id, attemptId: attempt.id, engine,
      };
      const result = await chrome.runtime.sendMessage(message) as { ok?: boolean; error?: string } | undefined;
      if (!result?.ok && clearPendingTsCancel(key, attempt.id)) {
        setTsCancelError(result?.error || `取消${operation}失败，请重试。`);
      }
      // 成功仅表示接受取消；以任务更新为准，避免清理尚未完成时重复操作。
    } catch (err) {
      if (clearPendingTsCancel(key, attempt.id)) {
        setTsCancelError(`取消${operation}失败：${String(err)}`);
      }
    }
  }, [clearPendingTsCancel]);

  // 控制 HLS 直播录制任务：暂停 / 继续 / 停止
  const controlLiveTask = useCallback(
    async (
      task: LiveRecordingTask,
      action: LiveRecordingAction,
      outputFormat?: HlsOutputFormat,
      volumeOrdinal?: number
    ) => {
      if (action === "cancel-ts-export") return cancelTsExport("live", task);
      const key = `live:${task.id}`;
      if (task.tsExportAttempt || pendingTsCancelsRef.current.has(key) || pendingStreamRequests.current.has(key)) return;

      const type = action === "save-original-ts"
        ? "SAVE_LIVE_ORIGINAL_TS"
        : action === "confirm-save"
        ? "CONFIRM_LIVE_EXPORT"
        : action === "retry-volume-save"
        ? "RETRY_LIVE_VOLUME_SAVE"
        : action === "confirm-volume-save"
        ? "CONFIRM_LIVE_VOLUME_EXPORT"
        : action === "pause"
          ? "PAUSE_LIVE_RECORDING"
          : action === "resume"
            ? "RESUME_LIVE_RECORDING"
            : action === "merge"
              ? "MERGE_LIVE_RECORDING"
              : action === "retry-save"
                ? "EXPORT_LIVE_RECORDING"
                : action === "delete"
                  ? "DELETE_LIVE_RECORDING"
                  : "STOP_LIVE_RECORDING";

      setStatus(null);

      try {
        const res = (await chrome.runtime.sendMessage({
          type,
          taskId: task.id,
          tabId: task.tabId,
          ...(action === "merge" && outputFormat !== undefined
            ? { outputFormat }
            : {}),
          ...((action === "retry-volume-save" || action === "confirm-volume-save") && volumeOrdinal !== undefined
            ? { volumeOrdinal }
            : {}),
        })) as { ok?: boolean; error?: string };

        if (!res?.ok) {
          setStatus(res?.error ?? "停止录制失败");
        }
      } catch (err) {
        setStatus(`停止录制失败：${String(err)}`);
      }
    },
    [cancelTsExport]
  );

  // 控制 HLS 下载任务：暂停 / 继续 / 取消 / 合并 / 重试保存
  const controlTask = useCallback(
    async (
      task: HlsDownloadTask,
      action: HlsDownloadAction,
      outputFormat?: HlsOutputFormat
    ) => {
      if (action === "cancel-ts-export") return cancelTsExport("hls", task);
      const key = `hls:${task.id}`;
      if (task.tsExportAttempt || pendingTsCancelsRef.current.has(key) || pendingStreamRequests.current.has(key)) return;

      const type = action === "save-original-ts"
        ? "SAVE_HLS_ORIGINAL_TS"
        : action === "confirm-save"
        ? "CONFIRM_HLS_EXPORT"
        : action === "pause"
          ? "PAUSE_HLS_DOWNLOAD"
          : action === "resume"
            ? "RESUME_HLS_DOWNLOAD"
            : action === "merge"
              ? "MERGE_HLS_DOWNLOAD"
              : action === "export"
                ? "EXPORT_HLS_DOWNLOAD"
                : action === "delete"
                  ? "DELETE_HLS_DOWNLOAD"
                  : "CANCEL_HLS_DOWNLOAD";

      setStatus(null);

      try {
        const res = (await chrome.runtime.sendMessage({
          type,
          taskId: task.id,
          tabId: task.tabId,
          ...(action === "merge" && outputFormat !== undefined
            ? { outputFormat }
            : {}),
        })) as { ok?: boolean; error?: string };

        if (!res?.ok) {
          setStatus(res?.error ?? "操作失败");
        }
      } catch (err) {
        setStatus(`操作失败：${String(err)}`);
      }
    },
    [cancelTsExport]
  );

  const controlDirectTask = useCallback(
    async (task: DirectDownloadTask, action: DirectDownloadAction) => {
      const type =
        action === "pause"
          ? "PAUSE_DIRECT_DOWNLOAD"
          : action === "resume"
            ? "RESUME_DIRECT_DOWNLOAD"
            : action === "delete"
              ? "DELETE_DIRECT_DOWNLOAD"
              : "CANCEL_DIRECT_DOWNLOAD";
      setStatus(null);
      try {
        const res = (await chrome.runtime.sendMessage({
          type,
          taskId: task.id,
        })) as { ok?: boolean; error?: string };
        if (!res?.ok) {
          setStatus(res?.error ?? "操作失败");
        }
      } catch (err) {
        setStatus(`操作失败：${String(err)}`);
      }
    },
    []
  );

  // 控制 DASH 下载任务：暂停 / 继续 / 取消
  const controlDashTask = useCallback(
    async (task: DashDownloadTask, action: DashDownloadAction) => {
      const type = action === "confirm-save"
        ? "CONFIRM_DASH_EXPORT"
        : action === "pause"
          ? "PAUSE_DASH_DOWNLOAD"
          : action === "resume"
            ? "RESUME_DASH_DOWNLOAD"
            : action === "merge"
              ? "MERGE_DASH_DOWNLOAD"
              : action === "retry-save"
                ? "EXPORT_DASH_DOWNLOAD"
                : action === "delete"
                  ? "DELETE_DASH_DOWNLOAD"
                  : "CANCEL_DASH_DOWNLOAD";

      setStatus(null);

      try {
        const res = (await chrome.runtime.sendMessage({
          type,
          taskId: task.id,
        })) as { ok?: boolean; error?: string };

        if (!res?.ok) {
          setStatus(res?.error ?? "操作失败");
        }
      } catch (err) {
        setStatus(`操作失败：${String(err)}`);
      }
    },
    []
  );

  const visibleTasks = filterTaskManagementTasks(globalTasks, taskFilter);
  const tsExportBusy = (item: UnifiedDownloadTask) => {
    if (item.kind !== "hls" && item.kind !== "hls-live") return false;
    const key = `${item.kind === "hls" ? "hls" : "live"}:${item.task.id}`;
    return !!item.task.tsExportAttempt || pendingTsCancelsRef.current.has(key) || pendingStreamRequests.current.has(key);
  };
  const clearableTasks = visibleTasks.filter((item) => !tsExportBusy(item) && canBulkClearUnifiedTask(item));

  const openBulkClearConfirmation = () => {
    if (!clearableTasks.length || bulkClearConfirmation || isBulkClearing) return;
    setBulkClearMessage(null);
    // 打开确认时锁定范围和身份，之后的筛选或状态变化不扩充此批次。
    setBulkClearConfirmation({
      filter: taskFilter,
      tasks: clearableTasks.map((item) => ({ kind: item.kind, taskId: unifiedTaskId(item) })),
    });
  };

  const confirmBulkClear = async () => {
    if (!bulkClearConfirmation || isBulkClearing) return;
    const blocked = new Set(globalTasks.filter(tsExportBusy).map(unifiedTaskListKey));
    const tasks = bulkClearConfirmation.tasks.filter(({ kind, taskId }) => !blocked.has(`${kind}:${taskId}`));
    setBulkClearConfirmation(null);
    if (!tasks.length) {
      setBulkClearMessage("所选任务正在流式保存、转封装或收尾，请稍后再试。");
      return;
    }
    setIsBulkClearing(true);
    try {
      const result = (await chrome.runtime.sendMessage({
        type: "BULK_CLEAR_COMPLETED_TASKS",
        tasks,
      })) as BulkClearResult | undefined;
      if (!result?.ok) {
        setBulkClearMessage(`未能完成清理：${result?.error ?? "未收到后台确认"}。`);
        return;
      }

      const { cleared, skipped, failed } = result;
      setBulkClearMessage(
        `清理完成：成功 ${cleared} 项，跳过 ${skipped} 项，失败 ${failed} 项。` +
        (failed > 0 ? "清理失败的任务未移除，可稍后重试。" : "")
      );
    } catch {
      setBulkClearMessage("未收到清理结果，请刷新任务列表后再试。");
    } finally {
      // 后台仅广播成功项；计数不用于推断哪些任务应移除。
      await refreshGlobalTasks();
      setIsBulkClearing(false);
    }
  };

  const hostname = (() => {
    try {
      return pageUrl ? new URL(pageUrl).hostname : "…";
    } catch {
      return pageUrl || "…";
    }
  })();

  return (
    <div className="app">
      <header className="app-header">
        <div>
          <h1>Video Downloader</h1>
          <p className="app-version" title={`当前构建 ${APP_BUILD_LABEL}`}>
            {APP_BUILD_LABEL}
          </p>
          <p className="page-url" title={pageUrl}>
            {hostname}
          </p>
        </div>

        <button
          className="refresh-btn"
          onClick={() => void refresh()}
          title="重新检测"
        >
          ⟳
        </button>
      </header>

      <div className="summary">
        <span>检测到 {videos.length} 个资源</span>
        <span className="live-indicator">
          <i />
          实时检测
        </span>
      </div>

      <div className="summary">
        <span title="仅识别授权标签页后续发起且可归属的请求；启用后可重新播放。">当前标签页网络识别</span>
        <button
          type="button"
          aria-pressed={currentTabId !== null && networkTabId === currentTabId}
          disabled={networkBusy || !/^https?:\/\//i.test(pageUrl)}
          onClick={() => void toggleNetwork()}
        >
          {currentTabId !== null && networkTabId === currentTabId ? "关闭网络识别" : "开启网络识别"}
        </button>
      </div>
      {networkError && <p className="status" role="status">{networkError}</p>}
      <TsExportSettings />
      <LiveVolumeSettings />

      {status && (
        <p className="status">{status}</p>
      )}
      {tsCancelError && <p className="status" role="alert">{tsCancelError}</p>}

      <StreamOriginalTs.Provider value={{ onStart: streamOriginalTs, pending: pendingStreams }}>
      <PendingTsExportCancels.Provider value={pendingTsCancels}>
      <VideoList
        videos={videos}
        filenameDrafts={filenameDrafts}
        onFilenameDraftChange={changeFilenameDraft}
        currentTabId={currentTabId}
        unifiedTasks={globalTasks}
        onDirectTaskAction={controlDirectTask}
        hlsResults={hlsResults}
        selectedVariants={selectedVariants}
        onSelectVariant={selectVariant}
        onRequestPlaylist={requestPlaylist}
        dashResults={dashResults}
        dashTasks={dashTasks}
        onDashTaskAction={controlDashTask}
        selectedRepresentations={selectedRepresentations}
        onSelectRepresentation={selectRepresentation}
        downloadTasks={downloadTasks}
        downloadingId={downloadingId}
        onDownload={handleDownload}
        onTaskAction={controlTask}
        liveTasks={liveTasks}
        onLiveRecord={handleLiveRecord}
        onLiveAction={controlLiveTask}
      />

      {/* 全局下载任务：与上方「当前页面检测结果」独立，浏览器重启后仍可见 */}
      <section className="download-tasks" aria-label="全局下载任务">
          <div className="summary download-tasks-head">
            <span>下载任务（全部）{globalTasks.length}</span>
            <span role="status">显示 {visibleTasks.length} 项</span>
          </div>

          <div className="download-task-controls">
            <label>
              状态筛选
              <select value={taskFilter} onChange={(event) => setTaskFilter(event.currentTarget.value as TaskManagementFilter)}>
                {Object.entries(TASK_FILTER_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={!clearableTasks.length || bulkClearConfirmation !== null || isBulkClearing}
              onClick={openBulkClearConfirmation}
            >
              {isBulkClearing ? "正在清理…" : `清理已完成记录（${clearableTasks.length}）`}
            </button>
          </div>

          {bulkClearConfirmation && (
            <div className="download-task-confirm" role="group" aria-labelledby="bulk-clear-heading">
              <strong id="bulk-clear-heading">确认清理已完成记录</strong>
              <p>范围：打开确认时「{TASK_FILTER_LABELS[bulkClearConfirmation.filter]}」筛选下符合条件的 {bulkClearConfirmation.tasks.length} 项任务。</p>
              <p>直链仅移除扩展任务记录；流媒体还会清除分片缓存，清理后无法从扩展重新导出。不会删除已保存的文件，也不会清除浏览器下载历史。</p>
              <div className="download-task-confirm-actions">
                <button type="button" onClick={() => setBulkClearConfirmation(null)}>取消</button>
                <button type="button" className="download-task-confirm-clear" onClick={() => void confirmBulkClear()}>
                  确认清理
                </button>
              </div>
            </div>
          )}

          {bulkClearMessage && <p className="status" role="status">{bulkClearMessage}</p>}
          {visibleTasks.length === 0 && (
            <p className="download-task-empty">{globalTasks.length ? "当前筛选下没有任务。" : "暂无下载任务。"}</p>
          )}

          <div className="download-task-list">
            {visibleTasks.map((item) => (
              <div
                className="download-task"
                key={unifiedTaskListKey(item)}
                data-task-id={item.task.id}
                data-task-kind={item.kind}
                data-task-tab={item.task.tabId}
                data-task-binding={unifiedTaskBindingKey(
                  item.kind,
                  item.task.sourceUrl
                )}
              >
                <div className="download-task-head">
                  <span
                    className={`download-task-kind download-task-kind-${item.kind}`}
                  >
                    {unifiedTaskKindLabel(item)}
                  </span>
                  <div
                    className="download-task-url"
                    title={item.task.sourceUrl}
                  >
                    {item.task.sourceUrl}
                  </div>
                </div>

                {item.kind === "hls" && (
                  <HlsDownloadStatus
                    task={item.task}
                    onAction={controlTask}
                  />
                )}

                {item.kind === "hls-live" && (
                  <LiveRecordingStatus
                    task={item.task}
                    onAction={controlLiveTask}
                  />
                )}

                {item.kind === "dash" && (
                  <DashDownloadStatus
                    task={item.task}
                    onAction={controlDashTask}
                  />
                )}

                {item.kind === "direct" && (
                  <DirectDownloadStatus
                    task={item.task}
                    onAction={controlDirectTask}
                  />
                )}
              </div>
            ))}
          </div>
      </section>
      </PendingTsExportCancels.Provider>
      </StreamOriginalTs.Provider>

      <footer className="app-footer">
        {APP_BUILD_LABEL} · MP4 / WebM / FLV / HLS / DASH（预览）· 实时检测
      </footer>
    </div>
  );
}
