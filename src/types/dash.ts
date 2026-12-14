/**
 * DASH (MPEG-DASH) 数据类型
 * ISO/IEC 23009-1 基础模型：MPD → Period → AdaptationSet → Representation。
 *
 * 本文件只描述解析结果，不负责网络请求、下载、解密或合并。
 * SegmentTemplate / SegmentTimeline / SegmentList 的分片由解析器展开；
 * SegmentBase 的分片需在下载阶段读取索引后展开。
 */

/** 字节范围，闭区间（与 HTTP Range 语义一致） */
export interface DashByteRange {
  /** 起始字节 */
  start: number;

  /** 结束字节（含） */
  end: number;
}

/** 已展开的媒体分片 */
export interface DashSegment {
  /** 分片序号，从 `@startNumber` 开始 */
  number: number;

  /** 分片在 Period 内的起点，单位秒（已扣除 presentationTimeOffset） */
  time: number;

  /** 分片时长，单位秒 */
  duration: number;

  /** 分片绝对地址 */
  uri: string;

  /** 分片字节范围 */
  byteRange?: DashByteRange;
}

/** 初始化段（EXT-X-MAP 的 DASH 对应物） */
export interface DashInitSegment {
  /** 初始化段绝对地址 */
  uri: string;

  /** 初始化段字节范围 */
  byteRange?: DashByteRange;
}

/** ContentProtection 记录（本阶段只记录，不解密） */
export interface DashContentProtection {
  schemeIdUri: string;

  /** `value` 属性，通常为加密方案版本 */
  value?: string;

  /** `cenc:default_KID` */
  defaultKid?: string;

  /** 是否属于已知 DRM 体系（Widevine / PlayReady / FairPlay） */
  drm: boolean;
}

/** 单个轨道（视频 / 音频） */
export interface DashRepresentation {
  /** `@id`，模板变量 `$RepresentationID$` 的取值 */
  id: string;

  /** `@bandwidth`，单位 bit/s */
  bandwidth: number;

  mimeType?: string;
  codecs?: string;
  width?: number;
  height?: number;

  /** 帧率（已归一为小数，如 30000/1001 → 29.97） */
  frameRate?: number;

  /** 本轨道的绝对 base URL（已合并四级 BaseURL） */
  baseUrl: string;

  /** 初始化段；`SegmentList` 未声明时为空 */
  init?: DashInitSegment;

  /** 单资源 SegmentBase 的待展开索引及初始化段 */
  segmentBase?: {
    uri: string;
    indexRange: DashByteRange;
    initializationRange: DashByteRange;
  };

  /** 已展开的媒体分片，按时间升序；SegmentBase 待展开时为空 */
  segments: DashSegment[];

  /** ContentProtection 列表，空数组表示明文 */
  contentProtection: DashContentProtection[];
}

/** 一组同类型轨道 */
export interface DashAdaptationSet {
  id?: string;

  /** `@contentType`（video / audio / text …） */
  contentType?: string;

  mimeType?: string;
  codecs?: string;
  language?: string;

  width?: number;
  height?: number;
  frameRate?: number;

  representations: DashRepresentation[];
}

/** 单个 Period */
export interface DashPeriod {
  id?: string;

  /** Period 时长，单位秒；缺省时由 MPD 总时长推导 */
  duration?: number;

  adaptations: DashAdaptationSet[];
}

/** 解析结果 */
export interface DashManifest {
  /** MPD 绝对地址 */
  url: string;

  /** 本阶段只解析静态 MPD */
  type: "static";

  /** `@mediaPresentationDuration`，单位秒 */
  mediaPresentationDuration?: number;

  /** `@minBufferTime`，单位秒 */
  minBufferTime?: number;

  /** 单 Period 时为长度 1 的数组 */
  periods: DashPeriod[];
}

/** Background 抓取 + 解析 MPD 的结果 */
export interface DashFetchResult {
  ok: boolean;

  /** 页面最初发现的 URL */
  url: string;

  /** HTTP 重定向后的实际 URL */
  finalUrl?: string;

  /** HTTP 状态码 */
  httpStatus?: number;

  /** 解析结果 */
  manifest?: DashManifest;

  /** 失败原因（HTTP 状态 / 超限 / 解析错误） */
  error?: string;

  fetchedAt: number;
}

// ---------------------------------------------------------------------------
// V0.3.1-C：分片下载
// ---------------------------------------------------------------------------

export type DashDownloadStatus =
  | "queued"
  | "downloading"
  | "paused"
  | "completed"
  | "failed"
  | "canceled";

/** 单条轨道的下载进度 */
export interface DashTrackProgress {
  /** 分片总数（不含初始化段） */
  total: number;

  /** 已完成分片数 */
  completed: number;

  /** 最终失败分片数 */
  failed: number;

  /** 已下载字节数（含初始化段） */
  bytes: number;
}

/**
 * DASH 分片下载任务。
 *
 * 与 HLS 任务分开建模：视频和音频各有独立的下载进度。
 */
export interface DashDownloadTask {
  id: string;

  tabId: number;

  /** 卡片上展示的 MPD 地址；MSE 任务为分片地址 */
  sourceUrl: string;

  /** MSE 任务（V0.4.1）的合成清单；存在时不再按 sourceUrl 重新抓取 MPD */
  manifestSnapshot?: DashManifest;

  /** MSE 任务的页面 origin，供分片请求补 Referer / Origin */
  pageOrigin?: string;

  /** 启动时确定的下载文件基名 */
  filenameStem?: string;

  /** 任务创建时解析的下载目录；旧记录缺省即默认目录。 */
  downloadFolder?: string;

  status: DashDownloadStatus;

  /** 当前下载的视频 Representation */
  videoRepresentationId?: string;

  /** 当前下载的音频 Representation（纯视频清单时缺省） */
  audioRepresentationId?: string;

  /**
   * 仅音频（原格式）：只规划音频 Representation。
   *
   * 清单没有独立音轨时直接报错，不会降级下载视频。
   */
  audioOnly?: boolean;

  /** 保留必填结构；video.total === 0 且 audio 存在表示纯音频任务 */
  video: DashTrackProgress;

  audio?: DashTrackProgress;

  /** 累计重试次数 */
  retries: number;

  error?: string;

  /** 合并状态（V0.3.1-D；未合并时缺省） */
  merge?: DashMergeState;

  /** 合并产物保存状态（V0.3.1-D；未导出时缺省） */
  export?: DashExportState;

  startedAt: number;

  updatedAt: number;
}

/**
 * 合并状态。
 *
 * 合并 / 导出状态随 DASH 任务写入独立的 `dashTasks` 存储，
 * 重启后按记录恢复；已落盘的文件不会因为恢复再导一次。
 */
export interface DashMergeState {
  status: "merging" | "merged" | "failed";

  /** 输出容器格式（DASH 首期只有 fmp4） */
  format?: "fmp4";

  /** 是否把视频与音轨复用为单个 MP4 */
  remuxed?: boolean;

  /** 参与合并的媒体分片数 */
  segmentCount?: number;

  /** 合并后字节数 */
  bytes?: number;

  /** 失败原因 */
  error?: string;

  updatedAt: number;
}

/** 合并产物保存到下载目录的状态 */
export interface DashExportState {
  /** `unknown`：已发起保存但结果未确认，需对账后再决定是否重试 */
  status: "saving" | "saved" | "failed" | "unknown";

  /** 请求保存的相对文件名，用于恢复对账 */
  filename?: string;

  /** 浏览器确认的最终文件名，不含目录 */
  actualFilename?: string;

  /** 此次保存的可信原生下载 ID */
  chromeDownloadId?: number;

  /** 派发前记录的唯一 Blob URL，用于丢失原生回执时对账 */
  attemptUrl?: string;

  /** OPFS 暂存引用；清理完成后才移除（fMP4 单轨流式保存） */
  streamStage?: string;

  /** 落盘字节数 */
  bytes?: number;

  /** 容器完整性校验结论 */
  integrity?: string;

  /** 失败原因 / 待确认说明 */
  error?: string;

  updatedAt: number;

  /** 发起保存的时间，用于重启后对账原生下载记录 */
  startedAt?: number;
}

/** Offscreen 上报 DASH 任务进度 */
export interface DashDownloadUpdatedMessage {
  type: "DASH_DOWNLOAD_UPDATED";
  task: DashDownloadTask;
}

/** 用户对 DASH 任务可执行的操作 */
export type DashDownloadAction =
  | "pause"
  | "resume"
  | "cancel"
  /** 重新合并（V0.3.1-D） */
  | "merge"
  /** 重试保存合并产物（V0.3.1-D） */
  | "retry-save"
  | "confirm-save"
  | "delete";
