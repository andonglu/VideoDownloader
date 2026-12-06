import { createCipheriv } from "node:crypto";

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

  it.each([401, 403])("密钥 HTTP %i 终止当前批次，不重复请求密钥或调度后续分片", async (status) => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      calls.push(String(input));
      return input === "key" ? new Response(null, { status }) : okResponse(16);
    };
    const [first, second] = await downloadSegments([
      { uri: "first", key: { method: "AES-128", uri: "key", iv: "0" } }, "second",
    ], { fetchImpl, concurrency: 1, retryDelayMs: 0 });
    expect(first).toMatchObject({ outcome: "failed", httpStatus: status, retries: 0 });
    expect(second.outcome).toBe("pending");
    expect(calls).toEqual(["first", "key"]);
  });

  it("临时 HTTP 503 可以重试，随后的 HTTP 403 保留状态与实际重试次数", async () => {
    const statuses = [503, 403, 200];
    const [result] = await downloadSegments(["seg"], {
      fetchImpl: async () => new Response(null, { status: statuses.shift() }), retryDelayMs: 0,
    });
    expect(result).toMatchObject({ outcome: "failed", httpStatus: 403, retries: 1 });
    expect(statuses).toEqual([200]);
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

const KEY_URL = "https://cdn.example.com/key.bin";
const IV_HEX = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const AES_KEY = new Uint8Array(
  Buffer.from("000102030405060708090a0b0c0d0e0f", "hex")
);

/** 用 Node 加密，模拟服务端下发的 AES-128-CBC（PKCS7）密文 */
function encryptSegment(plain: string, ivHex: string): Uint8Array<ArrayBuffer> {
  const cipher = createCipheriv(
    "aes-128-cbc",
    Buffer.from(AES_KEY),
    Buffer.from(ivHex, "hex")
  );

  return new Uint8Array(
    Buffer.concat([
      cipher.update(Buffer.from(plain, "utf8")),
      cipher.final(),
    ])
  );
}

describe("HLS 分片下载引擎（AES-128）", () => {
  it("按 EXT-X-KEY 解密分片，结果即为明文", async () => {
    const plain = "0123456789".repeat(10);
    const cipherText = encryptSegment(plain, IV_HEX);

    let keyFetches = 0;

    const fetchImpl = (async (uri: string) => {
      if (uri === KEY_URL) {
        keyFetches += 1;
        return new Response(AES_KEY);
      }

      return new Response(cipherText);
    }) as unknown as typeof fetch;

    const key = {
      method: "AES-128",
      uri: KEY_URL,
      iv: IV_HEX,
    };

    const results = await downloadSegments(
      [
        { uri: "a.ts", key },
        { uri: "b.ts", key },
      ],
      { maxRetries: 0, retryDelayMs: 0, fetchImpl }
    );

    expect(results.every((r) => r.ok)).toBe(true);
    expect(results[0].bytes).toBe(plain.length);
    expect(await results[0].blob?.text()).toBe(plain);
    expect(await results[1].blob?.text()).toBe(plain);

    // 同一密钥地址只请求一次
    expect(keyFetches).toBe(1);
  });

  it("不支持的加密方式判定分片失败", async () => {
    const fetchImpl = (async () =>
      new Response(new Uint8Array(32))) as unknown as typeof fetch;

    const results = await downloadSegments(
      [
        {
          uri: "a.ts",
          key: {
            method: "SAMPLE-AES",
            uri: KEY_URL,
            iv: IV_HEX,
          },
        },
      ],
      { maxRetries: 0, retryDelayMs: 0, fetchImpl }
    );

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toContain("暂不支持 SAMPLE-AES 加密");
  });

  it("AES-128 缺少密钥地址或 IV 时判定失败", async () => {
    const fetchImpl = (async () =>
      new Response(new Uint8Array(32))) as unknown as typeof fetch;

    const results = await downloadSegments(
      [{ uri: "a.ts", key: { method: "AES-128" } }],
      { maxRetries: 0, retryDelayMs: 0, fetchImpl }
    );

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toContain("缺少密钥地址或 IV");
  });
});
