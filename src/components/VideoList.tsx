import {
  VideoCard,
  type DirectTaskActionHandler,
  type HlsTaskActionHandler,
  type LiveTaskActionHandler,
} from "./VideoCard";
import type { DetectedVideo } from "../types/video";
import type { HlsFetchResult } from "../types/hls";
import type {
  DashDownloadAction,
  DashDownloadTask,
  DashFetchResult,
} from "../types/dash";
import type { HlsDownloadTask } from "../types/download";
import type { LiveRecordingTask } from "../types/live";
import type { LicenseTier } from "../types/license";
import type { UnifiedDownloadTask } from "../types/task";
import { latestDirectTasksForTab } from "../services/taskListView";
import { pickTrackMergePair, type TrackMergePair } from "../services/trackMerge";
import { t } from "../services/uiI18n";

interface Props {
  videos: DetectedVideo[];
  /** 页面用 blob: 地址喂流（MSE 播放），被动检测拿不到资源。 */
  msePlayback: boolean;
  /** 页面存在 video 元素（可能是流媒体页）。 */
  hasVideoElement: boolean;
  /** 当前标签页已开启网络识别。 */
  networkDetectionEnabled: boolean;
  /** 请求开启网络识别（触发权限申请）。 */
  onEnableNetworkDetection?: () => void;
  filenameDrafts: ReadonlyMap<string, string>;
  onFilenameDraftChange: (url: string, draft: string | null) => void;
  currentTabId: number | null;
  unifiedTasks: readonly UnifiedDownloadTask[];
  /** 已成功保存过的资源 URL，用于「已下载」标记。 */
  downloadedUrls?: ReadonlySet<string>;
  onDirectTaskAction: DirectTaskActionHandler;
  hlsResults: Map<string, HlsFetchResult>;
  selectedVariants: Map<string, string>;
  onSelectVariant: (videoUrl: string, uri: string | null) => void;
  onRequestPlaylist: (uri: string) => void;
  dashResults: Map<string, DashFetchResult>;
  dashTasks: Map<string, DashDownloadTask>;
  selectedRepresentations: Map<string, string>;
  onDashTaskAction: (
    task: DashDownloadTask,
    action: DashDownloadAction
  ) => void;
  onSelectRepresentation: (
    videoUrl: string,
    kind: "video" | "audio",
    id: string | null
  ) => void;
  downloadTasks: Map<string, HlsDownloadTask>;
  downloadingId: string | null;
  onDownload: (video: DetectedVideo, filenameStem: string) => void;
  onTaskAction: HlsTaskActionHandler;
  liveTasks: Map<string, LiveRecordingTask>;
  onLiveRecord: (
    video: DetectedVideo,
    variantUri: string | null,
    filenameStem: string
  ) => void;
  onLiveAction: LiveTaskActionHandler;
  licenseTier: LicenseTier;
  mergeBusy: boolean;
  onMergeTracks: (pair: TrackMergePair) => void;
  onDismissVideo?: (id: string) => void;
}

export function VideoList({
  videos,
  msePlayback,
  hasVideoElement,
  networkDetectionEnabled,
  onEnableNetworkDetection,
  filenameDrafts,
  onFilenameDraftChange,
  currentTabId,
  unifiedTasks,
  downloadedUrls,
  onDirectTaskAction,
  hlsResults,
  selectedVariants,
  onSelectVariant,
  onRequestPlaylist,
  dashResults,
  dashTasks,
  onDashTaskAction,
  selectedRepresentations,
  onSelectRepresentation,
  downloadTasks,
  downloadingId,
  onDownload,
  onTaskAction,
  liveTasks,
  onLiveRecord,
  onLiveAction,
  licenseTier,
  mergeBusy,
  onMergeTracks,
  onDismissVideo,
}: Props) {
  if (videos.length === 0) {
    const suggestNetwork = (msePlayback || hasVideoElement) && !networkDetectionEnabled;
    return (
      <div className="empty-hint">
        <div className="empty-icon">◉</div>
        <p>{t("暂未发现视频资源")}</p>
        {msePlayback && (
          <span>
            {networkDetectionEnabled
              ? t("已开启网络识别：请重新播放或拖动进度条，触发新的媒体请求后再查看。")
              : t("该页面使用 MSE 播放，被动检测无法获取地址；开启网络识别后重新播放即可识别。")}
          </span>
        )}
        {suggestNetwork && (
          <span className="empty-hint-action">
            {t("该页面看起来像流媒体页面，但被动检测没有拿到地址。")}
            {onEnableNetworkDetection && (
              <button type="button" onClick={onEnableNetworkDetection}>
                {t("开启网络识别")}
              </button>
            )}
          </span>
        )}
        <span>{t("播放网页中的视频，检测结果会自动更新。")}</span>
        <span>{t("刚安装或更新扩展后需刷新页面；加密流（DRM）无法下载。")}</span>
      </div>
    );
  }

  const directTasks = latestDirectTasksForTab(unifiedTasks, currentTabId);
  const mergePair = pickTrackMergePair(videos);

  return (
    <div className="video-list">
      {mergePair ? (
        <div className="merge-tracks">
          <span>{t("检测到独立的视频轨与音频轨，可合并为一个 MP4")}</span>
          <button
            type="button"
            className="merge-tracks-btn"
            disabled={mergeBusy}
            onClick={() => onMergeTracks(mergePair)}
          >
            {mergeBusy ? t("合并中…") : t("合并下载为 MP4")}
          </button>
        </div>
      ) : null}
      {videos.map((video) => (
        <VideoCard
          key={video.id}
          video={video}
          filenameDraft={filenameDrafts.get(video.url)}
          onFilenameDraftChange={(draft) => onFilenameDraftChange(video.url, draft)}
          directTask={directTasks.get(video.url)}
          onDirectTaskAction={onDirectTaskAction}
          hlsResults={hlsResults}
          selectedVariantUri={
            selectedVariants.get(video.url) ?? null
          }
          onSelectVariant={(uri) =>
            onSelectVariant(video.url, uri)
          }
          onRequestPlaylist={onRequestPlaylist}
          dashResult={dashResults.get(video.url)}
          dashTask={dashTasks.get(video.url)}
          onDashTaskAction={onDashTaskAction}
          selectedRepresentations={selectedRepresentations}
          onSelectRepresentation={(kind, id) =>
            onSelectRepresentation(video.url, kind, id)
          }
          downloadTask={downloadTasks.get(video.url)}
          downloading={downloadingId === video.id}
          onDownload={onDownload}
          onTaskAction={onTaskAction}
          liveTask={liveTasks.get(video.url)}
          onLiveRecord={onLiveRecord}
          onLiveAction={onLiveAction}
          licenseTier={licenseTier}
          downloaded={downloadedUrls?.has(video.url) ?? false}
          onDismiss={onDismissVideo ? () => onDismissVideo(video.id) : undefined}
        />
      ))}
    </div>
  );
}
