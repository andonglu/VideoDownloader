/**
 * Firefox MV3 后台事件页入口（PoC）。
 *
 * Firefox 没有 chrome.offscreen，但 MV3 后台页本身带 DOM，因此把
 * offscreen 媒体流水线直接加载进后台页，并通过 mediaRuntime 的本地
 * 传输层与 background 逻辑互通。
 */
import { enableLocalMediaRuntime } from "../services/mediaRuntime";
import { installPocTelemetry } from "./pocTelemetry";

// 必须先启用本地运行时，再加载 background：background 模块顶部的
// hydrateDownloadTasks() 会立即探测 offscreen 上下文。
enableLocalMediaRuntime();

void import("../background").then(async (background) => {
  installPocTelemetry({
    setLicense: async (tier) => {
      await background.resetLicenseStateForTests(
        tier
          ? {
              key: "poc-firefox-local",
              tier,
              expiresAt: null,
              lastVerifiedAt: Date.now(),
            }
          : null
      );
    },
    mediaDebug: (tabId) => background.pocMediaDebug(tabId),
  });

  // 动态加载让 background 先完成消息处理器注册，再挂载媒体运行时。
  await import("../offscreen");
}).catch((error) => {
  console.error("Firefox 媒体运行时加载失败", error);
});
