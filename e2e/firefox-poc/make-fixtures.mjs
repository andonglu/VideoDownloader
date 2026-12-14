/**
 * 生成 Firefox PoC 夹具：直链 MP4 + 60 片无加密单轨 TS HLS。
 *
 * 用法：node e2e/firefox-poc/make-fixtures.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "artifacts/media");
const hlsDir = path.join(out, "hls");

await rm(out, { recursive: true, force: true });
await mkdir(hlsDir, { recursive: true });

function ffmpeg(args) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
}

// 直链 MP4：8 秒 640x360 H.264 + AAC
ffmpeg([
  "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25",
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-t", "8",
  "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
  "-c:a", "aac", "-b:a", "96k",
  "-movflags", "+faststart",
  path.join(out, "sample.mp4"),
]);

// HLS 点播：1s 一片，60 秒 → 60 片，单轨（H.264 + AAC 复用在同一 TS）
ffmpeg([
  "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25",
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-t", "60",
  "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
  "-g", "25", "-keyint_min", "25", "-sc_threshold", "0",
  "-c:a", "aac", "-b:a", "96k",
  "-f", "hls", "-hls_time", "1", "-hls_list_size", "0",
  "-hls_playlist_type", "vod",
  "-hls_segment_filename", path.join(hlsDir, "seg%03d.ts"),
  path.join(hlsDir, "media.m3u8"),
]);

const playlist = await readFile(path.join(hlsDir, "media.m3u8"), "utf8");
const segmentNames = playlist.split(/\r?\n/).filter((line) => line && !line.startsWith("#"));
if (segmentNames.length < 50) {
  throw new Error(`分片数不足：${segmentNames.length}`);
}

await writeFile(
  path.join(hlsDir, "master.m3u8"),
  [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360",
    "media.m3u8",
    "",
  ].join("\n")
);

// 供逐字节对比：按播放列表顺序拼接源分片
const concat = Buffer.concat(await Promise.all(
  segmentNames.map((name) => readFile(path.join(hlsDir, name)))
));
await writeFile(path.join(out, "source-concat.ts"), concat);

const files = await readdir(hlsDir);
console.log(JSON.stringify({
  segments: segmentNames.length,
  hlsFiles: files.length,
  concatBytes: concat.length,
  mp4Bytes: (await readFile(path.join(out, "sample.mp4"))).length,
}, null, 2));
