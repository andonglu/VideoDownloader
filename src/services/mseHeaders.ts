/**
 * MSE 分片的请求头改写规则（declarativeNetRequest 会话规则，V0.4.1）。
 *
 * 扩展自身（Service Worker / Offscreen）发出的 fetch 不带页面 Referer/Origin，
 * 而 MSE 站点的媒体 CDN 通常据此防盗链返回 403/412。MV3 不能用阻塞式 webRequest
 * 改写自己的请求头，只能安装会话规则，并限定「目标主机 + 扩展发起 + xmlhttprequest」，
 * 避免影响页面自身的请求（原型实测不限定 initiatorDomains 会泄漏到页面）。
 *
 * 规则按 `origin|hostname` 键做引用计数：探测与下载任务各自 acquire/release，
 * 互不删除对方的规则；同键多次 acquire 只安装一次。
 */

export interface MseHeaderRuleEntry {
  /** 媒体 URL 的主机名；DNR 的 requestDomains 不接受端口 */
  hostname: string;
  /** 页面 origin：Referer 取 `origin + "/"`，Origin 取 origin */
  origin: string;
}

export type ReleaseMseHeaderRules = () => Promise<void>;

const refCounts = new Map<string, number>();

function ruleKey(entry: MseHeaderRuleEntry): string {
  return `${entry.origin}|${entry.hostname}`;
}

/** FNV-1a 32 位散列取正整数作为规则 id；0 改为 1 以避开保留值 */
export function mseRuleId(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193) >>> 0;
  }
  const id = hash & 0x7fffffff;
  return id === 0 ? 1 : id;
}

/** 规则的字面量形态；@types/chrome 以字符串 enum 描述，仅在调用 API 时转换 */
interface MseHeaderRule {
  id: number;
  priority: 1;
  action: {
    type: "modifyHeaders";
    requestHeaders: { header: "Referer" | "Origin"; operation: "set"; value: string }[];
  };
  condition: {
    requestDomains: string[];
    initiatorDomains: string[];
    resourceTypes: "xmlhttprequest"[];
  };
}

function buildRule(entry: MseHeaderRuleEntry, extensionId: string): MseHeaderRule {
  return {
    id: mseRuleId(ruleKey(entry)),
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Referer", operation: "set", value: `${entry.origin}/` },
        { header: "Origin", operation: "set", value: entry.origin },
      ],
    },
    condition: {
      requestDomains: [entry.hostname],
      initiatorDomains: [extensionId],
      resourceTypes: ["xmlhttprequest"],
    },
  };
}

function toChromeRules(rules: MseHeaderRule[]): chrome.declarativeNetRequest.Rule[] {
  return rules as unknown as chrome.declarativeNetRequest.Rule[];
}

/**
 * 为给定主机安装补头规则，返回幂等的 release。
 * `chrome.declarativeNetRequest` 不存在（单元测试环境）时为空操作。
 */
export async function acquireMseHeaderRules(
  entries: MseHeaderRuleEntry[]
): Promise<ReleaseMseHeaderRules> {
  const dnr = globalThis.chrome?.declarativeNetRequest;
  if (!dnr) return async () => {};

  const extensionId = globalThis.chrome.runtime?.id ?? "";
  const unique = new Map<string, MseHeaderRuleEntry>();
  for (const entry of entries) unique.set(ruleKey(entry), entry);

  const addRules: MseHeaderRule[] = [];
  for (const [key, entry] of unique) {
    const count = refCounts.get(key) ?? 0;
    refCounts.set(key, count + 1);
    if (count === 0) addRules.push(buildRule(entry, extensionId));
  }
  if (addRules.length > 0) {
    try {
      await dnr.updateSessionRules({ addRules: toChromeRules(addRules) });
    } catch (error) {
      // 安装失败：回滚计数，避免下次 acquire 误以为规则已存在
      for (const key of unique.keys()) {
        const count = refCounts.get(key) ?? 0;
        if (count <= 1) refCounts.delete(key);
        else refCounts.set(key, count - 1);
      }
      throw error;
    }
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    const removeRuleIds: number[] = [];
    for (const key of unique.keys()) {
      const count = (refCounts.get(key) ?? 0) - 1;
      if (count <= 0) {
        refCounts.delete(key);
        removeRuleIds.push(mseRuleId(key));
      } else {
        refCounts.set(key, count);
      }
    }
    if (removeRuleIds.length > 0) await dnr.updateSessionRules({ removeRuleIds });
  };
}

/** 测试用：清空引用计数 */
export function resetMseHeaderRulesForTests(): void {
  refCounts.clear();
}
