import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildRefererSessionRule,
  ensureMediaRefererRule,
  ensureMediaRefererRules,
  pageOriginFromUrl,
  ruleIdForHost,
} from "./mediaReferer";

describe("mediaReferer", () => {
  it("为同一主机生成稳定的会话规则 ID", () => {
    const first = ruleIdForHost("c.surrit.com");
    const second = ruleIdForHost("c.surrit.com");
    expect(first).toBe(second);
    expect(first).toBeGreaterThanOrEqual(71001);
    expect(first).toBeLessThan(71901);
    expect(ruleIdForHost("cdn.example.com")).not.toBe(first);
  });

  it("只接受 http(s) 页面来源", () => {
    expect(pageOriginFromUrl("https://missav.ws/play/abc")).toBe("https://missav.ws");
    expect(pageOriginFromUrl("http://127.0.0.1:8765/")).toBe("http://127.0.0.1:8765");
    expect(pageOriginFromUrl("chrome://extensions")).toBeNull();
    expect(pageOriginFromUrl("not a url")).toBeNull();
  });

  it("按媒体主机和页面来源生成 Referer 规则", () => {
    const rule = buildRefererSessionRule(
      "https://c.surrit.com/abc/720p/video.m3u8",
      "https://missav.ws/dm12/watch"
    );

    expect(rule).not.toBeNull();
    expect(rule?.id).toBe(ruleIdForHost("c.surrit.com"));
    expect(rule?.action).toMatchObject({
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Referer", operation: "set", value: "https://missav.ws/" },
        { header: "Origin", operation: "set", value: "https://missav.ws" },
      ],
    });
    expect(rule?.condition).toMatchObject({
      requestDomains: ["c.surrit.com"],
      resourceTypes: ["xmlhttprequest", "other", "media"],
    });
  });

  it("媒体地址或页面地址无效时不生成规则", () => {
    expect(buildRefererSessionRule("blob:https://x/1", "https://missav.ws/")).toBeNull();
    expect(buildRefererSessionRule("https://c.surrit.com/a.m3u8", "chrome://extensions")).toBeNull();
  });
});

describe("ensureMediaRefererRule", () => {
  const updateSessionRules = vi.fn(async () => {});

  beforeEach(() => {
    updateSessionRules.mockClear();
    vi.stubGlobal("chrome", {
      declarativeNetRequest: { updateSessionRules },
    });
  });

  it("没有页面地址或 API 时直接跳过", async () => {
    await ensureMediaRefererRule("https://c.surrit.com/a.m3u8", undefined);
    expect(updateSessionRules).not.toHaveBeenCalled();

    vi.stubGlobal("chrome", {});
    await ensureMediaRefererRule("https://c.surrit.com/a.m3u8", "https://missav.ws/");
    expect(updateSessionRules).not.toHaveBeenCalled();
  });

  it("写入可替换的会话规则", async () => {
    await ensureMediaRefererRule(
      "https://c.surrit.com/a.m3u8",
      "https://missav.ws/watch"
    );

    const rule = buildRefererSessionRule(
      "https://c.surrit.com/a.m3u8",
      "https://missav.ws/watch"
    );

    expect(updateSessionRules).toHaveBeenCalledWith({
      removeRuleIds: [rule!.id],
      addRules: [rule],
    });
  });

  it("多主机一次写入并按主机去重", async () => {
    await ensureMediaRefererRules(
      [
        "https://c.surrit.com/a.m3u8",
        "https://c.surrit.com/seg.ts",
        "https://cdn.example.com/key.bin",
      ],
      "https://missav.ws/watch"
    );

    expect(updateSessionRules).toHaveBeenCalledTimes(1);
    const calls = updateSessionRules.mock.calls as unknown as Array<[
      {
        addRules: Array<{ condition: { requestDomains: string[] } }>;
        removeRuleIds: number[];
      }
    ]>;
    const arg = calls[0][0];
    expect(arg.addRules).toHaveLength(2);
    expect(arg.removeRuleIds).toHaveLength(2);
    expect(
      new Set(arg.addRules.map((rule) => rule.condition.requestDomains[0]))
    ).toEqual(new Set(["c.surrit.com", "cdn.example.com"]));
  });
});
