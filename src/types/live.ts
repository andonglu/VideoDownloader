/**
 * HLS 直播录制任务模型。
 *
 * 与 HlsDownloadTask 分开：直播没有固定分片总数，也不会在 ENDLIST 前
 * 进入 completed；它按刷新节奏持续追加，直到用户停止或列表结束。
 * `queued` 仅为内存排队状态，不得写入 liveTasks 存储，以免恢复时
 * 把从未启动的录制自动续上。
 */
import type { HlsPlaylistKind } from "../services/hlsLive";
import type { LiveVolumeSettings, StoredLiveVolume } from "../services/liveVolumes";
import type {
  HlsExportState,
  HlsMergeState,
  HlsOutputFormat,
  TsExportAttempt,
} from "./download";

export type LiveRecordingStatus =
  | "queued"
  | "starting"
  | "observing"
  | "recording"
  | "paused"
  | "stopped"
  | "failed";

/** 停止原因，便于 UI 区分「自己停的」和「直播结束了」 */
export type LiveRecordingStopReason =
  | "user"
  | "endlist"
  | "vod";

export interface LiveRecordingTask {
  tsExportAttempt?: TsExportAttempt;

  /** 任务 ID，统一以 live- 开头 */
  id: string;

  tabId: number;

  /** 卡片上展示的原始播放列表地址 */
  sourceUrl: string;

  /** 启动时确定的下载文件基名 */
  filenameStem?: string;

  /** 任务创建时解析的下载目录；旧记录缺省即默认目录。 */
  downloadFolder?: string;

  /** 实际用于刷新的媒体播放列表地址 */
  url: string;

  status: LiveRecordingStatus;

  /** A 阶段识别出的播放列表类型 */
  kind: HlsPlaylistKind;

  /** 已录制视频分片数 */
  segments: number;

  /** 已录制音轨分片数（没有独立音轨时为 0） */
  audioSegments: number;

  /** 已落库字节数 */
  bytes: number;

  /** 最近一次看到的 MEDIA-SEQUENCE */
  lastMediaSequence: number;

  /** 录制次数刷新计数 */
  refreshes: number;

  /** 断流重试次数 */
  retries: number;

  /** 是否存在独立音轨 */
  hasAudio: boolean;

  sourceFormat?: "ts" | "fmp4";
  outputFormat?: HlsOutputFormat;

  /** 自动分卷列表；存在时任务级合并 / 保存让位给逐卷保存。 */
  volumes?: StoredLiveVolume[];
  volumeSettings?: LiveVolumeSettings;

  /** 录制产物的合并状态 */
  merge?: HlsMergeState;

  /** 视频产物保存状态 */
  export?: HlsExportState;

  /** 独立音轨保存状态（未复用为单个 MP4 时存在） */
  audioExport?: HlsExportState;

  error?: string;
  stopReason?: LiveRecordingStopReason;

  startedAt: number;
  updatedAt: number;
}

/** Offscreen → Background → Popup 的进度上报 */
export interface LiveRecordingUpdatedMessage {
  type: "LIVE_RECORDING_UPDATED";
  task: LiveRecordingTask;
}

/** Popup 请求开始录制 */
export interface StartLiveRecordingMessage {
  type: "START_LIVE_RECORDING";
  tabId: number;
  url: string;
  variantUri?: string | null;
}

/** Popup 对录制任务可执行的操作 */
export type LiveRecordingAction =
  | "pause"
  | "resume"
  | "stop"
  | "cancel-ts-export"
  | "merge"
  | "save-original-ts"
  | "retry-save"
  | "confirm-save"
  | "retry-volume-save"
  | "confirm-volume-save"
  | "delete";

/** Popup 请求控制录制任务 */
export interface LiveRecordingControlMessage {
  type: "STOP_LIVE_RECORDING";
  taskId: string;
  tabId: number;
}
