import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import { mergeTaskSegments, readVodTsParts } from "./hlsMerger";
import { getTask, putTask, saveSegments } from "./hlsStorage";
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

describe("TS 转封装输入", () => {
  it("从 IndexedDB 逐片按数字索引读取，发现缺片时拒绝", async () => {
    const taskId = nextTaskId("mp4-input");
    await seed("ts", 3, [segment(taskId, "media", 2, "last"), segment(taskId, "media", 0, "first")]);
    const task = (await getTask(taskId))!;
    const parts = readVodTsParts(taskId, task);
    expect(await (await parts.next()).value.text()).toBe("first");
    await expect(parts.next()).rejects.toThrow("序号 1");
    await saveSegments([segment(taskId, "media", 1, "middle")]);
    const ordered: string[] = [];
    for await (const blob of readVodTsParts(taskId, task)) ordered.push(await blob.text());
    expect(ordered).toEqual(["first", "middle", "last"]);
  });
});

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

describe("HLS 独立音轨合并", () => {
  async function seedWithAudio(
    audioFormat: "ts" | "fmp4",
    totalSegments: number,
    segments: StoredHlsSegment[]
  ): Promise<string> {
    const taskId = segments[0].taskId;

    const task: HlsStorageTask = {
      taskId,
      format: "ts",
      totalSegments: 1,
      completedSegments: 1,
      totalBytes: 0,
      createdAt: 0,
      updatedAt: 0,
      audio: {
        format: audioFormat,
        totalSegments,
        completedSegments: segments.filter(
          (item) => item.type === "audio"
        ).length,
        totalBytes: segments.reduce(
          (sum, item) => sum + item.size,
          0
        ),
      },
    };

    await putTask(task);
    await saveSegments(segments);

    return taskId;
  }

  it("音频 TS：按序拼接为独立的音频文件", async () => {
    const taskId = nextTaskId("audio-ts");

    await seedWithAudio("ts", 2, [
      segment(taskId, "audio", 0, "a0"),
      segment(taskId, "audio", 1, "a1"),
    ]);

    const result = await mergeTaskSegments(taskId, "audio");

    expect(result.format).toBe("ts");
    expect(result.segmentCount).toBe(2);
    expect(result.hasInit).toBe(false);
    expect(await result.blob.text()).toBe("a0a1");
  });

  it("音频 fMP4：初始化段在最前，MIME 为 audio/mp4", async () => {
    const taskId = nextTaskId("audio-fmp4");

    await seedWithAudio("fmp4", 1, [
      segment(taskId, "audio-init", 0, "AINIT"),
      segment(taskId, "audio", 0, "a0"),
    ]);

    const result = await mergeTaskSegments(taskId, "audio");

    expect(result.format).toBe("fmp4");
    expect(result.mimeType).toBe("audio/mp4");
    expect(result.hasInit).toBe(true);
    expect(await result.blob.text()).toBe("AINITa0");
  });

  it("音轨分片与视频分片互不干扰", async () => {
    const taskId = nextTaskId("audio-mixed");

    await seedWithAudio("ts", 1, [
      segment(taskId, "media", 0, "V0"),
      segment(taskId, "audio", 0, "A0"),
    ]);

    const video = await mergeTaskSegments(taskId, "video");
    const audio = await mergeTaskSegments(taskId, "audio");

    expect(await video.blob.text()).toBe("V0");
    expect(await audio.blob.text()).toBe("A0");
  });

  it("音频缺片时报错", async () => {
    const taskId = nextTaskId("audio-missing");

    await seedWithAudio("ts", 2, [
      segment(taskId, "audio", 0, "a0"),
    ]);

    await expect(
      mergeTaskSegments(taskId, "audio")
    ).rejects.toThrow(/分片不完整/);
  });

  it("任务没有音轨时报错", async () => {
    const taskId = nextTaskId("no-audio");

    await seed("ts", 1, [
      segment(taskId, "media", 0, "V0"),
    ]);

    await expect(
      mergeTaskSegments(taskId, "audio")
    ).rejects.toThrow(/没有独立音轨/);
  });
});
