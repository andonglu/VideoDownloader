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
import type { LiveVolumeSettings, StoredLiveVolume } from "../services/liveVolumes";
import { cloneLiveVolumes } from "../services/liveVolumes";
import type {
  HlsExportState,
  HlsMergeState,
  HlsOutputFormat,
  StoredHlsSegmentType,
} from "./download";
import type {
  LiveRecordingStatus,
  LiveRecordingStopReason,
  LiveRecordingTask,
} from "./live";
import { toPendingExportState } from "../services/exportReconcile";

/** 一条轨道的恢复信息 */
export interface StoredLiveTrack {
  label: string;
  playlistUrl: string;
  trackKey: string;
  initType: StoredHlsSegmentType;
  mediaType: StoredHlsSegmentType;
  index: SerializedHlsLiveSegmentIndex;
  /** 同一分片身份出现了冲突载荷，不能作为兼容 TS 导出。 */
  segmentConflict?: boolean;
  segments: number;
  bytes: number;
}

export interface StoredLiveTask {
  taskId: string;
  tabId?: number;
  sourceUrl: string;
  filenameStem?: string;
  /** 任务创建时解析的下载目录；旧记录缺省即默认目录。 */
  downloadFolder?: string;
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
  outputFormat?: HlsOutputFormat;
  /** 自动分卷快照；旧任务无此字段时按单卷兼容。 */
  volumes?: StoredLiveVolume[];
  /** 启动时固定的分卷阈值快照。 */
  volumeSettings?: LiveVolumeSettings;
  merge?: HlsMergeState;
  export?: HlsExportState;
  audioExport?: HlsExportState;
  error?: string;
  stopReason?: LiveRecordingStopReason;
  startedAt: number;
  updatedAt: number;
}

/** 首次观察清单即已接管，不能用已写入的分片数量判断。 */
export function hasLiveRecordingContext(record: StoredLiveTask): boolean {
  return record.recording?.observations > 0;
}

/** 重启后仍看到「保存中」说明已发起但终态未知，交给原生下载对账 */
function pendingExport(
  state: HlsExportState | undefined
): HlsExportState | undefined {
  if (!state) return undefined;

  return toPendingExportState({
    ...state,
    error:
      state.status === "saving"
        ? state.error ?? "上次保存结果未确认，可重试"
        : state.error,
  });
}

export function liveTaskFromRecord(
  record: StoredLiveTask
): LiveRecordingTask {
  return {
    id: record.taskId,
    tabId: record.tabId ?? 0,
    sourceUrl: record.sourceUrl,
    filenameStem: record.filenameStem,
    downloadFolder: record.downloadFolder,
    url: record.playlistUrl,
    status: record.status,
    kind: record.kind,
    segments: record.segments,
    audioSegments: record.audioSegments,
    bytes: record.bytes,
    lastMediaSequence: record.lastMediaSequence,
    refreshes: record.refreshes,
    retries: record.retries,
    hasAudio: Boolean(record.audio),
    sourceFormat: record.video?.index?.records.some((item) => item.segment.map) ? "fmp4" : "ts",
    outputFormat: record.outputFormat,
    volumes: record.volumes
      ? cloneLiveVolumes(record.volumes).map((volume) => ({
          ...volume,
          export: pendingExport(volume.export),
        }))
      : undefined,
    volumeSettings: record.volumeSettings,
    merge: record.merge?.status === "merging" ? undefined : record.merge,
    export: pendingExport(record.export),
    audioExport: pendingExport(record.audioExport),
    error: record.error,
    stopReason: record.stopReason,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
  };
}
