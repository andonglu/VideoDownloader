# Video Downloader

基于 TypeScript + React + Vite + CRXJS 的
Manifest V3 浏览器视频下载扩展。

支持 Chrome / Edge。

## 当前版本

V0.2.3 —— HLS 分片下载（TS / fMP4）与下载任务管理。

## 功能

### 资源检测（V0.1.1）

- [x] 检测 video 标签
- [x] Performance API 资源检测
- [x] MP4 / WebM / HLS / DASH 类型识别
- [x] URL 标准化和资源去重
- [x] 多检测来源合并
- [x] 视频分辨率识别
- [x] 视频时长识别
- [x] Performance API 文件大小估算
- [x] HEAD / Range 文件大小查询
- [x] 按 Tab 隔离资源
- [x] SPA 页面切换处理
- [x] Content Script 实时上报
- [x] Popup 实时更新
- [x] chrome.downloads 直链下载（MP4 / WebM）

### HLS 播放列表解析（V0.2.1）

- [x] M3U8 获取、解析与按 Tab 缓存
- [x] Master / Media Playlist 区分
- [x] EXTINF / EXT-X-TARGETDURATION / MEDIA-SEQUENCE / ENDLIST

### 清晰度选择与分片列表（V0.2.2）

- [x] Master Playlist 清晰度列表与自动选择（最高码率，
      跳过 I-Frame-only 变体）
- [x] 按选中的 Variant 获取子播放列表
- [x] 展示分片序号、时长、URI
- [x] 展示加密信息（EXT-X-KEY）与初始化段（EXT-X-MAP）
- [x] 展示字节范围（EXT-X-BYTERANGE）

### 分片下载（V0.2.3）

- [x] TS 分片下载
- [x] fMP4 分片下载（初始化段 + 媒体分片）
- [x] BYTERANGE：发送 Range 请求，服务器忽略时本地裁剪兜底
- [x] 并发下载（默认 4）与失败重试（默认 3 次，线性退避）
- [x] 下载进度、字节数与重试次数展示
- [x] 暂停 / 继续 / 取消
- [x] 失败恢复（只补下未完成分片）
- [x] 任务在 Offscreen Document 中执行，
      避免 Service Worker 空闲挂起导致下载中断

## 已知限制

- 分片下载完成后**仅在内存中按序保存**，
  尚未合并与落盘，不生成可播放文件。合并、封装与完整性验证
  在 V0.2.4 规划中。
- 加密分片（EXT-X-KEY / AES-128）目前仅展示信息，未做解密。
- 不绕过 DRM 或访问控制。

## 文件大小说明

- known：通过 HTTP HEAD / Range 获得可靠总大小
- estimated：Performance API 估算
- unknown：无法获取

## 开发

```powershell
npm install
npm run typecheck
npm run test
npm run build
```

端到端验收脚本位于 `e2e/`，需先 `npm run build`，再运行：

```powershell
node e2e/v023c.mjs
```

## 安装

1. 打开 edge://extensions 或 chrome://extensions
2. 开启开发者模式
3. 加载 dist 文件夹

修改代码后重新构建，并重新加载扩展。

## 路线图

- V0.2.4：TS / fMP4 分片合并、文件封装与落盘、完整性验证
