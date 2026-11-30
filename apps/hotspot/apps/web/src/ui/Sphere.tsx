import { useEffect, useRef } from "react";
import { cssVar, useTheme } from "../theme";

/**
 * Сфера Шефа (Blueprint G). Состояние — только из реальных данных API (/v1/pulse):
 *  idle — нет задач (медленный дрейф) · thinking — идёт запрос к модели (ускорение, свечение primary) ·
 *  proposing — только что предложено действие (волна) · waiting — есть неподтверждённые действия (пульс) ·
 *  alarm — открыт инцидент high (тревожный оттенок) · off — Шеф недоступен (серая, без движения).
 * Цвета — токены темы. Анимация останавливается при скрытой вкладке; при prefers-reduced-motion — один статичный кадр.
 */
export type SphereMode = "idle" | "thinking" | "proposing" | "waiting" | "alarm" | "off";

const COLOR: Record<SphereMode, string> = {
  idle: "--sphere-idle", thinking: "--sphere-think", proposing: "--sphere-propose", waiting: "--sphere-wait", alarm: "--sphere-alarm", off: "--sphere-off",
};
const SPEED: Record<SphereMode, number> = { idle: 0.12, thinking: 0.95, proposing: 0.4, waiting: 0.18, alarm: 0.28, off: 0 };

function rgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return h.length === 6 ? [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)] : [128, 128, 128];
}

/** Точки равномерно по сфере (спираль Фибоначчи). */
function fibonacci(n: number) {
  const pts: [number, number, number][] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    const t = golden * i;
    pts.push([Math.cos(t) * r, y, Math.sin(t) * r]);
  }
  return pts;
}

export function Sphere({ mode, size, label, onClick }: { mode: SphereMode; size: number; label: string; onClick?: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { resolved } = useTheme();
  const modeRef = useRef(mode);
  const changedAt = useRef(performance.now());
  if (modeRef.current !== mode) { modeRef.current = mode; changedAt.current = performance.now(); }

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = size * dpr;
    c.height = size * dpr;
    ctx.scale(dpr, dpr);
    const pts = fibonacci(size > 120 ? 560 : 240);
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let angle = 0.6;
    let raf = 0;
    let last = performance.now();
    let colors = { main: rgb(cssVar(COLOR[modeRef.current])), glow: rgb(cssVar("--primary")) };
    let colorMode = modeRef.current;

    const draw = (now: number) => {
      const m = modeRef.current;
      if (m !== colorMode) { colors = { main: rgb(cssVar(COLOR[m])), glow: rgb(cssVar("--primary")) }; colorMode = m; }
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (!reduced) angle += SPEED[m] * dt;
      const t = (now - changedAt.current) / 1000;
      const cx = size / 2;
      const cy = size / 2;
      let R = size * 0.34;
      if (!reduced && m === "thinking") R *= 1 + 0.035 * Math.sin(now / 160);
      if (!reduced && m === "waiting") R *= 1 + 0.02 * Math.sin(now / 420);
      ctx.clearRect(0, 0, size, size);

      // мягкое свечение под сферой
      const [gr, gg, gb] = m === "thinking" ? colors.glow : colors.main;
      const glowA = m === "off" ? 0.05 : m === "thinking" ? 0.32 : m === "alarm" ? 0.24 : 0.14;
      const g = ctx.createRadialGradient(cx, cy, R * 0.2, cx, cy, R * 1.6);
      g.addColorStop(0, `rgba(${gr},${gg},${gb},${glowA})`);
      g.addColorStop(1, `rgba(${gr},${gg},${gb},0)`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);

      // волна «предлагает»: точки расходятся и возвращаются за ~2 с после события
      const wave = !reduced && m === "proposing" ? Math.max(0, 1 - t / 2) : 0;
      const tilt = 0.38;
      const [r, gc, b] = colors.main;
      const sa = Math.sin(angle), ca = Math.cos(angle), st = Math.sin(tilt), ct = Math.cos(tilt);
      for (let i = 0; i < pts.length; i++) {
        const [x0, y0, z0] = pts[i]!;
        const x1 = x0 * ca + z0 * sa;
        const z1 = -x0 * sa + z0 * ca;
        const y2 = y0 * ct - z1 * st;
        const z2 = y0 * st + z1 * ct;
        let k = 1;
        if (wave) k += 0.22 * wave * Math.sin((y0 + 1) * 3 + t * 6);
        if (!reduced && m === "alarm") k += 0.012 * Math.sin(now / 60 + i);
        const depth = (z2 + 1) / 2; // 0 — дальняя сторона, 1 — ближняя
        const p = 1 / (1.6 - z2 * 0.35);
        const px = cx + x1 * R * k * p * 1.35;
        const py = cy + y2 * R * k * p * 1.35;
        const a = m === "off" ? 0.12 + depth * 0.25 : 0.18 + depth * 0.72;
        ctx.fillStyle = `rgba(${r},${gc},${b},${a})`;
        const s = (size > 120 ? 1.15 : 0.9) * (0.55 + depth * 0.9);
        ctx.beginPath();
        ctx.arc(px, py, s, 0, Math.PI * 2);
        ctx.fill();
      }
      if (!reduced && m !== "off" && !document.hidden) raf = requestAnimationFrame(draw);
    };

    const start = () => { cancelAnimationFrame(raf); last = performance.now(); raf = requestAnimationFrame(draw); };
    const onVis = () => { if (!document.hidden) start(); };
    document.addEventListener("visibilitychange", onVis);
    start();
    return () => { cancelAnimationFrame(raf); document.removeEventListener("visibilitychange", onVis); };
  }, [size, resolved, mode]);

  const inner = <canvas ref={canvas} style={{ width: size, height: size }} aria-hidden="true" className="sphere-canvas" />;
  return onClick
    ? <button type="button" className={`sphere sphere-${mode}`} onClick={onClick} aria-label={label} title={label}>{inner}</button>
    : <div className={`sphere sphere-${mode}`} role="img" aria-label={label}>{inner}</div>;
}
