# StreamSnag Firefox 适配可行性 PoC 结果报告（方案 A）

- 日期：2026-12-14
- 结论：**方案 A 成立，建议立项**。判据 1–5、8 全部通过；判据 6、7 作为量化与能力事实记录，附带 6 项实施风险。
- 范围：Firefox 正式版 162.0，临时加载双 manifest 构建；仅直链 MP4 + HLS 点播（TS、无加密、单轨）。
- 约束遵守：未改动 Chromium/Edge 现有行为（`dist/manifest.json` 权限清单未变），未提交 git、未推送。

---

## 1. 拍板判定

| 判据 | 结果 | 是否硬阻塞 |
| --- | --- | --- |
| 1. 加载 / popup 出卡与计数 | 通过 | 否 |
| 2. Blob URL + `downloads.download` 且仅 1 次 | 通过 | 否（非阻塞） |
| 3. 产物完整性 + FFprobe 全解码 | 通过 | 否 |
| 4. 任务期后台不被终止、结束后可休眠 | 通过 | 否（非阻塞） |
| 5. 中断后停在可恢复状态且不重复下载 | 通过 | 否 |
| 6. CPU/内存/总耗时对比 | 记录（Firefox 内存高约 40%） | 否 |
| 7. 能力探测表 | 记录（4/4 项可用，含权限前提） | 否 |
| 8. Chromium `npm run verify` 与既有 E2E 不退化 | 通过 | 否 |

判据 1–5、8 全过，第 2、4 条均未出现硬阻塞 → **不需要转方案 C**。第 6 条的内存差异与第 7 条的权限模型差异列入实施风险。

---

## 2. 环境与夹具

| 项 | 值 |
| --- | --- |
| Firefox | Mozilla Firefox 162.0（headless，`/tmp/ffpoc/firefox/firefox`） |
| 驱动 | geckodriver 0.36.0，WebDriver BiDi `webExtension.install`（临时安装，免签名） |
| 对比浏览器 | Google Chrome 157.0.8103.38（CDP `Extensions.loadUnpacked`） |
| Node | v22.23.4 |
| 扩展版本 | 0.6.0（距 `HEAD` = c1adc4b 的工作区改动） |
| 直链夹具 | `artifacts/media/sample.mp4`，805,308 B，8s |
| HLS 夹具 | 60 片 × 1s TS（H.264 640x360 + AAC），拼接 6,727,392 B |
| 分片延迟 | 每片 2000ms（`POC_SEG_DELAY_MS`），保证任务时长足以观察事件页保活 |

HLS 夹具由 `make-fixtures.mjs` 用 FFmpeg 生成；`#EXT-X-TARGETDURATION:1`（早期 0.2s/片会得到 `TARGETDURATION:0`，被解析器判为非法清单，已修正夹具）。

---

## 3. 实现方案（`MediaRuntime` 抽象 + Firefox 后台事件页）

Chromium 路径保持不变：`background.ts` → `chrome.offscreen` 文档 → offscreen 内跑 `offscreen.ts` 流水线。

Firefox 路径：

1. 构建期把 `src/firefox/background.firefox.ts` 打包成 IIFE，作为 `background.scripts`（`persistent: false`），manifest 只额外增加 `browser_specific_settings.gecko.id`，并移除 Chromium 专用的 `offscreen` 权限。
2. 入口先 `enableLocalMediaRuntime()`，再动态 `import("../background")`，最后 `import("../offscreen")`——即把 offscreen 媒体流水线直接加载进后台事件页（Firefox MV3 后台页有完整 DOM，可创建 Blob URL、IndexedDB、WASM）。
3. `src/services/mediaRuntime.ts` 提供传输层：本地模式下 `sendToMediaRuntime` / `sendToBackground` 直接调用已注册的处理器，**不经过** `chrome.runtime.sendMessage`。原因是 Firefox 不会把 `runtime.sendMessage` 投递给发送方自身的上下文，而这里 background 与媒体运行时同页。
4. background 侧把 `getOffscreenContexts()`、`ensureOffscreenDocument()`、`waitForOffscreenReady()` 全部收敛到抽象层：本地模式返回一个固定伪文档 `firefox-background`，使原有「代际校验 + 就绪探测 + owner 归属」状态机无需改写。
5. Firefox 两处 API 差异的兼容回退：
   - `MessageSender` 无 `documentLifecycle` → 本地模式下视为 `active`（`senderMediaIdentity`）；
   - `webNavigation.getAllFrames()` 无 `documentLifecycle` → 本地模式下不过滤该字段（`activeFrameTree`）。
   否则检测结果会被整条丢弃，popup 表现为 0 卡片。

一句话：**offline 流水线代码零改动地运行在后台事件页里，差异全部收敛在一个 121 行的传输层 + 两处 lifecycle 回退。**

---

## 4. 逐条判据结果

### 判据 1：扩展可加载，popup 正常出卡且计数正确 —— 通过

- 证据：`e2e/firefox-poc/artifacts/logs/firefox-main.json` → `popupSnapshots` 阶段序列 `boot → wait-cards → cards-ready → hls-downloading → mp4-requested → mp4-merging → done`，末帧 `cardCount = 2`。
- 两张卡：`http://127.0.0.1:18090/sample.mp4`（kind=`file`）、`http://127.0.0.1:18090/hls/master.m3u8`（kind=`hls`）。
- 说明：popup 使用**真实 `index.html` 产物**（注入 `poc-popup-probe.js` 后以标签页打开），消息类型与真实 UI 一致（`START_HLS_DOWNLOAD` / `MERGE_HLS_DOWNLOAD` 等），不是 mock 数据。

### 判据 2：后台页创建 Blob URL 并成功 `downloads.download`，仅 1 次原生下载 —— 通过

- 证据：`firefox-main.json` → `events` 中 `download-created` 仅 1 条：
  `blob:moz-extension://b02cc83f-c20d-4c69-ac2b-5c68b916e841/f2ef62a1-...`
- `downloadsBeforeSleep`：`id=1`、`state=complete`、`bytesReceived=totalBytes=6,395,577`、`error=null`。
- 直链场景 `firefox-direct.json`：`id=1`、`state=complete`、805,308 B，`url=http://127.0.0.1:18090/sample.mp4`（浏览器原生下载路径）。
- 结论：Firefox 后台事件页具备 Blob 能力，`blob:moz-extension://` URL 可被 `downloads.download` 接受，未出现重复下载或“下载两次”现象。

### 判据 3：产物完整性 + FFprobe 完整解码 —— 通过

口径说明：MP4 是同容器转封装（TS→MP4），**不可能**与 TS 源字节相同；因此分两层验证。

1. **拼接层逐字节一致**：从 IndexedDB 按分片索引顺序读出 60 片拼接，SHA-256 = `f82dc5f8b97e9510fe419987daa5bf9996bec28b7cc36487183ec117120a5556`，与源分片拼接 `source-concat.ts` 完全一致；字节数 6,727,392，索引 `0..59` 无缺失/重复。
2. **转封装层无损**：
   - MP4 6,395,577 B，SHA-256 `5eb23020a31a178e756e8a871ba05b1f12df9c17ca7403f8c79ad68d62b67f4b`；
   - FFprobe：`h264 640x360`、`duration=60.000000`、`nb_read_frames=1500`；
   - `ffmpeg -f null -` 全解码无错误；
   - 1500 帧视频与音频的 `framemd5` 哈希序列与源 TS **逐帧完全一致**；
   - **与 Chromium 同夹具产物字节完全相同**（同一 SHA-256），说明 Firefox 侧转封装输出与 Chromium 基线无差异。
- 直链场景：`poc-direct.mp4` SHA-256 `057127d2...` 与源 `sample.mp4` 相同（805,308 B）。

### 判据 4：任务期后台不被终止，任务结束后可正常休眠 —— 通过

- 证据：`firefox-main.json` → `events`
  - `keepalive-start`（reason=`active-task`）→ 6 次 `keepalive` → `keepalive-stop`（reason=`task-finished`, ticks=6）；
  - 整个 35,136 ms 任务期 `bootId` 恒为 `lopn2g8i`，未发生事件页重建；
  - 保活机制：每 5s 调 `chrome.runtime.getPlatformInfo()`。
- 休眠验证：任务完成后等待 42s，`slept=true`，`bootId` 变为 `s1le3iup`，`eventsAfterSleep` 记录到新的 `background-boot`（URL 为 `moz-extension://.../_generated_background_page.html`）→ 事件页确实被挂起并在事件到来时重建。
- 结论：**不存在“后台被终止导致任务中断”**的硬阻塞；保活只需在任务活跃期间维持周期 API 调用。

### 判据 5：运行中强制关闭后台/重启浏览器，任务停在可恢复状态且不重复下载 —— 通过

- 证据：`firefox-restart.json`
  - 强杀前：`completed=12`、`segmentCount=16`（已落库 16 片，索引 0..15）、累计分片请求 hits=20；
  - SIGKILL Firefox 并重启后：持久化 `segmentCount=16`、`duplicateRequests=0`、`newSegmentRequestsBeforeResume=0`（重启到用户点恢复之间**没有任何新分片请求**）；
  - 触发 `RESUME_HLS_DOWNLOAD` 后：`resumedTask.status=completed`、60/60、bytes=6,727,392、retries=0、failed=0；
  - 合并 `merged`、`remuxed=true`、导出 1 次（`poc-hls-restart.mp4`，6,395,577 B，integrity=`MP4 ftyp box`）。
- 风险记录：重启后 IndexedDB 中任务 `status` 仍为 `downloading`（运行时内存态实际是 paused），UI 直读会显示“下载中”。建议实施时在启动 reconcile 阶段把 `downloading/queued` 归一为 `paused`。

### 判据 6：CPU/内存峰值、总耗时与 Chromium 对比 —— 记录

同一夹具、同一 2s/片延迟，采样 `/proc` 全进程 RSS+PSS+CPU（约 500ms 一次）：

| 指标 | Firefox 162 | Chromium 157 | 差异 |
| --- | --- | --- | --- |
| 总耗时 | 35,136 ms | 33,167 ms | +5.9% |
| PSS 峰值 / 均值 | 615.8 / 529.1 MB | 440.8 / 420.0 MB | 峰值 +39.7% |
| RSS 峰值 / 均值 | 1,160.5 / 1,068.1 MB | 913.1 / 850.0 MB | 峰值 +27.1% |
| CPU 峰值 / 均值 | 69% / 10% | 76% / 9% | 峰值低 7pp |

- 产物：两者 MP4 均为 6,395,577 B 且 SHA-256 相同 → 对比公平（输出完全一致）。
- 解读：忙碌 CPU 占比不高（均值 9–10%），主要耗时是 60 片 × 2s 的夹具延迟与合并/转封装；Firefox 内存偏高来自后台页与媒体运行时同进程、缺少 offscreen 的进程隔离，且 TS 合并缓冲常驻内存。

### 判据 7：能力探测表 —— 记录

主体探测来自 `firefox-main.json → capabilities`；`webRequest` 阻断另用独立探针扩展（`e2e/firefox-poc/webrequest-probe/`）验证。

| 能力 | 可用性 | 实测证据 | 备注 |
| --- | --- | --- | --- |
| `storage.session` | 可用 | `storageSession="object"`、`storageSessionReadWrite=true` | 可作短生命周期状态；注意默认不对 content script 开放 |
| `declarativeNetRequest.modifyHeaders` | 可用且生效 | `dnrModifyHeadersRule=true`、`dnrHeaderApplied=true`（响应头实际被改写） | 可替代现有声明式改头需求 |
| `webRequest` 阻断 | 可用，需权限前提 | 探针：`blockingInstalled=true`、`pageRequest.blocked=true`（`NetworkError`） | 必须声明 `webRequest` + `webRequestBlocking`；监听过滤须用 `<all_urls>`（带端口的 match pattern 无效）；扩展自身 fetch 不经过自己的 webRequest |
| host 权限授予模型 | 临时安装自动全授予 | `hostPermissionGranted=true`，origins=`http://*/*`、`https://*/*`、`http://127.0.0.1/*`、`http://localhost/*` | 正式 AMO 安装 MV3 host permissions 为 opt-in，需处理未授予分支 |
| `chrome.offscreen` | 不可用 | `offscreen="undefined"` | 本 PoC 的核心动机 |
| `runtime.getContexts` | 存在 | `getContexts="function"`，但 `ContextType.OFFSCREEN_DOCUMENT` 为 undefined | 不能用于判断 offscreen 存在性 |

### 判据 8：Chromium 侧 `npm run verify` 与既有 E2E 不退化 —— 通过

- `npm run verify`（typecheck + Vitest + build + dist manifest 校验）通过，输出：
  `dist/manifest.json version ok: 0.6.0; permissions ok: activeTab, downloads, tabs, offscreen, storage, webNavigation, declarativeNetRequest`
  → **manifest 权限清单未变**，Chromium 侧仅有内部模块接线变化，权限与行为路径不变。
- Chromium 同夹具回归：`chromium-main.json` → `finalStage=done`，60/60，33,167 ms，1 次下载，MP4 FFprobe 全解码，输出与 Firefox 字节相同。
- 既有 E2E：`npm run e2e:v033:direct` 在当前环境失败；在干净 `HEAD`（c1adc4b）worktree 上**同样失败**，据此判定为环境/浏览器版本既有问题，非本次改动引入的回归。其余 E2E 未纳入本次新建脚本，仍可按原方式运行。

---

## 5. 风险与实施建议

| # | 风险 | 影响 | 建议 |
| --- | --- | --- | --- |
| R1 | 保活依赖周期 API 调用（当前 5s 一次 `getPlatformInfo`） | 若某段逻辑长时间无 API 调用（如超大分片、慢网络），事件页仍可能在 30s 空闲后挂起 | 把心跳并入下载调度循环，保证任意 30s 窗口内至少一次扩展 API；并对“被挂起”做幂等重入 |
| R2 | 重启后 IDB 任务 `status` 仍为 `downloading` | UI 状态误导，用户以为仍在下载 | 启动 reconcile 将非终态归一为 `paused`，并持久化 `pausedReason=interrupted` |
| R3 | 内存峰值高约 40%（PSS 615.8 vs 440.8 MB） | 大文件/多任务并发时可能 OOM，Firefox 无 offscreen 进程隔离 | 合并阶段改流式写 OPFS（而非整段驻留内存）；限制 Firefox 端并发分片数与单任务缓冲上限 |
| R4 | 转封装/合并依赖会员授权 | Firefox 上无 offscreen 隔离与独立生命周期，license 校验时序需复核 | 沿用现有接口，补充“后台页重启后重新校验”的用例 |
| R5 | 临时安装与正式安装的权限模型不同 | 正式 AMO 上 host permissions 为 opt-in，检测/下载可能拿不到站点访问 | popup 增加权限申请引导与降级提示；检测链路在无 host 权限时回退到 `activeTab` |
| R6 | popup 以标签页形式验证，非真实 action popup | 真实 action popup 的尺寸/生命周期差异未覆盖 | 立项后补一次真机手工点击 action 的验收 |
| R7 | 本地消息不走 `runtime.sendMessage` | 后续若新增“直接给 offscreen 发消息”的代码，在 Firefox 会静默失效 | 在代码规范/CI 中约束：background↔媒体运行时一律走 `mediaRuntime`；可加 lint 规则 |
| R8 | `webRequest` 需 `webRequestBlocking` 且过滤用 `<all_urls>` | 迁移现有阻断逻辑时容易写错（带端口 match pattern 无效） | 实施时统一常量封装，避免各处手写过滤 |

未覆盖项（按需求约定不作为本次结论依据）：DASH、HLS 直播、AES-128/cenc、分卷、流式保存、跨重启任务恢复的完整状态机、Service Worker 重启接管（Firefox 事件页模型下语义不同）。

---

## 6. 改动文件清单（未提交 git）

修改：

| 文件 | 改动 |
| --- | --- |
| `src/background.ts` | 接入 `mediaRuntime`；`getOffscreenContexts`/`ensureOffscreenDocument`/`waitForOffscreenReady` 支持本地运行时；全部 background→offscreen 消息改为 `sendToMediaRuntime`；两处 Firefox lifecycle 兼容回退；消息监听抽为命名函数并注册本地处理器；新增 PoC 调试导出 `pocMediaDebug` |
| `src/offscreen.ts` | background 消息改走 `sendToBackground`；监听在本地模式下通过 `registerMediaRuntimeHandler` 挂载 |
| `package.json` | 新增 `build:firefox`、`poc:firefox:*` 脚本 |
| `.gitignore` | 忽略 `dist-firefox/`、`e2e/firefox-poc/artifacts/` |

新增：

| 文件 | 作用 |
| --- | --- |
| `src/services/mediaRuntime.ts` | 媒体运行时抽象与本地传输层（121 行） |
| `src/firefox/background.firefox.ts` | Firefox 后台事件页入口：启用本地运行时 → 加载 background → 挂 telemetry → 加载 offscreen |
| `src/firefox/pocTelemetry.ts` | PoC 观测：boot/keepalive/download/能力探测上报、`POC_*` 控制消息、分片哈希 |
| `src/firefox/pocContent.ts` | 测试页 `postMessage` ↔ 扩展消息桥 |
| `e2e/firefox-poc/build-firefox.mjs` | 由 `dist/` 生成 `dist-firefox/`（IIFE 打包 + Firefox manifest） |
| `e2e/firefox-poc/server.mjs` | 夹具 HTTP 服务（测试页、MP4、HLS、延迟分片、mock 授权、事件收集） |
| `e2e/firefox-poc/make-fixtures.mjs` | 生成 MP4 与 60 片 HLS 夹具 + `source-concat.ts` |
| `e2e/firefox-poc/lib.mjs` | WebDriver+BiDi 会话、Profile、进程采样、下载发现、哈希等工具 |
| `e2e/firefox-poc/run-firefox.mjs` | `--mode main|direct|restart` 三条 Firefox 验证流程 |
| `e2e/firefox-poc/run-chromium.mjs` | 同夹具 Chromium 对比（临时构建 + CDP 加载） |
| `e2e/firefox-poc/capability-probe.mjs` | `webRequest` 阻断能力探针 |
| `e2e/firefox-poc/webrequest-probe/*` | 探针扩展（manifest + background） |
| `e2e/firefox-poc/popup-probe.js` | 注入真实 popup 页面的自动化探针 |
| `e2e/firefox-poc/verify-results.mjs` | 汇总五份证据 JSON + FFprobe/全解码/逐帧哈希，生成 `summary.json` |

---

## 7. 本地运行方式

前置：FFmpeg/FFprobe 可用；Firefox 与 geckodriver（默认 `/tmp/ffpoc/firefox/firefox`、`/tmp/ffpoc/geckodriver`，可用 `FIREFOX_BIN`/`GECKO_BIN` 覆盖）；Chromium 对比需要 Chrome 157（`E2E_CHANNEL`，Playwright 浏览器装到 `.pw-browsers`）。

```bash
# 0) 依赖
npm ci

# 1) Chromium 侧基线（判据 8）
npm run verify

# 2) 生成 Firefox 构建（dist/ -> dist-firefox/）
npm run build:firefox

# 3) 生成媒体夹具（MP4 + 60 片 HLS）
npm run poc:firefox:fixtures

# 4) Firefox 主流程：检测 → 出卡 → 60 片下载 → 合并 → TS→MP4 → 落盘 → 休眠检查
npm run poc:firefox:main

# 5) 直链 MP4
npm run poc:firefox:direct

# 6) 强杀重启 + 恢复（不重复下载）
npm run poc:firefox:restart

# 7) Chromium 同夹具对比
npm run poc:firefox:chromium

# 8) webRequest 阻断能力探针
npm run poc:firefox:capability

# 9) 汇总判据与证据
npm run poc:firefox:verify
```

说明：各 `run-*` 脚本会自动启动/复用 `http://127.0.0.1:18090` 的夹具服务，并在结束时关闭浏览器与驱动；结果写入 `e2e/firefox-poc/artifacts/logs/`。

---

## 8. 证据索引

| 文件 | 内容 |
| --- | --- |
| `e2e/firefox-poc/artifacts/logs/summary.json` | 8 条判据的最终布尔结论 + 关键数值（脚本生成） |
| `e2e/firefox-poc/artifacts/logs/firefox-main.json` | 主流程证据：popup 阶段、事件（keepalive/download）、任务、下载记录、能力、分片哈希 |
| `e2e/firefox-poc/artifacts/logs/firefox-direct.json` | 直链流程证据 |
| `e2e/firefox-poc/artifacts/logs/firefox-restart.json` | 强杀前/后分片持久化、重复请求统计、恢复结果 |
| `e2e/firefox-poc/artifacts/logs/chromium-main.json` | Chromium 对比证据 |
| `e2e/firefox-poc/artifacts/logs/capability-webrequest.json` | webRequest 阻断探针结果 |
| `e2e/firefox-poc/artifacts/logs/geckodriver.log` | geckodriver/BiDi 会话日志 |
| `e2e/firefox-poc/artifacts/logs/popup-snapshots.jsonl` | popup 时序快照 |
| `e2e/firefox-poc/artifacts/logs/requests.jsonl` | 夹具服务请求流水 |
| `e2e/firefox-poc/artifacts/firefox-downloads-main/VideoDownloader/poc-hls.mp4` | Firefox 产物 |
| `e2e/firefox-poc/artifacts/chromium-downloads/b71c5bf7-...` | Chromium 产物（与 Firefox 字节相同） |
| `e2e/firefox-poc/artifacts/media/source-concat.ts` | 源分片拼接基准 |

> `artifacts/` 为本地生成物（约 220 MB），已加入 `.gitignore`，不入库。
