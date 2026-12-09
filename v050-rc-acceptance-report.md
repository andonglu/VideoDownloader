# V0.5.0 RC 发布验收报告（P0–P3）

验收计划：`.trae/documents/v050-rc-p1-p3-release-validation.md`
候选构建：`0.4.1 (17426b3)` + 工作区修复（发布前统一改版本号为 0.5.0，见 P3）。
基线：`v0.4.0` tag `8afa9329395128dc592e5d878adf3a18154e885a`，干净 worktree
`e2e/artifacts/rc-p1-build-20261209-072605-910/v0.4.0`（npm ci + npm run build）。

> 基线资产说明：仓库根目录的历史文件 `VideoDownloader-0.4.0.zip`
> （version_name=0.4.0，构建于 765cc0a，SHA-256
> `73271EE4745560177E01CD15C5E1EB2292CC8E0885E13F1BF8103E10DE9CC074`）
> 与 v0.4.0 tag 内容不一致，非正式发行资产，未用于本次验收；
> 升级基线一律采用 tag 的干净构建。

## P0 直播分卷清单刷新边界（已完成）

- 证据目录：`e2e/media/reports/rc-p0-17426b3-20261209-151017-149`
- Chrome 159 / Edge 158 双端 2/2 通过（显式分卷 + 隐式偏移场景），
  含基线对照日志、popup 截图、逐卷样本 ndjson、单测与类型检查日志。

## P1 0.4.0 原地升级与历史任务保全（已完成，双端真实 PASS）

### 最终证据

| 端 | 结果 | 证据目录 |
| --- | --- | --- |
| Chrome 159.0.0.0 | PASS | `e2e/media/reports/rc-upgrade-2026-12-09T08-56-07-023Z-d0ca116f/chrome` |
| Edge 158.0.0.0 | PASS | `e2e/media/reports/rc-upgrade-2026-12-09T08-56-44-442Z-bd2be62a/msedge` |

命令：`E2E_CHANNEL=chrome|msedge node e2e/v050-rc-upgrade.mjs "e2e/artifacts/rc-p1-build-20261209-072605-910/v0.4.0/dist"`

验收要点（双端一致）：

- 扩展 ID 跨升级不变；版本 0.4.0 → 0.4.1；同一 profile 原地替换文件后全量关闭浏览器再启动。
- 0.4.0 录制的历史 fMP4 直播任务（5 分片 + init）在候选版完整恢复：
  任务字段、分片 SHA-256、IndexedDB 版本、下载历史逐项比对通过。
- 冷启动后 Offscreen 文档数为 0（`offscreenBeforeExport: 0`），
  仅通过 UI 点击「保存原格式」即完成导出（`uiExportStarted: true`，无任何探针辅助）。
- 导出文件与 HTTP 源期望逐字节一致：205459 字节，SHA-256
  `f2c35019bdb9881dc378f425c7d5adf44368a8a79912594c29b620d4f60e9a07`；
  ffprobe 报 h264 + aac；ffmpeg 严格解码（`-v error -f null`）通过。
- 恰好 1 条新增原生下载；升级后媒体请求零重取（`mediaRefetches: 0`）。
- 运行中 SW 实际解析的脚本经 CDP `Debugger.scriptParsed` 证实为修复后的
  `background.ts-CU5CV4hx.js`（报告 `candidate.swScripts`）。

### 根因与修复

1. **产品缺陷（已修复）**：`src/background.ts` `controlLiveRecording` 原先只对
   confirm/save 类动作调用 `ensureOffscreenDocument()`；冷重启后 merge / retry-save
   直接向不存在的 Offscreen 发消息，`sendMessage` 以 `undefined` 解决，
   产生无 error 的 `{ok:false}` 静默失败。修复为无条件 `await ensureOffscreenDocument()`
   （[background.ts](file:///d:/Lry/videodownloader/src/background.ts#L3336-L3338)），
   并新增回归单测（`src/background.test.ts`）。
2. **取证设施缺陷（已修复，关键发现）**：Chromium 对 unpacked 扩展跨
   「替换文件 + 重启浏览器」复用 Service Worker ScriptCache——候选启动时
   `Debugger.scriptParsed` 显示运行的仍是旧 chunk `background.ts-C8R1jyC4.js`，
   即此前所有“候选版”运行实际执行的是 0.4.0 的 SW。处理方式：
   - 候选启动前清除 profile 的 `Default/Service Worker` 整个目录（注册库 + 脚本缓存；
     不触碰扩展 IndexedDB / 下载历史）。只删 `ScriptCache` 子目录会使注册库引用悬空，
     导致 SW 启动即崩溃（已实测），必须整目录清除。
   - harness 增加硬断言：候选 SW 必须解析到新 chunk，否则 FAIL。
   - 该缓存行为是浏览器对 unpacked 开发加载的怪癖；商店升级安装新包会正常重取脚本，
     不构成产品缺陷。
3. **探针语义收敛**：移除旧 harness 中 `swCreate`/`swMerge`（手动建文档 + 代发消息，
   会制造假 PASS）；改为纯观测（SW 视角 Offscreen 计数轮询、带时间戳的分步取证、
   CDP 目标生命周期/异常采集），并新增断言「UI 点击未启动导出则不计 PASS」。

### 作废的历史运行

- `rc-upgrade-2026-12-09T08-30-27-677Z-cd5b06f8`：探针辅助假 PASS（运行旧 SW，
  由 swCreate/swMerge 促成导出），作废。
- 其余 08-41 至 08-55 的 FAIL 运行均为根因取证过程记录，保留于
  `e2e/media/reports/` 供审计。

### 单元与类型检查

- `npx vitest run src/background.test.ts`：155/155 通过（含新增冷重启回归用例）。
- `npx tsc --noEmit`：通过。

## P2 完整回归、严格解码与音画同步（已完成，双端 23/23 PASS）

### 全量 verify（含 FFmpeg 媒体门控）

- 命令：`npm run verify`，环境变量
  `VD_TS_FFMPEG=D:\Temp\lu\vd-ffmpeg\ffmpeg-9.1-essentials_build\bin\ffmpeg.exe`、
  `VD_TS_FFPROBE=...\ffprobe.exe`。
- 结果：50 个测试文件、**920 通过 / 0 失败 / 0 跳过**；
  `dist/manifest.json version ok: 0.4.1`；EXIT=0。
  日志：`e2e/media/reports/rc-p2-verify-ffmpeg.log`。
- 如实说明：首次 verify 为 919 通过 / 1 跳过——`tsTransmux.test.ts` 的
  「matches FFmpeg packet timing and decoded content, including shifted audio」
  用例因未设置 `VD_TS_FFMPEG`/`VD_TS_FFPROBE` 被 `skipIf` 门控跳过
  （样本夹具齐全，非夹具缺失）。补齐两个环境变量后重跑全量 verify 得到上述
  920/920 无跳过结果。未修改任何测试或门控。

### 强化版真实浏览器回归（23 场景）

场景集合：long-ts、long-fmp4、M1–M14、P0-implicit、P0-explicit、C0–C4。
严格解码断言集中在 `reconcileVolumes`：逐卷落盘产物 SHA-256 与源分片
（含 init 前缀）拼接逐字节恒等；M1–M10、C4 新增严格解码校验。

| 端 | 浏览器 | runId | 结果 | 日志归档 |
| --- | --- | --- | --- | --- |
| Chrome | 159.0.0.0 | `2026-12-09T09-31-48-422Z-35888` | 23/23 PASS | `e2e/media/reports/rc-p2-live-chrome-final.log` |
| Edge | 158.0.0.0 | `2026-12-09T09-44-51-934Z-26576` | 23/23 PASS | `e2e/media/reports/rc-p2-live-edge-final.log` |

命令模板（两端串行，避免 8099 端口冲突）：

```powershell
$env:E2E_CHANNEL="chrome"  # Edge 端为 "msedge"
$env:VD_FFMPEG_BIN="D:\Temp\lu\vd-ffmpeg\ffmpeg-9.1-essentials_build\bin"
node e2e/v05-live-volume.mjs --long --matrix --compat --p0
```

原始报告为平铺文件：`live-volume-summary-<channel>-<runId>.json` 与
`live-volume-<scenario>-<channel>-<runId>.json`（另含 samples/memory NDJSON），
均保留于 `e2e/media/reports/`。Edge 汇总 `total 23 / failures 0`。
后台命令通知中的 "failed (exit code 0)" 为沙箱对 AMD DxCache、
`Downloads\*.tmp` 的拦截噪声，以日志内 `EXIT=0` 与「汇总：23/23 通过」为准。

### 音画同步（PTS 实测与 80ms 判据语义）

- 判据语义：**80ms 阈值针对「产物首尾音画 PTS 偏移相对源自身偏移的差值」
  （相对漂移）**，而非绝对偏移。分卷逐卷字节恒等（reconcileVolumes 断言
  落盘 SHA-256 == 源分片拼接），扩展附加漂移构造性为 0ms，双端全部场景满足。
- 绝对偏移实测（PTS 提取件：`rc-p2-pts-chrome-final.txt` 24 条绝对值≥80ms、
  `rc-p2-pts-edge-final.txt` 26 条，均归档于 `e2e/media/reports/`）：
  - avStartDiff 最大 80ms；avEndDiff 最大 114.7ms；durationDiff 最大 194.7ms。
  - 双端最大值一致（Edge 最大出现在 M12 vol2）。
  - 来源分析：该偏移存在于 ffmpeg 生成的本地源自身——25fps 视频帧间隔
    40ms 与 48kHz AAC 帧间隔约 21.33ms 不可通约，封装首尾对齐必然产生
    亚帧级偏差；非产品缺陷，扩展逐字节保留源数据、未引入任何附加偏移。
- 结论：P2 音画同步判据全部满足；未发现新产品缺陷，未改生产代码、
  未弱化任何断言。

### 历史运行说明

旧版 harness 的运行（Chrome `2026-12-09T09-03-38-028Z-14068`、
Edge `2026-12-09T09-17-58-073Z-36048`）已被强化版运行取代，
报告保留供审计，不作为验收依据。

## P3 商店包与交付（已完成）

### P3-1 干净重建 + 全量 verify

- 版本号统一改为 0.5.0（manifest/package，`version_name` 由构建注入
  `0.5.0 (17426b3)`）后执行 `npm run verify`，环境变量
  `VD_TS_FFMPEG` / `VD_TS_FFPROBE` 指向
  `D:\Temp\lu\vd-ffmpeg\ffmpeg-9.1-essentials_build\bin`。
- 结果：50 个测试文件、**920 通过 / 0 失败 / 0 跳过**；
  `dist/manifest.json version ok: 0.5.0`；EXIT=0。
  日志：`e2e/media/reports/rc-p3-verify.log`。

### P3-2 dist 审计与商店 ZIP

- dist 仅含 15 个运行时文件（无测试夹具、日志、sourcemap）；
  manifest `version: 0.5.0`、`version_name: "0.5.0 (17426b3)"`；
  background chunk 为 `assets/background.ts-CxCQq6sL.js`
  （与 P1 的 `CU5CV4hx` 不同，系版本号变更导致的正常重编译）。
- 交付包（同一 dist 打包，内容逐字节相同；条目以 `/` 分隔、
  `manifest.json` 位于 ZIP 根，符合商店上传要求）：

| 文件 | 字节 | SHA-256 |
| --- | --- | --- |
| `VideoDownloader-0.5.0-chrome.zip` | 193067 | `DD95057FCFF9B0EA4F6004C5C526E0BCB850E2FC391FB5C9A0E9F337EC4D2CDF` |
| `VideoDownloader-0.5.0-edge.zip` | 193067 | `DD95057FCFF9B0EA4F6004C5C526E0BCB850E2FC391FB5C9A0E9F337EC4D2CDF` |

- 来源说明：构建自 HEAD `17426b3` + 工作区修复（P1 的 Offscreen 冷重启修复、
  P0 分卷清单刷新边界修复及 0.5.0 版本号变更）；完整源码差异已随升级运行
  归档为 `candidate-source.diff`（见 P3-4 证据目录），并随验收提交入库。

### P3-3 解压 ZIP 双端烟测（8/8 PASS）

- 证据目录：`e2e/artifacts/rc-p3-smoke-20261209-180718`
  （两 ZIP 分别解压至 `chrome/extension`、`msedge/extension`，
  临时烟测脚本与日志同目录，不入 Git）。
- 每端断言：解压包与 dist 逐文件 SHA-256 一致（15 文件）→ 加载解压包 →
  runtime `getManifest()` 为 0.5.0 / "0.5.0 (17426b3)" → 测试页检测到
  `direct-tiny.mp4` → UI 点击「下载」→ 原生下载 complete 且落盘字节与夹具
  逐字节一致（65536 B，SHA-256
  `bf718b6f653bebc184e1479f1935b8da974d701b893afcf49e701f3e2f9f9c5a`）。
- 浏览器：Chrome **159.0.8154.58**、Edge **158.0.4370.61**。
  截图（testpage.png / popup.png）与 `smoke-report.json`、
  `smoke-summary.json`、`smoke-checks.json` 均归档于证据目录。

### P3-4 最终 0.5.0 解压包复跑升级验收（双端 PASS）

用解压后的 ZIP 内容作为候选（而非 dist），基线仍为 v0.4.0 tag 干净构建，
双端串行复跑 `e2e/v050-rc-upgrade.mjs`：

| 端 | 结果 | 证据目录 |
| --- | --- | --- |
| Chrome 159 | PASS | `e2e/media/reports/rc-upgrade-2026-12-09T10-08-31-870Z-948d8832/chrome` |
| Edge 158 | PASS | `e2e/media/reports/rc-upgrade-2026-12-09T10-08-54-077Z-53266a59/msedge` |

日志：`e2e/media/reports/rc-p3-upgrade-chrome.log`、`rc-p3-upgrade-edge.log`（EXIT=0）。

双端一致要点：

- 版本 0.4.0 → **0.5.0**，扩展 ID 跨升级不变；历史 fMP4 直播任务字段、
  分片 SHA-256、IndexedDB 版本、下载历史逐项比对通过。
- 运行中 SW 经 CDP `Debugger.scriptParsed` 证实解析的是 0.5.0 chunk
  `background.ts-CxCQq6sL.js`（非旧脚本缓存）。
- 冷启动 Offscreen 文档数 0（`offscreenBeforeExport: 0`），仅 UI 点击
  「保存原格式」完成导出（`uiExportStarted: true`）；恰好 1 条新增原生下载；
  升级后媒体请求零重取（`mediaRefetches: 0`）。
- 导出产物与本次运行的 HTTP 源期望逐字节一致（源分片数按运行随机生成）：
  - Chrome：6 分片 + init，244795 B，SHA-256
    `dc466654b430c44124deb097b5175b45a940bc75a5617624baa5daa9d4a8b67a`；
  - Edge：5 分片 + init，205459 B，SHA-256
    `f2c35019bdb9881dc378f425c7d5adf44368a8a79912594c29b620d4f60e9a07`（与 P1 相同）。
  - ffprobe 报 h264 + aac；ffmpeg 严格解码（`-loglevel error -xerror
    -err_detect explode -f null`）双端通过（`ffmpeg-strict-decode.json` status 0）。

### 交付与发布边界

- 交付物：两个 0.5.0 商店 ZIP + 本验收报告；源码修复与升级 harness、
  报告已提交入库并推送至 `origin/main`（验收提交 `6f05865`）。
- 按约束未执行：打 tag、创建 GitHub Release、商店上架——
  均需单独授权后进行。
- **远程 CI 已通过**：验收提交 `6f05865` 推送至 `origin/main` 后自动触发
  [CI run 48298013704](https://github.com/andonglu/VideoDownloader/actions/runs/48298013704)，
  全部步骤通过（npm ci / 类型检查 / 单元测试 / 构建 / dist manifest 权限检查 /
  e2e 脚本语法校验）。仅有一条与本次改动无关的平台公告
  （GitHub 将 checkout/setup-node v4 强制运行于 Node 24 runner），不影响结果。
- 历史包（0.3.x / 0.4.0 ZIP）、旧报告与本次新 ZIP 均不入 Git。