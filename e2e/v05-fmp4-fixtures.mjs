#!/usr/bin/env node
/**
 * V0.5.0 阶段 0：fMP4 内存路径量测基线夹具生成（纯测试工具，不改生产代码）。
 *
 * 用 FFmpeg 生成真实可解码的 1080p H.264 + AAC fMP4 素材池，并按
 * 「真实分片最大前缀 ≤ 目标 MiB」裁剪出各容量档位（不做 null 填充）：
 *   - HLS fMP4 单轨（EXT-X-MAP）：100 / 512 / 2048 / 5120 MiB
 *   - DASH 单轨（仅视频 AdaptationSet）：100 / 512 / 2048 MiB
 *   - DASH 双轨（视频 + 音频，走 remux）：100 / 512 / 1024 MiB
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
 * 用法：
 *   node e2e/v05-fmp4-fixtures.mjs           # 幂等：已存在且完整则跳过
 *   node e2e/v05-fmp4-fixtures.mjs --force   # 强制重建
 *   node e2e/v05-fmp4-fixtures.mjs --check   # 只校验文件存在与大小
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
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const FFPROBE = process.env.FFPROBE || "ffprobe";

const SEG_SEC = 10;
const FPS = 25;
const MASTER_SEC = 60;
const REPEAT = 38;
const POOL_SEC = MASTER_SEC * REPEAT;
const HLS_SINGLE_TIERS = [100, 512, 2048, 5120];
const DASH_SINGLE_TIERS = [100, 512, 2048];
const DUAL_TIERS = [100, 512, 1024];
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

// ---------- 幂等 / --check ----------
if (fs.existsSync(MANIFEST) && !FORCE) {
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

const ffmpegVersion = run(FFMPEG, ["-version"]).split("\n")[0].trim();
console.log(ffmpegVersion);

// ---------- 1. master.ts（60s 真实编码） ----------
const masterFile = path.join(FIX, "master.ts");
console.log("生成 master.ts（60s 1080p25 + AAC）…");
run(FFMPEG, [
  "-hide_banner", "-loglevel", "error", "-y",
  "-f", "lavfi", "-i", `testsrc2=size=1920x1080:rate=${FPS}`,
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-t", String(MASTER_SEC), ...VENC, ...AENC, masterFile,
]);

// ---------- 2. pool.ts（concat 无损重复 REPEAT 次 → POOL_SEC） ----------
const poolFile = path.join(FIX, "pool.ts");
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

// ---------- 2b. pool.mp4（非分片中转，供 avcC extradata） ----------
// TS 不携带 avcC extradata；分片复用器（HLS fMP4/DASH）在首包经过 bsf 之前
// 就要写 init 头，直接对分片输出挂 extract_extradata 无效（实测报
// "Tag [27] incompatible with avc1"）。非分片 MP4 的 moov 在尾部写入，
// 此时 extradata 已从带内 SPS/PPS 提取，后续 HLS/DASH 均从 pool.mp4 转封装。
const poolMp4 = path.join(FIX, "pool.mp4");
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

// ---------- 3. HLS fMP4 素材池（视频单轨） ----------
const HLS_DIR = path.join(FIX, "hls");
fs.mkdirSync(HLS_DIR, { recursive: true });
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

// ---------- 4. DASH 素材池（双轨，SegmentTemplate 无 timeline） ----------
const DASH_DIR = path.join(FIX, "dash");
fs.mkdirSync(DASH_DIR, { recursive: true });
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
    entry.videoBytes = size(dashInit0) + Array.from({ length: count }, (_, i) => size(segFile(0, i))).reduce((a, b) => a + b, 0);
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

// ---------- 7. 双轨参考（档位实际分片独立 mux） ----------
// 不用 pool.ts 前缀 -c copy：TS 流拷贝在 -t 之后会多带 ≤2 帧、音频帧数也与
// DASH 分片实际打包量不符（实测 40s 档：参考 1002/1875 vs 分片 1000/1873），
// 会导致与导出产物必然不一致。这里把档位真正引用的分片分别拼接后由 FFmpeg
// 独立 mux 成 TS，保证参考与档位内容逐包一致、帧数可比。
const REF_DIR = path.join(FIX, "ref");
fs.mkdirSync(REF_DIR, { recursive: true });
for (const mib of DUAL_TIERS) {
  const tier = tiers[`dash-dual-${mib}`];
  const refFile = path.join(REF_DIR, `dual-${mib}.ts`);
  console.log(`生成双轨参考 ref/dual-${mib}.ts（${tier.durationSec}s，${tier.segments} 片）…`);
  const videoTmp = path.join(FIX, `tmp-ref-v-${mib}.mp4`);
  const audioTmp = path.join(FIX, `tmp-ref-a-${mib}.mp4`);
  const segs = (id) => Array.from({ length: tier.segments }, (_, i) => segFile(id, i));
  concatFiles([dashInit0, ...segs(0)], videoTmp);
  concatFiles([dashInit1, ...segs(1)], audioTmp);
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
    path: `ref/dual-${mib}.ts`, bytes: size(refFile), sha256: sha256File(refFile),
    videoFrames, audioFrames, duration, startOffset,
  };
  console.log(JSON.stringify({ ref: tier.reference }));
}

// ---------- 8. 单轨档位校验（拼接 → probe → 完整解码） ----------
for (const [key, tier] of Object.entries(tiers)) {
  if (key.startsWith("dash-dual")) continue;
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
  pool: {
    bytes: size(poolFile), sha256: sha256File(poolFile),
    duration: Number(poolProbe.format.duration),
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