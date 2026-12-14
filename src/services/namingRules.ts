/**
 * 命名规则解析（阶段 1 CORE-3）。
 *
 * 纯函数：不读写 chrome.storage，也不依赖 DOM。Background / 设置面板把
 * `namingRules`、`downloadFolder` 的原始存储值交给本模块解析。
 *
 * 解析顺序（C-D）：最长 hostname 匹配 → 规则 source；未命中 → 现有
 * `suggestedFilenameStem`。结果一律经 `cleanFilenameStem` 清洗，空结果回落
 * `"video"`；目录非法或为空时回落 `downloadFolder`，再回落默认目录。
 */
import {
  cleanFilenameStem,
  suggestedFilenameStem,
  stripPageTitleSuffix,
} from "../types/video";

export const NAMING_RULES_STORAGE_KEY = "namingRules";
export const DOWNLOAD_FOLDER_STORAGE_KEY = "downloadFolder";
export const DEFAULT_DOWNLOAD_FOLDER = "VideoDownloader";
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

export interface NamingContext {
  url: string;
  /** 页面 hostname；缺省从 url 推导 */
  hostname?: string;
  videoTitle?: string | null;
  pageTitle?: string;
  quality?: string | number;
  index?: number;
  /** {date} 的基准时间；缺省 Date.now() */
  now?: number;
}

export interface ResolveNamingInput extends NamingContext {
  /** `chrome.storage.local.namingRules` 的原始值 */
  rules?: unknown;
  /** `chrome.storage.local.downloadFolder` 的原始值 */
  downloadFolder?: unknown;
}

export interface NamingResolution {
  stem: string;
  folder: string;
}

const ILLEGAL_FOLDER_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/;

const TEMPLATE_PATTERN = /\{(title|pageTitle|site|date|quality|index)\}/g;

const MAX_FOLDER_LENGTH = 512;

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
 * 目录归一化：仅接受 Downloads 下的相对子目录。
 * 绝对路径、盘符、`..`、非法字符与空值返回 null（由调用方回落默认目录）。
 */
export function normalizeDownloadFolder(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  if (/^[\\/]/.test(trimmed) || /^[a-zA-Z]:/.test(trimmed)) return null;
  if (ILLEGAL_FOLDER_CHARS.test(trimmed)) return null;

  const segments = trimmed.split(/[\\/]+/);
  const cleaned: string[] = [];
  for (const segment of segments) {
    const part = segment.trim().replace(/^[. ]+/, "").replace(/[. ]+$/, "");
    if (!part || part === "." || part === "..") return null;
    cleaned.push(part);
  }

  const folder = cleaned.join("/");
  return folder.length > MAX_FOLDER_LENGTH ? null : folder;
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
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

function templateVariables(context: NamingContext): Record<NamingVariable, string> {
  const now =
    typeof context.now === "number" && Number.isFinite(context.now)
      ? context.now
      : Date.now();
  return {
    title: context.videoTitle ?? "",
    pageTitle: context.pageTitle ? stripPageTitleSuffix(context.pageTitle) : "",
    site: normalizeHostname(context.hostname) || safeHostname(context.url),
    date: formatDate(now),
    quality: context.quality === undefined ? "" : String(context.quality),
    index: Number.isInteger(context.index) ? String(context.index) : "",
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

function ruleStem(rule: NamingRule, context: NamingContext): string {
  switch (rule.source) {
    case "video-title":
      return cleanFilenameStem(context.videoTitle);
    case "page-title":
      return cleanFilenameStem(stripPageTitleSuffix(context.pageTitle ?? ""));
    case "url":
      return cleanFilenameStem(urlBasename(context.url));
    case "template":
      return cleanFilenameStem(
        applyNamingTemplate(rule.template ?? "", templateVariables(context))
      );
  }
}

/** 解析文件名主体与下载目录；命中规则后不再借用默认命名链。 */
export function resolveNaming(input: ResolveNamingInput): NamingResolution {
  const hostname = normalizeHostname(input.hostname) || safeHostname(input.url);
  const rule = matchNamingRule(normalizeNamingRules(input.rules), hostname);

  const rawStem = rule
    ? ruleStem(rule, input)
    : suggestedFilenameStem({
        url: input.url,
        videoTitle: input.videoTitle,
        filenamePageTitle: input.pageTitle,
      });

  return {
    stem: cleanFilenameStem(rawStem) || DEFAULT_FILENAME_STEM,
    folder:
      normalizeDownloadFolder(rule?.folder) ??
      normalizeDownloadFolder(input.downloadFolder) ??
      DEFAULT_DOWNLOAD_FOLDER,
  };
}
