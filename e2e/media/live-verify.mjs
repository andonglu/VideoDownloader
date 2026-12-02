/**
 * V0.3.2-F：真实直播录制产物校验
 *
 * 读取 e2e/v032f.mjs 写出的 live-e2e.json：
 * - ffprobe 校验 MP4 / H.264 / AAC / 分辨率 / 帧率 / 采样率 / 声道 / 时长；
 * - ffmpeg 完整解码；
 * - 写 playback-browser.mjs 可消费的 live-playback.json。
 */
import path from "node:path";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";

import { createChecker } from "../lib.mjs";

const ROOT = path.resolve(".");
const REPORTS = path.join(ROOT, "e2e", "media", "reports");
const inputPath = path.join(REPORTS, "live-e2e.json");

const { check, finish } = createChecker();

if (!fs.existsSync(inputPath)) {
  console.error(
    "未找到 live-e2e.json，请先执行：node e2e/v032f.mjs"
  );
  process.exit(2);
}

const input = JSON.parse(fs.readFileSync(inputPath, "utf8"));
const product = input.product;

if (!product || !fs.existsSync(product)) {
  console.error("录制产物不存在：" + product);
  process.exit(2);
}

let probe;
try {
  probe = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration,format_name,size",
        "-show_entries",
        "stream=codec_type,codec_name,profile,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels,start_time,time_base",
        "-of",
        "json",
        product,
      ],
      { encoding: "utf8" }
    )
  );
} catch (error) {
  console.error("ffprobe 执行失败：", error);
  process.exit(2);
}

const video = probe.streams.find(
  (stream) => stream.codec_type === "video"
);
const audio = probe.streams.find(
  (stream) => stream.codec_type === "audio"
);
const duration = Number(probe.format.duration);
const size = Number(probe.format.size);

const v1 =
  String(probe.format.format_name).includes("mp4") &&
  video?.codec_name === "h264" &&
  video?.width === 640 &&
  video?.height === 360 &&
  video?.r_frame_rate === "25/1";

check(
  "V1",
  "产物是 MP4 且包含 H.264 视频",
  v1,
  JSON.stringify({ format: probe.format, video })
);

const v2 =
  audio?.codec_name === "aac" &&
  Number(audio.sample_rate) === 48000 &&
  Number(audio.channels) === 2;

check(
  "V2",
  "产物包含 AAC 48kHz 双声道音轨",
  v2,
  JSON.stringify({ audio })
);

const v3 =
  Number.isFinite(duration) && duration > 0 && duration <= 15;

check(
  "V3",
  "录制时长合理（> 0 且不超过源流 12s + 容差）",
  v3,
  JSON.stringify({ duration, size })
);

const decode = spawnSync(
  "ffmpeg",
  ["-v", "error", "-i", product, "-f", "null", "-"],
  { encoding: "utf8" }
);
const decodeError = String(decode.stderr ?? "").trim();
const v4 = decode.status === 0 && decodeError.length === 0;

check(
  "V4",
  "完整解码无错误",
  v4,
  JSON.stringify({
    status: decode.status,
    stderr: decodeError.slice(-1000),
  })
);

const results = [
  { id: "V1", pass: v1 },
  { id: "V2", pass: v2 },
  { id: "V3", pass: v3 },
  { id: "V4", pass: v4 },
];

const media = {
  format_name: probe.format.format_name,
  duration,
  size,
  video: video
    ? {
        codec_name: video.codec_name,
        profile: video.profile,
        width: video.width,
        height: video.height,
        r_frame_rate: video.r_frame_rate,
        avg_frame_rate: video.avg_frame_rate,
        start_time: video.start_time,
        time_base: video.time_base,
      }
    : null,
  audio: audio
    ? {
        codec_name: audio.codec_name,
        sample_rate: Number(audio.sample_rate),
        channels: Number(audio.channels),
        start_time: audio.start_time,
        time_base: audio.time_base,
      }
    : null,
};

const playback = {
  stage: "V0.3.2-F",
  kind: "playback",
  generatedAt: new Date().toISOString(),
  browser: "chromium(playwright)",
  playbackDir: path.dirname(product),
  fatal: null,
  records: [
    {
      id: "live-fmp4",
      title: "HLS 真实直播录制（H.264 + AAC，fMP4）",
      audioMode: "in-band",
      mediaUrl: input.sourceUrl,
      source: {
        video: "stream.m3u8",
        audio: null,
      },
      outputs: {
        video: {
          name: "product.mp4",
          file: product,
          size,
          media,
        },
        audio: null,
      },
      results: {
        vlc: "不适用",
        chrome: "不适用",
        edge: "不适用",
        potplayer: "不适用",
      },
      notes:
        "ffmpeg 实时推送 fMP4 HLS，扩展录制到 ENDLIST 后自动合并导出；Chrome / Edge 播放结果由 playback-browser.mjs 写回。",
    },
  ],
};

fs.writeFileSync(
  path.join(REPORTS, "live-playback.json"),
  JSON.stringify(playback, null, 2)
);

fs.writeFileSync(
  path.join(REPORTS, "live-verify.json"),
  JSON.stringify(
    {
      stage: "V0.3.2-F",
      generatedAt: new Date().toISOString(),
      product,
      media,
      results,
      decode: {
        status: decode.status,
        error: decodeError,
      },
    },
    null,
    2
  )
);

const failed = finish();
process.exit(failed ? 1 : 0);
