import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentProps } from "react";
import { VideoCard } from "./VideoCard";
import type { DetectedVideo } from "../types/video";
import type { DashDownloadTask } from "../types/dash";
import type { HlsFetchResult, HlsMasterPlaylist, HlsMediaPlaylist } from "../types/hls";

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

function render(
  video: DetectedVideo,
  dashTask?: DashDownloadTask,
  extra: Partial<ComponentProps<typeof VideoCard>> = {}
): string {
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
      {...extra}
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

describe("VideoCard 仅音频（原格式）", () => {
  const hlsUrl = "https://cdn.example.com/live/index.m3u8";
  const master: HlsMasterPlaylist = {
    type: "master",
    url: hlsUrl,
    independentSegments: false,
    sessionKeys: [],
    renditions: [{
      type: "AUDIO",
      groupId: "aud",
      name: "English",
      uri: "https://cdn.example.com/live/audio/en.m3u8",
      isDefault: true,
      autoselect: true,
      forced: false,
      attributes: {},
    }],
    variants: [{
      uri: "https://cdn.example.com/live/video/720.m3u8",
      bandwidth: 2_000_000,
      resolution: { width: 1280, height: 720 },
      iframeOnly: false,
      attributes: { AUDIO: "aud" },
    }],
  };
  const hlsVideo: DetectedVideo = {
    id: "hls-1",
    url: hlsUrl,
    kind: "hls",
    sources: ["network"],
    pageTitle: "",
    detectedAt: 1,
    updatedAt: 1,
    sizeStatus: "unknown",
  };
  const hlsResults = new Map<string, HlsFetchResult>([
    [hlsUrl, { ok: true, url: hlsUrl, playlist: master, fetchedAt: 1 }],
  ]);

  it("有独立音轨时开关可用，开启后按钮与格式联动", () => {
    const html = render(hlsVideo, undefined, {
      hlsResults,
      audioOnly: true,
      onAudioOnlyChange: vi.fn(),
    });

    expect(html).toContain("仅音频（原格式）");
    expect(html).toContain('data-audio-only="on"');
    expect(html).toContain("下载仅音频");
    expect(html).toContain("原音频");
    expect(html).toContain("English");
  });

  it("无独立音轨时禁用并说明原因", () => {
    const html = render(hlsVideo, undefined, {
      hlsResults: new Map(),
      onAudioOnlyChange: vi.fn(),
    });

    expect(html).toContain("未发现独立音轨");
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*disabled/);
  });

  it("MSE 音频轨可用、视频轨禁用，直链不显示开关", () => {
    const audio = render(mseVideo({ mseTrack: "audio" }), undefined, {
      onAudioOnlyChange: vi.fn(),
    });
    expect(audio).toContain("仅音频（原格式）");
    expect(audio).not.toMatch(/<input[^>]*type="checkbox"[^>]*disabled/);

    const videoTrack = render(mseVideo(), undefined, {
      onAudioOnlyChange: vi.fn(),
    });
    expect(videoTrack).toContain("该分片没有独立音频轨");

    const file = render({
      ...mseVideo(),
      kind: "file",
      mseTrack: undefined,
      url: "https://cdn.example.com/a.mp4",
    });
    expect(file).not.toContain("仅音频（原格式）");
  });
});

function liveVideo(patch: Partial<DetectedVideo> = {}): DetectedVideo {
  return {
    id: "live-1",
    url: "https://cdn.example.com/live/index.m3u8",
    kind: "hls",
    sources: ["network"],
    pageTitle: "示例页面",
    filenamePageTitle: "示例页面",
    videoTitle: "直播建议名",
    detectedAt: 1,
    updatedAt: 1,
    sizeStatus: "unknown",
    ...patch,
  };
}

function livePlaylist(url: string): HlsMediaPlaylist {
  return {
    type: "media",
    url,
    mediaSequence: 10,
    discontinuitySequence: 0,
    endList: false,
    independentSegments: false,
    segments: [
      {
        sequence: 10,
        duration: 6,
        title: "",
        uri: "seg10.ts",
        discontinuity: false,
        discontinuitySequence: 0,
        gap: false,
        // 近期节目时间 → 卡片按直播展示并给出录制入口
        programDateTime: new Date(Date.now() - 60_000).toISOString(),
      },
    ],
  };
}

describe("VideoCard 直播命名来源（FE-7 / C-H）", () => {
  it("未手改时展示建议名，供规则接管文件名", () => {
    const video = liveVideo();
    const html = render(video, undefined, {
      licenseTier: "premium",
      hlsResults: new Map([
        [video.url, { ok: true, url: video.url, playlist: livePlaylist(video.url), fetchedAt: 1 }],
      ]),
    });

    expect(html).toContain(`data-live-record="${video.url}"`);
    expect(html).toContain("录制直播");
    // 建议名原样作为待提交文件名；标记由提交层按「未手改 → true」处理。
    expect(html).toContain('value="直播建议名"');
    expect(html).not.toContain("恢复推荐名");
  });

  it("手改名后在卡片中保留用户输入，并可恢复推荐名", () => {
    const video = liveVideo();
    const html = render(video, undefined, {
      licenseTier: "premium",
      filenameDraft: "手改的直播名",
      hlsResults: new Map([
        [video.url, { ok: true, url: video.url, playlist: livePlaylist(video.url), fetchedAt: 1 }],
      ]),
    });

    expect(html).toContain('value="手改的直播名"');
    expect(html).toContain("恢复推荐名");
  });
});
