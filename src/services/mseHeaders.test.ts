import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => {
  const rules = new Map<number, unknown>();
  const calls: { addRules?: { id: number }[]; removeRuleIds?: number[] }[] = [];
  let failNext = false;
  const updateSessionRules = vi.fn(async (update: { addRules?: { id: number }[]; removeRuleIds?: number[] }) => {
    if (failNext) {
      failNext = false;
      throw new Error("quota");
    }
    calls.push(update);
    for (const rule of update.addRules ?? []) rules.set(rule.id, rule);
    for (const id of update.removeRuleIds ?? []) rules.delete(id);
  });
  const chromeMock = {
    runtime: { id: "ext-id" },
    declarativeNetRequest: { updateSessionRules },
  };
  (globalThis as unknown as { chrome: unknown }).chrome = chromeMock;
  return {
    chromeMock,
    rules,
    calls,
    updateSessionRules,
    failNext: () => {
      failNext = true;
    },
  };
});

import { acquireMseHeaderRules, mseRuleId, resetMseHeaderRulesForTests } from "./mseHeaders";

const CDN = { hostname: "cdn.example.com", origin: "https://www.example.com" };
const KEY = "https://www.example.com|cdn.example.com";

describe("MSE 补头规则", () => {
  beforeEach(() => {
    resetMseHeaderRulesForTests();
    env.rules.clear();
    env.calls.length = 0;
    env.updateSessionRules.mockClear();
  });

  it("规则形态：限定目标主机、扩展发起与 xmlhttprequest，补 Referer/Origin", async () => {
    const release = await acquireMseHeaderRules([CDN]);
    expect(env.calls).toEqual([{
      addRules: [{
        id: mseRuleId(KEY),
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "Referer", operation: "set", value: "https://www.example.com/" },
            { header: "Origin", operation: "set", value: "https://www.example.com" },
          ],
        },
        condition: {
          requestDomains: ["cdn.example.com"],
          initiatorDomains: ["ext-id"],
          resourceTypes: ["xmlhttprequest"],
        },
      }],
    }]);
    expect(mseRuleId(KEY)).toBeGreaterThan(0);

    await release();
    expect(env.calls.at(-1)).toEqual({ removeRuleIds: [mseRuleId(KEY)] });
    expect(env.rules.size).toBe(0);
  });

  it("引用计数：同键多次 acquire 只安装一次，全部 release 后才移除", async () => {
    const first = await acquireMseHeaderRules([CDN]);
    const second = await acquireMseHeaderRules([CDN]);
    expect(env.calls.filter((call) => call.addRules)).toHaveLength(1);

    await first();
    expect(env.calls.filter((call) => call.removeRuleIds)).toHaveLength(0);
    expect(env.rules.size).toBe(1);

    await second();
    expect(env.calls.at(-1)).toEqual({ removeRuleIds: [mseRuleId(KEY)] });
    expect(env.rules.size).toBe(0);
  });

  it("release 幂等；一次 acquire 多个主机各自成规则并一起移除", async () => {
    const release = await acquireMseHeaderRules([CDN, CDN, { hostname: "audio.example.net", origin: CDN.origin }]);
    expect(env.calls[0].addRules).toHaveLength(2);
    expect(env.rules.size).toBe(2);

    await release();
    await release();
    expect(env.calls.filter((call) => call.removeRuleIds)).toHaveLength(1);
    expect(env.rules.size).toBe(0);
  });

  it("不同 origin 即使同主机也视为不同规则", async () => {
    const releaseA = await acquireMseHeaderRules([CDN]);
    const releaseB = await acquireMseHeaderRules([{ hostname: CDN.hostname, origin: "https://other.example.com" }]);
    expect(env.rules.size).toBe(2);
    await releaseA();
    expect(env.rules.size).toBe(1);
    await releaseB();
    expect(env.rules.size).toBe(0);
  });

  it("API 缺失时返回空操作", async () => {
    const saved = env.chromeMock.declarativeNetRequest;
    delete (env.chromeMock as { declarativeNetRequest?: unknown }).declarativeNetRequest;
    try {
      const release = await acquireMseHeaderRules([CDN]);
      await expect(release()).resolves.toBeUndefined();
      expect(env.updateSessionRules).not.toHaveBeenCalled();
    } finally {
      env.chromeMock.declarativeNetRequest = saved;
    }
  });

  it("安装失败时抛错并回滚计数，下次 acquire 会重新安装", async () => {
    env.failNext();
    await expect(acquireMseHeaderRules([CDN])).rejects.toThrow("quota");

    const release = await acquireMseHeaderRules([CDN]);
    expect(env.calls.filter((call) => call.addRules)).toHaveLength(1);
    expect(env.rules.size).toBe(1);

    await release();
    expect(env.rules.size).toBe(0);
  });
});
