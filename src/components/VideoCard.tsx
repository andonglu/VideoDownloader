import { useEffect } from "react";

import type { DetectedVideo } from "../types/video";
import { formatFileSize } from "../types/video";
import type {
  HlsFetchResult,
  HlsPlaylist,
} from "../types/hls";
import type { HlsDownloadTask, HlsDownloadAction } from "../types/download";

import { pickAutoVariant } from "../services/hlsSelection";

interface Props {
  video: DetectedVideo;
  downloading: boolean;
  onDownload: (video: DetectedVideo) => void;
  hlsResults: Map<string, HlsFetchResult>;
  selectedVariantUri: string | null;
  onSelectVariant: (uri: string | null) => void;
  onRequestPlaylist: (uri: string) => void;
  downloadTask?: HlsDownloadTask;
  onTaskAction: (task: HlsDownloadTask, action: HlsDownloadAction) => void;
}

function formatDuration(seconds?: number): string | null {
  if (seconds === undefined || !Number.isFinite(seconds)) {
    return null;
  }

  const total = Math.floor(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;

  return m > 0
    ? `${m} 分 ${s} 秒`
    : `${s} 秒`;
}

const KIND_LABEL: Record<DetectedVideo["kind"], string> = {
  file: "MP4/WebM",
  hls: "HLS 流媒体",
  dash: "DASH 流媒体",
  unknown: "未知类型",
};

function formatBandwidth(value?: number): string {
  if (
    value === undefined ||
    !Number.isFinite(value) ||
    value <= 0
  ) {
    return "未知";
  }

  return `${(value / 1_000_000).toFixed(2)} Mbps`;
}

function formatPlaylistDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return "未知";
  }

  const minutes = Math.floor(seconds / 60);
  const remaining = (seconds % 60).toFixed(1);

  return minutes > 0
    ? `${minutes} 分 ${remaining} 秒`
    : `${remaining} 秒`;
}

function HlsDetails({
  result,
  selectedVariantUri,
  variantResult,
  onSelectVariant,
}: {
  result?: HlsFetchResult;
  selectedVariantUri: string | null;
  variantResult?: HlsFetchResult;
  onSelectVariant: (uri: string | null) => void;
}) {
  if (!result) {
    return (
      <div className="hls-panel">
        <div className="hls-status">
          正在获取 M3U8 播放列表…
        </div>
      </div>
    );
  }

  if (!result.ok || !result.playlist) {
    return (
      <div className="hls-panel hls-error">
        <div className="hls-section-title">
          M3U8 解析失败
        </div>
        <div>
          HTTP 状态：{result.httpStatus ?? "未知"}
        </div>
        <div className="hls-error-text">
          {result.error ?? "未知错误"}
        </div>
      </div>
    );
  }

  const playlist = result.playlist;

  return (
    <div className="hls-panel">
      {playlist.type === "master" ? (
        <MasterDetails
          playlist={playlist}
          selectedVariantUri={selectedVariantUri}
          variantResult={variantResult}
          onSelectVariant={onSelectVariant}
        />
      ) : (
        <MediaDetails playlist={playlist} />
      )}
    </div>
  );
}

function MasterDetails({
  playlist,
  selectedVariantUri,
  variantResult,
  onSelectVariant,
}: {
  playlist: Extract<HlsPlaylist, { type: "master" }>;
  selectedVariantUri: string | null;
  variantResult?: HlsFetchResult;
  onSelectVariant: (uri: string | null) => void;
}) {
  const audioTracks = playlist.renditions.filter(
    (item) => item.type === "AUDIO"
  );

  // 自动选择：在可播放变体中取峰值带宽最高者。
  // I-Frame-only 变体只是预览轨道，不作为默认目标。
  const autoVariant = pickAutoVariant(playlist);

  const autoLabel = autoVariant
    ? `${
        autoVariant.resolution
          ? `${autoVariant.resolution.width}×${autoVariant.resolution.height}`
          : "分辨率未知"
      } · ${formatBandwidth(autoVariant.bandwidth)}`
    : "无可用变体";

  // 当前生效的 Variant：手动选择优先，否则回落到自动目标。
  const effectiveVariantUri =
    selectedVariantUri ?? autoVariant?.uri ?? null;

  return (
    <>
      <div className="hls-section-title">
        主播放列表 · Master Playlist
      </div>

      <div className="hls-section-label">
        可用清晰度（{playlist.variants.length}）
      </div>

      {playlist.variants.length === 0 ? (
        <div className="hls-empty">
          未发现视频清晰度信息
        </div>
      ) : (
        <div className="hls-variants">
          <label
            className={
              "hls-variant hls-variant-selectable" +
              (selectedVariantUri === null ? " is-selected" : "")
            }
            data-variant-uri="__auto__"
          >
            <input
              type="radio"
              name={`hls-variant-${playlist.url}`}
              checked={selectedVariantUri === null}
              onChange={() => onSelectVariant(null)}
            />

            <div className="hls-variant-body">
              <div className="hls-variant-top">
                <strong>自动（最高码率）</strong>
                <span>{autoLabel}</span>
              </div>
            </div>
          </label>

          {playlist.variants.map((variant, index) => {
            const resolution = variant.resolution
              ? `${variant.resolution.width}×${variant.resolution.height}`
              : "分辨率未知";

            return (
              <label
                className={
                  "hls-variant hls-variant-selectable" +
                  (selectedVariantUri === variant.uri
                    ? " is-selected"
                    : "")
                }
                data-variant-uri={variant.uri}
                key={`${variant.uri}-${index}`}
              >
                <input
                  type="radio"
                  name={`hls-variant-${playlist.url}`}
                  checked={selectedVariantUri === variant.uri}
                  onChange={() =>
                    onSelectVariant(variant.uri)
                  }
                />

                <div className="hls-variant-body">
                  <div className="hls-variant-top">
                    <strong>
                      {variant.name ?? resolution}
                    </strong>
                    <span>{resolution}</span>
                  </div>

                  <div className="hls-variant-meta">
                    峰值带宽：{formatBandwidth(variant.bandwidth)}
                  </div>

                  {variant.averageBandwidth !== undefined && (
                    <div className="hls-variant-meta">
                      平均带宽：
                      {formatBandwidth(variant.averageBandwidth)}
                    </div>
                  )}

                  {variant.frameRate !== undefined && (
                    <div className="hls-variant-meta">
                      帧率：{variant.frameRate} FPS
                    </div>
                  )}

                  {variant.codecs && (
                    <div className="hls-codecs">
                      编码：{variant.codecs}
                    </div>
                  )}

                  {variant.audioGroup && (
                    <div className="hls-variant-meta">
                      音轨组：{variant.audioGroup}
                    </div>
                  )}

                  {variant.iframeOnly && (
                    <div className="hls-variant-meta">
                      I-Frame 预览变体
                    </div>
                  )}
                </div>
              </label>
            );
          })}
        </div>
      )}

      {effectiveVariantUri && (
        <VariantPlaylist
          uri={effectiveVariantUri}
          auto={selectedVariantUri === null}
          result={variantResult}
        />
      )}

      <div className="hls-section-label">
        音轨（{audioTracks.length}）
      </div>

      {audioTracks.length === 0 ? (
        <div className="hls-empty">
          未声明独立音轨，音频可能封装在视频变体中。
        </div>
      ) : (
        audioTracks.map((track, index) => (
          <div
            className="hls-audio"
            key={`${track.groupId}-${track.name}-${index}`}
          >
            <strong>{track.name}</strong>
            {track.language && <span>{track.language}</span>}
            {track.isDefault && (
              <span className="hls-tag">默认</span>
            )}
            {track.autoselect && (
              <span className="hls-tag">自动选择</span>
            )}
          </div>
        ))
      )}

      <div className="hls-variant-meta">
        播放列表版本：{playlist.version ?? "未知"}
      </div>
    </>
  );
}

/**
 * 当前生效 Variant 对应的子播放列表。
 */
function VariantPlaylist({
  uri,
  auto,
  result,
}: {
  uri: string;
  auto: boolean;
  result?: HlsFetchResult;
}) {
  const name = shortUri(uri);

  return (
    <div className="hls-subplaylist" data-variant-uri={uri}>
      <div className="hls-section-label">
        子播放列表{auto ? "（自动目标）" : ""}
      </div>

      {!result ? (
        <div className="hls-status">
          正在获取子播放列表（{name}）…
        </div>
      ) : !result.ok || !result.playlist ? (
        <div className="hls-subplaylist-error">
          <div>子播放列表获取失败</div>
          <div>HTTP 状态：{result.httpStatus ?? "未知"}</div>
          <div className="hls-error-text">
            {result.error ?? "未知错误"}
          </div>
        </div>
      ) : result.playlist.type === "media" ? (
        <MediaDetails playlist={result.playlist} />
      ) : (
        <div className="hls-subplaylist-summary">
          已获取子播放列表（{name}）· 主播放列表 ·{" "}
          {result.playlist.variants.length} 个变体
        </div>
      )}
    </div>
  );
}

/**
 * 取 URI 的最后一段，便于在窄弹窗中展示。
 */
function shortUri(uri: string): string {
  try {
    const parsed = new URL(uri);
    return parsed.pathname.split("/").filter(Boolean).pop() ?? uri;
  } catch {
    return uri;
  }
}

/**
 * 分片列表：序号、时长、URI、加密信息、初始化段信息。
 */
function SegmentList({
  playlist,
}: {
  playlist: Extract<HlsPlaylist, { type: "media" }>;
}) {
  return (
    <>
      <div className="hls-section-label">
        分片列表（{playlist.segments.length}）
      </div>

      {playlist.segments.length === 0 ? (
        <div className="hls-empty">没有分片</div>
      ) : (
        <div className="hls-segments">
          {playlist.segments.map((segment) => (
            <div
              className="hls-segment"
              key={`${segment.sequence}-${segment.uri}`}
              data-sequence={segment.sequence}
            >
              <div className="hls-segment-head">
                <span className="hls-segment-seq">
                  #{segment.sequence}
                </span>
                <span className="hls-segment-duration">
                  {formatPlaylistDuration(segment.duration)}
                </span>
              </div>

              <div className="hls-segment-uri" title={segment.uri}>
                {shortUri(segment.uri)}
              </div>

              {segment.key && (
                <div className="hls-segment-meta">
                  加密：{segment.key.method}
                  {segment.key.uri
                    ? ` · ${shortUri(segment.key.uri)}`
                    : ""}
                  {segment.key.iv ? ` · IV ${segment.key.iv}` : ""}
                </div>
              )}

              {segment.map && (
                <div className="hls-segment-meta">
                  初始化段：{shortUri(segment.map.uri)}
                </div>
              )}

              {segment.byteRange && (
                <div className="hls-segment-meta">
                  字节范围：
                  {segment.byteRange.offset !== undefined
                    ? `${segment.byteRange.offset}+${segment.byteRange.length}`
                    : `${segment.byteRange.length}`}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function MediaDetails({
  playlist,
}: {
  playlist: Extract<HlsPlaylist, { type: "media" }>;
}) {
  const totalDuration = playlist.segments.reduce(
    (sum, segment) => sum + segment.duration,
    0
  );

  let status: string;
  if (playlist.playlistType === "VOD") {
    status = "VOD · 点播";
  } else if (playlist.playlistType === "EVENT") {
    status = playlist.endList
      ? "EVENT · 已结束"
      : "EVENT · 动态列表";
  } else if (playlist.endList) {
    status = "VOD · 已结束";
  } else {
    status = "动态列表 · 可能为直播";
  }

  return (
    <>
      <div className="hls-section-title">
        媒体播放列表 · Media Playlist
      </div>

      <div className="hls-media-status">{status}</div>

      <div className="hls-media-grid">
        <div>
          <strong>{playlist.segments.length}</strong>
          <span>分片数量</span>
        </div>
        <div>
          <strong>
            {formatPlaylistDuration(totalDuration)}
          </strong>
          <span>累计时长</span>
        </div>
        <div>
          <strong>
            {playlist.targetDuration ?? "未知"}
          </strong>
          <span>目标分片时长（秒）</span>
        </div>
        <div>
          <strong>{playlist.mediaSequence}</strong>
          <span>起始序列号</span>
        </div>
      </div>

      <div className="hls-variant-meta">
        播放列表类型：{playlist.playlistType ?? "未声明"}
      </div>
      <div className="hls-variant-meta">
        ENDLIST：{playlist.endList ? "是" : "否"}
      </div>

      <SegmentList playlist={playlist} />
    </>
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/**
 * 依据任务状态推导可用的操作按钮。
 *
 * 合并进行中不提供按钮；合并完成但保存失败时额外提供「重试保存」。
 */
function actionsFor(task: HlsDownloadTask): {
  key: HlsDownloadAction;
  label: string;
}[] {
  if (task.status === "downloading" || task.status === "queued") {
    return [
      { key: "pause", label: "暂停" },
      { key: "cancel", label: "取消" },
    ];
  }

  if (task.status === "paused") {
    return [
      { key: "resume", label: "继续" },
      { key: "cancel", label: "取消" },
    ];
  }

  if (task.status === "failed") {
    return [
      { key: "resume", label: "重试" },
      { key: "cancel", label: "取消" },
    ];
  }

  if (task.status !== "completed") return [];

  const actions: {
    key: HlsDownloadAction;
    label: string;
  }[] = [];

  if (task.merge?.status !== "merging") {
    actions.push({
      key: "merge",
      label:
        task.merge?.status === "merged" ||
        task.merge?.status === "failed"
          ? "重新合并"
          : "合并",
    });
  }

  if (
    task.merge?.status === "merged" &&
    (task.export?.status === "failed" ||
      task.audioExport?.status === "failed")
  ) {
    actions.push({ key: "export", label: "重试保存" });
  }

  return actions;
}

/** 独立音轨的状态文案：下载进度 + 落盘结果 */
function audioText(task: HlsDownloadTask): string {
  const audio = task.audio;

  if (!audio) return "";

  const head =
    `独立音轨 ${audio.name}` +
    `（${audio.completed}/${audio.total}，` +
    `${formatBytes(audio.bytes)}）`;

  if (audio.status === "downloading") {
    return `${head} · 下载中…`;
  }

  if (audio.status === "failed") {
    return `${head} · 下载失败：${
      audio.error ?? "未知错误"
    }`;
  }

  // 已与视频复用为单个 MP4：音轨不再单独保存
  if (task.merge?.remuxed) {
    return `${head} · 已复用进视频文件`;
  }

  const exp = task.audioExport;

  if (exp?.status === "saving") {
    return `${head} · 正在保存…`;
  }

  if (exp?.status === "saved") {
    return (
      `${head} · 已保存（` +
      `${formatBytes(exp.bytes ?? audio.bytes)}` +
      `${exp.integrity ? `，${exp.integrity}` : ""}）`
    );
  }

  if (exp?.status === "failed") {
    return `${head} · 保存失败：${
      exp.error ?? "未知错误"
    }`;
  }

  return head;
}

/**
 * HLS 分片下载进度：状态文案 + 进度条 + 重试提示 + 操作按钮。
 *
 * 同时供当前页面卡片与「全部下载任务」列表复用，保证两处状态与操作一致。
 */
export function HlsDownloadStatus({
  task,
  onAction,
}: {
  task: HlsDownloadTask;
  onAction: (
    task: HlsDownloadTask,
    action: HlsDownloadAction
  ) => void;
}) {
  let text: string;

  switch (task.status) {
    case "queued":
      text = "准备下载分片…";
      break;

    case "downloading":
      text =
        `下载分片 ${task.completed}/${task.total}` +
        ` · ${formatBytes(task.bytes)}`;
      break;

    case "paused":
      text =
        `已暂停（${task.completed}/${task.total}，` +
        `${formatBytes(task.bytes)}）`;
      break;

    case "canceled":
      text = "已取消";
      break;

    case "completed": {
      const merge = task.merge;
      const exp = task.export;
      const base =
        `分片下载完成（${task.completed}/${task.total}，` +
        `${formatBytes(task.bytes)}）`;

      if (merge?.status === "merging") {
        text = `${base} · 正在合并…`;
      } else if (merge?.status === "failed") {
        text = `${base} · 合并失败：${
          merge.error ?? "未知错误"
        }`;
      } else if (merge?.status !== "merged") {
        text = base;
      } else {
        const merged = merge.remuxed
          ? `已复用（视频 + 音轨，${
              merge.segmentCount ?? task.completed
            } 个分片，${formatBytes(merge.bytes ?? 0)}）· MP4`
          : `已合并（${merge.segmentCount ?? task.completed} 个分片，` +
            `${formatBytes(merge.bytes ?? 0)}）· ` +
            `${merge.format === "fmp4" ? "MP4" : "TS"}`;

        if (exp?.status === "saving") {
          text = `${merged} · 正在保存…`;
        } else if (exp?.status === "saved") {
          text =
            `${merged} · 已保存（` +
            `${formatBytes(exp.bytes ?? merge.bytes ?? 0)}` +
            `${exp.integrity ? `，${exp.integrity}` : ""}）`;
        } else if (exp?.status === "failed") {
          text = `${merged} · 保存失败：${
            exp.error ?? "未知错误"
          }`;
        } else {
          text = merged;
        }
      }
      break;
    }

    default:
      text = `下载失败：${task.error ?? "未知错误"}`;
  }

  const percent =
    task.total > 0
      ? Math.round((task.completed / task.total) * 100)
      : 0;

  const actions = actionsFor(task);

  return (
    <div
      className="hls-download"
      data-task-status={task.status}
      data-merge-status={task.merge?.status ?? ""}
      data-merge-remuxed={task.merge?.remuxed ? "true" : ""}
      data-export-status={task.export?.status ?? ""}
      data-export-filename={task.export?.filename ?? ""}
      data-audio-status={task.audio?.status ?? ""}
      data-audio-export-status={task.audioExport?.status ?? ""}
      data-audio-export-filename={
        task.audioExport?.filename ?? ""
      }
    >
      <div className="hls-download-text">{text}</div>

      {task.audio && (
        <div className="hls-download-audio">
          {audioText(task)}
        </div>
      )}

      {task.retries > 0 && (
        <div className="hls-download-retry">
          已重试 {task.retries} 次
        </div>
      )}

      {task.total > 0 && (
        <div className="hls-download-bar">
          <i style={{ width: `${percent}%` }} />
        </div>
      )}

      {actions.length > 0 && (
        <div className="hls-download-actions">
          {actions.map((action) => (
            <button
              key={action.key}
              type="button"
              className={`hls-download-action hls-download-${action.key}`}
              onClick={() => onAction(task, action.key)}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function VideoCard({
  video,
  downloading,
  onDownload,
  hlsResults,
  selectedVariantUri,
  onSelectVariant,
  onRequestPlaylist,
  downloadTask,
  onTaskAction,
}: Props) {
  const hlsResult =
    video.kind === "hls"
      ? hlsResults.get(video.url)
      : undefined;

  // 自动模式下的目标 Variant
  const autoVariant =
    hlsResult?.playlist?.type === "master"
      ? pickAutoVariant(hlsResult.playlist)
      : undefined;

  const effectiveVariantUri =
    selectedVariantUri ?? autoVariant?.uri ?? null;

  const variantResult = effectiveVariantUri
    ? hlsResults.get(effectiveVariantUri)
    : undefined;

  // 自动模式也要获取对应子播放列表；手动选择后同样由这里驱动。
  useEffect(() => {
    if (!effectiveVariantUri) return;
    if (hlsResults.has(effectiveVariantUri)) return;

    onRequestPlaylist(effectiveVariantUri);
  }, [effectiveVariantUri, hlsResults, onRequestPlaylist]);

  const res =
    video.width && video.height
      ? `${video.width}×${video.height}`
      : "分辨率未知";

  const duration = formatDuration(video.duration);

  const host = (() => {
    try {
      return new URL(video.url).hostname;
    } catch {
      return "";
    }
  })();

  const sizeText = formatFileSize(video.sizeBytes);

  const sizeLabel =
    video.sizeStatus === "known"
      ? sizeText
      : video.sizeStatus === "estimated"
        ? `约 ${sizeText}`
        : sizeText;

  const sourceLabel = video.sources
    .map((source) =>
      source === "video-element" ? "网页视频" : "网络资源"
    )
    .join(" + ");

  const supported =
    video.kind === "file" ||
    video.kind === "unknown" ||
    video.kind === "hls";

  // HLS 分片任务未结束时不允许重复触发
  const taskActive =
    downloadTask?.status === "queued" ||
    downloadTask?.status === "downloading" ||
    downloadTask?.status === "paused";

  return (
    <div className="video-card">
      <div className="video-card-main">
        <span className="video-kind">
          {KIND_LABEL[video.kind]}
        </span>

        <span className="video-meta">{res}</span>

        {duration && (
          <span className="video-meta">{duration}</span>
        )}
      </div>

      <div className="video-details">
        <span>{host}</span>
        <span>{sizeLabel}</span>
      </div>

      {video.sizeStatus === "estimated" && (
        <div className="size-hint">
          文件大小为估算值
        </div>
      )}

      <div className="video-source">
        来源：{sourceLabel}
      </div>

      {video.kind === "hls" && (
        <HlsDetails
          result={hlsResult}
          selectedVariantUri={selectedVariantUri}
          variantResult={variantResult}
          onSelectVariant={onSelectVariant}
        />
      )}

      <div className="video-url" title={video.url}>
        {video.url}
      </div>

      <button
        className="download-btn"
        disabled={downloading || !supported || taskActive}
        onClick={() => onDownload(video)}
      >
        {!supported
          ? "暂不支持下载"
          : downloading
            ? "下载中…"
            : downloadTask?.status === "paused"
              ? "已暂停"
              : taskActive
                ? "下载中…"
                : "下载"}
      </button>

      {video.kind === "hls" && downloadTask && (
        <HlsDownloadStatus
          task={downloadTask}
          onAction={onTaskAction}
        />
      )}
    </div>
  );
}
