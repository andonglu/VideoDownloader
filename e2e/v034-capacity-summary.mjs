/**
 * 流式保存验收汇总：读取容量与故障矩阵报告，生成双端汇总、四档对比、
 * 内存/OPFS 峰值对比和失败/缺失清单。
 * 用法：node e2e/v034-capacity-summary.mjs [报告目录] [--format ts|fmp4|remux|all]
 * 目录默认取 VD_TS_CAPACITY_ROOT，其次当前目录。
 * TS 报告与 fMP4 报告按报告内 format 字段（缺省为 ts）分组，互不覆盖。
 * remux 为 V0.5.0 阶段 2 的双 fMP4 轨增量合并：按 源(dash/hls)×档位 分组，
 * 额外复核产物与旧全量 remuxFmp4 的逐字节对账、音视频解码帧数与首尾音画偏移，
 * 并对照阶段 0 基线给出导出期内存下降倍数（--format all 仍只含 ts+fmp4）。
 * 任何关键指标缺失或失败都会使本脚本以退出码 1 结束，不得标记为完整通过。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const formatIndex = args.indexOf("--format");
const requestedFormat = formatIndex >= 0 ? args[formatIndex + 1] : "all";
assert.ok(["ts", "fmp4", "remux", "all"].includes(requestedFormat), "--format 须为 ts/fmp4/remux/all");
const rootArg = args.find((arg, index) => !arg.startsWith("--") && args[index - 1] !== "--format");
const ROOT = path.resolve(rootArg || process.env.VD_TS_CAPACITY_ROOT || ".");
assert.ok(fs.existsSync(ROOT), `报告目录不存在：${ROOT}`);
const FORMATS = requestedFormat === "all" ? ["ts", "fmp4"] : [requestedFormat];
const TIERS = [100, 512, 2048, 5120];
const CHANNELS = ["chrome", "msedge"];
const PHASES = ["baseline", "fetch", "source-check", "export", "verify"];
// DASH 下载完成即自动导出，没有独立的 source-check 采样相位。
const REMUX_PHASES = { dash: ["baseline", "fetch", "export", "verify"], hls: PHASES };
const REMUX_TIERS = { dash: [100, 512, 1024, 2048], hls: [100, 512, 1024] };
// TS 报告还包含直播停止用例；fMP4 只有 3 个功能用例 + 23 个故障用例；
// remux 为 3 个 HLS 功能用例 + 23 个 HLS 故障用例 + 6 个 DASH 故障用例。
const MIN_MATRIX = { ts: 27, fmp4: 26, remux: 32 };

const files = fs.readdirSync(ROOT);
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, name), "utf8"));
const mtime = (name) => fs.statSync(path.join(ROOT, name)).mtimeMs;

/** 把阶段 2 remux 报告摊平成与 ts/fmp4 相同的审计字段（产物字节 ≠ 源字节）。 */
function normalizeRemux(report) {
  const fixture = report.fixture ?? {};
  const output = report.output ?? {};
  return {
    ...report,
    inputBytes: fixture.bytes,
    expectedBytes: fixture.expected?.bytes,
    expectedSha256: fixture.expected?.sha256,
    outputBytes: output.bytes,
    outputSha256: output.sha256,
    decode: {
      frames: output.decode?.videoFrames,
      audioFrames: output.decode?.audioFrames,
      durationUs: output.decode?.durationUs,
    },
    avSync: output.avSync,
    fetchMs: report.timings?.fetchMs,
    exportMs: report.timings?.exportMs,
    measurement: report.memory,
    memory: report.memory?.phases ?? {},
    opfs: {
      peakUsageBytes: report.peakUsageBytes,
      finalUsageBytes: report.storageAfter?.usage,
      quotaBytes: report.storageAfter?.quota,
      orphanStages: report.orphanStages,
      stages: report.stages,
    },
  };
}

// 同一 format×channel×档位（remux 再按源）可能有多次运行：取最新一份，历史报告保留不覆盖。
const capacity = new Map();
for (const name of files.filter((file) => /^capacity-.*\.json$/.test(file))) {
  const raw = readJson(name);
  const format = raw.format === "remux" || name.startsWith("capacity-remux-") ? "remux"
    : raw.format === "fmp4" || name.startsWith("capacity-fmp4-") ? "fmp4" : "ts";
  const report = format === "remux" ? normalizeRemux(raw) : raw;
  const key = `${format}|${report.channel}|${report.capacityMiB}${format === "remux" ? `|${report.source}` : ""}`;
  const at = Date.parse(report.at ?? report.startedAt) || mtime(name);
  const prev = capacity.get(key);
  if (!prev || at >= prev.at) capacity.set(key, { at, name, report, format });
}
const matrix = new Map();
for (const name of files.filter((file) => /^matrix-.*\.json$/.test(file))) {
  const match = name.match(/^matrix-(?:(fmp4|remux)-)?(chrome|msedge|chromium)-/);
  if (!match) continue;
  const format = match[1] ?? "ts";
  const channel = match[2];
  const key = `${format}|${channel}`;
  const prev = matrix.get(key);
  if (!prev || mtime(name) >= prev.at) matrix.set(key, { at: mtime(name), name, report: readJson(name), format });
}

const problems = [];
const peak = (memory, key) => Math.max(0, ...PHASES.map((phase) => memory?.[phase]?.[key] ?? 0));
const mib = (bytes) => (bytes === undefined ? "-" : (bytes / 1048576).toFixed(1));

function auditCapacity(entry) {
  const r = entry.report;
  const format = entry.format;
  const found = [];
  const need = (ok, msg) => { if (!ok) found.push(msg); };
  need(r.verdict === "pass", `运行判定 verdict=${r.verdict ?? "缺失"}${r.error ? `（${String(r.error).split("\n")[0]}）` : ""}`);
  if (format === "fmp4") need(r.format === "fmp4", "报告缺少 format=fmp4 标记");
  if (format === "remux") {
    need(r.format === "remux", "报告缺少 format=remux 标记");
    need(["dash", "hls"].includes(r.source), "报告缺少 source=dash/hls 标记");
    // 双轨 remux 产物 = 重组头部 + 两轨媒体分片，字节数不等于源分片总和。
    need(r.expectedBytes > 0 && r.outputBytes === r.expectedBytes,
      "产物字节数与旧全量 remuxFmp4 预期不一致或缺失");
    need(r.inputBytes > 0, "源分片字节数缺失");
  } else {
    need(r.inputBytes > 0 && r.inputBytes === r.outputBytes, "输入/输出字节数不一致或缺失");
  }
  need(r.expectedSha256 && r.expectedSha256 === r.outputSha256, "SHA-256 与预期不一致或缺失");
  need(r.decode?.frames > 0 && r.decode?.durationUs > 0, "FFmpeg 完整解码结果缺失");
  need(r.exportMs > 0, "导出耗时缺失");
  need(r.fetchMs > 0, "分片下载耗时缺失");
  need(r.nativeDownloadCount === 1, "原生下载次数须恰为 1");
  need(Array.isArray(r.segmentRequests) && r.segmentRequests.length === r.segments &&
    r.segmentRequests.every((count) => count === 1), "源分片须保留且各只请求一次");
  if (format === "fmp4") {
    need(r.initRequests === 1, "fMP4 初始化段须恰请求 1 次");
    need(/MP4 ftyp\/styp\/moof 容器校验通过/.test(r.integrity ?? ""), "fMP4 容器完整性结论缺失");
  }
  if (format === "remux") {
    need(Array.isArray(r.initRequests) && r.initRequests.length === 2 &&
      r.initRequests.every((count) => count === 1), "视频/音频初始化段须各恰请求 1 次");
    need(/MP4 ftyp\/styp\/moof 容器校验通过/.test(r.integrity ?? ""), "fMP4 容器完整性结论缺失");
    need(r.decode?.audioFrames > 0, "音频完整解码帧数缺失");
    const sync = r.avSync ?? {};
    need(sync.thresholdMs > 0, "音画同步阈值缺失");
    need(Number.isFinite(sync.startDeltaMs) && Math.abs(sync.startDeltaMs) < sync.thresholdMs,
      `首包音画偏移超阈值或缺失（${sync.startDeltaMs ?? "-"}ms）`);
    need(Number.isFinite(sync.endDeltaMs) && Math.abs(sync.endDeltaMs) < sync.thresholdMs,
      `尾包音画偏移超阈值或缺失（${sync.endDeltaMs ?? "-"}ms）`);
  }
  need(r.measurement?.verdict === "pass", `测量判定未通过（${(r.measurement?.errors ?? []).join("；") || "缺失"}）`);
  const memory = r.memory ?? {};
  for (const phase of (format === "remux" ? REMUX_PHASES[r.source] ?? PHASES : PHASES)) {
    const m = memory[phase];
    need(m, `缺少阶段 ${phase} 的内存数据`);
    if (!m) continue;
    need(m.processSamples >= 1 && m.processRate >= 0.95, `${phase} 浏览器进程有效采样不足或成功率低于 95%`);
    need(m.heapSamples >= 1 && m.heapRate >= 0.95, `${phase} Offscreen Heap 有效采样不足或成功率低于 95%`);
    need(m.workingSetBytes > 0 && m.privateBytes > 0 && m.offscreenHeapUsedBytes > 0, `${phase} 内存峰值缺失`);
  }
  need(peak(memory, "offscreenBackingStorageBytes") > 0, "Backing Storage 峰值缺失");
  need(memory.export?.opfsSamples >= 1 && memory.export?.opfsRate >= 0.95, "export 阶段 OPFS 有效采样不足或成功率低于 95%");
  need(r.opfs?.peakUsageBytes > 0, "OPFS/存储峰值占用缺失");
  need(r.opfs?.finalUsageBytes !== undefined, "OPFS/存储最终占用缺失");
  need(r.opfs?.quotaBytes > 0, "存储配额缺失");
  need(Array.isArray(r.opfs?.orphanStages) && r.opfs.orphanStages.length === 0, "导出后存在孤立暂存文件");
  const stages = Object.values(r.opfs?.stages ?? {});
  need(stages.some((stage) => stage.createdAt && stage.closedAt && stage.removedAt &&
    (format === "ts" || stage.writtenBytes > 0)), "暂存创建/写入/关闭/清理生命周期不完整");
  return found;
}

/** 阶段 0 基线：同一 源×档位×通道 取最新一次采样合格的报告，用于内存下降倍数对照。 */
function baselineFor(source, tier, channel) {
  const prefix = `baseline-${source}-dual-${tier}-${channel}-`;
  const candidates = files.filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
    .map((name) => ({ name, at: mtime(name), report: readJson(name) }))
    .sort((a, b) => b.at - a.at);
  const usable = candidates.find((item) => item.report.measurement?.verdict === "pass") ?? candidates[0];
  if (!usable) return null;
  const phase = usable.report.measurement?.phases?.export ?? {};
  return {
    name: usable.name, verdict: usable.report.measurement?.verdict ?? "缺失",
    privateBytes: phase.privateBytes, heapBytes: phase.offscreenHeapUsedBytes,
    backingBytes: phase.offscreenBackingStorageBytes,
  };
}

const rows = [];
for (const format of FORMATS) {
  for (const channel of CHANNELS) {
    const m = matrix.get(`${format}|${channel}`);
    if (!m) {
      problems.push(`${format} ${channel}：缺少故障矩阵报告`);
    } else {
      const results = m.report.results ?? [];
      const failed = results.filter((result) => !result.pass);
      console.log(`\n== ${format} ${channel} 故障矩阵（${m.name}）：${results.length - failed.length}/${results.length} 通过，failed=${m.report.failed} ==`);
      if (m.report.failed !== 0 || failed.length) problems.push(`${format} ${channel} 矩阵存在失败项：${failed.map((result) => result.id).join(", ")}`);
      if (results.length < MIN_MATRIX[format]) problems.push(`${format} ${channel} 矩阵用例数 ${results.length} 少于 ${MIN_MATRIX[format]}`);
    }
    const combos = format === "remux"
      ? Object.entries(REMUX_TIERS).flatMap(([source, tiers]) => tiers.map((tier) => ({ source, tier })))
      : TIERS.map((tier) => ({ source: undefined, tier }));
    for (const { source, tier } of combos) {
      const label = `${format} ${channel} ${tier} MiB${source ? ` ${source}` : ""}`;
      const entry = capacity.get(`${format}|${channel}|${tier}${source ? `|${source}` : ""}`);
      if (!entry) {
        problems.push(`${label}：缺少容量报告`);
        rows.push({ format, channel, tier, source, missing: true });
        continue;
      }
      const found = auditCapacity(entry);
      const r = entry.report;
      const memory = r.memory ?? {};
      const row = {
        format, channel, tier, source, name: entry.name, problems: found,
        bytes: r.outputBytes, sha256Ok: r.expectedSha256 && r.expectedSha256 === r.outputSha256,
        frames: r.decode?.frames, fetchMs: r.fetchMs, exportMs: r.exportMs,
        workingSetMiB: mib(peak(memory, "workingSetBytes")),
        privateMiB: mib(peak(memory, "privateBytes")),
        heapMiB: mib(peak(memory, "offscreenHeapUsedBytes")),
        backingMiB: mib(peak(memory, "offscreenBackingStorageBytes")),
        opfsPeakMiB: mib(r.opfs?.peakUsageBytes), opfsFinalMiB: mib(r.opfs?.finalUsageBytes),
        browserVersion: r.browserVersion,
      };
      if (format === "remux") {
        row.audioFrames = r.decode?.audioFrames;
        row.avSyncStartMs = r.avSync?.startDeltaMs;
        row.avSyncEndMs = r.avSync?.endDeltaMs;
        const base = baselineFor(source, tier, channel);
        const exportPhase = memory.export ?? {};
        const ratio = (before, after) => (before > 0 && after > 0 ? Number((before / after).toFixed(2)) : null);
        row.baseline = base && {
          name: base.name, verdict: base.verdict,
          privateMiB: mib(base.privateBytes), heapMiB: mib(base.heapBytes), backingMiB: mib(base.backingBytes),
          exportPrivateMiB: mib(exportPhase.privateBytes), exportHeapMiB: mib(exportPhase.offscreenHeapUsedBytes),
          exportBackingMiB: mib(exportPhase.offscreenBackingStorageBytes),
          privateFold: ratio(base.privateBytes, exportPhase.privateBytes),
          heapFold: ratio(base.heapBytes, exportPhase.offscreenHeapUsedBytes),
          backingFold: ratio(base.backingBytes, exportPhase.offscreenBackingStorageBytes),
        };
        if (!base) problems.push(`${label}：缺少阶段 0 基线报告，无法给出内存下降倍数`);
        else if (base.verdict !== "pass") problems.push(`${label}：阶段 0 基线 ${base.name} 采样不合格（${base.verdict}），对照仅供参考`);
        else if (!row.baseline.privateFold) problems.push(`${label}：基线或本次导出期进程内存峰值缺失，无法计算下降倍数`);
      }
      rows.push(row);
      for (const msg of found) problems.push(`${label}（${entry.name}）：${msg}`);
    }
  }
}

console.log("\n== 容量对比（Working Set / Private / Heap / Backing 为浏览器进程树或 Offscreen 峰值，MiB） ==");
console.log("格式\t源\tchannel\t档位MiB\t输出字节\tSHA一致\t解码帧\t导出ms\tWS峰值\tPrivate峰值\tHeap峰值\tBacking峰值\t存储峰值MiB\t存储最终MiB\t判定");
for (const row of rows) {
  if (row.missing) { console.log(`${row.format}\t${row.source ?? "-"}\t${row.channel}\t${row.tier}\t-\t-\t-\t-\t-\t-\t-\t-\t-\t-\t缺少报告`); continue; }
  console.log([row.format, row.source ?? "-", row.channel, row.tier, row.bytes, row.sha256Ok ? "是" : "否", row.frames ?? "-", row.exportMs ?? "-",
    row.workingSetMiB, row.privateMiB, row.heapMiB, row.backingMiB, row.opfsPeakMiB, row.opfsFinalMiB,
    row.problems.length ? `不完整(${row.problems.length})` : "通过"].join("\t"));
}

const remuxRows = rows.filter((row) => row.format === "remux" && !row.missing);
if (remuxRows.length) {
  console.log("\n== 双轨 remux 正确性与阶段 0 基线对照（导出期峰值，倍数为 基线/本次） ==");
  console.log("源\tchannel\t档位MiB\t视频帧\t音频帧\t首偏移ms\t尾偏移ms\t基线Private\t本次Private\t倍数\t基线Backing\t本次Backing\t倍数");
  for (const row of remuxRows) {
    const b = row.baseline;
    console.log([row.source, row.channel, row.tier, row.frames ?? "-", row.audioFrames ?? "-",
      row.avSyncStartMs ?? "-", row.avSyncEndMs ?? "-",
      b?.privateMiB ?? "-", b?.exportPrivateMiB ?? "-", b?.privateFold ?? "-",
      b?.backingMiB ?? "-", b?.exportBackingMiB ?? "-", b?.backingFold ?? "-"].join("\t"));
  }
}

const verdict = problems.length ? "fail" : "pass";
console.log(`\n== 汇总判定：${verdict === "pass" ? "全部通过" : `存在 ${problems.length} 项失败/缺失`} ==`);
for (const msg of problems) console.log(`- ${msg}`);

const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
const jsonPath = path.join(ROOT, `summary-${stamp}.json`);
const mdPath = path.join(ROOT, `summary-${stamp}.md`);
assert.ok(!fs.existsSync(jsonPath) && !fs.existsSync(mdPath), "汇总文件已存在，不得覆盖");
const summary = {
  at: new Date().toISOString(), root: ROOT, formats: FORMATS, verdict, problems,
  matrix: Object.fromEntries([...matrix].map(([key, m]) => [key, { name: m.name, failed: m.report.failed, total: m.report.results?.length }])),
  rows,
};
fs.writeFileSync(jsonPath, JSON.stringify(summary, null, 2));
const md = [
  `# 流式保存验收汇总（${FORMATS.join(" + ")}）`,
  "",
  `- 生成时间：${summary.at}`,
  `- 报告目录：${ROOT}`,
  `- 判定：**${verdict === "pass" ? "全部通过" : "存在失败/缺失，不得标记为完整通过"}**`,
  "",
  "## 故障矩阵",
  ...[...matrix].map(([key, m]) => `- ${key.replace("|", " / ")}：${m.name}，failed=${m.report.failed}，用例 ${m.report.results?.length ?? 0}`),
  "",
  "## 容量对比",
  "",
  "| 格式 | 源 | 浏览器 | 档位 MiB | 输出字节 | SHA 一致 | 解码帧 | 导出 ms | WS 峰值 MiB | Private 峰值 MiB | Heap 峰值 MiB | Backing 峰值 MiB | 存储峰值 MiB | 存储最终 MiB | 判定 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map((row) => row.missing
    ? `| ${row.format} | ${row.source ?? "-"} | ${row.channel} | ${row.tier} | - | - | - | - | - | - | - | - | - | - | 缺少报告 |`
    : `| ${row.format} | ${row.source ?? "-"} | ${row.channel} | ${row.tier} | ${row.bytes} | ${row.sha256Ok ? "是" : "否"} | ${row.frames ?? "-"} | ${row.exportMs ?? "-"} | ${row.workingSetMiB} | ${row.privateMiB} | ${row.heapMiB} | ${row.backingMiB} | ${row.opfsPeakMiB} | ${row.opfsFinalMiB} | ${row.problems.length ? `不完整(${row.problems.length})` : "通过"} |`),
  "",
  ...(remuxRows.length ? [
    "## 双轨 remux 正确性与阶段 0 基线对照",
    "",
    "产物字节与 SHA-256 直接对账夹具阶段用旧全量 remuxFmp4 独立算出的预期；音画偏移为产物与源参考的首/尾包 PTS 差之差（阈值 80ms）。倍数 = 阶段 0 基线导出期峰值 / 本次导出期峰值。",
    "",
    "| 源 | 浏览器 | 档位 MiB | 视频帧 | 音频帧 | 首偏移 ms | 尾偏移 ms | 基线 Private MiB | 本次 Private MiB | 倍数 | 基线 Backing MiB | 本次 Backing MiB | 倍数 | 基线报告 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...remuxRows.map((row) => {
      const b = row.baseline;
      return `| ${row.source} | ${row.channel} | ${row.tier} | ${row.frames ?? "-"} | ${row.audioFrames ?? "-"} | ${row.avSyncStartMs ?? "-"} | ${row.avSyncEndMs ?? "-"} | ${b?.privateMiB ?? "-"} | ${b?.exportPrivateMiB ?? "-"} | ${b?.privateFold ?? "-"} | ${b?.backingMiB ?? "-"} | ${b?.exportBackingMiB ?? "-"} | ${b?.backingFold ?? "-"} | ${b?.name ?? "缺失"} |`;
    }),
    "",
  ] : []),
  "## 失败/缺失清单",
  ...(problems.length ? problems.map((problem) => `- ${problem}`) : ["- 无"]),
  "",
  "注：Working Set / Private Bytes 为浏览器整个进程树峰值（含页面与 GPU 等），不是扩展专属内存；Heap / Backing 为 Offscreen 文档 V8 指标；存储峰值来自 navigator.storage.estimate()（含 IDB 源分片与 OPFS）。",
];
fs.writeFileSync(mdPath, md.join("\n"));
console.log(JSON.stringify({ summaryJson: jsonPath, summaryMd: mdPath, verdict }));
process.exit(verdict === "pass" ? 0 : 1);
