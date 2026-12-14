/**
 * HLS 独立音轨（EXT-X-MEDIA:TYPE=AUDIO）选择。
 *
 * 当视频变体通过 AUDIO 属性指向某个音轨组时，音频并不封装在视频分片里，
 * 而是独立的媒体播放列表。这里按播放器通用规则挑选默认音轨：
 * DEFAULT → AUTOSELECT → 第一个带 URI 的音轨。
 *
 * 只做纯选择，不发起网络请求。
 */
import type {
  HlsMasterPlaylist,
  HlsRendition,
  HlsVariant,
} from "../types/hls";

/** 按播放器通用规则取默认音轨：DEFAULT → AUTOSELECT → 第一个 */
function pickPreferred(
  candidates: HlsRendition[]
): HlsRendition | undefined {
  if (candidates.length === 0) return undefined;

  return (
    candidates.find((rendition) => rendition.isDefault) ??
    candidates.find((rendition) => rendition.autoselect) ??
    candidates[0]
  );
}

/**
 * 挑选变体关联的独立音轨。
 *
 * 变体未声明 AUDIO 组、或该组内没有任何带 URI 的音轨时返回 undefined
 * （此时音频通常已封装在视频变体中）。
 */
export function pickAudioRendition(
  playlist: HlsMasterPlaylist,
  variant: HlsVariant
): HlsRendition | undefined {
  const groupId = variant.audioGroup;

  if (!groupId) return undefined;

  return pickPreferred(
    playlist.renditions.filter(
      (rendition) =>
        rendition.type === "AUDIO" &&
        rendition.groupId === groupId &&
        !!rendition.uri
    )
  );
}

/**
 * 仅音频模式下挑选音轨。
 *
 * 与 `pickAudioRendition` 的差别：不依赖某个视频变体的 AUDIO 组——
 * 仅音频下载会跳过全部视频 Variant，因此直接在清单的所有
 * `EXT-X-MEDIA:TYPE=AUDIO` 中按 DEFAULT → AUTOSELECT → 第一个带 URI 选取。
 * 没有任何带 URI 的独立音轨时返回 undefined（调用方必须报错，不得降级下载视频）。
 */
export function pickAudioOnlyRendition(
  playlist: HlsMasterPlaylist
): HlsRendition | undefined {
  return pickPreferred(
    playlist.renditions.filter(
      (rendition) => rendition.type === "AUDIO" && !!rendition.uri
    )
  );
}
