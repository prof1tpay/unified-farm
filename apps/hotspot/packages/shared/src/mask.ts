/**
 * Маскирование перед логами и перед промптами LLM (Blueprint H: «маскирование секретов, логинов и телефонов»).
 * Детерминированный код: что похоже на телефон, почту, токен или известный логин/секрет — заменяется.
 * Последние символы оставляем, чтобы человек и Шеф могли различать объекты («…12»), но не восстановить их.
 */
export interface MaskKnown {
  /** Значения секретов, которые точно нельзя показывать (пароли и т.п.). */
  secrets?: string[];
  /** Логины аккаунтов. */
  handles?: string[];
}

const tail = (s: string, keep: number) => `${"•".repeat(Math.max(3, Math.min(8, s.length - keep)))}${keep > 0 ? s.slice(-keep) : ""}`;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function maskText(text: string, known: MaskKnown = {}): string {
  let out = text;
  for (const s of (known.secrets ?? []).filter((x) => x.length >= 4).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escape(s), "g"), "[секрет]");
  }
  for (const h of (known.handles ?? []).filter((x) => x.length >= 3).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(`@?${escape(h)}`, "gi"), (m) => `${m.startsWith("@") ? "@" : ""}${h[0]}${tail(h, 0)}`);
  }
  // почта: первая буква локальной части + домен
  out = out.replace(/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, (_m, first: string, domain: string) => `${first}•••@${domain}`);
  // длинные токены и ключи (sk-..., JWT, base64)
  out = out.replace(/\b(?:sk-|ghp_|xox[bp]-)?[A-Za-z0-9_\-+/=.]{32,}\b/g, "[токен]");
  // телефоны: 10–15 цифр с разделителями, оставляем 2 последние
  out = out.replace(/(?<![\w@])\+?\d(?:[\s\-()]*\d){9,14}(?!\w)/g, (m) => {
    const digits = m.replace(/\D/g, "");
    return `${m.startsWith("+") ? "+" : ""}${tail(digits, 2)}`;
  });
  return out;
}
