import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { startStaticServer, closeServer } from "../lib.mjs";
import {
  hashBuffer,
  parseM3u8Segments,
  processHasExited,
  startPlaylistCollector,
  stopProcess,
  toFullUri,
} from "./live-harness.mjs";

function makeFakeChild({ pid = 4242 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = (signal) => {
    child.killed = true;
    child.lastSignal = signal;
    return true;
  };
  child.emitClose = (code = 1, signal = null) => {
    child.exitCode = signal ? null : code;
    child.signalCode = signal;
    child.__exited = true;
    child.emit("close", code, signal);
  };
  return child;
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("stopProcess 进程退出判断与进程树清理（V0.3.2-H）", () => {
  it("SIGTERM 后仍未退出会发 SIGKILL，且不以 killed 当作已退出", async () => {
    const signals = [];
    const child = makeFakeChild({ pid: 77 });
    const killGroup = (_pid, signal) => {
      signals.push(signal);
      child.killed = true;
    };

    await stopProcess(child, 40, {
      platform: "linux",
      killGroup,
    });

    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(child.killed).toBe(true);
    expect(processHasExited(child)).toBe(false);
  });

  it("Windows 会等待 taskkill 结束，失败后再重试", async () => {
    const child = makeFakeChild({ pid: 4242 });
    const calls = [];

    const spawnFn = (cmd, args) => {
      expect(cmd).toBe("taskkill");
      expect(args).toEqual(["/pid", "4242", "/t", "/f"]);
      const killer = new EventEmitter();
      const index = calls.length;
      calls.push({
        startedAt: Date.now(),
        closed: false,
        closedAt: null,
      });
      setTimeout(() => {
        calls[index].closed = true;
        calls[index].closedAt = Date.now();
        killer.emit("close", index === 0 ? 1 : 0);
        if (index === 1) child.emitClose(1);
      }, index === 0 ? 40 : 20);
      return killer;
    };

    await stopProcess(child, 200, { platform: "win32", spawnFn });

    expect(calls.length).toBe(2);
    expect(calls.every((item) => item.closed)).toBe(true);
    expect(calls[1].startedAt).toBeGreaterThanOrEqual(calls[0].closedAt);
    expect(processHasExited(child)).toBe(true);
  });

  it("会清掉故意不退出的子进程树", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-tree-"));
    const pidFile = path.join(dir, "pids.json");
    const script = path.join(dir, "tree.mjs");
    fs.writeFileSync(
      script,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";

process.on("SIGTERM", () => {});
const child = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
  { stdio: "ignore", windowsHide: true }
);
fs.writeFileSync(
  process.argv[2],
  JSON.stringify({ parent: process.pid, child: child.pid })
);
setInterval(() => {}, 1000);
`
    );

    const tree = spawn(process.execPath, [script, pidFile], {
      cwd: dir,
      stdio: ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    const started = Date.now();
    while (!fs.existsSync(pidFile) && Date.now() - started < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(fs.existsSync(pidFile)).toBe(true);
    const pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));

    try {
      expect(isAlive(pids.parent)).toBe(true);
      expect(isAlive(pids.child)).toBe(true);

      await stopProcess(tree, 2000);
      const deadline = Date.now() + 3000;
      while (
        Date.now() < deadline &&
        (isAlive(pids.parent) || isAlive(pids.child) || isAlive(tree.pid))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(isAlive(pids.parent)).toBe(false);
      expect(isAlive(pids.child)).toBe(false);
      expect(isAlive(tree.pid)).toBe(false);
    } finally {
      for (const pid of [pids.child, pids.parent, tree.pid]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      if (process.platform !== "win32" && tree.pid) {
        try {
          process.kill(-tree.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }, 20_000);
});

describe("直播分片身份与请求计量（V0.3.2-H）", () => {
  it("parseM3u8 会把相对 URI 展开为完整 URI", () => {
    const parsed = parseM3u8Segments(
      `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:3
#EXTINF:1.0,
seg-003.m4s
`,
      { baseUrl: "http://localhost:8094/stream.m3u8" }
    );

    expect(parsed.segments).toHaveLength(1);
    expect(parsed.segments[0].uri).toBe("seg-003.m4s");
    expect(parsed.segments[0].fullUri).toBe(
      "http://localhost:8094/seg-003.m4s"
    );
    expect(toFullUri("/seg-003.m4s", "http://localhost:8094/stream.m3u8")).toBe(
      "http://localhost:8094/seg-003.m4s"
    );
  });

  it("采集器在文件删除前归档 SHA-256", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-col-"));
    const playlist = path.join(dir, "stream.m3u8");
    const body = Buffer.from("segment-bytes-000");
    fs.writeFileSync(path.join(dir, "seg-000.ts"), body);
    fs.writeFileSync(
      playlist,
      `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:7
#EXTINF:1.0,
seg-000.ts
`
    );

    const collector = startPlaylistCollector(playlist, {
      baseUrl: "http://localhost:8095/stream.m3u8",
      streamDir: dir,
    });

    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const snapshot = collector.snapshot();
      expect(snapshot.segments).toHaveLength(1);
      expect(snapshot.segments[0].fullUri).toBe(
        "http://localhost:8095/seg-000.ts"
      );
      expect(snapshot.segments[0].sha256).toBe(hashBuffer(body).sha256);
      expect(snapshot.segments[0].bytes).toBe(body.length);
      expect(snapshot.segments[0].hashSource).toBe("file");

      fs.rmSync(path.join(dir, "seg-000.ts"));
      collector.stop();
      expect(collector.snapshot().segments[0].sha256).toBe(
        hashBuffer(body).sha256
      );
    } finally {
      collector.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("文件已删除时可用 HTTP 成功响应体哈希补档", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-col-http-"));
    const playlist = path.join(dir, "stream.m3u8");
    fs.writeFileSync(
      playlist,
      `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:8
#EXTINF:1.0,
seg-001.ts
`
    );

    const collector = startPlaylistCollector(playlist, {
      baseUrl: "http://localhost:8095/stream.m3u8",
      streamDir: dir,
    });

    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(collector.snapshot().segments[0].sha256).toBeUndefined();

      const body = Buffer.from("http-body-001");
      const hashed = hashBuffer(body);
      collector.archiveFromHttp({
        url: "/seg-001.ts",
        status: 200,
        bytes: body.length,
        sha256: hashed.sha256,
      });

      const segment = collector.snapshot().segments[0];
      expect(segment.fullUri).toBe("http://localhost:8095/seg-001.ts");
      expect(segment.sha256).toBe(hashed.sha256);
      expect(segment.hashSource).toBe("http");
      expect(segment.bytes).toBe(body.length);
    } finally {
      collector.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("startStaticServer 在响应结束后提供状态、字节和 SHA-256", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vd-static-"));
    const body = Buffer.from("range-body");
    fs.writeFileSync(path.join(dir, "seg.ts"), body);
    const events = [];

    const server = await startStaticServer({
      root: dir,
      port: 8102,
      onResponse(info) {
        events.push(info);
      },
    });

    try {
      const response = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: 8102,
            path: "/seg.ts",
            method: "GET",
            headers: { connection: "close" },
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode,
                body: Buffer.concat(chunks),
              })
            );
          }
        );
        req.on("error", reject);
        req.end();
      });

      const deadline = Date.now() + 1000;
      while (events.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      expect(response.status).toBe(200);
      expect(response.body.equals(body)).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0].status).toBe(200);
      expect(events[0].bytes).toBe(body.length);
      expect(events[0].sha256).toBe(hashBuffer(body).sha256);
      expect(events[0].url).toBe("/seg.ts");
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
