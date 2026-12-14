/**
 * e2e 共享脚手架：
 * - 静态服务器（含可注入的合成路由）
 * - 加载未打包扩展的持久化 Chromium 上下文
 * - Popup「以普通标签页打开 + 切回测试页触发刷新」的绕行封装
 * - 断言收集与截图
 *
 * 注意：PLAYWRIGHT_BROWSERS_PATH 必须在加载 playwright-core 之前设置，
 * 因此 playwright-core 一律用动态 import。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".mpd": "application/dash+xml",
  ".ts": "video/mp2t",
  ".m4s": "video/iso.segment",
  ".mp4": "video/mp4",
};

function chunkToBuffer(chunk, encoding) {
  if (chunk == null || typeof chunk === "function") return Buffer.alloc(0);
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === "string") {
    return Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8");
  }
  return Buffer.from(chunk);
}

/**
 * 在 res.end / finish 后回调 onResponse，不改变现有 onRequest 签名。
 * onResponse({ req, url, method, status, bytes, sha256 })
 */
function attachResponseObserver(req, res, url, onResponse) {
  const chunks = [];
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);

  res.write = (chunk, encoding, cb) => {
    if (chunk != null && typeof chunk !== "function") {
      chunks.push(chunkToBuffer(chunk, encoding));
    }
    return originalWrite(chunk, encoding, cb);
  };

  res.end = (chunk, encoding, cb) => {
    if (chunk != null && typeof chunk !== "function") {
      chunks.push(chunkToBuffer(chunk, encoding));
    }
    return originalEnd(chunk, encoding, cb);
  };

  res.on("finish", () => {
    try {
      const body = Buffer.concat(chunks);
      onResponse({
        req,
        url,
        method: req.method,
        status: res.statusCode,
        bytes: body.length,
        sha256: createHash("sha256").update(body).digest("hex"),
      });
    } catch {
      // 采集失败不得影响服务本身
    }
  });
}

export function startStaticServer({
  root,
  port,
  routes = {},
  onRequest,
  onResponse,
} = {}) {
  const server = http.createServer((req, res) => {
    const clean = decodeURIComponent((req.url ?? "/").split("?")[0]);

    if (typeof onRequest === "function") {
      try {
        onRequest(req, clean);
      } catch {
        // 命中采集失败不得影响服务本身
      }
    }

    if (typeof onResponse === "function") {
      attachResponseObserver(req, res, clean, onResponse);
    }

    const route = routes[clean];

    if (route) {
      // 有状态路由：用于模拟首次失败、重试成功等场景
      if (typeof route.handler === "function") {
        route.handler(req, res);
        return;
      }

      res.writeHead(route.status ?? 200, route.headers ?? {});
      res.end(route.body ?? "");
      return;
    }

    const file = path.join(root, clean);

    if (!file.startsWith(root)) {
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
        "content-type":
          MIME[path.extname(file)] ?? "application/octet-stream",
      });
      res.end(data);
    });
  });

  return new Promise((resolve) =>
    server.listen(port, () => resolve(server))
  );
}

export function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

/**
 * 加载未打包扩展的持久化上下文。
 *
 * channel 为空时使用 Playwright 自带的 Chromium；传入 "msedge" / "chrome"
 * 可改用系统安装的 Edge / Chrome（交付要求分别在两种浏览器上验证重启恢复）。
 * extraArgs 追加到 Chromium 启动参数（例如自动确认可选权限申请）。
 */
export async function launchExtension({
  dist,
  browsersPath,
  userDataDir,
  channel,
  downloadsPath,
  extraArgs,
}) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= browsersPath;

  const { chromium } = await import("playwright-core");

  // 复用同一 userDataDir 可模拟「浏览器彻底退出后重新打开」：
  // IndexedDB 等扩展存储按扩展 ID 持久化在该目录下。
  const dir =
    userDataDir ??
    fs.mkdtempSync(path.join(os.tmpdir(), "vd-e2e-"));

  const context = await chromium.launchPersistentContext(
    dir,
    {
      headless: false,
      viewport: { width: 420, height: 900 },
      // 导出验收会把文件真的写出来；指定目录避免落到用户真实的下载目录
      ...(downloadsPath ? { downloadsPath } : {}),
      ...(channel ? { channel } : {}),
      ...(channel === "chrome" ? {
        ignoreDefaultArgs: ["--disable-extensions"],
        args: ["--enable-unsafe-extension-debugging", ...(extraArgs ?? [])],
      } : {
        args: [
          `--disable-extensions-except=${dist}`,
          `--load-extension=${dist}`,
          "--disable-features=DisableLoadExtensionCommandLineSwitch",
          ...(extraArgs ?? []),
        ],
      }),
    }
  );

  let loadedId;
  if (channel === "chrome") {
    const cdp = await context.browser().newBrowserCDPSession();
    try {
      ({ id: loadedId } = await cdp.send("Extensions.loadUnpacked", { path: dist }));
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    } finally {
      await cdp.detach().catch(() => {});
    }
  }
  const matches = (worker) => !loadedId || worker.url().startsWith(`chrome-extension://${loadedId}/`);
  let serviceWorker = context.serviceWorkers().find(matches);

  if (!serviceWorker) {
    try {
      serviceWorker = await context.waitForEvent("serviceworker", {
        predicate: matches,
        timeout: 20000,
      });
    } catch (error) {
      // 启动失败时调用方尚未拿到 context，必须在这里关闭隔离浏览器。
      await context.close().catch(() => {});
      throw error;
    }
  }

  const extensionId = serviceWorker
    .url()
    .match(/chrome-extension:\/\/([a-z]+)\//)?.[1];

  return { context, extensionId };
}

export async function openPopup(context, extensionId) {
  const page = await context.newPage();
  await page.goto(
    `chrome-extension://${extensionId}/index.html`,
    { waitUntil: "load" }
  );
  return page;
}

/**
 * 固定扩展 UI 语言。写着 popup 入口的 initUiLang() 会优先读取该存储值，
 * 避免用例依赖宿主浏览器的系统语言。
 */
export async function setExtensionUiLanguage(context, lang = "zh") {
  const worker = context.serviceWorkers().find((item) =>
    item.url().startsWith("chrome-extension://")
  );
  if (!worker) throw new Error("extension service worker unavailable");
  await worker.evaluate(
    (value) => chrome.storage.local.set({ uiLang: value }),
    lang
  );
}

/**
 * 让测试页成为 active tab，并主动触发 Popup 重新检测。
 *
 * 扩展 action 弹窗无法被程序化打开，所以 Popup 是当普通标签页打开的；
 * 只有测试页处于 active 时，Popup 的 tabs.query 才会取到测试页。
 */
export async function refreshFrom(popup, testPage) {
  await testPage.bringToFront();

  await popup.evaluate(() => {
    // 头部语言切换/扫描/重新检测共用 .refresh-btn；刷新入口固定为最后一个按钮。
    const buttons = document.querySelectorAll(".refresh-btn");
    const btn = buttons[buttons.length - 1];
    if (btn instanceof HTMLElement) btn.click();
  });
}

/** 等待某个卡片出现指定文本，返回是否成功 */
export async function waitForCard(
  popup,
  fragment,
  expected,
  timeout = 20000
) {
  try {
    await popup.waitForFunction(
      ({ frag, expect }) => {
        const cards = [...document.querySelectorAll(".video-card")];

        const card = cards.find((c) =>
          c.querySelector(".video-url")?.textContent?.includes(frag)
        );

        return (
          !!card &&
          (card.textContent ?? "").includes(expect)
        );
      },
      { frag: fragment, expect: expected },
      { timeout }
    );

    return true;
  } catch {
    return false;
  }
}

/** 取某个卡片的完整文本 */
export function cardText(popup, fragment) {
  return popup.evaluate((frag) => {
    const cards = [...document.querySelectorAll(".video-card")];

    const card = cards.find((c) =>
      c.querySelector(".video-url")?.textContent?.includes(frag)
    );

    return card ? card.textContent ?? "" : "";
  }, fragment);
}

export async function shoot(page, filePath) {
  try {
    await page.screenshot({ path: filePath, fullPage: true });
  } catch (err) {
    console.log(`  (screenshot ${filePath} failed: ${String(err)})`);
  }
}

export function createChecker() {
  const results = [];

  function check(id, name, pass, detail = "") {
    results.push({ id, name, pass, detail });

    console.log(
      `[${pass ? "PASS" : "FAIL"}] ${id} ${name}${
        detail ? " — " + detail : ""
      }`
    );
  }

  function finish(reportPath) {
    const failed = results.filter((r) => !r.pass);

    if (reportPath) {
      fs.writeFileSync(
        reportPath,
        JSON.stringify(
          { results, failed: failed.length },
          null,
          2
        )
      );
    }

    console.log(
      `\n===== 汇总：${results.length - failed.length}/${results.length} 通过 =====`
    );

    if (failed.length) {
      console.log(
        "失败项：" + failed.map((f) => f.id).join(", ")
      );
    }

    return failed.length;
  }

  return { check, finish, results };
}
