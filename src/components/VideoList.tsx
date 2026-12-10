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

interface Props {
  videos: DetectedVideo[];
  filenameDrafts: ReadonlyMap<string, string>;
  onFilenameDraftChange: (url: string, draft: string | null) => void;
  currentTabId: number | null;
  unifiedTasks: readonly UnifiedDownloadTask[];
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
}

export function VideoList({
  videos,
  filenameDrafts,
  onFilenameDraftChange,
  currentTabId,
  unifiedTasks,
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
}: Props) {
  if (videos.length === 0) {
    return (
      <div className="empty-hint">
        <div className="empty-icon">◉</div>
        <p>暂未发现视频资源</p>
        <span>播放网页中的视频，检测结果会自动更新。</span>
      </div>
    );
  }

  const directTasks = latestDirectTasksForTab(unifiedTasks, currentTabId);
  return (
    <div className="video-list">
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
        />
      ))}
    </div>
  );
}
