/**
 * Offscreen Document：承载 HLS 分片下载引擎。
 *
 * Service Worker 空闲 30 秒会被挂起，长时间下载任务放在 Offscreen
 * Document 中执行，避免任务被中断。
 *
 * 本文件负责：获取播放列表 → 规划分片 → 并发下载 → 上报进度，
 * 以及暂停 / 继续 / 取消 / 失败重试的状态管理。
 * 分片在下载完成时增量写入 IndexedDB，写入成功后立即释放内存中的 Blob，
 * 因此大文件不会把全部分片常驻内存；合并与文件落盘由后续版本处理。
 */
import { parseHlsPlaylist } from "./services/hlsParser";
import { pickAutoVariant } from "./services/hlsSelection";
import {
  planHlsFragments,
  type HlsFragmentPlan,
} from "./services/hlsFragments";
import {
  downloadSegments,
  type SegmentDownloadResult,
} from "./services/hlsDownloader";
import {
  deleteTaskData,
  putTask,
  saveSegments,
} from "./services/hlsStorage";
import {
  mergeTaskSegments,
  type HlsMergeResult,
} from "./services/hlsMerger";
import {
  buildExportFilename,
  verifyMergedBlob,
} from "./services/hlsExporter";
import type {
  HlsDownloadTask,
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "./types/download";

const CONCURRENCY = 4;
const MAX_RETRIES = 3;
const PLAYLIST_TIMEOUT_MS = 12_000;

interface StartTaskMessage {
  type: "OFFSCREEN_START_TASK";
  taskId: string;
  tabId: number;
  sourceUrl: string;
  variantUri: string | null;
}

type RuntimeState =
  | "running"
  | "paused"
  | "idle"
  | "canceled";

/**
 * 待落库的分片：持有下载结果引用，写入成功后释放其 Blob。
 */
interface PendingSegment {
  type: StoredHlsSegmentType;
  index: number;
  uri: string;
  result: SegmentDownloadResult;
}

/**
 * 单个任务的运行期状态。
 *
 * 与 tasks（对外展示的任务快照）分离：取消时直接丢弃 runtime，
 * 从而释放已下载分片占用的内存。
 */
interface TaskRuntime {
  taskId: string;

  /** 实际下载分片的媒体播放列表地址 */
  playlistUrl: string;

  /** 初始化段 + 媒体分片计划 */
  plan: HlsFragmentPlan;

  /** 初始化段结果 */
  init?: SegmentDownloadResult;

  /** 媒体分片结果（续传时作为 previous 传入） */
  results: SegmentDownloadResult[];

  /** 待落库分片队列 */
  pending: PendingSegment[];

  /** 正在进行的落库流程，用于串行化与收尾等待 */
  draining: Promise<void> | null;

  state: RuntimeState;

  /** 递增代号：每次启动执行都会变化，用于让旧的执行流程失效 */
  gen: number;

  /** 当前执行流程的中断控制器 */
  controller: AbortController | null;
}

const tasks = new Map<string, HlsDownloadTask>();
const runtimes = new Map<string, TaskRuntime>();

/**
 * 已合并产物（含 Blob），按任务 ID 保留在 Offscreen，
 * 供后续导出与完整性验证阶段（V0.2.4-C）落盘使用。
 */
const merged = new Map<string, HlsMergeResult>();

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error);
}

/**
 * 读取运行期状态。
 *
 * 用函数读取可避免 TS 因 execute 内部对 state 的赋值而收窄类型，
 * 从而能正确判断暂停 / 取消（状态由 pauseTask / cancelTask 在异步过程中改写）。
 */
function stateOf(runtime: TaskRuntime): RuntimeState {
  return runtime.state;
}

function broadcast(task: HlsDownloadTask) {
  void chrome.runtime
    .sendMessage({
      type: "HLS_DOWNLOAD_UPDATED",
      task,
    })
    .catch(() => {
      // 没有接收者时忽略
    });
}

function update(
  taskId: string,
  patch: Partial<HlsDownloadTask>
) {
  const task = tasks.get(taskId);
  if (!task) return;

  const next: HlsDownloadTask = {
    ...task,
    ...patch,
    updatedAt: Date.now(),
  };

  tasks.set(taskId, next);
  broadcast(next);
}

async function fetchPlaylistText(url: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    PLAYLIST_TIMEOUT_MS
  );

  try {
    const response = await fetch(url, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Accept:
          "application/vnd.apple.mpegurl, " +
          "application/x-mpegURL, " +
          "audio/mpegurl, text/plain, */*",
      },
    });

    if (!response.ok) {
      if (response.body) {
        void response.body.cancel().catch(() => {});
      }

      throw new Error(
        `播放列表请求失败：HTTP ${response.status}`
      );
    }

    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 从源地址出发，解析出最终用于下载的媒体播放列表。
 *
 * Master 播放列表会先按「手动选择 → 自动最高码率」确定目标 Variant，
 * 再取一次对应的子播放列表。
 */
async function resolveMediaPlaylist(
  sourceUrl: string,
  variantUri: string | null
): Promise<{
  playlistUrl: string;
  plan: HlsFragmentPlan;
}> {
  let playlistUrl = sourceUrl;

  let playlist = parseHlsPlaylist(
    await fetchPlaylistText(playlistUrl),
    playlistUrl
  );

  if (playlist.type === "master") {
    const targetUri =
      variantUri ??
      pickAutoVariant(playlist)?.uri ??
      null;

    if (!targetUri) {
      throw new Error("未找到可下载的清晰度");
    }

    playlistUrl = targetUri;
    playlist = parseHlsPlaylist(
      await fetchPlaylistText(playlistUrl),
      playlistUrl
    );
  }

  if (playlist.type !== "media") {
    throw new Error("目标播放列表不是媒体播放列表");
  }

  const plan = planHlsFragments(playlist);

  if (plan.segments.length === 0) {
    throw new Error("媒体播放列表没有分片");
  }

  return { playlistUrl, plan };
}

/**
 * 把已成功下载的分片写入 IndexedDB。
 *
 * 同一 [taskId, type, index] 会被覆盖，因此重复执行是幂等的；
 * 续传或重试后再次调用不会产生重复记录。
 *
 * 增量落库时 Blob 已在写入成功后释放，这里只作为收尾兜底：
 * 扫描仍持有 Blob 的分片，避免因落库中断而漏写。
 */
async function persistSegments(
  runtime: TaskRuntime
): Promise<void> {
  const downloadedAt = Date.now();
  const stored: StoredHlsSegment[] = [];

  if (runtime.init?.ok && runtime.init.blob) {
    stored.push({
      taskId: runtime.taskId,
      type: "init",
      index: 0,
      uri: runtime.plan.init?.uri ?? runtime.playlistUrl,
      blob: runtime.init.blob,
      size: runtime.init.bytes,
      downloadedAt,
    });
  }

  runtime.plan.segments.forEach((fragment, index) => {
    const result = runtime.results[index];

    if (!result?.ok || !result.blob) return;

    stored.push({
      taskId: runtime.taskId,
      type: "media",
      index,
      uri: fragment.uri,
      blob: result.blob,
      size: result.bytes,
      downloadedAt,
    });
  });

  await saveSegments(stored);
}

/**
 * 把分片加入待落库队列，并异步触发写入。
 *
 * 只有 IndexedDB 写入成功后才会释放该分片的 Blob，因此
 * 「内存中保留」始终不晚于「已经落库」，暂停 / 崩溃也不会丢数据。
 */
function enqueueSegment(
  runtime: TaskRuntime,
  item: PendingSegment
): void {
  runtime.pending.push(item);
  void drainPending(runtime);
}

/**
 * 逐批把待落库分片写入 IndexedDB：成功一批就释放一批的 Blob。
 *
 * 写入失败时把该批放回队列并保留 Blob，交给收尾阶段重试，
 * 避免出现「摘要说完成、分片却还在内存里」的假象。
 */
async function drainPending(runtime: TaskRuntime): Promise<void> {
  if (runtime.draining) return;

  runtime.draining = (async () => {
    while (runtime.pending.length > 0) {
      const batch = runtime.pending.splice(0);

      const stored = batch
        .filter((item) => !!item.result.blob)
        .map((item) => ({
          taskId: runtime.taskId,
          type: item.type,
          index: item.index,
          uri: item.uri,
          blob: item.result.blob as Blob,
          size: item.result.bytes,
          downloadedAt: Date.now(),
        }));

      if (stored.length > 0) {
        try {
          await saveSegments(stored);
        } catch (error) {
          runtime.pending.unshift(...batch);
          console.warn("分片增量持久化失败：", error);
          return;
        }
      }

      // 落库成功后再释放内存，顺序不可颠倒
      for (const item of batch) {
        item.result.blob = undefined;
      }
    }
  })().finally(() => {
    runtime.draining = null;
  });

  await runtime.draining;
}

/** 等待所有在途与排队的分片落库完成 */
async function flushPending(runtime: TaskRuntime): Promise<void> {
  if (runtime.draining) {
    await runtime.draining.catch(() => {});
  }

  if (runtime.pending.length > 0) {
    await drainPending(runtime);
  }
}

/** 写入任务摘要（分片必须先落库，见 persistTask） */
async function writeSummary(
  runtime: TaskRuntime,
  stats: {
    completed: number;
    failed: number;
    bytes: number;
  }
): Promise<void> {
  const task = tasks.get(runtime.taskId);
  const now = Date.now();

  await putTask({
    taskId: runtime.taskId,
    format: runtime.plan.init ? "fmp4" : "ts",
    totalSegments: runtime.plan.segments.length,
    completedSegments: stats.completed,
    totalBytes: stats.bytes,
    createdAt: task?.startedAt ?? now,
    updatedAt: now,
  });
}

/** 汇总分片结果（含初始化段字节） */
function summarize(
  results: SegmentDownloadResult[],
  initBytes: number
): {
  completed: number;
  failed: number;
  bytes: number;
} {
  const completed = results.filter(
    (result) => result.ok
  ).length;

  const bytes =
    initBytes +
    results.reduce(
      (sum, result) =>
        sum + (result.ok ? result.bytes : 0),
      0
    );

  return { completed, failed: results.length - completed, bytes };
}

/**
 * 先持久化分片，再写入任务摘要。
 *
 * 顺序很关键：只有分片确实写入 IndexedDB 之后，任务摘要才会
 * 记录为已完成，避免出现「任务状态显示完成、分片却还没落库」
 * 的不一致。
 */
async function persistTask(
  runtime: TaskRuntime,
  stats: {
    completed: number;
    failed: number;
    bytes: number;
  }
): Promise<void> {
  await flushPending(runtime);
  await persistSegments(runtime);
  await writeSummary(runtime, stats);
}

/**
 * 执行（或续传）一个任务：
 * 1. 初始化段（EXT-X-MAP）必须先于媒体分片下载；
 * 2. 并发下载媒体分片，跳过已成功的分片；
 * 3. 结束或中断后更新任务状态。
 */
async function execute(runtime: TaskRuntime): Promise<void> {
  const gen = ++runtime.gen;

  runtime.state = "running";

  const controller = new AbortController();
  runtime.controller = controller;

  // 只有最新一次执行、且仍处于 running 时才允许落地状态
  const alive = () =>
    runtime.gen === gen &&
    runtime.state === "running";

  try {
    if (runtime.plan.init && !runtime.init?.ok) {
      const [initResult] = await downloadSegments(
        [runtime.plan.init],
        {
          concurrency: 1,
          maxRetries: MAX_RETRIES,
          signal: controller.signal,
        }
      );

      if (initResult.ok) {
        runtime.init = initResult;

        // 初始化段也要增量落库，fMP4 缺少它就无法解析
        enqueueSegment(runtime, {
          type: "init",
          index: 0,
          uri:
            runtime.plan.init.uri ?? runtime.playlistUrl,
          result: initResult,
        });
      }

      if (!alive()) return;

      if (!initResult.ok) {
        throw new Error(
          `初始化段下载失败：${
            initResult.error ?? "未知错误"
          }`
        );
      }
    }

    const initBytes = runtime.init?.ok
      ? runtime.init.bytes
      : 0;

    const results = await downloadSegments(
      runtime.plan.segments,
      {
        concurrency: CONCURRENCY,
        maxRetries: MAX_RETRIES,
        previous: runtime.results,
        signal: controller.signal,
        onSegment: (result, index) => {
          if (!result.ok) return;

          // 下载完成即落库，成功写入后 drainPending 会释放其 Blob
          enqueueSegment(runtime, {
            type: "media",
            index,
            uri: runtime.plan.segments[index].uri,
            result,
          });
        },
        onProgress: (progress) => {
          if (!alive()) return;

          update(runtime.taskId, {
            total: progress.total,
            completed: progress.completed,
            failed: progress.failed,
            bytes: initBytes + progress.bytes,
            retries: progress.retries,
          });
        },
      }
    );

    // 即使被中断也保留已下载的分片，供续传使用
    runtime.results = results;

    // 取消时存储已被清理，不能再写回；暂停 / 结束时先补完在途落库
    if (stateOf(runtime) !== "canceled") {
      await flushPending(runtime);
    }

    if (!alive()) {
      // 暂停也要写入摘要，重启后据此判断该任务已下载多少
      if (stateOf(runtime) === "paused") {
        await writeSummary(runtime, summarize(results, initBytes));
      }

      return;
    }

    const { completed, failed: failedCount, bytes } =
      summarize(results, initBytes);

    // 先把分片落到 IndexedDB，成功后再标记最终状态
    try {
      await persistTask(runtime, {
        completed,
        failed: failedCount,
        bytes,
      });
    } catch (error) {
      console.warn("分片持久化失败：", error);
    }

    // 持久化期间可能被暂停 / 取消，此时交回旧流程处理
    if (!alive()) return;

    runtime.state = "idle";
    runtime.controller = null;

    update(runtime.taskId, {
      status: failedCount > 0 ? "failed" : "completed",
      completed,
      failed: failedCount,
      bytes,
      error:
        failedCount > 0
          ? `${failedCount} 个分片下载失败`
          : undefined,
    });
  } catch (error) {
    if (!alive()) return;

    runtime.state = "idle";
    runtime.controller = null;

    update(runtime.taskId, {
      status: "failed",
      error: errorText(error),
    });
  }
}

async function startTask(message: StartTaskMessage) {
  const now = Date.now();

  const base: HlsDownloadTask = {
    id: message.taskId,
    tabId: message.tabId,
    sourceUrl: message.sourceUrl,
    url: message.sourceUrl,
    status: "queued",
    total: 0,
    completed: 0,
    failed: 0,
    bytes: 0,
    retries: 0,
    startedAt: now,
    updatedAt: now,
  };

  tasks.set(message.taskId, base);
  broadcast(base);

  try {
    const { playlistUrl, plan } =
      await resolveMediaPlaylist(
        message.sourceUrl,
        message.variantUri
      );

    runtimes.set(message.taskId, {
      taskId: message.taskId,
      playlistUrl,
      plan,
      results: [],
      pending: [],
      draining: null,
      state: "idle",
      gen: 0,
      controller: null,
    });

    update(message.taskId, {
      url: playlistUrl,
      status: "downloading",
      total: plan.segments.length,
    });

    const runtime = runtimes.get(message.taskId);

    if (runtime) {
      void execute(runtime);
    }
  } catch (error) {
    update(message.taskId, {
      status: "failed",
      error: errorText(error),
    });
  }
}

/** 暂停：中断在途请求，保留已下载分片 */
function pauseTask(taskId: string): {
  ok: boolean;
  error?: string;
} {
  const runtime = runtimes.get(taskId);
  const task = tasks.get(taskId);

  if (!runtime || !task) {
    return { ok: false, error: "任务不存在" };
  }

  if (runtime.state !== "running") {
    return { ok: false, error: "当前状态无法暂停" };
  }

  runtime.gen += 1;
  runtime.state = "paused";

  runtime.controller?.abort();
  runtime.controller = null;

  update(taskId, { status: "paused" });

  return { ok: true };
}

/** 继续：从暂停或失败状态恢复，只处理未完成的分片 */
function resumeTask(taskId: string): {
  ok: boolean;
  error?: string;
} {
  const runtime = runtimes.get(taskId);
  const task = tasks.get(taskId);

  if (!runtime || !task) {
    return { ok: false, error: "任务已失效，请重新下载" };
  }

  if (runtime.state === "running") {
    return { ok: false, error: "任务正在下载" };
  }

  if (runtime.state === "canceled") {
    return { ok: false, error: "任务已取消" };
  }

  if (
    task.status !== "paused" &&
    task.status !== "failed"
  ) {
    return { ok: false, error: "当前状态无法继续" };
  }

  update(taskId, { status: "downloading" });

  void execute(runtime);

  return { ok: true };
}

/** 取消：中断并释放任务运行期数据 */
function cancelTask(taskId: string): {
  ok: boolean;
  error?: string;
} {
  const task = tasks.get(taskId);

  if (!task) {
    return { ok: false, error: "任务不存在" };
  }

  const runtime = runtimes.get(taskId);

  if (runtime) {
    runtime.gen += 1;
    runtime.state = "canceled";

    runtime.controller?.abort();
    runtime.controller = null;

    runtimes.delete(taskId);
  }

  // 取消即丢弃已合并产物，避免占用内存
  merged.delete(taskId);

  update(taskId, {
    status: "canceled",
    error: undefined,
  });

  // 取消即清理该任务在 IndexedDB 中的分片与摘要。
  // 先等在途落库结束，避免删除之后又被写回。
  const inflight = runtime?.draining ?? Promise.resolve();

  void inflight
    .catch(() => {})
    .then(() => deleteTaskData(taskId))
    .catch((error) => {
      console.warn("清理分片存储失败：", error);
    });

  return { ok: true };
}

/**
 * 合并任务分片：从 IndexedDB 读取已持久化分片，按播放顺序合成一个文件。
 *
 * 合并产物（Blob）保留在 Offscreen，供后续导出阶段落盘；
 * 卡片只展示分片数 / 格式 / 大小等摘要。
 */
async function mergeTask(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  const task = tasks.get(taskId);

  if (!task) {
    return { ok: false, error: "任务不存在" };
  }

  if (task.status !== "completed") {
    return {
      ok: false,
      error: "任务尚未下载完成，无法合并",
    };
  }

  update(taskId, {
    merge: { status: "merging", updatedAt: Date.now() },
  });

  try {
    const result = await mergeTaskSegments(taskId);

    // 产物保留给导出阶段，摘要通过任务广播回卡片
    merged.set(taskId, result);

    update(taskId, {
      merge: {
        status: "merged",
        format: result.format,
        segmentCount: result.segmentCount,
        bytes: result.bytes,
        updatedAt: Date.now(),
      },
    });

    // 合并成功后自动落盘；导出状态由 exportTask 另行上报
    void exportTask(taskId);

    return { ok: true };
  } catch (error) {
    const message = errorText(error);

    update(taskId, {
      merge: {
        status: "failed",
        error: message,
        updatedAt: Date.now(),
      },
    });

    return { ok: false, error: message };
  }
}

/**
 * 把合并产物落盘：校验容器完整性后经 Background 静默保存。
 *
 * chrome.downloads 仅扩展页面可用，因此 Offscreen 先把 Blob 转成
 * blob: URL 交给 Background 下载，下载结束后立即回收该 URL。
 * 产物不在内存时（例如重试保存）会先重新合并。
 */
async function exportTask(taskId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  const task = tasks.get(taskId);

  if (!task) {
    return { ok: false, error: "任务不存在" };
  }

  let product = merged.get(taskId);

  if (!product) {
    try {
      product = await mergeTaskSegments(taskId);
      merged.set(taskId, product);
    } catch (error) {
      const message = errorText(error);

      update(taskId, {
        export: {
          status: "failed",
          error: message,
          updatedAt: Date.now(),
        },
      });

      return { ok: false, error: message };
    }
  }

  const filename = buildExportFilename(
    task.sourceUrl,
    product.format,
    taskId
  );

  update(taskId, {
    export: {
      status: "saving",
      filename,
      updatedAt: Date.now(),
    },
  });

  try {
    // 先校验再落盘，避免把残缺容器写进下载目录
    const integrity = await verifyMergedBlob(
      product.blob,
      product.format
    );

    const objectUrl = URL.createObjectURL(product.blob);

    let response: {
      ok?: boolean;
      error?: string;
    } | undefined;

    try {
      response = (await chrome.runtime.sendMessage({
        type: "EXPORT_MERGED_BLOB",
        taskId,
        tabId: task.tabId,
        url: objectUrl,
        filename,
      })) as typeof response;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }

    if (!response?.ok) {
      throw new Error(response?.error ?? "保存失败");
    }

    update(taskId, {
      export: {
        status: "saved",
        // 记录应用声明的相对路径（不含下载目录），而非背景返回的绝对路径
        filename,
        bytes: product.bytes,
        integrity,
        updatedAt: Date.now(),
      },
    });

    return { ok: true };
  } catch (error) {
    const message = errorText(error);

    update(taskId, {
      export: {
        status: "failed",
        filename,
        error: message,
        updatedAt: Date.now(),
      },
    });

    return { ok: false, error: message };
  }
}

chrome.runtime.onMessage.addListener(
  (message, _sender, sendResponse) => {
    if (message?.type === "OFFSCREEN_START_TASK") {
      void startTask(message as StartTaskMessage);

      // 同步确认接收，避免 Background 侧一直等待
      sendResponse({ ok: true });

      return true;
    }

    if (message?.type === "OFFSCREEN_PAUSE_TASK") {
      sendResponse(pauseTask(String(message.taskId)));
      return false;
    }

    if (message?.type === "OFFSCREEN_RESUME_TASK") {
      sendResponse(resumeTask(String(message.taskId)));
      return false;
    }

    if (message?.type === "OFFSCREEN_CANCEL_TASK") {
      sendResponse(cancelTask(String(message.taskId)));
      return false;
    }

    if (message?.type === "OFFSCREEN_MERGE_TASK") {
      // 合并需要读取全部分片，异步完成后回报结果
      void mergeTask(String(message.taskId)).then(sendResponse);
      return true;
    }

    if (message?.type === "OFFSCREEN_EXPORT_TASK") {
      // 重试保存：产物可能已不在内存，exportTask 内部会按需重新合并
      void exportTask(String(message.taskId)).then(sendResponse);
      return true;
    }

    return false;
  }
);
