# 阶段 1 QA 验收报告

- 验收日期：2026-12-14（Asia/Shanghai）
- 基座：仓库干净克隆 `c1adc4b`（`main` 与工作分支同一提交），应用
  `/trae/shared/agv2_6ab8c7aeadae10251b803e34927bd91b1321632d/phase1-patches/phase1-final-cumulative.patch`
  后 `git add -A` 暂存，**未 commit、未 push**。
- 环境：Linux；Node.js `v22.23.4`（团队基线写 Node 24，本轮使用现有 22，结论未发现版本相关差异）；
  FFmpeg/FFprobe `7.1.5`；Chrome `157.0.8103.38`；Microsoft Edge `159.0.4402.55`。
- 约束：未改 `manifest.json` 权限清单；未改既有 `e2e/` 断言/夹具；未引入转码；未绕 DRM。

## 结论总览

| 项 | 结论 | 摘要 |
| --- | --- | --- |
| QA-1 设置层单测 | **通过** | 新增 13 项边界用例全部通过；命名规则、路径拼接、并发夹紧既有覆盖已核对 |
| QA-2 跨标签页与批量 E2E | **通过** | Chrome 与 Edge 各 8/8，共 16/16 |
| QA-3 命名/目录/并发回归 | **失败** | 11 项中 10 项通过；直播录制未沿用命名规则模板（真实缺陷） |
| QA-4 仅音频 E2E | **通过** | Chrome 29/29，覆盖 HLS TS、HLS fMP4、DASH、MSE 与 Worker 重启续传 |
| QA-5 红线与权限回归 | **通过（无退化）／发布门禁阻塞** | `verify` 全绿、manifest 权限/版本一致、既有 E2E 与基线逐项同结果；但基线本身存在红灯，且 v025c 的 `podcast.audio.m4a` 断言未通过 |
| QA-6 文档、文案与发布门禁 | **失败** | README/CHANGELOG 仍为 0.5.0，缺少 0.6.0 与阶段 1 功能说明；文案口径与 `.mp3` 检查通过 |

阶段 1 当前**不能判定为可发布**：需修复 QA-3 的直播命名缺陷、更新 QA-6 文档，并就 QA-5 的既有 E2E 基线红灯做出决策。

## QA-1 设置层单测

**结论：通过。**

新增 [qaPhase1Settings.test.ts](file:///workspace/VideoDownloader-yxnpdsa0/src/services/qaPhase1Settings.test.ts)，只补既有用例未覆盖的边界，共 13 项：

- 路径：逐段去空白/首尾点、`...` 非法段、单段 512 字符上限、控制字符回落、扩展名归一化（`t.ar-gz` → `targz`）、Windows 保留名 `_CON`、CJK 180 字节截断。
- 命名：`{title}/{pageTitle}/{site}/{date}/{quality}/{index}/{unknown}` 全变量、空规则产出时 `ruleStem=""` 与 `fallbackStem` 分离、URL 百分号解码、页面域名不可用时只走媒体域名一轮、空/非法规则不阻断。
- 并发：`undefined`/`NaN`/`±Infinity`/字符串/小数/负数/`-0`/越界值夹紧；`premium` 缺省为 3 而非固定 2；未知档位回落 1；档位表与存储键固定。

既有覆盖核对：`namingRules.test.ts`、`downloadPath.test.ts`、`license.test.ts` 已覆盖主路径与 `vodConcurrency` 1/2/3、旧设置缺省；本文件未重复其断言。

证据：

```text
npx vitest run src/services/qaPhase1Settings.test.ts
Test Files  1 passed (1)
Tests       13 passed (13)
```

全量门禁结果见 QA-5：63 个测试文件、1176 通过、16 跳过、0 失败。

## QA-2 跨标签页与批量 E2E

**结论：通过。Chrome 8/8，Edge 8/8，合计 16/16。**

脚本：[v070-cross-tab-bulk.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-cross-tab-bulk.mjs)

```bash
npm run build
node e2e/v070-cross-tab-bulk.mjs        # 依次 Chrome + Edge
```

| 用例 | 结论 | 关键证据 |
| --- | --- | --- |
| Q2-1 三标签页快照 | 通过 | 快照 3 组、`sessionStartedAt` 存在；Chrome 视频数 1/1/2，Edge 2/1/2 |
| Q2-2 全标签页分组计数 | 通过 | 组头计数与卡片数 2/1/2 完全一致 |
| Q2-3 跨标签页重复选择 | 通过 | 提示“已合并 1 条重复”，只建 1 个任务、1 次原生下载 |
| Q2-4 批量部分失败 | 通过 | 新建 1 / 失败 1；失败项 `kind=live`、`Member only`；直播无任务，直链任务存在 |
| Q2-5 批量逐条回执 | 通过 | 4 条回执：无效地址失败、直播 `LICENSE_REQUIRED`、同批重复 `reused=true` 且 `taskId` 相同 |
| Q2-6 关闭标签页 | 通过 | 快照与 UI 均剩 2 组，tab2 组消失 |
| Q2-7 Worker 重启 | 通过 | `ServiceWorker.stopAllWorkers`；快照 0 组，`sessionStartedAt` 递增，UI 显示 “Detection results ... were reset” |
| Q2-8 重启不重复 | 通过 | 任务 ID 集合前后完全一致，共享 URL 下载记录 ID/数量不变 |

浏览器与扩展 ID：Chrome `157.0.8103.38`、Edge `159.0.4402.55`，扩展 `bonlmgkofgahblgnloajgpbcphpagojo`。

证据：

- [qa2-console.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa2-console.log)
- [Chrome 全标签页截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa2-chrome-all-tabs.png)
- [Edge 全标签页截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa2-msedge-all-tabs.png)
- [Chrome Worker 重置截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa2-chrome-worker-reset.png)
- [Chrome 证据 JSON](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa2-chrome-evidence.json) / [Edge 证据 JSON](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa2-msedge-evidence.json)

## QA-3 命名/目录/并发回归

**结论：失败。11 项中 10 项通过，1 项真实缺陷。**

脚本：[v070-naming-folder.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-naming-folder.mjs)

```bash
node e2e/v070-naming-folder.mjs --browser chrome
# 汇总：10/11 通过
```

测试规则：`hostname=localhost, source=template, template=Rule, folder=QA-Naming/<run>/rules`；premium 档；建议名提交（模拟用户未手输文件名）。只新增用例，未改既有断言/夹具。

| 用例 | 结论 | 证据 |
| --- | --- | --- |
| 三类媒体建议名批量提交 | 通过 | 直链/HLS/DASH 三条 `ok=true` |
| 规则目录 + 规则文件名 | 通过 | `Rule.mp4`、`Rule.ts`、`Rule (1).mp4` 全部在规则目录 |
| 直链字节一致 | 通过 | SHA-256 `bf718b6f…f9c5a` 与夹具一致 |
| HLS 拼接一致 | 通过 | `Rule.ts` 62416 B，与按序拼接分片逐字节一致 |
| DASH 视频产物 | 通过 | FFprobe 含 `video` 流 |
| `exportReconcile` 同名对账 | 通过 | 第二次导出实际 `Rule (1).ts`，`[data-save-actual-filename]` 回写 `Rule (1).ts`，`data-export-status=saved` |
| MSE 命名 | 通过 | `Rule.m4a`，FFprobe 仅 `audio` |
| 直播分卷目录/分卷后缀 | 通过 | `QA Live Stream-v1.ts`、`-v2.ts` 均在规则目录 |
| 直播沿用命名规则 | **失败** | 实际 `QA Live Stream-v1/v2.ts`，期望 `Rule-v1/v2.ts` |

失败详情：

```text
[FAIL] naming-live-rule 直播录制（未手输名）应沿用命名规则模板 Rule
[".../rules/QA Live Stream-v2.ts", ".../rules/QA Live Stream-v1.ts"]
```

定位：UI 启动直播时只发送 `filenameStem`，没有传递“建议名”标记
（[App.tsx#L1579-L1585](file:///workspace/VideoDownloader-yxnpdsa0/src/App.tsx#L1579-L1585)），
后台 `START_LIVE_RECORDING` 以默认非建议名调用 `startLiveRecording`
（[background.ts#L5239-L5245](file:///workspace/VideoDownloader-yxnpdsa0/src/background.ts#L5239-L5245)），
因此规则模板未接管文件名，只接管了目录。HLS/DASH/MSE/直链无此问题。

其他产物 SHA-256：

```text
024cd198…1a593  Rule.ts / Rule (1).ts
089b77ff…38cb03 Rule.m4a
35eca0b3…4e1982 QA Live Stream-v1.ts / -v2.ts
```

并发回归：premium 档 `vodConcurrency=3` 生效；1/2/3 夹紧与旧设置缺省在 QA-1 单测覆盖，本轮未发现新增并发回归。

证据：

- [qa3-console.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa3-console.log)
- [四引擎产物截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa3-four-engines.png)
- [直播分卷截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa3-live-volumes.png)
- [qa3-evidence.json](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa3-evidence.json)

## QA-4 仅音频 E2E

**结论：通过。Chrome 29/29。**

脚本：[v070-audio-only.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-audio-only.mjs)

```bash
node e2e/v070-audio-only.mjs --browser chrome
# 汇总：29/29 通过
```

| 链路 | 后缀/大小 | FFprobe | 网络 | 结论 |
| --- | --- | --- | --- | --- |
| HLS TS 仅音频 | `.audio.ts` 80652 B | 仅 `aac/audio`，全解码通过 | 6 个请求，`video-ts` 0 次 | 通过 |
| HLS fMP4 仅音频 | `.m4a` 75021 B | 仅 `aac/audio`，全解码通过 | 7 个请求，视频 0 次 | 通过 |
| DASH 勾选仅音频 | `.m4a` 74800 B | 仅 `aac/audio`，全解码通过 | 仅 `seg-1-*` 音频分片，`seg-0-*` 0 次 | 通过 |
| DASH 纯音频源（未勾选） | `.m4a` 74800 B | 仅 `aac/audio`，全解码通过 | 仅音频分片 | 通过 |
| MSE 音频轨 | `.m4a` 1553237 B | 仅 `aac/audio`，全解码通过 | 100 个 Range 请求全部指向同一音频文件，无视频文件 | 通过 |

Worker 重启续传：

- 音频分片由服务端挂起 → `PAUSE_HLS_DOWNLOAD` → 任务 `status=paused, audioOnly=true`；
- `ServiceWorker.stopAllWorkers` 重启后任务仍为 `audioOnly=true`、`paused`；
- 放开分片并 `RESUME_HLS_DOWNLOAD` → `.audio.ts` 80652 B，FFprobe 仅音频；
- 全过程只有 master/audio playlist/audio 分片，`video-ts` 0 次。

补充：MSE 夹具 1556084 B（>1 MiB 嗅探阈值）；卡片 `kind=mse, mseTrack=audio, codecs=mp4a`。MSE 无“仅音频”勾选框（单音轨本身即仅音频），按音频轨直接导出 `.m4a`。

证据：

- [qa4-console.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa4-console.log)
- [HLS TS 截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa4-hls-ts.png) / [HLS fMP4 截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa4-hls-fmp4.png)
- [DASH 截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa4-dash-audio.png) / [纯音频 DASH 截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa4-dash-pure.png)
- [MSE 截图](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa4-mse.png)
- [qa4-evidence.json](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa4-evidence.json)

## QA-5 红线与权限回归

### 通过与一致的项

- `npm run verify`：**全绿**。`typecheck` 通过；63 个测试文件，1176 通过、16 跳过、0 失败；构建成功；`check-dist-manifest` 通过。
- 版本：`manifest.json`、`package.json`、`dist/manifest.json` 均为 `0.6.0`。
- 权限：源码、`dist`、基线 `dist` 三者完全一致：

```text
permissions: activeTab, downloads, tabs, offscreen, storage, webNavigation, declarativeNetRequest
host_permissions: http://*/*, https://*/*
optional_permissions: webRequest
```

- `manifest.json` 与 HEAD 字节一致：SHA-256 `be833d0ed9ecbf6a8354955c3e7573a36e9922f4591b4ec8b42bb610c88f8969`。
- `git status --short -- e2e/` 仅显示 3 个新增脚本（`?? e2e/v070-*.mjs`），既有断言/夹具无改动。

### 既有 E2E 抽检对比（基线 vs 最终基座）

使用同一系统 Chrome、同一脚本，基线为 HEAD `c1adc4b` 独立构建。抽检覆盖独立音轨、直链命名、Worker 重启三条主链路：

| 脚本 | 基线 | 最终 | 判定 |
| --- | --- | --- | --- |
| `v025c.mjs`（独立音轨） | 1/4 | 1/4 | 无退化 |
| `v033-direct.mjs`（直链命名） | 0/1 | 0/1 | 无退化 |
| `v034-worker-restart.mjs`（重启） | 3/4 | 3/4 | 无退化 |

三项失败原因在基线完全相同：

- `v025c`：C0/C1 依赖中文 UI 文案（本机 UI 为英文）；C2 实际导出 `VideoDownloader/HLS 网络检测测试.ts` / `.audio.m4a`，脚本仍断言 `podcast.ts` / `podcast.audio.m4a`。**基线即失败**。
- `v033-direct`：等待“文件名（不含扩展名）”输入框，但该输入框默认折叠，需先点铅笔。**基线即失败**。
- `v034-worker-restart`：`dash partial IDB: timeout`。**基线即失败**。

### 红线结论

- “既有 E2E 不退化”：**通过**（逐项与基线同结果）。
- “`v025c.mjs` 的 `podcast.audio.m4a` 断言原样通过”：**未达成**。该断言在基线构建下也不通过，实际文件名来自页面标题，不是 `podcast`；最终基座与基线一致，因此不是阶段 1 引入的回归。
- 因而发布门禁**阻塞**：需要产品/核心工程确认是修正脚本期望、固定测试语言/命名夹具，还是接受这 3 个基线红灯；本 QA 未擅自修改既有断言。

证据：

- [qa5-verify.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-verify.log)
- [v025c 最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-final.log) / [v025c 基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-baseline.log)
- [v033 最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-final.log) / [v033 基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-baseline.log)
- [v034 最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-final.log) / [v034 基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-baseline.log)

## QA-6 文档、文案与发布门禁

**结论：失败。**

| 检查 | 结论 | 证据 |
| --- | --- | --- |
| README 与当前版本对齐 | **失败** | [README.md#L7](file:///workspace/VideoDownloader-yxnpdsa0/README.md#L7) 写“当前源码与构建版本为 `0.5.0`”，实际 0.6.0 |
| CHANGELOG 与当前版本对齐 | **失败** | [CHANGELOG.md](file:///workspace/VideoDownloader-yxnpdsa0/CHANGELOG.md) 顶部仍为 `[0.5.0] - 2026-12-09`，无 0.6.0 与阶段 1 功能条目 |
| 阶段 1 功能说明 | **失败** | README/CHANGELOG 未记录命名规则、批量/跨标签页、仅音频（原格式）等 0.6.0 能力 |
| “仅音频（原格式）”口径 | 通过 | 中文 UI 统一 `仅音频（原格式）`，英文 `Audio only (original format)`；导出后缀为 `.m4a` 或 `.audio.ts` |
| 无 `.mp3` 承诺 | 通过 | `README.md`/`CHANGELOG.md`/`docs/`/`src/`/`public/` 检索 `.mp3` 为 0 处 |
| 商店上架材料/隐私政策 | **缺失** | 工作区未发现 Chrome/Edge/Firefox 商店文案、权限说明或隐私政策文件 |

因此 QA-6 发布门禁不通过：文档未随 0.6.0 更新，且商店材料尚未准备。本次未修改 README/CHANGELOG，保持 QA 只读边界。

## 失败与阻塞清单

| 编号 | 级别 | 问题 | 影响 | 建议责任方 |
| --- | --- | --- | --- | --- |
| D-1 | 功能缺陷 | 直播录制未沿用命名规则模板（实际 `QA Live Stream-vN.ts`，期望 `Rule-vN.ts`） | QA-3 失败；直播文件名与设置不一致 | 核心工程：UI `START_LIVE_RECORDING` 传 `filenameStemIsSuggested=true` 或等价语义 |
| D-2 | 文档门禁 | README/CHANGELOG 仍为 0.5.0，缺 0.6.0 与阶段 1 说明 | QA-6 失败；商店审核材料不完整 | 产品/文档：更新版本、功能清单、权限说明、隐私政策与商店文案 |
| B-1 | 基线红灯 | `v025c` 1/4（含 `podcast.audio.m4a` 断言不通过） | 发布门禁无法以“既有 E2E 全绿”结项；非阶段 1 引入 | 产品/核心工程：确认修正脚本或固定夹具/语言 |
| B-2 | 基线红灯 | `v033-direct` 0/1（文件名输入框默认折叠） | 同上 | 产品/核心工程：确认更新脚本交互或恢复默认展开 |
| B-3 | 基线红灯 | `v034-worker-restart` 3/4（dash partial IDB 超时） | 同上 | 核心工程：确认时序/环境差异 |
| B-4 | 环境差异 | 测试使用 Node 22.23.4，团队基线为 Node 24 | 本轮未观察到差异，但严格门禁需在 Node 24 复跑 | QA：发布前在 Node 24 复跑 |

## 复现与产物

```bash
# 基座
git apply /trae/shared/agv2_6ab8c7aeadae10251b803e34927bd91b1321632d/phase1-patches/phase1-final-cumulative.patch
git add -A

# 验证
npm ci
npm run verify

# QA-2
node e2e/v070-cross-tab-bulk.mjs

# QA-3
node e2e/v070-naming-folder.mjs --browser chrome

# QA-4
node e2e/v070-audio-only.mjs --browser chrome
```

新增测试与脚本：

- [qaPhase1Settings.test.ts](file:///workspace/VideoDownloader-yxnpdsa0/src/services/qaPhase1Settings.test.ts)
- [v070-cross-tab-bulk.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-cross-tab-bulk.mjs)
- [v070-naming-folder.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-naming-folder.mjs)
- [v070-audio-only.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-audio-only.mjs)

补丁：`/trae/shared/agv2_6ab8c7aeadae10251b803e34927bd91b1321632d/phase1-patches/qa-phase1.patch`（相对已暂存最终基座，未 commit）。

所有真实浏览器截图、控制台日志与证据 JSON 位于
[e2e/artifacts/qa-phase1](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1)。
