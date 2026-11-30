import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Chamber, type ChamberFlow, type ChamberNode } from "../chief/Chamber";
import { ChiefCore } from "../chief/ChiefCore";
import { CHIEF_STATES, type ChiefState } from "../chief/state";
import "../tokens.css";
import "./lab.css";

/**
 * Design Lab — Visual Capability Test (не часть продукта). Проверяет, держит ли выбранный язык уровень:
 * типографика, свет и материал, три типа движения (кинематографичный вход, ambient, интерактив), переход состояний,
 * четыре концепции Шефа. Данные здесь — ДЕМО (помечено на странице): в продукте сцена питается только /v1/pulse.
 */
const DEMO_NODES: ChamberNode[] = [
  { id: "rules", kind: "rules", label: "Rules & runbooks", detail: "1 open incident", tone: "warn" },
  { id: "human", kind: "human", label: "Owner", detail: "2 awaiting approval", tone: "ok" },
  { id: "gate", kind: "gate", label: "Policy Gate", detail: "allow-list · limits", tone: "ok" },
  { id: "h1", kind: "host", label: "MacBook Pro", detail: "agent · 6 phones", tone: "ok", phones: Array.from({ length: 6 }, (_, i) => ({ state: i === 4 ? "degraded" : "online" })) },
  { id: "h2", kind: "host", label: "Mac mini 01", detail: "agent · 9 phones", tone: "ok", phones: Array.from({ length: 9 }, (_, i) => ({ state: i === 2 ? "offline" : "online" })) },
  { id: "h3", kind: "host", label: "Mac mini 02", detail: "agent offline", tone: "error", phones: Array.from({ length: 4 }, () => ({ state: "offline" })) },
];

function useCycle<T>(items: T[], ms: number) {
  const [i, setI] = useState(0);
  useEffect(() => { const t = setInterval(() => setI((x) => (x + 1) % items.length), ms); return () => clearInterval(t); }, [items.length, ms]);
  return items[i]!;
}

function useDemoFlows() {
  const [flows, setFlows] = useState<ChamberFlow[]>([]);
  useEffect(() => {
    let n = 0;
    const t = setInterval(() => {
      n++;
      const host = ["h1", "h2"][n % 2]!;
      setFlows((f) => [...f.slice(-12), { key: `a${n}`, from: "core", to: "gate" }]);
      setTimeout(() => setFlows((f) => [...f.slice(-12), { key: `b${n}`, from: "gate", to: host }]), 1100);
      setTimeout(() => setFlows((f) => [...f.slice(-12), { key: `c${n}`, from: "rules", to: "core" }]), 2300);
    }, 3600);
    return () => clearInterval(t);
  }, []);
  return flows;
}

function StateBar({ state, setState }: { state: ChiefState; setState: (s: ChiefState) => void }) {
  return (
    <div className="lab-states" role="radiogroup" aria-label="Chief state">
      {CHIEF_STATES.map((s) => <button key={s} role="radio" aria-checked={s === state} className={s === state ? "on" : ""} onClick={() => setState(s)}>{s}</button>)}
    </div>
  );
}

function Lab() {
  const [state, setState] = useState<ChiefState>("monitoring");
  const fluid = useCycle<ChiefState>(["idle", "thinking", "planning", "delegating", "completed", "warning"], 3200);
  const flows = useDemoFlows();
  return (
    <main className="lab force-dark">
      <section className="lab-hero" data-core-host>
        <Chamber state="monitoring" label="Chief" nodes={[]} show={{ constellation: false }}>
          <div className="lab-hero-text">
            <p className="eyebrow reveal" style={{ ["--d" as string]: "1.2s" }}>Phone Farm OS · Design lab</p>
            <h1 className="display reveal" style={{ ["--d" as string]: "1.45s" }}>Visual capability test</h1>
            <p className="lead reveal" style={{ ["--d" as string]: "1.7s" }}>Gothic luxury · freedom · power. Demo data on this page only.</p>
          </div>
        </Chamber>
      </section>

      <section className="lab-grid">
        <article className="panel">
          <p className="eyebrow">Concept 1 · Luminous core</p>
          <h2 className="display-s">Liquid chrome, one light source</h2>
          <div className="lab-stage" data-core-host><ChiefCore state={state} size={340} label="Chief core" interactive /></div>
          <StateBar state={state} setState={setState} />
          <p className="muted small">Interactive: the core turns toward the cursor with inertia. Click a state — the material flows into it over ~1 s.</p>
        </article>
        <article className="panel">
          <p className="eyebrow">Concept 2 · Architectural intelligence</p>
          <h2 className="display-s">Everything converges on the Chief</h2>
          <div className="lab-stage arch-only"><Chamber state="monitoring" label="Chief" nodes={[]} show={{ core: false, constellation: false }}><div className="lab-point" /></Chamber></div>
          <p className="muted small">One-point perspective, lancet arches, light comets crawling along the stone.</p>
        </article>
        <article className="panel">
          <p className="eyebrow">Concept 3 · Fluid intelligence</p>
          <h2 className="display-s">Form follows the work: {fluid}</h2>
          <div className="lab-stage"><ChiefCore state={fluid} size={340} label="Chief core" /></div>
          <p className="muted small">Drops detach while delegating, the surface ripples while thinking, it calms when done.</p>
        </article>
        <article className="panel">
          <p className="eyebrow">Concept 4 · Agent constellation</p>
          <h2 className="display-s">Lines are the control system</h2>
          <div className="lab-stage wide"><Chamber state="delegating" label="Chief" nodes={DEMO_NODES} flows={flows} show={{ arch: false, core: false }} /></div>
          <p className="muted small">Every line is a real channel: rules → Chief → Gate → agents → phones. Light travels only when a task moves.</p>
        </article>
      </section>

      <section className="lab-full">
        <p className="eyebrow">Hybrid · chosen direction</p>
        <h2 className="display">The chamber</h2>
        <Chamber state={state} label="Chief" nodes={DEMO_NODES} flows={flows} />
        <StateBar state={state} setState={setState} />
      </section>

      <section className="lab-grid specimen">
        <article className="panel">
          <p className="eyebrow">Typography</p>
          <p className="display" style={{ margin: 0 }}>Cormorant — authority</p>
          <p className="lead">Inter Tight carries the work: dense, calm, legible at 13 px.</p>
          <p className="mono">JetBrains Mono · 14:02:51 · reboot ≤ 2/h · 0x7f3a</p>
        </article>
        <article className="panel">
          <p className="eyebrow">Materials & controls</p>
          <div className="stat-row"><div><span className="eyebrow">Phones</span><span className="num">24</span></div><div><span className="eyebrow">Incidents</span><span className="num warn">1</span></div><div><span className="eyebrow">Spent</span><span className="num">$4.12</span></div></div>
          <div className="row"><button className="btn primary">Approve</button><button className="btn">Reject</button><button className="btn ghost">Details</button><button className="btn danger">Stop</button></div>
        </article>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Lab /></StrictMode>);
