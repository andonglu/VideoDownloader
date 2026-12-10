/** 会员分级：free 免费 / member 会员 / premium 高级会员。 */
export type LicenseTier = "free" | "member" | "premium";

/** 付费档（存储里不会出现 free）。 */
export type PaidLicenseTier = Exclude<LicenseTier, "free">;

/** 本地持久化的许可证状态；无记录即 free。 */
export interface LicenseState {
  key: string;
  tier: PaidLicenseTier;
  /** epoch ms；null 表示永久 */
  expiresAt: number | null;
  /** 最后一次成功联网复核的本地时间（epoch ms） */
  lastVerifiedAt: number;
}

/** 门控拒绝回包；error 为可直接展示的中文文案。 */
export interface LicenseGateError {
  ok: false;
  error: string;
  code: "LICENSE_REQUIRED";
  requiredTier: PaidLicenseTier;
}

/** 服务端 activate / verify 成功回包。 */
export interface LicenseVerifySuccess {
  ok: true;
  tier: PaidLicenseTier;
  expiresAt: number | null;
  serverTime: number;
}