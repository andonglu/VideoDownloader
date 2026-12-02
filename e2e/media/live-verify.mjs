/**
 * V0.3.2-G / H：真实直播录制产物完整性校验
 *
 * 读取 live-e2e.json 中的 live-fmp4 / live-ts 样本：
 * - 校验实际录制分片数量、完整 URI 与内容 SHA-256；
 * - 校验分片请求状态、HTTP 状态与实际下载字节；
 * - 比较 EXTINF 总时长与最终媒体时长（不只看 duration > 0）；
 * - 检查视频 / 音频轨道完整性与时间戳连续性；
 * - ffprobe 流属性 + ffmpeg 完整解码；
 * - 为 TS 产物另做 stream-copy 复用，供 Chrome / Edge 播放验收
 *   （Chromium 无 MPEG-TS 解复用器；官方产物仍是扩展导出的 .ts）。
 */
import path from "node:path";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";

import { createChecker } from "../lib.mjs";
import { LIVE_E2E_JSON, REPORTS } from "./live-harness.mjs";

const { check, finish } = createChecker();

if (!fs.existsSync(LIVE_E2E_JSON)) {
  console.error(
    "未找到 live-e2e.json，请先执行：node e2e/v032f.mjs 和/或 node e2e/v032g.mjs"
  );
  process.exit(2);
}

const input = JSON.parse(fs.readFileSync(LIVE_E2E_JSON, "utf8"));
const samples = normalizeSamples(input);

if (samples.length === 0) {
  console.error("live-e2e.json 中没有可校验的样本。");
  process.exit(2);
}

const only = process.argv
  .slice(2)
  .filter((arg, index, arr) => arr[index - 1] === "--id");
const selected = only.length
  ? samples.filter((sample) => only.includes(sample.id))
  : samples;

if (selected.length === 0) {
  console.error("没有匹配 --id 的样本。");
  process.exit(2);
}

function normalizeSamples(data) {
  if (Array.isArray(data.samples) && data.samples.length) {
    return data.samples;
  }

  if (data.product) {
    return [
      {
        id: "live-fmp4",
        product: data.product,
        sourceUrl: data.sourceUrl,
        segmentType: "fmp4",
        task: data.task,
        results: data.results,
      },
    ];
  }

  return [];
}

function probeFile(file) {
  return JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration,format_name,size",
        "-show_entries",
        "stream=codec_type,codec_name,profile,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels,start_time,time_base,nb_frames",
        "-of",
        "json",
        file,
      ],
      { encoding: "utf8" }
    )
  );
}

function probePackets(file, stream) {
  try {
    const out = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        stream,
        "-show_entries",
        "packet=pts_time,dts_time,duration_time,flags",
        "-of",
        "json",
        file,
      ],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
    );
    return JSON.parse(out).packets ?? [];
  } catch (error) {
    return { error: String(error.stderr ?? error.message) };
  }
}

function checkContinuity(packets, { label, maxGapSec = 0.5 } = {}) {
  if (packets && packets.error) {
    return { ok: false, label, reason: packets.error, packetCount: 0 };
  }

  const times = (packets ?? [])
    .map((packet) => packet.dts_time ?? packet.pts_time)
    .map(Number)
    .filter((value) => Number.isFinite(value));

  if (times.length < 8) {
    return {
      ok: false,
      label,
      reason: "packet 数量不足，无法判断时间戳连续性",
      packetCount: times.length,
    };
  }

  const gaps = [];
  const backwards = [];

  for (let i = 1; i < times.length; i += 1) {
    const gap = times[i] - times[i - 1];

    if (gap < -0.05) {
      backwards.push({
        index: i,
        from: times[i - 1],
        to: times[i],
        gap,
      });
    } else if (gap > maxGapSec) {
      gaps.push({
        index: i,
        from: times[i - 1],
        to: times[i],
        gap,
      });
    }
  }

  return {
    ok: gaps.length === 0 && backwards.length === 0,
    label,
    packetCount: times.length,
    span: times[times.length - 1] - times[0],
    start: times[0],
    end: times[times.length - 1],
    gaps,
    backwards,
  };
}

function remuxTsForPlayback(product, dest) {
  try {
    execFileSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-y",
        "-i",
        product,
        "-c",
        "copy",
        dest,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    return { ok: fs.existsSync(dest) && fs.statSync(dest).size > 0, dest };
  } catch (error) {
    return {
      ok: false,
      dest,
      error: String(error.stderr ?? error.message).trim(),
    };
  }
}

function pickMedia(probe) {
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  const audio = probe.streams.find((stream) => stream.codec_type === "audio");
  return {
    format_name: probe.format.format_name,
    duration: Number(probe.format.duration),
    size: Number(probe.format.size),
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
}

const verified = [];

for (const sample of selected) {
  const prefix = sample.id;
  console.log(`\n===== ${prefix} =====`);

  if (!sample.product || !fs.existsSync(sample.product)) {
    check(
      `${prefix}:P0`,
      "录制产物存在",
      false,
      "产物不存在：" + sample.product
    );
    verified.push({
      id: sample.id,
      product: sample.product,
      results: [{ id: `${prefix}:P0`, pass: false }],
    });
    continue;
  }

  let probe;
  try {
    probe = probeFile(sample.product);
  } catch (error) {
    check(`${prefix}:P0`, "ffprobe 可读取产物", false, String(error));
    verified.push({
      id: sample.id,
      product: sample.product,
      results: [{ id: `${prefix}:P0`, pass: false }],
    });
    continue;
  }

  const media = pickMedia(probe);
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  const audio = probe.streams.find((stream) => stream.codec_type === "audio");
  const isTs = sample.segmentType === "mpegts" ||
    path.extname(sample.product).toLowerCase() === ".ts";
  const formatOk = isTs
    ? /mpegts|mp2t/i.test(String(probe.format.format_name))
    : String(probe.format.format_name).includes("mp4");

  const v1 =
    formatOk &&
    video?.codec_name === "h264" &&
    video?.width === 640 &&
    video?.height === 360 &&
    video?.r_frame_rate === "25/1";

  check(
    `${prefix}:V1`,
    isTs
      ? "产物是 MPEG-TS 且包含完整 H.264 视频轨"
      : "产物是 MP4 且包含完整 H.264 视频轨",
    v1,
    JSON.stringify({ format: probe.format, video })
  );

  const v2 =
    audio?.codec_name === "aac" &&
    Number(audio.sample_rate) === 48000 &&
    Number(audio.channels) === 2;

  check(
    `${prefix}:V2`,
    "产物包含完整 AAC 48kHz 双声道音轨",
    v2,
    JSON.stringify({ audio })
  );

  const sourceSegments = sample.sourceSegments ?? [];
  const recordedNames = sample.recordedNames ?? [];
  const recordedSegments =
    sample.recordedSegments ??
    recordedNames.map((name) => {
      const found = sourceSegments.find((segment) => segment.name === name);
      return found ?? { name, extinf: null, mediaSequence: null };
    });

  function segmentFullUri(segment) {
    if (segment?.fullUri) return segment.fullUri;
    if (segment?.uri && /^https?:\/\//i.test(segment.uri)) return segment.uri;
    if (sample.sourceUrl && segment?.uri) {
      try {
        return new URL(segment.uri, sample.sourceUrl).href;
      } catch {
        return segment.uri;
      }
    }
    return segment?.uri ?? segment?.name ?? "";
  }

  const sourceNames = sourceSegments.map((segment) => segment.name);
  const sourceUris = sourceSegments.map((segment) => segmentFullUri(segment));
  const recordedUris = recordedSegments.map((segment) => segmentFullUri(segment));
  const knownRecorded = recordedNames.filter((name) =>
    sourceNames.includes(name)
  );
  const unknownRecorded = recordedNames.filter(
    (name) => !sourceNames.includes(name)
  );
  const unknownUris = recordedUris.filter((uri) => !sourceUris.includes(uri));
  const sequences = recordedSegments
    .map((segment) => segment.mediaSequence)
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  const contiguous =
    sequences.length > 0 &&
    sequences.every(
      (value, index) => index === 0 || value === sequences[index - 1] + 1
    );
  const countMatchesTask =
    !sample.task ||
    !Number.isFinite(Number(sample.task.segments)) ||
    Number(sample.task.segments) === recordedNames.length;

  const uriOk =
    recordedUris.length > 0 &&
    recordedUris.every((uri) => /^https?:\/\//i.test(uri)) &&
    unknownUris.length === 0;

  const hashMismatches = recordedSegments.filter((segment) => {
    const fullUri = segmentFullUri(segment);
    const found = sourceSegments.find(
      (item) =>
        segmentFullUri(item) === fullUri || item.name === segment.name
    );
    const archive = found?.sha256 ?? segment.sha256;
    const download = segment.downloadSha256;
    return !archive || !download || archive !== download;
  });

  const identityOk =
    recordedNames.length > 0 &&
    unknownRecorded.length === 0 &&
    knownRecorded.length === recordedNames.length &&
    contiguous &&
    countMatchesTask &&
    recordedNames.length <= sourceNames.length &&
    uriOk &&
    hashMismatches.length === 0;

  check(
    `${prefix}:V5`,
    "录制分片完整 URI 与内容 SHA-256 与源流一致",
    identityOk,
    JSON.stringify({
      taskSegments: sample.task?.segments ?? null,
      recordedCount: recordedNames.length,
      sourceCount: sourceNames.length,
      recordedNames,
      recordedUris,
      sourceNames,
      sourceUris,
      unknownRecorded,
      unknownUris,
      hashMismatches: hashMismatches.map((segment) => ({
        name: segment.name,
        fullUri: segmentFullUri(segment),
        sha256: segment.sha256 ?? null,
        downloadSha256: segment.downloadSha256 ?? null,
      })),
      sequences,
      contiguous,
      countMatchesTask,
      uriOk,
    })
  );

  const mediaHits = (Array.isArray(sample.hits) ? sample.hits : [])
    .map((hit) =>
      typeof hit === "string" ? { url: hit, fullUri: hit } : hit
    )
    .filter((hit) => {
      const name = String(hit.fullUri || hit.url || "")
        .split("?")[0]
        .split("/")
        .pop();
      return /\.(ts|m4s)$/i.test(name);
    });

  const recordedByUri = new Map(
    recordedSegments.map((segment) => [segmentFullUri(segment), segment])
  );

  const requestChecks = [];
  for (const [fullUri, segment] of recordedByUri) {
    const related = mediaHits.filter(
      (hit) => (hit.fullUri || hit.url) === fullUri || hit.url === segment.name
    );
    const successes = related.filter((hit) =>
      [200, 206].includes(Number(hit.httpStatus))
    );
    const primary = successes[0] ?? related[0];
    const issued =
      related.length > 0 &&
      related.every((hit) =>
        ["issued", "responded"].includes(hit.requestStatus ?? "issued")
      );
    const statusOk = successes.length > 0;
    const archivedBytes = segment.bytes;
    const downloaded =
      primary?.downloadedBytes ?? segment.downloadedBytes ?? null;
    const bytesOk =
      Number.isFinite(Number(archivedBytes)) &&
      Number(downloaded) === Number(archivedBytes);
    requestChecks.push({
      fullUri,
      issued,
      statusOk,
      bytesOk,
      httpStatus: primary?.httpStatus ?? segment.httpStatus ?? null,
      downloadedBytes: downloaded,
      archivedBytes,
    });
  }

  const requestOk =
    recordedByUri.size > 0 &&
    requestChecks.every(
      (item) => item.issued && item.statusOk && item.bytesOk
    );

  check(
    `${prefix}:V8`,
    "分片请求已发出，HTTP 状态为 200/206，下载字节与归档一致",
    requestOk,
    JSON.stringify({ requestChecks })
  );

  const extinfSum = recordedSegments.reduce(
    (sum, segment) => sum + (Number(segment.extinf) || 0),
    0
  );
  const duration = media.duration;
  const durationTolerance = Math.max(0.5, extinfSum * 0.15);
  const v3 =
    extinfSum > 0 &&
    Number.isFinite(duration) &&
    duration > 0 &&
    Math.abs(duration - extinfSum) <= durationTolerance;

  check(
    `${prefix}:V3`,
    "最终媒体时长与已录制分片 EXTINF 总和相符",
    v3,
    JSON.stringify({
      duration,
      extinfSum,
      durationTolerance,
      recordedCount: recordedNames.length,
    })
  );

  const videoPackets = probePackets(sample.product, "v:0");
  const audioPackets = probePackets(sample.product, "a:0");
  const videoContinuity = checkContinuity(videoPackets, {
    label: "video",
    maxGapSec: 0.5,
  });
  const audioContinuity = checkContinuity(audioPackets, {
    label: "audio",
    maxGapSec: 0.5,
  });
  const continuityOk = videoContinuity.ok && audioContinuity.ok;

  check(
    `${prefix}:V6`,
    "音视频时间戳连续，无倒退或过大间隙",
    continuityOk,
    JSON.stringify({ video: videoContinuity, audio: audioContinuity })
  );

  const decode = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", sample.product, "-f", "null", "-"],
    { encoding: "utf8" }
  );
  const decodeError = String(decode.stderr ?? "").trim();
  const v4 = decode.status === 0 && decodeError.length === 0;

  check(
    `${prefix}:V4`,
    "完整解码无错误",
    v4,
    JSON.stringify({
      status: decode.status,
      stderr: decodeError.slice(-1000),
    })
  );

  let playbackFile = sample.product;
  let remux = null;

  if (isTs) {
    const dest = path.join(
      path.dirname(sample.product),
      "product-ts-playback.mp4"
    );
    remux = remuxTsForPlayback(sample.product, dest);
    if (remux.ok) playbackFile = dest;

    check(
      `${prefix}:V7`,
      "TS 产物可 stream-copy 复用为供浏览器播放的 MP4",
      remux.ok,
      JSON.stringify(remux)
    );
  }

  const results = [
    { id: `${prefix}:V1`, pass: v1 },
    { id: `${prefix}:V2`, pass: v2 },
    { id: `${prefix}:V5`, pass: identityOk },
    { id: `${prefix}:V8`, pass: requestOk },
    { id: `${prefix}:V3`, pass: v3 },
    { id: `${prefix}:V6`, pass: continuityOk },
    { id: `${prefix}:V4`, pass: v4 },
  ];

  if (isTs) {
    results.push({ id: `${prefix}:V7`, pass: Boolean(remux?.ok) });
  }

  verified.push({
    id: sample.id,
    title:
      sample.id === "live-ts"
        ? "HLS 真实直播录制（H.264 + AAC，MPEG-TS）"
        : "HLS 真实直播录制（H.264 + AAC，fMP4）",
    segmentType: sample.segmentType ?? (isTs ? "mpegts" : "fmp4"),
    sourceUrl: sample.sourceUrl,
    product: sample.product,
    playbackFile,
    remux,
    media,
    integrity: {
      recordedNames,
      sourceSegments,
      recordedSegments,
      extinfSum,
      duration,
      identityOk,
      continuity: { video: videoContinuity, audio: audioContinuity },
    },
    results,
    decode: {
      status: decode.status,
      error: decodeError,
    },
  });
}

const playbackRecords = verified
  .filter((sample) => sample.playbackFile && fs.existsSync(sample.playbackFile))
  .map((sample) => ({
    id: sample.id,
    title: sample.title,
    audioMode: "in-band",
    mediaUrl: sample.sourceUrl,
    source: {
      video: "stream.m3u8",
      audio: null,
    },
    outputs: {
      video: {
        name: path.basename(sample.playbackFile),
        file: sample.playbackFile,
        size: fs.statSync(sample.playbackFile).size,
        media: sample.media,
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
      sample.segmentType === "mpegts"
        ? "ffmpeg 实时推送 MPEG-TS HLS，扩展录制到 ENDLIST 后自动合并导出官方 .ts 产物；Chrome / Edge 播放使用测试侧 stream-copy 复用出的 MP4（Chromium 无 MPEG-TS 解复用器），不改扩展运行时。"
        : "ffmpeg 实时推送 fMP4 HLS，扩展录制到 ENDLIST 后自动合并导出；Chrome / Edge 播放结果由 playback-browser.mjs 写回。",
  }));

fs.mkdirSync(REPORTS, { recursive: true });

fs.writeFileSync(
  path.join(REPORTS, "live-playback.json"),
  JSON.stringify(
    {
      stage: "V0.3.2-H",
      kind: "playback",
      generatedAt: new Date().toISOString(),
      browser: "chromium(playwright)",
      records: playbackRecords,
    },
    null,
    2
  ) + "\n"
);

fs.writeFileSync(
  path.join(REPORTS, "live-verify.json"),
  JSON.stringify(
    {
      stage: "V0.3.2-H",
      generatedAt: new Date().toISOString(),
      samples: verified,
      results: verified.flatMap((sample) => sample.results),
    },
    null,
    2
  ) + "\n"
);

const failed = finish();
process.exit(failed ? 1 : 0);
