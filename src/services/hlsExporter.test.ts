import { describe, expect, it } from "vitest";

import {
  buildExportFilename,
  verifyMergedBlob,
} from "./hlsExporter";

/** 构造以给定字节开头的二进制 Blob */
function blobOf(bytes: number[], length = bytes.length): Blob {
  const buffer = new Uint8Array(
    Math.max(length, bytes.length)
  );

  buffer.set(bytes);

  return new Blob([buffer]);
}

const TS_HEADER = [0x47, 0x40, 0x00, 0x10];
const FTYP_HEADER = [
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
];

describe("导出文件名", () => {
  it.each([
    ["ts", "video", "视频标题.ts"],
    ["fmp4", "video", "视频标题.mp4"],
    ["ts", "audio", "视频标题.audio.ts"],
    ["fmp4", "audio", "视频标题.audio.m4a"],
  ] as const)("保留中文基名并按实际 %s %s 产物命名", (format, kind, expected) => {
    expect(buildExportFilename("https://host/manifest.m3u8", format, "download", kind, "视频标题"))
      .toBe(`VideoDownloader/${expected}`);
  });
  it("TS 容器使用 .ts 扩展名", () => {
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "ts",
        "task-1"
      )
    ).toBe("VideoDownloader/movie.ts");
  });

  it("fMP4 容器使用 .mp4 扩展名", () => {
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "fmp4",
        "task-1"
      )
    ).toBe("VideoDownloader/movie.mp4");
  });

  it("DASH 清单地址去掉 .mpd 扩展名", () => {
    expect(
      buildExportFilename(
        "https://host/vod/manifest.mpd",
        "fmp4",
        "task-1"
      )
    ).toBe("VideoDownloader/manifest.mp4");
  });

  it("无法解析出名称时回退为任务 ID", () => {
    expect(buildExportFilename("", "ts", "abc123")).toBe(
      "VideoDownloader/video-abc123.ts"
    );
  });

  it("过滤文件系统中的非法字符，保留空格", () => {
    expect(
      buildExportFilename(
        "https://host/a%20b:c*d.m3u8",
        "ts",
        "task-1"
      )
    ).toBe("VideoDownloader/a b_c_d.ts");
  });

  it("URL 中文基名不再被丢成任务 ID", () => {
    expect(
      buildExportFilename(
        "https://host/%E8%A7%86%E9%A2%91%E5%90%8D%E7%A7%B0.m3u8",
        "fmp4",
        "task-1"
      )
    ).toBe("VideoDownloader/视频名称.mp4");
  });

  it("音轨与视频共用基名，以 .audio 区分（TS）", () => {
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "ts",
        "task-1",
        "audio"
      )
    ).toBe("VideoDownloader/movie.audio.ts");
  });

  it("音频 fMP4 使用 .m4a 扩展名", () => {
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "fmp4",
        "task-1",
        "audio"
      )
    ).toBe("VideoDownloader/movie.audio.m4a");
  });

  it("音轨无法解析出名称时回退为 audio- 前缀", () => {
    expect(
      buildExportFilename("", "fmp4", "abc123", "audio")
    ).toBe("VideoDownloader/audio-abc123.audio.m4a");
  });

  it("使用任务记录的下载目录（C-F）", () => {
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "fmp4",
        "task-1",
        "audio",
        "标题",
        "Shows/2026"
      )
    ).toBe("Shows/2026/标题.audio.m4a");
  });

  it("目录非法时回落默认目录", () => {
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "ts",
        "task-1",
        "video",
        "标题",
        "../escape"
      )
    ).toBe("VideoDownloader/标题.ts");
  });
});

describe("容器完整性校验", () => {
  it("TS：起始字节为 0x47 时通过", async () => {
    await expect(
      verifyMergedBlob(blobOf(TS_HEADER, 188), "ts")
    ).resolves.toBe("TS 同步字节 0x47");
  });

  it("TS：起始字节不是 0x47 时报错", async () => {
    await expect(
      verifyMergedBlob(blobOf([0x00, 0x01], 188), "ts")
    ).rejects.toThrow(/TS 容器校验失败/);
  });

  it("fMP4：第 5-8 字节为 ftyp 时通过", async () => {
    await expect(
      verifyMergedBlob(blobOf(FTYP_HEADER, 64), "fmp4")
    ).resolves.toBe("MP4 ftyp box");
  });

  it("fMP4：找不到 ftyp 时报错", async () => {
    await expect(
      verifyMergedBlob(blobOf(TS_HEADER, 64), "fmp4")
    ).rejects.toThrow(/MP4 容器校验失败/);
  });

  it("空内容报错", async () => {
    await expect(
      verifyMergedBlob(new Blob([]), "ts")
    ).rejects.toThrow(/为空/);
  });
});
