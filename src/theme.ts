// 主题偏好（界面批·项1）：system（跟随系统）| light | dark，存 localStorage
// am_theme（默认 system）。实际主题写到 <html data-theme="light|dark">，
// styles.css 以 :root[data-theme="dark"] 提供整套暗色变量。
//
// 注意：index.html 头部有一段同逻辑内联脚本（在 CSS 加载前先定 data-theme，
// 防首帧闪烁），与本文件的 resolveTheme / key 约定需同步修改。

import { useCallback, useEffect, useState } from "react";

export type ThemePref = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_KEY = "am_theme";
export const THEME_EVENT = "am:theme-changed";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** 读取主题偏好；未设置或值非法回默认 system。 */
export function getThemePref(storage: StorageLike | null = defaultStorage()): ThemePref {
  try {
    const v = storage?.getItem(THEME_KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

/** 保存主题偏好并广播 am:theme-changed（各处主题入口据此同步）。 */
export function setThemePref(pref: ThemePref, storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.setItem(THEME_KEY, pref);
  } catch { /* 存储不可用时静默：退化为会话内状态 */ }
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(THEME_EVENT));
  } catch { /* ignore */ }
}

/** 纯函数：偏好 + 系统是否偏好暗色 → 实际主题。显式 light/dark 覆盖系统。 */
export function resolveTheme(pref: ThemePref, systemDark: boolean): ResolvedTheme {
  if (pref === "light") return "light";
  if (pref === "dark") return "dark";
  return systemDark ? "dark" : "light";
}

/** 系统当前是否偏好暗色（matchMedia 不可用时回 false）。 */
export function systemPrefersDark(): boolean {
  try {
    return typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

/** 按偏好计算实际主题并写入 <html data-theme>，返回实际主题。 */
export function applyTheme(pref: ThemePref = getThemePref()): ResolvedTheme {
  const resolved = resolveTheme(pref, systemPrefersDark());
  try {
    if (typeof document !== "undefined") document.documentElement.dataset.theme = resolved;
  } catch { /* ignore */ }
  return resolved;
}

/**
 * 订阅系统主题变化：仅偏好为 system 时跟随切换。挂载时先应用一次当前偏好。
 * 返回取消订阅函数（供 useEffect 清理）。
 */
export function watchSystemTheme(onChange?: (t: ResolvedTheme) => void): () => void {
  applyTheme();
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const handler = () => {
    if (getThemePref() === "system") onChange?.(applyTheme());
  };
  if (typeof mq.addEventListener === "function") {
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }
  if (typeof mq.addListener === "function") {
    mq.addListener(handler);
    return () => mq.removeListener(handler);
  }
  return () => {};
}

/** React 入口共用：主题偏好状态 + 切换（落盘 am_theme 并即时应用）。 */
export function useThemePref(): [ThemePref, (p: ThemePref) => void] {
  const [pref, setPrefState] = useState<ThemePref>(() => getThemePref());
  useEffect(() => {
    const sync = () => {
      setPrefState(getThemePref());
      applyTheme();
    };
    sync();
    window.addEventListener(THEME_EVENT, sync);
    return () => window.removeEventListener(THEME_EVENT, sync);
  }, []);
  const setPref = useCallback((p: ThemePref) => {
    setThemePref(p);
    applyTheme(p);
    setPrefState(p);
  }, []);
  return [pref, setPref];
}
