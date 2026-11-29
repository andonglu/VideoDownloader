import { describe, expect, it } from "vitest";

import {
  downloadSegments,
  type HlsDownloadProgress,
} from "./hlsDownloader";

function okResponse(bytes: number): Response {
  return new Response(new Blob(["x".repeat(bytes)]), {
    status: 200,
  });
}

describe("HLS 分片下载引擎", () => {
  it("按并发上限下载全部分片", async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    const fetchImpl = (async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);

      await new Promise((resolve) => setTimeout(resolve, 5));

      inFlight -= 1;
      return okResponse(10);
    }) as unknown as typeof fetch;

    const results = await downloadSegments(
      ["a", "b", "c", "d", "e"],
      { concurrency: 2, fetchImpl }
    );

    expect(results).toHaveLength(5);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(maxInFlight).toBe(2);
  });

  it("失败后重试并最终成功", async () => {
    let calls = 0;

    const fetchImpl = (async () => {
      calls += 1;

      if (calls < 3) throw new Error("boom");

      return okResponse(7);
    }) as unknown as typeof fetch;

    const results = await downloadSegments(["seg"], {
      maxRetries: 3,
      retryDelayMs: 0,
      fetchImpl,
    });

    expect(calls).toBe(3);
    expect(results[0].ok).toBe(true);
    expect(results[0].bytes).toBe(7);
    expect(results[0].retries).toBe(2);
  });

  it("超过重试上限后标记失败", async () => {
    const fetchImpl = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const results = await downloadSegments(["seg"], {
      maxRetries: 2,
      retryDelayMs: 0,
      fetchImpl,
    });

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toContain("network down");
  });

  it("HTTP 非 2xx 视为失败", async () => {
    const fetchImpl = (async () =>
      new Response("nope", {
        status: 404,
      })) as unknown as typeof fetch;

    const results = await downloadSegments(["seg"], {
      maxRetries: 0,
      retryDelayMs: 0,
      fetchImpl,
    });

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toContain("404");
  });

  it("进度回调统计成功、失败与重试", async () => {
    const fetchImpl = (async (uri: string) => {
      if (uri === "s3") throw new Error("bad segment");

      return okResponse(10);
    }) as unknown as typeof fetch;

    const progress: HlsDownloadProgress[] = [];

    const results = await downloadSegments(
      ["s1", "s2", "s3"],
      {
        concurrency: 1,
        maxRetries: 1,
        retryDelayMs: 0,
        fetchImpl,
        onProgress: (p) => progress.push({ ...p }),
      }
    );

    expect(results[2].ok).toBe(false);

    expect(progress).toHaveLength(3);
    expect(progress[progress.length - 1]).toEqual({
      total: 3,
      completed: 2,
      failed: 1,
      bytes: 20,
      retries: 1,
    });
  });
});
