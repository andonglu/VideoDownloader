/**
 * V0.2.2-A 端到端验收：清晰度选择（A1–A5）
 *
 * 覆盖：
 * - 默认「自动（最高码率）」且展示自动目标
 * - 列出全部 Variant，以 uri 为唯一选择依据
 * - 手动选择 / 切回自动
 * - I-Frame-only 变体不参与自动选择
 *
 * 运行：node e2e/v022a.mjs
 */
import path from "node:path";
import fs from "node:fs";

import {
  startStaticServer,
  closeServer,
  launchExtension,
  openPopup,
  refreshFrom,
  waitForCard,
  shoot,
  createChecker,
} from "./lib.mjs";

const ROOT = path.resolve(".");
const DIST = path.join(ROOT, "dist");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts");
const PORT = 8080;
const BASE = `http://localhost:${PORT}`;

const IFRAME_MASTER = "/hls-fixtures/iframe-master.m3u8";

// I-Frame 变体带宽最高，用于验证它不会被自动选中
const IFRAME_MASTER_BODY = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e"',
  "360/index.m3u8",
  '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=9000000,URI="iframe.m3u8",RESOLUTION=1920x1080,CODECS="avc1.640028"',
  "",
].join("\n");

fs.mkdirSync(ARTIFACTS, { recursive: true });

const { check, finish } = createChecker();

const server = await startStaticServer({
  root: ROOT,
  port: PORT,
  routes: {
    [IFRAME_MASTER]: {
      headers: { "content-type": "application/vnd.apple.mpegurl" },
      body: IFRAME_MASTER_BODY,
    },
  },
});

console.log(`static server: ${BASE}\n`);

const { context, extensionId } = await launchExtension({
  dist: DIST,
  browsersPath: path.join(ROOT, ".pw-browsers"),
});

console.log("extension id:", extensionId, "\n");

const testPage = await context.newPage();
await testPage.goto(`${BASE}/hls-network-test.html`, {
  waitUntil: "load",
});

const popup = await openPopup(context, extensionId);

// 以下函数会被序列化到浏览器上下文执行，必须自包含。
function readSelection(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );

  const checked = card?.querySelector('input[type="radio"]:checked');
  const label = checked?.closest("label[data-variant-uri]");

  return {
    uri: label?.getAttribute("data-variant-uri") ?? null,
    marked: label?.classList.contains("is-selected") ?? false,
    radioCount: card?.querySelectorAll('input[type="radio"]').length ?? 0,
    checkedCount:
      card?.querySelectorAll('input[type="radio"]:checked').length ?? 0,
  };
}

function selectVariant([frag, uri]) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );

  const label = card?.querySelector(
    `label[data-variant-uri="${uri}"]`
  );
  const input = label?.querySelector('input[type="radio"]');

  if (!(input instanceof HTMLElement)) return false;

  input.click();

  return true;
}

function readAutoRow(frag) {
  const cards = [...document.querySelectorAll(".video-card")];
  const card = cards.find((c) =>
    c.querySelector(".video-url")?.textContent?.includes(frag)
  );

  const auto = card?.querySelector('label[data-variant-uri="__auto__"]');
  const checked = card?.querySelector('input[type="radio"]:checked');

  return {
    autoText: auto?.textContent ?? "",
    selectedUri:
      checked
        ?.closest("label[data-variant-uri]")
        ?.getAttribute("data-variant-uri") ?? null,
  };
}

// ---------- A1-A4：master.m3u8 ----------
console.log("--- 清晰度选择 ---");
await testPage.locator("button", { hasText: "Master" }).click();
await testPage.waitForTimeout(300);
await refreshFrom(popup, testPage);
await waitForCard(popup, "master.m3u8", "自动（最高码率）");

const initial = await popup.evaluate(readSelection, "master.m3u8");

const autoRow = await popup.evaluate(readAutoRow, "master.m3u8");
const autoText = autoRow.autoText;

check(
  "A1",
  "默认选中「自动（最高码率）」并展示自动目标",
  initial.uri === "__auto__" &&
    initial.marked &&
    autoText.includes("自动（最高码率）") &&
    autoText.includes("1920×1080") &&
    autoText.includes("5.00 Mbps"),
  JSON.stringify(initial)
);

check(
  "A2",
  "列出自动项 + 全部 Variant（单选）",
  initial.radioCount === 3 && initial.checkedCount === 1,
  `radio=${initial.radioCount} checked=${initial.checkedCount}`
);

await shoot(popup, path.join(ARTIFACTS, "a1-auto-default.png"));

const targetUri = `${BASE}/hls-fixtures/720/index.m3u8`;
await popup.evaluate(selectVariant, ["master.m3u8", targetUri]);
await popup.waitForTimeout(150);

const after720 = await popup.evaluate(readSelection, "master.m3u8");

check(
  "A3",
  "按 Variant uri 选中指定清晰度",
  after720.uri === targetUri &&
    after720.marked &&
    after720.checkedCount === 1,
  `selected=${after720.uri}`
);

await shoot(popup, path.join(ARTIFACTS, "a3-select-720.png"));

await popup.evaluate(selectVariant, ["master.m3u8", "__auto__"]);
await popup.waitForTimeout(150);

const backToAuto = await popup.evaluate(readSelection, "master.m3u8");

check(
  "A4",
  "可切回自动选择",
  backToAuto.uri === "__auto__" && backToAuto.marked,
  `selected=${backToAuto.uri}`
);

// ---------- A5：I-Frame-only 变体不参与自动选择 ----------
console.log("\n--- I-Frame-only 变体 ---");
await testPage.evaluate(
  (file) => fetch(file).catch(() => {}),
  IFRAME_MASTER
);
await testPage.waitForTimeout(300);
await refreshFrom(popup, testPage);

const iframeOk = await waitForCard(
  popup,
  "iframe-master.m3u8",
  "I-Frame 预览变体"
);

const iframeAuto = await popup.evaluate(readAutoRow, "iframe-master.m3u8");

check(
  "A5",
  "自动选择跳过 I-Frame-only 变体",
  iframeOk &&
    iframeAuto.selectedUri === "__auto__" &&
    iframeAuto.autoText.includes("640×360") &&
    iframeAuto.autoText.includes("0.80 Mbps"),
  JSON.stringify(iframeAuto)
);

await shoot(popup, path.join(ARTIFACTS, "a5-iframe.png"));

await context.close();
await closeServer(server);

const failed = finish(path.join(ARTIFACTS, "report-v022a.json"));

console.log("截图与报告：" + ARTIFACTS);

process.exit(failed ? 1 : 0);
