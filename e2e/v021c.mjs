/**
 * V0.2.1-C 端到端验收脚本
 *
 * 用 Playwright（本机自带 Chromium）加载 dist/ 未打包扩展，
 * 在真实浏览器里跑通「发现 M3U8 → Background 解析 → Popup 渲染」链路，
 * 并对 Popup DOM 做断言 + 截图。
 *
 * 运行：
 *   node e2e/v021c.mjs
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const PORT = 8080;
const BASE = `http://localhost:${PORT}`;

// 复用项目内已下载的 Chromium，避免写入用户目录被沙箱拦截。
// 必须在加载 playwright-core 之前设置。
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(ROOT, ".pw-browsers");
const { chromium } = await import("playwright-core");

fs.mkdirSync(ARTIFACTS, { recursive: true });

const results = [];
function check(id, name, pass, detail = "") {
  results.push({ id, name, pass, detail });
  const mark = pass ? "PASS" : "FAIL";
  console.log(`[${mark}] ${id} ${name}${detail ? " — " + detail : ""}`);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".mp4": "video/mp4",
};

const server = http.createServer((req, res) => {
  const clean = decodeURIComponent(req.url.split("?")[0]);

  // 合成一个 MP4 端点（C10 回归用，内容不重要，检测按 URL 判定）
  if (clean.endsWith("sample.mp4")) {
    res.writeHead(200, { "content-type": "video/mp4" });
    res.end(Buffer.alloc(2048, 0));
    return;
  }

  const file = path.join(ROOT, clean);
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end("Forbidden");
    return;
  }

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found");
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    });
    res.end(data);
  });
});

await new Promise((resolve) => server.listen(PORT, resolve));
console.log(`static server: ${BASE}\n`);

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-e2e-"));
const context = await chromium.launchPersistentContext(userDataDir, {
  headless: false,
  viewport: { width: 420, height: 900 },
  args: [
    `--disable-extensions-except=${DIST}`,
    `--load-extension=${DIST}`,
    "--disable-features=DisableLoadExtensionCommandLineSwitch",
  ],
});

let serviceWorker = context.serviceWorkers()[0];
if (!serviceWorker) {
  serviceWorker = await context.waitForEvent("serviceworker", {
    timeout: 20000,
  });
}
const extensionId = serviceWorker
  .url()
  .match(/chrome-extension:\/\/([a-z]+)\//)?.[1];
console.log("extension id:", extensionId, "\n");

const testPage = await context.newPage();
await testPage.goto(`${BASE}/hls-network-test.html`, {
  waitUntil: "load",
});

const popup = await context.newPage();
await popup.goto(`chrome-extension://${extensionId}/index.html`, {
  waitUntil: "load",
});

/** 让测试页成为 active tab，并主动触发 Popup 重新检测 */
async function refreshFromTestPage() {
  await testPage.bringToFront();
  await popup.evaluate(() => {
    const btn = document.querySelector(".refresh-btn");
    if (btn instanceof HTMLElement) btn.click();
  });
}

async function waitForCard(fragment, expected) {
  try {
    await popup.waitForFunction(
      ({ frag, expect }) => {
        const cards = [...document.querySelectorAll(".video-card")];
        const card = cards.find((c) =>
          c.querySelector(".video-url")?.textContent?.includes(frag)
        );
        const panel = card?.querySelector(".hls-panel");
        return !!panel && panel.textContent?.includes(expect);
      },
      { frag: fragment, expect: expected },
      { timeout: 20000 }
    );
    return true;
  } catch {
    return false;
  }
}

async function cardText(fragment) {
  return popup.evaluate((frag) => {
    const cards = [...document.querySelectorAll(".video-card")];
    const card = cards.find((c) =>
      c.querySelector(".video-url")?.textContent?.includes(frag)
    );
    return card ? card.textContent ?? "" : "";
  }, fragment);
}

async function screenshot(name) {
  try {
    await popup.screenshot({
      path: path.join(ARTIFACTS, name),
      fullPage: true,
    });
  } catch (err) {
    console.log(`  (screenshot ${name} failed: ${String(err)})`);
  }
}

// ---------- C1-C4：Master Playlist ----------
console.log("--- Master Playlist ---");
await testPage.locator("button", { hasText: "Master" }).click();
await testPage.waitForTimeout(300);
await refreshFromTestPage();

const masterOk = await waitForCard("master.m3u8", "主播放列表");
const master = await cardText("master.m3u8");

check("C1", "Master 展示两种清晰度", masterOk &&
  master.includes("可用清晰度（2）") &&
  master.includes("1920×1080") &&
  master.includes("1280×720"),
  masterOk ? "" : "未等到主播放列表面板");

check("C2", "峰值/平均带宽正确",
  master.includes("5.00 Mbps") &&
  master.includes("4.50 Mbps") &&
  master.includes("2.50 Mbps") &&
  master.includes("2.20 Mbps"),
  master.replace(/\s+/g, " ").slice(0, 220));

check("C3", "CODECS 正确显示",
  master.includes("avc1.640028,mp4a.40.2") &&
  master.includes("avc1.4d401f,mp4a.40.2"));

check("C4", "音轨 English / en / 默认 / 自动选择",
  master.includes("音轨（1）") &&
  master.includes("English") &&
  master.includes("en") &&
  master.includes("默认") &&
  master.includes("自动选择"));

const hlsBtnDisabled = await popup.evaluate(() => {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes("master.m3u8")
  );
  const btn = card?.querySelector(".download-btn");
  return !!btn && btn.disabled && btn.textContent?.includes("暂不支持下载");
});
check("C-extra", "HLS 下载按钮保持禁用", hlsBtnDisabled);

await screenshot("c1-4-master.png");

// ---------- C5-C6：Media Playlist ----------
console.log("\n--- Media Playlist ---");
await testPage.locator("button", { hasText: "Media" }).click();
await testPage.waitForTimeout(300);
await refreshFromTestPage();

const mediaOk = await waitForCard("media.m3u8", "媒体播放列表");
const media = await cardText("media.m3u8");

check("C5", "Media 展示 3 分片 / 27.7 秒", mediaOk &&
  media.includes("分片数量") &&
  media.includes("3") &&
  media.includes("27.7 秒"),
  mediaOk ? "" : "未等到媒体播放列表面板");

check("C6", "VOD 状态与 ENDLIST",
  media.includes("VOD · 点播") &&
  media.includes("ENDLIST：是"));

check("C9", "同页多 M3U8 各自显示",
  master.includes("主播放列表") &&
  media.includes("媒体播放列表") &&
  master !== media);

await screenshot("c5-6-media.png");

// ---------- C7：错误状态 ----------
console.log("\n--- 错误状态 ---");
await testPage.evaluate(() =>
  fetch("/hls-fixtures/missing.m3u8").catch(() => {})
);
await testPage.waitForTimeout(300);
await refreshFromTestPage();

await waitForCard("missing.m3u8", "M3U8 解析失败");
const missing = await cardText("missing.m3u8");
check("C7", "404 显示错误且不崩溃",
  missing.includes("M3U8 解析失败") &&
  missing.includes("HTTP 请求失败：404"));

await screenshot("c7-error.png");

// ---------- C8：Tab 隔离 ----------
console.log("\n--- Tab 隔离 ---");
const otherPage = await context.newPage();
await otherPage.goto("about:blank");
await otherPage.bringToFront();
await popup.evaluate(() => {
  const btn = document.querySelector(".refresh-btn");
  if (btn instanceof HTMLElement) btn.click();
});
await popup.waitForTimeout(1200);

const isolated = await popup.evaluate(
  () =>
    document.querySelectorAll(".hls-panel").length === 0 &&
    !!document.querySelector(".empty-hint")
);
check("C8a", "空白 Tab 不显示其他 Tab 的 HLS 结果", isolated);

await otherPage.close();
await refreshFromTestPage();
await waitForCard("master.m3u8", "主播放列表");
const restored = await popup.evaluate(
  () => document.querySelectorAll(".hls-panel").length >= 3
);
check("C8b", "切回测试页后结果恢复", restored);

await screenshot("c8-isolation.png");

// ---------- C10：MP4 回归 ----------
console.log("\n--- MP4 回归 ---");
await testPage.evaluate(() => {
  const v = document.createElement("video");
  v.src = "/e2e-sample/sample.mp4";
  v.style.width = "1px";
  document.body.appendChild(v);
});
await testPage.evaluate(() =>
  fetch("/e2e-sample/sample.mp4").catch(() => {})
);
await testPage.waitForTimeout(300);
await refreshFromTestPage();

await popup
  .waitForFunction(
    () =>
      [...document.querySelectorAll(".video-card")].some((c) =>
        c.textContent?.includes("MP4/WebM")
      ),
    undefined,
    { timeout: 15000 }
  )
  .catch(() => {});

const mp4 = await popup.evaluate(() => {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) => c.textContent?.includes("MP4/WebM"));
  if (!card) return { found: false };
  const btn = card.querySelector(".download-btn");
  return {
    found: true,
    enabled: !!btn && !btn.disabled,
    label: btn?.textContent ?? "",
    hasHlsPanel: !!card.querySelector(".hls-panel"),
  };
});

check("C10", "MP4 检测/下载正常且不显示 HLS 面板",
  mp4.found && mp4.enabled && !mp4.hasHlsPanel,
  JSON.stringify(mp4));

await screenshot("c10-mp4.png");

await context.close();
await new Promise((resolve) => server.close(resolve));

const failed = results.filter((r) => !r.pass);
fs.writeFileSync(
  path.join(ARTIFACTS, "report.json"),
  JSON.stringify({ results, failed: failed.length }, null, 2)
);

console.log(`\n===== 汇总：${results.length - failed.length}/${results.length} 通过 =====`);
if (failed.length) {
  console.log("失败项：" + failed.map((f) => f.id).join(", "));
}
console.log("截图与报告：" + ARTIFACTS);

process.exit(failed.length ? 1 : 0);
