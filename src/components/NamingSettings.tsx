/**
 * 「命名与保存位置」设置块（阶段 1，FE-3 / C-C / C-D）。
 *
 * 规则列表、示例预览、下载目录都由本组件读写 `chrome.storage.local`；
 * 预览与校验的纯逻辑在 `services/namingPreview.ts`，非法输入只就地提示，
 * 不写入存储。
 */
import { useEffect, useMemo, useState } from "react";

import {
  DOWNLOAD_FOLDER_STORAGE_KEY,
  NAMING_RULES_STORAGE_KEY,
  NAMING_SOURCES,
  normalizeDownloadFolder,
  normalizeNamingRules,
  normalizeHostname,
  type NamingRule,
  type NamingSource,
} from "../services/namingRules";
import { DEFAULT_DOWNLOAD_FOLDER } from "../services/downloadPath";
import {
  buildNamingPreview,
  describeNamingMatch,
  namingSourceLabel,
  namingStemFallbackHint,
  parseDownloadFolderInput,
  validateNamingRuleDraft,
  type NamingRuleDraft,
  type NamingRuleDraftErrors,
} from "../services/namingPreview";
import { t } from "../services/uiI18n";

export interface NamingSettingsProps {
  /** 当前播放页 URL；不可用时跳过第一轮匹配。 */
  pageUrl: string;
  pageTitle?: string;
  videoTitle?: string;
  /** 当前页已检测到的媒体地址，用于预览与媒体域名对照。 */
  mediaUrls?: string[];
  /** 单测 / 调试用初值；真实环境以 `chrome.storage.local` 为准。 */
  initialRules?: NamingRule[];
  initialFolder?: string;
  initialExpanded?: boolean;
}

const EMPTY_DRAFT: NamingRuleDraft = {
  hostname: "",
  source: "page-title",
  template: "{pageTitle}-{date}",
  folder: "",
};

function hasStorage(): boolean {
  return typeof chrome !== "undefined" && !!chrome.storage?.local;
}

function mediaHostsOf(urls: readonly string[]): string[] {
  const hosts: string[] = [];
  for (const url of urls) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      const host = normalizeHostname(parsed.hostname);
      if (host && !hosts.includes(host)) hosts.push(host);
    } catch {
      // 非法地址忽略
    }
  }
  return hosts;
}

export function NamingSettings({
  pageUrl,
  pageTitle,
  videoTitle,
  mediaUrls = [],
  initialRules = [],
  initialFolder = DEFAULT_DOWNLOAD_FOLDER,
  initialExpanded = false,
}: NamingSettingsProps) {
  const [rules, setRules] = useState<NamingRule[]>(initialRules);
  const [folder, setFolder] = useState(initialFolder);
  const [folderDraft, setFolderDraft] = useState(initialFolder);
  const [draft, setDraft] = useState<NamingRuleDraft>(EMPTY_DRAFT);
  const [ruleErrors, setRuleErrors] = useState<NamingRuleDraftErrors>({});
  const [ruleMessage, setRuleMessage] = useState("");
  const [folderError, setFolderError] = useState("");
  const [folderMessage, setFolderMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!hasStorage()) return;
    let cancelled = false;
    void chrome.storage.local
      .get([NAMING_RULES_STORAGE_KEY, DOWNLOAD_FOLDER_STORAGE_KEY])
      .then(
        (stored) => {
          if (cancelled) return;
          const loadedRules = normalizeNamingRules(stored[NAMING_RULES_STORAGE_KEY]);
          const loadedFolder =
            normalizeDownloadFolder(stored[DOWNLOAD_FOLDER_STORAGE_KEY]) ??
            DEFAULT_DOWNLOAD_FOLDER;
          setRules(loadedRules);
          setFolder(loadedFolder);
          setFolderDraft(loadedFolder);
        },
        () => {
          if (!cancelled) setRuleMessage(t("无法读取命名设置。", "Failed to read naming settings."));
        }
      );
    return () => {
      cancelled = true;
    };
  }, []);

  const pageHost = normalizeHostname(pageUrl);
  const mediaHosts = useMemo(() => mediaHostsOf(mediaUrls), [mediaUrls]);
  const sampleMediaUrl = useMemo(() => {
    const http = mediaUrls.find((url) => /^https?:\/\//i.test(url));
    return http ?? pageUrl;
  }, [mediaUrls, pageUrl]);

  const preview = buildNamingPreview({
    rules,
    pageUrl,
    mediaUrl: sampleMediaUrl,
    pageTitle,
    videoTitle,
    downloadFolder: folder,
  });

  const persistRules = async (next: NamingRule[]): Promise<boolean> => {
    if (!hasStorage()) return true;
    try {
      await chrome.storage.local.set({ [NAMING_RULES_STORAGE_KEY]: next });
      return true;
    } catch {
      return false;
    }
  };

  const addRule = async () => {
    if (busy) return;
    const result = validateNamingRuleDraft(draft);
    setRuleErrors(result.errors);
    if (!result.rule) return;
    const next = [...rules, result.rule];
    setBusy(true);
    const saved = await persistRules(next);
    setBusy(false);
    if (!saved) {
      setRuleMessage(t("无法保存命名规则，请重试。", "Failed to save naming rules. Try again."));
      return;
    }
    setRules(next);
    setDraft({ ...EMPTY_DRAFT, source: draft.source });
    setRuleMessage(t("已添加命名规则。", "Naming rule added."));
  };

  const removeRule = async (index: number) => {
    if (busy) return;
    const next = rules.filter((_, position) => position !== index);
    setBusy(true);
    const saved = await persistRules(next);
    setBusy(false);
    if (!saved) {
      setRuleMessage(t("无法删除命名规则，请重试。", "Failed to delete the naming rule. Try again."));
      return;
    }
    setRules(next);
    setRuleMessage(t("已删除命名规则。", "Naming rule removed."));
  };

  const saveFolder = async () => {
    if (busy) return;
    const parsed = parseDownloadFolderInput(folderDraft);
    if (!parsed.folder) {
      setFolderError(parsed.error ?? "");
      setFolderMessage("");
      return;
    }
    setFolderError("");
    if (hasStorage()) {
      setBusy(true);
      try {
        await chrome.storage.local.set({ [DOWNLOAD_FOLDER_STORAGE_KEY]: parsed.folder });
      } catch {
        setBusy(false);
        setFolderMessage(t("无法保存下载目录，请重试。", "Failed to save the download folder. Try again."));
        return;
      }
      setBusy(false);
    }
    setFolder(parsed.folder);
    setFolderDraft(parsed.folder);
    setFolderMessage(t("已保存下载目录。", "Download folder saved."));
  };

  const restoreDefaultFolder = async () => {
    if (busy) return;
    setFolderError("");
    if (hasStorage()) {
      setBusy(true);
      try {
        await chrome.storage.local.remove(DOWNLOAD_FOLDER_STORAGE_KEY);
      } catch {
        setBusy(false);
        setFolderMessage(t("无法恢复默认目录，请重试。", "Failed to reset the folder. Try again."));
        return;
      }
      setBusy(false);
    }
    setFolder(DEFAULT_DOWNLOAD_FOLDER);
    setFolderDraft(DEFAULT_DOWNLOAD_FOLDER);
    setFolderMessage(t("已恢复默认下载目录。", "Default download folder restored."));
  };

  const changeDraft = (patch: Partial<NamingRuleDraft>) => {
    setDraft((previous) => ({ ...previous, ...patch }));
    setRuleErrors({});
    setRuleMessage("");
  };

  return (
    <details data-naming-settings open={initialExpanded || undefined}>
      <summary>{t("命名与保存位置", "Naming & save location")}</summary>
      <p className="naming-help">
        {t(
          "按播放页域名匹配，媒体在 CDN 域名时同样生效；页面域名未命中才回退媒体域名。命中多条时，同轮取最长域名。",
          "Rules match the playback page domain first, so media served from a CDN still applies; the media domain is only a fallback when the page domain does not match. Within one round the longest match wins."
        )}
      </p>

      {rules.length > 0 ? (
        <ul className="naming-rule-list" data-naming-rules>
          {rules.map((rule, index) => (
            <li key={`${rule.hostname}|${rule.source}|${index}`} data-naming-rule>
              <div className="naming-rule-main">
                <code className="naming-rule-host">{rule.hostname}</code>
                <span className="naming-rule-source">{namingSourceLabel(rule.source)}</span>
                {rule.template && <code className="naming-rule-template">{rule.template}</code>}
                {rule.folder && (
                  <span className="naming-rule-folder">
                    {t("目录 ")}
                    {rule.folder}
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={busy}
                aria-label={t("删除该规则", "Delete this rule")}
                title={t("删除该规则", "Delete this rule")}
                onClick={() => void removeRule(index)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="naming-empty" data-naming-empty>
          {t("尚未添加规则，所有下载使用默认命名与下载目录。", "No rules yet; downloads use the default name and folder.")}
        </p>
      )}

      {mediaHosts.length > 0 && (
        <p className="naming-media-hosts" data-naming-media-hosts>
          {t("当前页媒体域名：")}
          {mediaHosts.join("、")}
          {mediaHosts.some((host) => host !== pageHost) && pageHost
            ? t("（这些 CDN 域名只在播放页域名未命中时才生效）")
            : ""}
        </p>
      )}

      <div className="naming-preview" data-naming-preview>
        <p className="naming-preview-title">{t("示例预览", "Preview")}</p>
        <p className="naming-preview-match">{describeNamingMatch(preview)}</p>
        <p>
          {t("播放页域名：")}
          <code>{preview.pageHost || t("（不可用）")}</code>
          {t("　媒体域名：")}
          <code>{preview.mediaHost || t("（不可用）")}</code>
        </p>
        <p>
          {t("建议名（未手改）：")}
          <code data-naming-suggested>{preview.suggestedPath}</code>
        </p>
        <p>
          {t("手动名（已手改）：")}
          <code data-naming-manual>{preview.manualPath}</code>
          <span className="naming-preview-note">
            {t("仅目录生效，文件名保持不变。", "Only the folder applies; your file name is kept.")}
          </span>
        </p>
        {preview.stemFallback && (
          <p className="license-hint" data-naming-fallback>
            {namingStemFallbackHint()}
          </p>
        )}
      </div>

      <form
        className="naming-rule-form"
        onSubmit={(event) => {
          event.preventDefault();
          void addRule();
        }}
      >
        <div className="naming-field">
          <label>
            {t("域名", "Domain")}
            <input
              type="text"
              value={draft.hostname}
              placeholder="example.com"
              onChange={(event) => changeDraft({ hostname: event.currentTarget.value })}
            />
          </label>
          <button
            type="button"
            disabled={!pageHost}
            title={t("把当前播放页域名填入规则", "Fill in the current page domain")}
            onClick={() => changeDraft({ hostname: pageHost })}
          >
            {t("使用当前页面域名", "Use current page domain")}
          </button>
          {ruleErrors.hostname && (
            <p className="settings-error" role="alert">{ruleErrors.hostname}</p>
          )}
        </div>

        <div className="naming-field">
          <label>
            {t("命名来源", "Name source")}
            <select
              value={draft.source}
              onChange={(event) =>
                changeDraft({ source: event.currentTarget.value as NamingSource })
              }
            >
              {NAMING_SOURCES.map((source) => (
                <option key={source} value={source}>
                  {namingSourceLabel(source)}
                </option>
              ))}
            </select>
          </label>
        </div>

        {draft.source === "template" && (
          <div className="naming-field">
            <label>
              {t("模板", "Template")}
              <input
                type="text"
                value={draft.template}
                placeholder="{pageTitle}-{date}"
                onChange={(event) => changeDraft({ template: event.currentTarget.value })}
              />
            </label>
            <p className="naming-hint">
              {t("可用变量：{title} {pageTitle} {site} {date} {quality} {index}", "Variables: {title} {pageTitle} {site} {date} {quality} {index}")}
            </p>
            {ruleErrors.template && (
              <p className="settings-error" role="alert">{ruleErrors.template}</p>
            )}
          </div>
        )}

        <div className="naming-field">
          <label>
            {t("目录（可选）", "Folder (optional)")}
            <input
              type="text"
              value={draft.folder}
              placeholder="Movies/StreamSnag"
              onChange={(event) => changeDraft({ folder: event.currentTarget.value })}
            />
          </label>
          {ruleErrors.folder && (
            <p className="settings-error" role="alert">{ruleErrors.folder}</p>
          )}
        </div>

        <button type="submit" disabled={busy}>{t("添加规则", "Add rule")}</button>
        {ruleMessage && <p className="naming-hint" role="status">{ruleMessage}</p>}
      </form>

      <form
        className="naming-folder-form"
        onSubmit={(event) => {
          event.preventDefault();
          void saveFolder();
        }}
      >
        <div className="naming-field">
          <label>
            {t("下载目录（相对浏览器下载目录）", "Download folder (relative to Downloads)")}
            <input
              type="text"
              value={folderDraft}
              placeholder={DEFAULT_DOWNLOAD_FOLDER}
              onChange={(event) => {
                setFolderDraft(event.currentTarget.value);
                setFolderError("");
                setFolderMessage("");
              }}
            />
          </label>
        </div>
        <button type="submit" disabled={busy}>{t("保存目录", "Save folder")}</button>
        <button type="button" disabled={busy} onClick={() => void restoreDefaultFolder()}>
          {t("恢复默认", "Reset to default")}
        </button>
        {folderError && <p className="settings-error" role="alert">{folderError}</p>}
        {folderMessage && <p className="naming-hint" role="status">{folderMessage}</p>}
      </form>
    </details>
  );
}
