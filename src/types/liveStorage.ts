/**
 * 直播录制任务的持久化模型。
 *
 * 单独存到 `liveTasks` object store，不写进 HlsStorageTask：
 * 后者会被 Offscreen 的 HLS VOD 恢复流程按播放列表计划重建，
 * 直播任务混进去会被错误解析。
 */
import type {
  HlsPlaylistKind,
  HlsRecordingState,
} from "../services/hlsLive";
import type { SerializedHlsLiveSegmentIndex } from "../services/hlsLiveSegments";
import type {
  HlsExportState,
  HlsMergeState,
  StoredHlsSegmentType,
} from "./download";
import type {
  LiveRecordingStatus,
  LiveRecordingStopReason,
} from "./live";

/** 一条轨道的恢复信息 */
export interface StoredLiveTrack {
  label: string;
  playlistUrl: string;
  trackKey: string;
  initType: StoredHlsSegmentType;
  mediaType: StoredHlsSegmentType;
  index: SerializedHlsLiveSegmentIndex;
  segments: number;
  bytes: number;
}

export interface StoredLiveTask {
  taskId: string;
  tabId?: number;
  sourceUrl: string;
  playlistUrl: string;
  variantUri: string | null;
  status: LiveRecordingStatus;
  kind: HlsPlaylistKind;
  recording: HlsRecordingState;
  video: StoredLiveTrack;
  audio?: StoredLiveTrack;
  segments: number;
  audioSegments: number;
  bytes: number;
  lastMediaSequence: number;
  refreshes: number;
  retries: number;
  hasAudio: boolean;
  merge?: HlsMergeState;
  export?: HlsExportState;
  audioExport?: HlsExportState;
  error?: string;
  stopReason?: LiveRecordingStopReason;
  startedAt: number;
  updatedAt: number;
}
