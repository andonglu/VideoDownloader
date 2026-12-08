#!/usr/bin/env node
/**
 * V0.5.0 阶段 0：fMP4 内存路径量测基线夹具生成（纯测试工具，不改生产代码）。
 *
 * 用 FFmpeg 生成真实可解码的 1080p H.264 + AAC fMP4 素材池，并按
 * 「真实分片最大前缀 ≤ 目标 MiB」裁剪出各容量档位（不做 null 填充）：
 *   - HLS fMP4 单轨（EXT-X-MAP）：100 / 512 / 2048 / 5120 MiB
 *   - DASH 单轨（仅视频 AdaptationSet）：100 / 512 / 2048 MiB
 *   - DASH 双轨（视频 + 音频，走 remux）：100 / 512 / 1024 / 2048 MiB
 *   - HLS 双轨（视频单轨清单 + EXT-X-MEDIA fMP4 音轨，阶段 2）：100 / 512 / 1024 MiB
 *
 * 素材池：lavfi testsrc2 1920x1080@25 + sine 48kHz，编码 60s master.ts
 * （20Mbps CBR 风格，GOP 50），concat demuxer 无损重复 38 次得 2280s pool.ts
 * （约 5.4 GiB，覆盖 5120 MiB 档并留出至少一个后续分片），
 * 再分别 -c copy 转封装为 HLS fMP4 与 DASH（10s 分片）。
 * 各档位清单与素材池共享分片文件（相对 URI 同目录），不复制媒体字节。
 *
 * 单轨输出字节 = init + 分片顺序拼接（夹具无加密，plainInitBlob 不改字节），
 * 因此单轨档位可独立预测输出 SHA-256；双轨 remux 产物 ≠ 源字节，
 * 生成 ref/dual-*.ts（pool.ts 前缀 -c copy）作为 FFmpeg 对照参考。
 *
 * 阶段 2 追加（--extend，不重建已有素材）：
 *   - ref/remux-expected-*.json：用 esbuild 打包旧全量 remuxFmp4 独立算出
 *     双轨档位的产物字节与 SHA-256，供真实浏览器导出逐字节对账；
 *   - hls/audio/*：音频单轨 fMP4 清单池；hls/dual-*.m3u8：双轨主清单。
 *
 * 用法：
 *   node e2e/v05-fmp4-fixtures.mjs           # 幂等：已存在且完整则跳过
 *   node e2e/v05-fmp4-fixtures.mjs --force   # 强制重建
 *   node e2e/v05-fmp4-fixtures.mjs --check   # 只校验文件存在与大小
 *   node e2e/v05-fmp4-fixtures.mjs --extend  # 在已有素材上追加缺失档位/参考
 * 数据根：VD_FMP4_BASELINE_ROOT 或 <repo>/.git/v05-fmp4-baseline（不进 git）。
 * FFmpeg/ffprobe 通过 FFMPEG/FFPROBE 环境变量或 PATH 提供。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_ROOT = process.env.VD_FMP4_BASELINE_ROOT || path.join(ROOT, ".git", "v05-fmp4-baseline");
const FIX = path.join(DATA_ROOT, "fixture");
const FORCE = process.argv.includes("--force");
const CHECK = process.argv.includes("--check");
const EXTEND = process.argv.includes("--extend");
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const FFPROBE = process.env.FFPROBE || "ffprobe";

const SEG_SEC = 10;
const FPS = 25;
const MASTER_SEC = 60;
const REPEAT = 38;
const POOL_SEC = MASTER_SEC * REPEAT;
const HLS_SINGLE_TIERS = [100, 512, 2048, 5120];
const DASH_SINGLE_TIERS = [100, 512, 2048];
const DUAL_TIERS = [100, 512, 1024, 2048];
const HLS_DUAL_TIERS = [100, 512, 1024];
const MiB = 1048576;

const VENC = [
  "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high",
  "-pix_fmt", "yuv420p", "-g", "50", "-keyint_min", "50", "-sc_threshold", "0",
  "-b:v", "20M", "-maxrate", "20M", "-bufsize", "40M",
];
const AENC = ["-c:a", "aac", "-b:a", "96k", "-ac", "2"];

function run(cmd, args, timeout = 1800000, cwd) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8", maxBuffer: 64 * MiB, timeout, cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = String(error.stderr ?? "").trim();
    throw new Error(`${cmd} 失败：${stderr.slice(-4000) || error.message}`);
  }
}

function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(8 * MiB);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

function sha256Concat(files) {
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(8 * MiB);
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        hash.update(buf.subarray(0, n));
      }
    } finally { fs.closeSync(fd); }
  }
  return hash.digest("hex");
}

function size(file) { return fs.statSync(file).size; }

/** 按字节顺序拼接文件（8 MiB 分块，避免整文件驻留内存） */
function concatFiles(files, dest) {
  const out = fs.openSync(dest, "w");
  try {
    const buf = Buffer.alloc(8 * MiB);
    for (const file of files) {
      const fd = fs.openSync(file, "r");
      try {
        let n;
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
          fs.writeSync(out, buf, 0, n);
        }
      } finally { fs.closeSync(fd); }
    }
  } finally { fs.closeSync(out); }
}

/** countFrames 会逐包解析整段媒体，超大素材池只探测容器与时长。 */
function probe(file, countFrames = true) {
  return JSON.parse(run(FFPROBE, [
    "-v", "error", ...(countFrames ? ["-count_frames"] : []), "-show_streams", "-show_format", "-of", "json", file,
  ], 1800000));
}

/** 完整解码到 null，返回实际输出帧数（-progress 最后一帧计数）。 */
function fullDecode(file, maps) {
  const stdout = run(FFMPEG, ["-v", "error", "-xerror", "-progress", "pipe:1", "-i", file, ...maps, "-f", "null", "-"], 1800000);
  return Number([...stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1] ?? 0);
}

/** 秒 → ISO 8601 时长（如 850 → PT14M10S），供 MPD 裁剪使用 */
function isoDuration(sec) {
  assert.ok(Number.isInteger(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `PT${h ? `${h}H` : ""}${m ? `${m}M` : ""}${s || (!h && !m) ? `${s}S` : ""}`;
}

/**
 * 档位声明时长（分片数 × 10s）与实际媒体时长允许的时间戳漂移。
 * FFmpeg 分片器在相邻分片边界会累积约 3 ms 的 PTS 差（实测 21 片 +64 ms、
 * 42 片 +128 ms，帧数仍精确），因此按时长断言时必须加与片数成正比的余量。
 */
function durationTolerance(segments) {
  return 0.005 * segments + 0.1;
}

// ---------- 磁盘预检 ----------
fs.mkdirSync(FIX, { recursive: true });
{
  const { bavail, bsize } = fs.statfsSync(DATA_ROOT, { bigint: true });
  const free = bavail * bsize;
  // master + pool.ts + pool.mp4 + HLS 池 + DASH 池 + 双轨参考 + 校验临时文件（单次最大 5120 MiB）+ 余量
  const required = 42n * 1024n * BigInt(MiB);
  console.log(JSON.stringify({ dataRoot: DATA_ROOT, freeBytes: String(free), requiredBytes: String(required) }));
  assert.ok(free >= required, "夹具目录磁盘余量不足（需 ≥42 GiB）");
}

const MANIFEST = path.join(FIX, "manifest.json");

// ---------- 幂等 / --check / --extend ----------
if (fs.existsSync(MANIFEST) && !FORCE && !EXTEND) {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const missing = [];
  for (const entry of manifest.files) {
    const file = path.join(FIX, entry.path);
    if (!fs.existsSync(file) || size(file) !== entry.bytes) missing.push(entry.path);
  }
  if (CHECK || missing.length === 0) {
    console.log(JSON.stringify({ fixture: FIX, complete: missing.length === 0, missing }));
    if (missing.length) process.exit(2);
    console.log("夹具已完整，跳过生成（--force 可重建）。");
    process.exit(0);
  }
  console.log(`夹具有 ${missing.length} 个文件缺失/大小不符，重新生成。`);
}
if (CHECK) {
  console.error("缺少 manifest.json，请先生成夹具。");
  process.exit(2);
}
// --extend：沿用已有素材与校验结果，只补缺失的档位 / 参考 / 预期产物
const previous = EXTEND && fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, "utf8")) : null;
const have = (file) => EXTEND && fs.existsSync(file);

const ffmpegVersion = run(FFMPEG, ["-version"]).split("\n")[0].trim();
console.log(ffmpegVersion);

// ---------- 1. master.ts（60s 真实编码） ----------
const masterFile = path.join(FIX, "master.ts");
if (!have(masterFile)) {
console.log("生成 master.ts（60s 1080p25 + AAC）…");
run(FFMPEG, [
  "-hide_banner", "-loglevel", "error", "-y",
  "-f", "lavfi", "-i", `testsrc2=size=1920x1080:rate=${FPS}`,
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-t", String(MASTER_SEC), ...VENC, ...AENC, masterFile,
]);
}

// ---------- 2. pool.ts（concat 无损重复 REPEAT 次 → POOL_SEC） ----------
const poolFile = path.join(FIX, "pool.ts");
if (!have(poolFile)) {
const concatList = path.join(FIX, "concat.txt");
fs.writeFileSync(concatList, Array.from({ length: REPEAT }, () => `file 'master.ts'`).join("\n") + "\n");
console.log(`生成 pool.ts（${POOL_SEC}s，-c copy）…`);
run(FFMPEG, [
  "-hide_banner", "-loglevel", "error", "-y",
  "-f", "concat", "-safe", "0", "-i", concatList, "-c", "copy", poolFile,
]);
const poolProbe = probe(poolFile, false);
assert.equal(poolProbe.streams.length, 2);
// 每次 concat 拷贝会带来约 21ms 的容器时长漂移，按重复次数放余量。
assert.ok(Math.abs(Number(poolProbe.format.duration) - POOL_SEC) < 0.05 * REPEAT, `pool 时长应约 ${POOL_SEC}s`);
}

// ---------- 2b. pool.mp4（非分片中转，供 avcC extradata） ----------
// TS 不携带 avcC extradata；分片复用器（HLS fMP4/DASH）在首包经过 bsf 之前
// 就要写 init 头，直接对分片输出挂 extract_extradata 无效（实测报
// "Tag [27] incompatible with avc1"）。非分片 MP4 的 moov 在尾部写入，
// 此时 extradata 已从带内 SPS/PPS 提取，后续 HLS/DASH 均从 pool.mp4 转封装。
const poolMp4 = path.join(FIX, "pool.mp4");
if (!have(poolMp4)) {
console.log("生成 pool.mp4（非分片中转，-c copy + extract_extradata）…");
run(FFMPEG, [
  "-hide_banner", "-loglevel", "error", "-y", "-i", poolFile,
  "-map", "0:v:0", "-map", "0:a:0", "-c", "copy",
  "-bsf:v", "extract_extradata", poolMp4,
]);
const poolMp4Probe = probe(poolMp4, false);
for (const stream of poolMp4Probe.streams) {
  assert.ok(Number(stream.extradata_size) > 0, `pool.mp4 ${stream.codec_name} 缺 extradata`);
}
}

// ---------- 3. HLS fMP4 素材池（视频单轨） ----------
const HLS_DIR = path.join(FIX, "hls");
fs.mkdirSync(HLS_DIR, { recursive: true });
if (!have(path.join(HLS_DIR, "index.m3u8"))) {
console.log("生成 HLS fMP4 素材池…");
// 注意：FFmpeg 对不带目录的相对 init_seg_name / hls_fmp4_init_filename /
// media_seg_name 按进程 cwd 解析（曾实测写进仓库根目录），因此统一以目标
// 目录为 cwd 运行，所有输出名用纯相对名，MPD 中的相对 URI 也可直接回放。
run(FFMPEG, [
  "-hide_banner", "-loglevel", "error", "-y", "-i", poolMp4,
  "-map", "0:v:0", "-c", "copy",
  "-f", "hls", "-hls_segment_type", "fmp4", "-hls_time", String(SEG_SEC),
  "-hls_list_size", "0", "-hls_playlist_type", "vod",
  "-hls_fmp4_init_filename", "init.mp4",
  "-hls_segment_filename", "seg-%05d.m4s",
  "index.m3u8",
], 1800000, HLS_DIR);
}

// ---------- 3b. HLS fMP4 音轨素材池（音频单轨，供双轨主清单引用） ----------
const HLS_AUDIO_DIR = path.join(HLS_DIR, "audio");
fs.mkdirSync(HLS_AUDIO_DIR, { recursive: true });
if (!have(path.join(HLS_AUDIO_DIR, "index.m3u8"))) {
console.log("生成 HLS fMP4 音轨素材池…");
run(FFMPEG, [
  "-hide_banner", "-loglevel", "error", "-y", "-i", poolMp4,
  "-map", "0:a:0", "-c", "copy",
  "-f", "hls", "-hls_segment_type", "fmp4", "-hls_time", String(SEG_SEC),
  "-hls_list_size", "0", "-hls_playlist_type", "vod",
  "-hls_fmp4_init_filename", "init.mp4",
  "-hls_segment_filename", "seg-%05d.m4s",
  "index.m3u8",
], 1800000, HLS_AUDIO_DIR);
}

// ---------- 4. DASH 素材池（双轨，SegmentTemplate 无 timeline） ----------
const DASH_DIR = path.join(FIX, "dash");
fs.mkdirSync(DASH_DIR, { recursive: true });
if (!have(path.join(DASH_DIR, "manifest.mpd"))) {
console.log("生成 DASH 素材池…");
run(FFMPEG, [
  "-hide_banner", "-loglevel", "error", "-y", "-i", poolMp4,
  "-map", "0:v:0", "-map", "0:a:0", "-c", "copy",
  "-f", "dash", "-use_template", "1", "-use_timeline", "0",
  "-seg_duration", String(SEG_SEC),
  "-init_seg_name", "init-$RepresentationID$.m4s",
  "-media_seg_name", "seg-$RepresentationID$-$Number%05d$.m4s",
  "manifest.mpd",
], 1800000, DASH_DIR);
}

// ---------- 5. HLS 档位清单（真实分片最大前缀） ----------
const hlsLines = fs.readFileSync(path.join(HLS_DIR, "index.m3u8"), "utf8").split(/\r?\n/);
const hlsHeader = [];
const hlsPairs = []; // { extinf, uri, bytes }
for (let i = 0; i < hlsLines.length; i++) {
  const line = hlsLines[i];
  if (!line) continue;
  if (line.startsWith("#EXTINF:")) {
    const uri = hlsLines[i + 1];
    assert.ok(uri && !uri.startsWith("#"), `HLS 清单 EXTINF 后缺分片 URI：${i}`);
    hlsPairs.push({ extinf: line, uri, bytes: size(path.join(HLS_DIR, uri)) });
    i++;
  } else if (line.startsWith("#EXT-X-ENDLIST")) {
    continue;
  } else if (hlsPairs.length === 0) {
    hlsHeader.push(line);
  }
}
const hlsInit = path.join(HLS_DIR, "init.mp4");
const hlsInitBytes = size(hlsInit);
assert.ok(hlsPairs.length >= 80, `HLS 分片数异常：${hlsPairs.length}`);

function hlsTier(mib) {
  let bytes = hlsInitBytes, count = 0;
  for (const pair of hlsPairs) {
    if (bytes + pair.bytes > mib * MiB) break;
    bytes += pair.bytes;
    count++;
  }
  assert.ok(count > 0, `HLS ${mib} MiB 档放不下任何分片`);
  assert.ok(count < hlsPairs.length, `HLS ${mib} MiB 档占满了整个素材池，无法验证上限`);
  const prefix = hlsPairs.slice(0, count);
  const target = Math.max(...prefix.map((p) => Math.ceil(parseFloat(p.extinf.slice(8)))));
  const header = hlsHeader.map((line) =>
    line.startsWith("#EXT-X-TARGETDURATION:") ? `#EXT-X-TARGETDURATION:${target}` : line);
  const name = `single-${mib}.m3u8`;
  fs.writeFileSync(path.join(HLS_DIR, name),
    [...header, ...prefix.flatMap((p) => [p.extinf, p.uri]), "#EXT-X-ENDLIST", ""].join("\n"));
  const sha = sha256Concat([hlsInit, ...prefix.map((p) => path.join(HLS_DIR, p.uri))]);
  return {
    name, url: `/hls/${name}`, segments: count, durationSec: count * SEG_SEC,
    bytes, sha256: sha, initBytes: hlsInitBytes, targetDuration: target,
  };
}

// ---------- 6. DASH 档位 MPD（改时长；单轨删音频 AdaptationSet） ----------
const poolMpd = fs.readFileSync(path.join(DASH_DIR, "manifest.mpd"), "utf8");
const segTemplate = poolMpd.match(/<SegmentTemplate\b[^>]*>/)?.[0];
assert.ok(segTemplate, "MPD 缺少 SegmentTemplate");
const timescale = Number(segTemplate.match(/\btimescale="(\d+)"/)[1]);
const templateDuration = Number(segTemplate.match(/\bduration="(\d+)"/)[1]);
assert.equal(templateDuration / timescale, SEG_SEC, "DASH 分片时长应为 10s");
const poolSegCount = Math.ceil(POOL_SEC * timescale / templateDuration);
const dashInit0 = path.join(DASH_DIR, "init-0.m4s");
const dashInit1 = path.join(DASH_DIR, "init-1.m4s");
const segFile = (id, i) => path.join(DASH_DIR, `seg-${id}-${String(i + 1).padStart(5, "0")}.m4s`);
// ffmpeg 模板形态会多写一个 MPD 不引用的末尾音频分片，按 MPD 声明数取片。
for (let i = 0; i < poolSegCount; i++) {
  assert.ok(fs.existsSync(segFile(0, i)), `缺视频分片 ${i}`);
  assert.ok(fs.existsSync(segFile(1, i)), `缺音频分片 ${i}`);
}
const audioSetRe = /<AdaptationSet\b[^>]*>[\s\S]*?<\/AdaptationSet>/g;
const mpdBlocks = poolMpd.match(audioSetRe) ?? [];
const audioBlocks = mpdBlocks.filter((b) => /contentType="audio"|mimeType="audio\/mp4"/.test(b));
assert.equal(audioBlocks.length, 1, "应恰有 1 个音频 AdaptationSet");

function trimMpd(mpd, seconds) {
  const dur = isoDuration(seconds);
  let out = mpd.replace(/mediaPresentationDuration="[^"]*"/, `mediaPresentationDuration="${dur}"`);
  out = out.replace(/(<Period\b[^>]*\bduration=")[^"]*(")/, `$1${dur}$2`);
  return out;
}

function dashTier(mib, dual) {
  const ids = dual ? [0, 1] : [0];
  let bytes = ids.reduce((sum, id) => sum + size(path.join(DASH_DIR, `init-${id}.m4s`)), 0);
  let count = 0;
  for (let i = 0; i < poolSegCount; i++) {
    const add = ids.reduce((sum, id) => sum + size(segFile(id, i)), 0);
    if (bytes + add > mib * MiB) break;
    bytes += add;
    count++;
  }
  assert.ok(count > 0, `DASH ${mib} MiB 档放不下任何分片`);
  let mpd = trimMpd(poolMpd, count * SEG_SEC);
  if (!dual) mpd = mpd.replace(audioBlocks[0], "");
  const name = `${dual ? "dual" : "single"}-${mib}.mpd`;
  fs.writeFileSync(path.join(DASH_DIR, name), mpd);
  const files = [
    ...ids.map((id) => path.join(DASH_DIR, `init-${id}.m4s`)),
    ...Array.from({ length: count }, (_, i) => ids.map((id) => segFile(id, i))).flat(),
  ];
  const entry = {
    name, url: `/dash/${name}`, segments: count, durationSec: count * SEG_SEC, bytes,
  };
  if (dual) {
    entry.initBytes = size(dashInit0);
    entry.audioInitBytes = size(dashInit1);
    entry.videoBytes = entry.initBytes + Array.from({ length: count }, (_, i) => size(segFile(0, i))).reduce((a, b) => a + b, 0);
    entry.audioBytes = bytes - entry.videoBytes;
  } else {
    entry.sha256 = sha256Concat(files);
    entry.initBytes = size(dashInit0);
  }
  return entry;
}

const tiers = {};
for (const mib of HLS_SINGLE_TIERS) tiers[`hls-single-${mib}`] = hlsTier(mib);
for (const mib of DASH_SINGLE_TIERS) tiers[`dash-single-${mib}`] = dashTier(mib, false);
for (const mib of DUAL_TIERS) tiers[`dash-dual-${mib}`] = dashTier(mib, true);

// ---------- 5b. HLS 双轨档位（主清单引用视频单轨清单 + EXT-X-MEDIA fMP4 音轨） ----------
const hlsAudioLines = fs.readFileSync(path.join(HLS_AUDIO_DIR, "index.m3u8"), "utf8").split(/\r?\n/);
const hlsAudioHeader = [];
const hlsAudioPairs = []; // { extinf, uri, bytes }
for (let i = 0; i < hlsAudioLines.length; i++) {
  const line = hlsAudioLines[i];
  if (!line) continue;
  if (line.startsWith("#EXTINF:")) {
    const uri = hlsAudioLines[i + 1];
    assert.ok(uri && !uri.startsWith("#"), `音轨清单 EXTINF 后缺分片 URI：${i}`);
    hlsAudioPairs.push({ extinf: line, uri, bytes: size(path.join(HLS_AUDIO_DIR, uri)) });
    i++;
  } else if (line.startsWith("#EXT-X-ENDLIST")) {
    continue;
  } else if (hlsAudioPairs.length === 0) {
    hlsAudioHeader.push(line);
  }
}
const hlsAudioInit = path.join(HLS_AUDIO_DIR, "init.mp4");
const hlsAudioInitBytes = size(hlsAudioInit);
assert.ok(hlsAudioPairs.length >= hlsPairs.length,
  `音轨分片数（${hlsAudioPairs.length}）不应少于视频（${hlsPairs.length}）`);

/**
 * 视频前缀与 hlsTier 相同（另写一份 single-<mib>.m3u8），音轨取同片数前缀；
 * 主清单用 EXT-X-MEDIA 声明默认音轨，供扩展按双轨下载。
 */
function hlsDualTier(mib) {
  const video = hlsTier(mib);
  const prefix = hlsAudioPairs.slice(0, video.segments);
  const target = Math.max(video.targetDuration, ...prefix.map((p) => Math.ceil(parseFloat(p.extinf.slice(8)))));
  const audioName = `dual-${mib}.m3u8`;
  const audioHeader = hlsAudioHeader.map((line) =>
    line.startsWith("#EXT-X-TARGETDURATION:") ? `#EXT-X-TARGETDURATION:${target}` : line);
  fs.writeFileSync(path.join(HLS_AUDIO_DIR, audioName),
    [...audioHeader, ...prefix.flatMap((p) => [p.extinf, p.uri]), "#EXT-X-ENDLIST", ""].join("\n"));
  const name = `dual-${mib}.m3u8`;
  fs.writeFileSync(path.join(HLS_DIR, name), [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",LANGUAGE="zh",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="audio/${audioName}"`,
    `#EXT-X-STREAM-INF:BANDWIDTH=22100000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"`,
    video.name,
    "",
  ].join("\n"));
  const audioBytes = hlsAudioInitBytes + prefix.reduce((sum, p) => sum + p.bytes, 0);
  return {
    name, url: `/hls/${name}`, segments: video.segments, durationSec: video.durationSec,
    bytes: video.bytes + audioBytes, videoBytes: video.bytes, audioBytes,
    initBytes: video.initBytes, audioInitBytes: hlsAudioInitBytes, targetDuration: target,
  };
}
for (const mib of HLS_DUAL_TIERS) tiers[`hls-dual-${mib}`] = hlsDualTier(mib);

// ---------- 7. 双轨参考（档位实际分片独立 mux） ----------
// 不用 pool.ts 前缀 -c copy：TS 流拷贝在 -t 之后会多带 ≤2 帧、音频帧数也与
// DASH 分片实际打包量不符（实测 40s 档：参考 1002/1875 vs 分片 1000/1873），
// 会导致与导出产物必然不一致。这里把档位真正引用的分片分别拼接后由 FFmpeg
// 独立 mux 成 TS，保证参考与档位内容逐包一致、帧数可比。
const REF_DIR = path.join(FIX, "ref");
fs.mkdirSync(REF_DIR, { recursive: true });
// 各双轨档位两轨的 init + 分片文件（按计划顺序）
const hlsVideoSeg = (i) => path.join(HLS_DIR, hlsPairs[i].uri);
const hlsAudioSeg = (i) => path.join(HLS_AUDIO_DIR, hlsAudioPairs[i].uri);
const dualSpecs = [
  ...DUAL_TIERS.map((mib) => ({
    key: `dash-dual-${mib}`, ref: `dual-${mib}.ts`,
    video: (n) => [dashInit0, ...Array.from({ length: n }, (_, i) => segFile(0, i))],
    audio: (n) => [dashInit1, ...Array.from({ length: n }, (_, i) => segFile(1, i))],
  })),
  ...HLS_DUAL_TIERS.map((mib) => ({
    key: `hls-dual-${mib}`, ref: `hls-dual-${mib}.ts`,
    video: (n) => [hlsInit, ...Array.from({ length: n }, (_, i) => hlsVideoSeg(i))],
    audio: (n) => [hlsAudioInit, ...Array.from({ length: n }, (_, i) => hlsAudioSeg(i))],
  })),
];
for (const spec of dualSpecs) {
  const tier = tiers[spec.key];
  const refFile = path.join(REF_DIR, spec.ref);
  if (have(refFile) && previous?.tiers?.[spec.key]?.reference) {
    tier.reference = previous.tiers[spec.key].reference;
    continue;
  }
  const key = spec.key;
  console.log(`生成双轨参考 ref/${spec.ref}（${tier.durationSec}s，${tier.segments} 片）…`);
  const videoTmp = path.join(FIX, `tmp-ref-v-${key}.mp4`);
  const audioTmp = path.join(FIX, `tmp-ref-a-${key}.mp4`);
  concatFiles(spec.video(tier.segments), videoTmp);
  concatFiles(spec.audio(tier.segments), audioTmp);
  try {
    run(FFMPEG, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", videoTmp, "-i", audioTmp,
      "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", refFile,
    ]);
  } finally {
    fs.rmSync(videoTmp, { force: true });
    fs.rmSync(audioTmp, { force: true });
  }
  const p = probe(refFile);
  const video = p.streams.find((s) => s.codec_type === "video");
  const audio = p.streams.find((s) => s.codec_type === "audio");
  assert.equal(video.codec_name, "h264");
  assert.equal(audio.codec_name, "aac");
  const videoFrames = Number(video.nb_read_frames);
  const audioFrames = Number(audio.nb_read_frames);
  const duration = Number(p.format.duration);
  const startOffset = Number(audio.start_time) - Number(video.start_time);
  assert.equal(videoFrames, tier.segments * SEG_SEC * FPS, "参考视频帧数应精确");
  assert.ok(audioFrames > 0, "参考音频应为可解码帧");
  assert.ok(Math.abs(duration - tier.durationSec) <= durationTolerance(tier.segments),
    `参考时长偏差超容差（${duration} vs ${tier.durationSec}）`);
  assert.ok(Math.abs(startOffset) < 0.08, "参考音画起点偏差超 80ms");
  fullDecode(refFile, ["-map", "0:v:0", "-map", "0:a:0"]);
  tier.reference = {
    path: `ref/${spec.ref}`, bytes: size(refFile), sha256: sha256File(refFile),
    videoFrames, audioFrames, duration, startOffset,
  };
  console.log(JSON.stringify({ ref: tier.reference }));
}

// ---------- 7b. 双轨流式复用的预期产物（旧全量 remuxFmp4 独立计算） ----------
// 阶段 2 的流式路径与旧全量路径共用 rebuildMoov；对合法输入两者必须逐字节一致。
// 这里用 esbuild 打包生产源码中的 remuxFmp4，在 Node 里按「init + 全部分片」
// 喂入，得到每个双轨档位的产物字节 / SHA-256，供浏览器导出结果对账。
// 全量路径峰值内存约为档位的 3 倍（输入 + 分片副本 + 产物），2048 MiB 档约 6 GiB，
// 因此每个档位在独立子进程中计算，结束后立即释放。
const REMUX_CHILD = `
import fs from "node:fs";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
const spec = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const { remuxFmp4 } = await import(pathToFileURL(spec.bundle).href);
const readAll = (files) => {
  const total = files.reduce((sum, f) => sum + fs.statSync(f).size, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const file of files) {
    const fd = fs.openSync(file, "r");
    try {
      let n;
      while (offset < out.length && (n = fs.readSync(fd, out, offset, out.length - offset)) > 0) offset += n;
    } finally { fs.closeSync(fd); }
  }
  return out;
};
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const out = remuxFmp4(readAll(spec.video), readAll(spec.audio));
const headBytes = out.length - spec.videoSegBytes - spec.audioSegBytes;
const result = { bytes: out.length, sha256: sha(out), headBytes, headSha256: sha(out.subarray(0, headBytes)) };
fs.writeFileSync(spec.out, JSON.stringify(result));
`;
async function writeRemuxExpected() {
  const outDir = path.join(REF_DIR, "remux");
  fs.mkdirSync(outDir, { recursive: true });
  const bundle = path.join(outDir, "mp4Remux.bundle.mjs");
  const { build } = await import("esbuild");
  await build({
    entryPoints: [path.join(ROOT, "src/services/mp4Remux.ts")], bundle: true, format: "esm",
    platform: "node", outfile: bundle, logLevel: "silent",
  });
  for (const spec of dualSpecs) {
    const tier = tiers[spec.key];
    const outFile = path.join(outDir, `${spec.key}.json`);
    const keep = have(outFile) && previous?.tiers?.[spec.key]?.remuxExpected;
    if (keep) { tier.remuxExpected = previous.tiers[spec.key].remuxExpected; continue; }
    console.log(`计算 ${spec.key} 旧全量 remux 预期产物（${tier.segments} 片）…`);
    // 产物布局 = 重组头（ftyp+moov）+ 视频分片原样 + 音频分片改写（字节数不变）
    const videoSegBytes = tier.videoBytes - tier.initBytes;
    const audioSegBytes = tier.audioBytes - tier.audioInitBytes;
    const specFile = path.join(outDir, `tmp-${spec.key}.spec.json`);
    fs.writeFileSync(specFile, JSON.stringify({
      bundle, out: outFile, video: spec.video(tier.segments), audio: spec.audio(tier.segments),
      videoSegBytes, audioSegBytes,
    }));
    try {
      run(process.execPath, ["--input-type=module", "-e", REMUX_CHILD, specFile], 1800000);
    } finally { fs.rmSync(specFile, { force: true }); }
    const result = JSON.parse(fs.readFileSync(outFile, "utf8"));
    assert.equal(result.bytes, result.headBytes + videoSegBytes + audioSegBytes,
      `${spec.key} 产物字节应 = 重组头 + 视频分片 + 音频分片`);
    tier.remuxExpected = { path: `ref/remux/${spec.key}.json`, ...result };
    console.log(JSON.stringify({ remuxExpected: tier.remuxExpected }));
  }
}

await writeRemuxExpected();

// ---------- 8. 单轨档位校验（拼接 → probe → 完整解码） ----------
for (const [key, tier] of Object.entries(tiers)) {
  // 双轨档位由 ref/dual-*.ts 与 ref/remux/*.json 单独校验
  if (key.includes("-dual-")) continue;
  if (previous?.tiers?.[key]?.verified) { tier.verified = previous.tiers[key].verified; continue; }
  const dir = key.startsWith("hls") ? HLS_DIR : DASH_DIR;
  const files = key.startsWith("hls")
    ? [hlsInit, ...Array.from({ length: tier.segments }, (_, i) => path.join(HLS_DIR, hlsPairs[i].uri))]
    : [dashInit0, ...Array.from({ length: tier.segments }, (_, i) => segFile(0, i))];
  const tmp = path.join(FIX, `tmp-verify-${key}.mp4`);
  console.log(`校验 ${key}（${tier.segments} 片，${(tier.bytes / MiB).toFixed(1)} MiB）…`);
  const out = fs.openSync(tmp, "w");
  try {
    for (const file of files) {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(8 * MiB);
        let n;
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) fs.writeSync(out, buf, 0, n);
      } finally { fs.closeSync(fd); }
    }
  } finally { fs.closeSync(out); }
  try {
    assert.equal(size(tmp), tier.bytes);
    assert.equal(sha256File(tmp), tier.sha256, `${key} 拼接 SHA 与预测不符`);
    // 超大档位不做两遍全量解析：容器/时长用浅探测，帧数取完整解码的输出计数。
    const p = probe(tmp, false);
    assert.equal(p.streams.length, 1, `${key} 应为单视频轨`);
    assert.equal(p.streams[0].codec_name, "h264");
    const frames = fullDecode(tmp, ["-map", "0:v:0"]);
    assert.equal(frames, tier.segments * SEG_SEC * FPS, `${key} 帧数应精确`);
    assert.ok(Math.abs(Number(p.format.duration) - tier.durationSec) <= durationTolerance(tier.segments),
      `${key} 时长偏差超容差（${p.format.duration} vs ${tier.durationSec}）`);
    tier.verified = { videoFrames: frames, duration: Number(p.format.duration) };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// ---------- 9. manifest.json ----------
function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out.sort();
}
const files = walk(FIX)
  .filter((f) => f !== MANIFEST && path.basename(f) !== "concat.txt")
  .map((f) => ({ path: path.relative(FIX, f).split(path.sep).join("/"), bytes: size(f) }));
const manifest = {
  generatedAt: new Date().toISOString(),
  ffmpegVersion,
  encode: { video: VENC.join(" "), audio: AENC.join(" "), fps: FPS, masterSec: MASTER_SEC, repeat: REPEAT, segSec: SEG_SEC },
  // --extend 模式素材池未变，沿用已有摘要（避免重新散列 5.4 GiB）
  pool: previous?.pool ?? {
    bytes: size(poolFile), sha256: sha256File(poolFile),
    duration: Number(probe(poolFile, false).format.duration),
  },
  master: { bytes: size(masterFile), sha256: sha256File(masterFile) },
  hlsPool: { initBytes: hlsInitBytes, segments: hlsPairs.length },
  dashPool: { segments: poolSegCount, timescale, templateDuration },
  tiers,
  files,
};
fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2));
console.log(JSON.stringify({ manifest: MANIFEST, tiers: Object.fromEntries(Object.entries(tiers).map(([k, t]) => [k, { segments: t.segments, bytes: t.bytes }])) }));
console.log("夹具生成完成。");
