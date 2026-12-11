import {
  evaluateLicense,
  generateLicenseKey,
  normalizeKey,
  parseIssueBody,
  parseKeyBody,
  parseRenewBody,
  type LicenseRow,
  type LicenseTier,
} from "./core";

export interface Env {
  DB: D1Database;
  ADMIN_TOKEN: string;
}

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
};

const SELECT_COLUMNS = "key, tier, expires_at, revoked, note, created_at, activated_at, last_seen_at";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

/** 常量时间比较：先比长度，再对 TextEncoder 字节比较（Workers 用 subtle.timingSafeEqual）。 */
function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(aBytes, bBytes);
  }
  // Node 测试环境无 subtle.timingSafeEqual，退回逐字节异或的常量时间比较。
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) diff |= aBytes[i] ^ bBytes[i];
  return diff === 0;
}

function isAuthorized(request: Request, env: Env): boolean {
  const expected = env.ADMIN_TOKEN;
  // 未配置密钥时一律拒绝，避免 "Bearer undefined" 命中未定义变量。
  if (typeof expected !== "string" || expected.length === 0) return false;
  const header = request.headers.get("Authorization") ?? "";
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  return constantTimeEqual(header.slice(prefix.length), expected);
}

async function readJsonBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; error: string }> {
  try {
    return { ok: true, body: await request.json() };
  } catch {
    return { ok: false, error: "请求体不是合法 JSON。" };
  }
}

function selectByKey(env: Env, key: string): Promise<LicenseRow | null> {
  return env.DB.prepare(`SELECT ${SELECT_COLUMNS} FROM licenses WHERE key = ?`).bind(key).first<LicenseRow>();
}

async function handleLicense(request: Request, env: Env): Promise<Response> {
  const raw = await readJsonBody(request);
  if (!raw.ok) return json({ ok: false, error: raw.error }, 400);
  const parsed = parseKeyBody(raw.body);
  if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
  const key = normalizeKey(parsed.value.key);
  const row = await selectByKey(env, key);
  const now = Date.now();
  const result = evaluateLicense(row, now);
  if (result.ok) {
    await env.DB.prepare(
      "UPDATE licenses SET last_seen_at = ?, activated_at = COALESCE(activated_at, ?) WHERE key = ?",
    )
      .bind(now, now, key)
      .run();
  }
  return json(result);
}

async function handleIssue(request: Request, env: Env): Promise<Response> {
  const raw = await readJsonBody(request);
  if (!raw.ok) return json({ ok: false, error: raw.error }, 400);
  const parsed = parseIssueBody(raw.body);
  if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
  const { tier, days, note, count } = parsed.value;
  const now = Date.now();
  const expiresAt = days === null ? null : now + days * 86400000;
  const keys: { key: string; tier: LicenseTier; expiresAt: number | null }[] = [];
  for (let i = 0; i < count; i++) {
    const key = generateLicenseKey();
    await env.DB.prepare(
      "INSERT INTO licenses (key, tier, expires_at, revoked, note, created_at, activated_at, last_seen_at) VALUES (?, ?, ?, 0, ?, ?, NULL, NULL)",
    )
      .bind(key, tier, expiresAt, note, now)
      .run();
    keys.push({ key, tier, expiresAt });
  }
  return json({ ok: true, keys });
}

async function handleRevoke(request: Request, env: Env): Promise<Response> {
  const raw = await readJsonBody(request);
  if (!raw.ok) return json({ ok: false, error: raw.error }, 400);
  const parsed = parseKeyBody(raw.body);
  if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
  const key = normalizeKey(parsed.value.key);
  const row = await selectByKey(env, key);
  if (!row) return json({ ok: false, error: "许可证密钥不存在。", code: "LICENSE_NOT_FOUND" }, 404);
  await env.DB.prepare("UPDATE licenses SET revoked = 1 WHERE key = ?").bind(key).run();
  return json({ ok: true });
}

async function handleRenew(request: Request, env: Env): Promise<Response> {
  const raw = await readJsonBody(request);
  if (!raw.ok) return json({ ok: false, error: raw.error }, 400);
  const parsed = parseRenewBody(raw.body);
  if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
  const key = normalizeKey(parsed.value.key);
  const row = await selectByKey(env, key);
  if (!row) return json({ ok: false, error: "许可证密钥不存在。", code: "LICENSE_NOT_FOUND" }, 404);
  const expiresAt = parsed.value.days === null ? null : Date.now() + parsed.value.days * 86400000;
  await env.DB.prepare("UPDATE licenses SET expires_at = ? WHERE key = ?").bind(expiresAt, key).run();
  return json({ ok: true, tier: row.tier, expiresAt });
}

async function handleList(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT ${SELECT_COLUMNS} FROM licenses ORDER BY created_at DESC LIMIT 500`,
  ).all<LicenseRow>();
  return json({ ok: true, licenses: results });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type,Authorization",
        },
      });
    }
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && (pathname === "/v1/activate" || pathname === "/v1/verify")) {
      return handleLicense(request, env);
    }
    if (pathname.startsWith("/v1/admin/")) {
      if (!isAuthorized(request, env)) return json({ ok: false, error: "未授权。" }, 401);
      if (request.method === "POST" && pathname === "/v1/admin/issue") return handleIssue(request, env);
      if (request.method === "POST" && pathname === "/v1/admin/revoke") return handleRevoke(request, env);
      if (request.method === "POST" && pathname === "/v1/admin/renew") return handleRenew(request, env);
      if (request.method === "GET" && pathname === "/v1/admin/list") return handleList(env);
    }
    return json({ ok: false, error: "未知接口。" }, 404);
  },
};