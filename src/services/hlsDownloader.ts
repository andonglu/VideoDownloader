/**
 * HLS 分片下载引擎。
 *
 * 负责：并发下载、字节范围下载、失败重试、进度统计。
 * 不负责：播放列表解析、分片合并、文件落盘。
 */

/** 字节范围（含首含尾） */
export interface DownloadByteRange {
  /** 起始字节（含） */
  start: number;

  /** 结束字节（含） */
  end: number;
}

/** 单个待下载片段 */
export interface DownloadSegmentSpec {
  /** 片段地址 */
  uri: string;

  /** 字节范围；不提供时下载整个资源 */
  range?: DownloadByteRange;
}

/** 兼容简写：直接传 URI 字符串表示下载整个资源 */
export type DownloadSegmentInput = string | DownloadSegmentSpec;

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

  /** 该分片实际重试次数 */
  retries: number;

  /** 成功时的分片内容 */
  blob?: Blob;

  /** 失败原因 */
  error?: string;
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
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 800;
const DEFAULT_TIMEOUT_MS = 20_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  timeoutMs: number
): Promise<Blob> {
  const controller = new AbortController();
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

      throw new Error(`HTTP ${response.status}`);
    }

    let blob = await response.blob();

    if (spec.range) {
      const expected =
        spec.range.end - spec.range.start + 1;

      // 服务器忽略了 Range，本地裁剪出所需范围
      if (response.status !== 206) {
        blob = blob.slice(spec.range.start, spec.range.end + 1);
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
  }
}

/**
 * 并发下载一组片段，返回每个片段的结果。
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
  } = options;

  const specs: DownloadSegmentSpec[] = items.map((item) =>
    typeof item === "string" ? { uri: item } : item
  );

  const results: SegmentDownloadResult[] = specs.map((spec) => ({
    uri: spec.uri,
    range: spec.range,
    ok: false,
    bytes: 0,
    retries: 0,
  }));

  let completed = 0;
  let failed = 0;
  let bytes = 0;
  let retries = 0;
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

  const runOne = async (index: number): Promise<void> => {
    const spec = specs[index];

    let lastError: unknown;

    for (
      let attempt = 0;
      attempt <= maxRetries;
      attempt++
    ) {
      try {
        const blob = await fetchSegmentBlob(
          spec,
          fetchImpl,
          timeoutMs
        );

        results[index] = {
          uri: spec.uri,
          range: spec.range,
          ok: true,
          bytes: blob.size,
          retries: attempt,
          blob,
        };

        completed += 1;
        bytes += blob.size;
        retries += attempt;

        report();
        return;
      } catch (error) {
        lastError = error;

        if (attempt < maxRetries) {
          await sleep(retryDelayMs * (attempt + 1));
        }
      }
    }

    results[index] = {
      uri: spec.uri,
      range: spec.range,
      ok: false,
      bytes: 0,
      retries: maxRetries,
      error:
        lastError instanceof Error
          ? lastError.message
          : String(lastError),
    };

    failed += 1;
    retries += maxRetries;

    report();
  };

  const workerCount = Math.max(
    1,
    Math.min(concurrency, specs.length)
  );

  const workers = Array.from(
    { length: workerCount },
    async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;

        if (index >= specs.length) return;

        await runOne(index);
      }
    }
  );

  await Promise.all(workers);

  return results;
}
