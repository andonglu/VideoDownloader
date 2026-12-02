#!/usr/bin/env node
/**
 * V0.2.5-D3-E 验收报告归档。
 *
 * 把 `e2e/media/reports/` 下各阶段产出的报告汇总为一份**可入库**的验收报告
 * `e2e/media/reports-summary.md`（脚本与汇总入库，原始报告与产物仍不入库）：
 *
 *   selfcheck.json         D3-A 样本自检（ffprobe + 解码）
 *   compare-*.json         D3-A 源 / 产物对比
 *   d3b.json               D3-B/C 全形态端到端闭环
 *   d3d.json               D3-D 异常与恢复
 *   playback.json          D3-E 人工播放记录（人工填写 results 字段）
 *   playback-browser.json  V0.2.6.1-C 浏览器播放自检（Chrome / Edge 自动实测）
 *
 * 缺失的报告会标注「未生成」，不报错；可只归档已有部分。
 *
 * 运行：
 *   node e2e/media/archive.mjs
 *
 * 前置（按需）：
 *   node e2e/media/verify.mjs samples     # selfcheck
 *   node e2e/media/e2e.mjs                 # d3b
 *   node e2e/media/e2e-recovery.mjs        # d3d
 *   node e2e/media/playback.mjs            # playback
 *   node e2e/media/playback-browser.mjs    # playback-browser
 *
 * 说明：不改引擎；本脚本只读取报告并生成汇总 markdown。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPORTS = path.join(HERE, "reports");
const OUT = path.join(HERE, "reports-summary.md");

/** 扩展版本号取自 package.json，避免归档报告与代码版本不一致 */
const { version } = JSON.parse(
  fs.readFileSync(path.join(HERE, "..", "..", "package.json"), "utf8")
);
const VERSION = `V${version}`;

/** 人工播放记录中的播放器维度（与 playback.mjs 的 results 字段一致） */
const PLAYERS = ["vlc", "chrome", "edge", "potplayer"];

/** 读取一个报告的 JSON；不存在或损坏返回 null */
function read(name) {
  const file = path.join(REPORTS, name);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`解析 ${name} 失败：${String(error)}`);
    return null;
  }
}

/** 列出 reports/ 下匹配前缀的报告文件名 */
function list(prefix, suffix = ".json") {
  if (!fs.existsSync(REPORTS)) return [];
  return fs
    .readdirSync(REPORTS)
    .filter((f) => f.startsWith(prefix) && f.endsWith(suffix))
    // 去掉带时间戳的副本，避免重复
    .filter((f) => !/-\d{4}-\d{2}-\d{2}-/.test(f))
    .sort();
}

const stamp = (r) => (r?.generatedAt ? r.generatedAt : "-");
const line = (ok) => (ok ? "通过" : "**失败**");

/** 检查项三态渲染；兼容旧二元 `ok` 字段（历史 compare 报告） */
const checkLabel = (c) => {
  const status = c.status ?? (c.ok ? "pass" : "fail");
  if (status === "pass") return "通过";
  if (status === "skip") return "跳过";
  return "**失败**";
};

const lines = [];
const push = (...xs) => lines.push(...xs);

// ---------- 头部 ----------

const selfcheck = read("selfcheck.json");
const compares = list("compare-").map((f) => read(f)).filter(Boolean);
const d3b = read("d3b.json");
const d3d = read("d3d.json");
const playback = read("playback.json");
const playbackBrowser = read("playback-browser.json");
// V0.3.1-E 真实 DASH 样本（无报告时只标注「未生成」，不影响 HLS 归档）
const dashE2e = read("dash-e2e.json");
const dashVerify = read("dash-verify.json");
const dashPlaybackBrowser = read("dash-playback-browser.json");
// V0.3.2-F 真实 HLS 直播样本
const liveE2e = read("live-e2e.json");
const liveVerify = read("live-verify.json");
const livePlaybackBrowser = read("live-playback-browser.json");

const generatedAt = new Date().toISOString();

push(
  `# ${VERSION} 真实媒体兼容性验收报告（归档）`,
  "",
  `- 归档时间：${generatedAt}`,
  `- 扩展版本：${VERSION}`,
  "- 覆盖范围：HLS 点播（D3-A～E）+ DASH（V0.3.1-E）+ HLS 直播（V0.3.2-F / G）",
  `- 数据来源：\`e2e/media/reports/\`（原始报告与产物不入库，本汇总入库）`,
  `- 生成方式：\`node e2e/media/archive.mjs\``,
  "",
  "## 〇、结论摘要",
  "",
  "| 阶段 | 内容 | 结果 | 生成时间 |",
  "| --- | --- | --- | --- |",
  `| D3-A | 样本自检（ffprobe + 解码） | ${selfcheck ? `${selfcheck.passed}/${selfcheck.total} 通过` : "未生成"} | ${stamp(selfcheck)} |`,
  `| D3-A | 源 / 产物对比（工具抽查） | ${compares.length ? `见第二节（${compares.length} 份）` : "未生成"} | ${compares.length ? stamp(compares[compares.length - 1]) : "-"} |`,
  `| D3-B/C | 全形态端到端闭环 | ${d3b ? summarizeChecks(d3b.checks) : "未生成"} | ${stamp(d3b)} |`,
  `| D3-D | 异常与恢复 | ${d3d ? summarizeChecks(d3d.checks) : "未生成"} | ${stamp(d3d)} |`,
  `| D3-E | 人工播放（VLC / Chrome / Edge / PotPlayer） | ${playback ? summarizePlayback(playback) : "未生成"} | ${stamp(playback)} |`,
  `| V0.2.6.1-C | 浏览器播放自检（Chrome / Edge，自动实测） | ${playbackBrowser ? summarizeBrowserPlayback(playbackBrowser) : "未生成"} | ${stamp(playbackBrowser)} |`,
  `| V0.3.1-E | DASH 真实样本下载 / 合并 / 导出 | ${dashE2e ? summarizeChecks(dashE2e.results) : "未生成"} | ${stamp(dashE2e)} |`,
  `| V0.3.1-E | DASH 产物 ffprobe + 解码 | ${dashVerify ? summarizeChecks(dashVerify.results) : "未生成"} | ${stamp(dashVerify)} |`,
  `| V0.3.1-E | DASH 产物浏览器播放（Chrome / Edge） | ${dashPlaybackBrowser ? summarizeBrowserPlayback(dashPlaybackBrowser) : "未生成"} | ${stamp(dashPlaybackBrowser)} |`,
  `| V0.3.2-F/G | HLS 直播录制 / 合并 / 导出 | ${liveE2e ? summarizeChecks(flattenResults(liveE2e)) : "未生成"} | ${stamp(liveE2e)} |`,
  `| V0.3.2-F/G | 直播产物完整性 / ffprobe / 解码 | ${liveVerify ? summarizeChecks(flattenResults(liveVerify)) : "未生成"} | ${stamp(liveVerify)} |`,
  `| V0.3.2-F/G | 直播产物浏览器播放（Chrome / Edge） | ${livePlaybackBrowser ? summarizeBrowserPlayback(livePlaybackBrowser) : "未生成"} | ${stamp(livePlaybackBrowser)} |`,
  "",
  "### 失败与异常（突出显示）",
  ""
);

const archiveFailures = collectArchiveFailures();
if (archiveFailures.length === 0) {
  push("- 无失败项，无浏览器启动失败。", "");
} else {
  push(
    "> **以下失败 / 启动失败必须优先处理，不得当成「未测」忽略。**",
    "",
    ...archiveFailures.map((item) => `- **${item}**`),
    ""
  );
}

// ---------- D3-A 自检 ----------

push("## 一、D3-A 样本自检", "");
if (selfcheck) {
  push(
    `- FFmpeg：${selfcheck.ffmpeg}`,
    `- 结果：${selfcheck.passed}/${selfcheck.total} 通过`,
    "",
    "| 样本 | 轨道 | 播放列表 | 媒体属性 | 解码 |",
    "| --- | --- | --- | --- | --- |",
    ...selfcheck.results.map(
      (r) =>
        `| ${r.id} | ${r.label} | \`${r.playlist}\` | ${mediaLine(r.probe?.media)} | ${line(r.decode?.ok)} |`
    ),
    ""
  );
} else {
  push("- 未生成（运行 `node e2e/media/verify.mjs samples`）", "");
}

// ---------- D3-A 对比 ----------

push("## 二、D3-A 源 / 产物对比", "");
push(
  "> 由 `verify.mjs compare` 生成的抽查记录（含用于验证校验能力的有意负例），非验收项；",
  "> 全样本的源 / 产物对比见第三节。",
  ""
);
if (compares.length) {
  for (const c of compares) {
    push(
      `### ${c.label}`,
      "",
      `- 源：\`${c.source}\``,
      `- 产物：\`${c.output}\``,
      `- 结果：${c.ok ? "通过" : "**存在失败项**"}`,
      "",
      "| 检查项 | 结果 | 说明 |",
      "| --- | --- | --- |",
      ...c.checks.map((k) => `| ${k.name} | ${checkLabel(k)} | ${k.detail} |`),
      ""
    );
  }
} else {
  push("- 未生成（运行 `node e2e/media/verify.mjs compare <源> <产物>`）", "");
}

// ---------- D3-B/C ----------

push("## 三、D3-B/C 全形态端到端闭环", "");
if (d3b) {
  push(
    `- 浏览器：${d3b.browser}`,
    `- 检查结果：${summarizeChecks(d3b.checks)}`,
    "",
    "| 样本 | 形态 / 处理 | 下载 | 合并导出 | 产物媒体校验 | 音轨产物校验 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...(d3b.samples ?? []).map((s) => {
      const dl = findCheck(d3b.checks, `${s.id} 下载`);
      const me = findCheck(d3b.checks, `${s.id} 合并导出`);
      const vc = findCheck(d3b.checks, `${s.id} 产物媒体校验`);
      const ac = findCheck(d3b.checks, `${s.id} 音轨产物校验`);
      return `| ${s.id} | ${s.audioMode} | ${dl ? line(dl.pass) : "-"} | ${
        me ? line(me.pass) : "-"
      } | ${vc ? line(vc.pass) : "-"} | ${ac ? line(ac.pass) : "—"} |`;
    }),
    "",
    d3b.checks?.some((c) => !c.pass)
      ? legacyBlock(
          "D3-B/C",
          d3b.checks.filter((c) => !c.pass)
        )
      : ""
  );
} else {
  push("- 未生成（运行 `node e2e/media/e2e.mjs`）", "");
}

// ---------- D3-D ----------

push("## 四、D3-D 异常与恢复", "");
if (d3d) {
  push(
    `- 浏览器：${d3d.browser}`,
    `- 检查结果：${summarizeChecks(d3d.checks)}`,
    "",
    "| 场景 | 说明 | 结果 |",
    "| --- | --- | --- |",
    ...(d3d.scenarios ?? []).map((s) => {
      const checks = (d3d.checks ?? []).filter((c) => c.id.startsWith(s.id));
      const ok = checks.length > 0 && checks.every((c) => c.pass);
      return `| ${s.id} | ${s.title} | ${ok ? "通过" : "**存在失败项**"} |`;
    }),
    "",
    d3d.checks?.some((c) => !c.pass)
      ? legacyBlock(
          "D3-D",
          d3d.checks.filter((c) => !c.pass)
        )
      : ""
  );
} else {
  push("- 未生成（运行 `node e2e/media/e2e-recovery.mjs`）", "");
}

// ---------- D3-E 人工播放 ----------

push("## 五、D3-E 人工播放（VLC / Chrome / Edge / PotPlayer）", "");
if (playback) {
  push(
    `- 产物来源浏览器：${playback.browser}`,
    `- 产物目录：\`e2e/artifacts/playback/<样本>/\``,
    "",
    "> 人工播放结果来自 `reports/playback.json` 的 `results` 字段；空值显示为「未测」。",
    "",
    "| 样本 | 产物 | VLC | Chrome | Edge | PotPlayer | 说明 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...(playback.records ?? []).flatMap((r) => {
      const rows = [
        `| ${r.id} | \`${r.outputs?.video?.name ?? "-"}\` | ${playerCell(r, "vlc")} | ${playerCell(
          r,
          "chrome"
        )} | ${playerCell(r, "edge")} | ${playerCell(r, "potplayer")} | ${r.notes || ""} |`,
      ];
      if (r.outputs?.audio) {
        rows.push(
          `| ${r.id} | \`${r.outputs.audio.name}\`（音轨） | ${playerCell(r, "vlc")} | ${playerCell(
            r,
            "chrome"
          )} | ${playerCell(r, "edge")} | ${playerCell(r, "potplayer")} | |`
        );
      }
      return rows;
    }),
    ""
  );
} else {
  push("- 未生成（运行 `node e2e/media/playback.mjs` 产出产物与待填记录）", "");
}

// ---------- 浏览器播放自检（V0.2.6.1-C） ----------

push("### 浏览器播放自检（Chrome / Edge，自动实测）", "");
push(
  "> 判定口径：`playing` 事件触发**且** `currentTime` 在观测窗口（1s）内实际推进（> 0.1s）→ `通过`；",
  "> MPEG-TS（`.ts`）在 Chromium 内核（Chrome / Edge）无解复用器 → `不适用`；其余（含仅触发 `playing` 但时间轴未前进）→ `失败`。",
  "> 结果来自 `reports/playback-browser.json`。",
  ""
);
if (playbackBrowser) {
  const browsers = playbackBrowser.browsers ?? ["chrome", "edge"];
  push(
    `| 样本 | 产物 | ${browsers.map(browserName).join(" | ")} |`,
    `| --- | --- | ${browsers.map(() => "---").join(" | ")} |`,
    ...(playbackBrowser.records ?? []).map(
      (r) =>
        `| ${r.id} | \`${r.outputs?.video ?? "-"}\` | ` +
        `${browsers.map((b) => r.browsers?.[b] || "未测").join(" | ")} |`
    ),
    ""
  );
} else {
  push("- 未生成（运行 `node e2e/media/playback-browser.mjs`）", "");
}

// ---------- 遗留项 ----------

push("## 六、遗留项汇总", "");
const pending = [];
if (d3b?.checks) {
  for (const c of d3b.checks.filter((c) => !c.pass)) {
    pending.push(`- D3-B/C \`${c.id}\` ${c.name}：${c.detail}`);
  }
}
if (d3d?.checks) {
  for (const c of d3d.checks.filter((c) => !c.pass)) {
    pending.push(`- D3-D \`${c.id}\` ${c.name}：${c.detail}`);
  }
}
push(
  ...(pending.length
    ? ["以下失败项按「先只记录，不改引擎」原则登记，修复另开阶段：", "", ...pending, ""]
    : ["- 无（自动化检查全部通过；人工播放结论见第五节）", ""])
);

// ---------- V0.3.1-E：DASH 真实样本 ----------

push("## 七、V0.3.1-E DASH 真实样本端到端", "");

if (!dashE2e && !dashVerify && !dashPlaybackBrowser) {
  push("- 三份报告均未生成（运行 `node e2e/media/dash-e2e.mjs` 等）。", "");
} else {
  push(
    "- 素材：ffmpeg 9.0.2 生成的真实 fMP4 DASH（SegmentTemplate / " +
      "SegmentTimeline / 纯视频轨），清单 `dash-manifest.json`。",
    "- 判定：扩展下载 → 自动合并导出 → ffprobe 流属性比对 + 完整解码 → " +
      "Chrome / Edge 播放（`playing` 且 `currentTime` 实际推进）。",
    "",
    "| 样本 | 下载 / 导出 | ffprobe + 解码 | Chrome | Edge |",
    "| --- | --- | --- | --- | --- |"
  );

  const ids = (dashPlaybackBrowser?.records ?? []).map((r) => r.id);

  for (const id of ids) {
    const e2eResult = (dashE2e?.results ?? []).find((r) => r.id === id);
    const verifyResult = (dashVerify?.results ?? []).find(
      (r) => r.id === id
    );
    const play = dashPlaybackBrowser?.records?.find(
      (r) => r.id === id
    );

    push(
      `| ${id} | ${e2eResult ? (e2eResult.pass ? "通过" : "**失败**") : "未测"} | ` +
        `${verifyResult ? (verifyResult.pass ? "通过" : "**失败**") : "未测"} | ` +
        `${statusCell(browserVerdict(dashPlaybackBrowser, id, "chrome"))} | ` +
        `${statusCell(browserVerdict(dashPlaybackBrowser, id, "edge"))} |`
    );
  }

  const dashFailures = [
    ...(dashE2e?.results ?? []).filter((r) => !r.pass).map(
      (r) => `下载 / 导出 ${r.id}`
    ),
    ...(dashVerify?.results ?? []).filter((r) => !r.pass).map(
      (r) => `ffprobe / 解码 ${r.id}`
    ),
    ...ids.flatMap((id) =>
      ["chrome", "edge"]
        .filter(
          (b) =>
            dashPlaybackBrowser?.records?.find((r) => r.id === id)
              ?.browsers?.[b] === "失败"
        )
        .map((b) => `${b} 播放 ${id}`)
    ),
  ];

  push(
    "",
    dashFailures.length
      ? `失败项：${dashFailures.join("、")}`
      : "- 无失败项。",
    ""
  );
}

// ---------- V0.3.2-F / G：HLS 真实直播样本 ----------

push("## 八、V0.3.2-F / G HLS 真实直播样本端到端", "");

if (!liveE2e && !liveVerify && !livePlaybackBrowser) {
  push(
    "- 三份报告均未生成（运行 `node e2e/v032f.mjs`、`node e2e/v032g.mjs`、`live-verify.mjs`、`playback-browser.mjs`）。",
    ""
  );
} else {
  push(
    "- 素材：ffmpeg 实时推送的 H.264 + AAC HLS，滚动窗口 3 片，12 秒后 ENDLIST。" +
      "G 阶段在 F 的 fMP4 路径之外补齐真实 MPEG-TS HLS。",
    "- 判定：扩展录制到 ENDLIST → 自动合并导出 → 分片身份 / EXTINF 时长 / " +
      "时间戳连续性 + ffprobe 流属性 + 完整解码 → Chrome / Edge 播放" +
      "（`playing` 且 `currentTime` 实际推进）。",
    "- TS 官方产物为扩展导出的 `.ts`；浏览器播放使用测试侧 stream-copy 复用的 MP4" +
      "（Chromium 无 MPEG-TS 解复用器），不改扩展运行时。",
    "",
    "| 样本 | 录制 / 导出 | 完整性 / ffprobe / 解码 | Chrome | Edge |",
    "| --- | --- | --- | --- | --- |"
  );

  const ids = liveSampleIds();

  for (const id of ids) {
    const e2eSample = liveE2eSample(id);
    const e2eResults = e2eSample?.results ?? [];
    const verifySample = liveVerifySample(id);
    const verifyResults = verifySample?.results ?? [];
    const e2eState = e2eResults.length
      ? e2eResults.every((r) => r.pass)
        ? "通过"
        : "**失败**"
      : "未测";
    const verifyState = verifyResults.length
      ? verifyResults.every((r) => r.pass)
        ? "通过"
        : "**失败**"
      : "未测";

    push(
      `| ${id} | ${e2eState} | ${verifyState} | ` +
        `${statusCell(browserVerdict(livePlaybackBrowser, id, "chrome"))} | ` +
        `${statusCell(browserVerdict(livePlaybackBrowser, id, "edge"))} |`
    );
  }

  const liveFailures = [
    ...ids.flatMap((id) =>
      (liveE2eSample(id)?.results ?? [])
        .filter((r) => !r.pass)
        .map((r) => `录制 / 导出 ${id} ${r.id}`)
    ),
    ...ids.flatMap((id) =>
      (liveVerifySample(id)?.results ?? [])
        .filter((r) => !r.pass)
        .map((r) => `完整性 / 解码 ${r.id}`)
    ),
    ...ids.flatMap((id) =>
      ["chrome", "edge"]
        .map((b) => [b, browserVerdict(livePlaybackBrowser, id, b)])
        .filter((pair) => pair[1] === "失败" || pair[1] === "启动失败")
        .map((pair) => `${pair[0]} 播放 ${id}（${pair[1]}）`)
    ),
  ];

  push(
    "",
    liveFailures.length
      ? `> **失败项：** ${liveFailures.join("、")}`
      : "- 无失败项。",
    ""
  );
}

// ---------- 写出 ----------

fs.writeFileSync(
  OUT,
  lines.join("\n").replace(/\n{3,}/g, "\n\n") + "\n"
);

console.log("归档汇总：" + OUT);
console.log(
  "来源：selfcheck=" +
    (selfcheck ? "有" : "无") +
    " compare=" +
    compares.length +
    " d3b=" +
    (d3b ? "有" : "无") +
    " d3d=" +
    (d3d ? "有" : "无") +
    " playback=" +
    (playback ? "有" : "无") +
    " playback-browser=" +
    (playbackBrowser ? "有" : "无") +
    " dash-e2e=" +
    (dashE2e ? "有" : "无") +
    " dash-verify=" +
    (dashVerify ? "有" : "无") +
    " dash-playback-browser=" +
    (dashPlaybackBrowser ? "有" : "无") +
    " live-e2e=" +
    (liveE2e ? "有" : "无") +
    " live-verify=" +
    (liveVerify ? "有" : "无") +
    " live-playback-browser=" +
    (livePlaybackBrowser ? "有" : "无")
);

// ---------- 工具函数 ----------

function summarizeChecks(checks) {
  if (!Array.isArray(checks)) return "未生成";
  const passed = checks.filter((c) => c.pass).length;
  return `${passed}/${checks.length} 通过`;
}

function findCheck(checks, id) {
  return (checks ?? []).find((c) => c.id === id) ?? null;
}

function summarizePlayback(pb) {
  const records = pb.records ?? [];
  if (records.length === 0) return "未生成";
  const judged = records.filter((r) =>
    PLAYERS.some((p) => ["通过", "失败"].includes(r.results?.[p]))
  );
  return `${judged.length}/${records.length} 已测`;
}

/** 浏览器自检摘要：分别统计通过 / 失败 / 不适用 / 未测 / 启动失败 */
function summarizeBrowserPlayback(pb) {
  const records = pb?.records ?? [];
  if (records.length === 0) return "未生成";
  return (pb.browsers ?? ["chrome", "edge"])
    .map((b) => {
      if (pb.detail?.[b]?.available === false) {
        return `${browserName(b)} **启动失败**`;
      }
      const verdicts = records.map((r) => r.browsers?.[b]);
      const passed = verdicts.filter((v) => v === "通过").length;
      const failed = verdicts.filter((v) => v === "失败").length;
      const launchFail = verdicts.filter((v) => v === "启动失败").length;
      const na = verdicts.filter((v) => v === "不适用").length;
      const untested = verdicts.filter((v) => !v || v === "未测").length;
      const parts = [`${passed} 通过`];
      if (failed) parts.push(`**${failed} 失败**`);
      if (launchFail) parts.push(`**${launchFail} 启动失败**`);
      if (na) parts.push(`${na} 不适用`);
      if (untested) parts.push(`${untested} 未测`);
      return `${browserName(b)} ${parts.join(" / ")}`;
    })
    .join(" · ");
}

function statusCell(value) {
  if (!value || value === "未测") return "未测";
  if (value === "通过") return "通过";
  if (value === "不适用" || value === "未生成") return value;
  if (value === "启动失败") return "**启动失败**";
  if (value === "失败" || value === false) return "**失败**";
  if (value === true) return "通过";
  return value;
}

function flattenResults(report) {
  if (!report) return null;
  if (Array.isArray(report.samples) && report.samples.length) {
    return report.samples.flatMap((sample) => sample.results ?? []);
  }
  return report.results ?? report.checks ?? null;
}

function liveSampleIds() {
  const ids = [];
  const add = (id) => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  for (const sample of liveE2e?.samples ?? []) add(sample.id);
  for (const sample of liveVerify?.samples ?? []) add(sample.id);
  for (const record of livePlaybackBrowser?.records ?? []) add(record.id);
  if (ids.length === 0 && (liveE2e || liveVerify || livePlaybackBrowser)) {
    add("live-fmp4");
  }
  return ids;
}

function liveE2eSample(id) {
  if (Array.isArray(liveE2e?.samples)) {
    return liveE2e.samples.find((sample) => sample.id === id) ?? null;
  }
  if (liveE2e && id === "live-fmp4") return liveE2e;
  return null;
}

function liveVerifySample(id) {
  if (Array.isArray(liveVerify?.samples)) {
    return liveVerify.samples.find((sample) => sample.id === id) ?? null;
  }
  if (liveVerify && id === "live-fmp4") return liveVerify;
  return null;
}

function browserVerdict(pb, id, browser) {
  if (!pb) return "未测";
  if (pb.detail?.[browser]?.available === false) return "启动失败";
  const record = pb.records?.find((item) => item.id === id);
  return record?.browsers?.[browser] || "未测";
}

function collectArchiveFailures() {
  const items = [];
  const add = (scope, text) => items.push(`${scope}：${text}`);

  if (d3b?.checks) {
    for (const check of d3b.checks.filter((item) => !item.pass)) {
      add("D3-B/C", "`" + check.id + "` " + check.name);
    }
  }
  if (d3d?.checks) {
    for (const check of d3d.checks.filter((item) => !item.pass)) {
      add("D3-D", "`" + check.id + "` " + check.name);
    }
  }

  for (const pair of [
    ["HLS 点播播放", playbackBrowser],
    ["DASH 播放", dashPlaybackBrowser],
    ["直播播放", livePlaybackBrowser],
  ]) {
    const name = pair[0];
    const pb = pair[1];
    if (!pb) continue;
    for (const browser of pb.browsers ?? ["chrome", "edge"]) {
      if (pb.detail?.[browser]?.available === false) {
        const err = pb.detail[browser].launchError;
        add(
          name,
          `${browserName(browser)} **启动失败**` + (err ? `（${err}）` : "")
        );
      }
    }
    for (const record of pb.records ?? []) {
      for (const browser of pb.browsers ?? ["chrome", "edge"]) {
        const verdict = record.browsers?.[browser];
        if (verdict === "失败" || verdict === "启动失败") {
          add(name, `${record.id} ${browserName(browser)} ${verdict}`);
        }
      }
    }
  }

  for (const result of dashE2e?.results ?? []) {
    if (!result.pass) add("DASH 下载 / 导出", result.id);
  }
  for (const result of dashVerify?.results ?? []) {
    if (!result.pass) add("DASH ffprobe / 解码", result.id);
  }
  for (const sample of liveE2e?.samples ??
    (liveE2e ? [{ id: "live-fmp4", results: liveE2e.results }] : [])) {
    for (const result of sample.results ?? []) {
      if (!result.pass) add("直播录制 / 导出", `${sample.id} ${result.id}`);
    }
  }
  for (const result of flattenResults(liveVerify) ?? []) {
    if (!result.pass) add("直播完整性 / 解码", result.id);
  }

  return items;
}

/** 浏览器键 → 显示名（与 playback-browser.mjs 的 channel 维度对应） */
function browserName(b) {
  return { chrome: "Chrome", edge: "Edge" }[b] ?? b;
}

/** 人工播放结果单元格：空值显示为「未测」 */
function playerCell(record, player) {
  return record.results?.[player] || "未测";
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

function legacyBlock(stage, failed) {
  return [
    `> ${stage} 失败项（详见第六节），按「先只记录，不改引擎」登记：`,
    ...failed.map((c) => `> - \`${c.id}\` ${c.name}：${c.detail}`),
    "",
  ].join("\n");
}
