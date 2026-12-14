/**
 * 命名规则解析（阶段 1 CORE-3）。
 *
 * 纯函数：不读写 chrome.storage，也不依赖 DOM。Background / 设置面板把
 * `namingRules`、`downloadFolder` 的原始存储值交给本模块解析。
 *
 * 解析顺序（C-D）：先用标签页顶层页面域名（`pageHost`）匹配，命中即停；
 * 未命中再用媒体域名（`mediaHost`）匹配。同轮精确/父域取最长，不跨轮比较
 * 长度。未命中任何规则 → 现有 `suggestedFilenameStem`。结果一律经
 * `cleanFilenameStem` 清洗，空结果回落 `"video"`；目录非法或为空时回落
 * `downloadFolder`，再回落默认目录。
 */
import {
  cleanFilenameStem,
  suggestedFilenameStem,
  stripPageTitleSuffix,
} from "../types/video";
import {
  DEFAULT_DOWNLOAD_FOLDER,
  normalizeDownloadFolder,
} from "./downloadPath";

// 目录归一化与默认目录与 CORE-4 的统一下载路径共用同一份实现。
export { DEFAULT_DOWNLOAD_FOLDER, normalizeDownloadFolder };

export const NAMING_RULES_STORAGE_KEY = "namingRules";
export const DOWNLOAD_FOLDER_STORAGE_KEY = "downloadFolder";
export const DEFAULT_FILENAME_STEM = "video";

export const NAMING_SOURCES = [
  "video-title",
  "page-title",
  "url",
  "template",
] as const;

export type NamingSource = (typeof NAMING_SOURCES)[number];

export const NAMING_VARIABLES = [
  "title",
  "pageTitle",
  "site",
  "date",
  "quality",
  "index",
] as const;

export type NamingVariable = (typeof NAMING_VARIABLES)[number];

export interface NamingRule {
  /** 精确或父域匹配（如 example.com 命中 a.example.com） */
  hostname: string;
  source: NamingSource;
  /** 仅 source === "template" 时参与解析 */
  template?: string;
  /** 覆盖 downloadFolder */
  folder?: string;
}

export interface NamingMeta {
  videoTitle?: string | null;
  pageTitle?: string;
  quality?: string | number;
  index?: number;
  /** {date} 的基准时间；缺省 Date.now() */
  now?: number;
  /** `chrome.storage.local.downloadFolder` 的原始值（规则 folder 未命中时使用） */
  downloadFolder?: unknown;
}

export interface ResolveNamingInput {
  /** `chrome.storage.local.namingRules` 的原始值 */
  rules?: unknown;
  /** 标签页顶层页面 URL；缺失/非 http(s) 时跳过第一轮 */
  pageUrl?: string | null;
  /** 媒体资源 URL */
  mediaUrl: string;
  meta?: NamingMeta;
}

export interface NamingResolution {
  stem: string;
  folder: string;
}

const TEMPLATE_PATTERN = /\{(title|pageTitle|site|date|quality|index)\}/g;

/** 归一化 hostname：小写、去端口/首尾点；非法值返回空串。 */
export function normalizeHostname(value: unknown): string {
  if (typeof value !== "string") return "";
  let host = value.trim().toLowerCase();
  if (!host) return "";

  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      return "";
    }
  }

  host = host.replace(/^\.+/, "").replace(/\.+$/, "").replace(/:\d+$/, "");
  if (!host || host.length > 253 || host.includes("..")) return "";
  if (!/^[a-z0-9\u00a1-\uffff._-]+$/.test(host)) return "";
  return host;
}

/** 过滤非法规则：空 hostname、未知 source 一律忽略。 */
export function normalizeNamingRules(value: unknown): NamingRule[] {
  if (!Array.isArray(value)) return [];

  const rules: NamingRule[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Partial<NamingRule>;
    const hostname = normalizeHostname(raw.hostname);
    const source = NAMING_SOURCES.includes(raw.source as NamingSource)
      ? (raw.source as NamingSource)
      : null;
    if (!hostname || !source) continue;

    const rule: NamingRule = { hostname, source };
    if (typeof raw.template === "string" && raw.template.trim()) {
      rule.template = raw.template;
    }
    const folder = normalizeDownloadFolder(raw.folder);
    if (folder) rule.folder = folder;
    rules.push(rule);
  }
  return rules;
}

/** 精确或父域匹配；同级取最长 hostname，等长取先出现者。 */
export function matchNamingRule(
  rules: readonly NamingRule[],
  hostname: unknown
): NamingRule | undefined {
  const host = normalizeHostname(hostname);
  if (!host) return undefined;

  let matched: NamingRule | undefined;
  for (const rule of rules) {
    const candidate = normalizeHostname(rule.hostname);
    if (!candidate) continue;
    if (host !== candidate && !host.endsWith(`.${candidate}`)) continue;
    if (!matched || candidate.length > matched.hostname.length) {
      matched = { ...rule, hostname: candidate };
    }
  }
  return matched;
}

/**
 * 两轮匹配（C-D）：pageHost 优先、命中即停；未命中再用 mediaHost。
 *
 * 同轮内由 `matchNamingRule` 取最长 hostname；两轮之间不比较长度。
 */
export function findNamingRule(input: {
  rules?: unknown;
  pageUrl?: string | null;
  mediaUrl?: string | null;
}): { rule?: NamingRule; pageHost: string; mediaHost: string } {
  const rules = normalizeNamingRules(input.rules);
  const pageHost = httpHostname(input.pageUrl);
  const mediaHost = httpHostname(input.mediaUrl);

  const pageRule = pageHost ? matchNamingRule(rules, pageHost) : undefined;
  const rule = pageRule ?? (mediaHost ? matchNamingRule(rules, mediaHost) : undefined);

  return { rule, pageHost, mediaHost };
}

/**
 * 只解析下载目录（任务创建时调用）。
 *
 * 规则 `folder` > `downloadFolder` > 默认目录；非法或空值逐级回落。
 */
export function resolveDownloadFolder(input: {
  rules?: unknown;
  pageUrl?: string | null;
  mediaUrl?: string | null;
  downloadFolder?: unknown;
}): string {
  const { rule } = findNamingRule(input);
  return (
    normalizeDownloadFolder(rule?.folder) ??
    normalizeDownloadFolder(input.downloadFolder) ??
    DEFAULT_DOWNLOAD_FOLDER
  );
}

/** 只接受 http(s) 页面/媒体地址；其它协议返回空串（跳过该轮）。 */
function httpHostname(url: unknown): string {
  if (typeof url !== "string" || !url.trim()) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return normalizeHostname(parsed.hostname);
  } catch {
    return "";
  }
}

function urlBasename(url: string): string {
  try {
    const part = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  } catch {
    return "";
  }
}

function formatDate(now: number): string {
  const date = new Date(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

interface NamingContext {
  mediaUrl: string;
  pageHost: string;
  mediaHost: string;
  meta: NamingMeta;
}

function templateVariables(context: NamingContext): Record<NamingVariable, string> {
  const { meta } = context;
  const now =
    typeof meta.now === "number" && Number.isFinite(meta.now)
      ? meta.now
      : Date.now();
  return {
    title: meta.videoTitle ?? "",
    pageTitle: meta.pageTitle ? stripPageTitleSuffix(meta.pageTitle) : "",
    // {site} 取 pageHost；页面不可用时回退媒体域名。
    site: context.pageHost || context.mediaHost,
    date: formatDate(now),
    quality: meta.quality === undefined ? "" : String(meta.quality),
    index: Number.isInteger(meta.index) ? String(meta.index) : "",
  };
}

/** 替换 `{title}` 等模板变量；缺失变量按空串处理，未知占位符保持原样。 */
export function applyNamingTemplate(
  template: string,
  variables: Partial<Record<NamingVariable, string | number | null | undefined>>
): string {
  return template.replace(TEMPLATE_PATTERN, (_match, name: NamingVariable) => {
    const value = variables[name];
    return value === undefined || value === null ? "" : String(value);
  });
}

function ruleStemFor(rule: NamingRule, context: NamingContext): string {
  switch (rule.source) {
    case "video-title":
      return cleanFilenameStem(context.meta.videoTitle);
    case "page-title":
      return cleanFilenameStem(
        stripPageTitleSuffix(context.meta.pageTitle ?? "")
      );
    case "url":
      return cleanFilenameStem(urlBasename(context.mediaUrl));
    case "template":
      return cleanFilenameStem(
        applyNamingTemplate(rule.template ?? "", templateVariables(context))
      );
  }
}

/** 解析文件名主体与下载目录；命中规则后不再借用默认命名链。 */
export function resolveNaming(input: ResolveNamingInput): NamingResolution {
  const { stem, folder } = resolveNamingDetails(input);
  return { stem, folder };
}

export interface NamingResolutionDetails extends NamingResolution {
  /** 规则产出的名字；未命中或清洗后为空时为空串。 */
  ruleStem: string;
  /** C-D 默认建议名（不含规则产出），已清洗并保证非空。 */
  fallbackStem: string;
}

/**
 * 与 `resolveNaming` 同口径，额外暴露「规则产出」与「默认建议名」，
 * 供 C-B 区分建议名/手动名：`filenameStemIsSuggested` 为 true 时
 * 规则产出优先、前端建议名兜底；为 false 时忽略规则产出。
 */
export function resolveNamingDetails(
  input: ResolveNamingInput
): NamingResolutionDetails {
  const mediaUrl =
    typeof input.mediaUrl === "string" ? input.mediaUrl.trim() : "";
  const meta = input.meta ?? {};
  const { rule, pageHost, mediaHost } = findNamingRule({
    rules: input.rules,
    pageUrl: input.pageUrl,
    mediaUrl,
  });

  const context: NamingContext = { mediaUrl, pageHost, mediaHost, meta };
  const ruleStem = rule ? cleanFilenameStem(ruleStemFor(rule, context)) : "";
  const fallbackStem =
    cleanFilenameStem(
      suggestedFilenameStem({
        url: mediaUrl,
        videoTitle: meta.videoTitle,
        filenamePageTitle: meta.pageTitle,
      })
    ) || DEFAULT_FILENAME_STEM;

  return {
    // 命中规则后即使产出为空也回落内置默认名；未命中才走默认建议链。
    stem: rule ? ruleStem || DEFAULT_FILENAME_STEM : fallbackStem,
    ruleStem,
    fallbackStem,
    folder:
      normalizeDownloadFolder(rule?.folder) ??
      normalizeDownloadFolder(meta.downloadFolder) ??
      DEFAULT_DOWNLOAD_FOLDER,
  };
}
