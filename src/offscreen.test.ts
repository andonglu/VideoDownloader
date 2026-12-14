/**
 * V0.2.5-D1：分片持久化失败时的任务状态（D1-1 – D1-6）。
 *
 * 这里驱动 Offscreen 的真实执行流程（startTask → execute），
 * 只把 hlsStorage 的写入函数换成可注入失败的 mock，
 * 并 mock 掉 chrome.runtime 与全局 fetch。
 *
 * 背景：分片必须真正写入 IndexedDB 之后，任务才允许标记为 completed。
 * 落库失败时必须转入 failed 并给出可重试提示，已成功写入的分片保持原样。
 *
 * V0.2.5-D2.1 追加：
 * - D2.1-6 首次任务元数据写入失败时不得启动下载（D1-1 – D1-6 原样保留）。
 */
import "fake-indexeddb/auto";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { VideoCard } from "./components/VideoCard";
import { countSegments, getSegments, putDashTask } from "./services/hlsStorage";
import { recordFromDashTask } from "./types/dashStorage";
import type { DashDownloadTask } from "./types/dash";
import type { HlsDownloadTask } from "./types/download";
import { audioMoov, concatBytes, ftyp } from "./services/fmp4Fixtures";

interface BroadcastMessage {
  type?: string;
  task?: HlsDownloadTask;
  documentId?: string;
  filename?: string;
}

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void
) => boolean | void;

/** chrome 与广播消息的替身；必须在导入 offscreen 之前就位 */
const env = vi.hoisted(() => {
  const listeners: MessageListener[] = [];
  const sent: BroadcastMessage[] = [];

  const chromeMock = {
    runtime: {
      sendMessage: vi.fn(async (message: unknown) => {
        sent.push(message as BroadcastMessage);
        if ((message as BroadcastMessage).type === "OFFSCREEN_RUNTIME_READY") {
          return { ok: true, documentId: "offscreen-test" };
        }
        return undefined;
      }),
      onMessage: {
        addListener: (listener: MessageListener) => {
          listeners.push(listener);
        },
      },
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome =
    chromeMock;

  return { listeners, sent };
});

// 默认直通真实实现，测试可按需覆盖以模拟 IndexedDB 写入失败
vi.mock("./services/hlsStorage", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./services/hlsStorage")>();

  return {
    ...actual,
    saveSegments: vi.fn(actual.saveSegments),
    putTask: vi.fn(actual.putTask),
  };
});

// 导入 Offscreen 以注册消息监听器（同时使用被 mock 的 hlsStorage）
import "./offscreen";
import * as storage from "./services/hlsStorage";

const BASE = "https://cdn.test";
const SEGMENT_BYTES = 64;

let actualStorage: typeof import("./services/hlsStorage");

beforeEach(async () => {
  env.sent.length = 0;

  // 这些用例会刻意触发持久化失败，屏蔽预期内的告警输出
  vi.spyOn(console, "warn").mockImplementation(() => {});

  actualStorage ??=
    await vi.importActual<
      typeof import("./services/hlsStorage")
    >("./services/hlsStorage");

  vi.mocked(storage.saveSegments).mockImplementation(
    actualStorage.saveSegments
  );
  vi.mocked(storage.putTask).mockImplementation(
    actualStorage.putTask
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 素材与驱动辅助
// ---------------------------------------------------------------------------

function tsMedia(segments: string[]): string {
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:6",
    "#EXT-X-MEDIA-SEQUENCE:0",
    ...segments.flatMap((name) => ["#EXTINF:6.0,", name]),
    "#EXT-X-ENDLIST",
  ].join("\n");
}

function masterWithAudio(audioUri: string): string {
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="zh",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="zh",URI="${audioUri}"`,
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aac"',
    "video.m3u8",
  ].join("\n");
}

interface FetchPlan {
  playlists: Record<string, string>;
  /** 媒体分片额外延迟（毫秒），用于控制落库批次顺序 */
  segmentDelayMs?: (url: string) => number;
  /** 每次请求媒体分片时回调，用于统计下载次数 */
  onSegment?: (url: string) => void;
  /** 媒体分片字节；缺省为占位内容（TS 容器校验用的用例需自带 0x47 同步字节） */
  segmentBytes?: Uint8Array;
}

function installFetch(plan: FetchPlan): void {
  const fetchMock = vi.fn(
    async (input: unknown): Promise<Response> => {
      const url = String(input);

      if (url.endsWith(".m3u8")) {
        const text = plan.playlists[url];

        return text === undefined
          ? new Response("missing", { status: 404 })
          : new Response(text, { status: 200 });
      }

      const delay = plan.segmentDelayMs?.(url) ?? 0;

      if (delay > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, delay)
        );
      }

      plan.onSegment?.(url);

      const body: BlobPart = plan.segmentBytes
        ? (plan.segmentBytes.buffer as ArrayBuffer)
        : "x".repeat(SEGMENT_BYTES);

      return new Response(new Blob([body]), { status: 200 });
    }
  );

  (globalThis as unknown as { fetch: unknown }).fetch =
    fetchMock;
}

function listener(): MessageListener {
  expect(env.listeners.length).toBeGreaterThan(0);
  return env.listeners[0];
}

function startTask(taskId: string, sourceUrl: string): void {
  listener()(
    {
      type: "OFFSCREEN_START_TASK",
      taskId,
      tabId: 1,
      sourceUrl,
      variantUri: null,
    },
    {},
    () => {}
  );
}

function resumeTask(taskId: string): void {
  listener()(
    { type: "OFFSCREEN_RESUME_TASK", taskId },
    {},
    () => {}
  );
}

function taskUpdates(taskId: string): HlsDownloadTask[] {
  return env.sent
    .filter(
      (message) =>
        message.type === "HLS_DOWNLOAD_UPDATED" &&
        message.task?.id === taskId
    )
    .map((message) => message.task as HlsDownloadTask);
}

const TERMINAL = ["completed", "failed", "canceled"];

/** 等待 [fromIndex, ∞) 之后出现的第一个终态快照 */
async function waitForTerminal(
  taskId: string,
  fromIndex = 0,
  timeoutMs = 4_000
): Promise<HlsDownloadTask> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const updates = taskUpdates(taskId);

    for (let i = fromIndex; i < updates.length; i++) {
      if (TERMINAL.includes(updates[i].status)) {
        return updates[i];
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  throw new Error(
    `任务 ${taskId} 未在 ${timeoutMs} ms 内进入终态`
  );
}

// ---------------------------------------------------------------------------
// D1-1 ～ D1-6
// ---------------------------------------------------------------------------

describe("V0.2.5-D1 分片持久化状态", () => {
  it("D1-1 正常持久化后任务完成，分片全部写入存储", async () => {
    const taskId = "d1-1";

    installFetch({
      playlists: {
        [`${BASE}/video.m3u8`]: tsMedia([
          "s0.ts",
          "s1.ts",
          "s2.ts",
        ]),
      },
    });

    startTask(taskId, `${BASE}/video.m3u8`);
    const task = await waitForTerminal(taskId);

    expect(task.status).toBe("completed");
    expect(task.error).toBeUndefined();
    expect(task.completed).toBe(3);

    expect(await countSegments(taskId)).toBe(3);
    expect(
      (await getSegments(taskId)).map((item) => item.uri)
    ).toEqual([
      `${BASE}/s0.ts`,
      `${BASE}/s1.ts`,
      `${BASE}/s2.ts`,
    ]);

    // 真实浏览器不为 Offscreen 回填 sender.documentId，
    // 状态回传必须自带握手拿到的文档令牌。
    const updates = env.sent.filter(
      (message) => message.type === "HLS_DOWNLOAD_UPDATED"
    );
    expect(updates.length).toBeGreaterThan(0);
    expect(
      updates.every((message) => message.documentId === "offscreen-test")
    ).toBe(true);
  });

  it("D1-2 IndexedDB 写入失败时任务转入 failed，绝不显示完成", async () => {
    const taskId = "d1-2";

    installFetch({
      playlists: {
        [`${BASE}/video.m3u8`]: tsMedia(["s0.ts", "s1.ts"]),
      },
    });

    vi.mocked(storage.saveSegments).mockRejectedValue(
      new Error("QuotaExceededError")
    );

    startTask(taskId, `${BASE}/video.m3u8`);
    const task = await waitForTerminal(taskId);

    expect(task.status).not.toBe("completed");
    expect(task.status).toBe("failed");
    expect(task.error).toContain("分片持久化失败");
    expect(task.error).toContain("QuotaExceededError");

    // 写入始终失败：存储中不应出现分片
    expect(await countSegments(taskId)).toBe(0);
  });

  it("D1-3 部分写入成功后失败时，已保存的分片必须保留", async () => {
    const taskId = "d1-3";

    installFetch({
      playlists: {
        [`${BASE}/video.m3u8`]: tsMedia([
          "s0.ts",
          "s1.ts",
          "s2.ts",
        ]),
      },
      // 最后一片延后到达，确保 s0 / s1 先各自落库
      segmentDelayMs: (url) =>
        url.endsWith("s2.ts") ? 150 : 0,
    });

    vi.mocked(storage.saveSegments).mockImplementation(
      async (segments) => {
        if (
          segments.some((item) =>
            item.uri.endsWith("s2.ts")
          )
        ) {
          throw new Error("磁盘配额不足");
        }

        return actualStorage.saveSegments(segments);
      }
    );

    startTask(taskId, `${BASE}/video.m3u8`);
    const task = await waitForTerminal(taskId);

    expect(task.status).toBe("failed");
    expect(task.error).toContain("分片持久化失败");

    // 失败前已成功写入的分片不能被删除
    expect(
      (await getSegments(taskId)).map((item) => item.uri)
    ).toEqual([`${BASE}/s0.ts`, `${BASE}/s1.ts`]);
  });

  it("D1-4 恢复重试时跳过已经落库的分片，不重复下载", async () => {
    const taskId = "d1-4";
    const fetched: string[] = [];

    installFetch({
      playlists: {
        [`${BASE}/video.m3u8`]: tsMedia([
          "s0.ts",
          "s1.ts",
          "s2.ts",
        ]),
      },
      segmentDelayMs: (url) =>
        url.endsWith("s2.ts") ? 150 : 0,
      onSegment: (url) => fetched.push(url),
    });

    const saveMock = vi.mocked(storage.saveSegments);

    saveMock.mockImplementation(async (segments) => {
      if (
        segments.some((item) => item.uri.endsWith("s2.ts"))
      ) {
        throw new Error("磁盘配额不足");
      }

      return actualStorage.saveSegments(segments);
    });

    startTask(taskId, `${BASE}/video.m3u8`);
    await waitForTerminal(taskId);

    expect(fetched).toHaveLength(3);

    const before = taskUpdates(taskId).length;

    // 恢复写入能力后重试
    saveMock.mockImplementation(
      actualStorage.saveSegments
    );

    resumeTask(taskId);
    const task = await waitForTerminal(taskId, before);

    expect(task.status).toBe("completed");

    // 已经成功下载 / 落库的分片不再重复请求
    expect(fetched).toHaveLength(3);
    expect(await countSegments(taskId)).toBe(3);
  });

  it("D1-5 视频轨持久化成功、音轨持久化失败时整体不得完成", async () => {
    const taskId = "d1-5";

    installFetch({
      playlists: {
        [`${BASE}/master.m3u8`]: masterWithAudio(
          "audio.m3u8"
        ),
        [`${BASE}/video.m3u8`]: tsMedia([
          "v0.ts",
          "v1.ts",
          "v2.ts",
        ]),
        [`${BASE}/audio.m3u8`]: tsMedia([
          "a0.ts",
          "a1.ts",
        ]),
      },
    });

    vi.mocked(storage.saveSegments).mockImplementation(
      async (segments) => {
        if (
          segments.some((item) => item.type === "audio")
        ) {
          throw new Error("音轨写入失败");
        }

        return actualStorage.saveSegments(segments);
      }
    );

    startTask(taskId, `${BASE}/master.m3u8`);
    const task = await waitForTerminal(taskId);

    expect(task.status).toBe("failed");
    expect(task.error).toContain("分片持久化失败");

    const stored = await getSegments(taskId);

    // 视频轨已成功落库
    expect(
      stored.filter((item) => item.type === "media")
    ).toHaveLength(3);

    // 音轨写入失败，未落库
    expect(
      stored.filter((item) => item.type === "audio")
    ).toHaveLength(0);
  });

  it("D1-6 持久化失败信息能够展示在 Popup 卡片", async () => {
    const taskId = "d1-6";

    installFetch({
      playlists: {
        [`${BASE}/video.m3u8`]: tsMedia(["s0.ts"]),
      },
    });

    vi.mocked(storage.saveSegments).mockRejectedValue(
      new Error("QuotaExceededError")
    );

    startTask(taskId, `${BASE}/video.m3u8`);
    const task = await waitForTerminal(taskId);

    // Popup 卡片对 failed 状态渲染 `下载失败：${task.error}`
    const html = renderToStaticMarkup(
      createElement(VideoCard, {
        video: {
          id: "v1",
          url: `${BASE}/video.m3u8`,
          kind: "hls",
          sources: ["performance"],
          sizeStatus: "unknown",
          pageTitle: "test",
          detectedAt: 0,
          updatedAt: 0,
        },
        downloading: false,
        onDownload: () => {},
        hlsResults: new Map(),
        selectedVariantUri: null,
        onSelectVariant: () => {},
        onRequestPlaylist: () => {},
        selectedRepresentations: new Map(),
        onSelectRepresentation: () => {},
        onDashTaskAction: () => {},
        downloadTask: task,
        onTaskAction: () => {},
        onLiveRecord: () => {},
        onLiveAction: () => {},
        licenseTier: "member",
      })
    );

    expect(html).toContain("下载失败");
    expect(html).toContain("分片持久化失败");
    expect(html).toContain("已保存的分片已保留");
    expect(html).toContain("QuotaExceededError");
  });

  it("D2.1-6 首次任务元数据写入失败时下载不会启动，可重试", async () => {
    const taskId = "d21-6";
    const fetched: string[] = [];

    installFetch({
      playlists: {
        [`${BASE}/video.m3u8`]: tsMedia(["s0.ts", "s1.ts"]),
      },
      onSegment: (url) => fetched.push(url),
    });

    // 首次写入任务记录失败：此时不能启动下载，否则分片无法归属到任务
    vi.mocked(storage.putTask).mockRejectedValueOnce(
      new Error("QuotaExceededError")
    );

    startTask(taskId, `${BASE}/video.m3u8`);
    const task = await waitForTerminal(taskId);

    // 任务置为失败并给出明确的存储错误
    expect(task.status).toBe("failed");
    expect(task.error).toContain("本地存储");
    expect(task.error).toContain("QuotaExceededError");

    // 未启动下载：没有任何媒体分片请求，存储中也没有孤立分片
    expect(fetched).toHaveLength(0);
    expect(await countSegments(taskId)).toBe(0);

    // 存储恢复后重试：重新初始化存储并完成下载
    resumeTask(taskId);
    const retried = await waitForTerminal(
      taskId,
      taskUpdates(taskId).length
    );

    expect(retried.status).toBe("completed");
    expect(fetched).toHaveLength(2);
    expect(await countSegments(taskId)).toBe(2);
  });
});


describe("V0.3.3-H3 DASH 恢复完成后再处理控制消息", () => {
  function send(message: unknown): Promise<unknown> {
    return new Promise((resolve) => {
      const handled = env.listeners[0]?.(
        message,
        {},
        (response) => resolve(response)
      );
      if (!handled) resolve(undefined);
    });
  }

  it("恢复尚未结束时收到 RESUME，会等待恢复完成而不是返回任务不存在", async () => {
    await putDashTask(
      recordFromDashTask({
        id: "dash-h3-wait-1",
        tabId: 3,
        sourceUrl: "https://cdn.test/h3-wait.mpd",
        status: "paused",
        video: { total: 2, completed: 0, failed: 0, bytes: 0 },
        retries: 0,
        startedAt: 1,
        updatedAt: 2,
      })
    );

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realList = storage.listDashTasks;
    const spy = vi.spyOn(storage, "listDashTasks").mockImplementation(async () => {
      await gate;
      return realList();
    });

    let settled: unknown = "pending";
    const pending = send({
      type: "OFFSCREEN_RESUME_DASH_TASK",
      taskId: "dash-h3-wait-1",
    }).then((response) => {
      settled = response;
      return response;
    });

    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe("pending");

    release();
    const result = (await pending) as { ok?: boolean; error?: string };
    spy.mockRestore();
    expect(String(result?.error ?? "")).not.toContain("任务不存在");
    expect(result?.ok).toBe(true);
  });

  it("恢复失败时返回恢复错误而不是任务不存在", async () => {
    const spy = vi.spyOn(storage, "listDashTasks").mockImplementation(async () => {
      throw new Error("idb listDashTasks failed");
    });

    const result = (await send({
      type: "OFFSCREEN_RESUME_DASH_TASK",
      taskId: "dash-h3-missing-restore",
    })) as { ok?: boolean; error?: string };

    spy.mockRestore();
    expect(result?.ok).toBe(false);
    expect(String(result?.error ?? "")).toContain("DASH 任务恢复失败");
    expect(String(result?.error ?? "")).toContain("idb listDashTasks failed");
    expect(String(result?.error ?? "")).not.toContain("任务不存在");
  });
});

// ---------------------------------------------------------------------------
// MED-1：HLS 仅音频（只解析 EXT-X-MEDIA:TYPE=AUDIO，跳过视频 Variant）
// ---------------------------------------------------------------------------

function startAudioOnlyTask(
  taskId: string,
  sourceUrl: string,
  filenameStem?: string,
  downloadFolder?: string
): void {
  listener()(
    {
      type: "OFFSCREEN_START_TASK",
      taskId,
      tabId: 1,
      sourceUrl,
      filenameStem,
      downloadFolder,
      variantUri: null,
      audioOnly: true,
    } as never,
    {},
    () => {}
  );
}

/**
 * 重新安装 chrome.runtime.sendMessage 替身。
 *
 * `saved` 时对 EXPORT_MERGED_BLOB 返回浏览器落盘成功的回执，
 * 用于验证导出文件名；缺省与文件级替身一致（无回执）。
 */
function installSendMock(exportOutcome: "pending" | "saved"): void {
  vi.mocked(chrome.runtime.sendMessage).mockImplementation((async (
    message: unknown
  ) => {
    env.sent.push(message as BroadcastMessage);

    const type = (message as BroadcastMessage)?.type;

    if (type === "OFFSCREEN_RUNTIME_READY") {
      return { ok: true, documentId: "offscreen-test" };
    }

    if (type === "EXPORT_MERGED_BLOB" && exportOutcome === "saved") {
      return {
        ok: true,
        actualFilename: (message as BroadcastMessage).filename,
      };
    }

    return undefined;
  }) as typeof chrome.runtime.sendMessage);
}

describe("MED-1 HLS 仅音频", () => {
  it("只解析音轨清单并下载音轨分片，不请求任何视频分片", async () => {
    const taskId = "med1-audio-only";
    const fetched: string[] = [];

    installFetch({
      playlists: {
        [`${BASE}/master.m3u8`]: masterWithAudio("audio.m3u8"),
        [`${BASE}/video.m3u8`]: tsMedia(["v0.ts", "v1.ts"]),
        [`${BASE}/audio.m3u8`]: tsMedia(["a0.ts", "a1.ts"]),
      },
      onSegment: (url) => fetched.push(url),
    });

    startAudioOnlyTask(taskId, `${BASE}/master.m3u8`);
    const task = await waitForTerminal(taskId);

    expect(task.status).toBe("completed");
    expect(task.audioOnly).toBe(true);
    // 音轨作为唯一下载目标，不再产生独立的音轨状态
    expect(task.audio).toBeUndefined();
    expect(task.url).toBe(`${BASE}/audio.m3u8`);
    expect(task.total).toBe(2);

    expect(fetched.filter((url) => url.includes("/v")).length).toBe(0);
    expect([...fetched].sort()).toEqual([
      `${BASE}/a0.ts`,
      `${BASE}/a1.ts`,
    ]);
  });

  it("主清单没有 EXT-X-MEDIA 音轨时明确失败，不降级下载视频", async () => {
    const taskId = "med1-no-audio";
    const fetched: string[] = [];

    installFetch({
      playlists: {
        [`${BASE}/master.m3u8`]: [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360",
          "video.m3u8",
        ].join("\n"),
        [`${BASE}/video.m3u8`]: tsMedia(["v0.ts"]),
      },
      onSegment: (url) => fetched.push(url),
    });

    startAudioOnlyTask(taskId, `${BASE}/master.m3u8`);
    const task = await waitForTerminal(taskId);

    expect(task.status).toBe("failed");
    expect(task.error).toContain("没有独立音轨");
    expect(fetched).toHaveLength(0);
    expect(await countSegments(taskId)).toBe(0);
  });

  it("直接给媒体播放列表时拒绝，无法确认是否为纯音频", async () => {
    const taskId = "med1-media-playlist";
    const fetched: string[] = [];

    installFetch({
      playlists: {
        [`${BASE}/audio.m3u8`]: tsMedia(["a0.ts"]),
      },
      onSegment: (url) => fetched.push(url),
    });

    startAudioOnlyTask(taskId, `${BASE}/audio.m3u8`);
    const task = await waitForTerminal(taskId);

    expect(task.status).toBe("failed");
    expect(task.error).toContain("主播放列表");
    expect(fetched).toHaveLength(0);
  });

  it("导出音轨产物使用 .audio.ts 文件名", async () => {
    const taskId = "med1-export";
    const ts = new Uint8Array(188);
    ts[0] = 0x47;

    installFetch({
      playlists: {
        [`${BASE}/master.m3u8`]: masterWithAudio("audio.m3u8"),
        [`${BASE}/video.m3u8`]: tsMedia(["v0.ts"]),
        [`${BASE}/audio.m3u8`]: tsMedia(["a0.ts"]),
      },
      segmentBytes: ts,
    });

    startAudioOnlyTask(taskId, `${BASE}/master.m3u8`, "仅音频标题", "Shows/2026");
    const completed = await waitForTerminal(taskId);
    expect(completed.status).toBe("completed");

    // 原生保存回执：模拟浏览器按请求的文件名落盘
    installSendMock("saved");

    try {
      await new Promise((resolve) => {
        const handled = listener()(
          { type: "OFFSCREEN_MERGE_TASK", taskId },
          {},
          resolve
        );

        if (!handled) resolve(undefined);
      });
    } finally {
      installSendMock("pending");
    }

    const exportMessage = env.sent.find(
      (message) => message.type === "EXPORT_MERGED_BLOB"
    );

    expect(exportMessage?.filename).toBe(
      "Shows/2026/仅音频标题.audio.ts"
    );
    expect(taskUpdates(taskId).at(-1)?.export?.status).toBe("saved");
  });

  it("裸 AAC 音轨按 ADTS 同步字识别并导出 .aac", async () => {
    const taskId = "med4-aac";
    const adts = new Uint8Array(256);
    adts[0] = 0xff;
    adts[1] = 0xf1;

    installFetch({
      playlists: {
        [`${BASE}/master.m3u8`]: masterWithAudio("audio.m3u8"),
        [`${BASE}/video.m3u8`]: tsMedia(["v0.ts"]),
        [`${BASE}/audio.m3u8`]: tsMedia(["a0.aac", "a1.aac"]),
      },
      segmentBytes: adts,
    });

    startAudioOnlyTask(taskId, `${BASE}/master.m3u8`, "裸AAC标题");
    const completed = await waitForTerminal(taskId);
    expect(completed.status).toBe("completed");
    expect(completed.total).toBe(2);

    installSendMock("saved");

    try {
      await new Promise((resolve) => {
        const handled = listener()(
          { type: "OFFSCREEN_MERGE_TASK", taskId },
          {},
          resolve
        );

        if (!handled) resolve(undefined);
      });
    } finally {
      installSendMock("pending");
    }

    const exportMessage = env.sent.find(
      (message) => message.type === "EXPORT_MERGED_BLOB"
    );

    expect(exportMessage?.filename).toBe(
      "VideoDownloader/裸AAC标题.aac"
    );
    const saved = taskUpdates(taskId).at(-1)?.export;
    expect(saved?.status).toBe("saved");
    expect(saved?.integrity).toBe("AAC ADTS 同步字 0xFFF");
    // 音频产物同样记录字节数，供导出对账比对
    expect(saved?.bytes).toBe(512);
  });
});

// ---------------------------------------------------------------------------
// MED-2 / MED-3：DASH 与 MSE 仅音频（只下载 audio Representation）
// ---------------------------------------------------------------------------

const DASH_AUDIO_MPD = `<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number$.m4s"/>
      <Representation id="v0" bandwidth="1000000"/>
    </AdaptationSet>
    <AdaptationSet id="1" contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number$.m4s"/>
      <Representation id="a128" bandwidth="128000"/>
      <Representation id="a256" bandwidth="256000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

function dashTaskUpdates(taskId: string): DashDownloadTask[] {
  return env.sent
    .filter(
      (message) =>
        message.type === "DASH_DOWNLOAD_UPDATED" &&
        (message as { task?: DashDownloadTask }).task?.id === taskId
    )
    .map(
      (message) =>
        (message as unknown as { task: DashDownloadTask }).task
    );
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  throw new Error(`条件未在 ${timeoutMs} ms 内满足`);
}

describe("MED-2/MED-3 DASH 与 MSE 仅音频", () => {
  it("只请求最高码率音频 Representation 的分片并导出音频产物", async () => {
    const taskId = "med2-audio-only";
    const requested: string[] = [];
    const init = concatBytes([ftyp(), audioMoov()]);

    (globalThis as unknown as { fetch: unknown }).fetch = vi.fn(
      async (input: unknown): Promise<Response> => {
        const url = String(input);
        requested.push(url);

        if (url.endsWith(".mpd")) {
          return new Response(DASH_AUDIO_MPD, { status: 200 });
        }

        if (url.endsWith("/init.mp4")) {
          return new Response(
            new Blob([init.buffer as ArrayBuffer]),
            { status: 200 }
          );
        }

        return new Response(
          new Blob([new Uint8Array(16).fill(9)]),
          { status: 200 }
        );
      }
    );

    installSendMock("saved");

    try {
      listener()(
        {
          type: "OFFSCREEN_START_DASH_TASK",
          taskId,
          tabId: 1,
          sourceUrl: `${BASE}/dash/manifest.mpd`,
          filenameStem: "dash 仅音频",
          videoRepresentationId: null,
          audioRepresentationId: null,
          audioOnly: true,
        },
        {},
        () => {}
      );

      await waitFor(
        () =>
          dashTaskUpdates(taskId).some(
            (task) => task.export?.status === "saved"
          )
      );
    } finally {
      installSendMock("pending");
    }

    const task = dashTaskUpdates(taskId).at(-1)!;

    expect(task.status).toBe("completed");
    expect(task.video.total).toBe(0);
    expect(task.audio?.total).toBe(2);
    expect(task.audioRepresentationId).toBe("a256");
    // 视频 Representation 与低码率音频分片都不应被请求
    expect(requested.filter((url) => url.includes("/v0/"))).toEqual([]);
    expect(requested.filter((url) => url.includes("/a128/"))).toEqual([]);

    const exportMessage = env.sent.find(
      (message) => message.type === "EXPORT_MERGED_BLOB"
    );

    expect(exportMessage?.filename).toBe(
      "VideoDownloader/dash 仅音频.m4a"
    );
  });

  it("DASH 清单仅 audio AdaptationSet 时按仅音频命名 .m4a（无需显式 audioOnly）", async () => {
    const taskId = "med4-dash-pure-audio";
    const init = concatBytes([ftyp(), audioMoov()]);
    const pureAudioMpd = `<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet id="1" contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number$.m4s"/>
      <Representation id="a128" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    (globalThis as unknown as { fetch: unknown }).fetch = vi.fn(
      async (input: unknown): Promise<Response> => {
        const url = String(input);

        if (url.endsWith(".mpd")) {
          return new Response(pureAudioMpd, { status: 200 });
        }

        if (url.endsWith("/init.mp4")) {
          return new Response(
            new Blob([init.buffer as ArrayBuffer]),
            { status: 200 }
          );
        }

        return new Response(
          new Blob([new Uint8Array(16).fill(9)]),
          { status: 200 }
        );
      }
    );

    installSendMock("saved");

    try {
      listener()(
        {
          type: "OFFSCREEN_START_DASH_TASK",
          taskId,
          tabId: 1,
          sourceUrl: `${BASE}/dash/audio-only.mpd`,
          filenameStem: "dash 纯音频",
          videoRepresentationId: null,
          audioRepresentationId: null,
          // 不传 audioOnly：纯音频清单也按「本次导出无视频产物」命名
        },
        {},
        () => {}
      );

      await waitFor(
        () =>
          dashTaskUpdates(taskId).some(
            (task) => task.export?.status === "saved"
          )
      );
    } finally {
      installSendMock("pending");
    }

    const task = dashTaskUpdates(taskId).at(-1)!;

    expect(task.status).toBe("completed");
    expect(task.audioOnly).toBeUndefined();
    expect(task.video.total).toBe(0);
    expect(task.audio?.total).toBe(2);

    const exportMessage = env.sent
      .filter((message) => message.type === "EXPORT_MERGED_BLOB")
      .at(-1);

    expect(exportMessage?.filename).toBe(
      "VideoDownloader/dash 纯音频.m4a"
    );
  });

  it("没有音频轨的清单在仅音频模式下直接失败，不请求视频分片", async () => {
    const taskId = "med2-no-audio";
    const requested: string[] = [];

    (globalThis as unknown as { fetch: unknown }).fetch = vi.fn(
      async (input: unknown): Promise<Response> => {
        requested.push(String(input));

        return new Response(
          `<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" media="v-$Number$.m4s"/>
      <Representation id="v0" bandwidth="1000"/>
    </AdaptationSet>
  </Period>
</MPD>`,
          { status: 200 }
        );
      }
    );

    listener()(
      {
        type: "OFFSCREEN_START_DASH_TASK",
        taskId,
        tabId: 1,
        sourceUrl: `${BASE}/dash/video-only.mpd`,
        videoRepresentationId: null,
        audioRepresentationId: null,
        audioOnly: true,
      },
      {},
      () => {}
    );

    await waitFor(
      () =>
        dashTaskUpdates(taskId).some(
          (task) => task.status === "failed"
        )
    );

    const task = dashTaskUpdates(taskId).at(-1)!;

    expect(task.error).toContain("没有音频轨");
    expect(requested).toEqual([`${BASE}/dash/video-only.mpd`]);
  });
});
