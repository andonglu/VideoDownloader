import { describe, expect, it } from "vitest";
import {
  DEFAULT_VOD_CONCURRENCY,
  LICENSE_OFFLINE_GRACE_MS,
  TIER_VOD_CONCURRENCY,
  clampVodConcurrency,
  effectiveTier,
  licenseApiBase,
  licenseGateError,
  meetsTier,
  normalizeLicenseState,
  parseLicenseVerifySuccess,
  tierBudgetCeiling,
  tierLabel,
  trackMergeLimitBytes,
} from "./license";
import { TS_EXPORT_DEFAULT_MIB, TS_EXPORT_MAX_MIB } from "./tsTransmux";
import type { LicenseState } from "../types/license";

const NOW = 1_800_000_000_000;

function state(overrides: Partial<LicenseState> = {}): LicenseState {
  return {
    key: "VD-AAAA-BBBB-CCCC-DDDD",
    tier: "member",
    expiresAt: null,
    lastVerifiedAt: NOW,
    ...overrides,
  };
}

describe("normalizeLicenseState", () => {
  it("接受合法状态并修剪 key", () => {
    expect(
      normalizeLicenseState({
        key: " VD-AAAA-BBBB-CCCC-DDDD ",
        tier: "premium",
        expiresAt: NOW + 1000,
        lastVerifiedAt: NOW,
      })
    ).toEqual({
      key: "VD-AAAA-BBBB-CCCC-DDDD",
      tier: "premium",
      expiresAt: NOW + 1000,
      lastVerifiedAt: NOW,
    });
  });

  it("expiresAt 缺省视为永久", () => {
    const parsed = normalizeLicenseState({
      key: "k",
      tier: "member",
      lastVerifiedAt: NOW,
    });
    expect(parsed?.expiresAt).toBeNull();
  });

  it.each([
    null,
    undefined,
    "text",
    42,
    {},
    { key: "", tier: "member", lastVerifiedAt: NOW },
    { key: "  ", tier: "member", lastVerifiedAt: NOW },
    { key: "x".repeat(201), tier: "member", lastVerifiedAt: NOW },
    { key: 1, tier: "member", lastVerifiedAt: NOW },
    { key: "k", tier: "free", lastVerifiedAt: NOW },
    { key: "k", tier: "gold", lastVerifiedAt: NOW },
    { key: "k", tier: "member" },
    { key: "k", tier: "member", lastVerifiedAt: "yesterday" },
    { key: "k", tier: "member", lastVerifiedAt: NaN },
    { key: "k", tier: "member", lastVerifiedAt: -1 },
    { key: "k", tier: "member", lastVerifiedAt: NOW, expiresAt: "soon" },
    { key: "k", tier: "member", lastVerifiedAt: NOW, expiresAt: 0 },
    { key: "k", tier: "member", lastVerifiedAt: NOW, expiresAt: Infinity },
  ])("脏输入 %j 归 null", (input) => {
    expect(normalizeLicenseState(input)).toBeNull();
  });
});

describe("parseLicenseVerifySuccess", () => {
  it("解析合法回包", () => {
    expect(
      parseLicenseVerifySuccess({ ok: true, tier: "premium", expiresAt: null, serverTime: NOW })
    ).toEqual({ tier: "premium", expiresAt: null, serverTime: NOW });
  });

  it.each([
    null,
    {},
    { ok: false, error: "revoked" },
    { ok: true, tier: "free", serverTime: NOW },
    { ok: true, tier: "member" },
    { ok: true, tier: "member", serverTime: "now" },
    { ok: true, tier: "member", serverTime: NOW, expiresAt: -5 },
  ])("非法回包 %j 归 null", (input) => {
    expect(parseLicenseVerifySuccess(input)).toBeNull();
  });
});

describe("effectiveTier", () => {
  it("无状态即 free", () => {
    expect(effectiveTier(null, NOW)).toBe("free");
  });

  it("永久许可证在宽限内保持档位", () => {
    expect(effectiveTier(state({ tier: "premium" }), NOW)).toBe("premium");
  });

  it("到期即 free（离线也生效）", () => {
    const expired = state({ expiresAt: NOW - 1 });
    expect(effectiveTier(expired, NOW)).toBe("free");
    expect(effectiveTier(state({ expiresAt: NOW }), NOW)).toBe("free");
    expect(effectiveTier(state({ expiresAt: NOW + 1 }), NOW)).toBe("member");
  });

  it("离线宽限边界：恰好 7 天保持档位，超过即 free", () => {
    const edge = state({ lastVerifiedAt: NOW - LICENSE_OFFLINE_GRACE_MS });
    expect(effectiveTier(edge, NOW)).toBe("member");
    const over = state({ lastVerifiedAt: NOW - LICENSE_OFFLINE_GRACE_MS - 1 });
    expect(effectiveTier(over, NOW)).toBe("free");
  });
});

describe("meetsTier", () => {
  it.each([
    ["free", "free", true],
    ["free", "member", false],
    ["free", "premium", false],
    ["member", "member", true],
    ["member", "premium", false],
    ["premium", "member", true],
    ["premium", "premium", true],
  ] as const)("%s 对 %s → %s", (actual, required, expected) => {
    expect(meetsTier(actual, required)).toBe(expected);
  });
});

describe("tierBudgetCeiling", () => {
  it("member/free 封顶默认预算，premium 封顶最大预算", () => {
    expect(tierBudgetCeiling("member")).toEqual({ ...TS_EXPORT_DEFAULT_MIB });
    expect(tierBudgetCeiling("free")).toEqual({ ...TS_EXPORT_DEFAULT_MIB });
    expect(tierBudgetCeiling("premium")).toEqual({ ...TS_EXPORT_MAX_MIB });
  });
});

describe("trackMergeLimitBytes", () => {
  it("按档位给出合并体积上限", () => {
    expect(trackMergeLimitBytes("free")).toBe(512 * 1024 * 1024);
    expect(trackMergeLimitBytes("member")).toBe(2 * 1024 * 1024 * 1024);
    expect(trackMergeLimitBytes("premium")).toBe(4 * 1024 * 1024 * 1024);
  });
});

describe("clampVodConcurrency", () => {
  it("用户值夹紧到 [1, 档位上限]", () => {
    expect(clampVodConcurrency(3, "free")).toBe(1);
    expect(clampVodConcurrency(3, "member")).toBe(2);
    expect(clampVodConcurrency(3, "premium")).toBe(TIER_VOD_CONCURRENCY.premium);
    expect(clampVodConcurrency(0, "premium")).toBe(1);
    expect(clampVodConcurrency(-5, "member")).toBe(1);
    expect(clampVodConcurrency(1, "premium")).toBe(1);
  });

  it("缺省 / 非法值按 C-C 的 2，再夹紧到档位上限", () => {
    expect(DEFAULT_VOD_CONCURRENCY).toBe(2);
    expect(clampVodConcurrency(undefined, "free")).toBe(1);
    expect(clampVodConcurrency(undefined, "member")).toBe(2);
    expect(clampVodConcurrency(undefined, "premium")).toBe(2);
    expect(clampVodConcurrency(Number.NaN, "member")).toBe(2);
    expect(clampVodConcurrency("3", "premium")).toBe(2);
    expect(clampVodConcurrency(2.9, "premium")).toBe(2);
  });
});

describe("文案与 API base", () => {
  it("档位中文文案", () => {
    expect(tierLabel("free")).toBe("免费版");
    expect(tierLabel("member")).toBe("会员");
    expect(tierLabel("premium")).toBe("高级会员");
  });

  it("门控拒绝回包携带档位与中文文案", () => {
    const gate = licenseGateError("member");
    expect(gate.ok).toBe(false);
    expect(gate.code).toBe("LICENSE_REQUIRED");
    expect(gate.requiredTier).toBe("member");
    expect(gate.error).toContain("会员");
  });

  it("API base 去除尾部斜杠", () => {
    expect(licenseApiBase().endsWith("/")).toBe(false);
    expect(licenseApiBase().startsWith("https://")).toBe(true);
  });
});