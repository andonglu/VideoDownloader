import { VideoCard } from "./VideoCard";
import type { DetectedVideo } from "../types/video";
import type { HlsFetchResult } from "../types/hls";

interface Props {
  videos: DetectedVideo[];
  hlsResults: Map<string, HlsFetchResult>;
  selectedVariants: Map<string, string>;
  onSelectVariant: (videoUrl: string, uri: string | null) => void;
  downloadingId: string | null;
  onDownload: (video: DetectedVideo) => void;
}

export function VideoList({
  videos,
  hlsResults,
  selectedVariants,
  onSelectVariant,
  downloadingId,
  onDownload,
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
      {videos.map((video) => {
        const selectedVariantUri =
          selectedVariants.get(video.url) ?? null;

        return (
          <VideoCard
            key={video.id}
            video={video}
            hlsResult={
              video.kind === "hls"
                ? hlsResults.get(video.url)
                : undefined
            }
            selectedVariantUri={selectedVariantUri}
            variantResult={
              selectedVariantUri
                ? hlsResults.get(selectedVariantUri)
                : undefined
            }
            onSelectVariant={(uri) =>
              onSelectVariant(video.url, uri)
            }
            downloading={downloadingId === video.id}
            onDownload={onDownload}
          />
        );
      })}
    </div>
  );
}
