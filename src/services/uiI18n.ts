/**
 * Popup 界面中英双语。中文原文即字典键，英文查 EN 表，查不到回落中文。
 * 默认中文；仅 Popup 入口调用 initUiLang() 按浏览器语言/已保存选择切换，
 * background / offscreen / 测试不初始化，保持中文行为不变。
 */
import { EN } from "./uiI18nEn";

export type UiLang = "zh" | "en";

export const UI_LANG_STORAGE_KEY = "uiLang";

let lang: UiLang = "zh";
const listeners = new Set<() => void>();

export function getUiLang(): UiLang {
  return lang;
}

export function subscribeUiLang(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function applyLang(next: UiLang): void {
  if (lang === next) return;
  lang = next;
  if (typeof document !== "undefined") {
    document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
  }
  for (const listener of listeners) listener();
}

/** 用户手动切换语言并持久化。 */
export function setUiLang(next: UiLang): void {
  applyLang(next);
  try {
    void chrome.storage.local.set({ [UI_LANG_STORAGE_KEY]: next });
  } catch {
    // 无 chrome 环境（测试）时忽略持久化
  }
}

/** Popup 启动时调用：优先已保存选择，否则跟随浏览器语言。 */
export async function initUiLang(): Promise<void> {
  try {
    const saved = await chrome.storage.local.get(UI_LANG_STORAGE_KEY);
    const value = saved[UI_LANG_STORAGE_KEY];
    if (value === "zh" || value === "en") {
      applyLang(value);
      return;
    }
  } catch {
    // 读取失败时走浏览器语言
  }
  const ui =
    (typeof chrome !== "undefined" && chrome.i18n?.getUILanguage?.()) ||
    (typeof navigator !== "undefined" ? navigator.language : "") ||
    "zh";
  applyLang(/^zh\b/i.test(ui) ? "zh" : "en");
}

/** 翻译：英文态查字典，查不到回落中文原文。en 参数用于个别一键多义场景。 */
export function t(zh: string, en?: string): string {
  return lang === "en" ? (en ?? EN[zh] ?? zh) : zh;
}