import { createContext, useContext, useEffect, useState } from "react";

import type { DetectedVideo } from "../types/video";
import { formatFileSize, suggestedFilenameStem, stripPageTitleSuffix } from "../types/video";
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
import type { LicenseTier } from "../types/license";
import { meetsTier } from "../services/license";
import type {
  LiveRecordingAction,
  LiveRecordingTask,
} from "../types/live";
import {
  describeKind,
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
import { pickAudioOnlyRendition } from "../services/hlsAudio";
import {
  findTrack,
  isEncryptedManifest,
  pickAutoRepresentation,
} from "../services/dashSelection";
import { t } from "../services/uiI18n";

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
  onDownload: (video: DetectedVideo, filenameStem: string, audioOnly: boolean) => void;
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
  licenseTier: LicenseTier;
  onDismiss?: () => void;
  /** 该资源已成功保存到磁盘（对应任务记录里已完成且产物确认保存）。 */
  downloaded?: boolean;
  /** 批量选择（FE-2）：提供时渲染复选框；选中态由父级维护。 */
  onToggleSelect?: () => void;
  selected?: boolean;
  /** 仅音频（原格式，C-E）：是否已开启，以及切换回调。 */
  audioOnly?: boolean;
  onAudioOnlyChange?: (next: boolean) => void;
}

function formatDuration(seconds?: number): string | null {
  if (seconds === undefined || !Number.isFinite(seconds)) {
    return null;
  }

  const total = Math.floor(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;

  return m > 0
    ? `${m}${t(" 分 ")}${s}${t(" 秒")}`
    : `${s}${t(" 秒")}`;
}

function formatClockDuration(seconds?: number): string | null {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return null;
  }
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  if (h > 0) {
    return String(h).padStart(2, "0") + ":" + mm + ":" + ss;
  }
  return mm + ":" + ss;
}

function mediaPlaylistDurationSeconds(
  playlist?: Extract<HlsPlaylist, { type: "media" }>
): number | undefined {
  // 不要求 ENDLIST / PLAYLIST-TYPE:VOD：点播清单常不带结束标记，
  // 能加总分片时长就加总（与 Video DownloadHelper 一致）。
  if (!playlist?.segments?.length) return undefined;
  const total = playlist.segments.reduce((sum, segment) => sum + segment.duration, 0);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

/**
 * 卡片展示用的清单类型判断（不影响录制状态机）：
 * - ENDLIST 或声明 VOD → 点播
 * - 最后一个分片的 PROGRAM-DATE-TIME 落在最近 10 分钟内 → 直播
 * - 其余 → 未确定（按点播展示时长，但不标 LIVE、不给录制按钮）
 */
function classifyPlaylistForDisplay(
  playlist: Extract<HlsPlaylist, { type: "media" }>
): "vod" | "live" | "undetermined" {
  if (playlist.endList || playlist.playlistType === "VOD") return "vod";
  const lastProgramDateTime =
    playlist.segments[playlist.segments.length - 1]?.programDateTime;
  if (lastProgramDateTime) {
    const time = Date.parse(lastProgramDateTime);
    if (Number.isFinite(time)) {
      return Date.now() - time <= 10 * 60 * 1000 ? "live" : "vod";
    }
  }
  return "undetermined";
}



/** HLS 估算：媒体清单每个分片都带 EXT-X-BYTERANGE 时，累加分片（及初始化段）字节，较接近实际体积。 */
function hlsByteRangeTotalBytes(
  playlist?: Extract<HlsPlaylist, { type: "media" }>
): number | undefined {
  if (!playlist?.segments?.length) return undefined;
  if (!(playlist.endList || playlist.playlistType === 'VOD')) return undefined;
  let total = 0;
  const maps = new Set<string>();
  for (const segment of playlist.segments) {
    const length = segment.byteRange?.length;
    if (length === undefined || !Number.isFinite(length) || length <= 0) return undefined;
    total += length;
    const mapRange = segment.map?.byteRange;
    if (segment.map && mapRange && Number.isFinite(mapRange.length) && mapRange.length > 0) {
      const key = segment.map.uri + '|' + (mapRange.offset ?? '') + '|' + mapRange.length;
      if (!maps.has(key)) {
        maps.add(key);
        total += mapRange.length;
      }
    }
  }
  return total > 0 ? total : undefined;
}

/** 估算用码率：优先平均码率，否则峰值码率（bit/s）。 */
function hlsVariantBitrate(variant?: { bandwidth: number; averageBandwidth?: number }): number | undefined {
  if (!variant) return undefined;
  const avg = variant.averageBandwidth;
  if (avg !== undefined && Number.isFinite(avg) && avg > 0) return avg;
  return Number.isFinite(variant.bandwidth) && variant.bandwidth > 0 ? variant.bandwidth : undefined;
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
    return t("未知");
  }

  return `${(value / 1_000_000).toFixed(2)} Mbps`;
}

function formatPlaylistDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return t("未知");
  }

  const minutes = Math.floor(seconds / 60);
  const remaining = (seconds % 60).toFixed(1);

  return minutes > 0
    ? `${minutes}${t(" 分 ")}${remaining}${t(" 秒")}`
    : `${remaining}${t(" 秒")}`;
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
          {t("正在获取 M3U8 播放列表…")}
        </div>
      </div>
    );
  }

  if (!result.ok || !result.playlist) {
    return (
      <div className="hls-panel hls-error">
        <div className="hls-section-title">
          {t("M3U8 解析失败")}
        </div>
        <div>
          {t("HTTP 状态：")}{result.httpStatus ?? t("未知")}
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
      ? t("音轨")
      : representation.width && representation.height
        ? `${representation.width}×${representation.height}`
        : t("分辨率未知");

    return `${label} · ${formatBandwidth(representation.bandwidth)}`;
  };

  return (
    <>
      <div className="dash-section-label">
        {kind === "video" ? t("视频清晰度") : t("音轨")}{t("（")}
        {adaptation.representations.length}{t("）")}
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
              <strong>{t("自动（最高码率）")}</strong>
              <span>{auto ? describe(auto) : t("无可用轨道")}</span>
            </div>
          </div>
        </label>

        {adaptation.representations.map((representation) => {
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
                </div>

                {adaptation.language && (
                  <div className="dash-track-meta">
                    <span>{adaptation.language}</span>
                  </div>
                )}
              </div>
            </label>
          );
        })}
      </div>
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
        <div className="dash-status">{t("正在获取 MPD 清单…")}</div>
      </div>
    );
  }

  if (!result.ok || !result.manifest) {
    return (
      <div className="dash-panel dash-error">
        <div className="dash-section-title">{t("MPD 解析失败")}</div>
        <div>{t("HTTP 状态：")}{result.httpStatus ?? t("未知")}</div>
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

  const selectedVideoId =
    selectedRepresentations.get(`${videoUrl}|video`) ?? null;
  const selectedAudioId =
    selectedRepresentations.get(`${videoUrl}|audio`) ?? null;

  const duration = manifest.mediaPresentationDuration;

  return (
    <div className="dash-panel">
      <div className="dash-section-title">
        {t("DASH 清单 · MPD")}
      </div>

      <div className="dash-overview">
        <span>
          {t("时长")}{" "}
          {duration === undefined
            ? t("未知")
            : formatPlaylistDuration(duration)}
        </span>
        {!audioOnly && (
          <span>{t("视频 ")}{videoTrack?.representations.length ?? 0}</span>
        )}
        <span>
          {t("音轨 ")}{audioTrack?.representations.length ?? 0}
        </span>
        {encrypted && (
          <span className="dash-tag">{t("已加密（CENC）")}</span>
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
        <div className="dash-empty">{t("清单中没有视频轨道")}</div>
      )}

      {audioTrack && (
        <DashTrack
          kind="audio"
          adaptation={audioTrack}
          selectedId={selectedAudioId}
          onSelect={(id) => onSelectRepresentation("audio", id)}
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
          : t("分辨率未知")
      } · ${formatBandwidth(autoVariant.bandwidth)}`
    : t("无可用变体");

  // 当前生效的 Variant：手动选择优先，否则回落到自动目标。
  const effectiveVariantUri =
    selectedVariantUri ?? autoVariant?.uri ?? null;

  return (
    <>
      <div className="hls-section-title">
        {t("主播放列表 · Master Playlist")}
      </div>

      <div className="hls-section-label">
        {t("可用清晰度（")}{playlist.variants.length}{t("）")}
      </div>

      {playlist.variants.length === 0 ? (
        <div className="hls-empty">
          {t("未发现视频清晰度信息")}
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
                <strong>{t("自动（最高码率）")}</strong>
                <span>{autoLabel}</span>
              </div>
            </div>
          </label>

          {playlist.variants.map((variant, index) => {
            const resolution = variant.resolution
              ? `${variant.resolution.width}×${variant.resolution.height}`
              : t("分辨率未知");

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
                    {t("峰值带宽：")}{formatBandwidth(variant.bandwidth)}
                  </div>

                  {variant.averageBandwidth !== undefined && (
                    <div className="hls-variant-meta">
                      {t("平均带宽：")}
                      {formatBandwidth(variant.averageBandwidth)}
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
        {t("音轨（")}{audioTracks.length}{t("）")}
      </div>

      {audioTracks.length === 0 ? (
        <div className="hls-empty">
          {t("未声明独立音轨，音频可能封装在视频变体中。")}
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
              <span className="hls-tag">{t("默认")}</span>
            )}
            {track.autoselect && (
              <span className="hls-tag">{t("自动选择")}</span>
            )}
          </div>
        ))
      )}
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
        {t("子播放列表")}{auto ? t("（自动目标）") : ""}
      </div>

      {!result ? (
        <div className="hls-status">
          {t("正在获取子播放列表（")}{name}{t("）…")}
        </div>
      ) : !result.ok || !result.playlist ? (
        <div className="hls-subplaylist-error">
          <div>{t("子播放列表获取失败")}</div>
          <div>{t("HTTP 状态：")}{result.httpStatus ?? t("未知")}</div>
          <div className="hls-error-text">
            {normalizeErrorMessage(result.error)}
          </div>
        </div>
      ) : result.playlist.type === "media" ? (
        <MediaDetails playlist={result.playlist} />
      ) : (
        <div className="hls-subplaylist-summary">
          {t("已获取子播放列表（")}{name}{t("）· 主播放列表 · ")}
          {result.playlist.variants.length}{t(" 个变体")}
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

function MediaDetails({
  playlist,
}: {
  playlist: Extract<HlsPlaylist, { type: "media" }>;
}) {
  let status: string;
  if (playlist.playlistType === "VOD") {
    status = t("VOD · 点播");
  } else if (playlist.playlistType === "EVENT") {
    status = playlist.endList
      ? t("EVENT · 已结束")
      : t("EVENT · 动态列表");
  } else if (playlist.endList) {
    status = t("VOD · 已结束");
  } else {
    status = t("动态列表 · 可能为直播");
  }

  return (
    <>
      <div className="hls-section-title">
        {t("媒体播放列表 · Media Playlist")}
      </div>

      <div className="hls-media-status">{status}</div>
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
  mp4Allowed,
  onSave,
  onSaveOriginalTs,
}: {
  output: NonNullable<ReturnType<typeof hlsOutputAction>>;
  mp4Allowed: boolean;
  onSave: (format: HlsOutputFormat) => void;
  onSaveOriginalTs: () => void;
}) {
  const [format, setFormat] = useState(output.format);
  const mp4Locked = !mp4Allowed && format === "mp4";
  return (
    <>
      {output.canChoose && (
        <label>
          {t("输出格式")} {" "}
          <select
            value={format}
            onChange={(event) => setFormat(event.target.value === "mp4" ? "mp4" : "original")}
          >
            <option value="original">{t(output.originalLabel)}</option>
            <option value="mp4" disabled={!mp4Allowed}>
              {mp4Allowed ? t("MP4（转封装）") : t("MP4（转封装，需会员）")}
            </option>
          </select>
        </label>
      )}
      <button
        type="button"
        className="hls-download-action hls-download-merge"
        disabled={mp4Locked}
        onClick={() => onSave(output.canChoose ? format : output.format)}
      >
        {format === "mp4"
          ? output.retry ? t("重试保存 MP4") : t("保存 MP4")
          : t(`${output.retry ? "重试保存" : "保存"}${output.originalLabel}`)}
      </button>
      {mp4Locked && (
        <div className="license-hint">{t("MP4 转封装需会员，请在「会员」面板激活密钥。")}</div>
      )}
      {output.offerOriginalTs && (
        <button
          type="button"
          className="hls-download-action hls-download-save-original-ts"
          onClick={onSaveOriginalTs}
        >
          {t("保存原始 TS（无需重新下载）")}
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
    ? task.tsExportAttempt?.cancellable ? t("正在流式保存原始 TS…") : t("流式保存正在收尾…")
    : pending ? t("正在处理流式保存请求…") : null;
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
      {t(cancelling ? `正在取消${operation}…` : `取消${operation}`)}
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
      { key: "pause", label: t("暂停") },
      { key: "cancel", label: t("取消") },
    ];
  }

  if (task.status === "paused") {
    return [
      { key: "resume", label: t("继续") },
      { key: "cancel", label: t("取消") },
    ];
  }

  if (task.status === "failed" || task.status === "canceled") {
    const actions: {
      key: HlsDownloadAction;
      label: string;
    }[] =
      task.status === "failed"
        ? [
            { key: "resume", label: t("重试") },
            { key: "cancel", label: t("取消") },
          ]
        : [];

    if (canDeleteUnifiedTask(wrapHlsTask(task))) {
      actions.push({ key: "delete", label: t("删除") });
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
    actions.push({ key: "confirm-save", label: t("确认保存结果") });
  }
  const reexport = showSave ? null : reexportActionLabel(item);
  if (reexport) {
    actions.push({ key: "export", label: reexport });
  }

  if (canDeleteUnifiedTask(item)) {
    actions.push({ key: "delete", label: t("删除") });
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
        {t("在文件夹中显示")}
      </button>
      {missing && (
        <div className="save-product-location-error" role="status">
          {t("无法定位文件：下载记录不可用或文件已不存在。")}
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
      result = t("正在保存…");
      break;
    case "unknown":
      result = t("保存结果待确认");
      break;
    case "failed":
      result = `${t("保存失败：")}${normalizeErrorMessage(product.error)}`;
      break;
    case "saved": {
      const bytes = product.bytes ?? fallbackBytes;
      result = bytes === undefined
        ? t("已保存")
        : `${t("已保存（")}${formatBytes(bytes)}${product.integrity ? `${t("，")}${t(product.integrity)}` : ""}${t("）")}`;
      break;
    }
  }

  const actualFilename = product.actualFilename;
  return (
    <div className="save-product" data-save-product={track} data-save-status={product.status}>
      <div>{summary} · {result}</div>
      <div>
        {fileLabel ?? (track === "video" ? t("视频文件") : track === "audio" ? t("独立音轨文件") : t("文件"))}
        {actualFilename
          ? <>{t("：")}<span data-save-actual-filename>{actualFilename}</span></>
          : product.filename
            ? <>{t("（请求名）：")}<span data-save-requested-filename>{product.filename}</span></>
            : t("：文件名未知")}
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
    `${t("独立音轨 ")}${audio.name}` +
    `${t("（")}${audio.completed}/${audio.total}${t("，")}` +
    `${formatBytes(audio.bytes)}${t("）")}`;

  if (audio.status === "downloading") {
    return `${head}${t(" · 下载中…")}`;
  }

  if (audio.status === "failed") {
    return `${head}${t(" · 下载失败：")}${
      normalizeErrorMessage(audio.error)
    }`;
  }

  // 已与视频复用为单个 MP4：音轨不再单独保存
  if (task.merge?.remuxed) {
    return `${head}${t(" · 已复用进视频文件")}`;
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
  licenseTier,
}: {
  task: HlsDownloadTask;
  onAction: HlsTaskActionHandler;
  licenseTier: LicenseTier;
}) {
  const mp4Allowed = meetsTier(licenseTier, "member");
  const mp4RetryLocked = !mp4Allowed && task.outputFormat === "mp4" && task.export?.status !== "saved";
  let text: string;

  switch (task.status) {
    case "queued":
      text = t("准备下载分片…");
      break;

    case "downloading":
      text =
        `${t("下载分片 ")}${task.completed}/${task.total}` +
        ` · ${formatBytes(task.bytes)}`;
      break;

    case "paused":
      text =
        `${t("已暂停（")}${task.completed}/${task.total}${t("，")}` +
        `${formatBytes(task.bytes)}${t("）")}`;
      break;

    case "canceled":
      text = t("已取消");
      break;

    case "completed": {
      const merge = task.merge;
      const base =
        `${t("分片下载完成（")}${task.completed}/${task.total}${t("，")}` +
        `${formatBytes(task.bytes)}${t("）")}`;

      if (merge?.status === "merging") {
        text = `${base}${t(" · 正在合并…")}`;
      } else if (merge?.status === "failed") {
        text = `${base}${t(" · 合并失败：")}${
          normalizeErrorMessage(merge.error)
        }`;
      } else if (merge?.status !== "merged") {
        text = base;
      } else {
        const merged = merge.remuxed
          ? `${t("已复用（视频 + 音轨，")}${
              merge.segmentCount ?? task.completed
            }${t(" 个分片，")}${formatBytes(merge.bytes ?? 0)}${t("）· MP4")}`
          : `${t("已合并（")}${merge.segmentCount ?? task.completed}${t(" 个分片，")}` +
            `${formatBytes(merge.bytes ?? 0)}${t("）· ")}` +
            `${merge.format === "fmp4" ? "MP4" : "TS"}`;

        text = merged;
      }
      break;
    }

    default:
      text = `${t("下载失败：")}${normalizeErrorMessage(task.error)}`;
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
            ? <SaveProductRow track="audio" product={task.audioExport} summary={audioText(task) || t("独立音轨")} fallbackBytes={task.audio?.bytes} />
            : audioText(task)}
        </div>
      )}

      {task.retries > 0 && (
        <div className="hls-download-retry">
          {t("已重试 ")}{task.retries}{t(" 次")}
        </div>
      )}

      {task.total > 0 && (
        <div className="hls-download-bar">
          <i style={{ width: `${percent}%` }} />
        </div>
      )}

      {stream.progress && <div role="status">{stream.progress}</div>}
      {stream.start && (
        <div className="hls-download-text">{t("仅限单轨 TS（可含音视频）；不支持 fMP4、独立音轨、缺片或断点。")}</div>
      )}
      {(output || actions.length > 0 || task.tsExportAttempt?.cancellable || stream.start) && (
        <div className="hls-download-actions">
          <CancelTsExportButton task={task} engine="hls" onCancel={() => onAction(task, "cancel-ts-export")} />
          {output && (
            <HlsOutputSave
              key={`${task.id}:${output.format}:${output.canChoose}:${mp4Allowed}`}
              output={output}
              mp4Allowed={mp4Allowed}
              onSave={(format) => onAction(task, "merge", format)}
              onSaveOriginalTs={() => onAction(task, "save-original-ts")}
            />
          )}
          {stream.start && (
            <button type="button" className="hls-download-action hls-download-stream-original-ts" onClick={stream.start}>
              {t("流式保存原始 TS")}
            </button>
          )}
          {actions.map((action) => (
            <button
              key={action.key}
              type="button"
              className={`hls-download-action hls-download-${action.key}`}
              disabled={action.key === "export" && mp4RetryLocked}
              title={action.key === "export" && mp4RetryLocked ? t("MP4 转封装需会员") : undefined}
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
        ? t("删除仅移除扩展任务记录。")
        : t("删除会移除扩展任务记录和分片缓存，之后无法从扩展重新导出。")}
      {t("已保存文件和浏览器下载历史不受影响。")}
    </p>
  );
}

function actionsForDirect(task: DirectDownloadTask): {
  key: DirectDownloadAction;
  label: string;
}[] {
  const actions: { key: DirectDownloadAction; label: string }[] = [];
  if (task.status === "downloading") {
    actions.push({ key: "pause", label: t("暂停") });
    actions.push({ key: "cancel", label: t("取消") });
  } else if (task.status === "paused") {
    actions.push({ key: "resume", label: t("继续") });
    actions.push({ key: "cancel", label: t("取消") });
  } else if (task.status === "queued") {
    actions.push({ key: "cancel", label: t("取消") });
  }
  if (canDeleteUnifiedTask(wrapDirectTask(task))) {
    actions.push({ key: "delete", label: t("删除") });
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
      ? t("（") + formatBytes(task.bytes) + " / " + formatBytes(task.totalBytes) + t("）")
      : task.bytes > 0
        ? t("（") + formatBytes(task.bytes) + t("）")
        : "";
  let text: string;
  switch (task.status) {
    case "queued":
      text = t("等待下载空位…");
      break;
    case "downloading":
      text = t("正在下载") + (task.filename ? " " + task.filename : "") + sizeText;
      break;
    case "paused":
      text =
        t("已暂停") +
        (task.filename ? " " + task.filename : "") +
        (task.bytes > 0 ? t("（") + formatBytes(task.bytes) + t("）") : "");
      break;
    case "completed":
      text = t("下载完成");
      break;
    case "canceled":
      text = t("已取消");
      break;
    default:
      text = t("下载失败：") + normalizeErrorMessage(task.error);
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
  licenseTier,
}: {
  task: LiveRecordingTask;
  onAction: LiveTaskActionHandler;
  licenseTier: LicenseTier;
}) {
  const mp4Allowed = meetsTier(licenseTier, "member");
  const mp4RetryLocked = !mp4Allowed && task.outputFormat === "mp4" && task.export?.status !== "saved";
  const text = (() => {
    switch (task.status) {
      case "queued":
        return t("等待录制空位…");
      case "starting":
        return t("正在启动录制…");
      case "observing":
        return `${t("识别中 · ")}${describeKind(task.kind)}`;
      case "recording":
        return `${t("录制中 · ")}${task.segments}${t(" 个分片")}${
          task.audioSegments
            ? `${t("（视频 ")}${task.segments}${t(" · 音轨 ")}${task.audioSegments}${t("）")}`
            : ""
        } · ${formatBytes(task.bytes)}${
          task.retries ? `${t(" · 已重试 ")}${task.retries}${t(" 次")}` : ""
        }`;
      case "paused":
        return `${t("已暂停 · ")}${task.segments}${t(" 个分片")} · ${formatBytes(task.bytes)}`;
      case "stopped": {
        const base = `${t("录制已停止 · 共 ")}${task.segments}${t(" 个分片")} · ${formatBytes(task.bytes)}`;
        const merge = task.merge
          ? task.merge.status === "merged"
            ? `${t(" · 已合并（")}${task.merge.segmentCount ?? task.segments}${t(" 片，")}${task.merge.format?.toUpperCase() ?? ""}${task.merge.remuxed ? t("，音视频复用") : ""}${t("）")}`
            : task.merge.status === "failed"
              ? `${t(" · 合并失败：")}${normalizeErrorMessage(task.merge.error)}`
              : t(" · 合并中…")
          : "";
        return base + merge;
      }
      default:
        return `${t("录制失败：")}${normalizeErrorMessage(task.error)}`;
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
    pause: t("暂停"),
    resume: t("继续"),
    stop: t("停止录制"),
    "confirm-save": t("确认保存结果"),
    "retry-save": reexportActionLabel(wrapLiveTask(task)) ?? t("重试保存"),
    delete: t("删除"),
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
          <SaveProductRow track="audio" product={task.audioExport} summary={t("独立音轨")} />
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
                {t("卷 ")}{volume.ordinal} · {formatBytes(volume.bytes)} · {volume.sealReason ? t("已封卷") : t("录制中")}
              </div>
              {/* 成功卷不再展示产物行；失败/待确认卷保留详情与恢复入口。 */}
              {volume.export && volume.export.status !== "saved" && (
                <SaveProductRow track="video" product={volume.export} summary={`${t("卷 ")}${volume.ordinal}`} fallbackBytes={volume.bytes} />
              )}
              {volume.export?.status === "failed" && (
                <button type="button" className="hls-download-action hls-download-retry-save" onClick={() => onAction(task, "retry-volume-save", undefined, volume.ordinal)}>
                  {t("重试保存卷 ")}{volume.ordinal}
                </button>
              )}
              {volume.export?.status === "unknown" && (
                <button type="button" className="hls-download-action hls-download-confirm-save" onClick={() => onAction(task, "confirm-volume-save", undefined, volume.ordinal)}>
                  {t("确认卷 ")}{volume.ordinal}{t(" 保存结果")}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {stream.progress && <div role="status">{stream.progress}</div>}
      {!hasVolumes && stream.start && (
        <div className="hls-download-text">{t("仅限单轨 TS（可含音视频）；不支持 fMP4、独立音轨、缺片或断点。")}</div>
      )}
      {(output || actions.length > 0 || task.tsExportAttempt?.cancellable || (!hasVolumes && stream.start)) && (
        <div className="hls-download-actions">
          <CancelTsExportButton task={task} engine="live" onCancel={() => onAction(task, "cancel-ts-export")} />
          {output && (
            <HlsOutputSave
              key={`${task.id}:${output.format}:${output.canChoose}:${mp4Allowed}`}
              output={output}
              mp4Allowed={mp4Allowed}
              onSave={(format) => onAction(task, "merge", format)}
              onSaveOriginalTs={() => onAction(task, "save-original-ts")}
            />
          )}
          {!hasVolumes && stream.start && (
            <button type="button" className="hls-download-action hls-download-stream-original-ts" onClick={stream.start}>
              {t("流式保存原始 TS")}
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
              disabled={action === "retry-save" && mp4RetryLocked}
              title={action === "retry-save" && mp4RetryLocked ? t("MP4 转封装需会员") : undefined}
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

  const tracks = audioOnly ? [] : [`${t("视频 ")}${video.completed}/${video.total}`];

  if (audio) {
    tracks.push(`${t("音频 ")}${audio.completed}/${audio.total}`);
  }

  const trackText = tracks.join(" · ");

  let text: string;

  switch (task.status) {
    case "queued":
      text = t("准备下载分片…");
      break;

    case "downloading":
      text = `${t("下载分片 ")}${trackText} · ${formatBytes(bytes)}`;
      break;

    case "paused":
      text = `${t("已暂停（")}${trackText}${t("，")}${formatBytes(bytes)}${t("）")}`;
      break;

    case "completed": {
      const base =
        `${t("分片下载完成（")}${trackText}${t("，")}` +
        `${formatBytes(bytes)}${t("）")}`;

      const merge = task.merge;

      if (merge?.status === "merging") {
        text = `${base}${t(" · 正在合并…")}`;
      } else if (merge?.status === "failed") {
        text = `${base}${t(" · 合并失败：")}${
          normalizeErrorMessage(merge.error)
        }`;
      } else if (merge?.status !== "merged") {
        text = base;
      } else {
        const merged = !audioOnly && merge.remuxed
          ? `${t("已复用（视频 + 音轨，")}${
              merge.segmentCount ?? completed
            }${t(" 个分片，")}${formatBytes(merge.bytes ?? 0)}${t("）· MP4")}`
          : `${t("已合并（")}${
              merge.segmentCount ?? completed
            }${t(" 个分片，")}${formatBytes(merge.bytes ?? 0)}${t("）· ")}${audioOnly ? "M4A" : "MP4"}`;

        text = merged;
      }
      break;
    }

    case "canceled":
      text = t("已取消");
      break;

    default:
      text = `${t("下载失败：")}${normalizeErrorMessage(task.error)}`;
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
    pause: t("暂停"),
    resume: t("继续"),
    cancel: t("取消"),
    merge: t("重新合并"),
    "confirm-save": t("确认保存结果"),
    "retry-save": reexportActionLabel(dashItem) ?? t("重试保存"),
    delete: t("删除"),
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
          ? <SaveProductRow track={audioOnly ? "audio" : "video"} fileLabel={audioOnly ? t("音频文件") : undefined} product={task.export} summary={text} fallbackBytes={task.merge?.bytes} />
          : text}
      </div>
      <TaskProgressMeta item={dashItem} />

      {task.retries > 0 && (
        <div className="hls-download-retry">
          {t("已重试 ")}{task.retries}{t(" 次")}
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
  licenseTier,
  downloaded = false,
  onDismiss,
  onToggleSelect,
  selected = false,
  audioOnly = false,
  onAudioOnlyChange,
}: Props) {
  const liveAllowed = meetsTier(licenseTier, "member");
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
  const dashAudioTrack = dashManifest ? findTrack(dashManifest, "audio") : undefined;
  const dashAudioOnly = video.kind === "dash" && (dashManifest
    ? !dashVideoTrack && !!dashAudioTrack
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
        : t("分辨率未知");

  const mediaPlaylistForDuration =
    variantResult?.playlist?.type === "media"
      ? variantResult.playlist
      : hlsResult?.playlist?.type === "media"
        ? hlsResult.playlist
        : undefined;

  const durationSeconds =
    video.duration ??
    dashResult?.manifest?.mediaPresentationDuration ??
    mediaPlaylistDurationSeconds(mediaPlaylistForDuration);

  const duration = formatDuration(durationSeconds);
  const clockDuration = formatClockDuration(durationSeconds);

  const host = (() => {
    try {
      return new URL(video.url).hostname;
    } catch {
      return "";
    }
  })();

  const sizeText = formatFileSize(video.sizeBytes);

  // DASH 的「大小」只是 MPD 清单体积，不是媒体体积，必须标清楚
  let sizeLabel =
    video.kind === "dash" && video.sizeBytes !== undefined
      ? `${t("清单 ")}${sizeText}`
      : video.sizeStatus === "known"
        ? sizeText
        : video.sizeStatus === "estimated"
          ? `${t("约 ")}${sizeText}`
          : sizeText;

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
        ? t("音频轨")
        : video.mseTrack === "video"
          ? t("视频轨")
          : t("轨道未知")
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

  // 展示层类型：只有最后一个分片的节目时间落在最近 10 分钟内才算直播；
  // 「未确定」按点播展示时长，不标 LIVE、不给录制按钮。
  const displayKind = livePlaylist ? classifyPlaylistForDisplay(livePlaylist) : undefined;
  const isLiveStream = displayKind === "live";

  // HLS 大小估算：performance 记录到的只是清单本身的体积，不能当视频大小。
  // 优先用媒体清单的 BYTERANGE 累加；否则用所选（或自动）清晰度码率 × 点播时长。
  if (video.kind === 'hls' && video.sizeStatus !== 'known') {
    const effectiveVariant =
      hlsResult?.playlist?.type === 'master'
        ? selectedVariantUri
          ? hlsResult.playlist.variants.find((variant) => variant.uri === selectedVariantUri)
          : autoVariant
        : undefined;
    const ranged = hlsByteRangeTotalBytes(mediaPlaylistForDuration);
    const bitrate = hlsVariantBitrate(effectiveVariant);
    const isLiveForSize = isLiveStream;
    const estimatedBytes =
      ranged ??
      (!isLiveForSize &&
      bitrate !== undefined &&
      durationSeconds !== undefined &&
      Number.isFinite(durationSeconds) &&
      durationSeconds > 0
        ? (durationSeconds * bitrate) / 8
        : undefined);
    sizeLabel =
      estimatedBytes !== undefined && Number.isFinite(estimatedBytes) && estimatedBytes > 0
        ? t('约 ') + formatFileSize(estimatedBytes)
        : t('未知大小');
  }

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
    isLiveStream &&
    !liveActive && !liveTask?.tsExportAttempt && !liveStreamPending;

  const directActive =
    directTask?.status === "queued" ||
    directTask?.status === "downloading" ||
    directTask?.status === "paused";

  // 仅音频（原格式，C-E）：HLS 独立音轨 / DASH audio Representation / MSE 音频轨。
  const supportsAudioOnly =
    video.kind === "hls" || video.kind === "dash" || video.kind === "mse";
  const hlsAudioRendition =
    hlsResult?.playlist?.type === "master"
      ? pickAudioOnlyRendition(hlsResult.playlist)
      : undefined;
  const hasDashAudioTrack =
    !!dashAudioTrack && dashAudioTrack.representations.length > 0;
  const hasMseAudioTrack =
    video.kind === "mse" && video.mseTrack === "audio" && !video.mseError;
  const hasAudioTrack = !!hlsAudioRendition || hasDashAudioTrack || hasMseAudioTrack;
  const audioOnlyBlockedReason = !hasAudioTrack
    ? video.kind === "hls"
      ? isLiveStream
        ? t("直播录制不支持仅音频")
        : t("未发现独立音轨")
      : video.kind === "dash"
        ? t("清单中没有音频轨")
        : t("该分片没有独立音频轨")
    : isLiveStream
      ? t("直播录制不支持仅音频")
      : downloading || taskActive || dashActive || liveActive
        ? t("任务进行中，暂不可切换")
        : undefined;
  const audioOnlyEnabled =
    supportsAudioOnly &&
    hasAudioTrack &&
    !isLiveStream &&
    audioOnly === true;

  // 批量勾选：不支持下载或已有在途任务时禁用，避免重复入队（FE-2）。
  const selectBlockedReason =
    downloading ? t("下载中…")
      : !supported ? t("暂不支持下载")
        : taskActive || dashActive || liveActive || directActive
          ? t("任务进行中，不能重复选择")
          : downloadStreamPending || liveStreamPending
            ? t("正在保存，暂不可选择")
            : undefined;

  const suggestedStem = suggestedFilenameStem(video);
  const filenameStem = filenameDraft?.trim() || suggestedStem;

  const [editingFilename, setEditingFilename] = useState(false);

  const pageTitleForDisplay = (() => {
    const raw =
      (video.filenamePageTitle && video.filenamePageTitle.trim()) ||
      (video.pageTitle && video.pageTitle.trim()) ||
      "";
    return raw ? stripPageTitleSuffix(raw).trim() : "";
  })();

  const displayTitle =
    (video.videoTitle && video.videoTitle.trim()) ||
    pageTitleForDisplay ||
    suggestedStem ||
    host ||
    video.url;

  const formatOptions: { value: string; label: string }[] = (() => {
    if (audioOnlyEnabled) {
      // C-E：产物后缀随源音轨容器（.m4a / .audio.ts / .aac），这里不做格式承诺。
      return [{ value: "native", label: t("原音频") }];
    }
    if (video.kind === "hls") {
      return [
        { value: "hls", label: "HLS" },
        { value: "ts", label: "TS" },
      ];
    }
    if (video.kind === "dash" || video.kind === "mse") {
      return [{ value: "mp4", label: "MP4" }];
    }
    if (video.format === "flv") {
      return [{ value: "flv", label: "FLV" }];
    }
    const lower = video.url.toLowerCase();
    if (lower.includes(".webm")) return [{ value: "webm", label: "WebM" }];
    if (lower.includes(".mkv")) return [{ value: "mkv", label: "MKV" }];
    return [{ value: "mp4", label: "MP4" }];
  })();

  const hlsVariants =
    hlsResult?.playlist?.type === "master" ? hlsResult.playlist.variants : [];

  const resolutionOptions: { value: string; label: string }[] = (() => {
    if (audioOnlyEnabled && video.kind === "hls") {
      return [{
        value: "native",
        label: hlsAudioRendition?.name || t("独立音轨"),
      }];
    }
    if (audioOnlyEnabled && video.kind === "dash" && dashAudioTrack) {
      return [
        { value: "", label: t("自动") },
        ...dashAudioTrack.representations.map((representation) => ({
          value: representation.id,
          label: `${Math.round(representation.bandwidth / 1000)} kbps`,
        })),
      ];
    }
    if (video.kind === "hls" && hlsVariants.length > 0) {
      const autoHeight = autoVariant?.resolution?.height;
      const autoLabel = autoHeight ? `${autoHeight}p` : t("自动");
      return [
        { value: "", label: `${t("自动")} (${autoLabel})` },
        ...hlsVariants.map((variant) => {
          const label = variant.resolution
            ? `${variant.resolution.height}p`
            : variant.name ?? t("分辨率未知");
          return { value: variant.uri, label };
        }),
      ];
    }
    if (video.kind === "dash" && dashVideoTrack) {
      return [
        { value: "", label: t("自动") },
        ...dashVideoTrack.representations.map((representation) => ({
          value: representation.id,
          label: representation.height
            ? `${representation.height}p`
            : representation.id,
        })),
      ];
    }
    if (video.kind === "dash" && dashAudioOnly) {
      return [{ value: "native", label: t("纯音频") }];
    }
    if (video.height) {
      return [{ value: "native", label: `${video.height}p` }];
    }
    return [{ value: "native", label: mseTrackLabel ?? res }];
  })();

  const selectedResolutionValue =
    video.kind === "hls"
      ? audioOnlyEnabled
        ? "native"
        : selectedVariantUri ?? ""
      : video.kind === "dash"
        ? audioOnlyEnabled
          ? selectedRepresentations.get(`${video.url}|audio`) ?? ""
          : selectedRepresentations.get(`${video.url}|video`) ?? ""
        : "native";

  const isLiveBadge = isLiveStream;
  const thumbBadge = isLiveBadge ? "LIVE" : clockDuration;
  const durationLabel = isLiveBadge
    ? t("直播")
    : clockDuration || duration || t("时长未知");

  return (
    <div className={`video-card${selected ? " is-selected" : ""}`}>
      <div className="video-card-row">
        {onToggleSelect && (
          <label
            className={`video-card-select${selected ? " is-selected" : ""}`}
            title={selectBlockedReason ?? t("选择此条目以便批量下载")}
          >
            <input
              type="checkbox"
              checked={selected}
              disabled={!!selectBlockedReason}
              aria-label={t("选择此条目以便批量下载")}
              onChange={onToggleSelect}
            />
          </label>
        )}
        <div className="video-thumb" aria-hidden="true">
          {video.thumbnailUrl ? (
            <img
              className="video-thumb-img"
              src={video.thumbnailUrl}
              alt=""
              referrerPolicy="no-referrer"
              onError={(event) => {
                // 缩略图加载失败时退回占位图，不破坏卡片布局。
                event.currentTarget.remove();
              }}
            />
          ) : (
            <div className="video-thumb-placeholder">▶</div>
          )}
          {thumbBadge && <span className="video-thumb-badge">{thumbBadge}</span>}
        </div>

        <div className="video-card-body">
          <div className="video-card-title-row">
            <div className="video-card-title" title={displayTitle}>
              {displayTitle}
            </div>
            {onDismiss && (
              <button
                type="button"
                className="video-card-dismiss"
                aria-label={t("隐藏")}
                title={t("隐藏")}
                onClick={onDismiss}
              >
                ×
              </button>
            )}
          </div>

          <div className="video-card-info" aria-label={t("视频信息")}>
            <span className="video-card-size">{sizeLabel}</span>
            <span className="video-card-info-sep" aria-hidden="true">
              ·
            </span>
            <span className="video-card-duration">{durationLabel}</span>
            {video.previewSuspect && (
              <>
                <span className="video-card-info-sep" aria-hidden="true">
                  ·
                </span>
                <span className="video-card-tag">{t("可能是预览")}</span>
              </>
            )}
            {downloaded && (
              <>
                <span className="video-card-info-sep" aria-hidden="true">
                  ·
                </span>
                <span className="video-card-tag video-card-tag-downloaded">
                  {t("已下载", "Downloaded")}
                </span>
              </>
            )}
          </div>

          {/* 保留旧字段文案供单测；屏幕阅读器仍可读 */}
          <div className="video-card-legacy-meta">
            <div className="video-card-main">
              <span className="video-kind">{t(KIND_LABEL[video.kind])}</span>
              <span className="video-meta">
                {mseTrackLabel ?? (dashAudioOnly ? t("纯音频") : res)}
              </span>
              {duration && <span className="video-meta">{duration}</span>}
            </div>
            <div className="video-details">
              <span>{host}</span>
              <span>{sizeLabel}</span>
            </div>
          </div>

          {video.mseError && <div className="mse-error">{t(video.mseError)}</div>}

          {video.sizeStatus === "estimated" && video.kind !== "dash" && (
            <div className="size-hint">{t("文件大小为估算值")}</div>
          )}

          {supportsAudioOnly && (
            <div
              className={`video-audio-only-row${audioOnlyBlockedReason ? " is-disabled" : ""}`}
              data-audio-only={audioOnlyEnabled ? "on" : "off"}
            >
              <label
                className="video-audio-only-toggle"
                title={
                  audioOnlyBlockedReason ??
                  t("只保留音轨，保持源音频格式，不做转码。")
                }
              >
                <input
                  type="checkbox"
                  checked={audioOnlyEnabled}
                  disabled={!!audioOnlyBlockedReason || !onAudioOnlyChange}
                  aria-label={t("仅音频（原格式）")}
                  onChange={(event) =>
                    onAudioOnlyChange?.(event.currentTarget.checked)
                  }
                />
                <span>{t("仅音频（原格式）")}</span>
              </label>
              <span className="video-audio-only-reason">
                {audioOnlyBlockedReason ?? t("只保留音轨，保持源音频格式")}
              </span>
            </div>
          )}

          <div className="video-card-controls">
            {supported && onFilenameDraftChange && (
              <>
                <button
                  type="button"
                  className="video-edit-filename"
                  title={t("编辑文件名")}
                  aria-label={t("编辑文件名")}
                  aria-pressed={editingFilename}
                  onClick={() => setEditingFilename((open) => !open)}
                >
                  ✎
                </button>
                <input
                  className="video-filename-input"
                  type="text"
                  value={filenameDraft ?? suggestedStem}
                  placeholder={suggestedStem}
                  aria-label={t("文件名（不含扩展名）")}
                  hidden={!editingFilename}
                  onChange={(event) =>
                    onFilenameDraftChange(event.currentTarget.value)
                  }
                  onBlur={(event) => {
                    if (!event.currentTarget.value.trim()) {
                      onFilenameDraftChange(null);
                    }
                  }}
                />
              </>
            )}

            <select
              className="video-format-select"
              aria-label={t("格式")}
              defaultValue={formatOptions[0]?.value}
              disabled={formatOptions.length <= 1}
            >
              {formatOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>

            <select
              className="video-resolution-select"
              aria-label={t("清晰度")}
              value={selectedResolutionValue}
              disabled={
                resolutionOptions.length <= 1 &&
                resolutionOptions[0]?.value === "native"
              }
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (video.kind === "hls") {
                  onSelectVariant(next ? next : null);
                  return;
                }
                if (video.kind === "dash") {
                  onSelectRepresentation(
                    audioOnlyEnabled ? "audio" : "video",
                    next ? next : null
                  );
                }
              }}
            >
              {resolutionOptions.map((option) => (
                <option key={`${option.value}-${option.label}`} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>

            <button
              className="download-btn"
              disabled={
                downloading ||
                !supported ||
                taskActive ||
                !!downloadTask?.tsExportAttempt ||
                downloadStreamPending ||
                dashActive
              }
              onClick={() => onDownload(video, filenameStem, audioOnlyEnabled)}
            >
              {!supported
                ? t("暂不支持下载")
                : downloading
                  ? t("下载中…")
                  : taskPaused
                    ? t("已暂停")
                    : taskActive || dashActive
                      ? t("下载中…")
                      : audioOnlyEnabled
                        ? t("下载仅音频")
                        : t("下载")}
            </button>
          </div>

          {supported && onFilenameDraftChange && (editingFilename || filenameDraft !== undefined) && (
            <div className="video-filename-row">
              <button
                type="button"
                className="video-filename-reset"
                onClick={() => onFilenameDraftChange(null)}
              >
                {t("恢复推荐名")}
              </button>
            </div>
          )}

          {canRecord && (
            <button
              className="download-btn live-record-btn"
              data-live-record={video.url}
              disabled={!liveAllowed}
              title={liveAllowed ? undefined : t("直播录制需会员")}
              onClick={() =>
                onLiveRecord(video, effectiveVariantUri, filenameStem)
              }
            >
              {liveAllowed ? t("录制直播") : t("直播录制需会员")}
            </button>
          )}
        </div>
      </div>

      {/* 节点保留供 E2E 以 .video-url 定位卡片；完整 URL 不再展示给用户。 */}
      <div className="video-url" title={video.url} style={{ display: "none" }}>
        {video.url}
      </div>

      {/* 技术详情默认折叠，仍保留 .hls-panel / .dash-panel 供 E2E */}
      {(video.kind === "hls" || video.kind === "dash") && (
        <details className="video-card-advanced">
          <summary>{t("技术详情")}</summary>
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
        </details>
      )}

      {(video.kind === "file" || video.kind === "unknown") &&
        directTask &&
        onDirectTaskAction && (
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
          licenseTier={licenseTier}
        />
      )}

      {video.kind === "hls" && downloadTask && (
        <HlsDownloadStatus
          task={downloadTask}
          onAction={onTaskAction}
          licenseTier={licenseTier}
        />
      )}

      {(video.kind === "dash" || video.kind === "mse") && dashTask && (
        <DashDownloadStatus task={dashTask} onAction={onDashTaskAction} />
      )}
    </div>
  );
}
