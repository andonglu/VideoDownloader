#!/usr/bin/env node
/**
 * V0.2.5-D3-A 真实媒体测试服务器（只读）。
 *
 * 为 `e2e/media/samples/` 下的真实 HLS 素材提供 HTTP 访问，具备：
 * - 正确的 MIME 类型（.m3u8 / .ts / .m4s / .mp4 / .bin ...）；
 * - HTTP Range 请求（206 + Content-Range + Accept-Ranges）；
 * - HEAD（与 GET 相同的响应头，不写正文）；
 * - 请求计数（便于断言「恢复/合并/导出不会重复下载分片」）；
 * - 故障注入（模拟失败、超时挂起、延迟）；
 * - AES-128 密钥文件（key.bin，application/octet-stream）服务。
 *
 * 服务器**只读**素材：不写入、不修改 samples/ 下任何文件。
 *
 * 作为模块：
 *   const { server, stats, close } = await startMediaServer({ port, faults });
 * 直接运行：
 *   node e2e/media/server.mjs [port]
 * 控制端点：
 *   GET  /__stats   当前计数 / 故障触发情况
 *   POST /__reset   清零计数
 *   GET  /__health  存活探测
 *
 * 注意：本模块与 `e2e/lib.mjs` 的合成素材静态服务器相互独立，互不影响。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.join(HERE, "samples");

const MIME = {
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".m4s": "video/mp4",
  ".mp4": "video/mp4",
  ".bin": "application/octet-stream",
  ".key": "application/octet-stream",
  ".json": "application/json; charset=utf-8",
};

/** 解析 `Range: bytes=a-b` / `bytes=a-` / `bytes=-n`，返回闭区间；非法返回 "invalid" */
export function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());

  if (!match) return "invalid";

  const [, rawStart, rawEnd] = match;

  if (rawStart === "" && rawEnd === "") return "invalid";

  if (rawStart === "") {
    const length = Number(rawEnd);
    if (length === 0) return "invalid";
    const start = Math.max(0, size - length);
    const end = size - 1;
    // 空文件后缀范围会得到 {start:0,end:-1}，必须视为非法
    if (start >= size || start > end) return "invalid";
    return { start, end };
  }

  const start = Number(rawStart);
  const end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);

  if (start >= size || start > end) return "invalid";

  return { start, end };
}

/**
 * 启动只读媒体服务器。
 *
 * @param {object} [options]
 * @param {number} [options.port] 端口，默认 8099
 * @param {string} [options.root] 素材根目录，默认 e2e/media/samples
 * @param {string} [options.prefix] URL 前缀，默认 "/samples"
 * @param {object} [options.faults] 故障规则，键为 URL（"*" 表示全部路径）
 *   规则字段：{ fail?: number, status?: number, hang?: number, delayMs?: number }
 *   - fail：前 N 次请求返回 status（默认 503）后恢复正常；
 *   - hang：前 N 次请求不返回任何响应（客户端超时）；
 *   - delayMs：每次响应前延迟毫秒数。
 */
export async function startMediaServer({
  port = 8099,
  root = DEFAULT_ROOT,
  prefix = "/samples",
  faults = {},
} = {}) {
  const state = {
    requests: 0,
    hits: {},
    faultsTriggered: {},
  };

  // 规则计数在启动时克隆，避免污染调用方传入的对象
  const ruleState = new Map(
    Object.entries(faults).map(([key, rule]) => [
      key,
      { ...rule, failed: 0, hung: 0 },
    ])
  );

  function pickFault(url) {
    return ruleState.get(url) ?? ruleState.get("*");
  }

  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? "/").split("?")[0]);

    if (url === "/__health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end('{"ok":true}\n');
      return;
    }

    if (url === "/__stats") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(state, null, 2) + "\n");
      return;
    }

    if (url === "/__reset") {
      state.requests = 0;
      state.hits = {};
      state.faultsTriggered = {};
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end('{"ok":true}\n');
      return;
    }

    if (!url.startsWith(`${prefix}/`)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found\n");
      return;
    }

    const file = path.join(root, url.slice(prefix.length + 1));

    if (!path.resolve(file).startsWith(path.resolve(root))) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden\n");
      return;
    }

    state.requests += 1;
    state.hits[url] = (state.hits[url] ?? 0) + 1;

    const fault = pickFault(url);

    if (fault?.hang && fault.hung < fault.hang) {
      fault.hung += 1;
      state.faultsTriggered[url] = (state.faultsTriggered[url] ?? 0) + 1;
      // 故意不响应：模拟超时
      return;
    }

    if (fault?.fail && fault.failed < fault.fail) {
      fault.failed += 1;
      state.faultsTriggered[url] = (state.faultsTriggered[url] ?? 0) + 1;
      res.writeHead(fault.status ?? 503, {
        "content-type": "text/plain; charset=utf-8",
      });
      res.end(`Injected failure #${fault.failed}\n`);
      return;
    }

    fs.stat(file, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not Found\n");
        return;
      }

      const send = () => {
        const type =
          MIME[path.extname(file).toLowerCase()] ??
          "application/octet-stream";

        const range =
          req.headers.range === undefined
            ? null
            : parseRange(req.headers.range, stat.size);

        if (range === "invalid") {
          res.writeHead(416, {
            "content-type": "text/plain; charset=utf-8",
            "content-range": `bytes */${stat.size}`,
            "accept-ranges": "bytes",
          });
          res.end("Range Not Satisfiable\n");
          return;
        }

        const isHead = req.method === "HEAD";

        if (range) {
          const length = range.end - range.start + 1;

          res.writeHead(206, {
            "content-type": type,
            "content-length": String(length),
            "content-range": `bytes ${range.start}-${range.end}/${stat.size}`,
            "accept-ranges": "bytes",
          });
          if (isHead) {
            res.end();
            return;
          }
          fs.createReadStream(file, {
            start: range.start,
            end: range.end,
          }).pipe(res);
          return;
        }

        res.writeHead(200, {
          "content-type": type,
          "content-length": String(stat.size),
          "accept-ranges": "bytes",
        });
        if (isHead) {
          res.end();
          return;
        }
        fs.createReadStream(file).pipe(res);
      };

      if (fault?.delayMs) {
        setTimeout(send, fault.delayMs);
      } else {
        send();
      }
    });
  });

  await new Promise((resolve) => server.listen(port, resolve));

  return {
    server,
    stats: state,
    faults: ruleState,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// 直接运行：起服务并保持存活，便于手工用 VLC / 浏览器播放
const invokedDirectly = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;

if (invokedDirectly) {
  const port = Number(process.argv[2] ?? 8099);
  const { close } = await startMediaServer({ port });
  const base = `http://localhost:${port}/samples`;

  console.log("D3-A 媒体测试服务器已启动：");
  console.log(`  s1 TS          ${base}/s1-ts/index.m3u8`);
  console.log(`  s2 fMP4        ${base}/s2-fmp4/index.m3u8`);
  console.log(`  s3 fMP4+音轨   ${base}/s3-fmp4-audio/master.m3u8`);
  console.log(`  s4 TS+音轨     ${base}/s4-ts-audio/master.m3u8`);
  console.log(`  s5 TS+AES      ${base}/s5-ts-aes/index.m3u8`);
  console.log(`  s6 fMP4+AES    ${base}/s6-fmp4-aes/index.m3u8`);
  console.log(`  s7 fMP4+Range  ${base}/s7-fmp4-byterange/index.m3u8`);
  console.log(`  s8 fMP4+CENC   ${base}/s8-fmp4-cenc/index.m3u8`);
  console.log("  Ctrl+C 退出");

  process.on("SIGINT", () => {
    void close().then(() => process.exit(0));
  });
}
