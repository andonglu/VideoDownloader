# 阶段 1 QA 验收报告

- 验收日期：2026-12-14（Asia/Shanghai）
- 基座：仓库干净克隆 `c1adc4b`，依次应用
  `phase1-final-v2-cumulative.patch` 与 `qa-phase1-v2.patch`（含 QA 测试、E-1 修复与文档），再暂存；
  **未 commit、未 push**。
- 环境：Linux；团队基线 Node.js `v24.14.0` / npm `11.9.0`；
  FFmpeg/FFprobe `7.1.5`；Chrome `157.0.8103.38`；Microsoft Edge `159.0.4402.55`。
- 边界：E-1 只改 `e2e/` 的失效定位、语言选择与夹具时序；未提档/调大并发；未改
  `manifest.json` 权限清单；未改产品权限、下载行为、转码或 DRM 边界。

## 结论总览

| 项 | 结论 | 摘要 |
| --- | --- | --- |
| QA-1 设置层单测 | **通过** | 新增 13 项边界用例全部通过；命名规则、路径拼接、并发夹紧既有覆盖已核对 |
| QA-2 跨标签页与批量 E2E | **通过** | Chrome 与 Edge 各 8/8，共 16/16 |
| QA-3 命名/目录/并发回归 | **通过** | 12/12；四引擎命名/目录/哈希、直播规则命名与直播任务记录回归全部通过 |
| QA-4 仅音频 E2E | **通过** | Chrome 29/29，覆盖 HLS TS、HLS fMP4、DASH、MSE 与 Worker 重启续传 |
| QA-5 红线与权限回归 | **通过** | `verify` 全绿、manifest 权限/版本一致；E-1 修复后 `v025c` 4/4、`v033-direct` 12/12、`v034-worker-restart` 18/18 |
| QA-6 文档、文案与发布门禁 | **通过** | README/CHANGELOG 已对齐 0.6.0；仅音频口径一致，无 MP3 后缀承诺 |

**阶段 1 发布门禁：通过。** D-1 已由 v2 修复并有直播命名回归；D-2 文档已对齐；B-1～B-3 已按 E-1 边界修复并复跑全绿。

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

全量门禁结果见 QA-5：64 个测试文件、1189 通过、16 跳过、0 失败。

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

**结论：通过。12/12。**

脚本：[v070-naming-folder.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-naming-folder.mjs)

```bash
node e2e/v070-naming-folder.mjs --browser chrome
# 汇总：12/12 通过
```

测试规则：`hostname=localhost, source=template, template=Rule, folder=QA-Naming/<run>/rules`；premium 档；建议名提交（模拟用户未手输文件名）。

| 用例 | 结论 | 证据 |
| --- | --- | --- |
| 三类媒体建议名批量提交 | 通过 | 直链/HLS/DASH 三条 `ok=true` |
| 规则目录 + 规则文件名 | 通过 | `Rule.mp4`、`Rule.ts`、`Rule (1).mp4` 全部在规则目录 |
| 直链字节一致 | 通过 | SHA-256 与夹具一致 |
| HLS 拼接一致 | 通过 | `Rule.ts` 62416 B，与按序拼接分片逐字节一致 |
| DASH 视频产物 | 通过 | FFprobe 含 `video` 流 |
| `exportReconcile` 同名对账 | 通过 | 第二次导出实际 `Rule (1).ts`，回写并 `saved` |
| MSE 命名 | 通过 | `Rule.m4a`，FFprobe 仅 `audio` |
| 直播分卷目录/分卷后缀 | 通过 | `Rule-v1.ts`、`Rule-v2.ts` 均在规则目录 |
| 直播沿用命名规则 | 通过 | 两卷均为 `Rule-vN.ts`，不再使用页面标题建议名 |
| 直播任务记录回归 | 通过 | `GET_ALL_UNIFIED_TASKS` 中任务 `filenameStem="Rule"`、目录为规则目录 |

D-1 修复由 v2 完成：直播入口通过 `filenameStemPayload(...)` 传“是否手改”标记，未手改时规则接管文件名。新增的 `naming-live-task` 直接校验任务记录，避免只靠落盘文件名间接判断。

并发回归：premium 档 `vodConcurrency=3` 生效；1/2/3 夹紧与旧设置缺省在 QA-1 单测覆盖，本轮未发现新增并发回归。

证据：

- [qa3-v3.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa3-v3.log)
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

- `npm run verify`：**全绿**。`typecheck` 通过；64 个测试文件，1189 通过、16 跳过、0 失败；构建成功；`check-dist-manifest` 通过。
- 版本：`manifest.json`、`package.json`、`dist/manifest.json` 均为 `0.6.0`。
- 权限：源码、`dist`、基线 `dist` 三者完全一致：

```text
permissions: activeTab, downloads, tabs, offscreen, storage, webNavigation, declarativeNetRequest
host_permissions: http://*/*, https://*/*
optional_permissions: webRequest
```

- `manifest.json` 与 HEAD 字节一致：SHA-256 `be833d0ed9ecbf6a8354955c3e7573a36e9922f4591b4ec8b42bb610c88f8969`。
- 既有 `e2e/` 文件按 E-1 例外只改了 4 个文件的定位/语言/夹具时序（`lib.mjs`、`v025c.mjs`、`v033-direct.mjs`、`v034-worker-restart.mjs`），逐条见下表；既有断言的期望行为未改。本轮另新增 `e2e/v070-*.mjs`。

### E-1 测试资产修复登记表

E-1 例外仅用于修复 `e2e/` 的失效定位、语言选择与夹具时序；未提档、未调大并发、未改产品、未改权限、未改既有断言的期望行为。

| # | 文件:行 | 类型 | 原值 → 新值 | 修复前失败证据 |
| --- | --- | --- | --- | --- |
| E1-1 | [lib.mjs:257-262](file:///workspace/VideoDownloader-yxnpdsa0/e2e/lib.mjs#L257-L262) | 失效定位器 | `querySelector(".refresh-btn")` → `querySelectorAll(".refresh-btn")` 取最后一个（刷新按钮）；头部语言/扫描/刷新共用该类 | `v025c` 1/4、`v033` 0/1；刷新误点语言按钮，`uiLang` 从 `zh` 变 `en` |
| E1-2 | [lib.mjs:237-246](file:///workspace/VideoDownloader-yxnpdsa0/e2e/lib.mjs#L237-L246)、[v025c:254](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v025c.mjs#L254)、[v033:128](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v033-direct.mjs#L128) | 语言选择器 | 依赖宿主语言 → 在打开 Popup 前写 `chrome.storage.local.uiLang="zh"`，固定中文 UI | 旧日志卡片为 `Master playlist` / `Segments downloaded`，中文等待超时 |
| E1-3 | [v025c:249-252](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v025c.mjs#L249-L252) | 失效夹具 | 夹具页 title 实际为 `HLS 网络检测测试` → 用例内固定 `document.title="podcast"`，保留原断言 `podcast.ts` / `podcast.audio.m4a` | 旧 C2 实际导出 `VideoDownloader/HLS 网络检测测试.ts`，期望 `podcast.ts` |
| E1-4 | [v033:144](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v033-direct.mjs#L144)、[v033:254](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v033-direct.mjs#L254)、[v033:271](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v033-direct.mjs#L271) | 折叠输入时序 | 直接等待文件名输入框 → 先点击 `.video-edit-filename` 进入编辑态，再等待/填写 | `v033-direct.mjs:143` 等待 textbox 可见超时；输入框 `hidden={!editingFilename}` |
| E1-5 | [v033:198](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v033-direct.mjs#L198) | 弹窗重开时序 | 重开 Popup 后直接等任务行 → 先 `refreshFrom(popup, testPage)` 再等任务行 | D3 等待 `.direct-download[data-task-status="completed"]` 超时；新 Popup 成为活动页 |
| E1-6 | [v034:161-204](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v034-worker-restart.mjs#L161-L204) | free 单槽夹具 | 同时启动 HLS+DASH 并等待两者分片 → 启动 HLS 占唯一 free 槽，DASH/第三任务按序排队；新增 W0 断言未写入 `licenseState` | 旧 `dash partial IDB: timeout`；DASH 一直 `queued`、`total=0` |
| E1-7 | [v034:263-290](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v034-worker-restart.mjs#L263-L290) | 按序释放 | 取消 DASH 让第三任务晋升 → 取消 HLS 释放唯一槽位，DASH 获得槽位并取片，再取消 DASH 让第三任务晋升（W10/W10b/W10c） | 旧用例假设 2 个点播槽；free 上限为 1，DASH 无法派发 |
| E1-8 | [v070-naming-folder.mjs:442-461](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-naming-folder.mjs#L442-L461) | 新增回归 | 无直播任务记录校验 → `GET_ALL_UNIFIED_TASKS` 断言直播 `filenameStem="Rule"`、目录为规则目录 | D-1 修复前仅落盘名为 `QA Live Stream-vN.ts` |

边界核对：

- **B-3**：未写许可证、未提档；`v034` 全程无 `licenseState`，W0 显式断言；HLS/DASH 仍各 8 个分片、排队任务 1 个，夹具路由未缩短。
- **B-2**：只让用例点击铅笔进入编辑态；产品 `hidden={!editingFilename}` 未改。
- **B-1**：`v025c` 的 C0～C3 断言未删改；仅固定 UI 语言、修正刷新定位、把夹具标题恢复为原期望 `podcast`；未加 skip/only，未延长等待。

### E-1 修复后结果

| 脚本 | 修复前 | 修复后 | 证据 |
| --- | --- | --- | --- |
| `v025c` | 1/4 | **4/4** | [qa5-v3-v025c.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v3-v025c.log) |
| `v033-direct` | 0/1 | **12/12** | [qa5-v3-v033.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v3-v033.log) |
| `v034-worker-restart` | 3/4 | **18/18** | [qa5-v3-v034.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v3-v034.log) |
| `v070-naming-folder` | 10/11 | **12/12** | [qa3-v3.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa3-v3.log) |
| `npm run verify` | — | **64 文件 / 1189 通过 / 16 跳过 / 0 失败** | [qa5-v3-verify.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v3-verify.log) |

### 红线结论

- “既有 E2E 不退化”：**通过**。`v025c`、`v033-direct`、`v034-worker-restart` 在修复测试资产后全部通过；产品代码未因 E-1 改动。
- “`v025c.mjs` 的 `podcast.audio.m4a` 断言原样通过”：**通过**。断言未修改，夹具标题恢复为 `podcast`，实际导出 `VideoDownloader/podcast.ts` / `podcast.audio.m4a`。
- 发布门禁：**通过**。E-1 修复均在 `e2e/` 边界内，B-3 未提档/未调大并发，B-2 未改产品，B-1 未删校验或放宽等待。

证据：

- [qa5-verify.log](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-verify.log)
- [v025c 最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-final.log) / [v025c 基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-baseline.log)
- [v033 最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-final.log) / [v033 基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-baseline.log)
- [v034 最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-final.log) / [v034 基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-baseline.log)
- Node 24：`verify` [日志](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-verify-node24.log)；`v025c` [基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-node24-baseline.log) / [最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v025c-node24-final.log)；`v033` [基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-node24-baseline.log) / [最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v033-node24-final.log)；`v034` [基线](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-node24-baseline.log) / [最终](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1/qa5-v034-node24-final.log)

## QA-6 文档、文案与发布门禁

**结论：通过（阶段 1 文档门禁）；商店上架材料单列为发布前已知事项。**

| 检查 | 结论 | 证据 |
| --- | --- | --- |
| README 与当前版本对齐 | 通过 | [README.md#L7](file:///workspace/VideoDownloader-yxnpdsa0/README.md#L7) 已为 `0.6.0`，并链到本报告 |
| CHANGELOG 与当前版本对齐 | 通过 | [CHANGELOG.md](file:///workspace/VideoDownloader-yxnpdsa0/CHANGELOG.md) 顶部新增 `[0.6.0] - 2026-12-14`，含新增/修复/验收与限制 |
| 阶段 1 功能说明 | 通过 | README 新增 `### V0.6.0：命名、批量与仅音频`，覆盖命名规则、按档位并发、跨标签页批量、仅音频（原格式）、导出对账 |
| “仅音频（原格式）”口径 | 通过 | 中文 UI 统一 `仅音频（原格式）`，英文 `Audio only (original format)`；导出后缀为 `.m4a` 或 `.audio.ts` |
| 无 MP3 后缀承诺 | 通过 | `README.md`/`CHANGELOG.md`/`docs/`/`src/`/`public/` 检索 MP3 后缀为 0 处；CHANGELOG 明确“不承诺 MP3 输出” |
| 文档数字与实测一致 | 通过 | README/CHANGELOG 的 `64 个测试文件、1189 通过、16 跳过`与 16/16、29/29、12/12、4/4、12/12、18/18 均取自本轮实测 |
| 商店上架材料/隐私政策 | 发布前已知 | 工作区仍未包含 Chrome/Edge/Firefox 商店文案、权限说明与隐私政策；不阻塞阶段 1 代码门禁，正式提交前需补齐并取得用户确认 |

README/CHANGELOG 只按 [phase1-release-notes-draft.md](file:///workspace/VideoDownloader-yxnpdsa0/docs/phase1-release-notes-draft.md) 对齐，未改动功能行为与权限清单。

## 失败与阻塞清单

| 编号 | 级别 | 问题 | 当前状态 | 结论 |
| --- | --- | --- | --- | --- |
| D-1 | 功能缺陷 | 直播录制未沿用命名规则模板（原 `QA Live Stream-vN.ts`，期望 `Rule-vN.ts`） | **已修复**（v2） | 直播入口传“是否手改”标记；QA-3 落盘 `Rule-v1.ts`/`Rule-v2.ts`，并新增 `naming-live-task` 校验任务记录 |
| D-2 | 文档门禁 | README/CHANGELOG 仍为 0.5.0，缺阶段 1 说明 | **已修复** | 已对齐 0.6.0，见 QA-6 |
| B-1 | 测试资产 | `v025c` 1/4：中文文案等待 + 刷新误点语言按钮 + `podcast` 期望与夹具标题不一致 | **已修复（E-1）** | 4/4；断言未改，只修定位/语言选择并固定夹具标题 |
| B-2 | 测试资产 | `v033-direct` 0/1：文件名输入框折叠 + 中文可访问名 + 重开弹窗未刷新 | **已修复（E-1）** | 12/12；只让用例先进入编辑态，产品未改 |
| B-3 | 测试夹具 | `v034-worker-restart` 3/4：free 档仅 1 个点播槽，脚本假设 2 个 | **已修复（E-1）** | 18/18；保持 free 档、显式断言无许可证、单槽按序执行，未提档/未调并发，分片数未缩水 |
| B-4 | 环境差异 | 首轮 Node 22.23.4 | **已解决** | Node 24.14.0 下 `verify` 全绿、三脚本结果与基线一致 |
| B-5 | 发布前已知 | 商店上架材料与隐私政策未准备 | **待发布前补齐** | 不阻塞阶段 1 代码门禁；正式提交前需产品/QA 共同确认 |

### 发布门禁结论

| 类别 | 项目 | 结论 |
| --- | --- | --- |
| 产品质量 | QA-1～QA-6 | 全部通过 |
| 红线 | manifest 权限/版本、无转码、不绕 DRM、既有断言期望未改 | 通过 |
| 既有 E2E | `v025c` 4/4、`v033-direct` 12/12、`v034-worker-restart` 18/18 | 通过（E-1 边界内修复） |
| 新增 E2E | 跨标签页 16/16、命名 12/12、仅音频 29/29 | 通过 |
| 全量门禁 | `npm run verify` 64 文件 / 1189 通过 / 16 跳过 / 0 失败 | 通过 |
| 发布前已知 | 商店材料与隐私政策 | 不阻塞阶段 1；正式提交前补齐 |

**阶段 1 发布门禁：通过。** 阻塞项 D-1、D-2、B-1～B-3 均已关闭；仅商店上架材料作为发布前已知事项记录。

## 复现与产物

```bash
# 基座：干净克隆 c1adc4b 后依次应用
git apply /trae/shared/agv2_6ab8c7aeadae10251b803e34927bd91b1321632d/phase1-patches/phase1-final-v2-cumulative.patch
git apply /trae/shared/agv2_6ab8c7aeadae10251b803e34927bd91b1321632d/phase1-patches/qa-phase1-v2.patch
git add -A

# 验证（团队基线 Node 24.14.0 / npm 11.9.0）
export PATH=/tmp/node-v24.14.0-linux-x64/bin:$PATH
npm ci
npm run verify

# 既有 E2E（E-1 修复后）
node e2e/v025c.mjs
node e2e/v033-direct.mjs
node e2e/v034-worker-restart.mjs

# QA-2
node e2e/v070-cross-tab-bulk.mjs

# QA-3
node e2e/v070-naming-folder.mjs --browser chrome

# QA-4
node e2e/v070-audio-only.mjs --browser chrome
```

既有 E2E 使用本机 Playwright shim 指向系统 Chrome（CDP `Extensions.loadUnpacked`）；仓库默认的 Playwright Chromium 未安装不影响本轮结论。

新增与修改的文件：

- 新增单测：[qaPhase1Settings.test.ts](file:///workspace/VideoDownloader-yxnpdsa0/src/services/qaPhase1Settings.test.ts)
- 新增 E2E：[v070-cross-tab-bulk.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-cross-tab-bulk.mjs)、[v070-naming-folder.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-naming-folder.mjs)、[v070-audio-only.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v070-audio-only.mjs)
- E-1 修改：[lib.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/lib.mjs)、[v025c.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v025c.mjs)、[v033-direct.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v033-direct.mjs)、[v034-worker-restart.mjs](file:///workspace/VideoDownloader-yxnpdsa0/e2e/v034-worker-restart.mjs)，逐条见登记表
- 文档：[README.md](file:///workspace/VideoDownloader-yxnpdsa0/README.md)、[CHANGELOG.md](file:///workspace/VideoDownloader-yxnpdsa0/CHANGELOG.md)、[phase1-release-notes-draft.md](file:///workspace/VideoDownloader-yxnpdsa0/docs/phase1-release-notes-draft.md)

补丁（均在 `/trae/shared/agv2_6ab8c7aeadae10251b803e34927bd91b1321632d/phase1-patches/`）：

- `phase1-final-v3-cumulative.patch`：相对 `c1adc4b`，含 v2 + QA 测试 + E-1 修复 + 文档；
- `qa-phase1-v2.patch`：相对 v2 基线的增量（E-1 + QA-3 新回归 + 文档）。

本轮未执行 commit/push，改动仅 `git add -A` 暂存；基线对比仍以 `c1adc4b` 为准。

所有真实浏览器截图、控制台日志与证据 JSON 位于
[e2e/artifacts/qa-phase1](computer:///workspace/VideoDownloader-yxnpdsa0/e2e/artifacts/qa-phase1)。
