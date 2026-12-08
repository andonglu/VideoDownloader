/**
 * MSE 分片轨道探测（V0.4.1）。
 *
 * 只取资源开头的 64 KiB：确认服务器支持 Range（必须 206 且总长与嗅探一致）、
 * 判定轨道类型/编码/是否加密并定位 sidx，供卡片展示与合成清单使用。
 * 请求前临时安装 DNR 补头规则，探测结束即释放；与下载任务各自持有引用。
 */
import { locateSegmentBase, parseFmp4Sidx, probeFmp4Prefix, type Fmp4SegmentBase, type Fmp4SidxProbe } from "./fmp4Probe";
import { fetchStrictByteRange } from "./hlsDownloader";
import { mediaHttpStatus } from "./mediaRequest";
import { acquireMseHeaderRules } from "./mseHeaders";

/** 前缀探测字节数；moov + sidx 头通常远小于此值 */
export const MSE_PROBE_BYTES = 65536;

/** 与 dashSidx 的索引上限一致，超出即无法展开 */
const MAX_SIDX_BYTES = 1024 * 1024;

export type MseProbeFailure =
  /** 401 / 403 / 412：需要登录或防盗链支持 */
  | "auth"
  /** 非 206、Content-Range 缺失或总长与嗅探不一致 */
  | "range"
  /** 其它 HTTP 状态（如链接过期后的 404） */
  | "http"
  /** 网络错误、超时 */
  | "network"
  /** sinf / encv / enca */
  | "encrypted"
  /** moov 不完整、无 sidx、多轨 */
  | "unsupported";

export class MseProbeError extends Error {
  constructor(
    public readonly reason: MseProbeFailure,
    message: string,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = "MseProbeError";
  }
}

/** 面向用户的探测失败说明（卡片与任务共用） */
export function mseProbeErrorMessage(error: MseProbeError): string {
  switch (error.reason) {
    case "auth":
      return "需要登录或防盗链支持，暂无法下载";
    case "encrypted":
    case "unsupported":
      return "暂不支持该分片结构";
    case "range":
      return "服务器不支持按范围读取该分片";
    default:
      return `分片请求失败${error.httpStatus ? `（HTTP ${error.httpStatus}）` : ""}`;
  }
}

export interface MseProbeOptions {
  /** 嗅探到的 Content-Range 总长；响应总长必须一致 */
  expectedTotal: number;
  /** 页面 origin，用于补 Referer / Origin */
  pageOrigin: string;
  /** 媒体 URL 主机名，DNR 规则的目标 */
  hostname: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** 测试注入：替换规则安装 */
  acquireRules?: typeof acquireMseHeaderRules;
}

export interface MseProbeResult {
  /** 资源总长，来自响应的 Content-Range */
  totalLength: number;
  base: Fmp4SegmentBase;
}

/** 解析补取回来的完整 sidx 字节（从 box 头开始） */
function parseCompleteSidx(bytes: Uint8Array, boxStart: number, boxSize: number): Fmp4SidxProbe {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = view.getUint32(0) === 1 ? 16 : 8;
  return parseFmp4Sidx(bytes, view, headerSize, boxStart, boxSize, true);
}

function wrapFetchError(error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted || error instanceof MseProbeError) throw error;
  const status = mediaHttpStatus(error);
  if (status !== undefined) {
    // fetchStrictByteRange 对 200（忽略 Range）、416 及长度不符都以对应状态抛出
    if (status === 401 || status === 403 || status === 412) {
      throw new MseProbeError("auth", `HTTP ${status}`, status);
    }
    if (status === 200 || status === 206 || status === 416) {
      throw new MseProbeError("range", error instanceof Error ? error.message : String(error), status);
    }
    throw new MseProbeError("http", `HTTP ${status}`, status);
  }
  throw new MseProbeError("network", error instanceof Error ? error.message : String(error));
}

/**
 * 探测单条 MSE 轨道。
 *
 * sidx 的引用表可能超出前缀：此时按 box 头声明的长度再取一次，只为算出时长。
 */
export async function probeMseTrack(url: string, options: MseProbeOptions): Promise<MseProbeResult> {
  const acquire = options.acquireRules ?? acquireMseHeaderRules;
  const release = await acquire([{ hostname: options.hostname, origin: options.pageOrigin }]);
  try {
    let identity: { totalLength: number };
    let base: Fmp4SegmentBase;
    try {
      const prefix = await fetchStrictByteRange(url, { start: 0, end: MSE_PROBE_BYTES - 1 }, {
        identity: { totalLength: options.expectedTotal },
        signal: options.signal,
        fetchImpl: options.fetchImpl,
      });
      identity = prefix.identity;
      const probe = probeFmp4Prefix(new Uint8Array(await prefix.blob.arrayBuffer()));
      const located = locateSegmentBase(probe);
      if (!located.ok) {
        throw new MseProbeError(located.reason, located.reason === "encrypted" ? "分片已加密" : "无法定位 moov / sidx 或轨道数不为 1");
      }
      base = located.base;
      const sidx = probe.sidx!;
      if (!sidx.complete) {
        if (sidx.boxSize > MAX_SIDX_BYTES) throw new MseProbeError("unsupported", "sidx 过大");
        const rest = await fetchStrictByteRange(
          url,
          { start: sidx.boxStart, end: sidx.boxStart + sidx.boxSize - 1 },
          { identity, signal: options.signal, fetchImpl: options.fetchImpl }
        );
        const bytes = new Uint8Array(await rest.blob.arrayBuffer());
        const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
        const full = type === "sidx" ? parseCompleteSidx(bytes, sidx.boxStart, sidx.boxSize) : undefined;
        if (!full?.complete || full.durationSeconds === null) throw new MseProbeError("unsupported", "sidx 引用表不完整");
        base = { ...base, timescale: full.timescale, durationSeconds: full.durationSeconds };
      }
    } catch (error) {
      wrapFetchError(error, options.signal);
    }
    return { totalLength: identity.totalLength, base };
  } finally {
    await release();
  }
}
