import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

// Local-only fixtures. The transition and formal builds never add rules.
const channel = process.argv[2] ?? "chrome";
const root = await mkdtemp(join(tmpdir(), "vd-dnr-transition-"));
const ext = join(root, "extension");
const transition = join(root, "transition");
const dist = join(root, "formal");
const repo = fileURLToPath(new URL("../", import.meta.url));
const manifestFile = join(ext, "manifest.json");
const check = "<!doctype html><title>DNR migration test</title>";
const seen = new Map();
const server = http.createServer((req, res) => {
  seen.set(req.url, [req.headers.referer ?? null, req.headers.origin ?? null]);
  res.setHeader("Cache-Control", "no-store");
  res.end(check);
});
let context;
try {
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const base = `http://127.0.0.1:${server.address().port}`;
  const old = { manifest_version: 3, name: "Migration fixture", version: "0.3.0",
    permissions: ["declarativeNetRequest"], host_permissions: ["http://127.0.0.1/*"] };
  await mkdir(ext);
  await writeFile(manifestFile, JSON.stringify(old));
  await writeFile(join(ext, "check.html"), check);
  execFileSync(process.execPath, [join(repo, "scripts/build-dnr-transition.mjs"), transition, "0.3.0.1"], { stdio: "inherit" });
  execFileSync(process.execPath, [join(repo, "node_modules/vite/bin/vite.js"), "build", "--outDir", dist], {
    cwd: repo, stdio: "inherit",
  });
  context = await chromium.launchPersistentContext(join(root, "profile"), {
    channel, headless: false, timeout: 15000, ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging"],
  });
  const cdp = await context.browser().newBrowserCDPSession();
  const { product } = await cdp.send("Browser.getVersion");
  const { id } = await cdp.send("Extensions.loadUnpacked", { path: ext });
  const extension = `chrome-extension://${id}`;
  const observer = await context.newPage();
  await observer.goto(`${extension}/check.html`);
  const page = await context.newPage();
  await page.goto(base);
  const probe = async (stage) => {
    assert.equal(await page.evaluate(async (stage) => (await fetch(`/probe-${stage}`, { referrerPolicy: "no-referrer" })).status, stage), 200);
    return seen.get(`/probe-${stage}`);
  };
  const baseline = await probe("baseline");
  assert.deepEqual(baseline, [null, null]);
  const origin = "http://old-source.example";
  const seeds = await observer.evaluate(async (origin) => {
    const host = "127.0.0.1";
    let hash = 2166136261;
    for (const char of host) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    const id = 71001 + ((hash >>> 0) % 900);
    const controlId = id === 71001 ? 71002 : 71001;
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [{
      id, priority: 1,
      action: { type: "modifyHeaders", requestHeaders: [
        { header: "Referer", operation: "set", value: `${origin}/` },
        { header: "Origin", operation: "set", value: origin },
      ] },
      condition: { requestDomains: [host], resourceTypes: ["xmlhttprequest", "other", "media"] },
    }, {
      id: controlId, priority: 1, action: { type: "block" },
      condition: { requestDomains: ["migration-control.invalid"], resourceTypes: ["xmlhttprequest"] },
    }] });
    return { id, controlId };
  }, origin);
  assert.deepEqual(await probe("old"), [`${origin}/`, origin]);

  const management = channel === "chrome" ? await context.newPage() : undefined;
  if (management) {
    await management.goto("chrome://extensions/");
    const devMode = management.locator("#devMode");
    if (await devMode.getAttribute("aria-pressed", { timeout: 5000 }) !== "true") await devMode.click({ timeout: 5000 });
  }
  const restartExtension = async (previous, version) => {
    if (management) {
      const card = management.locator(`extensions-item[id="${id}"]`);
      await card.locator("#dev-reload-button").click({ timeout: 5000 });
    } else {
      // A fresh page confirms the new manifest; no worker startup event is needed.
      await previous.evaluate(() => { setTimeout(() => chrome.runtime.reload(), 0); }).catch(() => {});
    }
    const next = await context.newPage();
    try {
      const deadline = Date.now() + 10000;
      do {
        try {
          await next.goto(`${extension}/check.html`, { timeout: 2000 });
          if (await next.evaluate(({ id, version }) => globalThis.chrome?.runtime?.id === id &&
              chrome.runtime.getManifest().version === version, { id, version })) return next;
        } catch { /* reload may be between unload and registration */ }
      } while (Date.now() < deadline);
      throw new Error(`${product}: 未确认同 ID 重载到 ${version}`);
    } catch (error) {
      await next.close();
      throw error;
    }
  };

  await cp(transition, ext, { recursive: true });
  const middle = await restartExtension(observer, "0.3.0.1");
  const rules = (tab) => tab.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).map(({ id }) => id).sort());
  assert.deepEqual(await rules(middle), [seeds.id, seeds.controlId].sort());
  assert.deepEqual(await probe("before-delete"), baseline, "过渡包不得恢复改头能力");
  const failingCleanup = await context.newPage();
  await failingCleanup.addInitScript(() => {
    chrome.declarativeNetRequest.updateSessionRules = async () => {
      document.documentElement.dataset.removeAttempted = "true";
      throw new Error("E2E removal failure");
    };
  });
  await failingCleanup.goto(`${extension}/cleanup.html`);
  const errorStatus = failingCleanup.locator('#status[data-result="error"]');
  await errorStatus.waitFor({ timeout: 5000 });
  assert.equal(await failingCleanup.locator("html").getAttribute("data-remove-attempted"), "true");
  assert.match(await errorStatus.innerText(), /未能确认旧规则已清理。请勿升级到正式版本；重新打开本窗口重试。/);
  assert.deepEqual(await rules(middle), [seeds.id, seeds.controlId].sort());
  await failingCleanup.close();

  const cleanup = await context.newPage();
  await cleanup.goto(`${extension}/cleanup.html`);
  await cleanup.locator('#status[data-result="ok"]').waitFor({ timeout: 5000 });
  assert.match(await cleanup.locator("#status").innerText(), /删除 1 条/);
  assert.deepEqual(await rules(middle), [seeds.controlId]);
  await cleanup.reload();
  await cleanup.locator('#status[data-result="ok"]').waitFor({ timeout: 5000 });
  assert.match(await cleanup.locator("#status").innerText(), /删除 0 条/);
  await cleanup.close();

  const formal = JSON.parse(await readFile(join(dist, "manifest.json"), "utf8"));
  // 自 V0.4.1 起正式包以必选权限声明 declarativeNetRequest（MSE 分片改写 Referer/Origin），但不得带另外两个变体
  assert.ok((formal.permissions ?? []).includes("declarativeNetRequest"));
  assert.ok(![...(formal.permissions ?? []), ...(formal.optional_permissions ?? [])]
    .some((p) => p === "declarativeNetRequestWithHostAccess" || p === "declarativeNetRequestFeedback"));
  await cp(dist, ext, { recursive: true });
  await rm(join(ext, "cleanup.js"));
  await rm(join(ext, "cleanup.html"));
  await writeFile(manifestFile, JSON.stringify({ ...formal, version: "0.3.1" }));
  await observer.close();
  const final = await restartExtension(middle, "0.3.1");
  assert.equal(await final.evaluate(() => typeof chrome.declarativeNetRequest), "object");
  assert.deepEqual(await probe("formal"), baseline);
  console.log(`${product}: 同 ID 热重载；过渡包不改请求头；清理失败提示勿升级；重试只删除旧规则 ${seeds.id}，保留 ${seeds.controlId}；重复清理删除 0 条；正式包含 declarativeNetRequest 但不改请求头。`);
} finally {
  await context?.close();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
