/**
 * HLS 分片下载引擎。
 *
 * 负责：并发下载、字节范围下载、AES-128 解密、失败重试、进度统计、中断
 * （暂停/取消）。不负责：播放列表解析、分片合并、文件落盘。
 *
 * 通过 `signal` 支持中断：暂停或取消时终止在途请求并停止调度，
 * 已经下载完成的分片会被保留，续传时通过 `previous` 跳过它们。
 */
import {
  decryptAes128,
  fetchAes128Key,
  type HlsKeyBytes,
} from "./hlsDecrypt";
import {
  decryptCencFragment,
  type TrackEncryption,
} from "./cencDecrypt";
import { isMediaAccessDenied, mediaHttpStatus, MediaHttpError } from "./mediaRequest";

/** 字节范围（含首含尾） */
export interface DownloadByteRange {
  /** 起始字节（含） */
  start: number;

  /** 结束字节（含） */
  end: number;
}

/** 分片加密信息；支持整段 AES-128 与 SAMPLE-AES-CTR（CENC） */
export interface DownloadSegmentKey {
  /** 加密方式 */
  method: string;

  /** 密钥地址 */
  uri?: string;

  /** 归一化后的 16 字节 IV（hex）；仅 AES-128 使用 */
  iv?: string;
}

export interface StrictRangeIdentity {
  totalLength: number;
  strongETag?: string;
}

/** 单个待下载片段 */
export interface DownloadSegmentSpec {
  /** 片段地址 */
  uri: string;

  /** 字节范围；不提供时下载整个资源 */
  range?: DownloadByteRange;

  /** 仅 DASH SegmentBase：禁止降级为整文件，并核对索引阶段的资源身份。 */
  strictRange?: StrictRangeIdentity;

  /** 加密信息；未加密时省略 */
  key?: DownloadSegmentKey;
}

/** 兼容简写：直接传 URI 字符串表示下载整个资源 */
export type DownloadSegmentInput = string | DownloadSegmentSpec;

/** 单个分片的完成情况 */
export type SegmentOutcome =
  /** 尚未尝试 */
  | "pending"
  /** 下载成功 */
  | "success"
  /** 重试耗尽后仍然失败 */
  | "failed"
  /** 被中断（暂停或取消） */
  | "aborted";

export interface HlsDownloadProgress {
  /** 分片总数 */
  total: number;

  /** 已成功下载的分片数 */
  completed: number;

  /** 最终失败的分片数 */
  failed: number;

  /** 累计下载字节数 */
  bytes: number;

  /** 累计重试次数 */
  retries: number;
}

export interface SegmentDownloadResult {
  /** 分片地址 */
  uri: string;

  /** 该分片请求的字节范围（若为整段资源则省略） */
  range?: DownloadByteRange;

  /** 是否下载成功 */
  ok: boolean;

  /** 下载字节数 */
  bytes: number;

  /** 该分片累计重试次数 */
  retries: number;

  /** 成功时的分片内容 */
  blob?: Blob;

  /** 失败或中断原因 */
  error?: string;

  /** 收到 HTTP 错误响应时的原始状态码 */
  httpStatus?: number;

  /** 完成情况分类，便于续传时区分 */
  outcome: SegmentOutcome;
}

export interface DownloadSegmentsOptions {
  /** 并发数，默认 4 */
  concurrency?: number;

  /** 每个分片的最大重试次数，默认 3 */
  maxRetries?: number;

  /** 重试基础退避时间（毫秒），默认 800 */
  retryDelayMs?: number;

  /** 单个分片的请求超时（毫秒），默认 20000 */
  timeoutMs?: number;

  /** 可注入的 fetch，便于测试 */
  fetchImpl?: typeof fetch;

  /** 进度回调，每次分片完成后触发 */
  onProgress?: (progress: HlsDownloadProgress) => void;

  /**
   * 单个分片落到终态（成功 / 失败 / 中断）时触发。
   *
   * 区别于 onProgress：这里能拿到该分片本身与它在结果数组中的下标，
   * 便于调用方对成功的分片做增量持久化。
   * 回调同步执行，不应在其中做耗时操作。
   */
  onSegment?: (
    result: SegmentDownloadResult,
    index: number
  ) => void;

  /** 中断信号：暂停/取消时终止在途请求与后续调度 */
  signal?: AbortSignal;

  /** 已有结果（续传）：ok 的分片会直接保留并跳过 */
  previous?: SegmentDownloadResult[];

  /**
   * SAMPLE-AES-CTR 初始化段解析出的各轨道加密参数（按 track_ID）。
   * 分片声明 SAMPLE-AES-CTR 时据此逐样本解密。
   */
  cenc?: Map<number, TrackEncryption>;
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 800;
const DEFAULT_TIMEOUT_MS = 20_000;

/** 可被中断的休眠：中断时立即返回，由调用方判断是否继续 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    const onAbort = () => {
      cleanup();
      resolve();
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    signal?.addEventListener("abort", onAbort, {
      once: true,
    });
  });
}

export async function fetchStrictByteRange(
  uri: string,
  range: DownloadByteRange,
  options: {
    identity?: StrictRangeIdentity;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<{ blob: Blob; identity: StrictRangeIdentity }> {
  const { start, end } = range;
  const expected = end - start + 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      !Number.isSafeInteger(expected) || start < 0 || start > end) {
    throw new Error("DASH 字节范围无效");
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.throwIfAborted();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const headers: Record<string, string> = { Range: `bytes=${start}-${end}` };
  if (options.identity?.strongETag) headers["If-Match"] = options.identity.strongETag;

  try {
    const response = await (options.fetchImpl ?? fetch)(uri, {
      method: "GET", credentials: "include", redirect: "follow", cache: "no-store",
      headers, signal: controller.signal,
    });
    const fail = (reason: string): never => {
      void response.body?.cancel().catch(() => {});
      throw new MediaHttpError(response.status, `DASH 字节范围 ${start}-${end}：HTTP ${response.status}，${reason}`);
    };
    if (response.status !== 206) fail("必须返回 206");
    const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get("Content-Range") ?? "");
    const totalLength = Number(contentRange?.[3]);
    if (!contentRange || Number(contentRange[1]) !== start || Number(contentRange[2]) !== end ||
        !Number.isSafeInteger(totalLength) || totalLength <= end) fail("Content-Range 不符");
    if (options.identity && totalLength !== options.identity.totalLength) fail("资源总长度已变化");
    const etag = response.headers.get("ETag") ?? "";
    const strongETag = /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag) ? etag : undefined;
    if (options.identity?.strongETag && strongETag !== options.identity.strongETag) fail("强 ETag 不符");

    const reader = response.body?.getReader();
    const parts: BlobPart[] = [];
    let received = 0;
    if (reader) {
      try {
        while (true) {
          controller.signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          if (received > expected) {
            void reader.cancel().catch(() => {});
            throw new MediaHttpError(206, `DASH 字节范围 ${start}-${end}：HTTP 206，正文长度超出 ${expected}`);
          }
          parts.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    controller.signal.throwIfAborted();
    if (received !== expected) fail(`正文长度不符：期望 ${expected}，实际 ${received}`);
    return { blob: new Blob(parts), identity: { totalLength, strongETag } };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * 下载单个片段，超时或非 2xx 时抛出异常。
 *
 * 指定字节范围时发送 Range 头：服务器返回 206 则直接使用；
 * 若服务器忽略 Range 返回 200，则在本地裁剪出所需范围。
 */
async function fetchSegmentBlob(
  spec: DownloadSegmentSpec,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Blob> {
  if (spec.strictRange) {
    if (!spec.range) throw new Error("DASH SegmentBase 分片缺少字节范围");
    return (await fetchStrictByteRange(spec.uri, spec.range, {
      identity: spec.strictRange, fetchImpl, timeoutMs, signal,
    })).blob;
  }
  const controller = new AbortController();

  const onAbort = () => controller.abort();

  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onAbort, {
        once: true,
      });
    }
  }

  const timeout = setTimeout(
    () => controller.abort(),
    timeoutMs
  );

  const headers: Record<string, string> = {};

  if (spec.range) {
    headers.Range = `bytes=${spec.range.start}-${spec.range.end}`;
  }

  try {
    const response = await fetchImpl(spec.uri, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      cache: "no-store",
      headers,
      signal: controller.signal,
    });

    if (!response.ok) {
      if (response.body) {
        void response.body.cancel().catch(() => {});
      }

      throw new MediaHttpError(response.status);
    }

    let blob = await response.blob();

    if (spec.range) {
      const expected =
        spec.range.end - spec.range.start + 1;

      // 服务器忽略了 Range，本地裁剪出所需范围
      if (response.status !== 206) {
        blob = blob.slice(
          spec.range.start,
          spec.range.end + 1
        );
      }

      if (blob.size !== expected) {
        throw new Error(
          `字节范围长度不符：期望 ${expected}，实际 ${blob.size}`
        );
      }
    }

    return blob;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * 取 AES-128 密钥：同一下载批次内按 URI 复用请求；临时失败后重新请求。
 */
function loadAes128Key(
  uri: string,
  cache: Map<string, Promise<HlsKeyBytes>>,
  fetchImpl: typeof fetch,
  signal: AbortSignal
): Promise<HlsKeyBytes> {
  const cached = cache.get(uri);

  if (cached) return cached;

  const pending = fetchAes128Key(uri, async (input, init) => {
    const response = await fetchImpl(input, { ...init, signal });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new MediaHttpError(response.status, `密钥请求失败：HTTP ${response.status}`);
    }
    return response;
  });

  cache.set(uri, pending);
  pending.catch((error) => {
    if (!isMediaAccessDenied(mediaHttpStatus(error))) cache.delete(uri);
  });

  return pending;
}

/**
 * 按 EXT-X-KEY 解密分片；未声明加密时原样返回。
 *
 * `iv` 已在分片规划阶段归一化（显式 IV 或按媒体序号推导）。
 * SAMPLE-AES-CTR 时 `cenc` 给出初始化段解析出的每轨 IV 长度，
 * 分片按 senc/trun 描述的样本布局逐样本解密。
 */
async function decodeSegmentBlob(
  key: DownloadSegmentKey,
  blob: Blob,
  cache: Map<string, Promise<HlsKeyBytes>>,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  cenc?: Map<number, TrackEncryption>
): Promise<Blob> {
  if (key.method === "AES-128") {
    if (!key.uri || !key.iv) {
      throw new Error("AES-128 分片缺少密钥地址或 IV");
    }

    const keyBytes = await loadAes128Key(
      key.uri,
      cache,
      fetchImpl,
      signal
    );

    const plain = await decryptAes128(
      await blob.arrayBuffer(),
      keyBytes,
      key.iv
    );

    return new Blob([plain], { type: blob.type });
  }

  if (key.method === "SAMPLE-AES-CTR") {
    if (!key.uri) {
      throw new Error("SAMPLE-AES-CTR 分片缺少密钥地址");
    }

    if (!cenc || cenc.size === 0) {
      throw new Error(
        "缺少 SAMPLE-AES-CTR 初始化段，无法确定样本加密参数"
      );
    }

    const keyBytes = await loadAes128Key(
      key.uri,
      cache,
      fetchImpl,
      signal
    );

    const plain = await decryptCencFragment(
      new Uint8Array(await blob.arrayBuffer()),
      keyBytes,
      cenc
    );

    return new Blob([plain], { type: blob.type });
  }

  throw new Error(`暂不支持 ${key.method} 加密`);
}

/** 单个结果对汇总指标的贡献 */
function contribution(result: SegmentDownloadResult) {
  switch (result.outcome) {
    case "success":
      return {
        completed: 1,
        failed: 0,
        bytes: result.bytes,
        retries: result.retries,
      };

    case "failed":
      return {
        completed: 0,
        failed: 1,
        bytes: 0,
        retries: result.retries,
      };

    default:
      return {
        completed: 0,
        failed: 0,
        bytes: 0,
        retries: 0,
      };
  }
}

/**
 * 并发下载一组片段，返回每个片段的结果。
 *
 * 传入 `previous` 时按「续传」处理：已经成功的分片会被保留，
 * 只处理仍处于 pending / failed / aborted 的分片。
 */
export async function downloadSegments(
  items: DownloadSegmentInput[],
  options: DownloadSegmentsOptions = {}
): Promise<SegmentDownloadResult[]> {
  const {
    concurrency = DEFAULT_CONCURRENCY,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
    onProgress,
    onSegment,
    signal: externalSignal,
    previous,
    cenc,
  } = options;
  const batch = new AbortController();
  const signal = externalSignal ? AbortSignal.any([externalSignal, batch.signal]) : batch.signal;

  const specs: DownloadSegmentSpec[] = items.map((item) =>
    typeof item === "string" ? { uri: item } : item
  );

  // 续传时保留已有结果（含 blob），否则全部初始化为 pending
  const results: SegmentDownloadResult[] = specs.map(
    (spec, index) => {
      const prev = previous?.[index];

      if (prev) {
        return { ...prev };
      }

      return {
        uri: spec.uri,
        range: spec.range,
        ok: false,
        bytes: 0,
        retries: 0,
        outcome: "pending",
      };
    }
  );

  // 同一批下载内按密钥地址复用密钥请求
  const keyCache = new Map<string, Promise<HlsKeyBytes>>();

  let completed = 0;
  let failed = 0;
  let bytes = 0;
  let retries = 0;

  const add = (
    part: ReturnType<typeof contribution>
  ) => {
    completed += part.completed;
    failed += part.failed;
    bytes += part.bytes;
    retries += part.retries;
  };

  const subtract = (
    part: ReturnType<typeof contribution>
  ) => {
    completed -= part.completed;
    failed -= part.failed;
    bytes -= part.bytes;
    retries -= part.retries;
  };

  // 以已有结果作为累计基线
  for (const result of results) {
    add(contribution(result));
  }

  let nextIndex = 0;

  const report = () => {
    onProgress?.({
      total: specs.length,
      completed,
      failed,
      bytes,
      retries,
    });
  };

  const setResult = (
    index: number,
    before: SegmentDownloadResult,
    after: SegmentDownloadResult
  ) => {
    subtract(contribution(before));
    add(contribution(after));
    results[index] = after;
    report();
    onSegment?.(after, index);
  };

  const markAborted = (
    index: number,
    before: SegmentDownloadResult
  ) => {
    setResult(index, before, {
      uri: specs[index].uri,
      range: specs[index].range,
      ok: false,
      bytes: 0,
      retries: before.retries,
      error: "已中断",
      outcome: "aborted",
    });
  };

  const runOne = async (index: number): Promise<void> => {
    const spec = specs[index];
    const before = results[index];

    let lastError: unknown;
    let attempt = 0;

    for (; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        markAborted(index, before);
        return;
      }

      try {
        const raw = await fetchSegmentBlob(
          spec,
          fetchImpl,
          timeoutMs,
          signal
        );

        // 声明 EXT-X-KEY 时先解密，落库与合并拿到的都是明文
        const blob = spec.key
          ? await decodeSegmentBlob(
              spec.key,
              raw,
              keyCache,
              fetchImpl,
              signal,
              cenc
            )
          : raw;

        setResult(index, before, {
          uri: spec.uri,
          range: spec.range,
          ok: true,
          bytes: blob.size,
          retries: before.retries + attempt,
          blob,
          outcome: "success",
        });

        return;
      } catch (error) {
        lastError = error;

        // 被中断时不再重试，保留为可续传状态
        if (signal?.aborted) {
          markAborted(index, before);
          return;
        }

        if (isMediaAccessDenied(mediaHttpStatus(error))) {
          batch.abort(error);
          break;
        }
        if (attempt === maxRetries) break;
        await sleep(retryDelayMs * (attempt + 1), signal);
      }
    }

    const httpStatus = mediaHttpStatus(lastError);
    setResult(index, before, {
      uri: spec.uri,
      range: spec.range,
      ok: false,
      bytes: 0,
      retries: before.retries + attempt,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      error:
        lastError instanceof Error
          ? lastError.message
          : String(lastError),
      outcome: "failed",
    });
  };

  // 先上报一次基线，便于「无待处理分片」时也能更新进度
  report();

  const workerCount = Math.max(
    1,
    Math.min(concurrency, specs.length)
  );

  const workers = Array.from(
    { length: workerCount },
    async () => {
      while (true) {
        if (signal?.aborted) return;

        const index = nextIndex;
        nextIndex += 1;

        if (index >= specs.length) return;

        // 续传：跳过已经成功的分片
        if (results[index].ok) continue;

        await runOne(index);
      }
    }
  );

  await Promise.all(workers);

  return results;
}
