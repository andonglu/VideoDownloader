/**
 * HLS 分片下载任务的数据模型与消息协议。
 *
 * 本文件只描述状态，不负责网络请求、合并或落盘。
 */

export type HlsDownloadStatus =
  | "queued"
  | "downloading"
  | "paused"
  | "completed"
  | "failed"
  | "canceled";

/** 合并状态：由 Offscreen 在执行合并时上报 */
export type HlsMergeStatus = "merging" | "merged" | "failed";

/**
 * 导出（保存到下载目录）状态：合并成功后自动执行。
 *
 * `unknown` 表示已发起保存但结果未确认（例如进程重启丢失回执），
 * 恢复时需要用原生下载记录对账，不能直接当作失败自动重试。
 */
export type HlsExportStatus =
  | "saving"
  | "saved"
  | "failed"
  | "unknown";

/** 合并产物的完整性校验结果 */
export interface HlsExportState {
  /** 导出状态 */
  status: HlsExportStatus;

  failureStage?: "transmux";

  /** OPFS 暂存引用；清理完成后才移除。 */
  streamStage?: string;

  /** 请求保存的相对文件名，用于恢复对账 */
  filename?: string;

  /** 浏览器确认的最终文件名，不含目录 */
  actualFilename?: string;

  /** 此次保存的可信原生下载 ID */
  chromeDownloadId?: number;

  /** 派发前记录的唯一 Blob URL，用于丢失原生回执时对账 */
  attemptUrl?: string;

  /** 落盘字节数 */
  bytes?: number;

  /** 容器完整性校验结论，例如「TS 同步字节 0x47」 */
  integrity?: string;

  /** 失败原因 / 待确认说明 */
  error?: string;

  /** 最近更新时间 */
  updatedAt: number;

  /** 发起保存的时间，用于重启后对账原生下载记录 */
  startedAt?: number;
}

/**
 * 独立音轨（EXT-X-MEDIA:TYPE=AUDIO）的下载状态。
 *
 * 视频变体通过 AUDIO 组关联到独立音轨时，音频分片单独下载，
 * 合并为独立的音频文件（真正的音视频复用留到 MP4 remux 阶段）。
 */
export interface HlsAudioTrackState {
  /** 音轨组 ID */
  groupId: string;

  /** 音轨名称 */
  name: string;

  /** 语言标签 */
  language?: string;

  /** 音频媒体播放列表地址 */
  url: string;

  /** 下载状态 */
  status: "downloading" | "completed" | "failed";

  /** 分片总数 */
  total: number;

  /** 已完成分片数 */
  completed: number;

  /** 已下载字节数 */
  bytes: number;

  /** 输出容器格式：存在初始化段即为 fmp4，否则为 ts */
  format?: "ts" | "fmp4";

  /** 失败原因 */
  error?: string;

  /** 最近更新时间 */
  updatedAt: number;
}

/** 分片合并结果摘要（不含 Blob，Blob 保留在 Offscreen 供导出） */
export interface HlsMergeState {
  /** 合并状态 */
  status: HlsMergeStatus;

  failureStage?: "transmux";

  /** 输出容器格式：存在初始化段即为 fmp4，否则为 ts */
  format?: "ts" | "fmp4";

  /** 是否已把视频与独立音轨复用为单个 MP4 */
  remuxed?: boolean;

  /** 参与合并的媒体分片数 */
  segmentCount?: number;

  /** 合并后字节数 */
  bytes?: number;

  /** 失败原因 */
  error?: string;

  /** 最近更新时间 */
  updatedAt: number;
}

export type HlsOutputFormat = "original" | "mp4";

/** 正在运行的 TS 转封装尝试，不写入存储。 */
export interface TsExportAttempt {
  id: string;
  cancellable: boolean;
  mode?: "stream";
}

export interface CancelTsExportMessage {
  type: "CANCEL_TS_EXPORT";
  taskId: string;
  attemptId: string;
  engine: "hls" | "live";
}

export interface HlsDownloadTask {
  tsExportAttempt?: TsExportAttempt;
  sourceFormat?: "ts" | "fmp4";
  outputFormat?: HlsOutputFormat;

  /**
   * 仅音频（原格式）任务。
   *
   * `audioOnly` 时下载目标就是 EXT-X-MEDIA:TYPE=AUDIO 的 rendition 清单，
   * 视频 Variant 完全跳过；导出按「仅音频」模式命名（`.audio.ts` / `.m4a` / `.aac`）。
   */
  audioOnly?: boolean;

  /** 任务 ID */
  id: string;

  /** 任务所属 Tab */
  tabId: number;

  /** 卡片上展示的原始播放列表地址，可能是 Master */
  sourceUrl: string;

  /** 启动时确定的下载文件基名 */
  filenameStem?: string;

  /**
   * 任务创建时解析的下载目录（C-F）。
   *
   * 旧记录缺省时按默认目录导出；恢复时沿用，不回溯读取新设置。
   */
  downloadFolder?: string;

  /** 实际下载分片的媒体播放列表地址 */
  url: string;

  /** 任务状态 */
  status: HlsDownloadStatus;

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

  /** 失败原因 */
  error?: string;

  /** 分片合并状态（点击「合并」后由 Offscreen 上报） */
  merge?: HlsMergeState;

  /** 合并产物的保存状态（合并成功后自动落盘） */
  export?: HlsExportState;

  /** 独立音轨的下载状态（视频变体关联 AUDIO 组时存在） */
  audio?: HlsAudioTrackState;

  /** 独立音轨的保存状态 */
  audioExport?: HlsExportState;

  /** 创建时间 */
  startedAt: number;

  /** 最近更新时间 */
  updatedAt: number;
}

/** Offscreen 上报任务进度 */
export interface HlsDownloadUpdatedMessage {
  type: "HLS_DOWNLOAD_UPDATED";
  task: HlsDownloadTask;
}

/**
 * Offscreen 请求 Background 把合并产物落盘。
 *
 * chrome.downloads 只有扩展页面可用，Offscreen 只负责生成 blob: URL，
 * 实际下载由 Background 调用。
 */
export interface HlsExportDownloadMessage {
  type: "EXPORT_MERGED_BLOB";
  taskId: string;
  tabId: number;
  /** 由 Offscreen 创建的 blob: URL */
  url: string;
  /** 相对下载目录的文件名 */
  filename: string;
}

/** 用户对下载任务可执行的控制操作 */
export type HlsDownloadAction =
  | "pause"
  | "resume"
  | "cancel"
  | "cancel-ts-export"
  | "merge"
  | "save-original-ts"
  | "export"
  | "confirm-save"
  | "delete";

/** Popup 请求控制某个下载任务 */
export interface HlsDownloadControlMessage {
  type:
    | "PAUSE_HLS_DOWNLOAD"
    | "RESUME_HLS_DOWNLOAD"
    | "CANCEL_HLS_DOWNLOAD"
    | "MERGE_HLS_DOWNLOAD"
    | "SAVE_HLS_ORIGINAL_TS"
    | "EXPORT_HLS_DOWNLOAD"
    | "CONFIRM_HLS_EXPORT"
    | "DELETE_HLS_DOWNLOAD";
  outputFormat?: HlsOutputFormat;
  taskId: string;
  tabId: number;
}

/**
 * 分片类型：
 * - `init` / `media`：视频轨的初始化段与媒体分片；
 * - `audio-init` / `audio`：独立音轨的初始化段与媒体分片。
 */
export type StoredHlsSegmentType =
  | "init"
  | "media"
  | "audio-init"
  | "audio";

/**
 * 已持久化到 IndexedDB 的分片。
 *
 * 主键为 [taskId, type, index]，因此同一任务的同一分片重复写入
 * 只会覆盖、不会产生重复记录。
 */
export interface StoredHlsSegment {
  /** 所属任务 ID */
  taskId: string;

  /** 分片类型 */
  type: StoredHlsSegmentType;

  /**
   * 分片序号。
   *
   * 普通 HLS / DASH 任务用播放顺序下标（数字）；
   * 直播录制用 B 阶段生成的身份字符串，避免窗口滚动后同一数字下标
   * 指向不同分片。
   */
  index: number | string;

  /** 直播分片的身份键，便于排查与后续合并按身份排序 */
  identityKey?: string;

  /** 分片地址 */
  uri: string;

  /** DASH SegmentBase 校验通过时记录的范围身份；旧分片没有此字段。 */
  dashRange?: {
    representationId: string;
    range: StoredFragmentRange;
    totalLength: number;
    strongETag?: string;
  };

  /** 分片内容 */
  blob: Blob;

  /** 分片字节数 */
  size: number;

  /** 写入时间 */
  downloadedAt: number;
}

/** 已解析的字节范围（含首含尾），可序列化 */
export interface StoredFragmentRange {
  start: number;
  end: number;
}

/** 分片使用的加密信息；仅保留下载阶段解密所需字段 */
export interface StoredFragmentKey {
  method: string;
  uri?: string;
  iv?: string;
}

/**
 * 可序列化的分片计划片段。
 *
 * 与 hlsFragments 的 HlsFragment 结构一致，但独立声明避免 types 层
 * 反向依赖 services 层。
 */
export interface StoredFragment {
  uri: string;
  range?: StoredFragmentRange;
  key?: StoredFragmentKey;
}

/** 一个轨道的可恢复分片计划（初始化段 + 媒体分片） */
export interface StoredTrackPlan {
  init?: StoredFragment;
  hasTimelineBreaks?: boolean;
  segments: StoredFragment[];
}

/** 独立音轨的元信息（用于恢复与卡片展示） */
export interface StoredAudioRendition {
  groupId: string;
  name: string;
  language?: string;
}

/** 独立音轨的持久化摘要与恢复信息 */
export interface HlsStorageAudioTrack {
  /** 音频容器格式：存在初始化段即为 fmp4，否则为 ts */
  format: "ts" | "fmp4";

  /** 分片总数 */
  totalSegments: number;

  /** 已持久化分片数 */
  completedSegments: number;

  /** 已持久化字节总数 */
  totalBytes: number;

  /** 音频媒体播放列表地址（恢复用；旧记录缺失） */
  url?: string;

  /** 音轨元信息（恢复用；旧记录缺失） */
  rendition?: StoredAudioRendition;

  /** 音轨分片计划（恢复用；旧记录缺失） */
  plan?: StoredTrackPlan;
}

/**
 * 已持久化到 IndexedDB 的任务记录。
 *
 * V0.2.5-D2 起记录完整的分片计划与状态，使其足以重建运行期任务
 * （跨 Offscreen / Service Worker / 浏览器重启恢复）。
 * 旧版本记录缺少 plan 等字段，恢复时退化为「仅可合并 / 导出」。
 */
export interface HlsStorageTask {
  /** 任务 ID */
  taskId: string;

  /** 任务所属 Tab（恢复用；旧记录缺失） */
  tabId?: number;

  /** 卡片上展示的原始播放列表地址（恢复用；旧记录缺失） */
  sourceUrl?: string;
  filenameStem?: string;

  /** 仅音频（原格式）任务；旧记录缺省即按视频轨处理。 */
  audioOnly?: boolean;

  /** 任务创建时解析的下载目录；旧记录缺省即默认目录。 */
  downloadFolder?: string;

  /** 用户手动选择的 Variant URI（恢复用；旧记录缺失） */
  variantUri?: string | null;

  /** 实际下载分片的媒体播放列表地址（恢复用；旧记录缺失） */
  playlistUrl?: string;

  /** 任务状态（恢复用；旧记录缺失） */
  status?: HlsDownloadStatus;

  /** 失败原因（恢复用；旧记录缺失） */
  error?: string;

  /** 视频轨分片计划（恢复用；旧记录缺失） */
  plan?: StoredTrackPlan;

  /** 媒体容器格式：存在初始化段即为 fmp4，否则为 ts */
  format: "ts" | "fmp4";

  /** 分片总数 */
  totalSegments: number;

  /** 已成功下载并持久化的分片数 */
  completedSegments: number;

  /** 已持久化的分片字节总数 */
  totalBytes: number;

  /** 独立音轨的持久化摘要；没有独立音轨时缺省 */
  audio?: HlsStorageAudioTrack;

  /** 用户选择的保存格式；旧任务按原格式处理 */
  outputFormat?: HlsOutputFormat;

  /** 合并状态（恢复用；旧记录缺失） */
  merge?: HlsMergeState;

  /** 合并产物保存状态（恢复用；旧记录缺失） */
  export?: HlsExportState;

  /** 独立音轨保存状态（恢复用；旧记录缺失） */
  audioExport?: HlsExportState;

  /** 创建时间 */
  createdAt: number;

  /** 最近更新时间 */
  updatedAt: number;
}
