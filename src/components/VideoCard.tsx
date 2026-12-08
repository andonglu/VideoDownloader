import { createContext, useContext, useEffect, useState } from "react";

import type { DetectedVideo } from "../types/video";
import { formatFileSize, suggestedFilenameStem } from "../types/video";
import type {
  HlsFetchResult,
  HlsPlaylist,
} from "../types/hls";
import type {
  DashAdaptationSet,
  DashDownloadAction,
  DashDownloadTask,
  DashFetchResult,
  DashRepresentation,
} from "../types/dash";
import type {
  HlsDownloadTask,
  HlsDownloadAction,
  HlsExportState,
  HlsOutputFormat,
} from "../types/download";
import type { DirectDownloadTask } from "../types/task";
import type {
  LiveRecordingAction,
  LiveRecordingTask,
} from "../types/live";
import {
  classifySnapshot,
  describeKind,
  snapshotOf,
} from "../services/hlsLive";
import {
  isAudioOnlyDashTask,
  wrapDashTask,
  wrapDirectTask,
  wrapHlsTask,
  wrapLiveTask,
} from "../services/taskListView";
import { isChromeDownloadId } from "../services/exportReconcile";
import { normalizeErrorMessage } from "../services/taskProgress";
import {
  TaskProgressMeta,
  taskProgressDataAttrs,
} from "./TaskProgressMeta";
import {
  canConfirmUnifiedTask,
  canDeleteUnifiedTask,
  canReexportUnifiedTask,
  reexportActionLabel,
  canSaveOriginalTs,
  hasNativeSaveAttempt,
} from "../services/taskHistory";

import { pickAutoVariant } from "../services/hlsSelection";
import {
  findTrack,
  isEncryptedManifest,
  pickAutoRepresentation,
  resolveRepresentation,
  summarizeRepresentation,
} from "../services/dashSelection";

export type HlsTaskActionHandler = (
  task: HlsDownloadTask,
  action: HlsDownloadAction,
  outputFormat?: HlsOutputFormat
) => void;

export type LiveTaskActionHandler = (
  task: LiveRecordingTask,
  action: LiveRecordingAction,
  outputFormat?: HlsOutputFormat,
  volumeOrdinal?: number
) => void;

export type DirectDownloadAction = "pause" | "resume" | "cancel" | "delete";
export type DirectTaskActionHandler = (
  task: DirectDownloadTask,
  action: DirectDownloadAction
) => void;

interface Props {
  video: DetectedVideo;
  filenameDraft?: string;
  onFilenameDraftChange?: (draft: string | null) => void;
  directTask?: DirectDownloadTask;
  onDirectTaskAction?: DirectTaskActionHandler;
  downloading: boolean;
  onDownload: (video: DetectedVideo, filenameStem: string) => void;
  hlsResults: Map<string, HlsFetchResult>;
  selectedVariantUri: string | null;
  onSelectVariant: (uri: string | null) => void;
  onRequestPlaylist: (uri: string) => void;
  dashResult?: DashFetchResult;
  dashTask?: DashDownloadTask;
  onDashTaskAction: (
    task: DashDownloadTask,
    action: DashDownloadAction
  ) => void;
  selectedRepresentations: Map<string, string>;
  onSelectRepresentation: (
    kind: "video" | "audio",
    id: string | null
  ) => void;
  downloadTask?: HlsDownloadTask;
  onTaskAction: HlsTaskActionHandler;
  liveTask?: LiveRecordingTask;
  onLiveRecord: (
    video: DetectedVideo,
    variantUri: string | null,
    filenameStem: string
  ) => void;
  onLiveAction: LiveTaskActionHandler;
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
  mse: "MSE 分片",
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
          {normalizeErrorMessage(result.error)}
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

/**
 * 取地址的末两级路径。
 *
 * 只取文件名会让不同轨道的分片看起来完全一样（都是 `seg-00001.m4s`），
 * 保留上一级目录（`v720/seg-00001.m4s`）才能一眼分辨轨道。
 */
function shortPathOf(uri: string): string {
  const parts = uri.split("?")[0].split("/").filter(Boolean);
  const tail = parts.slice(-2).join("/") || uri;

  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

function DashTrack({
  kind,
  adaptation,
  selectedId,
  onSelect,
}: {
  kind: "video" | "audio";
  adaptation: DashAdaptationSet;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const auto = pickAutoRepresentation(adaptation);

  const describe = (representation: DashRepresentation): string => {
    const label = kind === "audio"
      ? "音轨"
      : representation.width && representation.height
        ? `${representation.width}×${representation.height}`
        : "分辨率未知";

    return `${label} · ${formatBandwidth(representation.bandwidth)}`;
  };

  return (
    <>
      <div className="dash-section-label">
        {kind === "video" ? "视频清晰度" : "音轨"}（
        {adaptation.representations.length}）
      </div>

      <div className="dash-tracks">
        <label
          className={
            "dash-track" +
            (selectedId === null ? " is-selected" : "")
          }
          data-dash-track={kind}
          data-representation-id="__auto__"
        >
          <input
            type="radio"
            name={`dash-${kind}-${adaptation.id ?? "track"}`}
            checked={selectedId === null}
            onChange={() => onSelect(null)}
          />

          <div className="dash-track-body">
            <div className="dash-track-top">
              <strong>自动（最高码率）</strong>
              <span>{auto ? describe(auto) : "无可用轨道"}</span>
            </div>
          </div>
        </label>

        {adaptation.representations.map((representation) => {
          const summary = summarizeRepresentation(representation);

          return (
            <label
              className={
                "dash-track" +
                (selectedId === representation.id
                  ? " is-selected"
                  : "")
              }
              data-dash-track={kind}
              data-representation-id={representation.id}
              key={representation.id}
            >
              <input
                type="radio"
                name={`dash-${kind}-${adaptation.id ?? "track"}`}
                checked={selectedId === representation.id}
                onChange={() => onSelect(representation.id)}
              />

              <div className="dash-track-body">
                <div className="dash-track-top">
                  <strong>{describe(representation)}</strong>
                  <span>
                    {representation.segmentBase && summary.segments === 0
                      ? "待解析索引"
                      : `${summary.segments} 个分片`}
                  </span>
                </div>

                {representation.codecs && (
                  <div className="dash-codecs">
                    编码：{representation.codecs}
                  </div>
                )}

                <div className="dash-track-meta">
                  {kind === "video" && representation.frameRate !== undefined && (
                    <span>{representation.frameRate} FPS</span>
                  )}
                  {adaptation.language && (
                    <span>{adaptation.language}</span>
                  )}
                  {summary.encrypted && (
                    <span className="dash-tag">已加密</span>
                  )}
                </div>
              </div>
            </label>
          );
        })}
      </div>
    </>
  );
}

/** 分片列表：只渲染前 20 条，避免上千条 DOM 拖慢 Popup */
const DASH_SEGMENT_PREVIEW = 20;

function DashSegments({
  adaptation,
  selectedId,
}: {
  adaptation: DashAdaptationSet;
  selectedId: string | null;
}) {
  const representation = resolveRepresentation(
    adaptation,
    selectedId
  );

  if (!representation) return null;

  if (representation.segmentBase && representation.segments.length === 0) {
    return <div className="dash-section-label">分片（待解析索引）</div>;
  }

  const summary = summarizeRepresentation(representation);
  const shown = representation.segments.slice(
    0,
    DASH_SEGMENT_PREVIEW
  );

  return (
    <>
      <div className="dash-section-label">
        分片（{summary.segments}，累计{" "}
        {formatPlaylistDuration(summary.duration)}）
      </div>

      {summary.initUri && (
        <div className="dash-init" title={summary.initUri}>
          初始化段：{shortPathOf(summary.initUri)}
        </div>
      )}

      <div className="dash-segments">
        {shown.map((segment) => (
          <div className="dash-segment" key={segment.number}>
            <span>#{segment.number}</span>
            <span>
              {segment.time.toFixed(2)}s +{" "}
              {segment.duration.toFixed(2)}s
            </span>
            <code title={segment.uri}>
              {shortPathOf(segment.uri)}
            </code>
          </div>
        ))}
      </div>

      {representation.segments.length > shown.length && (
        <div className="dash-empty">
          共 {representation.segments.length} 条，仅显示前{" "}
          {DASH_SEGMENT_PREVIEW} 条
        </div>
      )}
    </>
  );
}

function DashDetails({
  result,
  videoUrl,
  selectedRepresentations,
  onSelectRepresentation,
}: {
  result?: DashFetchResult;
  videoUrl: string;
  selectedRepresentations: Map<string, string>;
  onSelectRepresentation: (
    kind: "video" | "audio",
    id: string | null
  ) => void;
}) {
  if (!result) {
    return (
      <div className="dash-panel">
        <div className="dash-status">正在获取 MPD 清单…</div>
      </div>
    );
  }

  if (!result.ok || !result.manifest) {
    return (
      <div className="dash-panel dash-error">
        <div className="dash-section-title">MPD 解析失败</div>
        <div>HTTP 状态：{result.httpStatus ?? "未知"}</div>
        <div className="dash-error-text">
          {normalizeErrorMessage(result.error)}
        </div>
      </div>
    );
  }

  const manifest = result.manifest;
  const videoTrack = findTrack(manifest, "video");
  const audioTrack = findTrack(manifest, "audio");
  const audioOnly = !videoTrack && !!audioTrack;
  const encrypted = isEncryptedManifest(manifest);

  // 分片列表跟主轨道走：优先视频，纯音频流则用音轨
  const primary = videoTrack ?? audioTrack;

  const selectedVideoId =
    selectedRepresentations.get(`${videoUrl}|video`) ?? null;
  const selectedAudioId =
    selectedRepresentations.get(`${videoUrl}|audio`) ?? null;

  const duration = manifest.mediaPresentationDuration;

  return (
    <div className="dash-panel">
      <div className="dash-section-title">
        DASH 清单 · MPD
      </div>

      <div className="dash-overview">
        <span>
          时长{" "}
          {duration === undefined
            ? "未知"
            : formatPlaylistDuration(duration)}
        </span>
        {!audioOnly && (
          <span>视频 {videoTrack?.representations.length ?? 0}</span>
        )}
        <span>
          音轨 {audioTrack?.representations.length ?? 0}
        </span>
        {encrypted && (
          <span className="dash-tag">已加密（CENC）</span>
        )}
      </div>

      {videoTrack ? (
        <DashTrack
          kind="video"
          adaptation={videoTrack}
          selectedId={selectedVideoId}
          onSelect={(id) => onSelectRepresentation("video", id)}
        />
      ) : !audioOnly && (
        <div className="dash-empty">清单中没有视频轨道</div>
      )}

      {audioTrack && (
        <DashTrack
          kind="audio"
          adaptation={audioTrack}
          selectedId={selectedAudioId}
          onSelect={(id) => onSelectRepresentation("audio", id)}
        />
      )}

      {primary && (
        <DashSegments
          adaptation={primary}
          selectedId={
            primary === videoTrack ? selectedVideoId : selectedAudioId
          }
        />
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
            {normalizeErrorMessage(result.error)}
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

// 返回 null 时保留现有保存/对账入口，不再通过合并改变输出格式。
export function hlsOutputAction(
  task: HlsDownloadTask | LiveRecordingTask,
  mp4Enabled = true
): { format: HlsOutputFormat; canChoose: boolean; retry: boolean; originalLabel: string; offerOriginalTs: boolean } | null {
  const isLive = "hasAudio" in task;
  const ready = isLive
    ? task.status === "stopped" && task.segments > 0
    : task.status === "completed";
  if (
    !ready || task.tsExportAttempt || task.merge?.status === "merging" ||
    hasNativeSaveAttempt(task.export) || hasNativeSaveAttempt(task.audioExport)
  ) return null;

  const offerOriginalTs = canSaveOriginalTs(task);
  const retry = task.merge?.status === "failed" || task.merge?.status === "merged" ||
    task.export?.status === "failed" || task.audioExport?.status === "failed";

  const eligible = task.sourceFormat === "ts" && !(isLive ? task.hasAudio : task.audio);
  return {
    format: task.outputFormat ?? "original",
    canChoose: mp4Enabled && eligible && !offerOriginalTs,
    retry,
    originalLabel: task.sourceFormat === "ts" ? "原格式（TS）" : "原格式",
    offerOriginalTs,
  };
}

function HlsOutputSave({
  output,
  onSave,
  onSaveOriginalTs,
}: {
  output: NonNullable<ReturnType<typeof hlsOutputAction>>;
  onSave: (format: HlsOutputFormat) => void;
  onSaveOriginalTs: () => void;
}) {
  const [format, setFormat] = useState(output.format);
  return (
    <>
      {output.canChoose && (
        <label>
          输出格式 {" "}
          <select
            value={format}
            onChange={(event) => setFormat(event.target.value === "mp4" ? "mp4" : "original")}
          >
            <option value="original">{output.originalLabel}</option>
            <option value="mp4">MP4（转封装）</option>
          </select>
        </label>
      )}
      <button
        type="button"
        className="hls-download-action hls-download-merge"
        onClick={() => onSave(output.canChoose ? format : output.format)}
      >
        {format === "mp4"
          ? output.retry ? "重试保存 MP4" : "保存 MP4"
          : `${output.retry ? "重试保存" : "保存"}${output.originalLabel}`}
      </button>
      {output.offerOriginalTs && (
        <button
          type="button"
          className="hls-download-action hls-download-save-original-ts"
          onClick={onSaveOriginalTs}
        >
          保存原始 TS（无需重新下载）
        </button>
      )}
    </>
  );
}

type StreamTsTask = HlsDownloadTask | LiveRecordingTask;
type StreamTsEngine = "hls" | "live";

export const StreamOriginalTs = createContext<{
  onStart: (engine: StreamTsEngine, task: StreamTsTask) => void;
  pending: ReadonlySet<string>;
} | null>(null);

// 仅预筛任务快照；分片和导出资格由运行时校验。
export function canStreamOriginalTs(task: StreamTsTask): boolean {
  const ready = "hasAudio" in task
    ? task.status === "stopped" && task.segments > 0 && !task.hasAudio && task.audioSegments === 0
    : task.status === "completed" && task.completed > 0 && !task.audio;
  return ready && task.bytes > 0 && task.sourceFormat === "ts" &&
    !task.audioExport && !task.tsExportAttempt && task.merge?.status !== "merging" &&
    (task.export === undefined || task.export.status === "failed");
}

function useStreamTsControls(engine: StreamTsEngine, task: StreamTsTask) {
  const stream = useContext(StreamOriginalTs);
  const pending = stream?.pending.has(`${engine}:${task.id}`) ?? false;
  const streaming = task.tsExportAttempt?.mode === "stream";
  const progress = streaming
    ? task.tsExportAttempt?.cancellable ? "正在流式保存原始 TS…" : "流式保存正在收尾…"
    : pending ? "正在处理流式保存请求…" : null;
  return {
    pending,
    progress,
    start: stream && !pending && canStreamOriginalTs(task) ? () => stream.onStart(engine, task) : null,
  };
}

// 两处任务卡片共用 Popup 的请求状态；取消成功后仍等待运行时结束该尝试。
export const PendingTsExportCancels = createContext<ReadonlyMap<string, string>>(new Map());

function CancelTsExportButton({ task, engine, onCancel }: {
  task: HlsDownloadTask | LiveRecordingTask;
  engine: "hls" | "live";
  onCancel: () => void;
}) {
  const pending = useContext(PendingTsExportCancels);
  const attempt = task.tsExportAttempt;
  if (!attempt?.cancellable) return null;
  const cancelling = pending.get(`${engine}:${task.id}`) === attempt.id;
  const operation = attempt.mode === "stream" ? "流式保存" : "转封装";
  return (
    <button
      type="button"
      className="hls-download-action hls-download-cancel-ts-export"
      disabled={cancelling}
      onClick={onCancel}
    >
      {cancelling ? `正在取消${operation}…` : `取消${operation}`}
    </button>
  );
}

/**
 * HLS 分片下载的其他操作。输出格式与保存入口由 hlsOutputAction 决定。
 */
function actionsFor(task: HlsDownloadTask, showSave: boolean): {
  key: HlsDownloadAction;
  label: string;
}[] {
  if (task.tsExportAttempt) return [];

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

  if (task.status === "failed" || task.status === "canceled") {
    const actions: {
      key: HlsDownloadAction;
      label: string;
    }[] =
      task.status === "failed"
        ? [
            { key: "resume", label: "重试" },
            { key: "cancel", label: "取消" },
          ]
        : [];

    if (canDeleteUnifiedTask(wrapHlsTask(task))) {
      actions.push({ key: "delete", label: "删除" });
    }

    return actions;
  }

  if (task.status !== "completed") return [];

  const item = wrapHlsTask(task);
  const actions: {
    key: HlsDownloadAction;
    label: string;
  }[] = [];

  if (canConfirmUnifiedTask(item)) {
    actions.push({ key: "confirm-save", label: "确认保存结果" });
  }
  const reexport = showSave ? null : reexportActionLabel(item);
  if (reexport) {
    actions.push({ key: "export", label: reexport });
  }

  if (canDeleteUnifiedTask(item)) {
    actions.push({ key: "delete", label: "删除" });
  }

  return actions;
}

type SaveProduct = Pick<
  HlsExportState,
  "status" | "filename" | "actualFilename" | "chromeDownloadId" | "bytes" | "integrity" | "error"
>;

export async function showSavedDownload(id: number): Promise<boolean> {
  if (!isChromeDownloadId(id)) return false;

  try {
    const items = await chrome.downloads.search({ id });
    if (!items.some((item) => item.id === id && item.state === "complete" && item.exists)) {
      return false;
    }
    await chrome.downloads.show(id);
    return true;
  } catch {
    return false;
  }
}

function LocateSavedDownload({ id }: { id: number }) {
  const [locating, setLocating] = useState(false);
  const [missing, setMissing] = useState(false);

  return (
    <>
      <button
        type="button"
        className="hls-download-action save-product-locate"
        disabled={locating}
        onClick={async () => {
          setLocating(true);
          setMissing(!(await showSavedDownload(id)));
          setLocating(false);
        }}
      >
        在文件夹中显示
      </button>
      {missing && (
        <div className="save-product-location-error" role="status">
          无法定位文件：下载记录不可用或文件已不存在。
        </div>
      )}
    </>
  );
}

function SaveProductRow({
  track,
  product,
  summary,
  fallbackBytes,
  fileLabel,
}: {
  track: "video" | "audio" | "direct";
  product: SaveProduct;
  summary: string;
  fallbackBytes?: number;
  fileLabel?: string;
}) {
  let result: string;
  switch (product.status) {
    case "saving":
      result = "正在保存…";
      break;
    case "unknown":
      result = "保存结果待确认";
      break;
    case "failed":
      result = `保存失败：${normalizeErrorMessage(product.error)}`;
      break;
    case "saved": {
      const bytes = product.bytes ?? fallbackBytes;
      result = bytes === undefined
        ? "已保存"
        : `已保存（${formatBytes(bytes)}${product.integrity ? `，${product.integrity}` : ""}）`;
      break;
    }
  }

  const actualFilename = product.actualFilename;
  return (
    <div className="save-product" data-save-product={track} data-save-status={product.status}>
      <div>{summary} · {result}</div>
      <div>
        {fileLabel ?? (track === "video" ? "视频文件" : track === "audio" ? "独立音轨文件" : "文件")}
        {actualFilename
          ? <>：<span data-save-actual-filename>{actualFilename}</span></>
          : product.filename
            ? <>（请求名）：<span data-save-requested-filename>{product.filename}</span></>
            : "：文件名未知"}
      </div>
      {product.status === "saved" && isChromeDownloadId(product.chromeDownloadId) && (
        <LocateSavedDownload key={product.chromeDownloadId} id={product.chromeDownloadId} />
      )}
    </div>
  );
}

/** 独立音轨下载进度，保存结果由共用产物行展示。 */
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
      normalizeErrorMessage(audio.error)
    }`;
  }

  // 已与视频复用为单个 MP4：音轨不再单独保存
  if (task.merge?.remuxed) {
    return `${head} · 已复用进视频文件`;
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
  onAction: HlsTaskActionHandler;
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
      const base =
        `分片下载完成（${task.completed}/${task.total}，` +
        `${formatBytes(task.bytes)}）`;

      if (merge?.status === "merging") {
        text = `${base} · 正在合并…`;
      } else if (merge?.status === "failed") {
        text = `${base} · 合并失败：${
          normalizeErrorMessage(merge.error)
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

        text = merged;
      }
      break;
    }

    default:
      text = `下载失败：${normalizeErrorMessage(task.error)}`;
  }

  const percent =
    task.total > 0
      ? Math.round((task.completed / task.total) * 100)
      : 0;

  const stream = useStreamTsControls("hls", task);
  const output = stream.pending ? null : hlsOutputAction(task);
  const actions = stream.pending ? [] : actionsFor(task, output !== null);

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
      {...taskProgressDataAttrs(wrapHlsTask(task))}
    >
      <div className="hls-download-text">
        {task.export
          ? <SaveProductRow track="video" product={task.export} summary={text} fallbackBytes={task.merge?.bytes} />
          : text}
      </div>
      <TaskProgressMeta item={wrapHlsTask(task)} />

      {(task.audio || task.audioExport) && (
        <div className="hls-download-audio">
          {!task.merge?.remuxed && task.audioExport
            ? <SaveProductRow track="audio" product={task.audioExport} summary={audioText(task) || "独立音轨"} fallbackBytes={task.audio?.bytes} />
            : audioText(task)}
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

      {stream.progress && <div role="status">{stream.progress}</div>}
      {stream.start && (
        <div className="hls-download-text">仅限单轨 TS（可含音视频）；不支持 fMP4、独立音轨、缺片或断点。</div>
      )}
      {(output || actions.length > 0 || task.tsExportAttempt?.cancellable || stream.start) && (
        <div className="hls-download-actions">
          <CancelTsExportButton task={task} engine="hls" onCancel={() => onAction(task, "cancel-ts-export")} />
          {output && (
            <HlsOutputSave
              key={`${task.id}:${output.format}:${output.canChoose}`}
              output={output}
              onSave={(format) => onAction(task, "merge", format)}
              onSaveOriginalTs={() => onAction(task, "save-original-ts")}
            />
          )}
          {stream.start && (
            <button type="button" className="hls-download-action hls-download-stream-original-ts" onClick={stream.start}>
              流式保存原始 TS
            </button>
          )}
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
      {actions.some((action) => action.key === "delete") && <TaskDeleteImpact />}
    </div>
  );
}


function TaskDeleteImpact({ direct = false }: { direct?: boolean }) {
  return (
    <p className="task-delete-impact">
      {direct
        ? "删除仅移除扩展任务记录。"
        : "删除会移除扩展任务记录和分片缓存，之后无法从扩展重新导出。"}
      已保存文件和浏览器下载历史不受影响。
    </p>
  );
}

function actionsForDirect(task: DirectDownloadTask): {
  key: DirectDownloadAction;
  label: string;
}[] {
  const actions: { key: DirectDownloadAction; label: string }[] = [];
  if (task.status === "downloading") {
    actions.push({ key: "pause", label: "暂停" });
    actions.push({ key: "cancel", label: "取消" });
  } else if (task.status === "paused") {
    actions.push({ key: "resume", label: "继续" });
    actions.push({ key: "cancel", label: "取消" });
  } else if (task.status === "queued") {
    actions.push({ key: "cancel", label: "取消" });
  }
  if (canDeleteUnifiedTask(wrapDirectTask(task))) {
    actions.push({ key: "delete", label: "删除" });
  }
  return actions;
}

export function DirectDownloadStatus({
  task,
  onAction,
}: {
  task: DirectDownloadTask;
  onAction: DirectTaskActionHandler;
}) {
  const item = wrapDirectTask(task);
  const sizeText =
    task.totalBytes
      ? "（" + formatBytes(task.bytes) + " / " + formatBytes(task.totalBytes) + "）"
      : task.bytes > 0
        ? "（" + formatBytes(task.bytes) + "）"
        : "";
  let text: string;
  switch (task.status) {
    case "queued":
      text = "等待下载空位…";
      break;
    case "downloading":
      text = "正在下载" + (task.filename ? " " + task.filename : "") + sizeText;
      break;
    case "paused":
      text =
        "已暂停" +
        (task.filename ? " " + task.filename : "") +
        (task.bytes > 0 ? "（" + formatBytes(task.bytes) + "）" : "");
      break;
    case "completed":
      text = "下载完成";
      break;
    case "canceled":
      text = "已取消";
      break;
    default:
      text = "下载失败：" + normalizeErrorMessage(task.error);
  }

  const percent =
    task.totalBytes && task.totalBytes > 0
      ? Math.min(100, Math.round((task.bytes / task.totalBytes) * 100))
      : 0;
  const actions = actionsForDirect(task);

  return (
    <div
      className="hls-download direct-download"
      data-direct-task={task.id}
      data-task-status={task.status}
      data-task-filename={task.filename ?? ""}
      data-chrome-download-id={
        typeof task.chromeDownloadId === "number"
          ? String(task.chromeDownloadId)
          : ""
      }
      {...taskProgressDataAttrs(item)}
    >
      <div className="hls-download-text">
        {task.status === "completed" ? (
          <SaveProductRow
            track="direct"
            summary={text}
            product={{
              status: "saved",
              actualFilename: isChromeDownloadId(task.chromeDownloadId) ? task.filename : undefined,
              filename: task.filename,
              chromeDownloadId: task.chromeDownloadId,
              bytes: task.bytes > 0 ? task.bytes : undefined,
            }}
          />
        ) : text}
      </div>
      <TaskProgressMeta item={item} />
      {task.totalBytes && task.totalBytes > 0 ? (
        <div className="hls-download-bar">
          <i style={{ width: `${percent}%` }} />
        </div>
      ) : null}
      {actions.some((action) => action.key === "delete") && <TaskDeleteImpact direct />}
      {actions.length > 0 && (
        <div className="hls-download-actions">
          {actions.map((action) => (
            <button
              key={action.key}
              type="button"
              className={`hls-download-action hls-download-${action.key} direct-download-${action.key}`}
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

/** HLS 直播录制状态（C 阶段：录制中 / 已停止 / 失败 + 停止按钮） */
export function LiveRecordingStatus({
  task,
  onAction,
}: {
  task: LiveRecordingTask;
  onAction: LiveTaskActionHandler;
}) {
  const text = (() => {
    switch (task.status) {
      case "queued":
        return "等待录制空位…";
      case "starting":
        return "正在启动录制…";
      case "observing":
        return `识别中 · ${describeKind(task.kind)}`;
      case "recording":
        return `录制中 · ${task.segments} 个分片${
          task.audioSegments
            ? `（视频 ${task.segments} · 音轨 ${task.audioSegments}）`
            : ""
        } · ${formatBytes(task.bytes)}${
          task.retries ? ` · 已重试 ${task.retries} 次` : ""
        }`;
      case "paused":
        return `已暂停 · ${task.segments} 个分片 · ${formatBytes(task.bytes)}`;
      case "stopped": {
        const base = `录制已停止 · 共 ${task.segments} 个分片 · ${formatBytes(task.bytes)}`;
        const merge = task.merge
          ? task.merge.status === "merged"
            ? ` · 已合并（${task.merge.segmentCount ?? task.segments} 片，${task.merge.format?.toUpperCase() ?? ""}${task.merge.remuxed ? "，音视频复用" : ""}）`
            : task.merge.status === "failed"
              ? ` · 合并失败：${normalizeErrorMessage(task.merge.error)}`
              : " · 合并中…"
          : "";
        return base + merge;
      }
      default:
        return `录制失败：${normalizeErrorMessage(task.error)}`;
    }
  })();

  const stream = useStreamTsControls("live", task);
  const hasVolumes = Boolean(task.volumes?.length);
  const output = stream.pending || hasVolumes ? null : hlsOutputAction(task);
  const showActions = !stream.pending && !task.tsExportAttempt;
  type RecordingAction = Exclude<LiveRecordingAction, "merge" | "save-original-ts" | "cancel-ts-export" | "retry-volume-save" | "confirm-volume-save">;
  const actions: RecordingAction[] = [];

  if (showActions && task.status === "queued") {
    actions.push("stop");
  } else if (showActions && task.status === "paused") {
    actions.push("resume", "stop");
  } else if (showActions && (
    task.status === "starting" ||
    task.status === "observing" ||
    task.status === "recording"
  )) {
    actions.push("pause", "stop");
  } else if (showActions && (task.status === "stopped" || task.status === "failed")) {
    const item = wrapLiveTask(task);
    const reexport = output ? null : reexportActionLabel(item);
    if (!hasVolumes && canConfirmUnifiedTask(item)) actions.push("confirm-save");
    if (!hasVolumes && reexport) actions.push("retry-save");
    if (canDeleteUnifiedTask(item)) actions.push("delete");
  }

  const labels: Record<RecordingAction, string> = {
    pause: "暂停",
    resume: "继续",
    stop: "停止录制",
    "confirm-save": "确认保存结果",
    "retry-save": reexportActionLabel(wrapLiveTask(task)) ?? "重试保存",
    delete: "删除",
  };

  return (
    <div
      className="hls-download"
      data-live-status={task.status}
      data-live-task={task.id}
      data-live-segments={task.segments}
      data-live-audio-segments={task.audioSegments}
      data-live-bytes={task.bytes}
      data-live-retries={task.retries}
      data-live-merge={task.merge?.status ?? null}
      data-live-volumes={task.volumes?.length ?? null}
      data-live-export={task.export?.status ?? null}
      data-live-export-filename={task.export?.filename ?? null}
      {...taskProgressDataAttrs(wrapLiveTask(task))}
    >
      <div className="hls-download-text">
        {task.export
          ? <SaveProductRow track="video" product={task.export} summary={text} fallbackBytes={task.merge?.bytes} />
          : text}
      </div>
      <TaskProgressMeta item={wrapLiveTask(task)} />
      {!task.merge?.remuxed && task.audioExport && (
        <div className="hls-download-audio">
          <SaveProductRow track="audio" product={task.audioExport} summary="独立音轨" />
        </div>
      )}
      {hasVolumes && (
        <div className="hls-download-volumes">
          {task.volumes!.map((volume) => (
            <div
              key={volume.ordinal}
              className="hls-download-audio"
              data-live-volume={volume.ordinal}
              data-volume-segments={volume.segmentKeys.length}
              data-volume-bytes={volume.bytes}
              data-volume-seal={volume.sealReason ?? null}
              data-volume-export={volume.export?.status ?? null}
            >
              <div className="hls-download-text">
                卷 {volume.ordinal} · {volume.segmentKeys.length} 片 · {formatBytes(volume.bytes)} · {Math.round(volume.duration)} 秒
                {volume.sealReason
                  ? ` · 已封卷（${{ bytes: "字节", duration: "时长", discontinuity: "断点", init: "初始化段变化", stop: "停止" }[volume.sealReason]}）`
                  : " · 录制中"}
              </div>
              {volume.export && (
                <SaveProductRow track="video" product={volume.export} summary={`卷 ${volume.ordinal}`} fallbackBytes={volume.bytes} />
              )}
              {volume.export?.status === "failed" && (
                <button type="button" className="hls-download-action hls-download-retry-save" onClick={() => onAction(task, "retry-volume-save", undefined, volume.ordinal)}>
                  重试保存卷 {volume.ordinal}
                </button>
              )}
              {volume.export?.status === "unknown" && (
                <button type="button" className="hls-download-action hls-download-confirm-save" onClick={() => onAction(task, "confirm-volume-save", undefined, volume.ordinal)}>
                  确认卷 {volume.ordinal} 保存结果
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {stream.progress && <div role="status">{stream.progress}</div>}
      {!hasVolumes && stream.start && (
        <div className="hls-download-text">仅限单轨 TS（可含音视频）；不支持 fMP4、独立音轨、缺片或断点。</div>
      )}
      {(output || actions.length > 0 || task.tsExportAttempt?.cancellable || (!hasVolumes && stream.start)) && (
        <div className="hls-download-actions">
          <CancelTsExportButton task={task} engine="live" onCancel={() => onAction(task, "cancel-ts-export")} />
          {output && (
            <HlsOutputSave
              key={`${task.id}:${output.format}:${output.canChoose}`}
              output={output}
              onSave={(format) => onAction(task, "merge", format)}
              onSaveOriginalTs={() => onAction(task, "save-original-ts")}
            />
          )}
          {!hasVolumes && stream.start && (
            <button type="button" className="hls-download-action hls-download-stream-original-ts" onClick={stream.start}>
              流式保存原始 TS
            </button>
          )}
          {actions.map((action) => (
            <button
              key={action}
              className={`hls-download-action ${
                action === "stop"
                  ? "hls-download-cancel"
                  : action === "pause"
                    ? "hls-download-pause"
                    : action === "resume"
                      ? "hls-download-resume"
                      : action === "delete"
                        ? "hls-download-delete"
                        : `hls-download-${action}`
              }`}
              onClick={() => onAction(task, action)}
            >
              {labels[action]}
            </button>
          ))}
        </div>
      )}
      {actions.includes("delete") && <TaskDeleteImpact />}
    </div>
  );
}

/**
 * DASH 分片下载进度：视频轨 / 音轨分别计数。
 *
 * 样式复用 HLS 的进度条与按钮类，避免同一个 Popup 里出现两套观感。
 */
export function DashDownloadStatus({
  task,
  onAction,
}: {
  task: DashDownloadTask;
  onAction: (
    task: DashDownloadTask,
    action: DashDownloadAction
  ) => void;
}) {
  const video = task.video;
  const audio = task.audio;
  const audioOnly = isAudioOnlyDashTask(task);

  const total = video.total + (audio?.total ?? 0);
  const completed =
    video.completed + (audio?.completed ?? 0);
  const bytes = video.bytes + (audio?.bytes ?? 0);

  const tracks = audioOnly ? [] : [`视频 ${video.completed}/${video.total}`];

  if (audio) {
    tracks.push(`音频 ${audio.completed}/${audio.total}`);
  }

  const trackText = tracks.join(" · ");

  let text: string;

  switch (task.status) {
    case "queued":
      text = "准备下载分片…";
      break;

    case "downloading":
      text = `下载分片 ${trackText} · ${formatBytes(bytes)}`;
      break;

    case "paused":
      text = `已暂停（${trackText}，${formatBytes(bytes)}）`;
      break;

    case "completed": {
      const base =
        `分片下载完成（${trackText}，` +
        `${formatBytes(bytes)}）`;

      const merge = task.merge;

      if (merge?.status === "merging") {
        text = `${base} · 正在合并…`;
      } else if (merge?.status === "failed") {
        text = `${base} · 合并失败：${
          normalizeErrorMessage(merge.error)
        }`;
      } else if (merge?.status !== "merged") {
        text = base;
      } else {
        const merged = !audioOnly && merge.remuxed
          ? `已复用（视频 + 音轨，${
              merge.segmentCount ?? completed
            } 个分片，${formatBytes(merge.bytes ?? 0)}）· MP4`
          : `已合并（${
              merge.segmentCount ?? completed
            } 个分片，${formatBytes(merge.bytes ?? 0)}）· ${audioOnly ? "M4A" : "MP4"}`;

        text = merged;
      }
      break;
    }

    case "canceled":
      text = "已取消";
      break;

    default:
      text = `下载失败：${normalizeErrorMessage(task.error)}`;
  }

  const dashItem = wrapDashTask(task);
  const actions: DashDownloadAction[] = [];

  if (task.status === "downloading" || task.status === "queued") {
    actions.push("pause", "cancel");
  } else if (task.status === "paused") {
    actions.push("resume", "cancel");
  } else if (task.status === "completed") {
    if (canConfirmUnifiedTask(dashItem)) actions.push("confirm-save");
    else if (task.merge?.status === "failed" && task.export?.status !== "saving") actions.push("merge");
    if (canReexportUnifiedTask(dashItem)) actions.push("retry-save");
    if (canDeleteUnifiedTask(dashItem)) actions.push("delete");
  } else if (
    task.status === "failed" ||
    task.status === "canceled"
  ) {
    if (canDeleteUnifiedTask(dashItem)) actions.push("delete");
  }

  const labels: Record<DashDownloadAction, string> = {
    pause: "暂停",
    resume: "继续",
    cancel: "取消",
    merge: "重新合并",
    "confirm-save": "确认保存结果",
    "retry-save": reexportActionLabel(dashItem) ?? "重试保存",
    delete: "删除",
  };

  const percent =
    total > 0 ? Math.round((completed / total) * 100) : 0;

  return (
    <div
      className="hls-download"
      data-dash-status={task.status}
      data-dash-task={task.id}
      data-dash-merge={task.merge?.status ?? ""}
      data-dash-remuxed={task.merge?.remuxed ? "true" : ""}
      data-dash-export={task.export?.status ?? ""}
      data-dash-export-filename={task.export?.filename ?? ""}
      {...taskProgressDataAttrs(dashItem)}
    >
      <div className="hls-download-text">
        {task.export
          ? <SaveProductRow track={audioOnly ? "audio" : "video"} fileLabel={audioOnly ? "音频文件" : undefined} product={task.export} summary={text} fallbackBytes={task.merge?.bytes} />
          : text}
      </div>
      <TaskProgressMeta item={dashItem} />

      {task.retries > 0 && (
        <div className="hls-download-retry">
          已重试 {task.retries} 次
        </div>
      )}

      {total > 0 && (
        <div className="hls-download-bar">
          <i style={{ width: `${percent}%` }} />
        </div>
      )}

      {actions.includes("delete") && <TaskDeleteImpact />}
      {actions.length > 0 && (
        <div className="hls-download-actions">
          {actions.map((action) => (
            <button
              key={action}
              type="button"
              className={`hls-download-action hls-download-${action}`}
              onClick={() => onAction(task, action)}
            >
              {labels[action]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function VideoCard({
  video,
  filenameDraft,
  onFilenameDraftChange,
  directTask,
  onDirectTaskAction,
  downloading,
  onDownload,
  hlsResults,
  selectedVariantUri,
  onSelectVariant,
  onRequestPlaylist,
  dashResult,
  dashTask,
  onDashTaskAction,
  selectedRepresentations,
  onSelectRepresentation,
  downloadTask,
  onTaskAction,
  liveTask,
  onLiveRecord,
  onLiveAction,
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

  // DASH：卡片头部信息来自清单（页面侧拿不到 MPD 的媒体参数）
  const dashManifest = dashResult?.ok ? dashResult.manifest : undefined;
  const dashVideoTrack = dashManifest ? findTrack(dashManifest, "video") : undefined;
  const dashAudioOnly = video.kind === "dash" && (dashManifest
    ? !dashVideoTrack && !!findTrack(dashManifest, "audio")
    : !!dashTask && isAudioOnlyDashTask(dashTask));

  const dashAutoRepresentation = dashVideoTrack
    ? pickAutoRepresentation(dashVideoTrack)
    : undefined;

  const res =
    video.width && video.height
      ? `${video.width}×${video.height}`
      : dashAutoRepresentation?.width &&
          dashAutoRepresentation.height
        ? `${dashAutoRepresentation.width}×${dashAutoRepresentation.height}`
        : "分辨率未知";

  const duration = formatDuration(
    video.duration ?? dashResult?.manifest?.mediaPresentationDuration
  );

  const host = (() => {
    try {
      return new URL(video.url).hostname;
    } catch {
      return "";
    }
  })();

  const sizeText = formatFileSize(video.sizeBytes);

  // DASH 的「大小」只是 MPD 清单体积，不是媒体体积，必须标清楚
  const sizeLabel =
    video.kind === "dash" && video.sizeBytes !== undefined
      ? `清单 ${sizeText}`
      : video.sizeStatus === "known"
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
    video.kind === "hls" ||
    video.kind === "dash" ||
    (video.kind === "mse" && !video.mseError);

  // MSE 卡片在探测完成后才发布：轨道类型来自 fMP4 探测，失败则只有错误说明
  const mseTrackLabel =
    video.kind === "mse"
      ? video.mseTrack === "audio"
        ? "音频轨"
        : video.mseTrack === "video"
          ? "视频轨"
          : "轨道未知"
      : undefined;

  // 分片任务未结束时不允许重复触发（HLS / DASH 各自一套任务）
  const taskActive =
    downloadTask?.status === "queued" ||
    downloadTask?.status === "downloading" ||
    downloadTask?.status === "paused";

  const dashActive =
    dashTask?.status === "queued" ||
    dashTask?.status === "downloading" ||
    dashTask?.status === "paused";

  const taskPaused =
    downloadTask?.status === "paused" ||
    dashTask?.status === "paused";

  // 只对已解析出的 Media Playlist 开放录制；VOD 走普通下载即可
  const livePlaylist =
    variantResult?.playlist?.type === "media"
      ? variantResult.playlist
      : hlsResult?.playlist?.type === "media"
        ? hlsResult.playlist
        : undefined;

  const liveKind = livePlaylist
    ? classifySnapshot(snapshotOf(livePlaylist))
    : undefined;

  const liveActive =
    liveTask?.status === "queued" ||
    liveTask?.status === "starting" ||
    liveTask?.status === "observing" ||
    liveTask?.status === "recording" ||
    liveTask?.status === "paused";

  const pendingStreams = useContext(StreamOriginalTs)?.pending;
  const downloadStreamPending = !!downloadTask && pendingStreams?.has(`hls:${downloadTask.id}`);
  const liveStreamPending = !!liveTask && pendingStreams?.has(`live:${liveTask.id}`);
  const canRecord =
    video.kind === "hls" &&
    !!liveKind &&
    liveKind !== "vod" &&
    !liveActive && !liveTask?.tsExportAttempt && !liveStreamPending;

  const suggestedStem = suggestedFilenameStem(video);
  const filenameStem = filenameDraft?.trim() || suggestedStem;

  return (
    <div className="video-card">
      <div className="video-card-main">
        <span className="video-kind">
          {KIND_LABEL[video.kind]}
        </span>

        <span className="video-meta">
          {mseTrackLabel ?? (dashAudioOnly ? "纯音频" : res)}
        </span>

        {duration && (
          <span className="video-meta">{duration}</span>
        )}
      </div>

      <div className="video-details">
        <span>{host}</span>
        <span>{sizeLabel}</span>
      </div>

      {video.mseError && (
        <div className="mse-error">
          {video.mseError}
        </div>
      )}

      {video.sizeStatus === "estimated" &&
        video.kind !== "dash" && (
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

      {video.kind === "dash" && (
        <DashDetails
          result={dashResult}
          videoUrl={video.url}
          selectedRepresentations={selectedRepresentations}
          onSelectRepresentation={onSelectRepresentation}
        />
      )}

      <div className="video-url" title={video.url}>
        {video.url}
      </div>

      {supported && onFilenameDraftChange && (
        <div style={{ display: "flex", alignItems: "end", gap: 6, marginBottom: 8 }}>
          <label style={{ flex: 1, minWidth: 0 }}>
            文件名（不含扩展名）
            <input
              type="text"
              value={filenameDraft ?? suggestedStem}
              placeholder={suggestedStem}
              onChange={(event) => onFilenameDraftChange(event.currentTarget.value)}
              onBlur={(event) => {
                if (!event.currentTarget.value.trim()) onFilenameDraftChange(null);
              }}
              style={{ display: "block", width: "100%", boxSizing: "border-box" }}
            />
          </label>
          {filenameDraft !== undefined && (
            <button type="button" onClick={() => onFilenameDraftChange(null)}>
              恢复推荐名
            </button>
          )}
        </div>
      )}

      <button
        className="download-btn"
        disabled={downloading || !supported || taskActive || !!downloadTask?.tsExportAttempt || downloadStreamPending || dashActive}
        onClick={() => onDownload(video, filenameStem)}
      >
        {!supported
          ? "暂不支持下载"
          : downloading
            ? "下载中…"
            : taskPaused
              ? "已暂停"
              : taskActive || dashActive
                ? "下载中…"
                : "下载"}
      </button>

      {canRecord && (
        <button
          className="download-btn live-record-btn"
          data-live-record={video.url}
          onClick={() =>
            onLiveRecord(video, effectiveVariantUri, filenameStem)
          }
        >
          录制直播
        </button>
      )}

      {(video.kind === "file" || video.kind === "unknown") && directTask && onDirectTaskAction && (
        <DirectDownloadStatus
          key={directTask.id}
          task={directTask}
          onAction={onDirectTaskAction}
        />
      )}

      {video.kind === "hls" && liveTask && (
        <LiveRecordingStatus
          task={liveTask}
          onAction={onLiveAction}
        />
      )}

      {video.kind === "hls" && downloadTask && (
        <HlsDownloadStatus
          task={downloadTask}
          onAction={onTaskAction}
        />
      )}

      {(video.kind === "dash" || video.kind === "mse") && dashTask && (
        <DashDownloadStatus
          task={dashTask}
          onAction={onDashTaskAction}
        />
      )}
    </div>
  );
}
