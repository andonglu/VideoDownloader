#!/usr/bin/env node
// npm run build && node e2e/media-detection-flv.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { closeServer, createChecker, openPopup, refreshFrom, startStaticServer } from "./lib.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DIST = path.join(ROOT, "dist");
const MEDIA = path.join(ROOT, "e2e", "media");
const hls = "/samples/s1-ts/index";
const dash = "/dash-samples/d4-audio-only/manifest";
const finite = "/finite";
const live = "/live.flv";
const manifest = JSON.parse(fs.readFileSync(path.join(DIST, "manifest.json"), "utf8"));
assert.ok(manifest.optional_permissions?.includes("webRequest") &&
  manifest.content_scripts?.some((entry) => entry.all_frames), "请先构建本轮 dist");
const defaultBin = process.platform === "win32"
  ? "D:\\Temp\\lu\\vd-ffmpeg\\ffmpeg-9.1-essentials_build\\bin" : "";
const executable = (name) => path.join(process.env.VD_FFMPEG_BIN ?? defaultBin,
  process.platform === "win32" ? `${name}.exe` : name);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vd-e2e-media-detection-"));
const downloadsPath = path.join(tmp, "downloads");
fs.mkdirSync(downloadsPath);
console.log(`E2E 临时目录（保留下载证据）：${tmp}`);
const { check, finish } = createChecker();
let context;
let server;
let stage = "setup";

async function eventually(read, accept, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let result;
  do {
    result = await read();
    if (accept(result)) return result;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error(`${label}：最后状态 ${JSON.stringify(result)}`);
}

try {
  const generated = path.join(tmp, "sample.flv");
  execFileSync(executable("ffmpeg"), ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=12", "-t", "1",
    "-c:v", "flv", "-f", "flv", generated]);
  const flv = fs.readFileSync(generated);
  const hlsBody = fs.readFileSync(path.join(MEDIA, `${hls}.m3u8`));
  const dashBody = fs.readFileSync(path.join(MEDIA, `${dash}.mpd`));
  const mux = fs.readFileSync(path.join(ROOT, "node_modules", "mux.js", "dist", "mux-mp4.js"));
  const topTitle = "E2E top media owner";
  const markup = (title, body) => ({
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    body: `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`,
  });
  const signed = (kind, body) => ({ handler(req, res) {
    const url = new URL(req.url, "http://localhost");
    if (url.searchParams.get("sig") !== "x/y+z") {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { "Content-Type": kind, "Content-Length": body.length,
      "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : body);
  } });
  const requests = [];
  const mediaResponses = [];
  server = await startStaticServer({
    root: MEDIA, port: 0,
    onRequest(req) { requests.push({ url: req.url, method: req.method }); },
    onResponse({ req, url, method, status, bytes }) {
      if (url.startsWith(`${path.posix.dirname(hls)}/`) || url.startsWith(`${path.posix.dirname(dash)}/`)) {
        mediaResponses.push({ url: req.url, method, status, bytes });
      }
    },
    routes: {
      "/top": markup(topTitle, '<div id="late-host"></div><iframe id="child"></iframe>'),
      "/child": markup("must not replace top title", '<div id="outer"></div><script>\n' +
        'const outer = document.querySelector("#outer").attachShadow({mode:"open"});\n' +
        'outer.innerHTML = "<div id=inner></div>";\n' +
        'outer.querySelector("#inner").attachShadow({mode:"open"}).innerHTML = ' +
        '\'<video preload="none" src="/iframe.mp4?sig=frame%2B1"></video>\';\n</script>'),
      "/child-next": markup("replacement frame", '<video preload="none" src="/replacement.mp4?sig=frame%2B2"></video>'),
      "/other": markup("E2E second tab", '<video preload="none" src="/other.mp4"></video>'),
      "/nav": markup("E2E navigated tab", '<video preload="none" src="/nav.mp4"></video>'),
      "/mux.js": { headers: { "Content-Type": "text/javascript" }, body: mux },
      "/fixture-worker.js": { headers: { "Content-Type": "text/javascript" }, body:
        "onmessage = async ({data}) => { try { const r = await fetch(data); " +
        "postMessage(r.ok && (await r.arrayBuffer()).byteLength > 0); } catch { postMessage(false); } };" },
      [hls]: signed("application/vnd.apple.mpegurl", hlsBody),
      [dash]: signed("application/dash+xml", dashBody),
      [finite]: signed("video/x-flv", flv),
      [live]: { handler(_req, res) {
        res.writeHead(200, { "Content-Type": "video/x-flv", "Transfer-Encoding": "chunked",
          "Cache-Control": "no-store" });
        res.write(flv);
        res.end();
      } },
    },
  });
  const { port } = server.address();
  const base = `http://localhost:${port}`;
  const foreign = `http://127.0.0.1:${port}`;
  const alias = (resource, tag) => `${base}${resource}?sig=x%2Fy%2Bz&case=${tag}`;
  const topUrl = `${base}/top`;
  const otherUrl = `${base}/other`;

  // lib.mjs 的默认启动器不接受附加 Chromium 参数，单独启动隔离实例以自动确认测试权限。
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(ROOT, ".pw-browsers");
  const { chromium } = await import("playwright-core");
  context = await chromium.launchPersistentContext(path.join(tmp, "profile"), {
    headless: false, viewport: { width: 640, height: 920 }, downloadsPath,
    ignoreDefaultArgs: ["--disable-extensions"],
    ...(process.env.VD_BROWSER_CHANNEL ? { channel: process.env.VD_BROWSER_CHANNEL } : {}),
    args: [ `--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`,
      "--disable-features=DisableLoadExtensionCommandLineSwitch", "--auto-confirm-permissions=accept" ],
  });
  let worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 20000 });
  context.on("console", (event) => {
    if (event.text().startsWith("[fixture-webRequest] ")) console.log(event.text());
  });
  const popup = await openPopup(context, new URL(worker.url()).hostname);
  popup.setDefaultTimeout(15000);
  const cdp = await context.newCDPSession(popup);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsPath });
  const top = await context.newPage();
  const other = await context.newPage();
  await top.goto(topUrl);
  await other.goto(otherUrl);
  const switchView = async (page) => {
    await refreshFrom(popup, page);
    await popup.waitForFunction((url) => document.querySelector(".page-url")?.title === url, page.url());
  };
  const message = (payload) => popup.evaluate((value) => chrome.runtime.sendMessage(value), payload);
  const tabId = (url) => popup.evaluate(async (value) =>
    (await chrome.tabs.query({})).find((tab) => tab.url === value)?.id, url);
  const tabA = await tabId(topUrl);
  const tabB = await tabId(otherUrl);
  assert.ok(tabA && tabB && tabA !== tabB, "未建立两个独立 HTTP tab");
  const aggregate = async (id) => {
    const result = await message({ type: "GET_TAB_MEDIA", tabId: id });
    assert.ok(result && Object.hasOwn(result, "response"), JSON.stringify(result));
    if (result.response !== null) assert.equal(result.response.type, "VIDEOS_FOUND");
    return result.response;
  };
  const urlSet = async (id) => new Set((await aggregate(id))?.videos.map((v) => v.url));
  const waitMedia = (id, includes, excludes = []) => eventually(() => aggregate(id), (result) => {
    if (!result) return false;
    const urls = new Set(result.videos.map((v) => v.url));
    return includes.every((url) => urls.has(url)) && excludes.every((url) => !urls.has(url));
  }, `tab ${id} 预期包含 ${includes.join(", ")}，排除 ${excludes.join(", ")}`);
  const absent = async (id, urls) => {
    // 负断言不能把请求刚结束时的一次空快照当成通过；跨若干轮采样排除迟到项。
    for (let i = 0; i < 5; i++) {
      const found = await urlSet(id);
      for (const url of urls) assert.ok(!found.has(url), `tab ${id} 不应检测到 ${url}`);
      if (i < 4) await delay(250);
    }
  };
  const target = async () => (await message({ type: "GET_NETWORK_MEDIA_TARGET" })).tabId;
  const permission = () => popup.evaluate(() => chrome.permissions.contains({ permissions: ["webRequest"] }));
  // Popup 以标签页打开；不切走被测 tab，给实际按钮的 React 回调提供 CDP 用户手势。
  const networkButton = async (name) => {
    const button = popup.getByRole("button", { name, exact: true });
    await button.waitFor();
    assert.equal(await button.isEnabled(), true, `${name} 按钮不可用`);
    const result = await cdp.send("Runtime.evaluate", { userGesture: true, returnByValue: true,
      expression: `(() => {
        const button = [...document.querySelectorAll('button[aria-pressed]')]
          .find((element) => element.textContent.trim() === ${JSON.stringify(name)});
        if (!button || button.disabled) return false;
        button.click();
        return true;
      })()` });
    assert.equal(result.result.value, true, name);
  };
  const enable = async (page, id) => {
    await switchView(page);
    await networkButton("开启网络识别");
    await eventually(async () => ({ tabId: await target(), granted: await permission(),
      status: await popup.locator('[role="status"]').allTextContents() }),
    (state) => state.tabId === id && state.granted,
    "授权/启用（确认 Chromium 的 --auto-confirm-permissions 支持）");
    await popup.getByRole("button", { name: "关闭网络识别", exact: true }).waitFor();
  };
  const fetchFrom = async (page, url) => {
    const result = await page.evaluate(async (target) => {
      const r = await fetch(target);
      return { ok: r.ok, bytes: (await r.arrayBuffer()).byteLength };
    }, url);
    assert.ok(result.ok && result.bytes > 0, `测试页未实际请求媒体 ${url}`);
  };
  const card = (url) => popup.locator(".video-card").filter({
    has: popup.locator(`.video-url[title=${JSON.stringify(url)}]`),
  });

  stage = "frames";
  const frameUrl = `${foreign}/iframe.mp4?sig=frame%2B1`;
  const nextFrameUrl = `${foreign}/replacement.mp4?sig=frame%2B2`;
  const lateUrl = `${base}/shadow.mp4?sig=late%2B3`;
  const otherFile = `${base}/other.mp4`;
  await waitMedia(tabB, [otherFile]);
  await top.locator("#child").evaluate((frame, url) => { frame.src = url; }, `${foreign}/child`);
  const framed = await waitMedia(tabA, [frameUrl]);
  assert.equal(framed.pageUrl, topUrl);
  assert.equal(framed.pageTitle, topTitle);
  assert.deepEqual(framed.videos.find((v) => v.url === frameUrl)?.sources, ["video-element"]);
  await switchView(top);
  await card(frameUrl).waitFor();
  await top.locator("#late-host").evaluate((host, url) => {
    const root = host.attachShadow({ mode: "open" });
    const video = document.createElement("video");
    video.preload = "none";
    video.src = url;
    root.append(video);
  }, lateUrl);
  await waitMedia(tabA, [frameUrl, lateUrl]);
  await card(lateUrl).waitFor();
  await top.locator("#child").evaluate((frame, url) => { frame.src = url; }, `${foreign}/child-next`);
  await waitMedia(tabA, [nextFrameUrl, lateUrl], [frameUrl]);
  await top.locator("#child").evaluate((frame) => frame.remove());
  await waitMedia(tabA, [lateUrl], [frameUrl, nextFrameUrl]);
  await absent(tabA, [frameUrl, nextFrameUrl, otherFile]);
  check(stage, "跨 origin iframe 的嵌套根、晚建开放根、顶层元数据、帧替换及移除", true);

  stage = "ungranted";
  const beforeGrant = alias(hls, "before-grant");
  assert.equal(await permission(), false);
  assert.equal(await target(), null);
  await fetchFrom(top, beforeGrant);
  await absent(tabA, [beforeGrant]);
  assert.equal((await message({ type: "SET_TAB_NETWORK_MEDIA", tabId: tabA, enabled: true })).ok, false);
  assert.equal(await target(), null);
  await card(lateUrl).waitFor();
  check(stage, "未授权时不收集无后缀请求，且常规检测仍可用", true);

  stage = "permission";
  await enable(top, tabA);
  await absent(tabA, [beforeGrant]);
  const traceWebRequest = process.env.VD_TRACE_WEB_REQUEST === "1";
  if (traceWebRequest) {
    if (process.env.VD_RESTART_WORKER === "1") {
      const registrations = new Map();
      cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
        for (const version of versions) registrations.set(version.versionId, version);
      });
      await cdp.send("ServiceWorker.enable");
      const activeVersion = await eventually(() => [...registrations.values()].find((v) =>
        v.scriptURL === worker.url() && v.runningStatus === "running"), Boolean,
      "定位当前扩展 worker", 5000);
      await worker.evaluate(() => { globalThis.fixtureBeforeRestart = true; });
      await cdp.send("ServiceWorker.stopWorker", { versionId: activeVersion.versionId });
      await eventually(() => registrations.get(activeVersion.versionId)?.runningStatus,
        (status) => status === "stopped", "确认扩展 worker 停止", 5000);
      const restoredTarget = await target();
      worker = context.serviceWorkers().find((item) => item.url() === activeVersion.scriptURL) ?? worker;
      assert.equal(await worker.evaluate(() => globalThis.fixtureBeforeRestart), undefined,
        "没有获得重启后的 worker 全局上下文");
      console.log(`[fixture-restart] granted=${await permission()} target=${restoredTarget}`);
    }
    await worker.evaluate(({ origin, paths }) => {
      const filter = { urls: ["<all_urls>"] };
      globalThis.fixtureWebRequest = [];
      for (const phase of ["onBeforeRequest", "onHeadersReceived", "onCompleted"]) {
        chrome.webRequest[phase].addListener((details) => {
          if (new URL(details.url).origin !== origin ||
            !paths.includes(new URL(details.url).pathname)) return;
          const record = { phase,
            case: new URL(details.url).searchParams.get("case"),
            tabId: details.tabId, frameId: details.frameId, documentId: details.documentId ?? null,
            documentLifecycle: details.documentLifecycle ?? null, timeStamp: details.timeStamp,
            now: Date.now(), statusCode: details.statusCode ?? null,
            hasResponseHeaders: Array.isArray(details.responseHeaders),
            contentType: details.responseHeaders?.find((header) => header.name.toLowerCase() === "content-type")?.value ?? null,
          };
          globalThis.fixtureWebRequest.push(record);
          console.log("[fixture-webRequest] " + JSON.stringify(record));
        }, filter, phase === "onBeforeRequest" ? [] : ["responseHeaders"]);
      }
    }, { origin: base, paths: [hls, dash, finite] });
    console.log(`[fixture-network] permission=${await permission()} target=${await target()} now=${Date.now()}`,
      await worker.evaluate(async () => chrome.permissions.getAll()));
  }
  check(stage, "弹窗启用，已开始会话且不会补收启用前的请求", true);

  async function msePlayback(url, kind) {
    if (kind === "hls") await top.addScriptTag({ url: `${base}/mux.js` });
    const selector = `#mse-${kind}`;
    const observed = await top.evaluate(async ({ url, kind, selector }) => {
      async function bytes(target) {
        const response = await fetch(target);
        if (!response.ok) throw Error(`${response.status} ${target}`);
        return new Uint8Array(await response.arrayBuffer());
      }
      const video = document.createElement("video");
      video.id = selector.slice(1);
      video.muted = true;
      document.body.append(video);
      const media = new MediaSource();
      const opened = new Promise((resolve) => media.addEventListener("sourceopen", resolve, { once: true }));
      video.src = URL.createObjectURL(media);
      await opened;
      const text = new TextDecoder().decode(await bytes(url));
      const codec = kind === "hls" ? 'video/mp4; codecs="avc1.64001e,mp4a.40.2"' : 'audio/mp4; codecs="mp4a.40.2"';
      const buffer = media.addSourceBuffer(codec);
      const append = (data) => new Promise((resolve, reject) => {
        const failure = () => { buffer.removeEventListener("updateend", success); reject(Error("MSE append failed")); };
        const success = () => { buffer.removeEventListener("error", failure); resolve(); };
        buffer.addEventListener("error", failure, { once: true });
        buffer.addEventListener("updateend", success, { once: true });
        buffer.appendBuffer(data);
      });
      if (kind === "hls") {
        const tx = new window.muxjs.Transmuxer();
        for (const segment of text.split(/\r?\n/).filter((line) => line && !line.startsWith("#"))) {
          const data = [];
          const collect = (value) => data.push(value);
          tx.on("data", collect);
          tx.push(await bytes(new URL(segment, url)));
          tx.flush();
          tx.off("data", collect);
          if (!data.length) throw Error("HLS segment produced no fMP4");
          for (const { initSegment, data: chunk } of data) {
            const output = new Uint8Array(initSegment.length + chunk.length);
            output.set(initSegment);
            output.set(chunk, initSegment.length);
            await append(output);
          }
        }
      } else {
        const xml = new DOMParser().parseFromString(text, "application/xml");
        const representation = xml.querySelector("Representation");
        const template = xml.querySelector("SegmentTemplate");
        const id = representation.getAttribute("id");
        for (const segment of [template.getAttribute("initialization"), template.getAttribute("media")]) {
          const name = segment.replace("$RepresentationID$", id)
            .replace("$Number%05d$", template.getAttribute("startNumber").padStart(5, "0"));
          await append(await bytes(new URL(name, url)));
        }
      }
      media.endOfStream();
      await video.play();
      return { source: video.currentSrc, ranges: video.buffered.length };
    }, { url, kind, selector });
    assert.ok(observed.source.startsWith("blob:") && observed.ranges > 0, JSON.stringify(observed));
    await top.waitForFunction((s) => document.querySelector(s)?.currentTime > 0, selector, { timeout: 10000 });
    const played = await top.locator(selector).evaluate((video) => {
      video.pause();
      return { currentTime: video.currentTime, duration: video.duration };
    });
    return { ...observed, ...played };
  }

  const listDownloads = () => popup.evaluate(() => chrome.downloads.search({}));
  async function uiSave(url, kind) {
    await switchView(top);
    const item = card(url);
    await item.waitFor();
    const before = new Set((await listDownloads()).map((d) => d.id));
    await item.locator(".download-btn").first().click();
    if (kind === "hls") await item.locator(".hls-download-merge").click({ timeout: 45000 });
    if (kind === "dash") await item.locator('[data-dash-export="saved"]').waitFor({ timeout: 60000 });
    const found = await eventually(listDownloads, (all) => all.some((d) => !before.has(d.id) && d.state === "complete"),
      `等待 ${kind} 实际下载完成`, 60000);
    const [output, ...unexpected] = found.filter((d) => !before.has(d.id) && d.state === "complete");
    assert.equal(unexpected.length, 0, `下载产物不唯一：${JSON.stringify(found)}`);
    const relative = path.relative(downloadsPath, output.filename);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative) && output.exists,
      `产物不在测试下载目录：${JSON.stringify(output)}`);
    assert.ok(fs.statSync(output.filename).size > 0);
    return output.filename;
  }
  function verifyMedia(file, types) {
    const data = JSON.parse(execFileSync(executable("ffprobe"), ["-v", "error", "-show_streams",
      "-show_format", "-of", "json", file], { encoding: "utf8" }));
    assert.deepEqual(data.streams.map((stream) => stream.codec_type).sort(), types);
    assert.ok(Number(data.format.duration) > 0, `媒体时长无效：${file}`);
    execFileSync(executable("ffmpeg"), ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
  }

  const hlsUrl = alias(hls, "mse-hls");
  const dashUrl = alias(dash, "mse-dash");
  for (const [url, kind, types] of [[hlsUrl, "hls", ["audio", "video"]], [dashUrl, "dash", ["audio"]]]) {
    stage = kind;
    await top.bringToFront();
    const start = mediaResponses.length;
    const playback = await msePlayback(url, kind);
    const served = mediaResponses.slice(start);
    const requestedPath = new URL(url).pathname + new URL(url).search;
    const requested = served.find((response) => response.url === requestedPath && response.method === "GET");
    const evidence = { kind, playback, served, tabId: tabA, target: await target(), permission: await permission() };
    console.log(`[fixture-media] ${JSON.stringify(evidence)}`);
    if (traceWebRequest) {
      const snapshot = await worker.evaluate(() => globalThis.fixtureWebRequest);
      console.log(`[fixture-webRequest snapshot] ${JSON.stringify(snapshot)}`);
    }
    assert.equal(requested?.status, 200);
    assert.equal(requested?.bytes, (kind === "hls" ? hlsBody : dashBody).length);
    const result = await waitMedia(tabA, [url], [beforeGrant]);
    assert.equal(result.videos.find((v) => v.url === url)?.kind, kind);
    assert.ok(result.videos.every((v) => !v.url.startsWith("blob:")));
    const product = await uiSave(url, kind);
    assert.match(product, kind === "dash" ? /\.m4a$/i : /\.(?:ts|mp4)$/i);
    verifyMedia(product, types);
    assert.ok(requests.filter((req) => req.url === new URL(url).pathname + new URL(url).search && req.method === "GET").length >= 2,
      "扩展未使用原始带签名 URL 重新请求清单");
    check(stage, `真实 blob MSE ${kind.toUpperCase()} 播放、保留清单签名、经 UI 保存且可解码`, true, path.basename(product));
  }

  stage = "flv";
  const finiteUrl = alias(finite, "flv");
  const liveUrl = `${base}${live}?kind=chunked`;
  await fetchFrom(top, liveUrl);
  await fetchFrom(top, finiteUrl);
  const files = await waitMedia(tabA, [finiteUrl], [liveUrl]);
  assert.equal(files.videos.find((v) => v.url === finiteUrl)?.kind, "file");
  await absent(tabA, [liveUrl]);
  const flvProduct = await uiSave(finiteUrl, "flv");
  assert.equal(path.extname(flvProduct), ".flv");
  assert.deepEqual(fs.readFileSync(flvProduct), flv);
  verifyMedia(flvProduct, ["video"]);
  await card(liveUrl).waitFor({ state: "hidden" });
  check(stage, "无后缀有限 FLV UI 下载后字节一致；排除无长度的 .flv", true, path.basename(flvProduct));

  stage = "worker";
  const workerUrl = alias(hls, "dedicated-worker");
  const workerFetched = await top.evaluate((url) => new Promise((resolve, reject) => {
    const worker = new Worker("/fixture-worker.js");
    worker.onmessage = (event) => { worker.terminate(); resolve(event.data); };
    worker.onerror = (event) => { worker.terminate(); reject(Error(event.message)); };
    worker.postMessage(url);
  }), workerUrl);
  assert.equal(workerFetched, true);
  await absent(tabB, [workerUrl]);
  if ((await urlSet(tabA)).has(workerUrl)) {
    check(stage, "Chromium 可归属的 Worker 请求只进入目标标签页", true);
  } else {
    console.log("[SKIP] Worker 请求已发生且未串页；本次 Chromium 未产生可归属候选。");
  }

  stage = "two-tabs";
  const bIgnored = alias(hls, "tab-b-before-switch");
  await fetchFrom(other, bIgnored);
  await absent(tabB, [bIgnored, hlsUrl, dashUrl, finiteUrl, lateUrl]);
  await absent(tabA, [bIgnored, otherFile]);
  assert.equal(await target(), tabA);
  await enable(other, tabB);
  const bActive = alias(hls, "tab-b-active");
  const aIgnored = alias(hls, "tab-a-after-switch");
  await fetchFrom(top, aIgnored);
  await fetchFrom(other, bActive);
  await waitMedia(tabB, [bActive, otherFile], [bIgnored, aIgnored, hlsUrl]);
  await waitMedia(tabA, [lateUrl], [bActive, aIgnored, hlsUrl, dashUrl, finiteUrl]);
  await absent(tabA, [bActive, aIgnored, hlsUrl, dashUrl, finiteUrl]);
  await absent(tabB, [bIgnored, aIgnored, hlsUrl]);
  await card(bActive).waitFor();
  check(stage, "双标签请求不串页，切换目标仅新目标收集并清空旧网络候选", true);

  stage = "off";
  await switchView(other);
  await networkButton("关闭网络识别");
  await eventually(target, (id) => id === null, "关闭网络识别");
  await popup.getByRole("button", { name: "开启网络识别", exact: true }).waitFor();
  assert.equal(await permission(), true, "关闭会话不应撤销权限");
  const afterOff = alias(dash, "after-off");
  await fetchFrom(other, afterOff);
  await absent(tabB, [bActive, afterOff]);
  await waitMedia(tabB, [otherFile]);
  check(stage, "关闭开关清除候选并阻止后续收集，不影响常规检测", true);

  stage = "navigation";
  await enable(top, tabA);
  const beforeNav = alias(dash, "before-nav");
  await fetchFrom(top, beforeNav);
  await waitMedia(tabA, [beforeNav]);
  await top.goto(`${base}/nav`);
  await eventually(target, (id) => id === null, "跨文档导航结束识别");
  const afterNav = alias(dash, "after-nav");
  await fetchFrom(top, afterNav);
  await waitMedia(tabA, [`${base}/nav.mp4`], [beforeNav, lateUrl, afterNav]);
  await absent(tabA, [beforeNav, lateUrl, afterNav]);
  check(stage, "同标签跨文档导航清除旧 DOM/网络候选并结束识别", true);

  stage = "revocation";
  await enable(top, tabA);
  const beforeRevoke = alias(hls, "before-revoke");
  await fetchFrom(top, beforeRevoke);
  await waitMedia(tabA, [beforeRevoke]);
  assert.equal(await popup.evaluate(() => chrome.permissions.remove({ permissions: ["webRequest"] })), true);
  assert.equal(await permission(), false);
  await eventually(target, (id) => id === null, "撤销权限关闭网络识别");
  await popup.getByRole("button", { name: "开启网络识别", exact: true }).waitFor();
  const afterRevoke = alias(hls, "after-revoke");
  await fetchFrom(top, afterRevoke);
  await absent(tabA, [beforeRevoke, afterRevoke]);
  await waitMedia(tabA, [`${base}/nav.mp4`]);
  check(stage, "Chrome 撤权清除候选并阻止后续收集，不影响常规检测", true);
} catch (error) {
  check(stage, "验收中止", false, error.stack ?? String(error));
} finally {
  await context?.close();
  if (server) await closeServer(server);
  process.exitCode = finish(path.join(tmp, "report.json")) ? 1 : 0;
}
