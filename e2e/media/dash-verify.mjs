#!/usr/bin/env node
/**
 * V0.3.1-E 真实 DASH 产物验证（ffprobe + ffmpeg 解码）。
 *
 * 对 dash-e2e.mjs 导出的 MP4：
 * - 用 ffprobe 读源 MPD 与产物，比对视频 / 音轨编码、分辨率、帧率、
 *   采样率、声道数与时长（容差 max(0.3s, 3%)）；
 * - 用 ffmpeg 对产物做完整解码，任何 stderr 错误都算失败。
 *
 * 产物：e2e/media/reports/dash-verify.json / .md
 * 前置：node e2e/media/dash-generate.mjs && node e2e/media/dash-e2e.mjs
 *
 * 注意：FFmpeg / ffprobe 仅作开发与测试工具，不进入扩展运行时依赖。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const REPORTS = path.join(HERE, "reports");
const PLAYBACK_JSON = path.join(REPORTS, "dash-playback.json");
const OUT_JSON = path.join(REPORTS, "dash-verify.json");
const OUT_MD = path.join(REPORTS, "dash-verify.md");

if (!fs.existsSync(PLAYBACK_JSON)) {
  console.error(
    "未找到 dash-playback.json，请先运行：node e2e/media/dash-e2e.mjs"
  );
  process.exit(2);
}

const playback = JSON.parse(fs.readFileSync(PLAYBACK_JSON, "utf8"));
const records = playback.records ?? [];

if (records.length === 0) {
  console.error("dash-playback.json 中没有产物记录。");
  process.exit(2);
}

function run(cmd, args) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });

    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? error.message).trim(),
    };
  }
}

function probe(file) {
  const res = run("ffprobe", [
    "-v", "error",
    "-show_format", "-show_streams", "-of", "json",
    file,
  ]);

  if (!res.ok) return { ok: false, error: res.stderr };

  try {
    return { ok: true, data: JSON.parse(res.stdout) };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

function stream(data, type) {
  return (data?.streams ?? []).find((s) => s.codec_type === type) ?? null;
}

function almostEqual(a, b, toleranceSec = 0.3) {
  const x = Number(a);
  const y = Number(b);

  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;

  return Math.abs(x - y) <= Math.max(toleranceSec, Math.abs(y) * 0.03);
}

/** 逐项比对，返回失败原因列表 */
function compare(source, product, expected) {
  const failures = [];

  const srcVideo = stream(source, "video");
  const outVideo = stream(product, "video");
  const srcAudio = stream(source, "audio");
  const outAudio = stream(product, "audio");

  if (!srcVideo) failures.push("源 MPD 没有视频流");
  if (!outVideo) failures.push("产物没有视频流");

  if (srcVideo && outVideo) {
    for (const key of ["codec_name", "width", "height"]) {
      if (srcVideo[key] !== outVideo[key]) {
        failures.push(
          `视频 ${key}：源 ${srcVideo[key]} ≠ 产物 ${outVideo[key]}`
        );
      }
    }

    if (
      srcVideo.r_frame_rate &&
      srcVideo.r_frame_rate !== outVideo.r_frame_rate
    ) {
      failures.push(
        `视频帧率：源 ${srcVideo.r_frame_rate} ≠ ` +
          `产物 ${outVideo.r_frame_rate}`
      );
    }
  }

  if (expected.audio) {
    if (!srcAudio) failures.push("源 MPD 没有音轨");
    if (!outAudio) failures.push("产物没有音轨（remux 丢音轨）");

    if (srcAudio && outAudio) {
      if (srcAudio.codec_name !== outAudio.codec_name) {
        failures.push(
          `音轨 codec_name：源 ${srcAudio.codec_name} ≠ ` +
            `产物 ${outAudio.codec_name}`
        );
      }

      for (const key of ["sample_rate", "channels"]) {
        if (Number(srcAudio[key]) !== Number(outAudio[key])) {
          failures.push(
            `音轨 ${key}：源 ${srcAudio[key]} ≠ 产物 ${outAudio[key]}`
          );
        }
      }
    }
  } else if (outAudio) {
    failures.push("纯视频样本产物里多出了音轨");
  }

  const videoCount = (product.streams ?? []).filter(
    (s) => s.codec_type === "video"
  ).length;
  const audioCount = (product.streams ?? []).filter(
    (s) => s.codec_type === "audio"
  ).length;

  if (videoCount !== 1) failures.push(`产物视频流数量 ${videoCount} ≠ 1`);
  if (audioCount !== (expected.audio ? 1 : 0)) {
    failures.push(`产物音轨数量 ${audioCount} ≠ ${expected.audio ? 1 : 0}`);
  }

  const srcDuration = Number(source.format?.duration ?? 0);
  const outDuration = Number(product.format?.duration ?? 0);

  if (!almostEqual(outDuration, srcDuration)) {
    failures.push(
      `时长：源 ${srcDuration}s ≠ 产物 ${outDuration}s` +
        `（容差 max(0.3s, 3%)）`
    );
  }

  return failures;
}

const results = [];
let failed = 0;

for (const record of records) {
  const productFile = record.outputs?.video?.file;
  const sourceFile = path.join(ROOT, "e2e", "media", record.source?.video ?? "");

  const issues = [];

  if (!productFile || !fs.existsSync(productFile)) {
    issues.push("产物文件不存在");
  }

  if (!fs.existsSync(sourceFile)) {
    issues.push("源 MPD 不存在");
  }

  let source = null;
  let product = null;

  if (!issues.length) {
    const p = probe(sourceFile);
    const q = probe(productFile);

    if (!p.ok) issues.push(`ffprobe 源失败：${p.error}`);
    if (!q.ok) issues.push(`ffprobe 产物失败：${q.error}`);

    if (p.ok && q.ok) {
      source = p.data;
      product = q.data;

      issues.push(
        ...compare(source, product, {
          audio: record.audioMode !== "video-only",
        })
      );
    }
  }

  if (!issues.length) {
    // 完整解码：任何 error 级日志都算失败
    const decode = run("ffmpeg", [
      "-v", "error",
      "-i", productFile,
      "-f", "null",
      "-",
    ]);

    if (!decode.ok || decode.stderr.trim()) {
      issues.push(
        `解码失败：${decode.stderr.trim() || "ffmpeg 退出码非 0"}`
      );
    }
  }

  const pass = issues.length === 0;

  if (!pass) failed += 1;

  console.log(
    `[${pass ? "PASS" : "FAIL"}] ${record.id} ` +
      `源/产物流属性 + 完整解码${pass ? "" : " — " + issues.join("；")}`
  );

  results.push({
    id: record.id,
    pass,
    issues,
    source: source
      ? {
          duration: Number(source.format?.duration ?? 0),
          streams: (source.streams ?? []).map((s) => ({
            type: s.codec_type,
            codec: s.codec_name,
            width: s.width,
            height: s.height,
            frameRate: s.r_frame_rate,
            sampleRate: s.sample_rate,
            channels: s.channels,
          })),
        }
      : null,
    product: product
      ? {
          bytes: Number(product.format?.size ?? 0),
          duration: Number(product.format?.duration ?? 0),
          streams: (product.streams ?? []).map((s) => ({
            type: s.codec_type,
            codec: s.codec_name,
            width: s.width,
            height: s.height,
            frameRate: s.r_frame_rate,
            sampleRate: s.sample_rate,
            channels: s.channels,
          })),
        }
      : null,
  });
}

const generatedAt = new Date().toISOString();

fs.mkdirSync(REPORTS, { recursive: true });
fs.writeFileSync(
  OUT_JSON,
  JSON.stringify(
    {
      stage: "V0.3.1-E",
      kind: "dash-verify",
      generatedAt,
      failed,
      results,
    },
    null,
    2
  ) + "\n",
  "utf8"
);

const md = [
  "# V0.3.1-E DASH 真实产物验证（ffprobe + 解码）",
  "",
  `- 生成时间：${generatedAt}`,
  "- 判定：源 MPD 与导出 MP4 的编码 / 分辨率 / 帧率 / 采样率 / 声道一致，" +
    "时长差 ≤ max(0.3s, 3%)，且 ffmpeg 完整解码无错误。",
  "",
  "| 样本 | 源时长 | 产物时长 | 产物字节 | 流 | 判定 |",
  "| --- | --- | --- | --- | --- | --- |",
  ...results.map((r) => {
    const streams = (r.product?.streams ?? [])
      .map((s) => `${s.type}:${s.codec}`)
      .join(" + ");
    return (
      `| ${r.id} | ${r.source?.duration ?? "-"}s | ` +
      `${r.product?.duration ?? "-"}s | ` +
      `${r.product?.bytes ?? "-"} | ${streams || "-"} | ` +
      `${r.pass ? "通过" : "失败"} |`
    );
  }),
  "",
  ...results
    .filter((r) => r.issues.length)
    .flatMap((r) => [
      `### ${r.id}`,
      "",
      ...r.issues.map((issue) => `- ${issue}`),
      "",
    ]),
].join("\n");

fs.writeFileSync(OUT_MD, md + "\n", "utf8");

console.log(
  `\n===== 汇总：${results.length - failed}/${results.length} 通过 =====`
);
console.log("结果：" + OUT_JSON);
console.log("报告：" + OUT_MD);

process.exit(failed ? 1 : 0);
