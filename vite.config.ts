import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { crx } from "@crxjs/vite-plugin";
import manifest from "./manifest.json";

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
  build: {
    outDir: "dist",
    sourcemap: true,
    rollupOptions: {
      input: {
        offscreen: "offscreen.html",
      },
    },
  },
});
