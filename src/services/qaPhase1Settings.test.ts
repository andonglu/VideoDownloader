import { describe, expect, it } from "vitest";

import {
  DEFAULT_DOWNLOAD_FOLDER,
  buildDownloadPath,
  normalizeDownloadFolder,
} from "./downloadPath";
import {
  resolveDownloadFolder,
  resolveNaming,
  resolveNamingDetails,
} from "./namingRules";
import {
  TIER_VOD_CONCURRENCY,
  VOD_CONCURRENCY_STORAGE_KEY,
  clampVodConcurrency,
} from "./license";

/**
 * 阶段 1 QA-1 设置层补缺口用例。
 *
 * 既有 namingRules.test.ts / downloadPath.test.ts / license.test.ts 已覆盖
 * 主路径，这里只补边界：目录长路径与分段清洗、扩展名归一化、模板变量组合、
 * 手动名/建议名的规则产出拆分，以及并发夹紧的非数字与极端输入。
 */

describe("QA-1 downloadPath 边界", () => {
  it("逐段修剪空白与首尾点，保留合法相对层级", () => {
    expect(normalizeDownloadFolder(" Shows / 2026. ")).toBe("Shows/2026");
    expect(normalizeDownloadFolder(".../Shows")).toBeNull();
  });

  it("单段超过 512 字符时拒绝，避免生成不可用路径", () => {
    expect(normalizeDownloadFolder("a".repeat(513))).toBeNull();
  });

  it("扩展名归一化为字母数字，点号与符号被清理", () => {
    expect(buildDownloadPath({ stem: "clip", ext: ".M4A" })).toBe(
      `${DEFAULT_DOWNLOAD_FOLDER}/clip.m4a`
    );
    expect(buildDownloadPath({ stem: "clip", ext: "t.ar-gz" })).toBe(
      `${DEFAULT_DOWNLOAD_FOLDER}/clip.targz`
    );
    expect(buildDownloadPath({ stem: "clip", ext: "!!!" })).toBe(
      `${DEFAULT_DOWNLOAD_FOLDER}/clip`
    );
  });

  it("目录含控制字符或换行时回落默认目录", () => {
    expect(buildDownloadPath({ folder: "a\nb", stem: "clip", ext: "mp4" })).toBe(
      `${DEFAULT_DOWNLOAD_FOLDER}/clip.mp4`
    );
  });

  it("文件名主体保留 Windows 保留名前缀保护与 180 字节上限", () => {
    expect(buildDownloadPath({ folder: "Shows", stem: "CON", ext: "mp4" })).toBe(
      "Shows/_CON.mp4"
    );
    expect(buildDownloadPath({ stem: "视".repeat(100), ext: "mp4" })).toBe(
      `${DEFAULT_DOWNLOAD_FOLDER}/${"视".repeat(60)}.mp4`
    );
  });
});

describe("QA-1 namingRules 边界", () => {
  const media = "https://cdn.example.net/media/My%20Clip.m3u8?token=1";

  it("模板支持全部变量，缺失值按空串且未知占位符保持原样", () => {
    expect(
      resolveNaming({
        rules: [
          {
            hostname: "example.net",
            source: "template",
            template: "{title}|{pageTitle}|{site}|{date}|{quality}|{index}|{unknown}",
          },
        ],
        pageUrl: "https://www.example.net/watch",
        mediaUrl: media,
        meta: {
          videoTitle: "标题",
          pageTitle: "页面 - YouTube",
          quality: 1080,
          index: 2,
          now: new Date(2026, 11, 14, 8, 0, 0).getTime(),
        },
      }).stem
    ).toBe("标题_页面_www.example.net_2026-12-14_1080_2_{unknown}");
  });

  it("规则产出为空时暴露空 ruleStem，供调用方区分手动名/建议名", () => {
    const details = resolveNamingDetails({
      rules: [
        {
          hostname: "example.net",
          source: "template",
          template: "{title}",
          folder: "RuleDir",
        },
      ],
      mediaUrl: media,
      meta: { downloadFolder: "SettingDir" },
    });

    expect(details.ruleStem).toBe("");
    expect(details.stem).toBe("video");
    expect(details.fallbackStem).toBe("My Clip");
    expect(details.folder).toBe("RuleDir");
  });

  it("url 来源解码百分号并去掉查询串", () => {
    expect(
      resolveNaming({
        rules: [{ hostname: "cdn.example.net", source: "url" }],
        mediaUrl: media,
      }).stem
    ).toBe("My Clip");
  });

  it("页面域名不可用时只走媒体域名一轮，目录仍按规则解析", () => {
    expect(
      resolveDownloadFolder({
        rules: [
          { hostname: "cdn.example.net", source: "url", folder: "CDN" },
          { hostname: "example.net", source: "url", folder: "Site" },
        ],
        pageUrl: "file:///tmp/page.html",
        mediaUrl: media,
      })
    ).toBe("CDN");
  });

  it("空规则列表与非法规则不会阻断默认命名", () => {
    expect(
      resolveNaming({
        rules: [
          { hostname: "", source: "url" },
          { hostname: "example.net", source: "unknown" },
        ],
        mediaUrl: media,
      }).stem
    ).toBe("My Clip");
  });
});

describe("QA-1 并发夹紧补缺口", () => {
  it("未设置时随档位上限，高级档为 3 而非固定 2", () => {
    expect(clampVodConcurrency(undefined, "free")).toBe(1);
    expect(clampVodConcurrency(undefined, "member")).toBe(2);
    expect(clampVodConcurrency(undefined, "premium")).toBe(3);
    expect(TIER_VOD_CONCURRENCY).toEqual({ free: 1, member: 2, premium: 3 });
    expect(VOD_CONCURRENCY_STORAGE_KEY).toBe("vodConcurrency");
  });

  it("非有限值与字符串按未设置处理，小数/越界值夹紧", () => {
    // 非有限值视为未设置，回到档位上限（不是 1）。
    expect(clampVodConcurrency(Number.POSITIVE_INFINITY, "premium")).toBe(3);
    expect(clampVodConcurrency(Number.NEGATIVE_INFINITY, "member")).toBe(2);
    expect(clampVodConcurrency(Number.NaN, "free")).toBe(1);
    expect(clampVodConcurrency("2", "member")).toBe(2);
    expect(clampVodConcurrency(2.99, "member")).toBe(2);
    expect(clampVodConcurrency(-0, "member")).toBe(1);
    expect(clampVodConcurrency(99, "premium")).toBe(3);
  });

  it("未知档位按免费档上限处理，不抛错", () => {
    expect(
      clampVodConcurrency(3, "unknown" as unknown as "premium")
    ).toBe(1);
  });
});
