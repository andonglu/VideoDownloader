import { VideoCard } from "./VideoCard";
import type { DetectedVideo } from "../types/video";
import type { HlsFetchResult } from "../types/hls";
import type {
  HlsDownloadAction,
  HlsDownloadTask,
} from "../types/download";

interface Props {
  videos: DetectedVideo[];
  hlsResults: Map<string, HlsFetchResult>;
  selectedVariants: Map<string, string>;
  onSelectVariant: (videoUrl: string, uri: string | null) => void;
  onRequestPlaylist: (uri: string) => void;
  downloadTasks: Map<string, HlsDownloadTask>;
  downloadingId: string | null;
  onDownload: (video: DetectedVideo) => void;
  onTaskAction: (task: HlsDownloadTask, action: HlsDownloadAction) => void;
}

export function VideoList({
  videos,
  hlsResults,
  selectedVariants,
  onSelectVariant,
  onRequestPlaylist,
  downloadTasks,
  downloadingId,
  onDownload,
  onTaskAction,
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

  return (
    <div className="video-list">
      {videos.map((video) => (
        <VideoCard
          key={video.id}
          video={video}
          hlsResults={hlsResults}
          selectedVariantUri={
            selectedVariants.get(video.url) ?? null
          }
          onSelectVariant={(uri) =>
            onSelectVariant(video.url, uri)
          }
          onRequestPlaylist={onRequestPlaylist}
          downloadTask={downloadTasks.get(video.url)}
          downloading={downloadingId === video.id}
          onDownload={onDownload}
          onTaskAction={onTaskAction}
        />
      ))}
    </div>
  );
}
