/**
 * 构建后检查 dist/manifest.json 含有 storage 等必要权限。
 * 供 npm run verify 与 CI 在 vite build 之后调用。
 */
import fs from "node:fs";
import path from "node:path";

const dist = path.resolve("dist/manifest.json");
if (!fs.existsSync(dist)) {
  console.error("缺少 dist/manifest.json，请先运行 npm run build");
  process.exit(1);
}

const json = JSON.parse(fs.readFileSync(dist, "utf8"));
const permissions = Array.isArray(json.permissions) ? json.permissions : [];
const required = ["activeTab", "downloads", "tabs", "offscreen", "storage"];
const missing = required.filter((item) => !permissions.includes(item));
if (missing.length) {
  console.error(
    "dist/manifest.json 缺少权限：",
    missing.join(", "),
    "；当前权限：",
    JSON.stringify(permissions)
  );
  process.exit(1);
}

console.log("dist/manifest.json permissions ok:", permissions.join(", "));
