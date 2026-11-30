/**
 * V0.2.5-D2 跨运行环境任务恢复：纯函数层测试。
 *
 * 覆盖恢复的核心判定逻辑（不含网络与 IndexedDB）：
 * - D2-6 视频轨与独立音轨同时恢复；
 * - D2-8 缺少部分分片时校正进度；
 * - D2-9 已取消任务不恢复；
 * - 初始化段（EXT-X-MAP）与 BYTERANGE 计划完整恢复；
 * - 旧记录（无分片计划）兼容为「仅可合并 / 导出」。
 */
import { describe, expect, it } from "vitest";

import {
  normalizeStatus,
  rebuildRuntimeData,
  rebuildTaskSnapshot,
} from "./hlsRecovery";
import type {
  HlsStorageTask,
  StoredHlsSegment,
  StoredHlsSegmentType,
  StoredTrackPlan,
} from "../types/download";

function plan(uris: string[], init?: string): StoredTrackPlan {
  return {
    init: init ? { uri: init } : undefined,
    segments: uris.map((uri) => ({ uri })),
  };
}

function segment(
  taskId: string,
  type: StoredHlsSegmentType,
  index: number,
  uri: string,
  size: number
): StoredHlsSegment {
  return {
    taskId,
    type,
    index,
    uri,
    blob: new Blob([new Uint8Array(size)]),
    size,
    downloadedAt: Date.now(),
  };
}

function record(
  taskId: string,
  patch: Partial<HlsStorageTask> = {}
): HlsStorageTask {
  return {
    taskId,
    format: "ts",
    totalSegments: 0,
    completedSegments: 0,
    totalBytes: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...patch,
  };
}

describe("V0.2.5-D2 恢复纯函数", () => {
  it("D2-8 缺少部分分片时以实际分片校正进度", () => {
    const taskId = "d2-8";

    // 摘要虚高（声称 5/5 完成），实际只落库 3 片且缺 2、4
    const rec = record(taskId, {
      status: "downloading",
      totalSegments: 5,
      completedSegments: 5,
      totalBytes: 9_999,
      plan: plan(["s0", "s1", "s2", "s3", "s4"]),
    });

    const segments = [
      segment(taskId, "media", 0, "s0", 10),
      segment(taskId, "media", 1, "s1", 20),
      segment(taskId, "media", 3, "s3", 30),
    ];

    // 下载中 → 重启后转为可续传的「已暂停」
    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    // 完成数 / 字节数以实际落库分片为准，而非摘要
    expect(snapshot.completed).toBe(3);
    expect(snapshot.total).toBe(5);
    expect(snapshot.bytes).toBe(60);
    expect(snapshot.status).toBe("paused");
  });

  it("D2-9 已取消任务归一化为 canceled（调用方据此不恢复）", () => {
    const rec = record("d2-9", {
      status: "canceled",
      totalSegments: 2,
      plan: plan(["s0", "s1"]),
    });

    expect(normalizeStatus(rec, [])).toBe("canceled");
    expect(normalizeStatus(rec, [
      segment("d2-9", "media", 0, "s0", 1),
      segment("d2-9", "media", 1, "s1", 1),
    ])).toBe("canceled");
  });

  it("D2-6 视频轨与独立音轨同时恢复，两者完成状态独立计算", () => {
    const taskId = "d2-6";

    const rec = record(taskId, {
      status: "paused",
      format: "ts",
      totalSegments: 2,
      plan: plan(["v0", "v1"]),
      audio: {
        format: "ts",
        totalSegments: 2,
        completedSegments: 0,
        totalBytes: 0,
        url: "https://cdn.test/audio.m3u8",
        rendition: { groupId: "aac", name: "zh", language: "zh" },
        plan: plan(["a0", "a1"]),
      },
    });

    const segments = [
      segment(taskId, "media", 0, "v0", 5),
      segment(taskId, "audio", 0, "a0", 6),
    ];

    const data = rebuildRuntimeData(rec, segments);

    expect(data).not.toBeNull();

    // 视频轨：0 已落库、1 待下载
    expect(data?.plan.segments.map((item) => item.uri)).toEqual([
      "v0",
      "v1",
    ]);
    expect(data?.results[0].ok).toBe(true);
    expect(data?.results[0].bytes).toBe(5);
    expect(data?.results[1].ok).toBe(false);

    // 音轨：独立计算，同样 0 已落库、1 待下载
    expect(data?.audioUrl).toBe("https://cdn.test/audio.m3u8");
    expect(data?.audioRendition?.name).toBe("zh");
    expect(data?.audioPlan?.segments.map((item) => item.uri)).toEqual([
      "a0",
      "a1",
    ]);
    expect(data?.audioResults[0].ok).toBe(true);
    expect(data?.audioResults[0].bytes).toBe(6);
    expect(data?.audioResults[1].ok).toBe(false);
  });

  it("初始化段（EXT-X-MAP）与 BYTERANGE 计划完整恢复", () => {
    const taskId = "d2-init";

    const rec = record(taskId, {
      status: "paused",
      format: "fmp4",
      totalSegments: 2,
      plan: {
        init: { uri: "init.mp4", range: { start: 0, end: 999 } },
        segments: [
          { uri: "f.mp4", range: { start: 1_000, end: 1_999 } },
          { uri: "f.mp4", range: { start: 2_000, end: 2_999 } },
        ],
      },
    });

    const segments = [
      segment(taskId, "init", 0, "init.mp4", 1_000),
    ];

    const data = rebuildRuntimeData(rec, segments);

    // 初始化段已落库，续传时不再重复下载
    expect(data?.init?.ok).toBe(true);
    expect(data?.init?.bytes).toBe(1_000);
    expect(data?.plan.init?.range).toEqual({
      start: 0,
      end: 999,
    });

    // BYTERANGE 计划完整保留
    expect(data?.results[0].range).toEqual({
      start: 1_000,
      end: 1_999,
    });
    expect(data?.results[1].range).toEqual({
      start: 2_000,
      end: 2_999,
    });
  });

  it("旧版本记录缺少分片计划时退化为仅可合并 / 导出", () => {
    const rec = record("d2-legacy", {
      totalSegments: 1,
      completedSegments: 1,
    });

    expect(rebuildRuntimeData(rec, [])).toBeNull();
  });
});
