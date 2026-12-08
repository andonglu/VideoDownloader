/**
 * 构建后检查版本一致性与 dist/manifest.json 的必要权限。
 * 供 npm run verify 与 CI 在 vite build 之后调用。
 */
import fs from "node:fs";
import path from "node:path";

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
}

const dist = path.resolve("dist/manifest.json");
if (!fs.existsSync(dist)) {
  console.error("缺少 dist/manifest.json，请先运行 npm run build");
  process.exit(1);
}

const pkg = readJson("package.json");
const source = readJson("manifest.json");
const lock = readJson("package-lock.json");
const json = JSON.parse(fs.readFileSync(dist, "utf8"));

// 工作版本、扩展版本、lockfile 两处与构建产物必须一致
const versions = {
  "package.json": pkg.version,
  "manifest.json": source.version,
  "package-lock.json": lock.version,
  "package-lock.json#packages[\"\"]": lock.packages?.[""]?.version,
  "dist/manifest.json": json.version,
};
const missingVersions = Object.entries(versions).filter(
  ([, version]) => typeof version !== "string" || version.trim() === ""
);
if (missingVersions.length) {
  console.error(
    "版本字段缺失或无效：",
    missingVersions.map(([file]) => file).join(", "),
    "；version 必须为非空字符串"
  );
  process.exit(1);
}

const mismatched = Object.entries(versions).filter(
  ([, version]) => version !== pkg.version
);
if (mismatched.length) {
  console.error(
    "版本不一致：",
    mismatched.map(([file, version]) => `${file}=${version}`).join(", "),
    `；期望 ${pkg.version}`
  );
  process.exit(1);
}

const permissions = Array.isArray(json.permissions) ? json.permissions : [];
const required = ["activeTab", "downloads", "tabs", "offscreen", "storage", "webNavigation", "declarativeNetRequest"];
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

// declarativeNetRequest 是必选权限（MSE 分片改写 Referer/Origin）；另两个 DNR 变体会扩大授权提示，仍然禁止
const forbiddenDnr = ["declarativeNetRequestWithHostAccess", "declarativeNetRequestFeedback"];
if (forbiddenDnr.some((item) => permissions.includes(item) || json.optional_permissions?.includes(item)) ||
    json.optional_permissions?.includes("declarativeNetRequest")) {
  console.error("dist/manifest.json 仅允许在 permissions 中声明 declarativeNetRequest");
  process.exit(1);
}

if (permissions.includes("webRequest") || permissions.includes("webRequestBlocking") ||
    !json.optional_permissions?.includes("webRequest") ||
    json.optional_permissions?.includes("webRequestBlocking") ||
    !json.content_scripts?.some((script) => script.all_frames &&
      script.matches?.includes("http://*/*") && script.matches?.includes("https://*/*"))) {
  console.error("dist/manifest.json 必须启用 HTTP(S) 全帧扫描，并且仅按需授权 webRequest");
  process.exit(1);
}

console.log(
  `dist/manifest.json version ok: ${pkg.version}; permissions ok:`,
  permissions.join(", ")
);
