/**
 * 命名与保存位置设置的纯逻辑（阶段 1，FE-3 / C-C / C-D）。
 *
 * 不读写 chrome.storage、不碰 DOM：设置面板把规则草稿与当前页信息交给
 * 本模块，换取预览、校验结果；存储写入由组件负责。
 */
import { cleanFilenameStem } from "../types/video";
import { buildDownloadPath } from "./downloadPath";
import {
  DEFAULT_FILENAME_STEM,
  findNamingRule,
  matchNamingRule,
  normalizeDownloadFolder,
  normalizeHostname,
  normalizeNamingRules,
  resolveNamingDetails,
  type NamingRule,
  type NamingSource,
} from "./namingRules";
import { t } from "./uiI18n";

/** 手动名示例：仅用于说明「规则只改目录，不改文件名」。 */
export const MANUAL_NAME_SAMPLE = "my-video";

export interface NamingPreviewInput {
  rules?: unknown;
  /** 当前播放页 URL；不可用时跳过第一轮。 */
  pageUrl?: string | null;
  /** 示例媒体 URL；缺省回落到页面 URL。 */
  mediaUrl?: string | null;
  videoTitle?: string;
  pageTitle?: string;
  /** 已保存 / 待保存的下载目录。 */
  downloadFolder?: unknown;
  manualStem?: string;
}

export interface NamingPreview {
  pageHost: string;
  mediaHost: string;
  /** 命中的规则域名；未命中为空串。 */
  ruleHostname: string;
  /** page=播放页域名命中；media=媒体域名回退命中；none=未命中。 */
  matchedStage: "page" | "media" | "none";
  /** 建议名经规则后的最终文件名主体。 */
  suggestedStem: string;
  /** 规则产出为空（模板全为非法字符等）而回落默认名。 */
  stemFallback: boolean;
  manualStem: string;
  folder: string;
  /** 建议名的完整路径示例（folder/stem.mp4）。 */
  suggestedPath: string;
  /** 手动名的完整路径示例：目录随规则，文件名保持不变。 */
  manualPath: string;
  rulesCount: number;
}

/** 按 C-D 两轮口径生成设置面板的示例预览。 */
export function buildNamingPreview(input: NamingPreviewInput): NamingPreview {
  const rules = normalizeNamingRules(input.rules);
  const pageUrl = typeof input.pageUrl === "string" ? input.pageUrl : "";
  const mediaUrl =
    typeof input.mediaUrl === "string" && input.mediaUrl.trim()
      ? input.mediaUrl.trim()
      : pageUrl;

  const { rule, pageHost, mediaHost } = findNamingRule({
    rules,
    pageUrl,
    mediaUrl,
  });
  const pageRule = pageHost ? matchNamingRule(rules, pageHost) : undefined;
  const matchedStage: NamingPreview["matchedStage"] = pageRule
    ? "page"
    : rule
      ? "media"
      : "none";

  const details = resolveNamingDetails({
    rules,
    pageUrl,
    mediaUrl,
    meta: {
      videoTitle: input.videoTitle,
      pageTitle: input.pageTitle,
      downloadFolder: input.downloadFolder,
    },
  });
  const manualStem = cleanFilenameStem(input.manualStem) || MANUAL_NAME_SAMPLE;

  return {
    pageHost,
    mediaHost,
    ruleHostname: rule?.hostname ?? "",
    matchedStage,
    suggestedStem: details.stem,
    stemFallback: Boolean(rule) && !details.ruleStem,
    manualStem,
    folder: details.folder,
    suggestedPath: buildDownloadPath({ folder: details.folder, stem: details.stem, ext: "mp4" }),
    manualPath: buildDownloadPath({ folder: details.folder, stem: manualStem, ext: "mp4" }),
    rulesCount: rules.length,
  };
}

export interface NamingRuleDraft {
  hostname: string;
  source: NamingSource;
  template: string;
  folder: string;
}

export interface NamingRuleDraftErrors {
  hostname?: string;
  template?: string;
  folder?: string;
}

export interface NamingRuleDraftResult {
  /** 校验通过时可直接写入存储的规则。 */
  rule?: NamingRule;
  errors: NamingRuleDraftErrors;
}

/** 校验新增规则草稿：非法输入就地提示，调用方不得写存储。 */
export function validateNamingRuleDraft(
  draft: NamingRuleDraft
): NamingRuleDraftResult {
  const errors: NamingRuleDraftErrors = {};
  const hostname = normalizeHostname(draft.hostname);
  if (!hostname) {
    errors.hostname = t(
      "请输入有效域名，如 example.com",
      "Enter a valid domain, e.g. example.com"
    );
  }

  const template = draft.template.trim();
  if (draft.source === "template" && !template) {
    errors.template = t(
      "请填写模板，可用 {title} {pageTitle} {site} {date} {quality} {index}",
      "Enter a template, e.g. {pageTitle}-{date}"
    );
  }

  const folderInput = draft.folder.trim();
  const folder = folderInput ? normalizeDownloadFolder(folderInput) : null;
  if (folderInput && !folder) {
    errors.folder = t(
      "目录需为下载目录内的相对路径，如 Movies/StreamSnag",
      "Folder must be a relative path under Downloads, e.g. Movies/StreamSnag"
    );
  }

  if (errors.hostname || errors.template || errors.folder) return { errors };

  const rule: NamingRule = { hostname, source: draft.source };
  if (draft.source === "template") rule.template = template;
  if (folder) rule.folder = folder;
  return { rule, errors };
}

/** 下载目录输入校验：仅接受相对路径，空值与非法值都返回错误提示。 */
export function parseDownloadFolderInput(value: string): {
  folder?: string;
  error?: string;
} {
  const folder = normalizeDownloadFolder(value ?? "");
  if (!folder) {
    return {
      error: t(
        "请输入下载目录内的相对路径，如 VideoDownloader",
        "Enter a relative path under Downloads, e.g. VideoDownloader"
      ),
    };
  }
  return { folder };
}

/** 规则来源的中文标签。 */
export function namingSourceLabel(source: NamingSource): string {
  switch (source) {
    case "video-title":
      return t("视频标题", "Video title");
    case "page-title":
      return t("页面标题", "Page title");
    case "url":
      return t("媒体地址", "Media URL");
    case "template":
      return t("模板", "Template");
  }
}

/** 规则在预览中的一行说明，便于用户核对命中原因。 */
export function describeNamingMatch(preview: NamingPreview): string {
  if (preview.matchedStage === "page") {
    return t(`播放页域名 ${preview.ruleHostname} 命中`);
  }
  if (preview.matchedStage === "media") {
    return t(`播放页域名未命中，回退媒体域名 ${preview.ruleHostname}`);
  }
  return preview.rulesCount > 0
    ? t("当前示例未命中任何规则，使用默认命名")
    : t("尚未添加规则，使用默认命名");
}

/** 规则产出为空时的补充说明。 */
export function namingStemFallbackHint(): string {
  return t(
    `规则产出为空或全为非法字符，已回落到默认名 ${DEFAULT_FILENAME_STEM}。`
  );
}
