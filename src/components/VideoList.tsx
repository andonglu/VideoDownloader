import {
  VideoCard,
  type DirectTaskActionHandler,
  type HlsTaskActionHandler,
  type LiveTaskActionHandler,
} from "./VideoCard";
import { BulkActionBar, BulkResultSummary } from "./BulkActions";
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
import type { UnifiedDownloadTask, DirectDownloadTask } from "../types/task";
import {
  latestDirectTasksForTab,
  latestTasksForTab,
  type TabTaskMaps,
} from "../services/taskListView";
import { pickTrackMergePair, type TrackMergePair } from "../services/trackMerge";
import { selectionKey, type BulkFailure, type BulkOutcome } from "../services/bulkSelection";
import { t } from "../services/uiI18n";

/** 跨标签页视图的一组媒体（FE-1）。 */
export interface VideoGroup {
  tabId: number;
  pageUrl: string;
  pageTitle: string;
  favIconUrl?: string;
  isCurrent?: boolean;
  videos: DetectedVideo[];
}

interface Props {
  videos: DetectedVideo[];
  /** 当前视图（非分组）对应的标签页；下载与任务绑定都以它为准。 */
  tabId?: number | null;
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
  onRequestPlaylist: (tabId: number, uri: string) => void;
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
  onDownload: (tabId: number, video: DetectedVideo, filenameStem: string, audioOnly: boolean) => void;
  onTaskAction: HlsTaskActionHandler;
  liveTasks: Map<string, LiveRecordingTask>;
  onLiveRecord: (
    tabId: number,
    video: DetectedVideo,
    variantUri: string | null,
    filenameStem: string
  ) => void;
  onLiveAction: LiveTaskActionHandler;
  licenseTier: LicenseTier;
  mergeBusy: boolean;
  onMergeTracks: (pair: TrackMergePair) => void;
  onDismissVideo?: (id: string) => void;

  /** —— 跨标签页视图（FE-1）—— */
  groups?: VideoGroup[];
  collapsedGroupIds?: ReadonlySet<number>;
  onToggleGroup?: (tabId: number) => void;
  onOpenTab?: (tabId: number) => void;
  allTabsResetNotice?: boolean;
  allTabsLoading?: boolean;

  /** —— 仅音频（原格式，FE-5）—— */
  audioOnlyUrls?: ReadonlySet<string>;
  onAudioOnlyChange?: (url: string, next: boolean) => void;

  /** —— 多选与批量操作（FE-2 / FE-6）—— */
  selectedKeys?: ReadonlySet<string>;
  onToggleSelect?: (tabId: number, video: DetectedVideo) => void;
  onSelectAllVisible?: () => void;
  onClearSelection?: () => void;
  onDownloadSelected?: () => void;
  selectionCounts?: { vod: number; live: number };
  /** 已按 `url + kind` 折叠掉的重复选择数（FE-2）。 */
  selectionDuplicateCount?: number;
  allVisibleSelected?: boolean;
  selectableCount?: number;
  bulkBusy?: boolean;
  bulkOutcome?: BulkOutcome | null;
  onRetryBulkFailure?: (failure: BulkFailure) => void;
  onDismissBulkOutcome?: () => void;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();
const EMPTY_COLLAPSED: ReadonlySet<number> = new Set();

export function VideoList({
  videos,
  tabId,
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
  groups,
  collapsedGroupIds = EMPTY_COLLAPSED,
  onToggleGroup,
  onOpenTab,
  allTabsResetNotice = false,
  allTabsLoading = false,
  audioOnlyUrls = EMPTY_KEYS,
  onAudioOnlyChange,
  selectedKeys = EMPTY_KEYS,
  onToggleSelect,
  onSelectAllVisible,
  onClearSelection,
  onDownloadSelected,
  selectionCounts,
  selectionDuplicateCount = 0,
  allVisibleSelected = false,
  selectableCount = 0,
  bulkBusy = false,
  bulkOutcome,
  onRetryBulkFailure,
  onDismissBulkOutcome,
}: Props) {
  const listTabId = tabId === undefined ? currentTabId : tabId;
  const grouped = groups !== undefined;
  const flatVideos = grouped ? groups.flatMap((group) => group.videos) : videos;

  const renderCard = (
    video: DetectedVideo,
    cardTabId: number | null,
    tasks: {
      hls: Map<string, HlsDownloadTask>;
      dash: Map<string, DashDownloadTask>;
      live: Map<string, LiveRecordingTask>;
      direct: Map<string, DirectDownloadTask>;
    },
    allowSelect: boolean
  ) => {
    const canSelect = allowSelect && !!onToggleSelect && cardTabId !== null;
    const toggleSelect =
      canSelect && cardTabId !== null && onToggleSelect
        ? () => onToggleSelect(cardTabId, video)
        : undefined;
    const selected =
      canSelect && cardTabId !== null
        ? selectedKeys.has(selectionKey(cardTabId, video.url))
        : false;
    return (
      <VideoCard
        key={`${cardTabId ?? 0}:${video.id}`}
        video={video}
        filenameDraft={filenameDrafts.get(video.url)}
        onFilenameDraftChange={(draft) => onFilenameDraftChange(video.url, draft)}
        directTask={tasks.direct.get(video.url)}
        onDirectTaskAction={onDirectTaskAction}
        hlsResults={hlsResults}
        selectedVariantUri={selectedVariants.get(video.url) ?? null}
        onSelectVariant={(uri) => onSelectVariant(video.url, uri)}
        onRequestPlaylist={(uri) => {
          if (cardTabId !== null) onRequestPlaylist(cardTabId, uri);
        }}
        dashResult={dashResults.get(video.url)}
        dashTask={tasks.dash.get(video.url)}
        onDashTaskAction={onDashTaskAction}
        selectedRepresentations={selectedRepresentations}
        onSelectRepresentation={(kind, id) =>
          onSelectRepresentation(video.url, kind, id)
        }
        downloadTask={tasks.hls.get(video.url)}
        downloading={downloadingId === video.id}
        onDownload={(item, stem, audioOnly) => {
          if (cardTabId !== null) onDownload(cardTabId, item, stem, audioOnly);
        }}
        onTaskAction={onTaskAction}
        liveTask={tasks.live.get(video.url)}
        onLiveRecord={(item, variantUri, stem) => {
          if (cardTabId !== null) onLiveRecord(cardTabId, item, variantUri, stem);
        }}
        onLiveAction={onLiveAction}
        licenseTier={licenseTier}
        downloaded={downloadedUrls?.has(video.url) ?? false}
        audioOnly={audioOnlyUrls.has(video.url)}
        onAudioOnlyChange={
          onAudioOnlyChange
            ? (next) => onAudioOnlyChange(video.url, next)
            : undefined
        }
        onDismiss={onDismissVideo ? () => onDismissVideo(video.id) : undefined}
        onToggleSelect={toggleSelect}
        selected={selected}
      />
    );
  };

  const currentTasks = {
    hls: downloadTasks,
    dash: dashTasks,
    live: liveTasks,
    direct: latestDirectTasksForTab(unifiedTasks, listTabId),
  };

  const actionBar = (
    <BulkActionBar
      vodCount={selectionCounts?.vod ?? 0}
      liveCount={selectionCounts?.live ?? 0}
      selectableCount={selectableCount}
      allVisibleSelected={allVisibleSelected}
      busy={bulkBusy}
      duplicateCount={selectionDuplicateCount}
      onToggleSelectAll={() => onSelectAllVisible?.()}
      onDownload={() => onDownloadSelected?.()}
      onClear={() => onClearSelection?.()}
    />
  );

  const summary = bulkOutcome && onRetryBulkFailure && onDismissBulkOutcome ? (
    <BulkResultSummary
      outcome={bulkOutcome}
      busy={bulkBusy}
      onRetry={onRetryBulkFailure}
      onDismiss={onDismissBulkOutcome}
    />
  ) : null;

  if (flatVideos.length === 0) {
    if (grouped) {
      return (
        <>
          {actionBar}
          {summary}
          <div className="empty-hint" data-all-tabs-empty>
            <div className="empty-icon">{allTabsResetNotice ? "!" : "◎"}</div>
            <p>
              {allTabsResetNotice
                ? t("本会话检测结果已重置", "Detection results for this session were reset")
                : allTabsLoading
                  ? t("正在读取其他标签页…", "Reading other tabs…")
                  : t("其他标签页暂未检测到媒体", "No media detected in other tabs yet")}
            </p>
            <span>
              {allTabsResetNotice
                ? t("扩展后台重启后不会保留内存中的检测结果；切到目标标签页刷新或播放视频后再看。", "In-memory detection results are not kept after the background restarts. Refresh or play a video in the target tab, then check again.")
                : t("切到目标标签页刷新或播放视频后，再打开本弹窗即可看到。", "Refresh or play a video in the target tab, then reopen this popup.")}
            </span>
          </div>
        </>
      );
    }

    const suggestNetwork = (msePlayback || hasVideoElement) && !networkDetectionEnabled;
    return (
      <>
        {actionBar}
        {summary}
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
      </>
    );
  }

  const mergePair = grouped ? null : pickTrackMergePair(videos);

  return (
    <>
      {actionBar}
      {summary}
      <div className="video-list" data-view-mode={grouped ? "all" : "current"}>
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

        {grouped
          ? groups.map((group) => {
              const collapsed = collapsedGroupIds.has(group.tabId);
              const tasks: TabTaskMaps = latestTasksForTab(unifiedTasks, group.tabId);
              const host = hostOf(group.pageUrl);
              return (
                <section
                  className="tab-group"
                  key={group.tabId}
                  data-tab-group={group.tabId}
                >
                  <div className="tab-group-head">
                    <button
                      type="button"
                      className="tab-group-toggle"
                      aria-expanded={!collapsed}
                      aria-label={collapsed ? t("展开该组") : t("收起该组")}
                      title={collapsed ? t("展开该组") : t("收起该组")}
                      onClick={() => onToggleGroup?.(group.tabId)}
                    >
                      {collapsed ? "▸" : "▾"}
                    </button>
                    <button
                      type="button"
                      className="tab-group-link"
                      title={t("跳转到该标签页")}
                      onClick={() => onOpenTab?.(group.tabId)}
                    >
                      {group.favIconUrl ? (
                        <img
                          className="tab-group-favicon"
                          src={group.favIconUrl}
                          alt=""
                          referrerPolicy="no-referrer"
                          onError={(event) => {
                            event.currentTarget.style.visibility = "hidden";
                          }}
                        />
                      ) : (
                        <span className="tab-group-favicon tab-group-favicon-fallback">
                          {(host || "?").slice(0, 1).toUpperCase()}
                        </span>
                      )}
                      <span className="tab-group-name">
                        {group.pageTitle || host || `${t("标签页 ")}${group.tabId}`}
                      </span>
                    </button>
                    {group.isCurrent && (
                      <span className="tab-group-current">{t("当前")}</span>
                    )}
                    <span className="tab-group-count" title={t("检测到的媒体数")}>
                      {group.videos.length}
                    </span>
                  </div>
                  {!collapsed && (
                    <div className="tab-group-videos">
                      {group.videos.map((video) => renderCard(video, group.tabId, tasks, true))}
                    </div>
                  )}
                </section>
              );
            })
          : videos.map((video) => renderCard(video, listTabId, currentTasks, true))}
      </div>
    </>
  );
}
