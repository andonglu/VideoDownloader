/**
 * 无清单 MSE 分片的音视频合并：挑出可配对的两条轨道。
 *
 * 同一页面若检测到一条视频轨与一条音频轨，可分别下载后做 ISO BMFF 级复用
 * （remux），合成单个 MP4。实际下载与复用由 Offscreen 文档流式完成，
 * 见 `mp4StreamRemux.ts`。
 */
import type { DetectedVideo } from "../types/video";

export interface TrackMergePair {
  video: DetectedVideo;
  audio: DetectedVideo;
}

/** 从当前页面的检测结果中挑出可合并的视频轨与音频轨。 */
export function pickTrackMergePair(
  videos: readonly DetectedVideo[]
): TrackMergePair | null {
  const pick = (track: "video" | "audio") =>
    videos.find(
      (video) =>
        video.kind === "mse" &&
        video.mseTrack === track &&
        !video.mseError
    ) ?? null;

  const video = pick("video");
  const audio = pick("audio");

  return video && audio ? { video, audio } : null;
}