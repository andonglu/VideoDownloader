/**
 * 会员许可证的纯逻辑：状态归一化、有效等级判定（到期 / 离线宽限）、
 * 档位能力常量与门控文案。不触碰 chrome API / 网络，便于单测。
 */
import type {
  LicenseGateError,
  LicenseState,
  LicenseTier,
  LicenseVerifySuccess,
  PaidLicenseTier,
} from "../types/license";
import { TS_EXPORT_DEFAULT_MIB, TS_EXPORT_MAX_MIB } from "./tsTransmux";
import { t } from "./uiI18n";

export const LICENSE_STORAGE_KEY = "licenseState";

/** 距上次成功复核超过该时长即触发懒复核。 */
export const LICENSE_REVERIFY_TTL_MS = 24 * 60 * 60 * 1000;

/** 距上次成功复核超过该时长（离线宽限）即降为 free；复核成功即恢复。 */
export const LICENSE_OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export const TIER_VOD_CONCURRENCY: Record<LicenseTier, number> = {
  free: 1,
  member: 2,
  premium: 3,
};

/** 用户未设置 `vodConcurrency` 时的期望并发（C-C 缺省 2）。 */
export const DEFAULT_VOD_CONCURRENCY = 2;

export const VOD_CONCURRENCY_STORAGE_KEY = "vodConcurrency";

/** 读取用户期望并发并夹紧到 `[1, 档位上限]`；非法值按缺省 2 处理。 */
export function clampVodConcurrency(value: unknown, tier: LicenseTier): number {
  const cap = TIER_VOD_CONCURRENCY[tier] ?? TIER_VOD_CONCURRENCY.free;
  const desired =
    typeof value === "number" && Number.isFinite(value)
      ? Math.floor(value)
      : DEFAULT_VOD_CONCURRENCY;
  return Math.min(Math.max(desired, 1), cap);
}

/** 无清单音视频合并的输出体积上限（字节）：免费 512 MiB、会员 2 GiB、高级 4 GiB。 */
export const TRACK_MERGE_LIMITS: Record<LicenseTier, number> = {
  free: 512 * 1024 * 1024,
  member: 2 * 1024 * 1024 * 1024,
  premium: 4 * 1024 * 1024 * 1024,
};

export function trackMergeLimitBytes(tier: LicenseTier): number {
  return TRACK_MERGE_LIMITS[tier] ?? TRACK_MERGE_LIMITS.free;
}

/** 部署后回填正式 workers.dev 域名；开发用 VITE_LICENSE_API_BASE 覆盖。 */
export const DEFAULT_LICENSE_API_BASE = "https://vd-license.streamsnag.workers.dev";

export function licenseApiBase(): string {
  const override = import.meta.env.VITE_LICENSE_API_BASE;
  return (typeof override === "string" && override.trim() ? override.trim() : DEFAULT_LICENSE_API_BASE)
    .replace(/\/+$/, "");
}

function isPaidTier(value: unknown): value is PaidLicenseTier {
  return value === "member" || value === "premium";
}

/** 脏输入一律归 null（视为未激活）。 */
export function normalizeLicenseState(value: unknown): LicenseState | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<LicenseState>;
  if (typeof raw.key !== "string") return null;
  const key = raw.key.trim();
  if (!key || key.length > 200) return null;
  if (!isPaidTier(raw.tier)) return null;
  if (
    typeof raw.lastVerifiedAt !== "number" ||
    !Number.isFinite(raw.lastVerifiedAt) ||
    raw.lastVerifiedAt < 0
  ) {
    return null;
  }
  let expiresAt: number | null = null;
  if (raw.expiresAt !== null && raw.expiresAt !== undefined) {
    if (
      typeof raw.expiresAt !== "number" ||
      !Number.isFinite(raw.expiresAt) ||
      raw.expiresAt <= 0
    ) {
      return null;
    }
    expiresAt = raw.expiresAt;
  }
  return { key, tier: raw.tier, expiresAt, lastVerifiedAt: raw.lastVerifiedAt };
}

/** 解析服务端 activate / verify 成功回包；非法回包归 null。 */
export function parseLicenseVerifySuccess(value: unknown): Omit<LicenseVerifySuccess, "ok"> | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.ok !== true || !isPaidTier(raw.tier)) return null;
  if (typeof raw.serverTime !== "number" || !Number.isFinite(raw.serverTime)) return null;
  let expiresAt: number | null = null;
  if (raw.expiresAt !== null && raw.expiresAt !== undefined) {
    if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt) || raw.expiresAt <= 0) {
      return null;
    }
    expiresAt = raw.expiresAt;
  }
  return { tier: raw.tier, expiresAt, serverTime: raw.serverTime };
}

/**
 * 当前生效等级：无状态 free；到期即 free（离线也生效）；
 * 超过离线宽限未复核降 free（状态保留，复核成功即恢复）。
 */
export function effectiveTier(state: LicenseState | null, now: number): LicenseTier {
  if (!state) return "free";
  if (state.expiresAt !== null && now >= state.expiresAt) return "free";
  if (now - state.lastVerifiedAt > LICENSE_OFFLINE_GRACE_MS) return "free";
  return state.tier;
}

const TIER_RANK: Record<LicenseTier, number> = { free: 0, member: 1, premium: 2 };

export function meetsTier(actual: LicenseTier, required: LicenseTier): boolean {
  return TIER_RANK[actual] >= TIER_RANK[required];
}

/** TS→MP4 转封装预算上限（MiB）；free 防御性回默认值。 */
export function tierBudgetCeiling(tier: LicenseTier): { segment: number; input: number; output: number } {
  return tier === "premium" ? { ...TS_EXPORT_MAX_MIB } : { ...TS_EXPORT_DEFAULT_MIB };
}

export function tierLabel(tier: LicenseTier): string {
  if (tier === "premium") return t("高级会员");
  if (tier === "member") return t("会员");
  return t("免费版");
}

/** 统一的门控拒绝回包（error 为完整中文文案）。 */
export function licenseGateError(requiredTier: PaidLicenseTier): LicenseGateError {
  return {
    ok: false,
    error: `该功能需要${tierLabel(requiredTier)}，请在弹窗的「会员」面板激活或升级密钥。`,
    code: "LICENSE_REQUIRED",
    requiredTier,
  };
}