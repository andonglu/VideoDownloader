import { describe, expect, it } from "vitest";
import {
  hostnameOf,
  isBlacklistedMedia,
  normalizeBlacklist,
  normalizeMediaListView,
} from "./mediaListPrefs";

describe("normalizeMediaListView", () => {
  it("缺省全部为 false", () => {
    expect(normalizeMediaListView(undefined)).toEqual({ hidePreviews: false, hideDownloaded: false });
    expect(normalizeMediaListView(null)).toEqual({ hidePreviews: false, hideDownloaded: false });
  });

  it("仅接受布尔真值", () => {
    expect(normalizeMediaListView({ hidePreviews: true, hideDownloaded: 1 })).toEqual({
      hidePreviews: true,
      hideDownloaded: false,
    });
  });
});

describe("normalizeBlacklist", () => {
  it("只保留小写 hostname 并去重", () => {
    expect(normalizeBlacklist([" Ads.Example.COM ", "ads.example.com", "", 3, null]))
      .toEqual(["ads.example.com"]);
  });

  it("非数组输入返回空表", () => {
    expect(normalizeBlacklist("evil.com")).toEqual([]);
  });
});

describe("isBlacklistedMedia", () => {
  it("按 hostname 精确与子域匹配", () => {
    const list = ["ads.example.com"];
    expect(isBlacklistedMedia("https://ads.example.com/v.mp4", list)).toBe(true);
    expect(isBlacklistedMedia("https://cdn.ads.example.com/v.mp4", list)).toBe(true);
    expect(isBlacklistedMedia("https://badads.example.com/v.mp4", list)).toBe(false);
    expect(isBlacklistedMedia("not a url", list)).toBe(false);
    expect(isBlacklistedMedia("https://ads.example.com/v.mp4", [])).toBe(false);
  });

  it("hostnameOf 解析失败返回空串", () => {
    expect(hostnameOf("not a url")).toBe("");
  });
});
