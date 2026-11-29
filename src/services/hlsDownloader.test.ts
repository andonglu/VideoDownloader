import { describe, expect, it } from "vitest";

import {
  downloadSegments,
  type HlsDownloadProgress,
  type SegmentDownloadResult,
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

    // 首次为基线上报，其后每个分片完成各上报一次
    expect(progress).toHaveLength(4);
    expect(progress[0]).toEqual({
      total: 3,
      completed: 0,
      failed: 0,
      bytes: 0,
      retries: 0,
    });
    expect(progress[progress.length - 1]).toEqual({
      total: 3,
      completed: 2,
      failed: 1,
      bytes: 20,
      retries: 1,
    });
  });

  it("按字节范围下载：发送 Range 头并使用 206 响应", async () => {
    let rangeHeader: string | undefined;

    const fetchImpl = (async (
      _uri: string,
      init?: RequestInit
    ) => {
      rangeHeader = (
        init?.headers as Record<string, string>
      )?.Range;

      return new Response(new Blob(["x".repeat(100)]), {
        status: 206,
      });
    }) as unknown as typeof fetch;

    const results = await downloadSegments(
      [{ uri: "all.mp4", range: { start: 200, end: 299 } }],
      { maxRetries: 0, fetchImpl }
    );

    expect(rangeHeader).toBe("bytes=200-299");
    expect(results[0].ok).toBe(true);
    expect(results[0].bytes).toBe(100);
    expect(results[0].range).toEqual({
      start: 200,
      end: 299,
    });
  });

  it("服务器忽略 Range 返回 200 时本地裁剪出字节范围", async () => {
    const full = "0123456789".repeat(100);

    const fetchImpl = (async () =>
      new Response(new Blob([full]), {
        status: 200,
      })) as unknown as typeof fetch;

    const results = await downloadSegments(
      [{ uri: "all.mp4", range: { start: 200, end: 299 } }],
      { maxRetries: 0, fetchImpl }
    );

    expect(results[0].ok).toBe(true);
    expect(results[0].bytes).toBe(100);
    expect(await results[0].blob?.text()).toBe(
      full.slice(200, 300)
    );
  });

  it("字节范围长度不符时判定失败", async () => {
    const fetchImpl = (async () =>
      new Response(new Blob(["x".repeat(10)]), {
        status: 206,
      })) as unknown as typeof fetch;

    const results = await downloadSegments(
      [{ uri: "all.mp4", range: { start: 0, end: 99 } }],
      { maxRetries: 0, fetchImpl }
    );

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toContain("字节范围长度不符");
  });

  it("中断在途请求并标记为 aborted", async () => {
    const controller = new AbortController();

    const fetchImpl = (async (
      _uri: string,
      init?: RequestInit
    ) => {
      const signal = init?.signal as AbortSignal;

      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(
          () => resolve(okResponse(10)),
          1000
        );

        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
    }) as unknown as typeof fetch;

    setTimeout(() => controller.abort(), 5);

    const results = await downloadSegments(["a", "b"], {
      concurrency: 1,
      maxRetries: 0,
      retryDelayMs: 0,
      signal: controller.signal,
      fetchImpl,
    });

    expect(results[0].outcome).toBe("aborted");
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toBe("已中断");
    expect(results[1].outcome).toBe("pending");
  });

  it("续传时跳过已成功的分片", async () => {
    const called: string[] = [];

    const fetchImpl = (async (uri: string) => {
      called.push(uri);
      return okResponse(10);
    }) as unknown as typeof fetch;

    const previous: SegmentDownloadResult[] = [
      {
        uri: "a",
        ok: true,
        bytes: 10,
        retries: 0,
        blob: new Blob(["x".repeat(10)]),
        outcome: "success",
      },
    ];

    const results = await downloadSegments(["a", "b"], {
      maxRetries: 0,
      retryDelayMs: 0,
      fetchImpl,
      previous,
    });

    expect(called).toEqual(["b"]);
    expect(results[0].ok).toBe(true);
    expect(results[1].ok).toBe(true);
    expect(results[1].outcome).toBe("success");
  });

  it("续传时以已有结果作为进度基线", async () => {
    const fetchImpl = (async () =>
      okResponse(10)) as unknown as typeof fetch;

    const progress: HlsDownloadProgress[] = [];

    const previous: SegmentDownloadResult[] = [
      {
        uri: "a",
        ok: true,
        bytes: 10,
        retries: 0,
        blob: new Blob(["x".repeat(10)]),
        outcome: "success",
      },
    ];

    const results = await downloadSegments(["a", "b"], {
      maxRetries: 0,
      retryDelayMs: 0,
      fetchImpl,
      previous,
      onProgress: (p) => progress.push({ ...p }),
    });

    expect(results.every((r) => r.ok)).toBe(true);
    expect(progress[progress.length - 1]).toEqual({
      total: 2,
      completed: 2,
      failed: 0,
      bytes: 20,
      retries: 0,
    });
  });

  it("onSegment 逐片上报结果与下标，且与结果数组是同一对象", async () => {
    const fetchImpl = (async () =>
      okResponse(10)) as unknown as typeof fetch;

    const seen: Array<{
      index: number;
      uri: string;
      outcome: string;
      hasBlob: boolean;
    }> = [];

    const captured: SegmentDownloadResult[] = [];

    const results = await downloadSegments(["a", "b", "c"], {
      concurrency: 1,
      maxRetries: 0,
      retryDelayMs: 0,
      fetchImpl,
      onSegment: (result, index) => {
        captured[index] = result;
        seen.push({
          index,
          uri: result.uri,
          outcome: result.outcome,
          hasBlob: !!result.blob,
        });
      },
    });

    expect(seen).toEqual([
      { index: 0, uri: "a", outcome: "success", hasBlob: true },
      { index: 1, uri: "b", outcome: "success", hasBlob: true },
      { index: 2, uri: "c", outcome: "success", hasBlob: true },
    ]);

    // 回调拿到的是结果数组中的同一对象：置空其 Blob 即真正释放内存
    captured.forEach((result, index) => {
      expect(result).toBe(results[index]);

      result.blob = undefined;
      expect(results[index].blob).toBeUndefined();
    });
  });

  it("onSegment 在失败分片上也会触发", async () => {
    const fetchImpl = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;

    const outcomes: string[] = [];

    await downloadSegments(["a"], {
      maxRetries: 0,
      retryDelayMs: 0,
      fetchImpl,
      onSegment: (result) => {
        outcomes.push(result.outcome);
      },
    });

    expect(outcomes).toEqual(["failed"]);
  });
});
