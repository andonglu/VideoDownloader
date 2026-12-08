/**
 * 流式保存验收汇总：读取容量与故障矩阵报告，生成双端汇总、四档对比、
 * 内存/OPFS 峰值对比和失败/缺失清单。
 * 用法：node e2e/v034-capacity-summary.mjs [报告目录] [--format ts|fmp4|all]
 * 目录默认取 VD_TS_CAPACITY_ROOT，其次当前目录。
 * TS 报告与 fMP4 报告按报告内 format 字段（缺省为 ts）分组，互不覆盖。
 * 任何关键指标缺失或失败都会使本脚本以退出码 1 结束，不得标记为完整通过。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const formatIndex = args.indexOf("--format");
const requestedFormat = formatIndex >= 0 ? args[formatIndex + 1] : "all";
assert.ok(["ts", "fmp4", "all"].includes(requestedFormat), "--format 须为 ts/fmp4/all");
const rootArg = args.find((arg, index) => !arg.startsWith("--") && args[index - 1] !== "--format");
const ROOT = path.resolve(rootArg || process.env.VD_TS_CAPACITY_ROOT || ".");
assert.ok(fs.existsSync(ROOT), `报告目录不存在：${ROOT}`);
const FORMATS = requestedFormat === "all" ? ["ts", "fmp4"] : [requestedFormat];
const TIERS = [100, 512, 2048, 5120];
const CHANNELS = ["chrome", "msedge"];
const PHASES = ["baseline", "fetch", "source-check", "export", "verify"];
// TS 报告还包含直播停止用例；fMP4 只有 3 个功能用例 + 23 个故障用例。
const MIN_MATRIX = { ts: 27, fmp4: 26 };

const files = fs.readdirSync(ROOT);
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, name), "utf8"));
const mtime = (name) => fs.statSync(path.join(ROOT, name)).mtimeMs;

// 同一 format×channel×档位可能有多次运行：取最新一份，历史报告保留不覆盖。
const capacity = new Map();
for (const name of files.filter((file) => /^capacity-.*\.json$/.test(file))) {
  const report = readJson(name);
  const format = report.format === "fmp4" || name.startsWith("capacity-fmp4-") ? "fmp4" : "ts";
  const key = `${format}|${report.channel}|${report.capacityMiB}`;
  const at = Date.parse(report.at) || mtime(name);
  const prev = capacity.get(key);
  if (!prev || at >= prev.at) capacity.set(key, { at, name, report, format });
}
const matrix = new Map();
for (const name of files.filter((file) => /^matrix-.*\.json$/.test(file))) {
  const match = name.match(/^matrix-(?:(fmp4)-)?(chrome|msedge|chromium)-/);
  if (!match) continue;
  const format = match[1] ? "fmp4" : "ts";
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
  need(r.inputBytes > 0 && r.inputBytes === r.outputBytes, "输入/输出字节数不一致或缺失");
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
  need(r.measurement?.verdict === "pass", `测量判定未通过（${(r.measurement?.errors ?? []).join("；") || "缺失"}）`);
  const memory = r.memory ?? {};
  for (const phase of PHASES) {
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
    (format !== "fmp4" || stage.writtenBytes > 0)), "暂存创建/写入/关闭/清理生命周期不完整");
  return found;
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
    for (const tier of TIERS) {
      const entry = capacity.get(`${format}|${channel}|${tier}`);
      if (!entry) {
        problems.push(`${format} ${channel} ${tier} MiB：缺少容量报告`);
        rows.push({ format, channel, tier, missing: true });
        continue;
      }
      const found = auditCapacity(entry);
      const r = entry.report;
      const memory = r.memory ?? {};
      rows.push({
        format, channel, tier, name: entry.name, problems: found,
        bytes: r.outputBytes, sha256Ok: r.expectedSha256 && r.expectedSha256 === r.outputSha256,
        frames: r.decode?.frames, fetchMs: r.fetchMs, exportMs: r.exportMs,
        workingSetMiB: mib(peak(memory, "workingSetBytes")),
        privateMiB: mib(peak(memory, "privateBytes")),
        heapMiB: mib(peak(memory, "offscreenHeapUsedBytes")),
        backingMiB: mib(peak(memory, "offscreenBackingStorageBytes")),
        opfsPeakMiB: mib(r.opfs?.peakUsageBytes), opfsFinalMiB: mib(r.opfs?.finalUsageBytes),
        browserVersion: r.browserVersion,
      });
      for (const msg of found) problems.push(`${format} ${channel} ${tier} MiB（${entry.name}）：${msg}`);
    }
  }
}

console.log("\n== 四档容量对比（Working Set / Private / Heap / Backing 为浏览器进程树或 Offscreen 峰值，MiB） ==");
console.log("格式\tchannel\t档位MiB\t输出字节\tSHA一致\t解码帧\t导出ms\tWS峰值\tPrivate峰值\tHeap峰值\tBacking峰值\t存储峰值MiB\t存储最终MiB\t判定");
for (const row of rows) {
  if (row.missing) { console.log(`${row.format}\t${row.channel}\t${row.tier}\t-\t-\t-\t-\t-\t-\t-\t-\t-\t-\t缺少报告`); continue; }
  console.log([row.format, row.channel, row.tier, row.bytes, row.sha256Ok ? "是" : "否", row.frames ?? "-", row.exportMs ?? "-",
    row.workingSetMiB, row.privateMiB, row.heapMiB, row.backingMiB, row.opfsPeakMiB, row.opfsFinalMiB,
    row.problems.length ? `不完整(${row.problems.length})` : "通过"].join("\t"));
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
  "## 四档容量对比",
  "",
  "| 格式 | 浏览器 | 档位 MiB | 输出字节 | SHA 一致 | 解码帧 | 导出 ms | WS 峰值 MiB | Private 峰值 MiB | Heap 峰值 MiB | Backing 峰值 MiB | 存储峰值 MiB | 存储最终 MiB | 判定 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map((row) => row.missing
    ? `| ${row.format} | ${row.channel} | ${row.tier} | - | - | - | - | - | - | - | - | - | - | 缺少报告 |`
    : `| ${row.format} | ${row.channel} | ${row.tier} | ${row.bytes} | ${row.sha256Ok ? "是" : "否"} | ${row.frames ?? "-"} | ${row.exportMs ?? "-"} | ${row.workingSetMiB} | ${row.privateMiB} | ${row.heapMiB} | ${row.backingMiB} | ${row.opfsPeakMiB} | ${row.opfsFinalMiB} | ${row.problems.length ? `不完整(${row.problems.length})` : "通过"} |`),
  "",
  "## 失败/缺失清单",
  ...(problems.length ? problems.map((problem) => `- ${problem}`) : ["- 无"]),
  "",
  "注：Working Set / Private Bytes 为浏览器整个进程树峰值（含页面与 GPU 等），不是扩展专属内存；Heap / Backing 为 Offscreen 文档 V8 指标；存储峰值来自 navigator.storage.estimate()（含 IDB 源分片与 OPFS）。",
];
fs.writeFileSync(mdPath, md.join("\n"));
console.log(JSON.stringify({ summaryJson: jsonPath, summaryMd: mdPath, verdict }));
process.exit(verdict === "pass" ? 0 : 1);
