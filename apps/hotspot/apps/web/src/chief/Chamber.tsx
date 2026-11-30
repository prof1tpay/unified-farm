import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChiefCore } from "./ChiefCore";
import "./chief.css";
import { CORE_PARAMS, type ChiefState } from "./state";

/**
 * «Зал Шефа»: одноточечная перспектива, всё сходится к ядру (как коридор света и готическая галерея из референсов).
 * Слои: дальние стрельчатые арки → пол из световых линий → орбиты → ядро (WebGL) → созвездие агентов.
 * Белые линии — не декор, а система управления: каждая связывает Шефа с реальным исполнителем; по ней бежит свет,
 * только когда задача действительно передаётся (flows приходят из таблицы действий). Без событий — тихое «дыхание» арок.
 */

export type NodeKind = "rules" | "human" | "gate" | "host";
export interface ChamberNode {
  id: string; kind: NodeKind; label: string; detail: string; tone: "ok" | "warn" | "error" | "muted";
  href?: string; phones?: { state: string }[];
}
export interface ChamberFlow { key: string; from: string; to: string }

const W = 1200;
const H = 760;
const VP = { x: 600, y: 380 };
const ARCHES = [1, 0.74, 0.54, 0.39, 0.28, 0.2];

function archPath(s: number) {
  const w = 560 * s;
  const yb = VP.y + 430 * s;
  const ys = VP.y - 110 * s;
  const ya = VP.y - 420 * s;
  const x1 = VP.x - w;
  const x2 = VP.x + w;
  return `M${x1},${yb} L${x1},${ys} C${x1},${ys - (ys - ya) * 0.62} ${VP.x - w * 0.22},${ya + 26 * s} ${VP.x},${ya} C${VP.x + w * 0.22},${ya + 26 * s} ${x2},${ys - (ys - ya) * 0.62} ${x2},${ys} L${x2},${yb}`;
}

function nodePos(n: ChamberNode, hostIndex: number, hostCount: number) {
  if (n.kind === "rules") return { x: 190, y: 290 };
  if (n.kind === "human") return { x: 1010, y: 290 };
  if (n.kind === "gate") return { x: VP.x, y: 572 };
  const span = Math.min(760, (hostCount - 1) * 230);
  return { x: VP.x - span / 2 + (hostCount > 1 ? (span / (hostCount - 1)) * hostIndex : 0), y: 664 };
}

/** Кривая между двумя точками: выходит из ядра по радиусу, к узлу — мягко, как световая нить. */
function link(a: { x: number; y: number }, b: { x: number; y: number }) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const horizontal = Math.abs(dx) > Math.abs(dy);
  return horizontal
    ? `M${a.x},${a.y} C${a.x + dx * 0.55},${a.y} ${b.x - dx * 0.35},${b.y} ${b.x},${b.y}`
    : `M${a.x},${a.y} C${a.x},${a.y + dy * 0.55} ${b.x},${b.y - dy * 0.45} ${b.x},${b.y}`;
}

const CORE_R = 150;
const TONE_DOT: Record<string, string> = { online: "ok", degraded: "warn", offline: "error", incident: "error", maintenance: "muted" };

export function Chamber({ state, label, nodes, flows = [], show = {}, children, onNode }: {
  state: ChiefState; label: string; nodes: ChamberNode[]; flows?: ChamberFlow[];
  show?: { arch?: boolean; core?: boolean; constellation?: boolean }; children?: ReactNode; onNode?: (n: ChamberNode) => void;
}) {
  const { arch = true, core = true, constellation = true } = show;
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const [coreSize, setCoreSize] = useState(260);
  const [hover, setHover] = useState<string | null>(null);
  const p = CORE_PARAMS[state];

  // Размер ядра в CSS-пикселях — по фактической ширине зала (SVG масштабируется «meet»).
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const scale = Math.min(el.clientWidth / W, el.clientHeight / H);
      setCoreSize(Math.max(140, Math.round((CORE_R * 2.1 * scale) / 20) * 20));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Параллакс: слои смещаются по-разному — ощущение глубины без 3D-движка. Сглаживание — CSS transition.
  useEffect(() => {
    const el = box.current;
    if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const move = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      el.style.setProperty("--px", String(((e.clientX - r.left) / r.width - 0.5) * 2));
      el.style.setProperty("--py", String(((e.clientY - r.top) / r.height - 0.5) * 2));
    };
    const leave = () => { el.style.setProperty("--px", "0"); el.style.setProperty("--py", "0"); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", leave);
    return () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerleave", leave); };
  }, []);

  const hosts = nodes.filter((n) => n.kind === "host");
  const placed = useMemo(() => nodes.map((n) => {
    const pos = nodePos(n, hosts.indexOf(n), hosts.length);
    return { n, pos };
  }), [nodes]);
  const pos = (id: string) => (id === "core" ? VP : placed.find((x) => x.n.id === id)?.pos ?? VP);
  const edgeFromCore = (to: { x: number; y: number }) => {
    const a = Math.atan2(to.y - VP.y, to.x - VP.x);
    return { x: VP.x + Math.cos(a) * CORE_R, y: VP.y + Math.sin(a) * CORE_R };
  };
  // Кто с кем связан: правила → Шеф, Шеф ↔ человек, Шеф → Gate → агенты на Mac.
  const links = placed.map(({ n, pos: q }) => {
    if (n.kind === "host") return { id: n.id, from: "gate", d: link(pos("gate"), q) };
    return { id: n.id, from: "core", d: link(edgeFromCore(q), q) };
  });

  // Импульсы: новый flow → светящаяся точка бежит по реальной линии (JS по длине пути — работает и в Safari).
  const sparkLayer = useRef<SVGGElement>(null);
  const seen = useRef(new Set<string>());
  const mountedAt = useRef(performance.now());
  useEffect(() => {
    const layer = sparkLayer.current;
    // То, что пришло в первые 3 с после открытия, случилось раньше — не выдаём за происходящее сейчас.
    if (performance.now() - mountedAt.current < 3000) { flows.forEach((f) => seen.current.add(f.key)); return; }
    if (!layer || matchMedia("(prefers-reduced-motion: reduce)").matches) { flows.forEach((f) => seen.current.add(f.key)); return; }
    for (const f of flows) {
      if (seen.current.has(f.key)) continue;
      seen.current.add(f.key);
      const a = f.from === "core" ? edgeFromCore(pos(f.to)) : pos(f.from);
      const b = f.to === "core" ? edgeFromCore(pos(f.from)) : pos(f.to);
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", link(a, b));
      const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      dot.setAttribute("r", "4.5");
      dot.setAttribute("class", "spark");
      layer.appendChild(dot);
      const len = path.getTotalLength();
      const t0 = performance.now();
      const dur = 1300;
      const step = (now: number) => {
        const k = Math.min(1, (now - t0) / dur);
        const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
        const pt = path.getPointAtLength(len * e);
        dot.setAttribute("cx", String(pt.x));
        dot.setAttribute("cy", String(pt.y));
        dot.setAttribute("opacity", String(k > 0.85 ? (1 - k) / 0.15 : 1));
        if (k < 1) requestAnimationFrame(step); else dot.remove();
      };
      requestAnimationFrame(step);
    }
  }, [flows]);

  return (
    <div className={`chamber state-${state}`} ref={box} data-core-host
      style={{ ["--lines" as string]: String(p.lines), ["--ls" as string]: String(Math.max(0.05, p.lineSpeed)) }}>
      <svg ref={svg} className="chamber-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        <defs>
          <radialGradient id="ch-vignette" cx="50%" cy="50%" r="60%">
            <stop offset="0" style={{ stopColor: "var(--chamber-glow)" }} stopOpacity="0.55" />
            <stop offset="0.45" style={{ stopColor: "var(--chamber-glow)" }} stopOpacity="0.08" />
            <stop offset="1" style={{ stopColor: "var(--chamber-glow)" }} stopOpacity="0" />
          </radialGradient>
          <linearGradient id="ch-axis" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: "var(--light)" }} stopOpacity="0" />
            <stop offset="0.7" style={{ stopColor: "var(--light)" }} stopOpacity="0.55" />
            <stop offset="1" style={{ stopColor: "var(--light)" }} stopOpacity="0.95" />
          </linearGradient>
          <filter id="ch-bloom" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3" /></filter>
        </defs>
        <rect x="0" y="0" width={W} height={H} fill="url(#ch-vignette)" />
        {arch && (
          <g className="layer far">
            {ARCHES.map((s, i) => (
              <g key={s} style={{ ["--i" as string]: String(i) }}>
                <path d={archPath(s)} className="arch" pathLength={1} />
                <path d={archPath(s)} className="arch-comet" pathLength={1000} />
              </g>
            ))}
            {/* пол: линии к точке схода и горизонтали у основания арок */}
            {[-1, 1].map((sgn) => <line key={sgn} x1={VP.x + sgn * 560} y1={VP.y + 430} x2={VP.x + sgn * 112} y2={VP.y + 86} className="floor" pathLength={1} />)}
            {ARCHES.slice(0, 5).map((s, i) => <line key={s} x1={VP.x - 560 * s} y1={VP.y + 430 * s} x2={VP.x + 560 * s} y2={VP.y + 430 * s} className="floor" pathLength={1} style={{ ["--i" as string]: String(i) }} />)}
            <line x1={VP.x} y1={0} x2={VP.x} y2={VP.y - CORE_R - 6} stroke="url(#ch-axis)" className="axis" />
          </g>
        )}
        <g className="layer mid">
          <circle cx={VP.x} cy={VP.y} r={CORE_R + 22} className="orbit" />
          <circle cx={VP.x} cy={VP.y} r={CORE_R + 56} className="orbit dashed" pathLength={360} />
          <ellipse cx={VP.x} cy={VP.y + 8} rx={CORE_R + 210} ry={(CORE_R + 210) * 0.26} className="orbit tilt" />
        </g>
        {constellation && (
          <g className="layer near">
            {links.map((l) => (
              <g key={l.id} className={`link ${hover === l.id ? "hot" : ""}`}>
                <path d={l.d} className="link-line" pathLength={1} />
                <path d={l.d} className="link-comet" pathLength={1000} />
              </g>
            ))}
            {placed.some((x) => x.n.kind === "host") && <path d={link(edgeFromCore(pos("gate")), pos("gate"))} className="link-line" pathLength={1} />}
            <g ref={sparkLayer} />
            {placed.map(({ n, pos: q }, i) => (
              <g key={n.id} transform={`translate(${q.x},${q.y})`}>
              <g className={`node tone-${n.tone} ${hover === n.id ? "hot" : ""}`} style={{ ["--i" as string]: String(i) }}
                onPointerEnter={() => setHover(n.id)} onPointerLeave={() => setHover(null)} onClick={() => onNode?.(n)}>
                <circle r={22} className="node-halo" />
                <path d="M0,-9 L9,0 L0,9 L-9,0 Z" className="node-mark" />
                {(n.phones ?? []).slice(0, 24).map((ph, k, arr) => {
                  const a = (k / Math.max(arr.length, 1)) * Math.PI * 2 - Math.PI / 2;
                  return <circle key={k} cx={Math.cos(a) * 34} cy={Math.sin(a) * 34} r={3.2} className={`phone tone-${TONE_DOT[ph.state] ?? "muted"}`} />;
                })}
                <text y={n.kind === "host" ? 54 : n.kind === "gate" ? 38 : -34} textAnchor="middle" className="node-label">{n.label}</text>
                <text y={n.kind === "host" ? 72 : n.kind === "gate" ? 56 : -16} textAnchor="middle" className="node-detail">{n.detail}</text>
              </g>
              </g>
            ))}
          </g>
        )}
      </svg>
      {core && (
        <div className="chamber-core">
          <div className="core-reflection" aria-hidden="true" />
          <ChiefCore state={state} size={coreSize} label={label} interactive />
        </div>
      )}
      {children}
    </div>
  );
}
