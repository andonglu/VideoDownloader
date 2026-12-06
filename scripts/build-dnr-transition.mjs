// Build a standalone, same-ID transition artifact; never feed this into dist.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const [output, version] = process.argv.slice(2);
if (!output || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? "") ||
    version.split(".").some((part) => Number(part) > 65535)) {
  throw new Error("用法：node scripts/build-dnr-transition.mjs <全新输出目录> <介于旧版和正式新版之间的四段版本，如 0.3.0.1>");
}
const source = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const dir = resolve(output);
const dist = fileURLToPath(new URL("../dist", import.meta.url));
const fromDist = relative(dist, dir);
if (!fromDist || (!isAbsolute(fromDist) && fromDist !== ".." && !fromDist.startsWith(`..${sep}`))) {
  throw new Error("过渡包不得输出到正式构建目录 dist");
}
await mkdir(dir);
const manifest = {
  manifest_version: 3,
  name: source.name,
  version,
  ...(source.key ? { key: source.key } : {}),
  description: "One-time cleanup of obsolete media session rules. No website access.",
  permissions: ["declarativeNetRequest"],
  action: { default_popup: "cleanup.html" },
};
await Promise.all([
  writeFile(resolve(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" }),
  writeFile(resolve(dir, "cleanup.html"), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>旧媒体规则清理</title>
<p id="status" role="status">正在检查旧规则；请保持此窗口开启。</p><script src="cleanup.js"></script></html>`, { flag: "wx" }),
  writeFile(resolve(dir, "cleanup.js"), `const status = document.querySelector("#status");

function isLegacyRule(rule) {
  const { action, condition } = rule;
  if (rule.priority !== 1 || action.type !== "modifyHeaders" ||
      Object.keys(action).sort().join() !== "requestHeaders,type" ||
      Object.keys(condition).sort().join() !== "requestDomains,resourceTypes" ||
      condition.requestDomains.length !== 1 ||
      [...condition.resourceTypes].sort().join() !== "media,other,xmlhttprequest" ||
      action.requestHeaders.length !== 2) return false;

  const [host] = condition.requestDomains;
  let hash = 2166136261;
  for (let i = 0; i < host.length; i++) hash = Math.imul(hash ^ host.charCodeAt(i), 16777619);
  if (rule.id !== 71001 + ((hash >>> 0) % 900)) return false;

  const origin = action.requestHeaders.find(({ header }) => header.toLowerCase() === "origin");
  const referer = action.requestHeaders.find(({ header }) => header.toLowerCase() === "referer");
  if (origin?.operation !== "set" || referer?.operation !== "set") return false;
  try {
    const url = new URL(origin.value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      url.origin === origin.value && referer.value === url.origin + "/";
  } catch {
    return false;
  }
}

(async () => {
  try {
    const api = chrome.declarativeNetRequest;
    const ids = (await api.getSessionRules()).filter(isLegacyRule).map(({ id }) => id);
    if (ids.length) await api.updateSessionRules({ removeRuleIds: ids });
    if ((await api.getSessionRules()).some(isLegacyRule)) throw new Error("旧规则仍存在");
    status.dataset.result = "ok";
    status.textContent = "已确认没有遗留媒体规则（本次删除 " + ids.length + " 条）。可以更新到不带 DNR 权限的正式版本。";
  } catch {
    status.dataset.result = "error";
    status.textContent = "未能确认旧规则已清理。请勿升级到正式版本；重新打开本窗口重试。";
  }
})();\n`, { flag: "wx" }),
]);
console.log(dir);
