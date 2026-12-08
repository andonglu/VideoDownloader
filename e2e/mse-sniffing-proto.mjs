/**
 * MSE 分片嗅探 / DNR 鉴权原型验证。
 *
 * 目标（见 .trae/documents/mse-sniffing-design-eval.md 第八节「原型」）：
 * 1. declarativeNetRequest 会话规则能否给扩展自身（Service Worker / Offscreen）的 fetch 补 Referer/Origin；
 * 2. webRequest.onCompleted 能否捕获 .m4s 的 206 响应与 Content-Range；
 * 3. 64 KiB 前缀 box 探测能否判定轨道类型/时长/编码/加密，sidx 能否展开为可下载范围；
 * 4. 真实 B 站（--bilibili）：匿名访问下扩展 fetch 与页面 fetch 的差异。
 *
 * 用法：
 *   node e2e/mse-sniffing-proto.mjs                      # 本地检查，Chrome + Edge
 *   node e2e/mse-sniffing-proto.mjs --browser chrome     # 只跑一个浏览器（chrome | msedge）
 *   node e2e/mse-sniffing-proto.mjs --bilibili           # Chrome 上追加真实 B 站检查
 *
 * 原型扩展位于 e2e/proto/mse-sniffing/，与生产扩展完全隔离，不修改生产版本。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchExtension, closeServer, createChecker } from "./lib.mjs";
import { probeBoxes } from "./proto/mse-sniffing/boxprobe.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DIST = path.join(ROOT, "e2e", "proto", "mse-sniffing");
const ARTIFACTS = path.join(ROOT, "e2e", "artifacts", "mse-sniffing");
const FIXTURES = path.join(ARTIFACTS, "fixtures");
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const PAGE_REFERER = "https://www.bilibili.com/";
const PAGE_ORIGIN = "https://www.bilibili.com";
const args = new Set(process.argv.slice(2));
const browsers = args.has("--browser")
  ? [process.argv[process.argv.indexOf("--browser") + 1]]
  : ["chrome", "msedge"];
const withBilibili = args.has("--bilibili");

fs.mkdirSync(FIXTURES, { recursive: true });

// ---------- 夹具 ----------
function ffmpeg(output, extra) {
  execFileSync(FFMPEG, ["-v", "error", "-y", ...extra, "-frag_duration", "1000000",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof+global_sidx", "-f", "mp4", output], { stdio: "inherit" });
}
ffmpeg(path.join(FIXTURES, "video.m4s"), ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24", "-t", "8",
  "-c:v", "libx264", "-profile:v", "main", "-pix_fmt", "yuv420p", "-g", "24", "-an"]);
ffmpeg(path.join(FIXTURES, "audio.m4s"), ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "8",
  "-c:a", "aac", "-b:a", "96k"]);
const videoBytes = fs.readFileSync(path.join(FIXTURES, "video.m4s"));
const audioBytes = fs.readFileSync(path.join(FIXTURES, "audio.m4s"));

// ---------- 本地服务器：Range/206 + Referer/Origin/Cookie 校验 ----------
const requests = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const record = {
    path: url.pathname,
    range: req.headers.range ?? null,
    referer: req.headers.referer ?? null,
    origin: req.headers.origin ?? null,
    cookie: req.headers.cookie ?? null,
    ua: req.headers["user-agent"] ?? null,
    status: 0,
  };
  requests.push(record);
  res.setHeader("Cache-Control", "no-store");
  const finish = (status, headers, body) => {
    record.status = status;
    res.writeHead(status, headers);
    res.end(body);
  };
  if (url.pathname === "/meta") {
    finish(200, { "content-type": "application/json" }, JSON.stringify({
      videoBytes: videoBytes.length,
      videoCodec: probeBoxes(videoBytes.subarray(0, 65536)).tracks[0]?.codecString ?? "avc1.4d401e",
    }));
    return;
  }
  if (url.pathname === "/echo") {
    finish(200, { "content-type": "application/json" }, JSON.stringify({
      referer: record.referer, origin: record.origin, cookie: record.cookie, ua: record.ua,
    }));
    return;
  }
  if (url.pathname === "/page.html") {
    finish(200, { "content-type": "text/html; charset=utf-8" }, PAGE_HTML);
    return;
  }
  const route = {
    "/public.m4s": { file: videoBytes, type: "video/iso.segment" },
    "/public-audio.m4s": { file: audioBytes, type: "audio/mp4" },
    "/no-range.m4s": { file: videoBytes, type: "video/iso.segment", ignoreRange: true },
    "/private-referer.m4s": { file: videoBytes, type: "video/iso.segment", need: ["referer"] },
    "/private-origin.m4s": { file: videoBytes, type: "video/iso.segment", need: ["referer", "origin"] },
    "/private-cookie.m4s": { file: videoBytes, type: "video/iso.segment", need: ["referer", "cookie"] },
  }[url.pathname];
  if (!route) {
    finish(404, { "content-type": "text/plain" }, "Not Found");
    return;
  }
  if (route.need?.includes("referer") && record.referer !== PAGE_REFERER) {
    finish(403, { "content-type": "text/plain" }, "missing referer");
    return;
  }
  if (route.need?.includes("origin") && record.origin !== PAGE_ORIGIN) {
    finish(412, { "content-type": "text/plain" }, "precondition failed (origin)");
    return;
  }
  if (route.need?.includes("cookie") && !/(^|;\s*)SESSDATA=/.test(record.cookie ?? "")) {
    finish(403, { "content-type": "text/plain" }, "login required");
    return;
  }
  const total = route.file.length;
  const base = { "content-type": route.type, "accept-ranges": "bytes" };
  const match = route.ignoreRange ? null : /^bytes=(\d*)-(\d*)$/.exec(record.range ?? "");
  if (record.range && !match && !route.ignoreRange) {
    finish(416, { ...base, "content-range": `bytes */${total}` }, "");
    return;
  }
  if (!match) {
    finish(200, { ...base, "content-length": String(total) }, route.file);
    return;
  }
  const start = match[1] === "" ? total - Number(match[2]) : Number(match[1]);
  const end = match[1] === "" ? total - 1 : Math.min(Number(match[2]), total - 1);
  if (start > end || start >= total) {
    finish(416, { ...base, "content-range": `bytes */${total}` }, "");
    return;
  }
  const chunk = route.file.subarray(start, end + 1);
  record.contentRange = `bytes ${start}-${end}/${total}`;
  finish(206, {
    ...base,
    "content-range": record.contentRange,
    "content-length": String(chunk.length),
  }, chunk);
});

const PAGE_HTML = `<!doctype html><meta charset="utf-8"><title>MSE proto page</title>
<video id="v" muted autoplay playsinline controls width="320"></video><pre id="status">init</pre>
<script>
(async () => {
  const setStatus = (text) => { document.getElementById('status').textContent = text; window.__status = text; };
  document.cookie = 'SESSDATA=proto; path=/';
  try {
    // 1. 模拟播放器：分三次 Range 取整条轨道（前缀 / 中段 / 尾段）
    const meta = await (await fetch('/meta')).json();
    const total = meta.videoBytes;
    for (const [start, end] of [[0, 65535], [65536, 393215], [393216, total - 1]]) {
      const response = await fetch('/public.m4s', { headers: { Range: 'bytes=' + start + '-' + end } });
      setStatus('fetch ' + start + '-' + end + ' -> ' + response.status);
      await response.arrayBuffer();
    }
    // 2. 真正走 MSE 播放，确认夹具是可以 SourceBuffer 追加的分片流
    const mediaSource = new MediaSource();
    const video = document.getElementById('v');
    video.src = URL.createObjectURL(mediaSource);
    await new Promise((resolve) => mediaSource.addEventListener('sourceopen', resolve, { once: true }));
    const codec = 'video/mp4; codecs="' + meta.videoCodec + '"';
    const supported = MediaSource.isTypeSupported(codec);
    if (!supported) throw new Error('unsupported codec ' + codec);
    const buffer = mediaSource.addSourceBuffer(codec);
    const full = await (await fetch('/public.m4s')).arrayBuffer();
    buffer.appendBuffer(full);
    await new Promise((resolve, reject) => {
      buffer.addEventListener('updateend', resolve, { once: true });
      buffer.addEventListener('error', () => reject(new Error('append error')), { once: true });
    });
    mediaSource.endOfStream();
    await video.play().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 1500));
    setStatus('played codec=' + codec + ' t=' + video.currentTime.toFixed(2) + ' rs=' + video.readyState);
  } catch (error) {
    setStatus('error ' + error);
  }
})();
</script>`;

// ---------- 工具 ----------
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function httpRange(base, file, range, headers = {}) {
  const response = await fetch(`${base}${file}`, { headers: { ...headers, ...(range ? { Range: range } : {}) } });
  return { status: response.status, contentRange: response.headers.get("content-range"), bytes: new Uint8Array(await response.arrayBuffer()) };
}

/** Node 侧：64 KiB 前缀探测 → sidx 展开 → 按 Range 取回 → 校验每个引用以 moof 开头 */
async function verifySidxAssembly(base, checker, file, label) {
  const prefix = await httpRange(base, file, "bytes=0-65535");
  const probe = probeBoxes(prefix.bytes);
  checker.check(`node-${label}-prefix-206`, `${label}：前缀 Range 请求返回 206`, prefix.status === 206, `${prefix.contentRange}`);
  checker.check(`node-${label}-probe-track`, `${label}：前缀探测识别轨道类型、编码与 codec 字符串`,
    probe.tracks.length === 1 && probe.tracks[0].kind === label && (label === "audio" ? probe.tracks[0].codec === "mp4a" : /^avc1\.[0-9a-f]{6}$/.test(probe.tracks[0].codecString ?? "")),
    JSON.stringify(probe.tracks));
  checker.check(`node-${label}-probe-sidx`, `${label}：前缀探测定位 sidx 且引用表完整`,
    !!probe.sidx && probe.sidx.complete && probe.sidx.referenceCount > 0,
    probe.sidx ? `refs=${probe.sidx.referenceCount} timescale=${probe.sidx.timescale} dur=${probe.sidx.durationSeconds}s firstOffset=${probe.sidx.firstOffset}` : "no sidx");
  checker.check(`node-${label}-not-encrypted`, `${label}：未发现加密标志`, probe.encrypted === false);
  if (!probe.sidx) return probe;
  const parts = [];
  let allMoof = true;
  for (const reference of probe.sidx.references) {
    const chunk = await httpRange(base, file, `bytes=${reference.range.start}-${reference.range.end}`);
    allMoof &&= chunk.status === 206 && String.fromCharCode(...chunk.bytes.subarray(4, 8)) === "moof";
    parts.push(chunk.bytes);
  }
  const media = Buffer.concat(parts);
  checker.check(`node-${label}-sidx-moof`, `${label}：sidx 每个引用范围都以 moof 开头`, allMoof);
  checker.check(`node-${label}-sidx-size`, `${label}：按 sidx 取回的字节数与引用表一致`, media.length === probe.sidx.referencedSize,
    `${media.length} vs ${probe.sidx.referencedSize}`);
  const init = prefix.bytes.subarray(0, probe.sidx.boxStart + probe.sidx.boxSize);
  const source = file === "/public.m4s" ? videoBytes : audioBytes;
  const expected = source.subarray(0, init.length + probe.sidx.referencedSize);
  checker.check(`node-${label}-sidx-equal`, `${label}：init+sidx+媒体段拼接与源文件逐字节一致`,
    Buffer.concat([init, media]).equals(expected), `sha256=${sha256(Buffer.concat([init, media]))}`);
  return probe;
}

/** 找到原型扩展的 Service Worker，并在其休眠后自动重取 */
async function connect(context, extensionId) {
  const find = () => context.serviceWorkers().find((worker) => worker.url().startsWith(`chrome-extension://${extensionId}/`));
  const call = async (command) => {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await find().evaluate((cmd) => self.protoHandle(cmd), command);
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    throw lastError;
  };
  return { call };
}

/** 等待服务器收到满足条件的请求 */
async function seenRequest(predicate, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const hit = requests.find(predicate);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

// ---------- 单浏览器检查 ----------
async function runBrowser(channel, checker) {
  const header = `【${channel}】`;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://localhost:${server.address().port}`;
  console.log(`\n${header} 本地服务器 ${base}`);

  // Node 侧先用服务器验证夹具与 sidx 展开，确保后面的浏览器失败不是夹具问题
  await verifySidxAssembly(base, checker, "/public.m4s", "video");
  await verifySidxAssembly(base, checker, "/public-audio.m4s", "audio");
  checker.check("node-auth-blocked", "Node 直接请求私有路由被拒绝（缺 Referer 403、缺 Origin 412）",
    (await httpRange(base, "/private-referer.m4s", "bytes=0-1023")).status === 403 &&
      (await httpRange(base, "/private-origin.m4s", "bytes=0-1023", { Referer: PAGE_REFERER })).status === 412);
  requests.length = 0;

  let context;
  let call;
  const profileDir = fs.mkdtempSync(path.join(ARTIFACTS, `profile-${channel}-`));
  try {
    ({ context } = await launchExtension({
      dist: DIST,
      browsersPath: path.join(ROOT, ".pw-browsers"),
      userDataDir: profileDir,
      channel: channel === "chromium" ? undefined : channel,
    }));
    const extensionId = context.serviceWorkers()[0]?.url().match(/chrome-extension:\/\/([a-z]+)\//)?.[1];
    ({ call } = await connect(context, extensionId));
    const version = context.browser()?.version();
    console.log(`${header} 浏览器 ${version ?? "?"}，扩展 ${extensionId}`);

    const env = await call({ type: "ENV" });
    checker.check(`${channel}-env`, `${header} 扩展可用（DNR / webRequest / offscreen）`,
      env.dnr && env.webRequest && env.offscreen, JSON.stringify(env));

    const rule = (id, condition) => ({
      id,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "Referer", operation: "set", value: PAGE_REFERER },
          { header: "Origin", operation: "set", value: PAGE_ORIGIN },
        ],
      },
      condition,
    });
    const core = { requestDomains: ["localhost"] };
    const ruleInitiator = rule(1, { ...core, initiatorDomains: [extensionId], resourceTypes: ["xmlhttprequest"] });
    const range = { range: "bytes=0-65535", probeBytes: 65536 };

    // --- DNR：无规则基线 ---
    const baseline = await call({ type: "FETCH_SW", url: `${base}/private-referer.m4s`, ...range });
    checker.check(`${channel}-dnr-baseline-403`, `${header} 无规则：SW fetch 私有路由被 403`, baseline.status === 403, `status=${baseline.status}`);
    const echoBefore = JSON.parse((await call({ type: "FETCH_SW", url: `${base}/echo`, bodyBytes: 4096 })).bodyText);
    checker.check(`${channel}-dnr-baseline-headers`, `${header} 无规则：SW fetch 不带 Referer/Origin`, echoBefore.referer === null && echoBefore.origin === null, JSON.stringify(echoBefore));

    // --- DNR：规则 A（initiatorDomains + resourceTypes）---
    const setA = await call({ type: "DNR_SET", rules: [ruleInitiator] });
    checker.check(`${channel}-dnr-rule-a-accepted`, `${header} 规则 A（initiatorDomains=[runtime.id]）被接受`, setA.ok, setA.error ?? "");
    const swReferer = await call({ type: "FETCH_SW", url: `${base}/private-referer.m4s`, ...range });
    checker.check(`${channel}-dnr-a-sw-referer`, `${header} 规则 A：SW fetch 私有 Referer 路由返回 206`, swReferer.status === 206, `status=${swReferer.status}`);
    const swOrigin = await call({ type: "FETCH_SW", url: `${base}/private-origin.m4s`, ...range });
    checker.check(`${channel}-dnr-a-sw-origin`, `${header} 规则 A：SW fetch 私有 Origin 路由返回 206`, swOrigin.status === 206, `status=${swOrigin.status}`);
    const swEcho = await call({ type: "FETCH_SW", url: `${base}/echo`, bodyBytes: 4096 });
    const swEchoBody = swEcho.bodyText ? JSON.parse(swEcho.bodyText) : {};
    checker.check(`${channel}-dnr-a-sw-headers`, `${header} 规则 A：服务器看到 SW fetch 带指定 Referer 与 Origin`,
      swEchoBody.referer === PAGE_REFERER && swEchoBody.origin === PAGE_ORIGIN, JSON.stringify(swEchoBody));
    const offOrigin = await call({ type: "FETCH_OFFSCREEN", url: `${base}/private-origin.m4s`, ...range });
    checker.check(`${channel}-dnr-a-offscreen`, `${header} 规则 A：Offscreen fetch 私有路由返回 206`, offOrigin.status === 206, `status=${offOrigin.status} ctx=${offOrigin.context}`);
    const matched = await call({ type: "DNR_TEST", url: `${base}/private-origin.m4s`, resourceType: "xmlhttprequest", initiator: `chrome-extension://${extensionId}` });
    checker.check(`${channel}-dnr-a-test-match`, `${header} testMatchOutcome：规则 A 命中扩展发起的请求`, matched.ok && matched.matchedRules?.includes(1), JSON.stringify(matched));
    const swPublic = await call({ type: "FETCH_SW", url: `${base}/public.m4s`, ...range });
    checker.check(`${channel}-dnr-a-sw-probe`, `${header} 规则 A：SW fetch 公共路由 206 且前缀探测得到 sidx`,
      swPublic.status === 206 && !!swPublic.probe?.sidx && swPublic.totalBytes === videoBytes.length,
      `status=${swPublic.status} total=${swPublic.totalBytes} sidx=${swPublic.probe?.sidx ? `refs=${swPublic.probe.sidx.referenceCount}` : "none"}`);
    const offProbe = await call({ type: "FETCH_OFFSCREEN", url: `${base}/public-audio.m4s`, ...range });
    checker.check(`${channel}-dnr-a-offscreen-probe`, `${header} 规则 A：Offscreen fetch 音频轨 206 且识别 soun/mp4a`,
      offProbe.status === 206 && offProbe.probe?.tracks?.[0]?.kind === "audio" && offProbe.probe?.tracks?.[0]?.codec === "mp4a",
      JSON.stringify(offProbe.probe?.tracks));
    const noRange = await call({ type: "FETCH_SW", url: `${base}/no-range.m4s`, ...range });
    checker.check(`${channel}-server-ignores-range`, `${header} 服务器忽略 Range 时返回 200（下载层应判不支持）`, noRange.status === 200 && noRange.totalBytes == null, `status=${noRange.status}`);

    // --- Cookie：页面写入的 Cookie 能否随扩展 fetch 发送 ---
    const page = await context.newPage();
    await page.goto(`${base}/page.html`);
    const cookieFetch = await call({ type: "FETCH_SW", url: `${base}/private-cookie.m4s`, ...range });
    checker.check(`${channel}-cookie-include`, `${header} 规则 A：页面写入 SESSDATA 后 SW fetch(credentials:include) 带 Cookie 返回 206`,
      cookieFetch.status === 206, `status=${cookieFetch.status}`);

    // --- 嗅探：页面播放产生的 .m4s 请求 ---
    await call({ type: "CLEAR_CANDIDATES" });
    const playback = await context.newPage();
    await playback.goto(`${base}/page.html`);
    await playback.waitForFunction(() => window.__status && /^played|^error/.test(window.__status), null, { timeout: 20000 }).catch(() => {});
    const pageStatus = await playback.evaluate(() => window.__status);
    checker.check(`${channel}-page-mse-played`, `${header} 夹具可在页面 MSE 中播放`, /^played/.test(pageStatus ?? ""), pageStatus);
    await playback.waitForTimeout(500);
    const candidates = await call({ type: "CANDIDATES" });
    const sniffed = candidates.find((candidate) => candidate.url === `${base}/public.m4s`);
    checker.check(`${channel}-sniff-captured`, `${header} webRequest.onCompleted 捕获到页面 .m4s 请求`, !!sniffed, `candidates=${candidates.length}`);
    checker.check(`${channel}-sniff-206`, `${header} 捕获记录包含 206 与 Content-Range 总长度`,
      !!sniffed && sniffed.statuses.includes(206) && sniffed.totalBytes === videoBytes.length,
      sniffed ? `statuses=${sniffed.statuses} range=${sniffed.contentRange}` : "");
    checker.check(`${channel}-sniff-range`, `${header} 捕获记录包含播放器请求的 Range 头`, !!sniffed?.requestRange, sniffed?.requestRange ?? "");
    checker.check(`${channel}-sniff-extra-headers`, `${header} responseHeaders 与 extraHeaders 两种 opt 均可见 Content-Range`,
      !!sniffed?.contentRange && !!sniffed?.extraHeaderNames?.includes("content-range"),
      `responseHeaders opt: ${sniffed?.contentRange ?? "none"}; extraHeaders opt: ${JSON.stringify(sniffed?.extraHeaderNames ?? [])}`);
    const serverReferer = await seenRequest((entry) => entry.path === "/private-referer.m4s" && entry.status === 206);
    checker.check(`${channel}-dnr-a-server-side`, `${header} 服务器侧确认规则 A 请求携带 Referer=${PAGE_REFERER} 与 Origin=${PAGE_ORIGIN}`,
      serverReferer?.referer === PAGE_REFERER && serverReferer?.origin === PAGE_ORIGIN, JSON.stringify(serverReferer));

    // --- DNR：规则 B（不限定 initiatorDomains）是否泄漏到页面请求 ---
    await call({ type: "DNR_CLEAR" });
    await call({ type: "DNR_SET", rules: [rule(2, { ...core, resourceTypes: ["xmlhttprequest"] })] });
    const swNoInitiator = await call({ type: "FETCH_SW", url: `${base}/private-origin.m4s`, ...range });
    checker.check(`${channel}-dnr-b-sw`, `${header} 规则 B（无 initiatorDomains）：SW fetch 206`, swNoInitiator.status === 206, `status=${swNoInitiator.status}`);
    requests.length = 0;
    const pageEcho = await playback.evaluate(async () => (await fetch("/echo")).json());
    checker.check(`${channel}-dnr-b-page-leak`, `${header} 规则 B：页面自己的请求也被改写（应限定 initiatorDomains）`,
      pageEcho.referer === PAGE_REFERER, JSON.stringify(pageEcho));

    // --- DNR：规则 C（不限定 resourceTypes）---
    await call({ type: "DNR_CLEAR" });
    await call({ type: "DNR_SET", rules: [rule(3, { ...core, initiatorDomains: [extensionId] })] });
    const swNoTypes = await call({ type: "FETCH_SW", url: `${base}/private-origin.m4s`, ...range });
    checker.check(`${channel}-dnr-c-sw`, `${header} 规则 C（无 resourceTypes）：SW fetch 206`, swNoTypes.status === 206, `status=${swNoTypes.status}`);

    // --- 清理规则后再次 403（证明生效的确实是规则）---
    await call({ type: "DNR_CLEAR" });
    const cleared = await call({ type: "FETCH_SW", url: `${base}/private-referer.m4s`, ...range });
    checker.check(`${channel}-dnr-cleared-403`, `${header} 清除规则后 SW fetch 回到 403`, cleared.status === 403, `status=${cleared.status}`);

    if (withBilibili && channel === "chrome") {
      await runBilibili(context, call, checker, extensionId);
    }
  } finally {
    await call?.({ type: "DNR_CLEAR" }).catch(() => {});
    await context?.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    // 清理临时 profile（浏览器可能仍占用个别文件，失败不影响结果）
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

// ---------- 真实 B 站 ----------
async function runBilibili(context, call, checker, extensionId) {
  const header = "【B 站】";
  const page = await context.newPage();
  let candidates = [];
  try {
    await page.goto("https://www.bilibili.com/video/BV1Js411o76u", { waitUntil: "domcontentloaded", timeout: 60000 });
    await call({ type: "CLEAR_CANDIDATES" });
    // 触发播放与多次 seek，让播放器发出多段 Range 请求
    await page.mouse.click(200, 400).catch(() => {});
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("ArrowRight").catch(() => {});
      await page.waitForTimeout(1500);
    }
    await page.waitForTimeout(4000);
    candidates = (await call({ type: "CANDIDATES" })).filter((candidate) => /\.m4s(\?|$)/.test(candidate.url));
    const hosts = [...new Set(candidates.map((candidate) => new URL(candidate.url).host))];
    console.log(`${header} 捕获 .m4s ${candidates.length} 条，host=${hosts.join(",")}`);
    for (const candidate of candidates) {
      console.log(`  ${candidate.url.slice(0, 110)} status=${candidate.statuses} range=${candidate.contentRange} type=${candidate.contentType} reqRange=${candidate.requestRange}`);
    }
    checker.check("bili-captured", `${header} 捕获到 .m4s 206 响应`, candidates.some((c) => c.statuses.includes(206)), `count=${candidates.length}`);
    checker.check("bili-has-total", `${header} 捕获记录带 Content-Range 总长度`, candidates.some((c) => c.totalBytes > 1024 * 1024),
      candidates.map((c) => c.totalBytes).join(","));

    const video = candidates.filter((c) => c.totalBytes).sort((a, b) => b.totalBytes - a.totalBytes)[0];
    if (!video) return;
    const url = video.url;
    const host = new URL(url).hostname; // DNR requestDomains 不接受端口
    const probeRange = { probeBytes: 65536 };

    const inPage = await page.evaluate(async (url) => {
      const response = await fetch(url, { headers: { Range: "bytes=0-65535" } });
      return { status: response.status, contentRange: response.headers.get("content-range"), cors: response.type };
    }, url).catch((error) => ({ error: String(error) }));
    checker.check("bili-page-fetch", `${header} 页面上下文 fetch 同一 .m4s 返回 206`, inPage.status === 206, JSON.stringify(inPage));

    const noRule = await call({ type: "FETCH_SW", url, ...probeRange });
    checker.check("bili-ext-baseline", `${header} 无规则：扩展 fetch .m4s（预期 403）`, noRule.status === 403, `status=${noRule.status}`);

    const rules = (condition, id) => [{ id, priority: 1, action: { type: "modifyHeaders", requestHeaders: [
      { header: "Referer", operation: "set", value: PAGE_REFERER },
      { header: "Origin", operation: "set", value: PAGE_ORIGIN },
    ] }, condition }];
    await call({ type: "DNR_SET", rules: rules({ requestDomains: [host], initiatorDomains: [extensionId], resourceTypes: ["xmlhttprequest"] }, 11) });
    const withRule = await call({ type: "FETCH_SW", url, ...probeRange });
    checker.check("bili-ext-dnr", `${header} DNR(Referer+Origin)：扩展 fetch .m4s 返回 206`, withRule.status === 206, `status=${withRule.status} total=${withRule.totalBytes}`);
    if (withRule.probe) {
      console.log(`${header} 前缀探测：${JSON.stringify({ ftyp: withRule.probe.ftypBrand, boxes: withRule.probe.boxes, tracks: withRule.probe.tracks, sidx: withRule.probe.sidx && { refs: withRule.probe.sidx.referenceCount, complete: withRule.probe.sidx.complete, dur: withRule.probe.sidx.durationSeconds, mediaRange: withRule.probe.sidx.mediaRange }, encrypted: withRule.probe.encrypted })}`);
    }
    checker.check("bili-probe-sidx", `${header} 64 KiB 前缀可判定轨道且定位 sidx`, !!withRule.probe?.sidx && withRule.probe.tracks[0]?.kind === "video", JSON.stringify(withRule.probe?.tracks ?? null));
    const offscreen = await call({ type: "FETCH_OFFSCREEN", url, ...probeRange });
    checker.check("bili-offscreen-dnr", `${header} DNR 对 Offscreen fetch 同样生效`, offscreen.status === 206, `status=${offscreen.status}`);

    await call({ type: "DNR_CLEAR" });
    await call({ type: "DNR_SET", rules: [{ id: 12, priority: 1, action: { type: "modifyHeaders", requestHeaders: [{ header: "Referer", operation: "set", value: PAGE_REFERER }] }, condition: { requestDomains: [host], initiatorDomains: [extensionId], resourceTypes: ["xmlhttprequest"] } }] });
    const refererOnly = await call({ type: "FETCH_SW", url, ...probeRange });
    checker.check("bili-ext-referer-only", `${header} 仅 Referer（不带 Origin）：扩展 fetch .m4s 返回 206`, refererOnly.status === 206, `status=${refererOnly.status}`);

    const audio = candidates.find((c) => c.totalBytes && c.totalBytes < video.totalBytes * 0.5 && c.url !== url);
    if (audio) {
      // 音视频轨可能来自不同 CDN 主机：规则必须覆盖各自主机，否则音频轨会被 403
      const audioHost = new URL(audio.url).hostname;
      await call({ type: "DNR_CLEAR" });
      await call({ type: "DNR_SET", rules: rules({ requestDomains: [audioHost], initiatorDomains: [extensionId], resourceTypes: ["xmlhttprequest"] }, 13) });
      const audioResult = await call({ type: "FETCH_SW", url: audio.url, ...probeRange });
      checker.check("bili-audio-probe", `${header} 音频轨（主机 ${audioHost}）前缀识别为 soun`,
        audioResult.status === 206 && audioResult.probe?.tracks?.[0]?.kind === "audio",
        `status=${audioResult.status} total=${audioResult.totalBytes} tracks=${JSON.stringify(audioResult.probe?.tracks ?? null)} sidx=${audioResult.probe?.sidx ? audioResult.probe.sidx.referenceCount : "none"}`);
    }
  } catch (error) {
    checker.check("bili-run", `${header} 真实站点检查完成`, false, String(error));
  } finally {
    await call({ type: "DNR_CLEAR" }).catch(() => {});
    await page.close().catch(() => {});
  }
}

// ---------- 主流程 ----------
const checker = createChecker();
for (const channel of browsers) {
  try {
    await runBrowser(channel, checker);
  } catch (error) {
    checker.check(`${channel}-run`, `【${channel}】检查流程完成`, false, String(error?.stack ?? error));
  }
}
const reportPath = path.join(ARTIFACTS, `report-${browsers.join("+")}${withBilibili ? "+bili" : ""}.json`);
const failed = checker.finish(reportPath);
process.exit(failed ? 1 : 0);
