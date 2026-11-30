import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { en } from "./en";
import { ru, type Dict } from "./ru";

/**
 * Языки интерфейса (RU/EN). Словари — обычные объекты TypeScript: en обязан повторять структуру ru,
 * поэтому пропущенный перевод — ошибка сборки, а не пустая строка на экране.
 * Тексты, которые пишет сама система (причины состояний, заголовки инцидентов, ответы Шефа), — данные, они не переводятся.
 */
export type Lang = "ru" | "en";
/** Название языка — на самом этом языке (так его ищут в переключателе). */
export const LANG_NAMES: Record<Lang, string> = { ru: "Русский", en: "English" };
const DICTS: Record<Lang, Dict> = { ru, en };
const KEY = "pfo.lang";

const load = (): Lang => {
  try {
    const v = localStorage.getItem(KEY);
    return v === "en" || v === "ru" ? v : "ru";
  } catch {
    return "ru";
  }
};

const Ctx = createContext<{ lang: Lang; setLang: (l: Lang) => void; L: Dict }>({ lang: "ru", setLang: () => {}, L: ru });

export function LangProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(load);
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  const value = useMemo(() => ({
    lang,
    L: DICTS[lang],
    setLang: (l: Lang) => {
      setLangState(l);
      try { localStorage.setItem(KEY, l); } catch { /* приватный режим */ }
    },
  }), [lang]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useL = () => useContext(Ctx).L;
export const useLang = () => useContext(Ctx);

/** Форма слова по числу: 1 телефон, 2 телефона, 5 телефонов / 1 phone, 2 phones. */
export function plural(lang: Lang, n: number, forms: { one: string; few?: string; many?: string; other: string }) {
  const rule = new Intl.PluralRules(lang).select(n);
  return (forms as Record<string, string | undefined>)[rule] ?? forms.other;
}

const locale = (lang: Lang) => (lang === "ru" ? "ru-RU" : "en-GB");
export const fmtTime = (lang: Lang, iso: string | Date) => new Date(iso).toLocaleTimeString(locale(lang), { hour: "2-digit", minute: "2-digit" });
export const fmtDateTime = (lang: Lang, iso: string | Date) =>
  new Date(iso).toLocaleString(locale(lang), { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
export const fmtMoney = (usd: number) => `$${usd < 1 && usd > 0 ? usd.toFixed(4) : usd.toFixed(2)}`;
