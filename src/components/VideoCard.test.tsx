import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { VideoCard } from "./VideoCard";
import type { DetectedVideo } from "../types/video";
import type { DashDownloadTask } from "../types/dash";

function mseVideo(patch: Partial<DetectedVideo> = {}): DetectedVideo {
  return {
    id: "mse-1",
    url: "https://cdn.example.com/video.m4s?sign=1",
    kind: "mse",
    sources: ["network"],
    pageTitle: "",
    detectedAt: 1,
    updatedAt: 1,
    sizeBytes: 8_000_000,
    sizeStatus: "known",
    mseTrack: "video",
    codecs: "avc1.64001f",
    duration: 8,
    ...patch,
  };
}

function render(video: DetectedVideo, dashTask?: DashDownloadTask): string {
  return renderToStaticMarkup(
    <VideoCard
      video={video}
      filenameDraft={undefined}
      onFilenameDraftChange={vi.fn()}
      downloading={false}
      onDownload={vi.fn()}
      hlsResults={new Map()}
      selectedVariantUri={null}
      onSelectVariant={vi.fn()}
      onRequestPlaylist={vi.fn()}
      dashTask={dashTask}
      onDashTaskAction={vi.fn()}
      selectedRepresentations={new Map()}
      onSelectRepresentation={vi.fn()}
      onTaskAction={vi.fn()}
      onLiveRecord={vi.fn()}
      onLiveAction={vi.fn()}
    />
  );
}

function downloadButton(html: string): string {
  const match = html.match(/<button[^>]*class="download-btn"[^>]*>/);
  expect(match, "应渲染下载按钮").not.toBeNull();
  return match?.[0] ?? "";
}

describe("VideoCard MSE 分片卡片", () => {
  it("视频轨：显示轨道类型、时长与总大小，下载可用", () => {
    const html = render(mseVideo());

    expect(html).toContain("MSE 分片");
    expect(html).toContain("视频轨");
    expect(html).toContain("8 秒");
    expect(html).toContain("7.63 MB");
    expect(downloadButton(html)).not.toContain("disabled");
  });

  it("音频轨：按音频标注，文件名不沿用 .m4s 后缀", () => {
    const html = render(mseVideo({ mseTrack: "audio", codecs: "mp4a.40.2" }));

    expect(html).toContain("音频轨");
    expect(html).toContain('value="video"');
  });

  it("探测失败：显示原因并禁用下载", () => {
    const html = render(
      mseVideo({ mseTrack: undefined, mseError: "需要登录或防盗链支持，暂无法下载" })
    );

    expect(html).toContain("轨道未知");
    expect(html).toContain("需要登录或防盗链支持，暂无法下载");
    expect(downloadButton(html)).toContain("disabled");
    expect(html).toContain("暂不支持下载");
  });

  it("进行中的 MSE 任务复用 DASH 进度面板并禁用重复下载", () => {
    const html = render(mseVideo(), {
      id: "dash-1",
      tabId: 1,
      sourceUrl: "https://cdn.example.com/video.m4s?sign=1",
      status: "downloading",
      video: { total: 3, completed: 1, failed: 0, bytes: 1024 },
      retries: 0,
      startedAt: 1,
      updatedAt: 1,
    });

    expect(html).toContain("下载分片 视频 1/3");
    expect(downloadButton(html)).toContain("disabled");
  });
});
