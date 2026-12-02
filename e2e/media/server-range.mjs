#!/usr/bin/env node
/**
 * V0.3.2-G：测试媒体服务器 HTTP Range / HEAD 自动化。
 *
 * 独立运行：node e2e/media/server-range.mjs
 * 也可被 vitest 引用。不进入扩展运行时依赖。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

import { createChecker } from "../lib.mjs";
import { parseRange, startMediaServer } from "./server.mjs";

const PORT = 8101;
const PREFIX = "/samples";

export { parseRange };

function request(port, urlPath, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        headers: { connection: "close", ...headers },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const all = {};
          for (const [key, value] of Object.entries(response.headers)) {
            all[String(key).toLowerCase()] = value;
          }
          resolve({
            status: response.statusCode,
            headers: all,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

export async function runRangeTests({ silent = false } = {}) {
  const { check, finish, results } = createChecker();
  const originalLog = console.log;

  if (silent) {
    console.log = () => {};
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vd-range-"));
  const file = path.join(root, "media.bin");
  const bytes = Buffer.from("0123456789ABCDEF");
  fs.writeFileSync(file, bytes);

  let server;

  try {
    const started = await startMediaServer({
      port: PORT,
      root,
      prefix: PREFIX,
    });
    server = started;

    // ----- parseRange 单元 -----

    check(
      "R1",
      "parseRange 支持 bytes=a-b / a- / -n",
      JSON.stringify(parseRange("bytes=2-5", 16)) ===
        JSON.stringify({ start: 2, end: 5 }) &&
        JSON.stringify(parseRange("bytes=4-", 16)) ===
          JSON.stringify({ start: 4, end: 15 }) &&
        JSON.stringify(parseRange("bytes=-3", 16)) ===
          JSON.stringify({ start: 13, end: 15 }),
      JSON.stringify({
        mid: parseRange("bytes=2-5", 16),
        open: parseRange("bytes=4-", 16),
        suffix: parseRange("bytes=-3", 16),
      })
    );

    check(
      "R2",
      "parseRange 对越界 / 非法头返回 invalid",
      parseRange("bytes=16-20", 16) === "invalid" &&
        parseRange("bytes=8-2", 16) === "invalid" &&
        parseRange("bytes=", 16) === "invalid" &&
        parseRange("bytes=-0", 16) === "invalid" &&
        parseRange("items=0-1", 16) === "invalid" &&
        parseRange(undefined, 16) === "invalid",
      JSON.stringify({
        overflow: parseRange("bytes=16-20", 16),
        reversed: parseRange("bytes=8-2", 16),
      })
    );

    check(
      "R3",
      "parseRange 会把 end 截到 size-1，空文件开区间视为 invalid",
      JSON.stringify(parseRange("bytes=0-999", 16)) ===
        JSON.stringify({ start: 0, end: 15 }) &&
        parseRange("bytes=0-", 0) === "invalid",
      JSON.stringify({
        clipped: parseRange("bytes=0-999", 16),
        empty: parseRange("bytes=0-", 0),
      })
    );

    // ----- GET -----

    const full = await request(PORT, `${PREFIX}/media.bin`);
    check(
      "R4",
      "普通 GET 返回 200、Accept-Ranges 与完整正文",
      full.status === 200 &&
        full.headers["accept-ranges"] === "bytes" &&
        full.headers["content-length"] === String(bytes.length) &&
        full.body.equals(bytes)
    );

    const mid = await request(PORT, `${PREFIX}/media.bin`, {
      headers: { Range: "bytes=2-5" },
    });
    check(
      "R5",
      "Range bytes=2-5 返回 206 + Content-Range + 部分正文",
      mid.status === 206 &&
        mid.headers["content-range"] === "bytes 2-5/16" &&
        mid.headers["content-length"] === "4" &&
        mid.body.equals(Buffer.from("2345"))
    );

    const open = await request(PORT, `${PREFIX}/media.bin`, {
      headers: { Range: "bytes=12-" },
    });
    check(
      "R6",
      "Range bytes=12- 返回从偏移到文件末尾的 206",
      open.status === 206 &&
        open.headers["content-range"] === "bytes 12-15/16" &&
        open.body.equals(Buffer.from("CDEF"))
    );

    const suffix = await request(PORT, `${PREFIX}/media.bin`, {
      headers: { Range: "bytes=-4" },
    });
    check(
      "R7",
      "Range bytes=-4 返回最后 4 字节",
      suffix.status === 206 &&
        suffix.headers["content-range"] === "bytes 12-15/16" &&
        suffix.body.equals(Buffer.from("CDEF"))
    );

    const unsat = await request(PORT, `${PREFIX}/media.bin`, {
      headers: { Range: "bytes=16-20" },
    });
    check(
      "R8",
      "越界 Range 返回 416 且 Content-Range 为 bytes */size",
      unsat.status === 416 &&
        unsat.headers["content-range"] === "bytes */16" &&
        unsat.headers["accept-ranges"] === "bytes"
    );

    const bad = await request(PORT, `${PREFIX}/media.bin`, {
      headers: { Range: "bytes=abc" },
    });
    check(
      "R9",
      "非法 Range 语法返回 416",
      bad.status === 416 && bad.headers["content-range"] === "bytes */16"
    );

    // ----- HEAD -----

    const headFull = await request(PORT, `${PREFIX}/media.bin`, {
      method: "HEAD",
    });
    check(
      "R10",
      "HEAD 返回 200、与 GET 相同的长度头、且没有正文",
      headFull.status === 200 &&
        headFull.headers["accept-ranges"] === "bytes" &&
        headFull.headers["content-length"] === String(bytes.length) &&
        headFull.body.length === 0
    );

    const headRange = await request(PORT, `${PREFIX}/media.bin`, {
      method: "HEAD",
      headers: { Range: "bytes=0-3" },
    });
    check(
      "R11",
      "带 Range 的 HEAD 返回 206 + Content-Range 且没有正文",
      headRange.status === 206 &&
        headRange.headers["content-range"] === "bytes 0-3/16" &&
        headRange.headers["content-length"] === "4" &&
        headRange.body.length === 0
    );

    const head416 = await request(PORT, `${PREFIX}/media.bin`, {
      method: "HEAD",
      headers: { Range: "bytes=99-100" },
    });
    check(
      "R12",
      "越界 Range 的 HEAD 同样返回 416",
      head416.status === 416 &&
        head416.headers["content-range"] === "bytes */16" &&
        head416.body.length === 0
    );
  } catch (error) {
    check("R0", "Range / HEAD 自动化执行", false, String(error));
  } finally {
    if (server) {
      try {
        await Promise.race([
          server.close(),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      } catch {
        // Windows 上偶发 UV_HANDLE_CLOSING，不影响判定
      }
    }
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (silent) console.log = originalLog;
  }

  const failed = finish();
  return { failed, results };
}

const invokedDirectly = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;

if (invokedDirectly) {
  const { failed } = await runRangeTests();
  process.exit(failed ? 1 : 0);
}
