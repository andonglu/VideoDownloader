/** 携带原始 HTTP 状态，供各层独立判断是否重试。 */
export class MediaHttpError extends Error {
  constructor(public readonly httpStatus: number, message = `HTTP ${httpStatus}`) {
    super(message);
    this.name = "MediaHttpError";
  }
}

export function mediaHttpStatus(error: unknown): number | undefined {
  return error instanceof MediaHttpError ? error.httpStatus : undefined;
}

export function isMediaAccessDenied(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

export function isTransientMediaHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

// 以下页面代拉工具由后台/内容脚本维护，Offscreen 不使用。


/** 清单 / 文本类页面代拉上限（与 content FETCH_TEXT 一致） */
export const PAGE_TEXT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 二进制页面代拉经 Background 一次消息回传的安全上限。
 * 大于此值时依赖 DNR + 直连；页面代拉会返回 tooLarge。
 */
export const PAGE_BINARY_FALLBACK_MAX_BYTES = 8 * 1024 * 1024;

/** 页面代拉二进制时的分片大小（Port 分片） */
export const PAGE_FETCH_CHUNK_BYTES = 256 * 1024;

/** content ↔ background 二进制代拉 Port 名 */
export const MEDIA_FETCH_PORT = "MEDIA_FETCH";

export function isHotlinkDenied(status: number): boolean {
  return status === 401 || status === 403;
}

export function mediaRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function headersToRecord(
  headers?: HeadersInit
): Record<string, string> | undefined {
  if (!headers) return undefined;

  if (headers instanceof Headers) {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }

  if (Array.isArray(headers)) {
    const out: Record<string, string> = {};
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }

  return { ...headers };
}

export type PageFetchKind = "text" | "bytes" | "size";

export type PageSizeResult = {
  ok: boolean;
  httpStatus?: number;
  sizeBytes?: number;
  finalUrl?: string;
  error?: string;
};

export type PageBytesResult = {
  ok: boolean;
  httpStatus?: number;
  buffer?: ArrayBuffer;
  finalUrl?: string;
  error?: string;
  tooLarge?: boolean;
};

/** 从 Content-Range / Content-Length 解析资源总长度 */
export function sizeFromHeaders(headers: Headers): number | undefined {
  const contentRange = headers.get("content-range");
  if (contentRange) {
    const match = /\/(\d+)\s*$/.exec(contentRange);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }

  const contentLength = headers.get("content-length");
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }

  return undefined;
}
