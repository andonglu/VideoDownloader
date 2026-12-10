#!/usr/bin/env node
// 调用许可证后端批量发证：成功后逐行打印密钥（便于导入发卡平台），失败 exit 1。
// 用法：ADMIN_TOKEN=xxx node scripts/issue-license.mjs --tier premium --days 30 --count 10 --note 渠道A
import { parseArgs } from "node:util";

function fail(message) {
  console.error(message);
  process.exit(1);
}

let values;
try {
  ({ values } = parseArgs({
    options: {
      tier: { type: "string" },
      days: { type: "string", default: "null" },
      count: { type: "string", default: "1" },
      note: { type: "string", default: "" },
    },
  }));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

const tier = values.tier;
if (tier !== "member" && tier !== "premium") fail("必须通过 --tier 指定 member 或 premium。");

let days = null;
if (values.days !== "null") {
  days = Number(values.days);
  if (!Number.isFinite(days) || days <= 0) fail("--days 必须为正数或 null。");
}

const count = Number(values.count);
if (!Number.isInteger(count) || count < 1 || count > 100) fail("--count 必须为 1-100 的整数。");

const adminToken = process.env.ADMIN_TOKEN;
if (!adminToken) fail("缺少环境变量 ADMIN_TOKEN。");
const apiBase = (process.env.LICENSE_API_BASE || "http://127.0.0.1:8787").replace(/\/+$/, "");

let response;
try {
  response = await fetch(`${apiBase}/v1/admin/issue`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ tier, days, count, note: values.note }),
  });
} catch (error) {
  fail(`无法连接许可证服务器：${error instanceof Error ? error.message : String(error)}`);
}

const body = await response.json().catch(() => null);
if (!response.ok || !body?.ok || !Array.isArray(body.keys)) {
  fail(body?.error || `发证失败（HTTP ${response.status}）。`);
}
for (const item of body.keys) console.log(item.key);