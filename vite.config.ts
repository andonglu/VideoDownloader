import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { crx } from "@crxjs/vite-plugin";
import manifest from "./manifest.json";

function gitSha() {
  try {
    const sha = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    // 工作区有未提交改动时加 “+”，构建标识与源码状态一一对应。
    const dirty = execSync("git status --porcelain", { encoding: "utf8" }).trim().length > 0;
    return dirty ? `${sha}+` : sha;
  } catch {
    return "unknown";
  }
}

const appVersion = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version as string;
const appGitSha = gitSha();

// @crxjs/vite-plugin 把 manifest、content script、background service worker
// 和 popup(React 页面) 打成可直接「加载已解压扩展」的 dist 目录。
//
// offscreen.html 不参与 manifest 声明（由 chrome.offscreen 动态创建），
// crxjs 不会自动打包，因此在这里显式加入 Rollup 入口。
export default defineConfig({
  plugins: [
    react(),
    crx({ manifest }),
    {
      name: "mux-js-license",
      apply: "build",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "licenses/mux-js.txt",
          source: readFileSync(new URL("./node_modules/mux.js/LICENSE", import.meta.url), "utf8"),
        });
      },
    },
    {
      name: "range-test-strip-shebang",
      apply: () => Boolean(process.env.VITEST),
      enforce: "pre",
      transform(code, id) {
        // Vite's SSR transform inserts imports before the CLI shebang.
        if (/\/e2e\/media\/server(?:-range)?\.mjs$/.test(id)) {
          return code.replace(/^#![^\r\n]*/, "");
        }
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_GIT_SHA__: JSON.stringify(appGitSha),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString().slice(0, 16).replace("T", " ")),
  },
  test: {
    // e2e/artifacts 内有基线 tag 的 worktree 副本，避免把旧版测试扫进全量单测。
    // backend/ 有独立的 vitest 配置（npm run test:backend），不参与根全量单测。
    exclude: [...configDefaults.exclude, "e2e/artifacts/**", "backend/**"],
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      input: {
        offscreen: "offscreen.html",
      },
    },
  },
});
