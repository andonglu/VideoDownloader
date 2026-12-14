import { describe, expect, it } from "vitest";

import {
  MANUAL_NAME_SAMPLE,
  buildNamingPreview,
  describeNamingMatch,
  parseDownloadFolderInput,
  validateNamingRuleDraft,
} from "./namingPreview";

const PAGE_URL = "https://www.youtube.com/watch?v=abc";
const MEDIA_URL = "https://rr1---sn-xx.googlevideo.com/videoplayback?itag=137";

describe("命名预览的两轮匹配", () => {
  it("播放页域名优先，命中即停（不跨轮比较长度）", () => {
    const preview = buildNamingPreview({
      pageUrl: PAGE_URL,
      mediaUrl: MEDIA_URL,
      pageTitle: "示例视频",
      rules: [
        { hostname: "googlevideo.com", source: "url" },
        { hostname: "youtube.com", source: "page-title" },
      ],
    });

    expect(preview.matchedStage).toBe("page");
    expect(preview.ruleHostname).toBe("youtube.com");
    expect(preview.suggestedStem).toBe("示例视频");
    expect(describeNamingMatch(preview)).toBe("播放页域名 youtube.com 命中");
  });

  it("只配 CDN 域名时回退第二轮并提示", () => {
    const preview = buildNamingPreview({
      pageUrl: PAGE_URL,
      mediaUrl: MEDIA_URL,
      rules: [{ hostname: "googlevideo.com", source: "url" }],
    });

    expect(preview.matchedStage).toBe("media");
    expect(preview.ruleHostname).toBe("googlevideo.com");
    expect(preview.suggestedStem).toBe("videoplayback");
    expect(describeNamingMatch(preview)).toBe(
      "播放页域名未命中，回退媒体域名 googlevideo.com"
    );
  });

  it("同轮取最长匹配，未命中时用默认命名", () => {
    const longest = buildNamingPreview({
      pageUrl: "https://a.example.com/watch",
      mediaUrl: "https://cdn.test/v.mp4",
      rules: [
        { hostname: "example.com", source: "url" },
        { hostname: "a.example.com", source: "page-title" },
      ],
      pageTitle: "页面",
    });
    expect(longest.ruleHostname).toBe("a.example.com");
    expect(longest.suggestedStem).toBe("页面");

    const none = buildNamingPreview({
      pageUrl: PAGE_URL,
      mediaUrl: MEDIA_URL,
      rules: [{ hostname: "other.test", source: "url" }],
    });
    expect(none.matchedStage).toBe("none");
    expect(none.rulesCount).toBe(1);
    expect(describeNamingMatch(none)).toBe("当前示例未命中任何规则，使用默认命名");
  });

  it("模板产出为空或全为非法字符时回落到默认名", () => {
    const preview = buildNamingPreview({
      pageUrl: PAGE_URL,
      mediaUrl: MEDIA_URL,
      rules: [{ hostname: "youtube.com", source: "template", template: "{quality}" }],
    });

    expect(preview.stemFallback).toBe(true);
    expect(preview.suggestedStem).toBe("video");
  });

  it("规则目录覆盖 downloadFolder，手动名只改目录", () => {
    const preview = buildNamingPreview({
      pageUrl: PAGE_URL,
      mediaUrl: MEDIA_URL,
      rules: [{ hostname: "youtube.com", source: "page-title", folder: "Movies/StreamSnag" }],
      pageTitle: "示例视频",
      downloadFolder: "VideoDownloader",
    });

    expect(preview.folder).toBe("Movies/StreamSnag");
    expect(preview.suggestedPath).toBe("Movies/StreamSnag/示例视频.mp4");
    expect(preview.manualStem).toBe(MANUAL_NAME_SAMPLE);
    expect(preview.manualPath).toBe(`Movies/StreamSnag/${MANUAL_NAME_SAMPLE}.mp4`);
  });
});

describe("命名规则草稿校验", () => {
  it("域名非法时不产出规则", () => {
    const result = validateNamingRuleDraft({
      hostname: "https://",
      source: "url",
      template: "",
      folder: "",
    });
    expect(result.rule).toBeUndefined();
    expect(result.errors.hostname).toBeTruthy();
  });

  it("模板来源必须填写模板", () => {
    const result = validateNamingRuleDraft({
      hostname: "example.com",
      source: "template",
      template: "   ",
      folder: "",
    });
    expect(result.rule).toBeUndefined();
    expect(result.errors.template).toBeTruthy();
  });

  it("目录非法时就地报错，合法的相对路径会归一化", () => {
    const invalid = validateNamingRuleDraft({
      hostname: "example.com",
      source: "url",
      template: "",
      folder: "/absolute/path",
    });
    expect(invalid.rule).toBeUndefined();
    expect(invalid.errors.folder).toBeTruthy();

    const valid = validateNamingRuleDraft({
      hostname: "Example.COM",
      source: "template",
      template: "{pageTitle}-{date}",
      folder: "Movies\\StreamSnag",
    });
    expect(valid.errors).toEqual({});
    expect(valid.rule).toEqual({
      hostname: "example.com",
      source: "template",
      template: "{pageTitle}-{date}",
      folder: "Movies/StreamSnag",
    });
  });
});

describe("下载目录输入校验", () => {
  it("接受相对路径并归一化分隔符", () => {
    expect(parseDownloadFolderInput(" VideoDownloader ")).toEqual({
      folder: "VideoDownloader",
    });
    expect(parseDownloadFolderInput("a\\b")).toEqual({ folder: "a/b" });
  });

  it("空值、绝对路径与 .. 都返回错误提示", () => {
    for (const value of ["", "   ", "/tmp", "C:\\Videos", "../up"]) {
      const result = parseDownloadFolderInput(value);
      expect(result.folder).toBeUndefined();
      expect(result.error).toBeTruthy();
    }
  });
});
