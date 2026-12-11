#!/usr/bin/env node
// 许可证密钥运营统一入口：list / revoke / renew / issue，风格对齐 issue-license.mjs，失败 exit 1。
// 用法示例（Windows PowerShell 先设 $env:ADMIN_TOKEN="xxx"）：
//   node scripts/license-admin.mjs list --tier premium
//   node scripts/license-admin.mjs revoke --key VD-... --yes
//   node scripts/license-admin.mjs renew --key VD-... --days 365   （到期重置为现在+365天，非叠加）
//   node scripts/license-admin.mjs issue --tier member --days 365 --count 10 --note 渠道A
import { parseArgs } from "node:util";

function fail(message) {
  console.error(message);
  process.exit(1);
}

const USAGE = `用法：node scripts/license-admin.mjs <子命令> [参数]
子命令：
  list   [--key KEY] [--tier member|premium]        拉取密钥列表（服务端最多返回最近 500 条）
  revoke --key KEY --yes                            吊销密钥（--yes 二次确认，必须显式携带）
  renew  --key KEY --days N|null                    到期时间重置为现在起 N 天（null=永久）
  issue  --tier member|premium [--days N|null] [--count 1-100] [--note 备注]
环境变量：LICENSE_API_BASE（默认 http://127.0.0.1:8787）、ADMIN_TOKEN（必填）`;

const command = process.argv[2];
if (command === "--help" || command === "-h") {
  console.log(USAGE);
  process.exit(0);
}
if (!command) fail(USAGE);
if (!["list", "revoke", "renew", "issue"].includes(command)) fail(`未知子命令「${command}」。\n${USAGE}`);

let values;
try {
  ({ values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      key: { type: "string" },
      tier: { type: "string" },
      days: { type: "string" },
      count: { type: "string", default: "1" },
      note: { type: "string", default: "" },
      yes: { type: "boolean", default: false },
    },
  }));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

function requireKey() {
  if (!values.key || values.key.trim() === "") fail("必须通过 --key 指定密钥。");
  return values.key.trim().toUpperCase();
}

function requireTier() {
  if (values.tier !== "member" && values.tier !== "premium") fail("必须通过 --tier 指定 member 或 premium。");
  return values.tier;
}

function parseDays(raw) {
  if (raw === "null") return null;
  const days = Number(raw);
  if (!Number.isFinite(days) || days <= 0) fail("--days 必须为正数或 null。");
  return days;
}

const adminToken = process.env.ADMIN_TOKEN;
if (!adminToken) fail("缺少环境变量 ADMIN_TOKEN。");
const apiBase = (process.env.LICENSE_API_BASE || "http://127.0.0.1:8787").replace(/\/+$/, "");

async function request(path, init) {
  let response;
  try {
    response = await fetch(`${apiBase}${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    });
  } catch (error) {
    fail(`无法连接许可证服务器：${error instanceof Error ? error.message : String(error)}`);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) fail(body?.error || `请求失败（HTTP ${response.status}）。`);
  return body;
}

function post(path, payload) {
  return request(path, { method: "POST", body: JSON.stringify(payload) });
}

function formatTime(ms) {
  if (ms === null || ms === undefined) return "永久";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 中文按 2 列宽对齐，保证表格整齐。
function displayWidth(text) {
  let width = 0;
  for (const ch of text) width += ch.codePointAt(0) > 0xff ? 2 : 1;
  return width;
}

function padCell(text, width) {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

if (command === "list") {
  if (values.tier !== undefined && values.tier !== "member" && values.tier !== "premium") {
    fail("--tier 仅支持 member 或 premium。");
  }
  const keyFilter = values.key?.trim().toUpperCase();
  const body = await request("/v1/admin/list", { method: "GET" });
  if (!Array.isArray(body.licenses)) fail("列表响应缺少 licenses 字段。");
  let rows = body.licenses;
  if (keyFilter) rows = rows.filter((row) => row.key === keyFilter);
  if (values.tier) rows = rows.filter((row) => row.tier === values.tier);
  if (rows.length === 0) {
    console.log("没有符合条件的密钥。");
  } else {
    const header = ["KEY", "档位", "到期时间", "已吊销", "备注"];
    const lines = rows.map((row) => [
      row.key,
      row.tier,
      formatTime(row.expires_at),
      row.revoked ? "是" : "否",
      row.note ?? "",
    ]);
    const widths = header.map((cell, i) => Math.max(displayWidth(cell), ...lines.map((line) => displayWidth(line[i]))));
    const render = (cells) => cells.map((cell, i) => padCell(cell, widths[i])).join("  ").trimEnd();
    console.log(render(header));
    for (const line of lines) console.log(render(line));
    console.log(`共 ${rows.length} 条（服务端最多返回最近 500 条）。`);
  }
} else if (command === "revoke") {
  const key = requireKey();
  if (!values.yes) {
    fail(`即将吊销 ${key}：客户端最坏 24 小时内降为免费，且不可撤销。确认无误请追加 --yes 重新执行。`);
  }
  await post("/v1/admin/revoke", { key });
  console.log(`已吊销：${key}（客户端最坏 24 小时内生效）。`);
} else if (command === "renew") {
  const key = requireKey();
  if (values.days === undefined) fail("必须通过 --days 指定天数（正数或 null）。");
  const days = parseDays(values.days);
  const body = await post("/v1/admin/renew", { key, days });
  console.log(`已续期：${key}（${body.tier}），新到期时间：${formatTime(body.expiresAt)}（自现在起算）。`);
} else if (command === "issue") {
  const tier = requireTier();
  const days = values.days === undefined ? null : parseDays(values.days);
  const count = Number(values.count);
  if (!Number.isInteger(count) || count < 1 || count > 100) fail("--count 必须为 1-100 的整数。");
  const body = await post("/v1/admin/issue", { tier, days, count, note: values.note });
  if (!Array.isArray(body.keys)) fail("发证响应缺少 keys 字段。");
  for (const item of body.keys) console.log(item.key);
}