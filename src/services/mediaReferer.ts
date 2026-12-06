/**
 * 为扩展发起的媒体请求补上当前标签页的 Referer / Origin。
 * 后台 Service Worker 的 fetch 默认不会带上页面来源，部分 CDN 会因此返回 403。
 */

export const MEDIA_REFERER_RULE_ID_BASE = 71001;
export const MEDIA_REFERER_RULE_ID_SPAN = 900;

export function ruleIdForHost(hostname: string): number {
  let hash = 2166136261;

  for (let i = 0; i < hostname.length; i += 1) {
    hash ^= hostname.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  return MEDIA_REFERER_RULE_ID_BASE + ((hash >>> 0) % MEDIA_REFERER_RULE_ID_SPAN);
}

export function pageOriginFromUrl(pageUrl: string): string | null {
  try {
    const page = new URL(pageUrl);
    if (page.protocol !== "http:" && page.protocol !== "https:") {
      return null;
    }
    return page.origin;
  } catch {
    return null;
  }
}

export function buildRefererSessionRule(
  mediaUrl: string,
  pageUrl: string
): chrome.declarativeNetRequest.Rule | null {
  try {
    const media = new URL(mediaUrl);
    const origin = pageOriginFromUrl(pageUrl);

    if (
      !origin ||
      (media.protocol !== "http:" && media.protocol !== "https:") ||
      !media.hostname
    ) {
      return null;
    }

    const referer = `${origin}/`;

    return {
      id: ruleIdForHost(media.hostname),
      priority: 1,
      action: {
        type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType,
        requestHeaders: [
          { header: "Referer", operation: "set" as chrome.declarativeNetRequest.HeaderOperation, value: referer },
          { header: "Origin", operation: "set" as chrome.declarativeNetRequest.HeaderOperation, value: origin },
        ],
      },
      condition: {
        requestDomains: [media.hostname],
        resourceTypes: [
          "xmlhttprequest" as chrome.declarativeNetRequest.ResourceType,
          "other" as chrome.declarativeNetRequest.ResourceType,
          "media" as chrome.declarativeNetRequest.ResourceType,
        ],
      },
    };
  } catch {
    return null;
  }
}

export async function ensureMediaRefererRule(
  mediaUrl: string,
  pageUrl: string | undefined
): Promise<void> {
  if (!pageUrl) return;

  const api = chrome.declarativeNetRequest;
  if (!api?.updateSessionRules) return;

  const rule = buildRefererSessionRule(mediaUrl, pageUrl);
  if (!rule) return;

  await api.updateSessionRules({
    removeRuleIds: [rule.id],
    addRules: [rule],
  });
}

export async function ensureMediaRefererRules(
  mediaUrls: string[],
  pageUrl: string | undefined
): Promise<void> {
  if (!pageUrl) return;

  const api = chrome.declarativeNetRequest;
  if (!api?.updateSessionRules) return;

  const byId = new Map<number, chrome.declarativeNetRequest.Rule>();

  for (const url of mediaUrls) {
    const rule = buildRefererSessionRule(url, pageUrl);
    if (rule) byId.set(rule.id, rule);
  }

  if (byId.size === 0) return;

  const rules = [...byId.values()];
  await api.updateSessionRules({
    removeRuleIds: rules.map((rule) => rule.id),
    addRules: rules,
  });
}
