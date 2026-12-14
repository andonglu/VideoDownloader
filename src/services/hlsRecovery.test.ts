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

/**
 * V0.2.5-D2.1 初始化段与分片完整性校验。
 *
 * isComplete 原先只统计媒体分片数，会把「缺少 EXT-X-MAP 初始化段」或
 * 「分片下标不连续 / URI 不匹配」的 fMP4 任务误判为已完成。这里覆盖补强后
 * 的判定，以及正常 TS / fMP4 任务不受影响。
 */
describe("V0.2.5-D2.1 初始化段与分片完整性校验", () => {
  it("D2.1-2 fMP4 视频媒体分片齐全但缺少 init 时不得标记完成", () => {
    const taskId = "d21-2";

    const rec = record(taskId, {
      status: "completed",
      format: "fmp4",
      totalSegments: 2,
      plan: plan(["f0.mp4", "f1.mp4"], "init.mp4"),
    });

    // 媒体分片齐全，但没有 type=init 记录
    const segments = [
      segment(taskId, "media", 0, "f0.mp4", 10),
      segment(taskId, "media", 1, "f1.mp4", 10),
    ];

    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    // 已完成任务降级为「已暂停」，并提示缺失原因
    expect(snapshot.status).toBe("paused");
    expect(snapshot.error).toContain("视频轨");
    expect(snapshot.error).toContain("初始化段");
  });

  it("D2.1-3 fMP4 独立音轨分片齐全但缺少 audio-init 时不得标记完成", () => {
    const taskId = "d21-3";

    const rec = record(taskId, {
      status: "completed",
      format: "fmp4",
      totalSegments: 1,
      plan: plan(["v0.mp4"], "vinit.mp4"),
      audio: {
        format: "fmp4",
        totalSegments: 1,
        completedSegments: 1,
        totalBytes: 10,
        url: "https://cdn.test/audio.m3u8",
        rendition: { groupId: "aac", name: "zh" },
        plan: plan(["a0.mp4"], "ainit.mp4"),
      },
    });

    // 视频轨完整，音轨媒体分片齐全但缺 audio-init
    const segments = [
      segment(taskId, "init", 0, "vinit.mp4", 10),
      segment(taskId, "media", 0, "v0.mp4", 10),
      segment(taskId, "audio", 0, "a0.mp4", 10),
    ];

    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    expect(snapshot.status).toBe("paused");
    expect(snapshot.error).toContain("音轨");
    expect(snapshot.error).toContain("初始化段");
  });

  it("D2.1-4 媒体分片索引不连续时不得标记完成", () => {
    const taskId = "d21-4";

    const rec = record(taskId, {
      status: "completed",
      totalSegments: 3,
      plan: plan(["s0.ts", "s1.ts", "s2.ts"]),
    });

    // 缺少 index=1，另有一个超出计划的 index=3
    const segments = [
      segment(taskId, "media", 0, "s0.ts", 10),
      segment(taskId, "media", 2, "s2.ts", 10),
      segment(taskId, "media", 3, "s3.ts", 10),
    ];

    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    expect(snapshot.status).toBe("paused");
    expect(snapshot.error).toContain("不连续");
  });

  it("D2.1-5 持久化分片与计划 URI 不匹配时不得错误跳过下载", () => {
    const taskId = "d21-5";

    const rec = record(taskId, {
      status: "completed",
      totalSegments: 2,
      plan: plan([
        "https://cdn.test/s0.ts",
        "https://cdn.test/s1.ts",
      ]),
    });

    // 下标齐全，但 URI 是旧计划的地址
    const segments = [
      segment(taskId, "media", 0, "https://cdn.test/old0.ts", 10),
      segment(taskId, "media", 1, "https://cdn.test/old1.ts", 10),
    ];

    // 不能把地址不一致的过期分片当作已下载（否则会错误跳过下载）
    const data = rebuildRuntimeData(rec, segments);

    expect(data?.results[0].ok).toBe(false);
    expect(data?.results[1].ok).toBe(false);

    // 也不能据此判定任务已完成
    expect(normalizeStatus(rec, segments)).toBe("paused");
  });

  it("D2.1-2b 视频 init URI 与计划不一致时不得标记完成，且恢复时视为需重新下载", () => {
    const taskId = "d21-2b";

    const rec = record(taskId, {
      status: "completed",
      format: "fmp4",
      totalSegments: 2,
      plan: plan(["f0.mp4", "f1.mp4"], "init.mp4"),
    });

    // 存在 type=init 记录，但地址是旧计划的（不是 init.mp4）
    const segments = [
      segment(taskId, "init", 0, "old-init.mp4", 10),
      segment(taskId, "media", 0, "f0.mp4", 10),
      segment(taskId, "media", 1, "f1.mp4", 10),
    ];

    // 存在初始化段记录不代表完整：地址不一致同样不能判定完成
    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    expect(snapshot.status).toBe("paused");
    expect(snapshot.error).toContain("视频轨");
    expect(snapshot.error).toContain("初始化段");

    // 恢复时错误的初始化段不能被标记为 success，应重新下载
    const data = rebuildRuntimeData(rec, segments);

    expect(data?.init).toBeUndefined();
    expect(data?.results.every((item) => item.ok)).toBe(true);
  });

  it("D2.1-3b 音轨 audio-init URI 与计划不一致时不得标记完成，且恢复时视为需重新下载", () => {
    const taskId = "d21-3b";

    const rec = record(taskId, {
      status: "completed",
      format: "fmp4",
      totalSegments: 1,
      plan: plan(["v0.mp4"], "vinit.mp4"),
      audio: {
        format: "fmp4",
        totalSegments: 1,
        completedSegments: 1,
        totalBytes: 10,
        url: "https://cdn.test/audio.m3u8",
        rendition: { groupId: "aac", name: "zh" },
        plan: plan(["a0.mp4"], "ainit.mp4"),
      },
    });

    // 视频轨完整；音轨存在 audio-init 记录，但地址是旧计划的
    const segments = [
      segment(taskId, "init", 0, "vinit.mp4", 10),
      segment(taskId, "media", 0, "v0.mp4", 10),
      segment(taskId, "audio-init", 0, "old-ainit.mp4", 10),
      segment(taskId, "audio", 0, "a0.mp4", 10),
    ];

    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    expect(snapshot.status).toBe("paused");
    expect(snapshot.error).toContain("音轨");
    expect(snapshot.error).toContain("初始化段");

    // 恢复时错误的音轨初始化段不能被标记为 success，应重新下载
    const data = rebuildRuntimeData(rec, segments);

    expect(data?.audioInit).toBeUndefined();
    expect(data?.audioResults.every((item) => item.ok)).toBe(true);
  });

  it("D2.1-7 正常 TS 任务恢复不受影响", () => {
    const taskId = "d21-7";

    const rec = record(taskId, {
      status: "completed",
      format: "ts",
      totalSegments: 2,
      completedSegments: 2,
      plan: plan([
        "https://cdn.test/s0.ts",
        "https://cdn.test/s1.ts",
      ]),
    });

    const segments = [
      segment(taskId, "media", 0, "https://cdn.test/s0.ts", 10),
      segment(taskId, "media", 1, "https://cdn.test/s1.ts", 20),
    ];

    expect(normalizeStatus(rec, segments)).toBe("completed");

    const data = rebuildRuntimeData(rec, segments);

    expect(data?.results.every((item) => item.ok)).toBe(true);
  });

  it("D2.1-8 正常 fMP4 视频与音轨恢复不受影响", () => {
    const taskId = "d21-8";

    const rec = record(taskId, {
      status: "completed",
      format: "fmp4",
      totalSegments: 2,
      plan: plan(
        ["https://cdn.test/v0.m4s", "https://cdn.test/v1.m4s"],
        "https://cdn.test/init.mp4"
      ),
      audio: {
        format: "fmp4",
        totalSegments: 1,
        completedSegments: 1,
        totalBytes: 10,
        url: "https://cdn.test/audio.m3u8",
        rendition: { groupId: "aac", name: "zh" },
        plan: plan(
          ["https://cdn.test/a0.m4s"],
          "https://cdn.test/ainit.mp4"
        ),
      },
    });

    const segments = [
      segment(taskId, "init", 0, "https://cdn.test/init.mp4", 10),
      segment(taskId, "media", 0, "https://cdn.test/v0.m4s", 10),
      segment(taskId, "media", 1, "https://cdn.test/v1.m4s", 10),
      segment(
        taskId,
        "audio-init",
        0,
        "https://cdn.test/ainit.mp4",
        10
      ),
      segment(taskId, "audio", 0, "https://cdn.test/a0.m4s", 10),
    ];

    expect(normalizeStatus(rec, segments)).toBe("completed");

    const data = rebuildRuntimeData(rec, segments);

    expect(data?.init?.ok).toBe(true);
    expect(data?.audioInit?.ok).toBe(true);
    expect(data?.results.every((item) => item.ok)).toBe(true);
    expect(data?.audioResults.every((item) => item.ok)).toBe(true);
  });
});

/**
 * V0.2.5-D2.2 初始化段数据有效性。
 *
 * 记录存在但 Blob 缺失 / 为空 / 与 size 不一致时都属于损坏数据，
 * 不能被当作有效初始化段；同时普通 TS 任务不得因此被误判为不完整。
 */
describe("V0.2.5-D2.2 初始化段数据有效性", () => {
  it("D2.2-B1 视频 init 记录存在但 Blob 缺失时不得标记完成，且恢复时需重新下载", () => {
    const taskId = "d22-b1";

    const rec = record(taskId, {
      status: "completed",
      format: "fmp4",
      totalSegments: 1,
      plan: plan(["f0.mp4"], "init.mp4"),
    });

    // 记录存在，但 Blob 字段损坏（空引用）
    const segments = [
      {
        ...segment(taskId, "init", 0, "init.mp4", 10),
        blob: undefined as unknown as Blob,
      },
      segment(taskId, "media", 0, "f0.mp4", 10),
    ];

    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    expect(snapshot.status).toBe("paused");
    expect(snapshot.error).toContain("视频轨");
    expect(snapshot.error).toContain("初始化段");

    // 损坏的初始化段不能被标记为 success，应重新下载
    const data = rebuildRuntimeData(rec, segments);

    expect(data?.init).toBeUndefined();
    expect(data?.results.every((item) => item.ok)).toBe(true);
  });

  it("D2.2-B2 视频 init 为空 Blob（0 字节）时不得标记完成", () => {
    const taskId = "d22-b2";

    const rec = record(taskId, {
      status: "completed",
      format: "fmp4",
      totalSegments: 1,
      plan: plan(["f0.mp4"], "init.mp4"),
    });

    // 空 Blob：size 为 0
    const segments = [
      segment(taskId, "init", 0, "init.mp4", 0),
      segment(taskId, "media", 0, "f0.mp4", 10),
    ];

    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    expect(snapshot.status).toBe("paused");
    expect(snapshot.error).toContain("初始化段");

    expect(rebuildRuntimeData(rec, segments)?.init).toBeUndefined();
  });

  it("D2.2-B3 音轨 audio-init 为空 Blob 时不得标记完成", () => {
    const taskId = "d22-b3";

    const rec = record(taskId, {
      status: "completed",
      format: "fmp4",
      totalSegments: 1,
      plan: plan(["v0.mp4"], "vinit.mp4"),
      audio: {
        format: "fmp4",
        totalSegments: 1,
        completedSegments: 1,
        totalBytes: 10,
        url: "https://cdn.test/audio.m3u8",
        rendition: { groupId: "aac", name: "zh" },
        plan: plan(["a0.mp4"], "ainit.mp4"),
      },
    });

    // 视频轨完整；音轨初始化段为空 Blob
    const segments = [
      segment(taskId, "init", 0, "vinit.mp4", 10),
      segment(taskId, "media", 0, "v0.mp4", 10),
      segment(taskId, "audio-init", 0, "ainit.mp4", 0),
      segment(taskId, "audio", 0, "a0.mp4", 10),
    ];

    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    expect(snapshot.status).toBe("paused");
    expect(snapshot.error).toContain("音轨");
    expect(snapshot.error).toContain("初始化段");

    const data = rebuildRuntimeData(rec, segments);

    // 视频轨仍正常，音轨初始化段因数据无效而需重新下载
    expect(data?.init?.ok).toBe(true);
    expect(data?.audioInit).toBeUndefined();
  });

  it("D2.2-B4 初始化段 Blob 字节数与记录 size 不一致时不得标记完成", () => {
    const taskId = "d22-b4";

    const rec = record(taskId, {
      status: "completed",
      format: "fmp4",
      totalSegments: 1,
      plan: plan(["f0.mp4"], "init.mp4"),
    });

    // Blob 实际 4 字节，记录却声称 10 字节
    const segments = [
      {
        ...segment(taskId, "init", 0, "init.mp4", 10),
        blob: new Blob([new Uint8Array(4)]),
      },
      segment(taskId, "media", 0, "f0.mp4", 10),
    ];

    expect(normalizeStatus(rec, segments)).toBe("paused");

    const snapshot = rebuildTaskSnapshot(rec, segments);

    expect(snapshot.status).toBe("paused");
    expect(snapshot.error).toContain("初始化段");

    expect(rebuildRuntimeData(rec, segments)?.init).toBeUndefined();
  });

  it("D2.2-B5 普通 TS 任务不引入初始化段要求，恢复不受影响", () => {
    const taskId = "d22-b5";

    const rec = record(taskId, {
      status: "completed",
      format: "ts",
      totalSegments: 3,
      completedSegments: 3,
      plan: plan(["s0.ts", "s1.ts", "s2.ts"]),
    });

    // 无 EXT-X-MAP，只有媒体分片，且带真实字节
    const segments = [
      segment(taskId, "media", 0, "s0.ts", 8),
      segment(taskId, "media", 1, "s1.ts", 12),
      segment(taskId, "media", 2, "s2.ts", 16),
    ];

    expect(normalizeStatus(rec, segments)).toBe("completed");

    const data = rebuildRuntimeData(rec, segments);

    // TS 本就无初始化段，这不构成「缺失」
    expect(data?.init).toBeUndefined();
    expect(data?.results.every((item) => item.ok)).toBe(true);
    expect(data?.results.map((item) => item.bytes)).toEqual([
      8, 12, 16,
    ]);
  });

  it("CORE-6 恢复时沿用 audioOnly 与下载目录，旧记录缺省不报错", () => {
    const taskId = "core6-audio-only";

    const rec = record(taskId, {
      status: "paused",
      format: "ts",
      totalSegments: 1,
      completedSegments: 1,
      audioOnly: true,
      downloadFolder: "Shows/2026",
      plan: plan(["a0.ts"]),
    });
    const segments = [segment(taskId, "media", 0, "a0.ts", 8)];

    expect(rebuildTaskSnapshot(rec, segments)).toMatchObject({
      audioOnly: true,
      downloadFolder: "Shows/2026",
      filenameStem: rec.filenameStem,
    });

    const legacy = rebuildTaskSnapshot(record(`${taskId}-legacy`, {
      status: "paused",
      format: "ts",
      totalSegments: 1,
      completedSegments: 1,
      plan: plan(["s0.ts"]),
    }), [segment(`${taskId}-legacy`, "media", 0, "s0.ts", 8)]);

    expect(legacy.audioOnly).toBeUndefined();
    expect(legacy.downloadFolder).toBeUndefined();
  });
});
