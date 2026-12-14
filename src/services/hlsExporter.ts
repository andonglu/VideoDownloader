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
 * 导出产物容器（与 C-E 的后缀一一对应）：
 * - `fmp4` 音轨 → `.m4a`，视频 → `.mp4`
 * - `ts` 音轨 → `.audio.ts`，视频 → `.ts`
 * - `aac`（裸 AAC/ADTS 分片）→ `.aac`
 */
export type HlsExportFormat = "ts" | "fmp4" | "aac";

/**
 * 依据来源地址生成落盘文件名，例如
 * `https://host/path/movie.m3u8` + ts → `<folder>/movie.ts`。
 *
 * 音轨后缀按「是否仅音频 + 源容器」决定（C-E 两模式规则）：
 * - `audioOnly`（仅音频，无视频产物）：fMP4 → `movie.m4a`、TS → `movie.audio.ts`、裸 AAC → `movie.aac`
 * - 双轨未复用、音轨单独另存：fMP4 → `movie.audio.m4a`（保持既有）、TS → `movie.audio.ts`
 *
 * `folder` 由 Background 在任务创建时解析（规则 folder > downloadFolder >
 * 默认目录），非法或为空时由 `buildDownloadPath` 回落默认目录。
 *
 * 无法从地址解析出名称时回退为任务 ID，保证文件名始终可用。
 */
export function buildExportFilename(
  sourceUrl: string,
  format: HlsExportFormat,
  fallbackId: string,
  kind: HlsExportKind = "video",
  filenameStem?: string,
  folder?: string,
  audioOnly = false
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

  // 后缀按源容器决定；转成标准 MP4 由 V0.2.5 的 remux 负责。
  const ext =
    format === "fmp4"
      ? kind === "audio"
        ? "m4a"
        : "mp4"
      : format === "aac"
        ? "aac"
        : "ts";

  // 只有 TS 音轨始终带 `.audio`（与同名视频同容器，需区分）；
  // fMP4 / AAC 在「仅音频」时已是独立容器，双轨单独另存时仍保留 `.audio`。
  const suffix =
    kind === "audio" && (ext === "ts" || !audioOnly) ? ".audio" : "";

  // 任务基名已由后台清洗；不按 URL 规则重写用户输入或丢掉中文。
  return buildDownloadPath({
    folder,
    stem: `${filenameStem || base}${suffix}`,
    ext,
  });
}

/**
 * 按同步字嗅探音轨的真实容器（ADTS 裸 AAC 在清单里与 TS 一样没有初始化段）。
 *
 * 返回 `aac` 表示首字节符合 ADTS 同步字 `0xFFF`；`ts` 表示 TS 同步字节
 * `0x47`；无法识别时返回 null，由调用方沿用声明容器并给出原有校验错误。
 */
export async function sniffAudioContainer(
  blob: Blob
): Promise<"ts" | "aac" | null> {
  if (blob.size === 0) return null;

  const header = new Uint8Array(await blob.slice(0, 2).arrayBuffer());

  if (header[0] === 0x47) return "ts";

  // ADTS：12 位同步字 0xFFF（第 2 字节高 4 位全 1），层字段固定为 00。
  if (header[0] === 0xff && ((header[1] ?? 0) & 0xf6) === 0xf0) {
    return "aac";
  }

  return null;
}

/**
 * 校验合并产物的容器完整性，返回人类可读的校验结论。
 *
 * 校验失败（例如首字节不是 TS 同步字节、找不到 ftyp、没有 ADTS 同步字）
 * 时抛错，避免把「看起来有内容、实际不可播放」的文件写入下载目录。
 * 音频产物与视频产物走同一套校验，结论写入导出记录的 `integrity` 字段。
 */
export async function verifyMergedBlob(
  blob: Blob,
  format: HlsExportFormat
): Promise<string> {
  if (blob.size === 0) {
    throw new Error("合并产物为空，无法导出");
  }

  const header = new Uint8Array(
    await blob.slice(0, SIGNATURE_BYTES).arrayBuffer()
  );

  if (format === "aac") {
    if (header[0] !== 0xff || ((header[1] ?? 0) & 0xf6) !== 0xf0) {
      throw new Error(
        "AAC 容器校验失败：未找到 ADTS 同步字 0xFFF"
      );
    }

    return "AAC ADTS 同步字 0xFFF";
  }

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
