import { describe, expect, it } from "vitest";

import {
  DEFAULT_DOWNLOAD_FOLDER,
  buildDownloadPath,
  normalizeDownloadFolder,
} from "./downloadPath";

describe("normalizeDownloadFolder", () => {
  it("保留合法的相对子目录并统一分隔符", () => {
    expect(normalizeDownloadFolder(" Shows ")).toBe("Shows");
    expect(normalizeDownloadFolder("Shows/2026")).toBe("Shows/2026");
    expect(normalizeDownloadFolder("Shows\\2026")).toBe("Shows/2026");
    expect(normalizeDownloadFolder("a//b")).toBe("a/b");
  });

  it.each([
    "",
    "   ",
    ".",
    "..",
    "../outside",
    "a/../b",
    "/absolute",
    "\\absolute",
    "C:/Downloads",
    "C:\\Downloads",
    "a:b",
    "a?b",
    "a*b",
    "a|b",
    "a<b",
    "a\u0000b",
  ])("拒绝非法目录 %j", (value) => {
    expect(normalizeDownloadFolder(value)).toBeNull();
  });

  it("非字符串一律视为未配置", () => {
    expect(normalizeDownloadFolder(undefined)).toBeNull();
    expect(normalizeDownloadFolder(null)).toBeNull();
    expect(normalizeDownloadFolder(42)).toBeNull();
  });
});

describe("buildDownloadPath", () => {
  it("默认目录与常规扩展名", () => {
    expect(
      buildDownloadPath({ stem: "movie", ext: "mp4" })
    ).toBe(`${DEFAULT_DOWNLOAD_FOLDER}/movie.mp4`);
  });

  it("使用配置目录并支持多级子目录", () => {
    expect(
      buildDownloadPath({ folder: "Shows/2026", stem: "第 1 集", ext: ".m4a" })
    ).toBe("Shows/2026/第 1 集.m4a");
  });

  it("非法目录回落默认目录", () => {
    expect(
      buildDownloadPath({ folder: "../escape", stem: "clip", ext: "ts" })
    ).toBe(`${DEFAULT_DOWNLOAD_FOLDER}/clip.ts`);
  });

  it("空文件名主体回落 video，不产生空文件名", () => {
    expect(buildDownloadPath({ folder: "Shows", stem: "   ", ext: "mp4" })).toBe(
      "Shows/video.mp4"
    );
  });

  it("扩展名清洗；缺省扩展名时不追加点号", () => {
    expect(buildDownloadPath({ stem: "clip", ext: " MP4 " })).toBe(
      `${DEFAULT_DOWNLOAD_FOLDER}/clip.mp4`
    );
    expect(buildDownloadPath({ stem: "no-extension" })).toBe(
      `${DEFAULT_DOWNLOAD_FOLDER}/no-extension`
    );
  });

  it("文件名主体里的路径分隔符被清洗为下划线", () => {
    expect(buildDownloadPath({ stem: "a/b\\c", ext: "mp4" })).toBe(
      `${DEFAULT_DOWNLOAD_FOLDER}/a_b_c.mp4`
    );
  });

  it("不会生成绝对路径", () => {
    expect(buildDownloadPath({ folder: "/tmp", stem: "x", ext: "ts" })).toBe(
      `${DEFAULT_DOWNLOAD_FOLDER}/x.ts`
    );
    expect(buildDownloadPath({ folder: "Shows", stem: "/x", ext: "ts" })).toBe(
      "Shows/_x.ts"
    );
  });
});
