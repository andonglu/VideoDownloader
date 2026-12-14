import { describe, expect, it } from "vitest";

import {
  DEFAULT_DOWNLOAD_FOLDER,
  applyNamingTemplate,
  matchNamingRule,
  normalizeDownloadFolder,
  normalizeHostname,
  normalizeNamingRules,
  resolveDownloadFolder,
  resolveNaming,
  type NamingRule,
} from "./namingRules";

const NOW = new Date(2026, 11, 14, 12, 0, 0).getTime();
const TODAY = "2026-12-14";

function rule(overrides: Partial<NamingRule> = {}): NamingRule {
  return { hostname: "example.com", source: "video-title", ...overrides };
}

describe("normalizeHostname", () => {
  it("归一化大小写、端口与首尾点，支持完整 URL", () => {
    expect(normalizeHostname(" Example.COM:8443 ")).toBe("example.com");
    expect(normalizeHostname(".example.com.")).toBe("example.com");
    expect(normalizeHostname("https://A.Example.com:443/watch")).toBe(
      "a.example.com"
    );
  });

  it.each([null, undefined, 42, "", "exa mple.com", "https://", "a..b"])(
    "非法值回落空串：%s",
    (value) => {
      expect(normalizeHostname(value)).toBe("");
    }
  );
});

describe("normalizeNamingRules", () => {
  it("忽略空 hostname 与未知 source，修剪 hostname", () => {
    expect(
      normalizeNamingRules([
        { hostname: " Example.com ", source: "video-title" },
        { hostname: "", source: "url" },
        { hostname: "b.test", source: "unknown" },
        null,
        "text",
      ])
    ).toEqual([{ hostname: "example.com", source: "video-title" }]);
  });

  it("只保留非空模板与合法目录", () => {
    expect(
      normalizeNamingRules([
        rule({ source: "template", template: "  ", folder: "/abs" }),
        rule({ source: "template", template: "{title}", folder: " Shows " }),
      ])
    ).toEqual([
      { hostname: "example.com", source: "template" },
      { hostname: "example.com", source: "template", template: "{title}", folder: "Shows" },
    ]);
  });

  it("非数组一律返回空规则", () => {
    expect(normalizeNamingRules(undefined)).toEqual([]);
    expect(normalizeNamingRules({ hostname: "example.com" })).toEqual([]);
  });
});

describe("matchNamingRule", () => {
  const rules = normalizeNamingRules([
    { hostname: "example.com", source: "video-title" },
    { hostname: "a.example.com", source: "page-title" },
  ]);

  it("精确与父域匹配，同级取最长 hostname", () => {
    expect(matchNamingRule(rules, "example.com")?.source).toBe("video-title");
    expect(matchNamingRule(rules, "b.example.com")?.source).toBe("video-title");
    expect(matchNamingRule(rules, "x.a.example.com")?.source).toBe("page-title");
  });

  it("不做后缀误匹配", () => {
    expect(matchNamingRule(rules, "notexample.com")).toBeUndefined();
    expect(matchNamingRule(rules, "example.com.evil.test")).toBeUndefined();
    expect(matchNamingRule(rules, "")).toBeUndefined();
  });

  it("等长冲突取先出现者", () => {
    expect(
      matchNamingRule(
        normalizeNamingRules([
          { hostname: "a.test", source: "url" },
          { hostname: "a.test", source: "video-title" },
        ]),
        "a.test"
      )?.source
    ).toBe("url");
  });
});

describe("normalizeDownloadFolder", () => {
  it("接受相对子目录并修剪", () => {
    expect(normalizeDownloadFolder(" Shows ")).toBe("Shows");
    expect(normalizeDownloadFolder("Shows/2026")).toBe("Shows/2026");
    expect(normalizeDownloadFolder("Shows\\2026")).toBe("Shows/2026");
    expect(normalizeDownloadFolder("a//b")).toBe("a/b");
  });

  it.each([
    "",
    "   ",
    "/abs",
    "\\abs",
    "C:/abs",
    "C:\\abs",
    "..",
    "a/../b",
    "a/./b",
    "bad:name",
    "bad?name",
    "bad*name",
    null,
    42,
  ])("拒绝非法目录：%s", (value) => {
    expect(normalizeDownloadFolder(value)).toBeNull();
  });
});

describe("applyNamingTemplate", () => {
  it("已知变量替换，缺失按空串，未知占位符保持原样", () => {
    expect(
      applyNamingTemplate("{title}-{quality}-{unknown}", {
        title: "Ep",
        quality: undefined,
      })
    ).toBe("Ep--{unknown}");
  });
});

describe("resolveNaming", () => {
  const rules = [
    { hostname: "example.com", source: "video-title" as const },
    { hostname: "a.example.com", source: "template" as const, template: "{title}-{quality}-{index}-{date}", folder: "Shows" },
  ];

  it("未命中规则时沿用 suggestedFilenameStem 的优先级", () => {
    expect(
      resolveNaming({
        rules,
        url: "https://other.test/movie.m3u8",
        videoTitle: "Video Title",
        pageTitle: "Page - YouTube",
      }).stem
    ).toBe("Video Title");

    expect(
      resolveNaming({
        rules,
        url: "https://other.test/movie.m3u8",
        pageTitle: "Page - YouTube",
      }).stem
    ).toBe("Page");

    expect(
      resolveNaming({ rules, url: "https://other.test/movie.m3u8" }).stem
    ).toBe("movie");
  });

  it("命中最长规则并按 source 解析", () => {
    expect(
      resolveNaming({
        rules,
        url: "https://x.a.example.com/watch",
        videoTitle: "Ep 1",
        quality: "720p",
        index: 3,
        now: NOW,
      })
    ).toEqual({ stem: `Ep 1-720p-3-${TODAY}`, folder: "Shows" });
  });

  it("video-title / page-title / url 三种来源", () => {
    expect(
      resolveNaming({
        rules,
        url: "https://example.com/watch",
        videoTitle: "  My: Video  ",
      }).stem
    ).toBe("My_ Video");

    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "page-title" }],
        url: "https://example.com/watch",
        pageTitle: "Show - YouTube",
      }).stem
    ).toBe("Show");

    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "url" }],
        url: "https://example.com/path/My%20Clip.mp4?quality=1",
      }).stem
    ).toBe("My Clip");
  });

  it("空结果回落 video，非法字符替换并保留 180 字节上限", () => {
    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "template", template: "{title}{quality}" }],
        url: "https://example.com/watch",
      }).stem
    ).toBe("video");

    expect(
      resolveNaming({
        rules,
        url: "https://example.com/watch",
        videoTitle: "a".repeat(200),
      }).stem
    ).toHaveLength(180);

    expect(
      resolveNaming({
        rules,
        url: "https://example.com/watch",
        videoTitle: "CON",
      }).stem
    ).toBe("_CON");
  });

  it("目录优先规则 folder，其次 downloadFolder，最后默认值", () => {
    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "url", folder: "RuleDir" }],
        downloadFolder: "SettingDir",
        url: "https://example.com/a.mp4",
      }).folder
    ).toBe("RuleDir");

    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "url", folder: ".." }],
        downloadFolder: " SettingDir ",
        url: "https://example.com/a.mp4",
      }).folder
    ).toBe("SettingDir");

    expect(
      resolveNaming({
        rules,
        downloadFolder: "/abs",
        url: "https://example.com/a.mp4",
      }).folder
    ).toBe(DEFAULT_DOWNLOAD_FOLDER);
  });

  it("非法规则被忽略，回落默认命名链", () => {
    expect(
      resolveNaming({
        rules: [
          { hostname: "", source: "video-title" },
          { hostname: "example.com", source: "unknown" },
        ],
        url: "https://example.com/path/clip.webm",
      }).stem
    ).toBe("clip");
  });
});

describe("resolveDownloadFolder（CORE-4）", () => {
  it("规则 folder > downloadFolder > 默认目录", () => {
    expect(
      resolveDownloadFolder({
        rules: [{ hostname: "example.com", source: "url", folder: "RuleDir" }],
        downloadFolder: "SettingDir",
        url: "https://www.example.com/a.mp4",
      })
    ).toBe("RuleDir");

    expect(
      resolveDownloadFolder({
        rules: [{ hostname: "example.com", source: "url", folder: ".." }],
        downloadFolder: " SettingDir ",
        url: "https://www.example.com/a.mp4",
      })
    ).toBe("SettingDir");

    expect(
      resolveDownloadFolder({
        rules: [],
        downloadFolder: "/abs",
        url: "https://www.example.com/a.mp4",
      })
    ).toBe(DEFAULT_DOWNLOAD_FOLDER);
  });

  it("只解析目录，不需要文件名来源字段", () => {
    expect(
      resolveDownloadFolder({
        rules: [{ hostname: "example.com", source: "template", folder: "T" }],
        url: "https://example.com/a.mp4",
      })
    ).toBe("T");
  });

  it("非法 hostname / url 回落 downloadFolder", () => {
    expect(
      resolveDownloadFolder({
        rules: [{ hostname: "example.com", source: "url", folder: "RuleDir" }],
        downloadFolder: "SettingDir",
        url: "not-a-url",
      })
    ).toBe("SettingDir");
  });
});
