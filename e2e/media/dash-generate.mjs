#!/usr/bin/env node
/**
 * V0.3.1-E 真实 DASH 测试素材生成。
 *
 * 用 FFmpeg 从 lavfi（testsrc2 + sine）生成**真实可解码**的 H.264 + AAC
 * fMP4 DASH 素材，覆盖双轨 SegmentTemplate / SegmentTimeline、纯视频与纯音频，
 * 以及每轨初始化段、扁平 sidx 和媒体分片同文件的 SegmentBase 双轨与纯音频。
 * 素材不进入 git，生成的 dash-manifest.json 记录编码参数、时长与全部文件 SHA256。
 *
 * 关键编码参数 `-g 50 -keyint_min 50 -sc_threshold 0`：
 * 否则 6 秒视频只有 1 个关键帧，MPD 声明 3 段却只产出 1 段。
 *
 * 用法：
 *   node e2e/media/dash-generate.mjs            # 已存在则跳过
 *   node e2e/media/dash-generate.mjs --force    # 强制重建
 *   node e2e/media/dash-generate.mjs --check    # 只校验样本与清单是否一致
 *
 * 注意：FFmpeg / ffprobe 仅作开发与测试工具，不进入扩展运行时依赖。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_DIR = path.join(HERE, "dash-samples");
const MANIFEST_PATH = path.join(HERE, "dash-manifest.json");
const FORCE = process.argv.includes("--force");
const CHECK = process.argv.includes("--check");

const VIDEO_SRC = "testsrc2=size=640x360:rate=25";
const AUDIO_SRC = "sine=frequency=440:sample_rate=48000";
const DURATION_SEC = 6;

const VENC = [
  "-c:v", "libx264",
  "-preset", "veryfast",
  "-profile:v", "high",
  "-pix_fmt", "yuv420p",
  "-g", "50",
  "-keyint_min", "50",
  "-sc_threshold", "0",
];

const AENC = ["-c:a", "aac", "-b:a", "96k", "-ac", "2"];

/**
 * ffmpeg 9.0.2 的真实行为：
 * - 模板形态会多写一个末尾音频分片（只含 styp+sidx），MPD 不引用；
 * - 时间线形态的音频首片落盘为 $Time$=-1024（AAC 预卷 1024 样本），
 *   但 MPD 的 `S@t` 写的是 0 —— 严格按 MPD 取片的客户端会 404。
 *   生成后按 MPD 把该文件改名为 seg-1-0.m4s，并在清单里记录，
 *   使素材对任何 DASH 客户端都有效。
 * 这里把「MPD 声明的分片数」与「目录实际文件数」分别记录，
 * 验收时以 MPD 为准，不用目录文件数反推。
 */
const SAMPLES = [
  {
    id: "d1-template",
    title: "视频 + 音轨，SegmentTemplate + $Number%05d$",
    timeline: false,
    video: true,
    audio: true,
    declared: { video: 3, audio: 3 },
  },
  {
    id: "d2-timeline",
    title: "视频 + 音轨，SegmentTimeline + $Time$（含负 Time）",
    timeline: true,
    video: true,
    audio: true,
    declared: { video: 3, audio: 4 },
  },
  {
    id: "d3-video-only",
    title: "仅视频轨，SegmentTemplate（不触发 remux）",
    timeline: false,
    video: true,
    audio: false,
    declared: { video: 3, audio: 0 },
  },
  {
    id: "d4-audio-only",
    title: "静态单 Period，仅 AAC 音轨，SegmentTemplate",
    timeline: false,
    video: false,
    audio: true,
    declared: { video: 0, audio: 3 },
  },
];

const BASE_SAMPLES = [
  { id: "d5-segmentbase-av", title: "SegmentBase 双轨（每轨同文件）", tracks: ["video", "audio"] },
  { id: "d6-segmentbase-audio", title: "SegmentBase 纯音频（同文件）", tracks: ["audio"] },
];

function run(cmd, args) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = String(error.stderr ?? "").trim();
    throw new Error(`${cmd} 失败：${stderr || error.message}`);
  }
}

function ffmpegVersion() {
  return run("ffmpeg", ["-version"]).split("\n")[0].trim();
}

function sha256(file) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];

  const out = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }

  return out.sort();
}

function rel(file) {
  return path
    .relative(HERE, file)
    .split(path.sep)
    .join("/");
}

/** ffprobe 读 MPD 自身的媒体属性 */
function probeMpd(mpd) {
  const out = run("ffprobe", [
    "-v", "error",
    "-show_entries",
    "format=duration,format_name",
    "-show_entries",
    "stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels",
    "-of", "json",
    mpd,
  ]);

  const data = JSON.parse(out);
  const streams = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");

  return {
    format_name: data.format?.format_name ?? null,
    duration: Number(data.format?.duration ?? 0),
    video: video
      ? {
          codec_name: video.codec_name,
          width: video.width,
          height: video.height,
          r_frame_rate: video.r_frame_rate,
          avg_frame_rate: video.avg_frame_rate,
        }
      : null,
    audio: audio
      ? {
          codec_name: audio.codec_name,
          sample_rate: Number(audio.sample_rate),
          channels: audio.channels,
        }
      : null,
  };
}

/** 统计目录里每个轨道的实际分片文件数 */
function countSegmentFiles(dir, sample) {
  const files = fs.readdirSync(dir);
  const count = (id) => files.filter((file) => file.startsWith(`seg-${id}-`)).length;

  return {
    video: sample.video ? count(0) : 0,
    audio: sample.audio ? count(sample.video ? 1 : 0) : 0,
  };
}

/** 生成本项目所需的一条 ffmpeg 命令 */
function ffmpegArgs(sample) {
  const inputs = [];

  if (sample.video) inputs.push("-f", "lavfi", "-i", VIDEO_SRC);
  if (sample.audio) inputs.push("-f", "lavfi", "-i", AUDIO_SRC);

  const dash = [
    "-f", "dash",
    "-use_template", "1",
    "-use_timeline", sample.timeline ? "1" : "0",
    "-seg_duration", "2",
    "-init_seg_name", "init-$RepresentationID$.m4s",
    "-media_seg_name",
    sample.timeline
      ? "seg-$RepresentationID$-$Time$.m4s"
      : "seg-$RepresentationID$-$Number%05d$.m4s",
    "manifest.mpd",
    "-y",
  ];

  return [
    "-hide_banner", "-loglevel", "error",
    ...inputs,
    "-t", String(DURATION_SEC),
    ...(sample.video ? VENC : ["-vn"]),
    ...(sample.audio ? AENC : ["-an"]),
    ...dash,
  ];
}

// 先按顶层 box 得到真值，再核对 FFmpeg 写出的 sidx；不使用扩展的索引解析器。
function inspectSegmentBase(file) {
  const data = fs.readFileSync(file);
  const boxes = [];
  for (let start = 0; start < data.length;) {
    if (data.length - start < 8) throw new Error(`MP4 box 头截断：${file}`);
    const size = data.readUInt32BE(start);
    const end = start + size;
    if (size < 8 || end > data.length) throw new Error(`MP4 box 尺寸无效：${file}`);
    boxes.push({ type: data.toString("ascii", start + 4, start + 8), start, end });
    start = end;
  }

  const [ftyp, moov, sidx, ...fragments] = boxes;
  if (ftyp?.type !== "ftyp" || moov?.type !== "moov" || sidx?.type !== "sidx" ||
      fragments.length < 4 || fragments.length % 2 !== 0 ||
      !fragments.every((box, i) => box.type === (i % 2 ? "mdat" : "moof"))) {
    throw new Error(`预期 ftyp + moov + 单个 sidx + 多组 moof/mdat：${file}`);
  }

  const index = data.subarray(sidx.start, sidx.end);
  const version = index[8];
  const table = version === 0 ? 32 : 40;
  const count = fragments.length / 2;
  if ((version !== 0 && version !== 1) || index.length !== table + count * 12 ||
      index.readUInt16BE(table - 2) !== count || index.readUInt32BE(16) === 0) {
    throw new Error(`sidx 头或引用数量不符：${file}`);
  }
  const firstOffset = version === 0 ? BigInt(index.readUInt32BE(24)) : index.readBigUInt64BE(28);
  if (BigInt(sidx.end) + firstOffset !== BigInt(fragments[0].start)) {
    throw new Error(`sidx 首片偏移不符：${file}`);
  }

  const range = (start, end) => `${start}-${end - 1}`;
  const media = Array.from({ length: count }, (_, i) => {
    const start = fragments[i * 2].start;
    const end = fragments[i * 2 + 1].end;
    // uint32 的最高位若为 1（层级引用），也不会等于实际分片尺寸。
    if (index.readUInt32BE(table + i * 12) !== end - start ||
        index.readUInt32BE(table + i * 12 + 4) === 0) {
      throw new Error(`sidx 第 ${i + 1} 项不是对应的扁平媒体引用：${file}`);
    }
    return range(start, end);
  });

  return { initialization: range(0, moov.end), index: range(sidx.start, sidx.end), media };
}

function generateSegmentBase(sample) {
  const dir = path.join(SAMPLES_DIR, sample.id);
  fs.mkdirSync(dir, { recursive: true });
  const trackFiles = {};
  const ranges = {};
  const adaptationSets = sample.tracks.map((track, id) => {
    const video = track === "video";
    const name = video ? "video.mp4" : "audio.m4a";
    const file = path.join(dir, name);

    if (FORCE || !fs.existsSync(file)) {
      run("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", video ? VIDEO_SRC : AUDIO_SRC,
        "-t", String(DURATION_SEC),
        ...(video ? VENC : [...AENC, "-frag_duration", "2000000"]),
        "-movflags", "+empty_moov+default_base_moof+frag_keyframe+global_sidx+skip_trailer",
        file,
      ]);
    }

    trackFiles[track] = rel(file);
    const trackRanges = ranges[track] = inspectSegmentBase(file);
    const attributes = video
      ? 'codecs="avc1.64001e" width="640" height="360" frameRate="25"'
      : 'codecs="mp4a.40.2" audioSamplingRate="48000"';

    return `    <AdaptationSet id="${id}" contentType="${track}" mimeType="${track}/mp4" startWithSAP="1">
      <Representation id="${track}" bandwidth="${Math.ceil(fs.statSync(file).size * 8 / DURATION_SEC)}" ${attributes}>
        <BaseURL>${name}</BaseURL>
        <SegmentBase indexRange="${trackRanges.index}">
          <Initialization range="${trackRanges.initialization}"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>`;
  });

  const mpd = path.join(dir, "manifest.mpd");
  fs.writeFileSync(mpd, `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT${DURATION_SEC}S" minBufferTime="PT2S">
  <Period id="0" start="PT0S">
${adaptationSets.join("\n")}
  </Period>
</MPD>
`, "utf8");

  const mpdDeclaredSegments = {
    video: ranges.video?.media.length ?? 0,
    audio: ranges.audio?.media.length ?? 0,
  };
  console.log(`[生成] ${sample.id}：sidx 引用 ${mpdDeclaredSegments.video} 视频 / ${mpdDeclaredSegments.audio} 音频`);

  return {
    ...sample,
    mode: "SegmentBase",
    mpdDeclaredSegments,
    trackFiles,
    ranges,
    media: probeMpd(mpd),
    files: walk(dir).map((file) => ({ path: rel(file), bytes: fs.statSync(file).size, sha256: sha256(file) })),
  };
}

function generate() {
  // ffmpeg 不在 PATH 时直接失败，不留空目录冒充成功
  const version = ffmpegVersion();

  fs.mkdirSync(SAMPLES_DIR, { recursive: true });

  const manifest = {
    stage: "V0.3.1-E",
    generatedAt: new Date().toISOString(),
    ffmpeg: version,
    durationSec: DURATION_SEC,
    samples: [],
  };

  for (const sample of SAMPLES) {
    const dir = path.join(SAMPLES_DIR, sample.id);

    if (FORCE && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    if (!fs.existsSync(path.join(dir, "manifest.mpd"))) {
      fs.mkdirSync(dir, { recursive: true });
      // 命令里的输出文件名按工作目录解析，直接在样本目录内执行更稳
      execFileSync("ffmpeg", ffmpegArgs(sample), {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    }

    // ffmpeg 的 AAC 预卷让音轨首片落盘为 $Time$=-1024，而 MPD 写的是 t=0。
    // 严格按 MPD 取片的客户端会请求 seg-1-0.m4s 并拿到 404；按 MPD 改名。
    const renamedForMpd = [];

    if (sample.timeline && sample.audio) {
      const from = path.join(dir, "seg-1--1024.m4s");
      const to = path.join(dir, "seg-1-0.m4s");

      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.renameSync(from, to);
        renamedForMpd.push({
          from: rel(from),
          to: rel(to),
          reason: "ffmpeg 以 AAC 预卷 -1024 命名，MPD 的 S@t 为 0",
        });
      }
    }

    const files = walk(dir).map((file) => ({
      path: rel(file),
      bytes: fs.statSync(file).size,
      sha256: sha256(file),
    }));

    const actual = countSegmentFiles(dir, sample);

    // 模板形态多出的音频分片没有被 MPD 引用；清单里照记，只是标注出来
    const unreferenced = [];

    if (sample.declared.audio < actual.audio) {
      const audioFiles = walk(dir)
        .filter((file) => path.basename(file).startsWith(`seg-${sample.video ? 1 : 0}-`))
        .sort();

      for (const file of audioFiles.slice(sample.declared.audio)) {
        unreferenced.push(rel(file));
      }
    }

    manifest.samples.push({
      id: sample.id,
      title: sample.title,
      mode: sample.timeline ? "SegmentTimeline" : "SegmentTemplate",
      tracks: [sample.video && "video", sample.audio && "audio"].filter(Boolean),
      mpdDeclaredSegments: sample.declared,
      actualSegmentFiles: actual,
      unreferencedByMpd: unreferenced,
      renamedForMpd,
      media: probeMpd(path.join(dir, "manifest.mpd")),
      files,
    });

    console.log(
      `[生成] ${sample.id}：MPD 声明 ${sample.declared.video} 视频 / ` +
        `${sample.declared.audio} 音频，目录实际 ` +
        `${actual.video} / ${actual.audio}` +
        (unreferenced.length ? `（未引用 ${unreferenced.length}）` : "")
    );
  }

  for (const sample of BASE_SAMPLES) {
    manifest.samples.push(generateSegmentBase(sample));
  }

  fs.writeFileSync(
    MANIFEST_PATH,
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8"
  );

  console.log(
    `清单：${path.relative(process.cwd(), MANIFEST_PATH)}（${version}）`
  );
}

function checkManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(
      `未找到 ${rel(MANIFEST_PATH)}，请先运行 node e2e/media/dash-generate.mjs`
    );
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  if (![...SAMPLES, ...BASE_SAMPLES].every(({ id }) => manifest.samples?.some((s) => s.id === id))) {
    console.error("样本清单已过期，请重新运行 node e2e/media/dash-generate.mjs");
    process.exit(1);
  }
  const expected = new Set();
  const missing = [];
  const corrupt = [];

  let checked = 0;

  for (const sample of manifest.samples ?? []) {
    for (const file of sample.files ?? []) {
      expected.add(file.path);
      checked += 1;

      const abs = path.join(HERE, file.path);

      if (!fs.existsSync(abs)) missing.push(file.path);
      else if (sha256(abs) !== file.sha256) corrupt.push(file.path);
    }
  }

  const extra = walk(SAMPLES_DIR)
    .map(rel)
    .filter((file) => !expected.has(file))
    .sort();

  console.log(
    `清单文件：${rel(MANIFEST_PATH)}（${checked} 个文件）`
  );
  console.log(
    `一致 ${checked - missing.length - corrupt.length} / ` +
      `缺失 ${missing.length} / 损坏 ${corrupt.length} / 多余 ${extra.length}`
  );

  for (const file of missing) console.log(`  [缺失] ${file}`);
  for (const file of corrupt) console.log(`  [损坏] ${file}`);
  for (const file of extra) console.log(`  [多余] ${file}`);

  if (missing.length || corrupt.length) process.exit(1);
}

if (CHECK) checkManifest();
else generate();
