import type { Pulse } from "../api";

/**
 * Состояния Шефа. Каждое выводится только из реальных данных /v1/pulse — ничего не изображаем «для красоты».
 *  off        — Шеф недоступен (нет ключа, бюджет исчерпан, аварийная остановка «AI»);
 *  critical   — аварийная остановка или открыт инцидент высокой важности;
 *  thinking   — прямо сейчас идёт запрос к модели (router.inFlight > 0);
 *  delegating — действие Шефа только что ушло исполнителям (queued, или sent не дольше 5 с);
 *  executing  — на телефонах выполняется какое-то действие (status = sent);
 *  planning   — Шеф только что (< 30 с) выдал разбор с предложенными действиями;
 *  completed  — действие Шефа выполнено в последние 15 с;
 *  warning    — открыт инцидент, ждут подтверждения или есть телефоны с проблемами;
 *  monitoring — телефоны на связи, Шеф наблюдает;
 *  idle       — телефонов ещё нет, задач нет.
 */
export type ChiefState = "off" | "critical" | "thinking" | "delegating" | "executing" | "planning" | "completed" | "warning" | "monitoring" | "idle";

export const CHIEF_STATES: ChiefState[] = ["idle", "monitoring", "thinking", "planning", "delegating", "executing", "completed", "warning", "critical", "off"];

export function deriveChiefState(p: Pulse | null, now = Date.now()): ChiefState {
  if (!p) return "off";
  // Возраст событий считаем по часам сервера: часы браузера могут расходиться с часами Mac.
  const skew = p.serverTime ? now - Date.parse(p.serverTime) : 0;
  const age = (iso: string) => now - skew - Date.parse(iso);
  if (!p.chief.available) return "off";
  if (p.emergency.length || p.incidents.high > 0) return "critical";
  if (p.chief.thinking) return "thinking";
  const acts = p.chiefActions ?? [];
  if (acts.some((a) => a.status === "queued" || (a.status === "sent" && age(a.updatedAt) < 5_000))) return "delegating";
  if ((p.work?.sent ?? 0) > 0) return "executing";
  if (p.lastAdvice && p.lastAdvice.proposals.length && age(p.lastAdvice.ts) < 30_000) return "planning";
  if (acts.some((a) => a.status === "done" && age(a.updatedAt) < 15_000)) return "completed";
  if (p.incidents.open > 0 || p.waiting > 0 || p.devices.problem > 0) return "warning";
  if ((p.devices.total ?? 0) > 0) return "monitoring";
  return "idle";
}

/** Параметры материала и движения на состояние. Сцена плавно перетекает между ними (~1 с), а не переключается. */
export interface CoreParams {
  speed: number; // темп внутреннего времени
  amp: number; // глубина деформации поверхности
  freq: number; // частота ряби
  blobs: number; // сколько «капель» отделилось от ядра (0–3, дробное — плавно)
  orbit: number; // радиус орбит капель
  glow: number; // ореол
  iri: number; // иридесценция кромки
  tint: [number, number, number]; // цвет света состояния (смысл, не украшение)
  dark: number; // приглушение (недоступен)
  lines: number; // интенсивность световых линий сцены
  lineSpeed: number; // скорость бега света по линиям
}

const WHITE: [number, number, number] = [0, 0, 0];
export const CORE_PARAMS: Record<ChiefState, CoreParams> = {
  idle: { speed: 0.22, amp: 0.035, freq: 2.2, blobs: 0.4, orbit: 0.82, glow: 0.3, iri: 0.3, tint: WHITE, dark: 0, lines: 0.45, lineSpeed: 0.3 },
  monitoring: { speed: 0.32, amp: 0.045, freq: 2.4, blobs: 1.2, orbit: 0.86, glow: 0.42, iri: 0.38, tint: WHITE, dark: 0, lines: 0.6, lineSpeed: 0.45 },
  thinking: { speed: 1.25, amp: 0.085, freq: 3.6, blobs: 2.6, orbit: 0.78, glow: 0.85, iri: 0.7, tint: [0.06, 0.08, 0.2], dark: 0, lines: 0.9, lineSpeed: 1.4 },
  planning: { speed: 0.7, amp: 0.06, freq: 2.9, blobs: 2.0, orbit: 0.95, glow: 0.7, iri: 0.6, tint: [0.05, 0.06, 0.14], dark: 0, lines: 0.85, lineSpeed: 0.9 },
  delegating: { speed: 0.9, amp: 0.055, freq: 2.6, blobs: 3.0, orbit: 1.22, glow: 0.75, iri: 0.55, tint: WHITE, dark: 0, lines: 1, lineSpeed: 1.6 },
  executing: { speed: 0.85, amp: 0.05, freq: 3.0, blobs: 1.8, orbit: 1.05, glow: 0.62, iri: 0.5, tint: WHITE, dark: 0, lines: 0.85, lineSpeed: 1.1 },
  completed: { speed: 0.45, amp: 0.025, freq: 2.0, blobs: 0.6, orbit: 0.8, glow: 0.9, iri: 0.45, tint: [0.18, 0.22, 0.2], dark: 0, lines: 0.75, lineSpeed: 0.5 },
  warning: { speed: 0.6, amp: 0.07, freq: 3.2, blobs: 1.4, orbit: 0.9, glow: 0.55, iri: 0.3, tint: [0.5, 0.3, 0.07], dark: 0, lines: 0.6, lineSpeed: 0.6 },
  critical: { speed: 1.4, amp: 0.1, freq: 4.2, blobs: 2.0, orbit: 0.9, glow: 0.9, iri: 0.15, tint: [0.62, 0.07, 0.05], dark: 0, lines: 0.9, lineSpeed: 1.8 },
  off: { speed: 0.04, amp: 0.02, freq: 2.0, blobs: 0, orbit: 0.8, glow: 0.08, iri: 0.05, tint: WHITE, dark: 0.82, lines: 0.15, lineSpeed: 0.05 },
};

export function lerpParams(a: CoreParams, b: CoreParams, k: number): CoreParams {
  const l = (x: number, y: number) => x + (y - x) * k;
  return {
    speed: l(a.speed, b.speed), amp: l(a.amp, b.amp), freq: l(a.freq, b.freq), blobs: l(a.blobs, b.blobs), orbit: l(a.orbit, b.orbit),
    glow: l(a.glow, b.glow), iri: l(a.iri, b.iri), tint: [l(a.tint[0], b.tint[0]), l(a.tint[1], b.tint[1]), l(a.tint[2], b.tint[2])],
    dark: l(a.dark, b.dark), lines: l(a.lines, b.lines), lineSpeed: l(a.lineSpeed, b.lineSpeed),
  };
}
