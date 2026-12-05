#!/usr/bin/env node
/**
 * V0.2.5-D3-A 真实 HLS 测试素材生成。
 *
 * 用 FFmpeg 从 lavfi（testsrc2 + sine）生成**真实可解码**的 H.264 + AAC
 * HLS 素材，覆盖任务书要求的 9 种形态。素材不进入 git（见 .gitignore），
 * 生成的 manifest.json 记录每个样本的编码参数、时长与全部文件 SHA256。
 *
 * s9 另需 GPAC/MP4Box（非 FFmpeg 封装器）完成加密与分片；可通过 PATH 或
 * 环境变量 MP4BOX 指定其可执行文件。**未找到 GPAC 时跳过 s9 而非中断**，其余样本
 * 照常生成（便于在无 GPAC 的 CI / 新开发机上使用）。显式设置 MP4BOX 时只使用该
 * 路径（不再回退），使「显式指定」可预期、可测试。
 *
 * 用法：
 *   node e2e/media/generate.mjs            # 已存在则跳过（无 GPAC 时跳过 s9）
 *   node e2e/media/generate.mjs --force    # 强制重建
 *   node e2e/media/generate.mjs --check    # 只校验样本与 manifest.json 是否一致
 *
 * 注意：FFmpeg / ffprobe 仅作开发与测试工具，不进入扩展运行时依赖。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_DIR = path.join(here, "samples");
const MANIFEST_PATH = path.join(here, "manifest.json");
const FORCE = process.argv.includes("--force");
const CHECK = process.argv.includes("--check");

// ---------- 通用编码参数 ----------

const VIDEO_SRC = "testsrc2=size=640x360:rate=25";
const AUDIO_SRC = "sine=frequency=440:sample_rate=48000";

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

const DURATION_SEC = 6;
const DURATION = ["-t", String(DURATION_SEC)];
const HLS_COMMON = [
  "-f", "hls",
  "-hls_time", "2",
  "-hls_list_size", "0",
  "-hls_playlist_type", "vod",
];

// AES-128 / SAMPLE-AES-CTR 测试密钥、IV、KID（仅用于本地测试，确定性以便复现）
const KEY_HEX = "000102030405060708090a0b0c0d0e0f";
const IV_HEX = "00000000000000000000000000000001";
const KID_HEX = "000102030405060708090a0b0c0d0e0f";

// GPAC/MP4Box CryptFile：按 ISO 23001-7 的 `cenc` 方案（AES-128-CTR）加密，
// 每样本 8 字节 IV（与 s8 的 FFmpeg 产物一致，便于复用同一密钥解密）。
const GPAC_DRM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GPACDRM type="CENC AES-CTR">
  <CrypTrack IsEncrypted="1" IV_size="8" first_IV="0x0000000000000001">
    <key KID="0x${KID_HEX}" value="0x${KEY_HEX}"/>
  </CrypTrack>
</GPACDRM>
`;

function inputs() {
  return ["-f", "lavfi", "-i", VIDEO_SRC, "-f", "lavfi", "-i", AUDIO_SRC];
}

// ---------- 样本定义 ----------

/**
 * 每个样本：
 * - id/dir：输出目录 samples/<id>
 * - title：说明
 * - args：ffmpeg 参数（相对 e2e/media 执行）
 * - targets：需要 ffprobe 的播放列表（用于记录媒体属性）
 * - prepare：生成前准备（如写 key.bin / keyinfo.txt）
 */
const SAMPLES = [
  {
    id: "s1-ts",
    title: "H.264 + AAC，MPEG-TS",
    args: (dir) => [
      ...inputs(),
      ...DURATION,
      ...VENC,
      ...AENC,
      ...HLS_COMMON,
      "-hls_segment_type", "mpegts",
      "-hls_segment_filename", `${dir}/seg%03d.ts`,
      `${dir}/index.m3u8`,
    ],
    targets: [{ label: "video+audio", playlist: "index.m3u8" }],
  },
  ...[
    { id: "s1-ts-bframes", title: "H.264 B 帧 + AAC，MPEG-TS", video: ["-bf", "2", "-b_strategy", "0"] },
    { id: "s1-ts-no-aud", title: "无 AUD 的 H.264 + AAC，MPEG-TS", video: ["-bf", "0"], noAud: true },
  ].map(({ id, title, video, noAud }) => ({
    id, title, noAud,
    args: (dir) => [
      ...inputs(), ...DURATION, ...VENC, ...video, ...AENC, ...HLS_COMMON,
      "-hls_segment_type", "mpegts", "-hls_segment_filename", `${dir}/seg%03d.ts`, `${dir}/index.m3u8`,
    ],
    targets: [{ label: "video+audio", playlist: "index.m3u8" }],
  })),
  {
    id: "s2-fmp4",
    title: "H.264 + AAC，fMP4",
    args: (dir) => [
      ...inputs(),
      ...DURATION,
      ...VENC,
      ...AENC,
      ...HLS_COMMON,
      "-hls_segment_type", "fmp4",
      "-hls_fmp4_init_filename", "init.mp4",
      "-hls_segment_filename", `${dir}/seg%03d.m4s`,
      `${dir}/index.m3u8`,
    ],
    targets: [{ label: "video+audio", playlist: "index.m3u8" }],
  },
  {
    id: "s3-fmp4-audio",
    title: "fMP4 视频 + 独立 AAC 音轨",
    args: (dir) => [
      ...inputs(),
      ...DURATION,
      ...VENC,
      ...AENC,
      ...HLS_COMMON,
      "-hls_segment_type", "fmp4",
      "-hls_fmp4_init_filename", "init-%v.mp4",
      "-master_pl_name", "master.m3u8",
      // agroup 把音频划为独立 rendition：视频分片只含视频，音频单独成播放列表
      "-var_stream_map", "v:0,agroup:aud a:0,agroup:aud",
      "-map", "0:v", "-map", "1:a",
      "-hls_segment_filename", `${dir}/%v/seg%03d.m4s`,
      `${dir}/%v/index.m3u8`,
    ],
    targets: [
      { label: "video", playlist: "0/index.m3u8" },
      { label: "audio", playlist: "1/index.m3u8" },
    ],
  },
  {
    id: "s4-ts-audio",
    title: "TS 视频 + 独立 AAC 音轨",
    args: (dir) => [
      ...inputs(),
      ...DURATION,
      ...VENC,
      ...AENC,
      ...HLS_COMMON,
      "-hls_segment_type", "mpegts",
      "-master_pl_name", "master.m3u8",
      "-var_stream_map", "v:0,agroup:aud a:0,agroup:aud",
      "-map", "0:v", "-map", "1:a",
      "-hls_segment_filename", `${dir}/%v/seg%03d.ts`,
      `${dir}/%v/index.m3u8`,
    ],
    targets: [
      { label: "video", playlist: "0/index.m3u8" },
      { label: "audio", playlist: "1/index.m3u8" },
    ],
  },
  {
    id: "s5-ts-aes",
    title: "AES-128 加密 MPEG-TS",
    prepare: writeKey,
    args: (dir) => [
      ...inputs(),
      ...DURATION,
      ...VENC,
      ...AENC,
      ...HLS_COMMON,
      "-hls_segment_type", "mpegts",
      "-hls_key_info_file", `${dir}/keyinfo.txt`,
      "-hls_segment_filename", `${dir}/seg%03d.ts`,
      `${dir}/index.m3u8`,
    ],
    targets: [{ label: "video+audio", playlist: "index.m3u8" }],
  },
  {
    id: "s6-fmp4-aes",
    title: "AES-128 加密 fMP4",
    prepare: writeKey,
    // FFmpeg 的 HLS 封装器不支持加密 fMP4（Encrypted fmp4 not yet supported），
    // 因此先生成明文 fMP4，再按 RFC 8216 对每个媒体分片做 AES-128-CBC/PKCS7
    // 整段加密（初始化段 init.mp4 不加密），与下载端解密实现完全一致。
    encrypt: true,
    args: (dir) => [
      ...inputs(),
      ...DURATION,
      ...VENC,
      ...AENC,
      ...HLS_COMMON,
      "-hls_segment_type", "fmp4",
      "-hls_fmp4_init_filename", "init.mp4",
      "-hls_segment_filename", `${dir}/seg%03d.m4s`,
      `${dir}/index.m3u8`,
    ],
    targets: [{ label: "video+audio", playlist: "index.m3u8" }],
  },
  {
    id: "s7-fmp4-byterange",
    title: "带 EXT-X-BYTERANGE 的 fMP4",
    args: (dir) => [
      ...inputs(),
      ...DURATION,
      ...VENC,
      ...AENC,
      ...HLS_COMMON,
      "-hls_segment_type", "fmp4",
      "-hls_flags", "single_file",
      "-hls_fmp4_init_filename", "init.mp4",
      "-hls_segment_filename", `${dir}/media.m4s`,
      `${dir}/index.m3u8`,
    ],
    targets: [{ label: "video+audio", playlist: "index.m3u8" }],
  },
  {
    id: "s8-fmp4-cenc",
    title: "SAMPLE-AES-CTR 加密 fMP4（CENC）",
    prepare: writeCencKey,
    // FFmpeg 的 HLS 封装器不支持 CENC 加密 fMP4（会把 -encryption_* 静默忽略），
    // 但 mp4 封装器支持：先用 `+frag_keyframe+empty_moov+default_base_moof+separate_moof`
    // 生成「单文件加密 fMP4」（moov 含 encv/enca + sinf/tenc，moof 含 senc/saiz），
    // 再由 cencSplitFmp4() 拆成 HLS 形态（init.mp4 + 每个 moof+mdat 一片）。
    //
    // 必须加 `+separate_moof`：FFmpeg 的 mp4 CENC 封装器把视频与音频样本
    // 写入**同一个 moof** 时，音频轨的 senc 子样本划分有缺陷，任何解密器
    // （含 FFmpeg 自身的 -decryption_key）都无法还原音频。每轨独立 moof
    // 后，视频与音频均可正常解密（已用 -decryption_key 与下载引擎双向验证）。
    cenc: true,
    args: (dir) => [
      ...inputs(),
      ...DURATION,
      ...VENC,
      ...AENC,
      "-f", "mp4",
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof+separate_moof",
      "-frag_duration", "2000000",
      "-encryption_scheme", "cenc-aes-ctr",
      "-encryption_key", KEY_HEX,
      "-encryption_kid", KID_HEX,
      `${dir}/encrypted.mp4`,
    ],
    targets: [{ label: "video+audio", playlist: "index.m3u8" }],
  },
  {
    id: "s9-fmp4-cenc-gpac",
    title: "SAMPLE-AES-CTR 加密 fMP4（CENC，GPAC/MP4Box 封装）",
    prepare: writeCencKey,
    // 跨封装器（非 FFmpeg 打包器）兼容性样本：FFmpeg 只负责「编码 + 普通 MP4
    // 封装」，随后的加密（-crypt）与分片（-dash）全部由 GPAC/MP4Box 完成，
    // 因此容器布局（tfhd/trun/senc/saiz/saio/sidx/styp）均由 MP4Box 产出。
    //
    // 与 s8（FFmpeg `+separate_moof`）的关键差异：MP4Box 把视频与音频写入
    // **同一个 moof**（两个 traf，各自 data_offset），s9 因此额外覆盖
    // 「单 moof 多 traf + 各自 data_offset」的样本定位分支，以及
    // saiz/saio 辅助信息驱动的 senc 解析。
    gpac: true,
    args: (dir) => [
      ...inputs(),
      ...DURATION,
      ...VENC,
      ...AENC,
      "-f", "mp4",
      `${dir}/plain.mp4`,
    ],
    targets: [{ label: "video+audio", playlist: "index.m3u8" }],
  },
];

// ---------- 工具函数 ----------

/** 写 AES-128 密钥与 keyinfo（第 2 行是生成期可读的密钥文件路径） */
function writeKey(dir) {
  const abs = path.join(here, dir, "key.bin");
  fs.writeFileSync(abs, Buffer.from(KEY_HEX, "hex"));

  // keyinfo：URI（写入 m3u8，相对路径，HTTP 与本地都能解析）/ 本地密钥路径 / IV
  fs.writeFileSync(
    path.join(here, dir, "keyinfo.txt"),
    `key.bin\n${abs}\n${IV_HEX}\n`
  );
}

/**
 * 按 RFC 8216 对 fMP4 媒体分片做整段 AES-128-CBC/PKCS7 加密，并写入 EXT-X-KEY。
 *
 * FFmpeg 的 HLS 封装器不支持加密 fMP4（Encrypted fmp4 not yet supported），
 * 所以这里对明文分片自行加密：初始化段 init.mp4 保持明文，只有媒体分片被
 * 整段加密——与 HLS METHOD=AES-128 的语义、以及下载端解密实现一致。
 */
function encryptFmp4Segments(dir) {
  const absDir = path.join(here, dir);
  const key = Buffer.from(KEY_HEX, "hex");
  const iv = Buffer.from(IV_HEX, "hex");

  for (const name of fs.readdirSync(absDir).sort()) {
    if (!name.endsWith(".m4s")) continue;

    const file = path.join(absDir, name);
    const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
    const encrypted = Buffer.concat([
      cipher.update(fs.readFileSync(file)),
      cipher.final(),
    ]);

    fs.writeFileSync(file, encrypted);
  }

  // 在第一个媒体分片前插入 EXT-X-KEY（URI 指向同级 key.bin，IV 显式给出）
  const playlist = path.join(absDir, "index.m3u8");
  const lines = fs.readFileSync(playlist, "utf8").split("\n");
  const at = lines.findIndex((line) => line.startsWith("#EXTINF"));

  lines.splice(at, 0, `#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${IV_HEX}`);
  fs.writeFileSync(playlist, lines.join("\n"));
}

/** 写 CENC 密钥文件（EXT-X-KEY URI 指向同级 key.bin） */
function writeCencKey(dir) {
  fs.writeFileSync(
    path.join(here, dir, "key.bin"),
    Buffer.from(KEY_HEX, "hex")
  );
}

/**
 * 把 FFmpeg 用 cenc-aes-ctr 生成的「单文件加密 fMP4」拆成 HLS 形态。
 *
 * - `init.mp4`：ftyp + moov（样本入口为 encv/enca，含 sinf/tenc）；
 * - `segNNN.m4s`：每对 moof + mdat 作为一个媒体分片；
 * - `index.m3u8`：EXT-X-MAP + `EXT-X-KEY:METHOD=SAMPLE-AES-CTR` + 分片列表。
 *
 * 加密本身由 FFmpeg 按 CENC（ISO 23001-7 `cenc` 方案，AES-128-CTR）完成，
 * 这里只做容器拆分、不改样本数据；styp / sidx / mfra 等对 HLS 播放非必需，
 * 一并丢弃。
 */
function cencSplitFmp4(dir) {
  const absDir = path.join(here, dir);
  const source = path.join(absDir, "encrypted.mp4");
  const buf = fs.readFileSync(source);

  const boxes = [];
  let off = 0;

  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off);
    let header = 8;

    if (size === 1) {
      size = Number(buf.readBigUInt64BE(off + 8));
      header = 16;
    } else if (size === 0) {
      size = buf.length - off;
    }

    if (size < header || off + size > buf.length) break;

    boxes.push({
      type: buf.toString("latin1", off + 4, off + 8),
      data: buf.subarray(off, off + size),
    });
    off += size;
  }

  const initParts = [];
  const segments = [];
  let current = null;

  for (const box of boxes) {
    if (box.type === "ftyp" || box.type === "moov") {
      initParts.push(box.data);
    } else if (box.type === "moof") {
      current = [box.data];
      segments.push(current);
    } else if (box.type === "mdat" && current) {
      current.push(box.data);
    }
  }

  fs.writeFileSync(path.join(absDir, "init.mp4"), Buffer.concat(initParts));

  const perSegment = (DURATION_SEC / segments.length).toFixed(6);

  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    '#EXT-X-MAP:URI="init.mp4"',
    `#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="key.bin",KEYID=0x${KID_HEX},KEYFORMAT="identity"`,
  ];

  segments.forEach((parts, index) => {
    const name = `seg${String(index).padStart(3, "0")}.m4s`;
    fs.writeFileSync(path.join(absDir, name), Buffer.concat(parts));
    lines.push(`#EXTINF:${perSegment},`, name);
  });

  lines.push("#EXT-X-ENDLIST");

  fs.writeFileSync(
    path.join(absDir, "index.m3u8"),
    lines.join("\n") + "\n"
  );

  fs.rmSync(source);
}

/**
 * 定位 GPAC/MP4Box 可执行文件。
 *
 * 显式设置环境变量 MP4BOX 时**只**使用该路径（不再回退），使「显式指定」可预期、
 * 可测试；未设置时依次尝试 PATH 与 GPAC 各平台的默认安装位置。全部失败返回
 * `null`（不再抛错），由调用方决定是跳过 s9 还是终止。
 */
function resolveMp4box() {
  const explicit = process.env.MP4BOX;
  const candidates = explicit
    ? [explicit]
    : [
        "MP4Box",
        "mp4box",
        "C:/Program Files/GPAC/MP4Box.exe",
        "C:/Program Files/GPAC/mp4box.exe",
      ];

  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["-version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // 换下一个候选
    }
  }

  return null;
}

function runMp4box(mp4box, args) {
  execFileSync(mp4box, args, {
    cwd: here,
    stdio: ["ignore", "inherit", "inherit"],
  });
}

/**
 * 用 GPAC/MP4Box 生成跨封装器的 SAMPLE-AES-CTR（CENC）加密 HLS fMP4。
 *
 * MP4Box 不允许 `-crypt` 与 `-dash` 在同一次执行，故分两步：
 *   1. `-crypt drm.xml`：按 ISO 23001-7 `cenc` 方案逐样本加密，产出单文件
 *      `encrypted.mp4`（moov 含 encv/enca + sinf/tenc，moof 含 senc/saiz/saio）；
 *   2. `-dash`：分片为初始化段 `seg_init.mp4` 与媒体分片 `seg_N.m4s`
 *      （每片一个 moof，含视频/音频两个 traf）。
 *
 * 再把 DASH 产物整理成 HLS 形态：重命名初始化段与分片，写 `index.m3u8`
 * （`EXT-X-MAP` 指向初始化段、`EXT-X-KEY` 声明 SAMPLE-AES-CTR 与 key.bin）。
 */
function gpacCencFmp4(dir, mp4box) {
  const absDir = path.join(here, dir);
  const dashDir = path.join(absDir, "dash");

  const drm = path.join(absDir, "drm.xml");
  fs.writeFileSync(drm, GPAC_DRM_XML);

  const encrypted = path.join(absDir, "encrypted.mp4");
  const plain = path.join(absDir, "plain.mp4");

  runMp4box(mp4box, ["-crypt", drm, "-out", encrypted, plain]);

  fs.mkdirSync(dashDir, { recursive: true });
  runMp4box(mp4box, [
    "-dash", "2000",
    "-frag", "2000",
    "-segment-name", "seg_$Number$",
    "-out", path.join(dashDir, "list.mpd"),
    encrypted,
  ]);

  fs.renameSync(
    path.join(dashDir, "seg_init.mp4"),
    path.join(absDir, "init.mp4")
  );

  const segments = fs
    .readdirSync(dashDir)
    .filter((name) => /^seg_\d+\.m4s$/.test(name))
    .sort(
      (a, b) =>
        Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])
    );

  const perSegment = (DURATION_SEC / segments.length).toFixed(6);

  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    '#EXT-X-MAP:URI="init.mp4"',
    `#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="key.bin",KEYID=0x${KID_HEX},KEYFORMAT="identity"`,
  ];

  segments.forEach((name, index) => {
    const out = `seg${String(index).padStart(3, "0")}.m4s`;
    fs.renameSync(path.join(dashDir, name), path.join(absDir, out));
    lines.push(`#EXTINF:${perSegment},`, out);
  });

  lines.push("#EXT-X-ENDLIST");

  fs.writeFileSync(
    path.join(absDir, "index.m3u8"),
    lines.join("\n") + "\n"
  );

  // 清理中间产物，只保留 HLS 形态的 init + 分片 + 播放列表 + key
  fs.rmSync(dashDir, { recursive: true, force: true });
  fs.rmSync(encrypted, { force: true });
  fs.rmSync(plain, { force: true });
  fs.rmSync(drm, { force: true });
}

function runFfmpeg(args) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    cwd: here,
    stdio: ["ignore", "inherit", "inherit"],
  });
}

function ffprobeJson(file) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v", "error",
      // 加密样本要读 key.bin，FFmpeg 9 默认按扩展名拦截非媒体文件，
      // 必须显式放行（仅用于本地测试读取，不影响素材本身）
      "-allowed_extensions", "ALL",
      "-show_format",
      "-show_streams",
      "-of", "json",
      path.join(here, file),
    ],
    { cwd: here, encoding: "utf8" }
  );

  return JSON.parse(out);
}

function ffmpegVersion() {
  const line = execFileSync("ffmpeg", ["-version"], { encoding: "utf8" })
    .split("\n")[0];

  return line.trim();
}

function walk(dir) {
  const out = [];

  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);

    if (fs.statSync(full).isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push(full);
    }
  }

  return out;
}

function sha256(file) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

/** 从 ffprobe 结果里挑选任务书要求的媒体属性 */
function pickMedia(probe) {
  const streams = probe.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");

  return {
    format_name: probe.format?.format_name,
    duration: Number(probe.format?.duration ?? 0),
    size: Number(probe.format?.size ?? 0),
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
          channels: audio.channels,
          start_time: audio.start_time,
          time_base: audio.time_base,
        }
      : null,
  };
}

// ---------- 主流程 ----------

function main() {
  if (CHECK) {
    checkManifest();
    return;
  }

  fs.mkdirSync(SAMPLES_DIR, { recursive: true });

  const manifest = {
    stage: "V0.2.5-D3-A",
    generatedAt: new Date().toISOString(),
    ffmpeg: ffmpegVersion(),
    crypto: {
      algorithm: "AES-128",
      keyHex: KEY_HEX,
      ivHex: IV_HEX,
      cencKidHex: KID_HEX,
    },
    samples: [],
    skipped: [],
  };

  for (const sample of SAMPLES) {
    const dir = `samples/${sample.id}`;
    const absDir = path.join(here, dir);

    // 幂等判断：多变体样本的输出在各 %v 子目录下，不能只看根目录的 index.m3u8
    const required = [
      ...sample.targets.map((t) => path.join(absDir, t.playlist)),
      ...(sample.targets.length > 1 ? [path.join(absDir, "master.m3u8")] : []),
    ];
    const done = !FORCE && required.every((file) => fs.existsSync(file));

    if (done) {
      console.log(`[skip] ${sample.id}（已存在，--force 可重建）`);
    } else {
      // 需重新生成的 GPAC 样本：先解析 MP4Box；缺失则跳过本样本，不中断脚本
      let mp4box = null;

      if (sample.gpac) {
        mp4box = resolveMp4box();

        if (!mp4box) {
          console.log(
            `[skip] ${sample.id}（未找到 GPAC/MP4Box，跳过跨封装器样本；` +
              `安装 GPAC 或用环境变量 MP4BOX 指定后可重建）`
          );
          manifest.skipped.push({
            id: sample.id,
            reason: "未找到 GPAC/MP4Box",
          });
          continue;
        }
      }

      fs.rmSync(absDir, { recursive: true, force: true });
      fs.mkdirSync(absDir, { recursive: true });
      sample.prepare?.(dir);

      console.log(`[gen ] ${sample.id} — ${sample.title}`);
      runFfmpeg(sample.args(dir));
      if (sample.noAud) {
        // FFmpeg's TS muxer inserts AUD even if a bitstream filter removes it.
        // Replace the first NAL in each video PES with same-size filler to keep
        // timestamps, TS packetization and the decodable H.264 pictures intact.
        for (const file of walk(absDir).filter((name) => name.endsWith(".ts"))) {
          const bytes = fs.readFileSync(file);
          let removed = 0;
          for (let i = 0; i < bytes.length; i += 188) {
            if (!(bytes[i + 1] & 0x40) || !(bytes[i + 3] & 0x10)) continue;
            const pes = i + 4 + ((bytes[i + 3] & 0x20) ? 1 + bytes[i + 4] : 0);
            if (!bytes.subarray(pes, pes + 4).equals(Buffer.from([0, 0, 1, 0xe0]))) continue;
            let nal = pes + 9 + bytes[pes + 8];
            if (bytes[nal + 2] === 0) nal++;
            if (nal + 5 > i + 188 || !bytes.subarray(nal, nal + 4).equals(Buffer.from([0, 0, 1, 9]))) {
              throw new Error(`视频 PES 未以预期的 AUD 起始：${file}`);
            }
            bytes[nal + 3] = 0x0c; // filler_data
            bytes[nal + 4] = 0x80; // rbsp_trailing_bits
            removed++;
          }
          if (!removed) throw new Error(`未找到可替换的 AUD：${file}`);
          fs.writeFileSync(file, bytes);
        }
      }
      if (sample.encrypt) encryptFmp4Segments(dir);
      if (sample.cenc) cencSplitFmp4(dir);
      if (sample.gpac) gpacCencFmp4(dir, mp4box);
    }

    const targets = sample.targets.map((t) => ({
      label: t.label,
      playlist: `${dir}/${t.playlist}`,
      media: pickMedia(ffprobeJson(`${dir}/${t.playlist}`)),
    }));

    // 记录分片数量（媒体 + 初始化分片）
    const files = walk(absDir)
      .map((f) => path.relative(here, f).split(path.sep).join("/"))
      .sort();

    const segments = files.filter((f) =>
      /\.(ts|m4s)$/.test(f)
    ).length;

    manifest.samples.push({
      id: sample.id,
      title: sample.title,
      dir,
      master: targets.length > 1 ? `${dir}/master.m3u8` : null,
      targets,
      segmentFiles: segments,
      files: files.map((f) => ({
        path: f,
        size: fs.statSync(path.join(here, f)).size,
        sha256: sha256(path.join(here, f)),
      })),
    });
  }

  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n");
  console.log(
    `\nmanifest 已写入：${path.relative(process.cwd(), MANIFEST_PATH)}（${manifest.samples.length} 个样本` +
      (manifest.skipped.length ? `，跳过 ${manifest.skipped.length} 个）` : "）")
  );
}

/**
 * 校验当前磁盘样本与 `manifest.json` 是否一致（只读，不重写清单）。
 *
 * 逐文件比对**存在性**与 **SHA256**，并列出 `samples/` 下清单外多出的文件。
 * 存在缺失或 SHA256 不一致 → 退出码 1；仅「多余文件」只提示、不判失败。
 */
function checkManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(
      `未找到 ${path.relative(process.cwd(), MANIFEST_PATH)}，请先运行 node e2e/media/generate.mjs`
    );
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  const expected = new Set();
  const missing = [];
  const corrupt = [];
  let checked = 0;

  for (const sample of manifest.samples ?? []) {
    for (const file of sample.files ?? []) {
      expected.add(file.path);
      checked += 1;

      const abs = path.join(here, file.path);

      if (!fs.existsSync(abs)) {
        missing.push(file.path);
      } else if (sha256(abs) !== file.sha256) {
        corrupt.push(file.path);
      }
    }
  }

  const extra = fs.existsSync(SAMPLES_DIR)
    ? walk(SAMPLES_DIR)
        .map((f) => path.relative(here, f).split(path.sep).join("/"))
        .filter((f) => !expected.has(f))
        .sort()
    : [];

  console.log(`清单文件：${path.relative(process.cwd(), MANIFEST_PATH)}（${checked} 个文件）`);
  console.log(
    `一致：${checked - missing.length - corrupt.length}  缺失：${missing.length}  损坏：${corrupt.length}  多余：${extra.length}`
  );

  if (missing.length) {
    console.log("\n缺失：");
    for (const f of missing) console.log(`  - ${f}`);
  }
  if (corrupt.length) {
    console.log("\n损坏（SHA256 不一致）：");
    for (const f of corrupt) console.log(`  - ${f}`);
  }
  if (extra.length) {
    console.log("\n多余（清单外，仅提示）：");
    for (const f of extra) console.log(`  - ${f}`);
  }

  if (missing.length || corrupt.length) {
    console.log("\n结论：样本与清单不一致");
    process.exit(1);
  }

  console.log("\n结论：样本与清单一致");
}

main();
