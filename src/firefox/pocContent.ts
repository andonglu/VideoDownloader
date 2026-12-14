/**
 * Firefox PoC 页面桥：把测试页的 postMessage 命令转成扩展消息。
 * 仅由 Firefox 构建的 manifest 注入，不影响 Chromium 内容脚本。
 */
type PocCommand = {
  __pocCommand?: boolean;
  id?: string;
  type?: string;
  [key: string]: unknown;
};

window.addEventListener("message", (event: MessageEvent<PocCommand>) => {
  const data = event.data;
  if (event.source !== window || !data || data.__pocCommand !== true) return;
  if (typeof data.type !== "string" || !data.type.startsWith("POC_")) return;

  const { __pocCommand: _ignored, id, ...payload } = data;
  void chrome.runtime.sendMessage(payload).then(
    (result) => window.postMessage({ __pocResult: true, id, result }, "*"),
    (error: unknown) => window.postMessage({ __pocResult: true, id, result: { ok: false, error: String(error) } }, "*")
  );
});
