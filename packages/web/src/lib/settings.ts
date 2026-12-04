export type FontSize = "small" | "medium" | "large";
export type ThemePref = "system" | "light" | "dark";
export interface Prefs { fontSize: FontSize; theme: ThemePref }
export const PREFS_KEY = "cd.prefs";
export const FONT_PX: Record<FontSize, number> = { small: 16, medium: 17, large: 19 };
export const DEFAULT_PREFS: Prefs = { fontSize: "medium", theme: "system" };

/** 纯函数：解析已存偏好，非法值回退默认。 */
export function parsePrefs(raw: string | null): Prefs {
  if (!raw) return { ...DEFAULT_PREFS };
  try {
    const v = JSON.parse(raw) as Partial<Prefs>;
    return {
      fontSize: v.fontSize === "small" || v.fontSize === "large" ? v.fontSize : "medium",
      theme: v.theme === "light" || v.theme === "dark" ? v.theme : "system",
    };
  } catch { return { ...DEFAULT_PREFS }; }
}

export function loadPrefs(storage: Pick<Storage, "getItem"> = localStorage): Prefs {
  try { return parsePrefs(storage.getItem(PREFS_KEY)); } catch { return { ...DEFAULT_PREFS }; }
}
export function savePrefs(p: Prefs, storage: Pick<Storage, "setItem"> = localStorage): void {
  try { storage.setItem(PREFS_KEY, JSON.stringify(p)); } catch { /* ignore */ }
}

/** 把偏好应用到根元素 CSS 变量与 data 属性。 */
export function applyPrefs(p: Prefs): void {
  const root = document.documentElement;
  root.dataset.font = p.fontSize;
  root.dataset.themePref = p.theme;
  root.style.setProperty("--font-body", `${FONT_PX[p.fontSize]}px`);
  const dark = p.theme === "dark" || (p.theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "dark" : "light";
}
