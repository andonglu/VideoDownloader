/**
 * HLS 合并产物的导出：完整性校验 + 落盘文件名生成。
 *
 * 职责：
 * - 容器完整性校验：TS 校验同步字节 0x47，fMP4 校验 ftyp box；
 * - 依据来源地址生成落盘文件名（保留真实容器扩展名）。
 *
 * 不负责：分片合并（hlsMerger）、文件落盘（downloads API 只能由
 * Background 调用，故实际下载在 Background 完成）、格式统一（remux，
 * 属 V0.2.5）、AES-128 解密。
 */

import { cleanFilenameStem } from "../types/video";
import { buildDownloadPath } from "./downloadPath";

/** 读取容器签名所需的头部字节数 */
const SIGNATURE_BYTES = 8;

/** 导出的是视频轨还是独立音轨 */
export type HlsExportKind = "video" | "audio";

/**
 * 依据来源地址生成落盘文件名，例如
 * `https://host/path/movie.m3u8` + ts → `<folder>/movie.ts`。
 *
 * 音轨与视频共用同一基名，并以 `.audio` 区分，例如
 * `<folder>/movie.audio.m4a`，便于两个文件相邻存放。
 *
 * `folder` 由 Background 在任务创建时解析（规则 folder > downloadFolder >
 * 默认目录），非法或为空时由 `buildDownloadPath` 回落默认目录。
 *
 * 无法从地址解析出名称时回退为任务 ID，保证文件名始终可用。
 */
export function buildExportFilename(
  sourceUrl: string,
  format: "ts" | "fmp4",
  fallbackId: string,
  kind: HlsExportKind = "video",
  filenameStem?: string,
  folder?: string
): string {
  let base = "";

  try {
    const { pathname } = new URL(sourceUrl);
    const last = pathname
      .split("/")
      .filter(Boolean)
      .pop();

    base = last ? decodeURIComponent(last) : "";
  } catch {
    base = "";
  }

  // 与任务基名同一套清洗规则：去媒体扩展名、替换非法字符，保留中文与空格。
  base = cleanFilenameStem(base);

  if (!base) {
    base = kind === "audio" ? `audio-${fallbackId}` : `video-${fallbackId}`;
  }

  // TS 容器统一 .ts；fMP4 视频统一 .mp4、音频统一 .m4a。
  // 转成标准 MP4 由 V0.2.5 的 remux 负责。
  const ext =
    format === "fmp4"
      ? kind === "audio"
        ? "m4a"
        : "mp4"
      : "ts";

  const suffix = kind === "audio" ? ".audio" : "";

  // 任务基名已由后台清洗；不按 URL 规则重写用户输入或丢掉中文。
  return buildDownloadPath({
    folder,
    stem: `${filenameStem || base}${suffix}`,
    ext,
  });
}

/**
 * 校验合并产物的容器完整性，返回人类可读的校验结论。
 *
 * 校验失败（例如首字节不是 TS 同步字节、找不到 ftyp）时抛错，
 * 避免把「看起来有内容、实际不可播放」的文件写入下载目录。
 */
export async function verifyMergedBlob(
  blob: Blob,
  format: "ts" | "fmp4"
): Promise<string> {
  if (blob.size === 0) {
    throw new Error("合并产物为空，无法导出");
  }

  const header = new Uint8Array(
    await blob.slice(0, SIGNATURE_BYTES).arrayBuffer()
  );

  if (format === "ts") {
    if (header[0] !== 0x47) {
      const actual = (header[0] ?? 0)
        .toString(16)
        .padStart(2, "0");

      throw new Error(
        `TS 容器校验失败：首字节为 0x${actual}，期望 0x47`
      );
    }

    return "TS 同步字节 0x47";
  }

  const ftyp = String.fromCharCode(
    header[4] ?? 0,
    header[5] ?? 0,
    header[6] ?? 0,
    header[7] ?? 0
  );

  if (ftyp !== "ftyp") {
    throw new Error("MP4 容器校验失败：未找到 ftyp box");
  }

  return "MP4 ftyp box";
}
