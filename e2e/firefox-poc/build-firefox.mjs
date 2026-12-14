/**
 * Firefox PoC 构建：在 Chromium 产物 dist/ 基础上生成 dist-firefox/。
 *
 * - background：把 background.ts + offscreen.ts 合并成单个 IIFE 事件页脚本；
 * - content script：单独打成 IIFE，避免 Firefox 内容脚本不支持动态 import；
 * - manifest：仅新增 browser_specific_settings.gecko.id 与 background.scripts；
 * - popup：沿用 Chromium 的 ESM 产物，只注入 PoC 探针脚本。
 */
import { execSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const dist = path.join(root, "dist");
const out = path.join(root, "dist-firefox");
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));

function gitSha() {
  try {
    const sha = execSync("git rev-parse --short HEAD", { cwd: root, encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain", { cwd: root, encoding: "utf8" }).trim().length > 0;
    return dirty ? `${sha}+` : sha;
  } catch {
    return "poc";
  }
}

const defines = {
  __APP_VERSION__: JSON.stringify(pkg.version),
  __APP_GIT_SHA__: JSON.stringify(gitSha()),
  __BUILD_TIME__: JSON.stringify(new Date().toISOString().slice(0, 16).replace("T", " ")),
  __POC_SERVER__: JSON.stringify(process.env.POC_SERVER ?? "http://127.0.0.1:18090"),
  "import.meta.env.VITE_LICENSE_API_BASE": JSON.stringify(process.env.VITE_LICENSE_API_BASE ?? ""),
  "process.env.NODE_ENV": JSON.stringify("production"),
};

if (!existsSync(dist)) {
  throw new Error("缺少 dist/，请先运行 npm run build");
}

await rm(out, { recursive: true, force: true });
await cp(dist, out, { recursive: true });

// 1) 后台事件页：background + offscreen 合并为单文件 IIFE
await build({
  entryPoints: [path.join(root, "src/firefox/background.firefox.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["firefox128"],
  outfile: path.join(out, "firefox-background.js"),
  define: defines,
  logLevel: "info",
});

// 2) 产品内容脚本：Firefox 内容脚本不支持 crxjs 的 dynamic import loader
await build({
  entryPoints: [path.join(root, "src/content.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["firefox128"],
  outfile: path.join(out, "firefox-content.js"),
  define: defines,
  logLevel: "info",
});

// 3) PoC 页面桥：把测试页命令转发给后台
await build({
  entryPoints: [path.join(root, "src/firefox/pocContent.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["firefox128"],
  outfile: path.join(out, "poc-content.js"),
  define: defines,
  logLevel: "info",
});

// 4) 弹窗探针：在真实 Popup 页面内记录卡片数量与任务状态
await cp(path.join(here, "popup-probe.js"), path.join(out, "poc-popup-probe.js"));

const chromiumManifest = JSON.parse(await readFile(path.join(dist, "manifest.json"), "utf8"));

const firefoxManifest = {
  manifest_version: 3,
  name: `${chromiumManifest.name} (Firefox PoC)`,
  version: chromiumManifest.version,
  description: chromiumManifest.description,
  homepage_url: chromiumManifest.homepage_url,
  icons: chromiumManifest.icons,
  // Firefox 不认识 offscreen 权限，其余保持与 Chromium 清单一致。
  permissions: chromiumManifest.permissions.filter((permission) => permission !== "offscreen"),
  optional_permissions: chromiumManifest.optional_permissions ?? [],
  host_permissions: chromiumManifest.host_permissions ?? [],
  background: {
    scripts: ["firefox-background.js"],
    persistent: false,
  },
  action: chromiumManifest.action,
  content_scripts: [
    {
      matches: ["http://*/*", "https://*/*"],
      js: ["firefox-content.js"],
      all_frames: true,
      run_at: "document_idle",
    },
    {
      matches: ["http://127.0.0.1/*", "http://localhost/*"],
      js: ["poc-content.js"],
      all_frames: false,
      run_at: "document_idle",
    },
  ],
  browser_specific_settings: {
    gecko: {
      id: "streamsnag-firefox-poc@example.com",
      strict_min_version: "128.0",
    },
  },
};

await writeFile(path.join(out, "manifest.json"), `${JSON.stringify(firefoxManifest, null, 2)}\n`);

// 5) 在真实 Popup 页面注入探针（仅 Firefox 产物）
const indexPath = path.join(out, "index.html");
const indexHtml = await readFile(indexPath, "utf8");
await writeFile(
  indexPath,
  indexHtml.replace("</body>", '    <script src="/poc-popup-probe.js"></script>\n  </body>')
);

await mkdir(path.join(out, "poc"), { recursive: true });
console.log(`Firefox PoC 构建完成：${out}`);
