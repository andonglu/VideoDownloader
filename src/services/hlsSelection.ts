/**
 * HLS 清晰度（Variant）选择策略。
 *
 * 供 Popup 展示与下载引擎共用，避免两处逻辑分叉。
 */
import type { HlsPlaylist, HlsVariant } from "../types/hls";

/**
 * 自动模式的目标：最高码率的可播放 Variant。
 *
 * I-Frame-only 变体只是预览轨道，不参与普通视频的默认选择。
 */
export function pickAutoVariant(
  playlist: Extract<HlsPlaylist, { type: "master" }>
): HlsVariant | undefined {
  const playable = playlist.variants.filter(
    (variant) => !variant.iframeOnly
  );
  const pool = playable.length > 0 ? playable : playlist.variants;

  return pool.length > 0
    ? pool.reduce((best, current) =>
        current.bandwidth > best.bandwidth ? current : best
      )
    : undefined;
}

/**
 * 当前生效的 Variant 地址：手动选择优先，否则回落到自动目标。
 *
 * 媒体播放列表没有 Variant 概念，返回 null。
 */
export function resolveVariantUri(
  playlist: HlsPlaylist,
  selectedVariantUri: string | null
): string | null {
  if (playlist.type !== "master") return null;

  return (
    selectedVariantUri ?? pickAutoVariant(playlist)?.uri ?? null
  );
}
