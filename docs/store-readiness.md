# StreamSnag（VideoDownloader）三商店上架就绪资料

- 目标商店：Chrome Web Store、Microsoft Edge Add-ons、Firefox Add-ons（AMO）
- 仓库基线：`c1adc4b`，`manifest.json` / `package.json` / `package-lock.json` 均为 `0.6.0`
- 文档日期：2026-12-14
- 文档性质：发布准备与缺口盘点。**未登录任何商店后台，未提交任何商店操作，未修改业务代码，未创建 tag/Release。**
- 商店政策与规格以各商店官方文档为准；本文引用的官方页面均为 2026-12-14 抓取，政策可能变化。

## 事实标注约定

| 标注 | 含义 |
| --- | --- |
| `[仓库事实]` | 直接读取仓库源码、配置、构建产物或在本机执行命令得到的结果 |
| `[官方]` | 商店/浏览器官方文档明确写出的规则，附来源链接 |
| `[推断]` | 基于代码与官方文档的推理，尚未在目标商店或目标浏览器实测 |
| `[待核实]` | 官方文档未明确、本次无法确认，提交前必须向商店或工程确认 |

---

## 0. 结论摘要

**当前不具备直接提交条件。** Chrome / Edge 的工程侧最接近可提交状态，但账号、商店素材、隐私政策、0.6.0 发布验证仍缺失；Firefox 除素材外还存在后台模型与 `chrome.offscreen` 的代码级适配缺口。

| 维度 | Chrome Web Store | Edge Add-ons | Firefox AMO |
| --- | --- | --- | --- |
| 开发者账号 | 需注册并支付一次性费用 | 免费注册（Partner Center） | Mozilla 账号（官方文档未列注册费） |
| 账号现状 | `[待核实]` 仓库无账号信息 | `[待核实]` | `[待核实]` |
| 包体技术状态 | `[仓库事实]` 可直接构建 MV3 包 | 同 Chrome（可同一 ZIP） | `[推断]` 当前包无法在 Firefox 正常运行 |
| 商店素材 | 缺失截图、宣传图、隐私政策 | 缺失截图、徽标、隐私政策 | 缺失截图、隐私政策、源码包 |
| 结论 | 补齐素材后可进入提交流程 | 补齐素材后可进入提交流程 | 需先完成兼容改造与 Firefox 验证 |

**最关键的五个阻塞项**

1. Firefox 没有 `browser_specific_settings.gecko.id`；`chrome.offscreen` 与 `chrome.runtime.getContexts` 在 Firefox 不可用或未确认（`[推断]` / `[待核实]`，见 4.3、4.4）。
2. 没有可公开访问的隐私政策页面；官网 `/privacy` 目前返回首页内容（`[仓库事实]` 2026-12-14 抓取）。
3. 没有任何商店截图、宣传图、Edge 徽标，也没有提交用测试说明与会员测试密钥。
4. 会员购买入口仍是“链接即将开放”，商店审核员无法完整体验付费功能。
5. 0.6.0 只有本机 `npm run verify` 结果，没有 0.6.0 的双浏览器 e2e 报告、商店 ZIP、哈希记录与发布 tag。

---

## 1. 三个商店的账号、费用、流程与审核周期

### 1.1 对照表

| 项目 | Chrome Web Store | Microsoft Edge Add-ons | Firefox AMO |
| --- | --- | --- | --- |
| 注册入口 | Chrome Web Store Developer Dashboard | Partner Center（Microsoft Edge 计划） | addons.mozilla.org 开发者中心 |
| 账号前提 | Google 账号 + 开发者注册 | Microsoft 账号（MSA）作为 Primary Owner | Mozilla 账号 |
| 费用 | 一次性 5 美元 `[官方]` | 无注册费 `[官方]` | 官方提交/签名文档未提及注册费 `[待核实]` |
| 身份/主体 | 开发者邮箱；个人或组织 | Individual / Company；Company 需企业验证 | 开发者账号；无公司验证流程描述 |
| 提交物 | ZIP（`manifest.json` 在根） | ZIP（`manifest.json` 在根） | ZIP/XPI（最大 200 MB）`[官方]` |
| 主要表单 | 商品详情、隐私权规范、权限理由、远程代码声明、数据使用声明 | Properties、Privacy、Store listing、认证测试说明 | AMO 列表信息、隐私政策、数据收集声明、审核备注、源码包（如需） |
| 审核方式 | 自动化 + 人工 | 认证/人工 | 自动化校验 + 人工（抽查/必要时） |
| 审核周期 | 官方历史统计：多数 24 小时内，90% 以上 3 天内；2026-08 官方称已把审核时长优化回基准 `[官方]` | 认证最长 7 个工作日 `[官方]` | 自动校验后最多 24 小时完成签名/发布；被抽中人工审核会更久 `[官方]` |
| 更新 | 新版本号必须递增，重新走审核 | 同 Chrome 流程 | 上传新版本，版本号递增；已列出的扩展自动更新 |
| 私有/自分发 | 可设不公开/受限分发 | Public / Hidden | Listed 或 Unlisted（自分发仍需签名） |

### 1.2 各商店要点

**Chrome Web Store**

- `[官方]` 必须在 Chrome Web Store Developer Dashboard 注册为开发者并支付一次性注册费；新发布商默认 2 个扩展位，可申请提高。来源：[Register your developer account](https://developer.chrome.com/docs/webstore/register)、[Chrome Web Store updates: Faster reviews, new publication limits](https://developer.chrome.com/blog/cws-review-updates-2026)。
- `[官方]` 审核时间会波动；2021 年初的公开统计为“多数 24 小时内、90% 以上 3 天内”。新开发者、新商品详情、危险权限、重大代码变更会拉长审核。来源：[Chrome Web Store review process](https://developer.chrome.com/docs/webstore/review-process)。
- `[官方]` 广泛主机权限（`https://*/*` 等）和敏感执行权限（`tabs`、`downloads`）会显著增加审核工作量；禁止混淆代码。来源同上。
- `[官方]` `manifest.json` 的 `description` 不超过 132 个字符；ZIP 根目录必须直接放 `manifest.json`。来源：[Prepare your extension](https://developer.chrome.com/docs/webstore/prepare)。

**Microsoft Edge Add-ons**

- `[官方]` 提交扩展不收取注册费；需要 Microsoft 账号并注册 Microsoft Edge 计划。个人账号验证较快，公司账号验证可能从几天到几周。来源：[Register as a Microsoft Edge extension developer](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/create-dev-account)。
- `[官方]` 在 Partner Center 上传 ZIP 后依次填写 Availability、Properties、Privacy、Store listing、认证测试说明；认证最长 7 个工作日。来源：[Publish a Microsoft Edge extension](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension)。
- `[官方]` Privacy 页要求填写 Single Purpose、逐项权限理由、是否使用远程代码、数据使用认证、隐私政策。MV3 不允许加载/执行远程托管代码。来源同上。

**Firefox AMO**

- `[官方]` 所有扩展在正式版/ Beta 版安装前必须由 Mozilla 签名；签名通过 AMO 完成。自动校验通过后最多 24 小时完成签名并发布，若被抽中人工审核会更久。来源：[Signing and distributing your add-on](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)。
- `[官方]` MV3 扩展在提交 AMO 前必须在 `manifest.json` 中写入 add-on ID；未提供 ID 的 MV3 包无法提交。来源：[Extensions and the add-on ID](https://extensionworkshop.com/documentation/develop/extensions-and-the-add-on-id/)。
- `[官方]` 包体最大 200 MB；使用打包器/压缩代码时必须提交源码包与可复现构建说明，否则可能被拒。来源：[Submitting an add-on](https://extensionworkshop.com/documentation/publish/submitting-an-add-on/)、[Source code submission](https://extensionworkshop.com/documentation/publish/source-code-submission/)。
- `[官方]` 自 2025-11-03 起，所有新扩展必须通过 `browser_specific_settings.gecko.data_collection_permissions` 声明是否收集/传输数据。来源：[Firefox built-in consent for data collection and transmission](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)。

### 1.3 对本项目审核时长的影响 `[推断]`

结合当前 manifest，Chrome / Edge 首次审核大概率不会落在“最快一档”：

- 全站主机权限 + `all_frames` 内容脚本，权限面接近最大。
- `tabs`、`downloads` 属于官方点名的敏感执行权限。
- 新开发者、新商品详情。
- 代码量较大（`dist` 21 个文件、约 728 KB），且包含直播录制、转封装、DNR 头改写等需要解释的链路。
- 会员门控会让审核员无法直接体验直播录制 / TS→MP4 / 自动分卷。

建议首轮预留比官方“基准”更长的审核窗口，并在认证备注中主动解释上述四点、提供测试密钥与测试页面。

---

## 2. 需要准备的素材清单

### 2.1 规格与现状

| 素材 | Chrome Web Store | Edge Add-ons | Firefox AMO | 当前状态 |
| --- | --- | --- | --- | --- |
| 扩展图标 | 128×128 PNG；有效图形 96×96，四周 16 px 透明留白 `[官方]` | 扩展徽标 1:1，建议 300×300，最小 128×128，每种语言一张 `[官方]` | 列表图标；文档未给出统一强制尺寸 `[待核实]` | `[仓库事实]` 已有 16/32/48/128 PNG；`icon128.png` 未做留白审查 |
| 截图 | 1–5 张；1280×800 或 640×400；全出血、无边框 `[官方]` | 最多 6 张；640×480 或 1280×800 `[官方]` | 建议 1280×800（1.6:1），数量无硬上限 `[官方]` | 缺失 |
| 小宣传图 | 440×280，必需 `[官方]` | 发布页未列出宣传图要求 `[待核实]` | 无 | 缺失 |
| 大宣传图 | 1400×560，可选 `[官方]` | 未列出 `[待核实]` | 无 | 缺失 |
| 演示视频 | 商品详情页文档列出 YouTube 链接；是否强制以控制台校验为准 `[待核实]` | 可选 YouTube `[官方]` | 可选 | 缺失 |
| 商店描述 | 详细描述 + 132 字符内清单描述 `[官方]` | 名称/简短说明来自 manifest，另有详细描述 `[官方]` | 摘要 ≤250 字符，描述可更长 `[官方]` | 仅有英文一行描述 |
| 隐私政策 | 处理用户数据时必须提供并填入控制台 `[官方]` | Privacy 页要求 `[官方]` | 传输数据时需要；不强制托管在 AMO `[官方]` | 缺失 |
| 权限说明 | 控制台逐项填写理由 `[官方]` | 控制台逐项填写理由 `[官方]` | 审核备注 + 隐私政策说明 | 已有 README 表格，未整理成提交文案 |
| 支持/主页 | 支持网址、主页网址 `[官方]` | Website / Support contact `[官方]` | 列表支持链接 | 仅有 `https://vd-site-vm1.pages.dev/` |
| 审核测试说明 | 认证备注 | 认证测试说明 `[官方]` | Notes for Reviewers `[官方]` | 缺失 |

### 2.2 图标 `[仓库事实]`

| 文件 | 像素 | 字节 |
| --- | --- | --- |
| `public/icons/icon16.png` | 16×16 | 327 |
| `public/icons/icon32.png` | 32×32 | 565 |
| `public/icons/icon48.png` | 48×48 | 798 |
| `public/icons/icon128.png` | 128×128 | 1871 |

`[官方]` Chrome 要求 128×128 图片中实际图形为 96×96、四周 16 px 透明内边距。现有 `icon128.png` 是否满足留白要求需设计确认；若不满足，商店列表页会被加圆角框，视觉可能被裁切。Edge 需要另备 1:1 徽标（建议 300×300）。

### 2.3 截图建议内容（Chrome 最多 5 张，Edge 最多 6 张）

1. 弹窗资源列表：同页检测到直链、HLS、DASH，显示分辨率/时长/大小。
2. HLS 下载中：进度、速率、剩余时间、暂停/取消。
3. HLS 合并/导出完成 + 下载任务列表（含“文件”任务）。
4. 直播录制中 + 分卷设置面板（可标注会员功能）。
5. DASH 清晰度/音轨选择与分片预览。
6. 会员面板与密钥激活（可选，用于解释付费功能，避免审核员误判“功能不可用”）。

要求：使用真实本地测试页面与本地媒体，不出现第三方站点 Logo、影视海报、受版权保护的画面；界面语言与商店主语言一致。

### 2.4 商店文案草案（待产品定稿）

**名称**：`StreamSnag`（与 `manifest.json` 一致；仓库名 VideoDownloader、官网标题 StreamSnag、ZIP 名 VideoDownloader 需统一口径）

**Chrome 清单描述（≤132 字符，英文草案）**

```
Detect and download MP4/WebM, HLS and static DASH videos, with live HLS recording and local remux.
```

**中文简短描述草案**

```
检测并下载网页中的 MP4/WebM、HLS 与静态 DASH 视频，支持 HLS 直播录制与本地转封装。
```

**AMO 摘要（≤250 字符，英文草案）**

```
StreamSnag detects direct video files, HLS and static DASH streams on web pages and saves them locally. It can record HLS live streams, queue segments, remux TS to MP4 without re-encoding, and keep all media processing on your device.
```

**描述中必须写明的限制**（依据 README 与官网）：

- 不支持 DRM/CENC 商业加密内容，不绕过站点访问控制。
- DASH 仅支持静态单 Period；不支持动态 MPD、多 Period、嵌套 SIDX、WebM DASH。
- HLS 直播录制受源站滑窗限制，离开窗口的分片无法补回。
- 仅做 TS→MP4 无损转封装，不做转码。
- 免费版与会员版的功能差异（并发 1/2/3、直播录制、TS→MP4、自动分卷）。

### 2.5 隐私政策（当前硬缺口）

`[仓库事实]` 仓库没有隐私政策文件；官网 `https://vd-site-vm1.pages.dev/privacy` 抓取结果仍是首页内容，没有独立政策正文。

`[官方]` Chrome：只要处理用户数据，就必须发布准确、最新的隐私政策并在控制台填写链接；政策需说明收集、使用、共享对象。Edge 的 Privacy 页同样要求隐私政策。AMO：只要向设备外传输数据，就要求隐私政策。

政策至少应覆盖：

| 数据 | 现状 `[仓库事实]` | 政策写法建议 |
| --- | --- | --- |
| 页面 URL、标题、缩略图、视频/清单/分片 URL | 仅在本地用于检测与下载，不上传 | 明确“本地处理、不上传、不收集浏览历史” |
| 许可证密钥 | 激活/复核时 POST 到 `https://vd-license.streamsnag.workers.dev` | 说明字段、目的、保存期限、退出方式 |
| 许可证状态 | 本地 `chrome.storage.local`；服务端 D1 保存 `key/tier/expires_at/activated_at/last_seen_at` | 说明本地与服务端各自保存内容 |
| 下载文件与分片 | 本地 IndexedDB/OPFS 与浏览器下载目录 | 说明用户可删除；删除扩展不会自动删除已下载文件 |
| 网络元数据（IP、时间） | 服务端为 Cloudflare Workers `[推断]` 可能产生访问日志 | 说明托管方与日志用途；如无日志需核实后写明 |
| 遥测/分析 | 代码中未发现第三方分析 SDK `[仓库事实]` | 明确“无遥测、无广告、不出售数据” |

`[待核实]` Chrome Limited Use 声明句需要出现在扩展所属网站（例如隐私政策页）：

> The use of information received from Google APIs will adhere to the Chrome Web Store User Data Policy, including the Limited Use requirements.

来源：[Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use)。

### 2.6 权限说明文案（可直接改写进控制台）

| 权限 | 面向审核员的说明草案 |
| --- | --- |
| `activeTab` | 用户点击扩展图标时，临时获得当前标签页访问权以读取媒体信息。 |
| `tabs` | 读取当前标签页 URL/标题，用于按标签页归组检测结果与刷新检测。 |
| `webNavigation` | 监听页面导航与框架切换，在单页应用换页后重置检测状态。 |
| `downloads` | 调用浏览器原生下载保存合并后的文件，并读取下载进度/状态。 |
| `offscreen` | MV3 Service Worker 会被挂起；用离屏文档承载长时间 HLS/DASH 分片下载与 Blob 缓存。 |
| `storage` | 保存扩展设置、许可证状态与启动失败隔离标记。 |
| `declarativeNetRequest` | 仅在扩展自身请求 MSE 分片时，为目标主机临时补充来源页的 `Referer`/`Origin`；会话规则，任务结束即移除，不修改页面自身请求。 |
| `webRequest`（可选） | 用户主动开启“网络识别”后，观察当前标签页的媒体请求以补充检测；不修改请求头，关闭即停止监听。 |
| 主机权限 `http://*/*`、`https://*/*` | 任意网站都可能承载视频；需要读取页面媒体元素、清单、分片与密钥。 |
| 内容脚本 `all_frames` | 视频可能位于 iframe/跨域框架内，需要逐帧扫描 `<video>`、Shadow DOM 与 MSE 状态。 |

### 2.7 其他提交字段

- 类别：Productivity 或 Developer Tools（按商店类目实际选项选择）。
- 语言：扩展 UI 支持中/英，但 `manifest.json` 没有 `_locales`，商店元数据无法按语言本地化；若要多语言列表，需要另建 `_locales` 或仅在控制台分别填写。
- 主页/支持：`https://vd-site-vm1.pages.dev/` 目前是 Cloudflare Pages 预览域名，建议换成稳定自定义域名后再提交 `[推断]`。
- 审核测试账号/密钥：需要一枚可用的 member 与 premium 测试密钥，或提供一键体验说明；否则审核员无法验证付费功能。

---

## 3. 当前 manifest 权限逐项说明与审核风险

### 3.1 当前清单 `[仓库事实]`

```json
{
  "manifest_version": 3,
  "name": "StreamSnag",
  "version": "0.6.0",
  "description": "Detect and download video resources from web pages.",
  "homepage_url": "https://vd-site-vm1.pages.dev/",
  "permissions": [
    "activeTab",
    "downloads",
    "tabs",
    "offscreen",
    "storage",
    "webNavigation",
    "declarativeNetRequest"
  ],
  "optional_permissions": ["webRequest"],
  "host_permissions": ["http://*/*", "https://*/*"],
  "background": { "service_worker": "src/background.ts", "type": "module" },
  "content_scripts": [
    {
      "matches": ["http://*/*", "https://*/*"],
      "js": ["src/content.ts"],
      "all_frames": true,
      "run_at": "document_idle"
    }
  ]
}
```

构建后 `dist/manifest.json` 由 `@crxjs/vite-plugin` 改写：`background.service_worker` 变为 `service-worker-loader.js`，内容脚本变为 loader + chunk，并自动生成 `web_accessible_resources`（含 `use_dynamic_url: false`）。`[仓库事实]`

### 3.2 逐项用途与风险

| 权限 | 代码中的实际用途 `[仓库事实]` | 审核风险 | 建议 |
| --- | --- | --- | --- |
| `activeTab` | 源码中未找到直接调用；属于声明式能力 | 中。Chrome/Edge 要求“最小权限”，无法解释用途时可能被要求移除 | `[待核实]` 由工程确认是否可删除；若保留需在理由中说明点击图标后的临时访问语义 |
| `tabs` | `chrome.tabs.query/get` 读取标签页 URL、标题、分组检测结果 | 高。官方点名 `tabs` 为敏感执行权限 | 理由中限定“仅读取 URL/标题，不读取历史”；避免在无关场景调用 |
| `webNavigation` | 监听页面导航，重置检测与资源归属 | 中 | 说明仅用于单页应用换页后的检测重置 |
| `downloads` | 原生下载、暂停/继续/取消、`search` 对账 | 高。官方点名 `downloads` 为敏感执行权限 | 说明只保存用户主动下载的媒体；不扫描下载历史 |
| `offscreen` | `chrome.offscreen.createDocument`（`Reason.BLOBS`）+ `chrome.runtime.getContexts` 检测文档 | 中。审核员会确认离屏文档是否必要、是否常驻 | 当前 justification 为中文；建议改为英文并写明“Service Worker 30 秒挂起、仅任务期间存在、结束即关闭” |
| `storage` | 设置、许可证、`vdStartFailureIsolation` 标记 | 低 | 说明仅本地，不同步到云端 |
| `declarativeNetRequest` | `updateSessionRules` 设置 `Referer`/`Origin`，仅限扩展发起、目标主机、`xmlhttprequest` | 中高。请求头改写容易被误认为绕过防盗链 | 说明“只改扩展自身请求、会话级、任务结束移除、不影响页面请求”；保留 e2e 证据 |
| `webRequest`（可选） | `App.tsx` 中用户点击后 `chrome.permissions.request`；用于补充网络媒体识别 | 低。可选 + 用户手势授权是正确做法 | 说明默认关闭、不修改请求头、关闭即停止监听 |
| 主机权限 `http://*/*`、`https://*/*` | 读取页面媒体、抓取清单/分片/密钥 | 高。最宽主机权限，审核重点关注 | 提供详细单一用途说明与隐私政策；解释“无法预知视频所在域名” |
| 内容脚本 `all_frames` | 逐帧扫描 `<video>`、Shadow DOM、MSE 状态 | 高。与全站主机权限叠加 | 说明仅读取媒体元素与播放地址，不采集表单/输入内容 |
| 自动生成的 `web_accessible_resources` | crxjs 将内容脚本 chunk 暴露给所有 http(s) 页面 | 低到中。审核可能询问暴露 JS 的原因 | 说明为内容脚本模块加载所需；确认未暴露敏感文件 |

### 3.3 重点风险专题

#### 3.3.1 远程代码

- `[仓库事实]` 源码与 `dist` 中未发现 `eval(`、`new Function`、`importScripts`；未加载远程脚本；`mux.js` 已打包进扩展并附带许可证文件 `licenses/mux-js.txt`。
- `[仓库事实]` 唯一业务远端是 `https://vd-license.streamsnag.workers.dev`，仅收/发 JSON（密钥、档位、到期时间、服务器时间）。
- `[官方]` Chrome MV3 禁止加载和执行远程托管代码，仅 Debugger API、User Scripts API 等文档化例外；Edge 同样规定 MV3 不支持远程代码。来源：[Additional Requirements for Manifest V3](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)、Edge 发布文档。
- `[官方]` Mozilla 同样禁止远程代码执行，MV3 CSP 的 `script-src` 只允许 `'self'` 与 `'wasm-unsafe-eval'`。来源：[Manifest V3 migration guide](https://extensionworkshop.com/documentation/develop/manifest-v3-migration-guide/)。
- 结论：三个商店的“是否使用远程代码”均应声明 **No**。`[待核实]` 提交前用最终 ZIP 再做一次自动化扫描（构建产物可能随依赖升级变化）。

#### 3.3.2 数据使用与隐私披露

- `[仓库事实]` 检测与下载在本地完成；许可证激活/复核会发送密钥到 Workers，D1 保存 `key/tier/expires_at/revoked/note/created_at/activated_at/last_seen_at`。
- `[官方]` Chrome 要求披露收集的数据类型、用途、共享对象，并认证遵守 Limited Use；处理浏览活动只能在“商品页和界面显著说明的用户功能”范围内。来源：[Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use)、[Privacy policies](https://developer.chrome.com/docs/webstore/program-policies/privacy)。
- `[官方]` Edge 要求勾选数据收集类型并认证数据使用声明，信息必须与行为一致。来源：[Publish a Microsoft Edge extension](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension)。
- `[官方]` Firefox 新扩展必须声明 `data_collection_permissions`；`technicalAndInteraction` 不能作为 required。来源：[Firefox built-in consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)。
- `[推断]` 许可证密钥属于“身份验证信息/账号凭据”类，最可能需要在 Chrome/Edge 勾选 Authentication information；Firefox 对应 `authenticationInfo`。最终归类需产品与法务确认 `[待核实]`。
- `[推断]` 服务端运行在 Cloudflare Workers，可能记录 IP/时间等访问日志；即使代码不主动采集，隐私政策也应披露托管方的日志处理方式 `[待核实]`。

#### 3.3.3 offscreen

- `[仓库事实]` `background.ts` 通过 `chrome.offscreen.createDocument({ reasons: [Reason.BLOBS], justification: "在后台持续下载 HLS 分片并缓存为 Blob…" })` 创建 `offscreen.html`；`offscreen.html` 未在 manifest 声明，由 Vite 作为额外入口打包。
- `[官方]` Chrome 允许在 Service Worker 被挂起时用离屏文档执行 DOM/Blob 相关工作；`BLOBS` 是合法 reason。来源：[chrome.offscreen](https://developer.chrome.com/docs/extensions/reference/api/offscreen)。
- 审核风险：中高。`[仓库事实]` 代码中只找到 `createDocument` 与 `runtime.getContexts` 检测，未找到 `chrome.offscreen.closeDocument`；离屏文档创建后会一直存在，审核员可能追问“为什么常驻、何时释放内存/存储”。提交说明需解释 Service Worker 生命周期限制，并说明当前常驻策略；若能在任务结束/空闲时关闭文档，风险会显著降低（属工程改动，不在本文范围）。
- `[待核实]` justification 目前为中文；Chrome/Edge 审核员未必阅读中文，建议提交英文版本。

#### 3.3.4 全站主机权限与 all_frames

- `[仓库事实]` `host_permissions` 为 `http://*/*`、`https://*/*`；内容脚本 `matches` 相同且 `all_frames: true`。
- `[官方]` Chrome 明确把 `*://*/*`、`https://*/*` 等列为“广泛主机权限”，会延长审核并可能要求额外说明。来源：[Chrome Web Store review process](https://developer.chrome.com/docs/webstore/review-process)。
- 建议：权限理由必须具体到“任意站点都可能内嵌视频”，并说明不采集表单、密码、浏览历史；隐私政策同步说明。
- `[待核实]` 是否可把内容脚本限制到 `http/https` 的顶层框架、按需注入 iframe，以减少权限面；这属于产品/工程取舍，不在本文改动范围。

#### 3.3.5 declarativeNetRequest

- `[仓库事实]` `src/services/mseHeaders.ts` 只添加 `modifyHeaders` 规则：对指定 `requestDomains`、`initiatorDomains`（扩展 ID）与 `xmlhttprequest` 设置 `Referer`/`Origin`，使用 `updateSessionRules`，按 `origin|hostname` 引用计数移除。
- `[官方]` 使用 `declarativeNetRequest` 权限修改请求头仍需要对应主机权限；当前 manifest 已有全站主机权限，功能上成立。来源：[MDN declarativeNetRequest](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/declarativeNetRequest)。
- 审核风险：中高。审核员可能将其理解为“绕过防盗链”。提交说明应强调：仅扩展自身发起的 MSE 分片请求、仅会话期间、任务结束即删除、页面请求完全不受影响。
- `[仓库事实]` `scripts/check-dist-manifest.mjs` 与 `src/manifestPermissions.test.ts` 明确禁止 `declarativeNetRequestWithHostAccess` / `declarativeNetRequestFeedback`，也禁止把 `webRequest` 放进必选权限。若商店要求改为其他变体，会触发仓库门禁，必须先走产品/工程确认。

#### 3.3.6 可选 webRequest

- `[仓库事实]` `webRequest` 仅在用户点击“开启网络识别”时通过 `chrome.permissions.request` 申请；用于观察媒体请求，不修改请求头。
- `[官方]` Chrome/Edge 支持可选权限与运行时申请；Firefox 中 `webRequest` 为非阻塞观察，仍需主机权限。`[待核实]` Firefox 的可选权限申请弹窗与 MV3 行为需实测。
- 风险：低。保持“默认关闭、用户手势申请、可随时关闭”是目前最稳妥的形态。

#### 3.3.7 付费功能与会员门控

- `[仓库事实]` `free/member/premium` 三档；直播录制与 TS→MP4 需 member，自动分卷需 premium；并发 1/2/3；无清单合并体积上限 512 MiB/2 GiB/4 GiB。
- `[仓库事实]` 弹窗内购买入口文案为“购买密钥：爱发电店铺（链接即将开放）”；官网显示“Store coming soon”，价格为“Tentative pricing”。
- `[推断]` 审核员看到锁定功能但无法购买/激活，可能判定“功能与描述不符”或要求提供测试方式。提交必须在认证备注中给出 member/premium 测试密钥与激活步骤。
- `[待核实]` 三个商店对“扩展内付费/外部支付”的具体审核口径不同，本次查阅的官方页面未给出统一结论；提交前需查对应商店的付费/商业化政策或直接咨询开发者支持。
- `[推断]` 商店列表描述不应把未开放的购买入口写成已可用；上线前要么开放购买链接，要么在界面与商店描述中明确“会员功能需密钥”。

#### 3.3.8 未使用权限与品牌一致性

- `[仓库事实]` `activeTab` 在源码中无直接调用；若最终确认未使用，按“最小权限”原则应移除，否则需准备充分理由。移除会改动 `scripts/check-dist-manifest.mjs` 与测试，属于权限清单变更，必须先确认。
- `[仓库事实]` 名称存在三套口径：manifest/官网 `StreamSnag`、仓库/README `VideoDownloader`、package `video-downloader`。商店名称、官网、ZIP 文件名、隐私政策主体应统一，避免审核员质疑归属。
- `[仓库事实]` `homepage_url` 为 `https://vd-site-vm1.pages.dev/`，域名含 `vm1`，更像预览环境；商店支持网址与隐私政策建议使用稳定域名 `[推断]`。

---

## 4. Firefox MV3 的额外要求与待验证项

### 4.1 必须补齐的 manifest 字段

当前 `manifest.json` 完全没有 `browser_specific_settings` `[仓库事实]`。Firefox MV3 至少需要：

```json
{
  "browser_specific_settings": {
    "gecko": {
      "id": "streamsnag@example.com",
      "strict_min_version": "140.0",
      "data_collection_permissions": {
        "required": ["authenticationInfo"],
        "optional": ["technicalAndInteraction"]
      }
    }
  }
}
```

> 上例仅示意字段结构：`id` 必须替换为团队确认的稳定 ID；`required` 中的数据类别、`strict_min_version` 都需产品/法务确认，不能直接照抄。

说明：

- `gecko.id`：`[官方]` MV3 提交 AMO 前必须提供，且全局唯一；发布后不能随意更改。具体取值需产品确认域名与品牌。
- `strict_min_version`：`[官方]` Firefox 内置数据收集同意界面从 Firefox 140 桌面版开始支持；若同时支持 140 以下版本，需要自行实现同意界面。是否抬高最低版本需产品决定。
- `data_collection_permissions`：`[官方]` 自 2025-11-03 起新扩展必须声明；`technicalAndInteraction` 不能放在 `required`。许可证密钥应归入哪一类需法务/产品确认 `[待核实]`，不能简单声明 `none`，因为密钥确实会传输到服务器。
- `[官方]` Firefox 版本号只接受 1–4 段数字（如 `0.6.0`），当前版本号合法。

### 4.2 后台模型差异

- `[官方]` Firefox **不支持** `background.service_worker`；MV3 后台使用非持久事件页（`background.scripts`）。从 Firefox 121 起，即使同时写了 `service_worker`，只要存在 `scripts` 也会启动后台页。来源：[MDN background](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background)。
- 当前构建只产出 `service-worker-loader.js` 与 `background.service_worker` `[仓库事实]`。若直接把 Chrome 包提交 Firefox，后台脚本不会按预期运行。
- 可选做法：同一 manifest 同时写 `scripts` 与 `service_worker`（官方支持的跨浏览器写法）；或为 Firefox 单独产出 manifest / 构建目标。前者需要确认 Firefox 对 `service_worker` 未知键的校验行为 `[待核实]`。
- `[推断]` 事件页可能在空闲后被卸载；当前后台包含队列、恢复、消息路由等内存状态，Firefox 下需要重新验证“Worker 重启恢复”类场景。

### 4.3 `chrome.offscreen` 的替代方案

`[推断]` Firefox 未实现 `chrome.offscreen`：MDN 没有该 API 文档页，Firefox MV3 后台本身就是带 DOM 的事件页；多个第三方资料一致。该结论需在目标 Firefox 版本实测确认。

可选方案与代价：

| 方案 | 思路 | 优点 | 风险/待验证 |
| --- | --- | --- | --- |
| A. 事件页直接承载下载引擎 | 把 `offscreen.ts` 的逻辑移到 `background.scripts` 事件页 | 改动相对小，DOM/Blob 可用 | 事件页可能被卸载；长任务/大 Blob 内存；需保活机制；`runtime.getContexts` 不存在 |
| B. 隐藏扩展窗口/标签页 | 用 `windows.create` 创建不可见或最小化窗口加载 `offscreen.html` | 文档生命周期更可控 | 可能闪现窗口；用户可关闭；商店审核可能质疑“隐藏窗口” |
| C. 无 DOM 重构 | 分片直接写 OPFS，合并/导出走无 DOM 路径 | 最稳 | 工程量大，涉及核心下载/合并链路 |
| D. Firefox 首版缩减功能 | 仅保留直链与部分 HLS/DASH，直播/转封装后续开放 | 最快上架 | 功能与商店描述需明确；与“对标 VDH”目标冲突 |

`[待核实]` 无论哪种方案，都必须验证：

- 事件页在长时间下载期间是否会被卸载；如何保活（长连接 Port、定时事件、`alarms`）？
- `Blob`/`URL.createObjectURL` 在事件页的可用性与回收时机。
- `chrome.downloads.download` 是否接受扩展生成的 `blob:` URL。
- OPFS/IndexedDB 在事件页的配额与持久化行为。
- 大文件（>2 GiB）在 Firefox 的内存与配额表现。

### 4.4 Firefox 兼容性差异清单

| 能力 | Chrome / Edge | Firefox | 结论 |
| --- | --- | --- | --- |
| `background.service_worker` | 支持 | 不支持，使用事件页 | 必须改 manifest/构建 `[官方]` |
| `chrome.offscreen` | 支持 | 未实现 | 需替代方案 `[推断]`，实测确认 |
| `chrome.runtime.getContexts` | Chrome 116+ | 未见支持 | 需特性检测/替代 `[待核实]` |
| `web_accessible_resources.use_dynamic_url` | 支持 | 不支持该属性 | 构建产物含 `false`，AMO 校验可能告警/报错 `[官方]` + `[待核实]` |
| `declarativeNetRequest` 会话规则 | 支持 | 支持；改头需主机权限 | 需实测 `modifyHeaders` 与 `initiatorDomains` `[待核实]` |
| `webRequest`（可选） | 支持可选权限 | 非阻塞观察；需主机权限 | 申请流程与提示需实测 `[待核实]` |
| `downloads.download` + `blob:` | 支持 | 未确认 | 导出链路关键风险 `[待核实]` |
| `chrome.storage.local` | 支持 | 支持 | 低风险 |
| IndexedDB / OPFS | 支持 | 事件页中需验证 | `[待核实]` |
| `tabs` / `webNavigation` / `action` | 支持 | 支持 | 低风险 |
| 用户撤销主机权限 | 可在站点级撤销 | Firefox 127+ 安装时展示并可随时撤销（[来源](https://extensionworkshop.com/documentation/develop/manifest-v3-migration-guide/)） | 代码未检查主机权限 `[仓库事实]`，撤销后需给出提示 `[推断]` |

`[仓库事实]` 代码中只有 `chrome.permissions.contains({ permissions: ["webRequest"] })` 与网络识别权限检查，没有对 `host_permissions` 的运行时检查；Firefox 用户撤销站点访问后，检测/下载可能静默失败。

### 4.5 数据收集声明与隐私

- `[官方]` 新扩展必须声明数据收集类型；安装/更新时展示给用户，用户可拒绝。
- `[官方]` 只要传输数据就需要隐私政策；政策不强制托管在 AMO，但建议在列表页提供链接。来源：[Add-on Policies FAQ](https://extensionworkshop.com/documentation/publish/add-on-policies-faq/)。
- `[推断]` 许可证激活属于“用户主动操作 + 必要传输”，但仍需在 AMO 的 Notes for Reviewers 中说明：只在激活/复核时发送密钥，不发送页面 URL、视频内容或浏览历史。

### 4.6 源码包与构建说明

`[官方]` Vite + `@crxjs/vite-plugin` 属于打包/压缩流程，AMO 审核员无法直接阅读压缩代码时必须提交源码包，包含：

- 完整源码（不含 `node_modules`、`dist`、测试产物）。
- `package-lock.json`（锁定依赖版本）。
- 构建命令：`npm ci && npm run build`，并说明 Node 版本。
- 构建工具均须开源且可在本地运行（Vite、Rollup、crxjs、React 均满足）。
- 默认审核环境为 Ubuntu 24.04；若项目要求 Node 24，需在说明中写明安装方式 `[待核实]` 审核机是否预装。
- `[仓库事实]` 构建会把 `__APP_GIT_SHA__`、`__BUILD_TIME__` 写入界面；审核员重建产物不会与提交 ZIP 逐字节一致。源码包说明中应写明这是展示用版本信息，不影响功能。

### 4.7 签名与分发

- `[官方]` 所有扩展必须由 Mozilla 签名；可通过 AMO 网页上传、`web-ext sign`（v8+ 支持首次提交与更新）、AMO API。
- `[官方]` Listed（公开列表）与 Unlisted（自分发）都需要签名；Unlisted 不公开列表，但仍受 Add-on Policies 约束并可被人工抽查。
- 建议：首发用 AMO Listed，便于自动更新与用户信任；若需要站外分发，再生成 Unlisted 签名包。
- `[待核实]` AMO 对“会员密钥/付费功能”的审核要求未在本次查阅的页面中明确；需准备测试密钥与说明。

### 4.8 Firefox 待验证清单

| 编号 | 验证项 | 方法 | 通过标准 |
| --- | --- | --- | --- |
| F1 | 事件页后台可启动 | `about:debugging` 临时加载 Firefox 构建 | `runtime.getManifest()` 正常，后台日志可见 |
| F2 | 事件页长任务不被卸载 | 录制 10 分钟以上 HLS 直播 | 分片持续落库，无中断 |
| F3 | `blob:` 下载 | 合并后导出 | 文件落盘且 SHA-256 与分片拼接一致 |
| F4 | OPFS/IndexedDB 配额 | 1 GiB 以上任务 | 无配额异常；失败有明确提示 |
| F5 | DNR 改头 | MSE 分片站点样本 | 403 场景可下载；页面请求头不受影响 |
| F6 | 可选 webRequest | 点击“开启网络识别” | 出现权限提示；拒绝后功能降级不报错 |
| F7 | 主机权限撤销 | Firefox 设置中撤销站点权限 | 界面提示重新授权，不静默失败 |
| F8 | 数据收集声明 | 安装构建 | 安装提示展示声明的数据类别 |
| F9 | `use_dynamic_url` | AMO 校验 | 无错误；若告警需调整构建 |
| F10 | 许可证激活 | 输入测试密钥 | 成功/失败/离线宽限符合预期 |

---

## 5. 打包与版本一致性检查清单

### 5.1 当前版本事实 `[仓库事实]`

| 位置 | 版本 |
| --- | --- |
| `manifest.json` | `0.6.0` |
| `package.json` | `0.6.0` |
| `package-lock.json`（根与 `packages[""]`） | `0.6.0` |
| `dist/manifest.json`（本次本机构建） | `0.6.0` |
| `README.md` | 仍写“当前源码与构建版本为 `0.5.0`” |
| `CHANGELOG.md` | 最新条目仍为 `0.5.0`（2026-12-09） |

`[仓库事实]` `scripts/check-dist-manifest.mjs` 只校验上述五处版本与权限，不校验 README/CHANGELOG，因此文档滞后不会被 `npm run verify` 拦截。发布前必须人工同步，否则商店描述、验收报告与包体版本会互相矛盾。

### 5.2 本次本机核验结果 `[仓库事实]`

在沙箱内执行（Node `22.23.4`、npm `10.9.9`）：

```
npm ci
npm run verify
```

结果：

- 类型检查通过。
- Vitest：54 个测试文件，993 通过，16 跳过，0 失败。
- `vite build` 成功；`dist` 共 21 个文件，约 728 KB。
- `check:dist-manifest` 通过：`version ok: 0.6.0; permissions ok: activeTab, downloads, tabs, offscreen, storage, webNavigation, declarativeNetRequest`。
- 跳过的 16 项为依赖本地 TS 样本/FFmpeg 的用例（`tsTransmux.test.ts` 中 `skipIf`），不是失败。

注意：

- 这与 README 记录的 0.5.0 “920 项、0 跳过”不是同一基线，不能直接引用为 0.6.0 发布证据。
- `e2e/` 需要 Node 24、Chrome/Edge、FFmpeg/FFprobe；本次仅跑 `verify`，未跑浏览器验收。
- CI 使用 Node 20；本地 e2e 文档要求 Node 24。提交前需明确“构建/单测”和“浏览器验收”两套环境。

### 5.3 打包前检查

- [ ] 确认发布范围与版本号（建议 0.6.0 或 0.6.1，按实际改动定）。
- [ ] 同步 `README.md`、`CHANGELOG.md`、验收报告中的版本与结论。
- [ ] `npm ci` 干净安装。
- [ ] `npm run verify` 通过；如需“0 跳过”，配置 `VD_TS_FFMPEG` / `VD_TS_FFPROBE` 并生成/提供 TS 样本。
- [ ] Chrome + Edge 双端 e2e：至少 `npm run e2e:v05:live-volume`、`npm run e2e:v034:stream-ts`、`npm run e2e:v031:concurrency`，记录浏览器版本与报告路径。
- [ ] Firefox 兼容构建与 F1–F10 验证（如首发包含 Firefox）。
- [ ] 确认 `dist` 不含 `*.map`、测试夹具、日志、`.env`、密钥、`backend/`、`e2e/`、`docs/`。
- [ ] 确认 `dist/manifest.json` 的 `version`、权限、主机权限与拟提交说明一致。
- [ ] 确认 `licenses/mux-js.txt` 等第三方许可证随包分发。

### 5.4 ZIP 检查

- [ ] 只压缩 `dist` 的内容，`manifest.json` 位于 ZIP 根，而不是 `dist/manifest.json` 路径。
- [ ] 文件路径使用 `/` 分隔，无绝对路径、无 `..`。
- [ ] Chrome 与 Edge 可复用同一 ZIP；Firefox 必须是包含 `browser_specific_settings` 与事件页后台的独立包。
- [ ] 记录 ZIP 字节数、SHA-256、构建提交号、构建时间、Node/npm 版本。
- [ ] 解压后双端烟测：加载解压包 → 检测本地样本 → 下载 → 校验落盘字节。
- [ ] 商店上传前再次确认版本号未被该商店使用过（Chrome/Edge/AMO 均不允许重复版本）。

建议记录表：

| 产物 | 目标商店 | 版本 | 字节 | SHA-256 | 构建提交 | 烟测结果 |
| --- | --- | --- | --- | --- | --- | --- |
| `VideoDownloader-0.6.0-chrome.zip` | Chrome | 0.6.0 | 待填 | 待填 | 待填 | 待填 |
| `VideoDownloader-0.6.0-edge.zip` | Edge | 0.6.0 | 待填 | 待填 | 待填 | 待填 |
| `StreamSnag-0.6.0-firefox.zip` | AMO | 0.6.0 | 待填 | 待填 | 待填 | 待填 |

### 5.5 可复现构建与源码包

- `[仓库事实]` `vite.config.ts` 将 `package.json` 版本、`git rev-parse --short HEAD`、构建时间写入 `__APP_VERSION__` / `__APP_GIT_SHA__` / `__BUILD_TIME__`；工作区有未提交改动时提交号带 `+`。
- 同一提交在不同时间构建，界面上的构建时间不同，ZIP 哈希也会不同。Firefox 源码包说明中必须写明这一点，避免审核员误判“源码与包不一致”。
- `[仓库事实]` 构建使用 `sourcemap: false`，`dist` 不含源码映射；这对 Chrome/Edge 可接受，但 Firefox 审核依赖源码包。
- `[待核实]` 是否需要在发布构建中固定构建时间或移除构建时间显示，以便逐字节复现；这属于工程决策。

### 5.6 权限变更流程

`[仓库事实]` 权限是回归红线：`scripts/check-dist-manifest.mjs` 断言 7 个必选权限、禁止 DNR 变体、要求 `webRequest` 仅可选、要求 HTTP(S) 全帧内容脚本；`src/manifestPermissions.test.ts` 有对应单测。

因此：

- 任何权限增删（包括移除 `activeTab`、为 Firefox 增加权限、调整主机权限）都必须同时更新检查脚本、单测、README 权限表，并重新评估三商店的权限理由。
- 变更前需产品与核心工程师确认，不能为通过某商店审核而临时放宽权限。

---

## 6. 按顺序执行的上架步骤与当前缺口

### 6.1 建议执行顺序

| 步骤 | 动作 | 产出/门禁 | 现状 |
| --- | --- | --- | --- |
| 1 | 冻结 0.6.x 发布范围，确定商店范围（先 Chrome/Edge，Firefox 单独里程碑） | 版本与范围确认 | 未开始 |
| 2 | 同步 README / CHANGELOG / 验收报告版本 | 文档一致 | 缺口：仍为 0.5.0 |
| 3 | 干净构建 + `npm run verify`（含 FFmpeg 样本，争取 0 跳过） | 校验日志 | 本机通过但 16 跳过 |
| 4 | Chrome/Edge 双端 e2e 与解压包烟测 | 验收报告 + 哈希 | 0.6.0 未执行 |
| 5 | 制作商店素材：截图、Chrome 宣传图、Edge 徽标、文案 | 素材包 | 全部缺失 |
| 6 | 编写并发布隐私政策；准备支持页/稳定主页 | 可公开访问的 HTTPS 链接 | 缺失 |
| 7 | 整理权限理由、远程代码声明、数据使用声明、审核备注、测试密钥 | 提交表单文案 | 仅有 README 表格 |
| 8 | 注册/确认开发者账号：Chrome（$5）、Edge Partner Center、AMO | 账号可用 | `[待核实]` |
| 9 | 打 Chrome/Edge ZIP，记录哈希，解压烟测 | 商店包 | 未执行 |
| 10 | 提交 Chrome、Edge，跟踪审核/认证结果 | 审核结果 | 未执行（需授权） |
| 11 | Firefox 兼容改造：gecko id、事件页后台、offscreen 替代、数据声明、DNR/webRequest 验证 | Firefox 包 + F1–F10 报告 | 未开始 |
| 12 | 准备 Firefox 源码包与构建说明，提交 AMO | 签名包/列表 | 未开始 |
| 13 | 发布后：版本更新、隐私政策维护、评论与崩溃反馈处理 | 运营流程 | 未开始 |

### 6.2 当前缺口清单

| 类别 | 缺口 | 影响 | 责任建议 |
| --- | --- | --- | --- |
| 账号 | Chrome/Edge/AMO 账号与费用未知 | 无法提交 | 产品/发布 |
| 素材 | 无截图、无 Chrome 440×280 宣传图、无 Edge 300×300 徽标 | 无法提交 | 设计/市场 |
| 隐私 | 无隐私政策页面；官网 `/privacy` 非政策正文 | Chrome/Edge/AMO 均可能拒审 | 法务/产品 |
| 主页 | `pages.dev` 预览域名；购买链接“即将开放” | 审核信任与付费功能验证 | 产品/运营 |
| 文案 | 清单描述仅英文一行；无中文商店文案；无限制说明 | 描述不完整/误导风险 | 产品/市场 |
| 权限 | `activeTab` 未使用；全站主机权限需强理由 | 可能被要求移除或补充说明 | 工程/发布 |
| 运行时资源 | 未发现 `chrome.offscreen.closeDocument`，离屏文档创建后常驻 | 审核可能追问资源释放；用户侧内存/存储占用 | 工程 |
| 付费 | 无审核测试密钥；购买入口未上线 | 付费功能无法验证 | 产品/运营 |
| Chrome/Edge 验证 | 0.6.0 无 e2e 报告、无商店 ZIP、无烟测 | 发布证据不足 | 测试 |
| 功能验收 | 0.6.0 新增的角标计数、重新扫描、域名黑名单、视图选项、已下载标记、缩略图/标题补全等改动（`c1adc4b`）尚无对应发布验收记录 | 无法证明 0.6.0 达到 0.5.0 的验收强度 | 测试/产品 |
| 版本 | README/CHANGELOG 仍为 0.5.0 | 文档与包体矛盾 | 发布 |
| Firefox | 无 `gecko.id`、无事件页后台、`offscreen` 不可用、无数据声明 | Firefox 无法运行/无法提交 | 工程 |
| Firefox | 无源码包与构建说明 | AMO 可能拒审 | 工程/发布 |
| Firefox | 无 Firefox e2e/手工验证 | 兼容性未知 | 测试 |
| 商店合规 | 付费/外部支付政策口径未确认 | 可能影响审核 | 产品/法务 |
| 发布 | 未打 tag、未建 Release | 版本不可追溯 | 发布 |

### 6.3 本轮已做与未做

已做：

- 阅读 `README.md`、`manifest.json`、`package.json`、`vite.config.ts`、`scripts/check-dist-manifest.mjs`、CI 配置、权限测试、许可证与后端相关代码、验收报告与架构文档。
- 查阅 Chrome、Edge、Firefox 官方文档（见附录），核对账号、费用、素材规格、审核周期、MV3 与数据声明要求。
- 在沙箱执行 `npm ci` 与 `npm run verify`，审计 `dist` 文件、manifest、远程代码模式与远端域名。
- 抓取官网首页与 `/privacy`，确认主页内容与隐私政策缺失。

未做：

- 未登录/注册任何商店后台，未提交任何扩展。
- 未修改任何业务代码、manifest、权限或构建配置。
- 未生成商店 ZIP、未打 tag、未创建 Release。
- 未执行 Chrome/Edge/Firefox 浏览器 e2e 或真机验证。

---

## 附录 A：官方来源

Chrome：

- [Register your developer account](https://developer.chrome.com/docs/webstore/register)
- [Chrome Web Store review process](https://developer.chrome.com/docs/webstore/review-process)
- [Chrome Web Store updates: Faster reviews, new publication limits, badge updates](https://developer.chrome.com/blog/cws-review-updates-2026)（2026-08-20）
- [Provide images](https://developer.chrome.com/docs/webstore/images)
- [Complete your listing](https://developer.chrome.com/docs/webstore/cws-dashboard-listing)
- [Fill out the privacy fields](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)
- [Prepare your extension](https://developer.chrome.com/docs/webstore/prepare)
- [Program Policies](https://developer.chrome.com/docs/webstore/program-policies/policies)
- [Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use)
- [Privacy Policies](https://developer.chrome.com/docs/webstore/program-policies/privacy)
- [Additional Requirements for Manifest V3](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)

Edge：

- [Register as a Microsoft Edge extension developer](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/create-dev-account)
- [Publish a Microsoft Edge extension](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension)

Firefox：

- [Extensions and the add-on ID](https://extensionworkshop.com/documentation/develop/extensions-and-the-add-on-id/)
- [Manifest V3 migration guide](https://extensionworkshop.com/documentation/develop/manifest-v3-migration-guide/)
- [Signing and distributing your add-on](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)
- [Submitting an add-on](https://extensionworkshop.com/documentation/publish/submitting-an-add-on/)
- [Source code submission](https://extensionworkshop.com/documentation/publish/source-code-submission/)
- [Firefox built-in consent for data collection and transmission](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)
- [Creating an appealing add-on listing](https://extensionworkshop.com/documentation/develop/create-an-appealing-listing/)
- [Add-on Policies](https://extensionworkshop.com/documentation/publish/add-on-policies/)
- [Add-on Policies FAQ](https://extensionworkshop.com/documentation/publish/add-on-policies-faq/)
- [MDN: background](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background)
- [MDN: declarativeNetRequest](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/declarativeNetRequest)
- [MDN: browser_specific_settings](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings)

## 附录 B：待核实清单汇总

| 编号 | 事项 | 为什么重要 | 建议确认方式 |
| --- | --- | --- | --- |
| Q1 | 三商店账号是否已注册、主体类型、费用支付人 | 决定提交排期 | 产品/财务确认 |
| Q2 | Chrome/Edge 对“扩展内会员+外部支付”的具体审核口径 | 可能影响付费功能上架 | 查对应政策页/开发者支持 |
| Q3 | Chrome 商品详情是否强制 YouTube 视频 | 影响素材清单 | 控制台实际校验 |
| Q4 | Edge 是否需要宣传图/其他品牌素材 | 影响素材制作 | Partner Center 表单 |
| Q5 | Firefox 是否完全未实现 `offscreen` | 决定替代方案 | Firefox 真机 + MDN 兼容表 |
| Q6 | Firefox 事件页长任务保活与 `blob:` 下载 | 决定 Firefox 可行性 | F1–F4 原型验证 |
| Q7 | Firefox `data_collection_permissions` 中密钥的归类 | 影响安装提示与合规 | 对照官方 taxonomy + 法务 |
| Q8 | AMO 对会员/付费功能与测试密钥的要求 | 影响审核材料 | AMO 文档/审核备注沟通 |
| Q9 | `activeTab` 是否真的未使用、能否移除 | 影响权限最小化 | 工程确认 |
| Q10 | Cloudflare Workers/D1 的日志与数据保留策略 | 影响隐私政策 | 运维确认 |
| Q11 | 官网/隐私政策最终域名 | 影响提交链接 | 产品/运维 |
| Q12 | Firefox 最低支持版本（是否 ≥140） | 影响数据同意实现 | 产品决策 |
