#!/usr/bin/env node
/**
 * V0.2.5-D3-A 媒体验证工具（ffprobe + ffmpeg）。
 *
 * 只用于开发与测试验证，FFmpeg / ffprobe **不进入扩展运行时依赖**。
 *
 * 子命令：
 *   node e2e/media/verify.mjs samples
 *       校验 8 组样本自身：ffprobe 读取属性 + ffmpeg 解码检查，
 *       结果写入 e2e/media/reports/selfcheck.json 与 selfcheck.md。
 *
 *   node e2e/media/verify.mjs compare <source> <output> [--label s1-ts]
 *       对比「源播放列表 / 源文件」与「下载（合并后可解码的纯媒体）产物」，
 *       比较媒体流属性与解码结果（**不比较文件 SHA256**：TS 与 fMP4 容器不同）。
 *
 *   node e2e/media/verify.mjs probe <file>
 *       只打印一个文件的媒体属性。
 *
 * 注意：加密样本引用的密钥文件名为 key.bin，FFmpeg 9 默认按扩展名拦截
 * 非媒体文件，因此读取播放列表时必须带 `-allowed_extensions ALL`。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = path.join(HERE, "manifest.json");
const REPORTS = path.join(HERE, "reports");

/** 放行 key.bin 等非媒体扩展名（仅测试读取需要） */
const ALLOW_ALL = ["-allowed_extensions", "ALL"];

/**
 * `-allowed_extensions` 是 HLS demuxer 的选项，只能用在播放列表输入上；
 * 普通媒体文件（.ts / .mp4）传入会报 "Option not found"。
 */
function hlsFlags(target) {
  let pathname = target;

  try {
    if (target.includes("://")) pathname = new URL(target).pathname;
  } catch {
    // 保留原字符串
  }

  return pathname.toLowerCase().endsWith(".m3u8") ? ALLOW_ALL : [];
}

// ---------- 基础能力 ----------

/** 运行 ffprobe，返回原始 JSON 或错误 */
export function ffprobeJson(file) {
  try {
    const out = execFileSync(
      "ffprobe",
      [
        "-v", "error",
        ...hlsFlags(file),
        "-show_format",
        "-show_streams",
        "-of", "json",
        file,
      ],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
    );

    return { ok: true, data: JSON.parse(out) };
  } catch (error) {
    return { ok: false, error: String(error.stderr ?? error.message).trim() };
  }
}

/** 归一化任务书要求记录的媒体属性 */
export function pickMedia(probe) {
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
          sample_rate: Number(audio.sample_rate ?? 0),
          channels: audio.channels,
          start_time: audio.start_time,
          time_base: audio.time_base,
        }
      : null,
  };
}

/** 读取媒体属性（文件或播放列表） */
export function probeMedia(file) {
  const probed = ffprobeJson(file);

  if (!probed.ok) return { ok: false, error: probed.error };

  return { ok: true, media: pickMedia(probed.data) };
}

/** 用 ffmpeg 完整解码一遍，确认没有解码错误 */
export function decodeCheck(file) {
  try {
    execFileSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-v", "error",
        ...hlsFlags(file),
        "-i", file,
        "-f", "null",
        "-",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );

    return { ok: true, errors: [] };
  } catch (error) {
    const stderr = String(error.stderr ?? "").trim();

    return {
      ok: false,
      errors: stderr ? stderr.split(/\r?\n/).filter(Boolean) : ["ffmpeg 退出码非 0"],
    };
  }
}

// ---------- 源 / 产物对比 ----------

/** 解析 ffprobe 的帧率字符串（如 "25/1"）为数值；无法解析返回 null */
export function parseRational(text) {
  if (typeof text !== "string" || text === "") return null;

  const [num, den] = text.split("/").map(Number);

  if (!Number.isFinite(num)) return null;

  if (den === undefined) return num;
  if (!Number.isFinite(den) || den === 0) return null;

  return num / den;
}

/**
 * 对比源媒体与下载产物。
 *
 * 只比较媒体流属性与解码结果，不比较整文件 SHA256：HLS 的 TS / fMP4 分片
 * 合并后的容器与源文件本来就不同。
 */
export function compareMedia(sourceFile, outputFile) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  const source = probeMedia(sourceFile);
  const output = probeMedia(outputFile);

  add("源媒体可读取", source.ok, source.ok ? "ok" : source.error);

  if (!source.ok) {
    return { ok: false, checks, source, output };
  }

  add("产物可读取", output.ok, output.ok ? "ok" : output.error);

  if (!output.ok) {
    return { ok: false, checks, source, output };
  }

  const s = source.media;
  const o = output.media;

  add("视频轨存在", !!o.video, o.video ? `${o.video.codec_name} ${o.video.width}x${o.video.height}` : "产物无视频轨");

  if (s.audio) {
    add("音频轨存在", !!o.audio, o.audio ? `${o.audio.codec_name} ${o.audio.sample_rate}Hz` : "产物无音频轨，源含音频");
  } else {
    add("音频轨存在", true, "源本身无音频，跳过");
  }

  if (s.video && o.video) {
    add(
      "视频编码一致",
      s.video.codec_name === o.video.codec_name,
      `源 ${s.video.codec_name} / 产物 ${o.video.codec_name}`
    );
    add(
      "视频分辨率一致",
      s.video.width === o.video.width && s.video.height === o.video.height,
      `源 ${s.video.width}x${s.video.height} / 产物 ${o.video.width}x${o.video.height}`
    );

    const srcFps = parseRational(s.video.r_frame_rate);
    const outFps = parseRational(o.video.r_frame_rate);
    add(
      "视频帧率一致",
      srcFps !== null && outFps !== null && Math.abs(srcFps - outFps) < 0.01,
      `源 ${s.video.r_frame_rate} / 产物 ${o.video.r_frame_rate}`
    );
  }

  if (s.audio && o.audio) {
    add(
      "音频编码一致",
      s.audio.codec_name === o.audio.codec_name,
      `源 ${s.audio.codec_name} / 产物 ${o.audio.codec_name}`
    );
    add(
      "音频采样率一致",
      s.audio.sample_rate === o.audio.sample_rate,
      `源 ${s.audio.sample_rate}Hz / 产物 ${o.audio.sample_rate}Hz`
    );
    add(
      "音频声道数一致",
      s.audio.channels === o.audio.channels,
      `源 ${s.audio.channels}ch / 产物 ${o.audio.channels}ch`
    );
  }

  // 时长合理：允许 0.3 秒或 3% 的误差（分片边界、容器时间基差异），取较大者
  const tolerance = Math.max(0.3, s.duration * 0.03);
  const durationOk = Math.abs(s.duration - o.duration) <= tolerance;
  add(
    "时长合理",
    durationOk,
    `源 ${s.duration.toFixed(2)}s / 产物 ${o.duration.toFixed(2)}s（容差 ${tolerance.toFixed(2)}s）`
  );

  // 音视频时间轴：起播偏移不应异常（>1s 视为异常）
  if (o.video && o.audio) {
    const skew = Math.abs(
      Number(o.video.start_time ?? 0) - Number(o.audio.start_time ?? 0)
    );
    add(
      "音视频时间轴正常",
      skew <= 1,
      `起播偏移 ${skew.toFixed(3)}s（阈值 1s）`
    );
  }

  const decoded = decodeCheck(outputFile);
  add(
    "产物可完整解码",
    decoded.ok,
    decoded.ok ? "ffmpeg 解码无错误" : decoded.errors.slice(0, 3).join(" | ")
  );

  return { ok: checks.every((c) => c.ok), checks, source, output };
}

// ---------- 报告 ----------

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function ensureReports() {
  fs.mkdirSync(REPORTS, { recursive: true });
}

function writeReport(name, json, markdown) {
  ensureReports();
  fs.writeFileSync(path.join(REPORTS, `${name}.json`), JSON.stringify(json, null, 2) + "\n");
  fs.writeFileSync(path.join(REPORTS, `${name}.md`), markdown);
}

function mediaLine(media) {
  if (!media) return "-";
  const v = media.video
    ? `${media.video.codec_name} ${media.video.width}x${media.video.height} ${media.video.r_frame_rate}`
    : "无视频";
  const a = media.audio
    ? `${media.audio.codec_name} ${media.audio.sample_rate}Hz ${media.audio.channels}ch`
    : "无音频";
  return `${v} / ${a}`;
}

function checksMarkdown(checks) {
  return [
    "| 检查项 | 结果 | 说明 |",
    "| --- | --- | --- |",
    ...checks.map(
      (c) => `| ${c.name} | ${c.ok ? "通过" : "**失败**"} | ${c.detail} |`
    ),
  ].join("\n");
}

// ---------- 子命令 ----------

function runSamples() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const results = [];

  for (const sample of manifest.samples) {
    for (const target of sample.targets) {
      const file = path.join(HERE, target.playlist);
      const probe = probeMedia(file);
      const decode = probe.ok ? decodeCheck(file) : { ok: false, errors: [] };

      const ok = probe.ok && decode.ok;
      results.push({
        id: sample.id,
        title: sample.title,
        label: target.label,
        playlist: target.playlist,
        probe,
        decode,
        ok,
      });

      console.log(
        `${ok ? "PASS" : "FAIL"}  ${sample.id} [${target.label}] ${mediaLine(probe.media)}`
      );
    }
  }

  const report = {
    stage: "V0.2.5-D3-A",
    kind: "selfcheck",
    generatedAt: new Date().toISOString(),
    ffmpeg: manifest.ffmpeg,
    passed: results.filter((r) => r.ok).length,
    total: results.length,
    results,
  };

  const markdown = [
    "# D3-A 测试集自检报告",
    "",
    `- 生成时间：${report.generatedAt}`,
    `- FFmpeg：${report.ffmpeg}`,
    `- 结果：${report.passed}/${report.total} 通过`,
    "",
    "| 样本 | 轨道 | 播放列表 | 媒体属性 | 解码 |",
    "| --- | --- | --- | --- | --- |",
    ...results.map(
      (r) =>
        `| ${r.id} | ${r.label} | ${r.playlist} | ${mediaLine(r.probe.media)} | ${r.decode.ok ? "通过" : "**失败**"} |`
    ),
    "",
  ].join("\n");

  writeReport("selfcheck", report, markdown);
  console.log(`\n报告：e2e/media/reports/selfcheck.{json,md}`);
  console.log(`结果：${report.passed}/${report.total} 通过`);

  return report.passed === report.total ? 0 : 1;
}

function runCompare(argv) {
  const [source, output] = argv;
  const labelAt = argv.indexOf("--label");
  const label = labelAt >= 0 ? argv[labelAt + 1] : "compare";

  if (!source || !output) {
    console.error("用法：node e2e/media/verify.mjs compare <source> <output> [--label s1-ts]");
    return 2;
  }

  const result = compareMedia(source, output);
  const report = {
    stage: "V0.2.5-D3-A",
    kind: "compare",
    generatedAt: new Date().toISOString(),
    label,
    source,
    output,
    ok: result.ok,
    checks: result.checks,
    sourceMedia: result.source.media ?? null,
    outputMedia: result.output.media ?? null,
  };

  const markdown = [
    `# D3-A 下载产物对比报告：${label}`,
    "",
    `- 生成时间：${report.generatedAt}`,
    `- 源：${source}`,
    `- 产物：${output}`,
    `- 结果：${result.ok ? "通过" : "**存在失败项**"}`,
    "",
    "## 媒体属性",
    "",
    `- 源：${mediaLine(result.source.media)}`,
    `- 产物：${mediaLine(result.output.media)}`,
    "",
    "## 检查项",
    "",
    checksMarkdown(result.checks),
    "",
  ].join("\n");

  writeReport(`compare-${label}`, report, markdown);
  console.log(checksMarkdown(result.checks));
  console.log(`\n报告：e2e/media/reports/compare-${label}.{json,md}`);

  return result.ok ? 0 : 1;
}

function runProbe(argv) {
  const [file] = argv;

  if (!file) {
    console.error("用法：node e2e/media/verify.mjs probe <file>");
    return 2;
  }

  const probe = probeMedia(file);

  if (!probe.ok) {
    console.error(`读取失败：${probe.error}`);
    return 1;
  }

  console.log(JSON.stringify(probe.media, null, 2));
  return 0;
}

// ---------- CLI ----------

const invokedDirectly = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;

if (invokedDirectly) {
  const [command, ...rest] = process.argv.slice(2);

  const code =
    command === "samples"
      ? runSamples()
      : command === "compare"
        ? runCompare(rest)
        : command === "probe"
          ? runProbe(rest)
          : (console.error(
              "用法：node e2e/media/verify.mjs <samples|compare|probe> ..."
            ),
            2);

  process.exit(code);
}
