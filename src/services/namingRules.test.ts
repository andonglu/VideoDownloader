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
  resolveNamingDetails,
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
        mediaUrl: "https://other.test/movie.m3u8",
        meta: { videoTitle: "Video Title", pageTitle: "Page - YouTube" },
      }).stem
    ).toBe("Video Title");

    expect(
      resolveNaming({
        rules,
        mediaUrl: "https://other.test/movie.m3u8",
        meta: { pageTitle: "Page - YouTube" },
      }).stem
    ).toBe("Page");

    expect(
      resolveNaming({ rules, mediaUrl: "https://other.test/movie.m3u8" }).stem
    ).toBe("movie");
  });

  it("命中最长规则并按 source 解析", () => {
    expect(
      resolveNaming({
        rules,
        mediaUrl: "https://x.a.example.com/watch",
        meta: { videoTitle: "Ep 1", quality: "720p", index: 3, now: NOW },
      })
    ).toEqual({ stem: `Ep 1-720p-3-${TODAY}`, folder: "Shows" });
  });

  it("video-title / page-title / url 三种来源", () => {
    expect(
      resolveNaming({
        rules,
        mediaUrl: "https://example.com/watch",
        meta: { videoTitle: "  My: Video  " },
      }).stem
    ).toBe("My_ Video");

    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "page-title" }],
        mediaUrl: "https://example.com/watch",
        meta: { pageTitle: "Show - YouTube" },
      }).stem
    ).toBe("Show");

    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "url" }],
        mediaUrl: "https://example.com/path/My%20Clip.mp4?quality=1",
      }).stem
    ).toBe("My Clip");
  });

  it("空结果回落 video，非法字符替换并保留 180 字节上限", () => {
    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "template", template: "{title}{quality}" }],
        mediaUrl: "https://example.com/watch",
      }).stem
    ).toBe("video");

    expect(
      resolveNaming({
        rules,
        mediaUrl: "https://example.com/watch",
        meta: { videoTitle: "a".repeat(200) },
      }).stem
    ).toHaveLength(180);

    expect(
      resolveNaming({
        rules,
        mediaUrl: "https://example.com/watch",
        meta: { videoTitle: "CON" },
      }).stem
    ).toBe("_CON");
  });

  it("目录优先规则 folder，其次 downloadFolder，最后默认值", () => {
    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "url", folder: "RuleDir" }],
        mediaUrl: "https://example.com/a.mp4",
        meta: { downloadFolder: "SettingDir" },
      }).folder
    ).toBe("RuleDir");

    expect(
      resolveNaming({
        rules: [{ hostname: "example.com", source: "url", folder: ".." }],
        mediaUrl: "https://example.com/a.mp4",
        meta: { downloadFolder: " SettingDir " },
      }).folder
    ).toBe("SettingDir");

    expect(
      resolveNaming({
        rules,
        mediaUrl: "https://example.com/a.mp4",
        meta: { downloadFolder: "/abs" },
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
        mediaUrl: "https://example.com/path/clip.webm",
      }).stem
    ).toBe("clip");
  });
});

describe("两轮 hostname 匹配（C-D 定稿）", () => {
  const page = "https://www.youtube.com/watch?v=1";
  const media = "https://rr1---sn-xx.googlevideo.com/videoplayback.m3u8";

  it("页面规则压过 CDN 规则，不跨轮比较长度", () => {
    const both = resolveNaming({
      rules: [
        { hostname: "googlevideo.com", source: "video-title" },
        { hostname: "youtube.com", source: "page-title" },
      ],
      pageUrl: page,
      mediaUrl: media,
      meta: { videoTitle: "视频标题", pageTitle: "页面标题 - YouTube" },
    });

    expect(both).toEqual({ stem: "页面标题", folder: DEFAULT_DOWNLOAD_FOLDER });
  });

  it("页面规则未命中时才用媒体域名规则", () => {
    expect(
      resolveNaming({
        rules: [{ hostname: "googlevideo.com", source: "video-title" }],
        pageUrl: page,
        mediaUrl: media,
        meta: { videoTitle: "CDN 标题" },
      }).stem
    ).toBe("CDN 标题");
  });

  it("同轮取最长 hostname", () => {
    expect(
      resolveNaming({
        rules: [
          { hostname: "youtube.com", source: "page-title" },
          { hostname: "www.youtube.com", source: "video-title" },
        ],
        pageUrl: page,
        mediaUrl: media,
        meta: { videoTitle: "最长命中", pageTitle: "较短命中" },
      }).stem
    ).toBe("最长命中");
  });

  it("pageUrl 缺失或非 http(s) 时跳过第一轮", () => {
    const rules = [
      { hostname: "youtube.com", source: "page-title" },
      { hostname: "googlevideo.com", source: "video-title" },
    ];

    for (const pageUrl of [undefined, "", "about:blank", "chrome://extensions", "not-a-url"]) {
      expect(
        resolveNaming({
          rules,
          pageUrl,
          mediaUrl: media,
          meta: { videoTitle: "媒体标题", pageTitle: "页面标题" },
        }).stem
      ).toBe("媒体标题");
    }
  });

  it("模板 {site} 取 pageHost，页面不可用时取 mediaHost", () => {
    const pageTemplate = [{ hostname: "youtube.com", source: "template" as const, template: "{site}" }];
    const mediaTemplate = [{ hostname: "googlevideo.com", source: "template" as const, template: "{site}" }];

    expect(
      resolveNaming({ rules: pageTemplate, pageUrl: page, mediaUrl: media }).stem
    ).toBe("www.youtube.com");

    expect(
      resolveNaming({ rules: mediaTemplate, mediaUrl: media }).stem
    ).toBe("rr1---sn-xx.googlevideo.com");
  });

  it("同轮规则数字与顺序不影响命中（取最长而非首个）", () => {
    expect(
      resolveNaming({
        rules: [
          { hostname: "www.youtube.com", source: "video-title" },
          { hostname: "youtube.com", source: "page-title" },
          { hostname: "m.youtube.com", source: "url" },
        ],
        pageUrl: "https://m.youtube.com/watch?v=1",
        mediaUrl: media,
        meta: { videoTitle: "视频", pageTitle: "页面" },
      }).stem
    ).toBe("videoplayback");
  });
});

describe("resolveDownloadFolder（CORE-4）", () => {
  it("规则 folder > downloadFolder > 默认目录", () => {
    expect(
      resolveDownloadFolder({
        rules: [{ hostname: "example.com", source: "url", folder: "RuleDir" }],
        downloadFolder: "SettingDir",
        mediaUrl: "https://www.example.com/a.mp4",
      })
    ).toBe("RuleDir");

    expect(
      resolveDownloadFolder({
        rules: [{ hostname: "example.com", source: "url", folder: ".." }],
        downloadFolder: " SettingDir ",
        mediaUrl: "https://www.example.com/a.mp4",
      })
    ).toBe("SettingDir");

    expect(
      resolveDownloadFolder({
        rules: [],
        downloadFolder: "/abs",
        mediaUrl: "https://www.example.com/a.mp4",
      })
    ).toBe(DEFAULT_DOWNLOAD_FOLDER);
  });

  it("页面域名规则优先于媒体域名规则", () => {
    expect(
      resolveDownloadFolder({
        rules: [
          { hostname: "googlevideo.com", source: "url", folder: "CDN" },
          { hostname: "youtube.com", source: "url", folder: "Site" },
        ],
        pageUrl: "https://www.youtube.com/watch",
        mediaUrl: "https://rr1.googlevideo.com/a.m3u8",
      })
    ).toBe("Site");
  });

  it("页面 URL 非法时回落媒体域名与 downloadFolder", () => {
    expect(
      resolveDownloadFolder({
        rules: [{ hostname: "example.com", source: "url", folder: "RuleDir" }],
        downloadFolder: "SettingDir",
        pageUrl: "chrome://extensions",
        mediaUrl: "not-a-url",
      })
    ).toBe("SettingDir");
  });
});

describe("resolveNamingDetails", () => {
  it("区分规则产出与默认建议名，供 C-B 选择命名来源", () => {
    const input = {
      rules: [rule({ source: "video-title" as const })],
      pageUrl: "https://example.com/watch",
      mediaUrl: "https://cdn.test/clip.m3u8",
      meta: { videoTitle: "规则标题", pageTitle: "媒体标题" },
    };

    expect(resolveNamingDetails(input)).toMatchObject({
      stem: "规则标题",
      ruleStem: "规则标题",
      fallbackStem: "规则标题",
      folder: DEFAULT_DOWNLOAD_FOLDER,
    });

    const noRule = resolveNamingDetails({
      ...input,
      rules: undefined,
      meta: { pageTitle: "媒体标题" },
    });
    expect(noRule.ruleStem).toBe("");
    expect(noRule.stem).toBe(noRule.fallbackStem);
    expect(noRule.folder).toBe(DEFAULT_DOWNLOAD_FOLDER);
  });
});
