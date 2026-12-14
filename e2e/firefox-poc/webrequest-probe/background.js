/**
 * Firefox 能力探测：webRequest 阻断（需 manifest 声明 webRequest 权限）。
 * 该扩展只用于能力矩阵，不进入产品构建。
 */
const SERVER = "http://127.0.0.1:18090";

function report(event, data) {
  fetch(`${SERVER}/__poc/log`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ t: Date.now(), bootId: "cap", event, data }),
    keepalive: true,
  }).catch(() => {});
}

report("webrequest-probe-boot", {
  webRequest: typeof chrome.webRequest,
  manifest: chrome.runtime.getManifest().permissions,
});
const seen = [];
try {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => { seen.push(details.url); },
    { urls: ["<all_urls>"] }
  );
} catch (error) {
  report("webrequest-observe-error", { error: String(error) });
}
setTimeout(async () => {
  const all = await chrome.permissions.getAll().catch((error) => ({ error: String(error) }));
  report("webrequest-seen", { seen: seen.slice(-50), permissions: all });
}, 2500);

let blockingInstalled = false;
try {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details.url.includes("/should-block")) return { cancel: true };
      return {};
    },
    { urls: ["<all_urls>"] },
    ["blocking"]
  );
  blockingInstalled = true;
} catch (error) {
  report("webrequest-probe-error", { blockingInstalled, error: String(error) });
}

async function probe() {
  const allowed = await fetch(`${SERVER}/__echo?probe=allowed`)
    .then((response) => response.json())
    .then(() => true, (error) => String(error));
  const blocked = await fetch(`${SERVER}/should-block?t=${Date.now()}`, { cache: "no-store" })
    .then(() => false, (error) => {
      // 被 webRequest 取消时 fetch 抛 TypeError
      return /NetworkError|TypeError|aborted/i.test(String(error)) ? "blocked" : String(error);
    });
  report("webrequest-probe", { blockingInstalled, allowed, blocked });
}

setTimeout(() => void probe(), 500);
