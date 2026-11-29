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

export interface HlsDownloadTask {
  /** 任务 ID */
  id: string;

  /** 任务所属 Tab */
  tabId: number;

  /** 卡片上展示的原始播放列表地址，可能是 Master */
  sourceUrl: string;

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

/** 用户对下载任务可执行的控制操作 */
export type HlsDownloadAction =
  | "pause"
  | "resume"
  | "cancel";

/** Popup 请求控制某个下载任务 */
export interface HlsDownloadControlMessage {
  type:
    | "PAUSE_HLS_DOWNLOAD"
    | "RESUME_HLS_DOWNLOAD"
    | "CANCEL_HLS_DOWNLOAD";
  taskId: string;
  tabId: number;
}
