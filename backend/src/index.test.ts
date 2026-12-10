import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./index";
import { evaluateLicense, generateLicenseKey, normalizeKey, type LicenseRow } from "./core";

const NOW = 1_760_000_000_000;
const DAY = 86400000;
const KEY = "VD-AAAAAAAA-BBBBBBBB-CCCCCCCC-DDDDDDDD";
const KEY_RE = /^VD-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/;
const ADMIN = "test-admin";

/** 普通 JS 对象伪造 D1：按 SQL 子串识别语句，内部用 Map 存 licenses。 */
function createFakeD1(initial: LicenseRow[] = []) {
  const rows = new Map<string, LicenseRow>();
  for (const row of initial) rows.set(row.key, { ...row });
  const prepare = (sql: string) => {
    const statement = (args: unknown[]) => ({
      first: async (): Promise<LicenseRow | null> => {
        if (sql.includes("SELECT") && sql.includes("WHERE key = ?")) {
          const row = rows.get(String(args[0]));
          return row ? { ...row } : null;
        }
        throw new Error(`unexpected first(): ${sql}`);
      },
      run: async () => {
        if (sql.includes("INSERT INTO licenses")) {
          const [key, tier, expiresAt, note, createdAt] = args as [
            string,
            LicenseRow["tier"],
            number | null,
            string,
            number,
          ];
          rows.set(key, {
            key,
            tier,
            expires_at: expiresAt,
            revoked: 0,
            note,
            created_at: createdAt,
            activated_at: null,
            last_seen_at: null,
          });
        } else if (sql.includes("last_seen_at")) {
          const row = rows.get(String(args[2]))!;
          row.last_seen_at = Number(args[0]);
          row.activated_at = row.activated_at ?? Number(args[1]);
        } else if (sql.includes("revoked = 1")) {
          rows.get(String(args[0]))!.revoked = 1;
        } else if (sql.includes("expires_at = ?")) {
          rows.get(String(args[1]))!.expires_at = args[0] as number | null;
        } else {
          throw new Error(`unexpected run(): ${sql}`);
        }
        return { success: true, meta: { changes: 1 } };
      },
      all: async () => {
        if (sql.includes("ORDER BY created_at DESC")) {
          const results = [...rows.values()]
            .sort((a, b) => b.created_at - a.created_at)
            .slice(0, 500)
            .map((row) => ({ ...row }));
          return { success: true, results };
        }
        throw new Error(`unexpected all(): ${sql}`);
      },
    });
    // 真实 D1 的 statement 本身也有 first/run/all（无 bind 参数时直接调用）。
    return { bind: (...args: unknown[]) => statement(args), ...statement([]) };
  };
  return { rows, prepare };
}

function makeEnv(initial: LicenseRow[] = []) {
  const db = createFakeD1(initial);
  const env: Env = { DB: db as unknown as Env["DB"], ADMIN_TOKEN: ADMIN };
  return { db, env };
}

function makeRow(overrides: Partial<LicenseRow> = {}): LicenseRow {
  return {
    key: KEY,
    tier: "member",
    expires_at: null,
    revoked: 0,
    note: "",
    created_at: NOW - 1000,
    activated_at: null,
    last_seen_at: null,
    ...overrides,
  };
}

interface CallInit {
  method?: string;
  body?: unknown;
  rawBody?: string;
  token?: string;
}

function call(env: Env, path: string, init: CallInit = {}): Promise<Response> {
  const hasBody = init.body !== undefined || init.rawBody !== undefined;
  const headers: Record<string, string> = {};
  if (hasBody) headers["Content-Type"] = "application/json";
  if (init.token !== undefined) headers["Authorization"] = `Bearer ${init.token}`;
  const request = new Request(`https://x${path}`, {
    method: init.method ?? (hasBody ? "POST" : "GET"),
    body: init.rawBody ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
    headers,
  });
  return worker.fetch(request, env);
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("core", () => {
  it("generateLicenseKey 格式正确且不重复", () => {
    const keys = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const key = generateLicenseKey();
      expect(key).toMatch(KEY_RE);
      keys.add(key);
    }
    expect(keys.size).toBe(100);
  });

  it("normalizeKey 去空白并转大写", () => {
    expect(normalizeKey("  vd-aaaaaaaa-bbbbbbbb-cccccccc-dddddddd \n")).toBe(KEY);
  });

  it("evaluateLicense 判定顺序：吊销优先于到期", () => {
    const result = evaluateLicense(makeRow({ revoked: 1, expires_at: NOW - 1 }), NOW);
    expect(result).toMatchObject({ ok: false, code: "LICENSE_REVOKED" });
  });
});

describe("POST /v1/activate 与 /v1/verify", () => {
  it("member 限期密钥激活成功", async () => {
    const { env } = makeEnv([makeRow({ expires_at: NOW + DAY })]);
    const response = await call(env, "/v1/activate", { body: { key: KEY } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await response.json()).toEqual({
      ok: true,
      tier: "member",
      expiresAt: NOW + DAY,
      serverTime: NOW,
    });
  });

  it("premium 永久密钥 verify 成功（expiresAt=null）", async () => {
    const { env } = makeEnv([makeRow({ tier: "premium", expires_at: null })]);
    const response = await call(env, "/v1/verify", { body: { key: KEY } });
    expect(await response.json()).toEqual({ ok: true, tier: "premium", expiresAt: null, serverTime: NOW });
  });

  it("key 先 trim + 大写再查询", async () => {
    const { env } = makeEnv([makeRow()]);
    const response = await call(env, "/v1/activate", {
      body: { key: `  ${KEY.toLowerCase()}  ` },
    });
    expect(await response.json()).toMatchObject({ ok: true, tier: "member" });
  });

  it("不存在 → LICENSE_NOT_FOUND", async () => {
    const { env } = makeEnv();
    const response = await call(env, "/v1/activate", { body: { key: KEY } });
    expect(await response.json()).toEqual({
      ok: false,
      error: "许可证密钥不存在。",
      code: "LICENSE_NOT_FOUND",
    });
  });

  it("已吊销 → LICENSE_REVOKED", async () => {
    const { env } = makeEnv([makeRow({ revoked: 1 })]);
    const response = await call(env, "/v1/verify", { body: { key: KEY } });
    expect(await response.json()).toEqual({ ok: false, error: "许可证已被吊销。", code: "LICENSE_REVOKED" });
  });

  it("已到期 → LICENSE_EXPIRED 且响应带 expiresAt", async () => {
    const { env } = makeEnv([makeRow({ expires_at: NOW - 1 })]);
    const response = await call(env, "/v1/activate", { body: { key: KEY } });
    expect(await response.json()).toEqual({
      ok: false,
      error: "许可证已到期。",
      code: "LICENSE_EXPIRED",
      expiresAt: NOW - 1,
    });
  });

  it("now === expiresAt 即到期", async () => {
    const { env } = makeEnv([makeRow({ expires_at: NOW })]);
    const response = await call(env, "/v1/verify", { body: { key: KEY } });
    expect(await response.json()).toMatchObject({ ok: false, code: "LICENSE_EXPIRED", expiresAt: NOW });
  });

  it("verify 成功更新 last_seen_at，首次成功记 activated_at", async () => {
    const { db, env } = makeEnv([makeRow()]);
    await call(env, "/v1/verify", { body: { key: KEY } });
    const row = db.rows.get(KEY)!;
    expect(row.last_seen_at).toBe(NOW);
    expect(row.activated_at).toBe(NOW);
  });

  it("再次成功保留原 activated_at，仅刷新 last_seen_at", async () => {
    const { db, env } = makeEnv([makeRow({ activated_at: NOW - 5000, last_seen_at: NOW - 5000 })]);
    await call(env, "/v1/verify", { body: { key: KEY } });
    const row = db.rows.get(KEY)!;
    expect(row.activated_at).toBe(NOW - 5000);
    expect(row.last_seen_at).toBe(NOW);
  });

  it("失败不更新 last_seen_at / activated_at", async () => {
    const { db, env } = makeEnv([makeRow({ revoked: 1 })]);
    await call(env, "/v1/activate", { body: { key: KEY } });
    const row = db.rows.get(KEY)!;
    expect(row.last_seen_at).toBeNull();
    expect(row.activated_at).toBeNull();
  });

  it("非法 JSON / 缺 key / key 非字符串 → 400", async () => {
    const { env } = makeEnv();
    const badJson = await call(env, "/v1/activate", { rawBody: "{not json" });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({ ok: false });
    const missing = await call(env, "/v1/verify", { body: {} });
    expect(missing.status).toBe(400);
    const nonString = await call(env, "/v1/verify", { body: { key: 123 } });
    expect(nonString.status).toBe(400);
    const blank = await call(env, "/v1/verify", { body: { key: "   " } });
    expect(blank.status).toBe(400);
  });
});

describe("管理端鉴权", () => {
  it("无 token / 错 token 一律 401", async () => {
    const { env } = makeEnv();
    const paths: [string, CallInit][] = [
      ["/v1/admin/issue", { body: { tier: "member", days: null } }],
      ["/v1/admin/revoke", { body: { key: KEY } }],
      ["/v1/admin/renew", { body: { key: KEY, days: null } }],
      ["/v1/admin/list", {}],
    ];
    for (const [path, init] of paths) {
      const noToken = await call(env, path, init);
      expect(noToken.status).toBe(401);
      expect(await noToken.json()).toEqual({ ok: false, error: "未授权。" });
      // 等长错 token 走常量时间比较分支
      const wrongSameLength = await call(env, path, { ...init, token: "test-admiX" });
      expect(wrongSameLength.status).toBe(401);
      const wrongLength = await call(env, path, { ...init, token: "short" });
      expect(wrongLength.status).toBe(401);
    }
  });
});

describe("POST /v1/admin/issue", () => {
  it("默认 count=1，days=null 发永久密钥", async () => {
    const { db, env } = makeEnv();
    const response = await call(env, "/v1/admin/issue", {
      body: { tier: "member", days: null },
      token: ADMIN,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; keys: { key: string; tier: string; expiresAt: number | null }[] };
    expect(body.ok).toBe(true);
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0].key).toMatch(KEY_RE);
    expect(body.keys[0]).toMatchObject({ tier: "member", expiresAt: null });
    const row = db.rows.get(body.keys[0].key)!;
    expect(row).toMatchObject({ tier: "member", expires_at: null, revoked: 0, note: "", created_at: NOW });
    expect(row.activated_at).toBeNull();
    expect(row.last_seen_at).toBeNull();
  });

  it("批量发证：count=3、days=30、note 落库", async () => {
    const { db, env } = makeEnv();
    const response = await call(env, "/v1/admin/issue", {
      body: { tier: "premium", days: 30, count: 3, note: "渠道A" },
      token: ADMIN,
    });
    const body = (await response.json()) as { ok: boolean; keys: { key: string; tier: string; expiresAt: number | null }[] };
    expect(body.ok).toBe(true);
    expect(body.keys).toHaveLength(3);
    expect(new Set(body.keys.map((k) => k.key)).size).toBe(3);
    for (const item of body.keys) {
      expect(item.key).toMatch(KEY_RE);
      expect(item).toMatchObject({ tier: "premium", expiresAt: NOW + 30 * DAY });
      expect(db.rows.get(item.key)).toMatchObject({ tier: "premium", note: "渠道A", expires_at: NOW + 30 * DAY });
    }
  });

  it("count=100 边界可用", async () => {
    const { env } = makeEnv();
    const response = await call(env, "/v1/admin/issue", {
      body: { tier: "member", days: null, count: 100 },
      token: ADMIN,
    });
    const body = (await response.json()) as { ok: boolean; keys: unknown[] };
    expect(body.ok).toBe(true);
    expect(body.keys).toHaveLength(100);
  });

  it("count 超上限 / 非法、tier 非法、days 非法 → 400", async () => {
    const { env } = makeEnv();
    const badBodies = [
      { tier: "member", days: null, count: 101 },
      { tier: "member", days: null, count: 0 },
      { tier: "member", days: null, count: 1.5 },
      { tier: "gold", days: null },
      { tier: "member" },
      { tier: "member", days: -1 },
      { tier: "member", days: null, note: 42 },
    ];
    for (const body of badBodies) {
      const response = await call(env, "/v1/admin/issue", { body, token: ADMIN });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false });
    }
  });
});

describe("POST /v1/admin/revoke", () => {
  it("吊销后 activate 失败", async () => {
    const { db, env } = makeEnv([makeRow()]);
    const revoke = await call(env, "/v1/admin/revoke", { body: { key: KEY }, token: ADMIN });
    expect(await revoke.json()).toEqual({ ok: true });
    expect(db.rows.get(KEY)!.revoked).toBe(1);
    const activate = await call(env, "/v1/activate", { body: { key: KEY } });
    expect(await activate.json()).toMatchObject({ ok: false, code: "LICENSE_REVOKED", error: "许可证已被吊销。" });
  });

  it("吊销不存在的密钥 → LICENSE_NOT_FOUND", async () => {
    const { env } = makeEnv();
    const response = await call(env, "/v1/admin/revoke", { body: { key: KEY }, token: ADMIN });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "许可证密钥不存在。", code: "LICENSE_NOT_FOUND" });
  });
});

describe("POST /v1/admin/renew", () => {
  it("续期 30 天并更新 expires_at", async () => {
    const { db, env } = makeEnv([makeRow({ expires_at: NOW + DAY })]);
    const response = await call(env, "/v1/admin/renew", { body: { key: KEY, days: 30 }, token: ADMIN });
    expect(await response.json()).toEqual({ ok: true, tier: "member", expiresAt: NOW + 30 * DAY });
    expect(db.rows.get(KEY)!.expires_at).toBe(NOW + 30 * DAY);
  });

  it("days=null 置为永久，到期密钥复活", async () => {
    const { db, env } = makeEnv([makeRow({ tier: "premium", expires_at: NOW - 1 })]);
    const response = await call(env, "/v1/admin/renew", { body: { key: KEY, days: null }, token: ADMIN });
    expect(await response.json()).toEqual({ ok: true, tier: "premium", expiresAt: null });
    expect(db.rows.get(KEY)!.expires_at).toBeNull();
    const activate = await call(env, "/v1/activate", { body: { key: KEY } });
    expect(await activate.json()).toMatchObject({ ok: true, tier: "premium", expiresAt: null });
  });

  it("续期不存在的密钥 → LICENSE_NOT_FOUND", async () => {
    const { env } = makeEnv();
    const response = await call(env, "/v1/admin/renew", { body: { key: KEY, days: 30 }, token: ADMIN });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "许可证密钥不存在。", code: "LICENSE_NOT_FOUND" });
  });
});

describe("GET /v1/admin/list", () => {
  it("返回全部行，按 created_at DESC", async () => {
    const { env } = makeEnv([
      makeRow({ key: "VD-11111111-11111111-11111111-11111111", created_at: NOW - 3000 }),
      makeRow({ key: "VD-22222222-22222222-22222222-22222222", created_at: NOW - 1000, tier: "premium" }),
      makeRow({ key: "VD-33333333-33333333-33333333-33333333", created_at: NOW - 2000, revoked: 1 }),
    ]);
    const response = await call(env, "/v1/admin/list", { token: ADMIN });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; licenses: LicenseRow[] };
    expect(body.ok).toBe(true);
    expect(body.licenses.map((r) => r.key)).toEqual([
      "VD-22222222-22222222-22222222-22222222",
      "VD-33333333-33333333-33333333-33333333",
      "VD-11111111-11111111-11111111-11111111",
    ]);
    expect(body.licenses[0]).toMatchObject({ tier: "premium", revoked: 0 });
    expect(body.licenses[1]).toMatchObject({ revoked: 1 });
  });

  it("空表返回空数组", async () => {
    const { env } = makeEnv();
    const response = await call(env, "/v1/admin/list", { token: ADMIN });
    expect(await response.json()).toEqual({ ok: true, licenses: [] });
  });
});

describe("路由与 CORS", () => {
  it("未知路径 → 404", async () => {
    const { env } = makeEnv();
    const response = await call(env, "/v1/nope");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "未知接口。" });
  });

  it("方法不匹配 → 404", async () => {
    const { env } = makeEnv();
    const response = await call(env, "/v1/activate", { method: "GET" });
    expect(response.status).toBe(404);
  });

  it("OPTIONS 预检 → 204 + CORS 头", async () => {
    const { env } = makeEnv();
    const response = await call(env, "/v1/activate", { method: "OPTIONS" });
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe("GET,POST,OPTIONS");
    expect(response.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type,Authorization");
  });
});