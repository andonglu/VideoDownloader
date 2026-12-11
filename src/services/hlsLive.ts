/**
 * HLS 播放列表类型识别与录制状态机。
 *
 * 本文件只做纯计算：不发请求、不读存储、不持有定时器。
 * 输入是一次次「播放列表快照」，输出是类型与录制状态，
 * 供 V0.3.2-B/C/D 的增量枚举、下载与恢复流程消费。
 */
import type {
  HlsMediaPlaylist,
  HlsPlaylist,
} from "../types/hls";
import { t } from "./uiI18n";

/**
 * 播放列表类型。
 *
 * `undetermined` 不是"未知错误"，而是协议事实：
 * 没有 ENDLIST、也没有 PLAYLIST-TYPE 时，单份快照无法区分
 * EVENT 与 LIVE，必须再观察一次。
 */
export type HlsPlaylistKind =
  | "vod"
  | "event"
  | "live"
  | "undetermined";

/** 一次播放列表快照中足以判断类型与滑动的字段 */
export interface HlsPlaylistSnapshot {
  /** 媒体播放列表地址（重定向后的最终地址） */
  playlistUrl: string;

  /** 播放列表显式声明的类型；RFC 只有 EVENT / VOD，LIVE 为现实兼容值 */
  declaredType?: "EVENT" | "VOD" | "LIVE";

  /** 窗口首分片的 MEDIA-SEQUENCE */
  mediaSequence: number;

  /** 窗口首分片的 DISCONTINUITY-SEQUENCE */
  discontinuitySequence: number;

  /** 窗口内全部分片 URI，按播放顺序 */
  uris: string[];

  /** 是否出现 ENDLIST */
  endList: boolean;

  /** 快照时间 */
  fetchedAt: number;
}

/** 录制阶段 */
export type HlsRecordingPhase =
  | "idle"
  | "observing"
  | "recording"
  | "paused"
  | "stopped"
  | "failed";

/** 录制停止原因 */
export type HlsRecordingStopReason =
  | "user"
  | "endlist"
  | "vod";

/** 录制状态机状态（可序列化，便于后续持久化） */
export interface HlsRecordingState {
  phase: HlsRecordingPhase;
  kind: HlsPlaylistKind;

  /** 已处理的快照数，START 记为 1 */
  observations: number;

  /** 首份快照：用于计算已录制区间 */
  first?: HlsPlaylistSnapshot;

  /** 最近一份快照 */
  last?: HlsPlaylistSnapshot;

  stopReason?: HlsRecordingStopReason;
  error?: string;
}

/** 驱动录制状态机的事件 */
export type HlsRecordingEvent =
  | { type: "START"; snapshot: HlsPlaylistSnapshot }
  | { type: "SNAPSHOT"; snapshot: HlsPlaylistSnapshot }
  | { type: "STOP" }
  | { type: "PAUSE" }
  | { type: "RESUME" }
  | { type: "ERROR"; error: string }
  | { type: "RESET" };

export function createRecordingState(): HlsRecordingState {
  return {
    phase: "idle",
    kind: "undetermined",
    observations: 0,
  };
}

export function isRecordingActive(
  state: HlsRecordingState
): boolean {
  return (
    state.phase === "observing" ||
    state.phase === "recording"
  );
}

/**
 * 由单份快照判定类型。
 *
 * 优先级：显式 PLAYLIST-TYPE > ENDLIST > undetermined。
 * 显式 LIVE / EVENT 即使带 ENDLIST 也保留原类型，
 * 这样状态机停止时会给出 `endlist` 而不是误报 `vod`。
 */
export function classifySnapshot(
  snapshot: HlsPlaylistSnapshot
): HlsPlaylistKind {
  switch (snapshot.declaredType) {
    case "VOD":
      return "vod";
    case "EVENT":
      return "event";
    case "LIVE":
      return "live";
    default:
      return snapshot.endList ? "vod" : "undetermined";
  }
}

/** 从解析器结果得到快照；Master 播放列表不可用于录制快照 */
export function snapshotOf(
  playlist: HlsPlaylist,
  fetchedAt = Date.now()
): HlsPlaylistSnapshot {
  if (playlist.type !== "media") {
    throw new Error("Master 播放列表没有录制快照");
  }

  return snapshotOfMedia(playlist, fetchedAt);
}

function snapshotOfMedia(
  playlist: HlsMediaPlaylist,
  fetchedAt: number
): HlsPlaylistSnapshot {
  return {
    playlistUrl: playlist.url,
    declaredType: playlist.playlistType,
    mediaSequence: playlist.mediaSequence,
    discontinuitySequence:
      playlist.discontinuitySequence,
    uris: playlist.segments.map((segment) => segment.uri),
    endList: playlist.endList,
    fetchedAt,
  };
}

/**
 * 用新快照收敛类型。
 *
 * - 已确定的 VOD / EVENT 不再改判：它们对播放列表的修改方式
 *   受 RFC 约束，后续快照不会把 EVENT 变成 LIVE；
 * - MEDIA-SEQUENCE 或 DISCONTINUITY-SEQUENCE 前进 → LIVE：
 *   EVENT 只允许追加，窗口首分片不会变；
 * - 序号不变但 URI 只增不减 → EVENT；
 * - 其余情况保持原判。
 */
export function refineKind(
  previousKind: HlsPlaylistKind,
  previous: HlsPlaylistSnapshot | undefined,
  next: HlsPlaylistSnapshot
): HlsPlaylistKind {
  const declared = classifySnapshot(next);

  // 无显式类型 + ENDLIST 在首次出现时判为 VOD；但若已经观察到它是
  // EVENT / LIVE，ENDLIST 只表示"停止更新"，不应把类型改写成 VOD，
  // 否则状态机会报 stopReason=vod 而不是 endlist。
  if (
    !next.declaredType &&
    (previousKind === "event" || previousKind === "live")
  ) {
    return previousKind;
  }

  if (declared !== "undetermined") return declared;
  if (previousKind === "vod" || previousKind === "event") {
    return previousKind;
  }
  if (!previous) return previousKind;

  if (
    next.mediaSequence > previous.mediaSequence ||
    next.discontinuitySequence >
      previous.discontinuitySequence
  ) {
    return "live";
  }

  const oldUris = new Set(previous.uris);
  const removed = previous.uris.some(
    (uri) => !next.uris.includes(uri)
  );
  const appended =
    next.uris.length > previous.uris.length &&
    [...oldUris].every((uri) => next.uris.includes(uri));

  if (removed) return "live";
  if (appended) return "event";

  return previousKind;
}

/**
 * 录制状态机 reducer。
 *
 * 终态（stopped / failed）只接受 RESET 或新的 START：
 * 停止后的播放列表刷新不应该把任务悄悄拉回录制。
 */
export function reduceRecordingState(
  state: HlsRecordingState,
  event: HlsRecordingEvent
): HlsRecordingState {
  switch (event.type) {
    case "START": {
      const kind = classifySnapshot(event.snapshot);
      const vod = kind === "vod";

      return {
        phase: vod
          ? "stopped"
          : kind === "undetermined"
            ? "observing"
            : "recording",
        kind,
        observations: 1,
        first: event.snapshot,
        last: event.snapshot,
        ...(vod ? { stopReason: "vod" as const } : {}),
      };
    }

    case "SNAPSHOT": {
      if (!isRecordingActive(state) || !state.last) {
        return state;
      }

      const kind = refineKind(
        state.kind,
        state.last,
        event.snapshot
      );
      const next: HlsRecordingState = {
        ...state,
        kind,
        observations: state.observations + 1,
        last: event.snapshot,
      };

      if (event.snapshot.endList) {
        return {
          ...next,
          phase: "stopped",
          stopReason: "endlist",
        };
      }

      if (kind === "vod") {
        return {
          ...next,
          phase: "stopped",
          stopReason: "vod",
        };
      }

      return {
        ...next,
        phase:
          kind === "undetermined"
            ? "observing"
            : "recording",
      };
    }

    case "STOP": {
      if (!isRecordingActive(state)) return state;

      return {
        ...state,
        phase: "stopped",
        stopReason: "user",
      };
    }

    case "PAUSE": {
      if (!isRecordingActive(state)) return state;

      return { ...state, phase: "paused" };
    }

    case "RESUME": {
      if (state.phase !== "paused") return state;

      return {
        ...state,
        phase:
          state.kind === "undetermined"
            ? "observing"
            : "recording",
      };
    }

    case "ERROR": {
      if (!isRecordingActive(state)) return state;

      return {
        ...state,
        phase: "failed",
        error: event.error,
      };
    }

    case "RESET":
      return createRecordingState();

    default:
      return state;
  }
}

/**
 * 录制状态可序列化：所有字段都是普通对象 / 数组 / 原始值。
 * 这里显式做一次 JSON 往返，避免调用方把后续修改意外写回内存状态。
 */
export function serializeRecordingState(
  state: HlsRecordingState
): HlsRecordingState {
  return JSON.parse(JSON.stringify(state)) as HlsRecordingState;
}

/** 恢复录制状态；缺少必要字段时显式报错，不猜一个默认状态 */
export function restoreRecordingState(
  data: HlsRecordingState | undefined
): HlsRecordingState {
  if (
    !data ||
    typeof data.phase !== "string" ||
    typeof data.kind !== "string" ||
    typeof data.observations !== "number"
  ) {
    throw new Error("录制状态记录无效");
  }

  return serializeRecordingState(data);
}

/** 便于后续接入 UI 与日志：给出人可读的类型描述 */
export function describeKind(kind: HlsPlaylistKind): string {
  switch (kind) {
    case "vod":
      return t("点播");
    case "event":
      return t("事件列表（仅追加）");
    case "live":
      return t("直播（滚动窗口）");
    case "undetermined":
      return t("识别中");
  }
}
