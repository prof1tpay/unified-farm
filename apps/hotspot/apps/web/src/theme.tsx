import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

/** Тема: как в системе (по умолчанию), тёмная, светлая. Хранится в браузере. */
export type ThemeMode = "system" | "dark" | "light";
const KEY = "pfo.theme";
const Ctx = createContext<{ mode: ThemeMode; setMode: (m: ThemeMode) => void; resolved: "dark" | "light" }>({ mode: "system", setMode: () => {}, resolved: "dark" });

const load = (): ThemeMode => {
  try {
    const v = localStorage.getItem(KEY);
    return v === "dark" || v === "light" ? v : "system";
  } catch {
    return "system";
  }
};
const systemDark = () => typeof matchMedia === "undefined" || !matchMedia("(prefers-color-scheme: light)").matches;

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(load);
  const [sysDark, setSysDark] = useState(systemDark);
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: light)");
    const on = () => setSysDark(!mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  useEffect(() => {
    const el = document.documentElement;
    if (mode === "system") el.removeAttribute("data-theme");
    else el.setAttribute("data-theme", mode);
  }, [mode]);
  const setMode = (m: ThemeMode) => {
    setModeState(m);
    try { localStorage.setItem(KEY, m); } catch { /* приватный режим */ }
  };
  const resolved = mode === "system" ? (sysDark ? "dark" : "light") : mode;
  return <Ctx.Provider value={{ mode, setMode, resolved }}>{children}</Ctx.Provider>;
}

export const useTheme = () => useContext(Ctx);

/** Значение CSS-переменной темы (canvas берёт цвета из токенов, а не из кода). */
export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
