// 许可证纯逻辑：不依赖 D1 / Request，便于在 Node 中单测。

export type LicenseTier = "member" | "premium";

export type LicenseErrorCode = "LICENSE_NOT_FOUND" | "LICENSE_REVOKED" | "LICENSE_EXPIRED";

/** licenses 表的一行（epoch ms；expires_at 为 null 表示永久）。 */
export interface LicenseRow {
  key: string;
  tier: LicenseTier;
  expires_at: number | null;
  revoked: number;
  note: string;
  created_at: number;
  activated_at: number | null;
  last_seen_at: number | null;
}

export type EvaluateResult =
  | { ok: true; tier: LicenseTier; expiresAt: number | null; serverTime: number }
  | { ok: false; error: string; code: LicenseErrorCode; expiresAt?: number };

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** 128bit 随机密钥：VD-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX（大写 hex，4 组各 8 字符）。 */
export function generateLicenseKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `VD-${hex.slice(0, 8)}-${hex.slice(8, 16)}-${hex.slice(16, 24)}-${hex.slice(24, 32)}`;
}

export function normalizeKey(raw: string): string {
  return raw.trim().toUpperCase();
}

/** 判定顺序：不存在 → 吊销 → 到期（now >= expires_at 即到期）。 */
export function evaluateLicense(row: LicenseRow | null, now: number): EvaluateResult {
  if (!row) {
    return { ok: false, error: "许可证密钥不存在。", code: "LICENSE_NOT_FOUND" };
  }
  if (row.revoked !== 0) {
    return { ok: false, error: "许可证已被吊销。", code: "LICENSE_REVOKED" };
  }
  if (row.expires_at !== null && now >= row.expires_at) {
    return { ok: false, error: "许可证已到期。", code: "LICENSE_EXPIRED", expiresAt: row.expires_at };
  }
  return { ok: true, tier: row.tier, expiresAt: row.expires_at, serverTime: now };
}

function asObject(body: unknown): Record<string, unknown> | null {
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

/** activate / verify / revoke 的请求体：{key:string}。 */
export function parseKeyBody(body: unknown): ParseResult<{ key: string }> {
  const obj = asObject(body);
  if (!obj || typeof obj.key !== "string" || obj.key.trim() === "") {
    return { ok: false, error: "缺少有效的 key 字段。" };
  }
  return { ok: true, value: { key: obj.key } };
}

function parseDays(raw: unknown): ParseResult<number | null> {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return { ok: true, value: raw };
  }
  return { ok: false, error: "days 必须为正数或 null。" };
}

export interface IssueRequest {
  tier: LicenseTier;
  days: number | null;
  note: string;
  count: number;
}

/** admin/issue 请求体：{tier, days:number|null, note?, count?}，count 默认 1、上限 100。 */
export function parseIssueBody(body: unknown): ParseResult<IssueRequest> {
  const obj = asObject(body);
  if (!obj) return { ok: false, error: "请求体必须是 JSON 对象。" };
  if (obj.tier !== "member" && obj.tier !== "premium") {
    return { ok: false, error: "tier 必须为 member 或 premium。" };
  }
  if (!("days" in obj)) return { ok: false, error: "缺少 days 字段。" };
  const days = parseDays(obj.days);
  if (!days.ok) return days;
  const count = obj.count === undefined ? 1 : obj.count;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 100) {
    return { ok: false, error: "count 必须为 1-100 的整数。" };
  }
  if (obj.note !== undefined && typeof obj.note !== "string") {
    return { ok: false, error: "note 必须为字符串。" };
  }
  return { ok: true, value: { tier: obj.tier, days: days.value, note: obj.note ?? "", count } };
}

/** admin/renew 请求体：{key, days:number|null}。 */
export function parseRenewBody(body: unknown): ParseResult<{ key: string; days: number | null }> {
  const key = parseKeyBody(body);
  if (!key.ok) return key;
  const obj = asObject(body);
  if (!obj || !("days" in obj)) return { ok: false, error: "缺少 days 字段。" };
  const days = parseDays(obj.days);
  if (!days.ok) return days;
  return { ok: true, value: { key: key.value.key, days: days.value } };
}