# 阶段 1 QA 验收报告

- 验收日期：2026-12-14（Asia/Shanghai）
- 基座：仓库干净克隆 `c1adc4b`（`main` 与工作分支同一提交），应用
  `/trae/shared/agv2_6ab8c7aeadae10251b803e34927bd91b1321632d/phase1-patches/phase1-final-cumulative.patch`
  后 `git add -A` 暂存，**未 commit、未 push**。
- 环境：Linux；首轮 Node.js `v22.23.4`；发布门禁复跑使用团队基线 Node.js `v24.14.0` / npm `11.9.0`（同 README 记录的 24.14.0 / 11.9.0）；
  FFmpeg/FFprobe `7.1.5`；Chrome `157.0.8103.38`；Microsoft Edge `159.0.4402.55`。
- 约束：未改 `manifest.json` 权限清单；未改既有 `e2e/` 断言/夹具；未引入转码；未绕 DRM。

## 结论总览

| 项 | 结论 | 摘要 |
| --- | --- | --- |
| QA-1 设置层单测 | **通过** | 新增 13 项边界用例全部通过；命名规则、路径拼接、并发夹紧既有覆盖已核对 |
| QA-2 跨标签页与批量 E2E | **通过** | Chrome 与 Edge 各 8/8，共 16/16 |
| QA-3 命名/目录/并发回归 | **失败** | 11 项中 10 项通过；直播录制未沿用命名规则模板（真实缺陷） |
| QA-4 仅音频 E2E | **通过** | Chrome 29/29，覆盖 HLS TS、HLS fMP4、DASH、MSE 与 Worker 重启续传 |
| QA-5 红线与权限回归 | **通过（无退化）／发布门禁阻塞** | Node 24 复跑 `verify` 全绿、manifest 权限/版本一致；既有 E2E 与基线逐项同结果，但 3 个既有脚本的断言/夹具已过期，需最小修复后才能作为门禁 |
| QA-6 文档、文案与发布门禁 | **失败（草稿已备）** | README/CHANGELOG 仍为 0.5.0；阶段 1 发布说明草稿已生成，待版本定稿后写入 |

阶段 1 当前**不能判定为可发布**：必须修复 QA-3 的直播命名缺陷；QA-6 文档需按草稿定稿；QA-5 的 3 个既有 E2E 脚本属于测试资产/夹具过期（已给出并验证最小修复方案），修复并复跑通过后才能作为发布门禁。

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
- 既有 `e2e/` 文件与基线 `c1adc4b` 对比无修改；本轮只新增 `e2e/v070-*.mjs`，未改既有断言/夹具。

### 既有 E2E 抽检对比（基线 vs 最终基座）

使用同一系统 Chrome、同一脚本，基线为 HEAD `c1adc4b` 独立构建。抽检覆盖独立音轨、直链命名、Worker 重启三条主链路：

| 脚本 | 基线 | 最终 | 判定 |
| --- | --- | --- | --- |
| `v025c.mjs`（独立音轨） | 1/4 | 1/4 | 无退化 |
| `v033-direct.mjs`（直链命名） | 0/1 | 0/1 | 无退化 |
| `v034-worker-restart.mjs`（重启） | 3/4 | 3/4 | 无退化 |

### Node 24 复跑记录（团队基线）

按 README 记录的团队环境使用 Node.js `24.14.0` / npm `11.9.0` 重新构建并复跑；基线为 HEAD 父提交 `c1adc4b` 的独立 worktree，最终基座为当前工作区。结果与 Node 22 完全一致：

| 脚本 | 基线 `c1adc4b` | 最终基座 | 判定 |
| --- | --- | --- | --- |
| `v025c.mjs`（独立音轨） | 1/4 | 1/4 | 无退化 |
| `v033-direct.mjs`（直链命名） | 0/1 | 0/1 | 无退化 |
| `v034-worker-restart.mjs`（重启） | 3/4 | 3/4 | 无退化 |
| `npm run verify` | — | 63 文件 / 1176 通过 / 16 跳过 / 0 失败 | 通过 |

结论：失败与 Node 版本无关，均为既有测试断言/夹具与当前 UI、档位行为不一致。

#### B-1 `v025c`：1/4，可修复，非阶段 1 引入

- **C0/C1**：`waitForCard` / `waitForState` 等待中文文案（“主播放列表”“分片下载完成（2/2，2.0 KB）”“独立音轨 zh（3/3，467 B）”等），但本机运行时 UI 为英文，卡片实际文本是 `Master playlist` / `Segments downloaded (2/2, 2.0 KB)` / `Separate audio zh (3/3, 467 B)`，因此等待超时。后台状态本身均为 `completed`。
- **C2**：除上述中文文案外，脚本断言导出名 `VideoDownloader/podcast.ts` / `podcast.audio.m4a`；当前产品按页面标题命名为 `VideoDownloader/HLS 网络检测测试.ts` / `.audio.m4a`，与实际 `data-export-filename` 不一致。
- **C3 通过**：视频 TS 2048 B、音轨 fMP4 467 B 与源分片按序拼接逐字节一致，说明下载/合并/导出功能正常。
- **关联性**：基线同为 1/4，失败项完全相同，**与阶段 1 无关**。
- **最小修复**：去掉对中文文案的依赖，改为等待 `data-task-status` / `data-audio-status` / `data-export-status` / `data-*-export-filename` 属性；将 `podcast` 期望改为页面标题 `HLS 网络检测测试`，或把夹具页 `document.title` 固定为 `podcast`。仅改测试断言/夹具，不改产品。
- **修复验证**：临时副本移除中文文本条件并更新文件名期望后为 **4/4**（[诊断日志](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-minimal-fix-diagnostic.log)）。

#### B-2 `v033-direct`：0/1，可修复，非阶段 1 引入

- 失败点：`v033-direct.mjs:143` 等待 `getByRole("textbox", { name: "文件名（不含扩展名）" })` 可见。
- 原因一：文件名输入框默认 `hidden={!editingFilename}`，需先点击铅笔按钮 `.video-edit-filename`（[VideoCard.tsx#L2220-L2245](file:///workspace/VideoDownloader-yxnpdsa0/src/components/VideoCard.tsx#L2220-L2245)）。
- 原因二：脚本还依赖中文可访问名（“下载”“在文件夹中显示”“无法定位文件”），本机 UI 为英文，角色定位同样匹配不到。
- **关联性**：基线同为 0/1，且折叠输入框是既有 UI 行为，**与阶段 1 无关**。
- **最小修复**：在文件名断言前点击 `.video-edit-filename`，用 `.video-filename-input`、`.download-btn`、`[data-save-*]` / `.direct-download-delete` 等稳定选择器替代中文角色名；或统一在测试启动时固定 `uiLang=zh`。
- **修复验证**：临时副本使用类选择器并点击铅笔后通过 N1/N2/D0/D1/D2 共 5 项，剩余 D2a/D3a 仅因中文“在文件夹中显示/无法定位文件”角色名失败（[诊断日志](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-minimal-fix-diagnostic.log)），说明可由测试选择器修复。

#### B-3 `v034-worker-restart`：3/4，可修复，非阶段 1 引入

- 失败点：`dash partial IDB: timeout`。任务记录显示 HLS `downloading`，DASH 一直是 `queued`、`total=0`，因此 IndexedDB 中没有 DASH 分片。
- 根因：free 档点播并发上限为 1（`TIER_VOD_CONCURRENCY.free = 1`），HLS 占用唯一槽位；脚本仍假设有 2 个点播槽，DASH 无法被派发。
- **关联性**：基线同为 3/4，free 档上限在基线已为 1，**与阶段 1 无关**。
- **最小修复**：在启动任务前把夹具切到 member 档（上限 2）并让后台重新加载许可证状态；不要用 premium（上限 3，第三个任务会被立即派发，W2 断言反而失败）。或者把脚本改成单槽场景，先完成 HLS 再启动 DASH，但这会改变 W2 的并发语义。
- **修复验证**：临时副本写入 member `licenseState` 并重启 Worker 后为 **15/15**（[诊断日志](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-member-diagnostic.log)）。

### 红线结论

- “既有 E2E 不退化”：**通过**（3 个脚本逐项与基线同结果，Node 22 与 Node 24 均一致）。
- “`v025c.mjs` 的 `podcast.audio.m4a` 断言原样通过”：**未达成**，但根因是期望值过期（实际使用页面标题），不是产物错误；C3 字节一致性通过。属**必须修（测试资产）**，可按 B-1 方案修复。
- 发布门禁：B-1/B-2/B-3 均**可修复且非阶段 1 引入**，但在修复并全绿前不能作为“既有 E2E 全绿”的发布证据。本 QA 未擅自修改既有断言。

证据：

- [qa5-verify.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-verify.log)
- [v025c 最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-final.log) / [v025c 基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-baseline.log)
- [v033 最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-final.log) / [v033 基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-baseline.log)
- [v034 最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-final.log) / [v034 基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-baseline.log)
- Node 24：`verify` [日志](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-verify-node24.log)；`v025c` [基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-node24-baseline.log) / [最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-node24-final.log)；`v033` [基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-node24-baseline.log) / [最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-node24-final.log)；`v034` [基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-node24-baseline.log) / [最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-node24-final.log)

## QA-6 文档、文案与发布门禁

**结论：失败。**

| 检查 | 结论 | 证据 |
| --- | --- | --- |
| README 与当前版本对齐 | **失败** | [README.md#L7](file:///workspace/VideoDownloader-yxnpdsa0/README.md#L7) 写“当前源码与构建版本为 `0.5.0`”，实际 0.6.0 |
| CHANGELOG 与当前版本对齐 | **失败** | [CHANGELOG.md](file:///workspace/VideoDownloader-yxnpdsa0/CHANGELOG.md) 顶部仍为 `[0.5.0] - 2026-12-09`，无 0.6.0 与阶段 1 功能条目 |
| 阶段 1 功能说明 | **失败（草稿已备）** | README/CHANGELOG 未记录命名规则、批量/跨标签页、仅音频（原格式）等能力；草稿见 [phase1-release-notes-draft.md](file:///workspace/VideoDownloader-yxnpdsa0/docs/phase1-release-notes-draft.md)，版本号用 `<VERSION>` 占位 |
| “仅音频（原格式）”口径 | 通过 | 中文 UI 统一 `仅音频（原格式）`，英文 `Audio only (original format)`；导出后缀为 `.m4a` 或 `.audio.ts` |
| 无 MP3 后缀承诺 | 通过 | `README.md`/`CHANGELOG.md`/`docs/`/`src/`/`public/` 检索 MP3 后缀为 0 处；草稿只写“不承诺 MP3 输出” |
| 商店上架材料/隐私政策 | **缺失** | 工作区未发现 Chrome/Edge/Firefox 商店文案、权限说明或隐私政策文件 |

因此 QA-6 发布门禁仍不通过：README/CHANGELOG 未随版本更新，商店材料未准备。发布说明草稿已完成，待产品定稿版本号后写入；本次未修改 README/CHANGELOG，保持 QA 只读边界。

## 失败与阻塞清单

| 编号 | 级别 | 问题 | 影响 | 结论 / 建议责任方 |
| --- | --- | --- | --- | --- |
| D-1 | 功能缺陷 | 直播录制未沿用命名规则模板（实际 `QA Live Stream-vN.ts`，期望 `Rule-vN.ts`） | QA-3 失败；直播文件名与设置不一致 | **必须修**；核心工程：UI `START_LIVE_RECORDING` 传 `filenameStemIsSuggested=true` 或等价语义 |
| D-2 | 文档门禁 | README/CHANGELOG 仍为 0.5.0，缺阶段 1 说明 | QA-6 失败；商店审核材料不完整 | **必须修**；草稿已备，产品定稿版本号后写入并补商店材料 |
| B-1 | 测试资产 | `v025c` 1/4：中文文案等待 + `podcast` 文件名期望过期 | 发布门禁无法以“既有 E2E 全绿”结项；非阶段 1 引入 | **必须修**；改为属性等待 + 实际页面标题，诊断副本已 4/4 |
| B-2 | 测试资产 | `v033-direct` 0/1：文件名输入框折叠 + 中文角色名 | 同上；非阶段 1 引入 | **必须修**；点击铅笔 + 稳定类选择器，诊断已过 N1/N2/D0/D1/D2 |
| B-3 | 测试夹具 | `v034-worker-restart` 3/4：free 档仅 1 个点播槽，脚本假设 2 个 | 同上；非阶段 1 引入 | **必须修**；夹具切 member 档（2 槽），诊断 15/15 |
| B-4 | 环境差异 | 首轮 Node 22.23.4 | 已复跑 | **已解决**；Node 24.14.0 下 `verify` 全绿、三脚本结果与基线一致 |

### 发布门禁结论

| 类别 | 项目 | 结论 |
| --- | --- | --- |
| 必须修（产品） | D-1 直播命名规则 | 修复并复测 QA-3 后才能放行 |
| 必须修（文档） | D-2 README/CHANGELOG/商店材料 | 版本定稿后按草稿更新，商店材料补齐 |
| 必须修（测试资产） | B-1/B-2/B-3 三个既有 E2E | 按最小修复方案更新脚本/夹具并全绿；不改产品 |
| 可记录为已知 | 无 | 本轮未发现可接受的已知失败 |
| 已通过 | QA-1、QA-2、QA-4、Node 24 `verify`、manifest 权限/版本、无回归 | 证据见各节 |

**阶段 1 发布门禁：不通过。** 阻塞项为 D-1、D-2、B-1～B-3；其中 B-1～B-3 已确认与阶段 1 无关且均有可验证的最小修复方案。

## 复现与产物

```bash
# 基座
git apply /trae/shared/agv2_6ab8c7aeadae10251b803e34927bd91b1321632d/phase1-patches/phase1-final-cumulative.patch
git add -A

# 验证（团队基线 Node 24.14.0 / npm 11.9.0）
export PATH=/tmp/node-v24.14.0-linux-x64/bin:$PATH
npm ci
npm run verify

# QA-2
node e2e/v070-cross-tab-bulk.mjs

# QA-3
node e2e/v070-naming-folder.mjs --browser chrome

# QA-4
node e2e/v070-audio-only.mjs --browser chrome
```

既有 E2E 使用本机 Playwright shim 指向系统 Chrome（CDP `Extensions.loadUnpacked`），未修改脚本；仓库默认的 Playwright Chromium 未安装不影响本轮结论。

新增测试与脚本：

- [qaPhase1Settings.test.ts](file:///workspace/VideoDownloader-yxnpdsa0/src/services/qaPhase1Settings.test.ts)
- [v070-cross-tab-bulk.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-cross-tab-bulk.mjs)
- [v070-naming-folder.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-naming-folder.mjs)
- [v070-audio-only.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-audio-only.mjs)
- [phase1-release-notes-draft.md](file:///workspace/VideoDownloader-yxnpdsa0/docs/phase1-release-notes-draft.md)（README/CHANGELOG 草稿，版本占位）

补丁：`/trae/shared/agv2_6ab8c7aeadae10251b803e34927bd91b1321632d/phase1-patches/qa-phase1.patch`（相对 `c1adc4b` 最终基座）。本轮未执行 commit/push；工作区出现的平台自动快照 `aa881fb` 不是本 QA 主动提交，基线对比仍以 `c1adc4b` 为准。

所有真实浏览器截图、控制台日志与证据 JSON 位于
[e2e/artifacts/qa-phase1](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1)。
