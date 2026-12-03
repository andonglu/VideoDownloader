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
  listBindingKeys,
  unifiedStatusHeadline,
  unifiedTaskBindingKey,
  unifiedTaskListKey,
  upsertUnifiedTask,
  wrapDashTask,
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

describe("acceptUnifiedTasks", () => {
  it("接受 GET_ALL_UNIFIED_TASKS 形状的判别联合数组，并按 updatedAt 降序", () => {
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
