import { describe, expect, it } from "vitest";

import {
  buildExportFilename,
  sniffAudioContainer,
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
/** ADTS：12 位同步字 0xFFF，layer=00（0xF1 = MPEG-4 LC） */
const ADTS_HEADER = [0xff, 0xf1, 0x50, 0x80];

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

  it("双轨未复用、音轨单独另存：fMP4 音轨保持 .audio.m4a", () => {
    expect(
      buildExportFilename(
        "https://host/path/podcast.m3u8",
        "fmp4",
        "task-1",
        "audio"
      )
    ).toBe("VideoDownloader/podcast.audio.m4a");
    // 显式传 false 与缺省一致
    expect(
      buildExportFilename(
        "https://host/path/podcast.m3u8",
        "fmp4",
        "task-1",
        "audio",
        undefined,
        undefined,
        false
      )
    ).toBe("VideoDownloader/podcast.audio.m4a");
  });

  it.each([
    ["fmp4", "仅音频.m4a"],
    ["ts", "仅音频.audio.ts"],
    ["aac", "仅音频.aac"],
  ] as const)("仅音频（audioOnly）%s 音轨 → %s", (format, expected) => {
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        format,
        "task-1",
        "audio",
        "仅音频",
        undefined,
        true
      )
    ).toBe(`VideoDownloader/${expected}`);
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

  it("裸 AAC 音轨（仅音频）使用 .aac", () => {
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "aac",
        "task-1",
        "audio",
        undefined,
        undefined,
        true
      )
    ).toBe("VideoDownloader/movie.aac");
  });

  it("双轨未复用、音轨单独另存的裸 AAC 仍带 .audio", () => {
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "aac",
        "task-1",
        "audio"
      )
    ).toBe("VideoDownloader/movie.audio.aac");
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "aac",
        "task-1",
        "audio",
        "标题",
        "Shows/2026"
      )
    ).toBe("Shows/2026/标题.audio.aac");
  });

  it("音轨无法解析出名称时回退为 audio- 前缀", () => {
    expect(
      buildExportFilename("", "fmp4", "abc123", "audio")
    ).toBe("VideoDownloader/audio-abc123.audio.m4a");
    expect(
      buildExportFilename("", "fmp4", "abc123", "audio", undefined, undefined, true)
    ).toBe("VideoDownloader/audio-abc123.m4a");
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
    // 后缀只由「是否仅音频 + 源容器」决定，目录设置不影响
    expect(
      buildExportFilename(
        "https://host/path/movie.m3u8",
        "fmp4",
        "task-1",
        "audio",
        "标题",
        "Shows/2026",
        true
      )
    ).toBe("Shows/2026/标题.m4a");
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

  it("AAC：ADTS 同步字 0xFFF 时通过", async () => {
    await expect(
      verifyMergedBlob(blobOf(ADTS_HEADER, 256), "aac")
    ).resolves.toBe("AAC ADTS 同步字 0xFFF");
  });

  it("AAC：没有 ADTS 同步字时报错", async () => {
    await expect(
      verifyMergedBlob(blobOf(TS_HEADER, 256), "aac")
    ).rejects.toThrow(/AAC 容器校验失败/);
  });
});

describe("音轨容器嗅探", () => {
  it("TS 同步字节 0x47 识别为 ts", async () => {
    await expect(sniffAudioContainer(blobOf(TS_HEADER, 188))).resolves.toBe("ts");
  });

  it("ADTS 同步字 0xFFF 识别为 aac", async () => {
    await expect(sniffAudioContainer(blobOf(ADTS_HEADER, 256))).resolves.toBe("aac");
  });

  it("0xFF 起始但 layer 非 00 时不误判为 AAC", async () => {
    await expect(
      sniffAudioContainer(blobOf([0xff, 0xfa, 0x00, 0x00], 188))
    ).resolves.toBeNull();
  });

  it("无法识别的容器与空产物返回 null", async () => {
    await expect(
      sniffAudioContainer(blobOf([0x00, 0x01], 188))
    ).resolves.toBeNull();
    await expect(sniffAudioContainer(new Blob([]))).resolves.toBeNull();
  });
});
