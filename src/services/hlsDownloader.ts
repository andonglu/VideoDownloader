/**
 * HLS 分片下载引擎。
 *
 * 负责：并发下载、失败重试、进度统计。
 * 不负责：播放列表解析、分片合并、文件落盘。
 */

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
 * 下载单个分片，超时或非 2xx 时抛出异常。
 */
async function fetchSegmentBlob(
  uri: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<Blob> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    timeoutMs
  );

  try {
    const response = await fetchImpl(uri, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      cache: "no-store",
      signal: controller.signal,
    });

    if (!response.ok) {
      if (response.body) {
        void response.body.cancel().catch(() => {});
      }

      throw new Error(`HTTP ${response.status}`);
    }

    return await response.blob();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 并发下载一组分片，返回每个分片的结果。
 */
export async function downloadSegments(
  uris: string[],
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

  const results: SegmentDownloadResult[] = uris.map((uri) => ({
    uri,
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
      total: uris.length,
      completed,
      failed,
      bytes,
      retries,
    });
  };

  const runOne = async (index: number): Promise<void> => {
    const uri = uris[index];

    let lastError: unknown;

    for (
      let attempt = 0;
      attempt <= maxRetries;
      attempt++
    ) {
      try {
        const blob = await fetchSegmentBlob(
          uri,
          fetchImpl,
          timeoutMs
        );

        results[index] = {
          uri,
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
      uri,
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
    Math.min(concurrency, uris.length)
  );

  const workers = Array.from(
    { length: workerCount },
    async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;

        if (index >= uris.length) return;

        await runOne(index);
      }
    }
  );

  await Promise.all(workers);

  return results;
}
