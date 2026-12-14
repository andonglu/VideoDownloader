/**
 * V0.3.3-B：统一任务列表接线、绑定键与状态文案。
 */
import { describe, expect, it } from "vitest";

import type { DashDownloadTask } from "../types/dash";
import type { HlsDownloadTask } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import type { UnifiedDownloadTask } from "../types/task";
import {
  acceptUnifiedTasks,
  engineKindLabel,
  filterTaskManagementTasks,
  getTaskManagementStatus,
  latestDirectTasksForTab,
  latestTasksForTab,
  listBindingKeys,
  unifiedStatusHeadline,
  unifiedTaskBindingKey,
  unifiedTaskKindLabel,
  unifiedTaskListKey,
  upsertUnifiedTask,
  wrapDashTask,
  wrapDirectTask,
  wrapHlsTask,
  wrapLiveTask,
} from "./taskListView";

function hlsTask(patch: Partial<HlsDownloadTask> = {}): HlsDownloadTask {
  return {
    id: "dl-hls-1",
    tabId: 3,
    sourceUrl: "https://cdn.test/same.m3u8",
    url: "https://cdn.test/same.m3u8",
    status: "downloading",
    total: 4,
    completed: 1,
    failed: 0,
    bytes: 100,
    retries: 0,
    startedAt: 1_000,
    updatedAt: 2_000,
    ...patch,
  };
}

function dashTask(patch: Partial<DashDownloadTask> = {}): DashDownloadTask {
  return {
    id: "dash-1",
    tabId: 3,
    sourceUrl: "https://cdn.test/movie.mpd",
    status: "downloading",
    video: { total: 10, completed: 4, failed: 0, bytes: 40 },
    audio: { total: 10, completed: 3, failed: 0, bytes: 15 },
    retries: 0,
    startedAt: 1_100,
    updatedAt: 3_000,
    ...patch,
  };
}

function liveTask(patch: Partial<LiveRecordingTask> = {}): LiveRecordingTask {
  return {
    id: "live-1",
    tabId: 8,
    sourceUrl: "https://cdn.test/same.m3u8",
    url: "https://cdn.test/same.m3u8",
    status: "recording",
    kind: "live",
    segments: 6,
    audioSegments: 6,
    bytes: 250,
    lastMediaSequence: 20,
    refreshes: 3,
    retries: 0,
    hasAudio: true,
    startedAt: 900,
    updatedAt: 4_000,
    ...patch,
  };
}

describe("统一列表绑定键", () => {
  it("同一 sourceUrl 的 HLS 与 Live 使用不同绑定键，列表 key 也不相同", () => {
    const hls = wrapHlsTask(hlsTask());
    const live = wrapLiveTask(liveTask());

    expect(hls.task.sourceUrl).toBe(live.task.sourceUrl);
    expect(unifiedTaskBindingKey(hls.kind, hls.task.sourceUrl)).toBe(
      "hls::https://cdn.test/same.m3u8"
    );
    expect(unifiedTaskBindingKey(live.kind, live.task.sourceUrl)).toBe(
      "hls-live::https://cdn.test/same.m3u8"
    );
    expect(unifiedTaskListKey(hls)).toBe("hls:dl-hls-1");
    expect(unifiedTaskListKey(live)).toBe("hls-live:live-1");
    expect(listBindingKeys([hls, live])).toEqual([
      "hls::https://cdn.test/same.m3u8",
      "hls-live::https://cdn.test/same.m3u8",
    ]);
  });
});

describe("全局任务类型文案", () => {
  it("根据恢复的 DASH 轨道标记纯音频，不把空占位或视频任务识别为纯音频", () => {
    const emptyVideo = { total: 0, completed: 0, failed: 0, bytes: 0 };
    const restored = acceptUnifiedTasks([wrapDashTask(dashTask({ video: emptyVideo }))])!;

    expect(unifiedTaskKindLabel(restored[0])).toBe("DASH · 纯音频");
    expect(unifiedTaskKindLabel(wrapDashTask(dashTask()))).toBe("DASH");
    expect(unifiedTaskKindLabel(wrapDashTask(dashTask({ audio: undefined })))).toBe("DASH");
    expect(unifiedTaskKindLabel(wrapDashTask(dashTask({
      status: "queued", video: emptyVideo, audio: undefined,
    })))).toBe("DASH");
    expect(unifiedTaskKindLabel(wrapHlsTask(hlsTask()))).toBe("HLS");
  });
});

describe("当前标签页的直链绑定", () => {
  it("取每个 URL 最新创建的直链任务，不受其他标签页或旧任务更新影响", () => {
    const old = {
      id: "file-old", sourceUrl: "https://cdn.test/movie.mp4", tabId: 3,
      status: "completed" as const, bytes: 10, startedAt: 100, updatedAt: 500,
    };
    const latest = { ...old, id: "file-latest", startedAt: 200, updatedAt: 300 };
    const otherTab = { ...latest, id: "file-other-tab", tabId: 8, startedAt: 600 };
    const otherUrl = { ...latest, id: "file-other-url", sourceUrl: "https://cdn.test/other.mp4" };
    const items = [
      wrapDirectTask(otherTab), wrapDirectTask(latest), wrapDirectTask(old),
      wrapHlsTask(hlsTask({ sourceUrl: latest.sourceUrl })), wrapDirectTask(otherUrl),
    ];

    expect(latestDirectTasksForTab(items, 3)).toEqual(new Map([
      [latest.sourceUrl, latest], [otherUrl.sourceUrl, otherUrl],
    ]));
    expect(latestDirectTasksForTab(items, 8)).toEqual(new Map([[otherTab.sourceUrl, otherTab]]));
    expect(latestDirectTasksForTab(items, null).size).toBe(0);
  });
});

describe("跨标签页卡片任务绑定", () => {
  it("按标签页分别取 HLS / DASH / 直播 / 直链的每个 URL 最新任务", () => {
    const hlsOld = wrapHlsTask(hlsTask({ id: "hls-old", updatedAt: 1_000 }));
    const hlsNew = wrapHlsTask(hlsTask({ id: "hls-new", updatedAt: 5_000 }));
    const dash = wrapDashTask(dashTask());
    const live = wrapLiveTask(liveTask());
    const direct = wrapDirectTask({
      id: "file-1", tabId: 3, sourceUrl: "https://cdn.test/a.mp4",
      status: "downloading", bytes: 1, startedAt: 1, updatedAt: 2,
    });
    const otherTab = wrapHlsTask(hlsTask({
      id: "hls-other", tabId: 8, sourceUrl: "https://cdn.test/other.m3u8",
    }));

    const maps = latestTasksForTab(
      [hlsOld, dash, live, direct, hlsNew, otherTab],
      3
    );

    expect(maps.hls.get(hlsNew.task.sourceUrl)?.id).toBe("hls-new");
    expect(maps.dash.size).toBe(1);
    expect(maps.live.size).toBe(0);
    expect(maps.direct.get("https://cdn.test/a.mp4")?.id).toBe("file-1");

    const other = latestTasksForTab([hlsOld, live, otherTab], 8);
    expect(other.hls.get("https://cdn.test/other.m3u8")?.id).toBe("hls-other");
    expect(other.live.get(live.task.sourceUrl)?.id).toBe(live.task.id);
    expect(latestTasksForTab([hlsOld], null).hls.size).toBe(0);
  });
});

describe("acceptUnifiedTasks", () => {  it("接受 GET_ALL_UNIFIED_TASKS 形状的判别联合数组，并按 updatedAt 降序", () => {
    const hls = wrapHlsTask(hlsTask({ updatedAt: 10 }));
    const live = wrapLiveTask(liveTask({ updatedAt: 30 }));
    const dash = wrapDashTask(dashTask({ updatedAt: 20 }));

    const accepted = acceptUnifiedTasks([hls, live, dash]);

    expect(accepted).not.toBeNull();
    expect(accepted!.map((item) => item.kind)).toEqual([
      "hls-live",
      "dash",
      "hls",
    ]);
    expect(accepted![0].task).toBe(live.task);
  });

  it("非法快照返回 null；脏记录被跳过，Direct 会保留", () => {
    expect(acceptUnifiedTasks(undefined)).toBeNull();
    expect(acceptUnifiedTasks({ tasks: [] })).toBeNull();

    const hls = wrapHlsTask(hlsTask());
    const dirty = { kind: "hls", task: { sourceUrl: "https://x" } };
    const direct = {
      kind: "direct",
      task: {
        id: "file-1",
        tabId: 1,
        sourceUrl: "https://cdn.test/a.mp4",
        status: "downloading",
        bytes: 1,
        startedAt: 1,
        updatedAt: 2,
      },
    };

    const accepted = acceptUnifiedTasks([dirty, direct, hls, null]);

    expect(accepted).toHaveLength(2);
    expect(accepted!.some((item) => item.kind === "direct")).toBe(true);
    expect(accepted!.some((item) => item.kind === "hls")).toBe(true);
    expect(accepted!.map((item) => item.task.id).sort()).toEqual([
      "file-1",
      hls.task.id,
    ].sort());
  });
});

describe("upsertUnifiedTask", () => {
  it("按 kind + id 覆盖，不会让同一 URL 的直播覆盖点播", () => {
    const hls = wrapHlsTask(hlsTask({ updatedAt: 10, completed: 1 }));
    const live = wrapLiveTask(liveTask({ updatedAt: 20 }));
    const hlsLater = wrapHlsTask(
      hlsTask({ updatedAt: 30, completed: 3, status: "paused" })
    );

    let list: UnifiedDownloadTask[] = [];
    list = upsertUnifiedTask(list, hls);
    list = upsertUnifiedTask(list, live);
    list = upsertUnifiedTask(list, hlsLater);

    expect(list).toHaveLength(2);
    expect(list[0]).toBe(hlsLater);
    expect(list[1]).toBe(live);
    expect(list.find((item) => item.kind === "hls")?.task.completed).toBe(3);
    expect(list.find((item) => item.kind === "hls-live")?.task).toBe(live.task);
  });
});

describe("任务管理筛选", () => {
  const saved = { status: "saved", updatedAt: 5 } as const;
  const failed = { status: "failed", updatedAt: 5 } as const;
  const unknown = { status: "unknown", updatedAt: 5 } as const;
  const direct = { id: "file-1", tabId: 3, sourceUrl: "https://cdn.test/a.mp4", bytes: 1, startedAt: 1, updatedAt: 2 };

  it("进行中优先于流媒体保存结果和基础终态", () => {
    for (const item of [
      wrapDirectTask({ ...direct, status: "paused" }),
      wrapHlsTask(hlsTask({ status: "queued", export: unknown })),
      wrapDashTask(dashTask({ status: "downloading", export: saved })),
      wrapLiveTask(liveTask({ status: "recording", export: failed })),
      wrapHlsTask(hlsTask({ status: "canceled", merge: { status: "merging", updatedAt: 5 } })),
      wrapLiveTask(liveTask({ status: "stopped", export: failed, audioExport: { status: "saving", updatedAt: 6 } })),
    ]) {
      expect(getTaskManagementStatus(item)).toBe("in-progress");
    }
  });

  it("区分待保存/确认与明确失败，部分保存不算完成", () => {
    for (const item of [
      wrapHlsTask(hlsTask({ status: "completed" })),
      wrapDashTask(dashTask({ status: "completed", export: unknown })),
      wrapLiveTask(liveTask({ status: "stopped", export: saved })),
      wrapLiveTask(liveTask({ status: "stopped", export: failed, audioExport: unknown })),
      wrapLiveTask(liveTask({ status: "stopped", audioExport: saved })),
    ]) {
      expect(getTaskManagementStatus(item)).toBe("pending-save");
    }
    for (const item of [
      wrapDirectTask({ ...direct, status: "canceled" }),
      wrapHlsTask(hlsTask({ status: "failed" })),
      wrapDashTask(dashTask({ status: "completed", merge: failed })),
      wrapHlsTask(hlsTask({ status: "completed", export: failed })),
      wrapLiveTask(liveTask({ status: "stopped", export: saved, audioExport: failed })),
    ]) {
      expect(getTaskManagementStatus(item)).toBe("failed");
    }
  });

  it("非预期旧状态不会分类为完成", () => {
    const legacyDirect = { kind: "direct", task: { ...direct, status: "legacy" } } as unknown as UnifiedDownloadTask;
    const legacyMerge = { ...failed, status: "legacy" } as unknown as HlsDownloadTask["merge"];
    expect(getTaskManagementStatus(legacyDirect)).toBe("in-progress");
    expect(getTaskManagementStatus(wrapHlsTask(hlsTask({
      status: "completed", export: saved, merge: legacyMerge,
    })))).toBe("pending-save");
  });

  it("按最新快照重算筛选结果，保留顺序和引用，不改变原列表", () => {
    const completed = wrapDirectTask({ ...direct, status: "completed" });
    const pending = wrapDashTask(dashTask({ status: "completed" }));
    const canceled = wrapHlsTask(hlsTask({ status: "canceled" }));
    const active = wrapLiveTask(liveTask());
    const items = [active, pending, completed, canceled];
    expect(filterTaskManagementTasks(items, "all")).toEqual(items);
    expect(filterTaskManagementTasks(items, "in-progress")).toEqual([active]);
    expect(filterTaskManagementTasks(items, "pending-save")).toEqual([pending]);
    expect(filterTaskManagementTasks(items, "completed")).toEqual([completed]);
    expect(filterTaskManagementTasks(items, "failed")).toEqual([canceled]);

    const updated = wrapDashTask(dashTask({ status: "completed", export: saved, updatedAt: 6_000 }));
    const next = upsertUnifiedTask(items, updated);
    const completedItems = filterTaskManagementTasks(next, "completed");
    expect(completedItems).toEqual([updated, completed]);
    expect(completedItems[0]).toBe(updated);
    expect(filterTaskManagementTasks(next, "pending-save")).toEqual([]);
    expect(filterTaskManagementTasks(items, "pending-save")[0]).toBe(pending);
  });
});

describe("状态文案按引擎区分", () => {
  it("直播运行中是「录制中」，点播与 DASH 是「下载中」", () => {
    const live = wrapLiveTask(liveTask({ status: "recording" }));
    const observing = wrapLiveTask(liveTask({ id: "live-2", status: "observing" }));
    const hls = wrapHlsTask(hlsTask({ status: "downloading" }));
    const dash = wrapDashTask(dashTask({ status: "downloading" }));

    expect(engineKindLabel("hls-live")).toBe("直播");
    expect(engineKindLabel("hls")).toBe("HLS");
    expect(engineKindLabel("dash")).toBe("DASH");

    expect(unifiedStatusHeadline(live)).toBe("录制中");
    expect(unifiedStatusHeadline(observing)).toBe("录制中");
    expect(unifiedStatusHeadline(hls)).toBe("下载中");
    expect(unifiedStatusHeadline(dash)).toBe("下载中");

    expect(unifiedStatusHeadline(live)).not.toBe("下载中");
    expect(unifiedStatusHeadline(observing)).not.toContain("下载");
  });

  it("直播停止后是「录制已停止」，合并中优先显示「正在合并」", () => {
    const stopped = wrapLiveTask(liveTask({ status: "stopped", updatedAt: 5 }));
    const merging = wrapLiveTask(
      liveTask({
        id: "live-merge",
        status: "stopped",
        merge: { status: "merging", updatedAt: 6 },
      })
    );

    expect(unifiedStatusHeadline(stopped)).toBe("录制已停止");
    expect(unifiedStatusHeadline(merging)).toBe("正在合并");
  });
});
