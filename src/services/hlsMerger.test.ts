import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import { mergeTaskSegments } from "./hlsMerger";
import { putTask, saveSegments } from "./hlsStorage";
import type {
  HlsStorageTask,
  StoredHlsSegment,
  StoredHlsSegmentType,
} from "../types/download";

let seq = 0;

function nextTaskId(label: string): string {
  seq += 1;
  return `m-${label}-${seq}`;
}

function segment(
  taskId: string,
  type: StoredHlsSegmentType,
  index: number,
  text: string
): StoredHlsSegment {
  const blob = new Blob([text]);

  return {
    taskId,
    type,
    index,
    uri: `${type}-${index}.bin`,
    blob,
    size: blob.size,
    downloadedAt: 0,
  };
}

async function seed(
  fmt: "ts" | "fmp4",
  totalSegments: number,
  segments: StoredHlsSegment[]
): Promise<string> {
  const taskId = segments[0].taskId;

  const task: HlsStorageTask = {
    taskId,
    format: fmt,
    totalSegments,
    completedSegments: segments.filter(
      (item) => item.type === "media"
    ).length,
    totalBytes: segments.reduce(
      (sum, item) => sum + item.size,
      0
    ),
    createdAt: 0,
    updatedAt: 0,
  };

  await putTask(task);
  await saveSegments(segments);

  return taskId;
}

describe("HLS 分片合并", () => {
  it("TS：按序拼接为 MPEG-TS", async () => {
    const taskId = nextTaskId("ts");

    await seed("ts", 3, [
      segment(taskId, "media", 0, "aaa"),
      segment(taskId, "media", 1, "bbb"),
      segment(taskId, "media", 2, "ccc"),
    ]);

    const result = await mergeTaskSegments(taskId);

    expect(result.format).toBe("ts");
    expect(result.mimeType).toBe("video/mp2t");
    expect(result.segmentCount).toBe(3);
    expect(result.hasInit).toBe(false);
    expect(result.bytes).toBe(9);
    expect(await result.blob.text()).toBe("aaabbbccc");
  });

  it("fMP4：初始化段在最前，其后按序拼接媒体分片", async () => {
    const taskId = nextTaskId("fmp4");

    await seed("fmp4", 2, [
      segment(taskId, "init", 0, "INIT"),
      segment(taskId, "media", 0, "m0"),
      segment(taskId, "media", 1, "m1"),
    ]);

    const result = await mergeTaskSegments(taskId);

    expect(result.format).toBe("fmp4");
    expect(result.mimeType).toBe("video/mp4");
    expect(result.segmentCount).toBe(2);
    expect(result.hasInit).toBe(true);
    expect(await result.blob.text()).toBe("INITm0m1");
  });

  it("乱序写入后仍按播放顺序合并", async () => {
    const taskId = nextTaskId("order");

    await seed("ts", 3, [
      segment(taskId, "media", 2, "ccc"),
      segment(taskId, "media", 0, "aaa"),
      segment(taskId, "media", 1, "bbb"),
    ]);

    const result = await mergeTaskSegments(taskId);

    expect(await result.blob.text()).toBe("aaabbbccc");
  });

  it("缺片时报错，不产出残缺文件", async () => {
    const taskId = nextTaskId("missing");

    await seed("ts", 3, [
      segment(taskId, "media", 0, "aaa"),
      segment(taskId, "media", 2, "ccc"),
    ]);

    await expect(mergeTaskSegments(taskId)).rejects.toThrow(
      /分片不完整/
    );
  });

  it("fMP4 缺少初始化段时报错", async () => {
    const taskId = nextTaskId("noinit");

    await seed("fmp4", 2, [
      segment(taskId, "media", 0, "m0"),
      segment(taskId, "media", 1, "m1"),
    ]);

    await expect(mergeTaskSegments(taskId)).rejects.toThrow(
      /初始化段/
    );
  });

  it("任务不存在时报错", async () => {
    await expect(
      mergeTaskSegments("m-not-exist")
    ).rejects.toThrow(/不存在/);
  });
});
