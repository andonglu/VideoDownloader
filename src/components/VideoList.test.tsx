import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { VideoList, type VideoGroup } from "./VideoList";
import type { DetectedVideo } from "../types/video";

function video(url: string, patch: Partial<DetectedVideo> = {}): DetectedVideo {
  return {
    id: `id-${url}`,
    url,
    kind: "file",
    sources: ["network"],
    pageTitle: "示例页面",
    detectedAt: 1,
    updatedAt: 1,
    sizeStatus: "known",
    sizeBytes: 1024,
    ...patch,
  };
}

function baseProps(groups: VideoGroup[]) {
  return {
    videos: [],
    groups,
    msePlayback: false,
    hasVideoElement: false,
    networkDetectionEnabled: false,
    filenameDrafts: new Map<string, string>(),
    onFilenameDraftChange: () => {},
    currentTabId: 1,
    unifiedTasks: [],
    onDirectTaskAction: () => {},
    hlsResults: new Map(),
    selectedVariants: new Map(),
    onSelectVariant: () => {},
    onRequestPlaylist: () => {},
    dashResults: new Map(),
    dashTasks: new Map(),
    onDashTaskAction: () => {},
    selectedRepresentations: new Map(),
    onSelectRepresentation: () => {},
    downloadTasks: new Map(),
    downloadingId: null,
    onDownload: () => {},
    onTaskAction: () => {},
    liveTasks: new Map(),
    onLiveRecord: () => {},
    onLiveAction: () => {},
    licenseTier: "member" as const,
    mergeBusy: false,
    onMergeTracks: () => {},
    selectedKeys: new Set<string>(),
    onToggleSelect: () => {},
    selectionCounts: { vod: 0, live: 0 },
    selectableCount: 2,
  };
}

describe("跨标签页分组视图", () => {
  it("按标签页渲染标题、计数与卡片，并标记当前标签页", () => {
    const groups: VideoGroup[] = [
      {
        tabId: 1,
        pageUrl: "https://a.test/watch",
        pageTitle: "A 页面",
        isCurrent: true,
        videos: [video("https://cdn.test/a.mp4")],
      },
      {
        tabId: 2,
        pageUrl: "https://b.test/watch",
        pageTitle: "B 页面",
        videos: [video("https://cdn.test/b.mp4"), video("https://cdn.test/c.mp4")],
      },
    ];

    const html = renderToStaticMarkup(<VideoList {...baseProps(groups)} />);

    expect(html).toContain('data-view-mode="all"');
    expect(html).toContain("A 页面");
    expect(html).toContain("B 页面");
    expect(html).toContain('data-tab-group="2"');
    expect(html).toContain("当前");
    expect(html).toContain("选择此条目以便批量下载");
    expect(html).toContain('class="video-list"');
  });

  it("折叠组只保留组头，不渲染组内卡片", () => {
    const groups: VideoGroup[] = [
      {
        tabId: 2,
        pageUrl: "https://b.test/watch",
        pageTitle: "B 页面",
        videos: [video("https://cdn.test/b.mp4")],
      },
    ];

    const html = renderToStaticMarkup(
      <VideoList {...baseProps(groups)} collapsedGroupIds={new Set([2])} />
    );

    expect(html).toContain("B 页面");
    expect(html).not.toContain("https://cdn.test/b.mp4");
  });

  it("快照被 worker 重启重置时显示提示而非空列表", () => {
    const html = renderToStaticMarkup(
      <VideoList {...baseProps([])} allTabsResetNotice />
    );

    expect(html).toContain("本会话检测结果已重置");
    expect(html).toContain('data-all-tabs-empty');
  });
});
