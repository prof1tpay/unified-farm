import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type FlowEdgeKey, type FlowStats, type Pulse, type Trace, type TraceNode } from "../api";
import { fmtDateTime, fmtMoney, useL, useLang } from "../i18n";
import type { Dict } from "../i18n/ru";
import { usePulse } from "../pulse";
import { Icon, type IconName } from "../ui/Icon";
import { Empty, PageHead, useAgo } from "../ui/kit";
import { gateReason, WithRefs, type Ref } from "./Chief";

/**
 * «Решения» в виде холста узлов (как в n8n): кто запросил → Шеф → Policy Gate → человек → исполнение.
 * Счётчики на линиях — из /v1/flow/stats за выбранный период. Огонёк бежит по линии только тогда,
 * когда счётчик этой линии вырос между двумя опросами — то есть произошло реальное событие. Без событий холст неподвижен.
 */

// ── Геометрия схемы (логические пиксели; холст масштабируется под ширину) ─────────────────────────
const W = 1372;
const H = 560;
const NW = 188;
const NH = 128;
type NodeId = "agents" | "operator" | "rules" | "chief" | "gate" | "human" | "exec";
const POS: Record<NodeId, { x: number; y: number }> = {
  agents: { x: 24, y: 64 }, operator: { x: 24, y: 404 }, rules: { x: 330, y: 64 }, chief: { x: 580, y: 264 },
  gate: { x: 900, y: 214 }, human: { x: 1160, y: 64 }, exec: { x: 1160, y: 404 },
};
const ICON: Record<NodeId, IconName> = { agents: "agent", operator: "human", rules: "rules", chief: "chief", gate: "gate", human: "approvals", exec: "bolt" };
const HREF: Record<NodeId, string> = {
  agents: "#/devices", operator: "#/events", rules: "#/incidents", chief: "#/chief", gate: "#/events?type=gate.", human: "#/approvals", exec: "#/events?type=action.",
};
type Side = "l" | "r" | "t" | "b";
const port = (id: NodeId, side: Side) => {
  const { x, y } = POS[id];
  return side === "l" ? { x, y: y + NH / 2 } : side === "r" ? { x: x + NW, y: y + NH / 2 } : side === "t" ? { x: x + NW / 2, y } : { x: x + NW / 2, y: y + NH };
};
const NORMAL: Record<Side, [number, number]> = { l: [-1, 0], r: [1, 0], t: [0, -1], b: [0, 1] };

/** Кривая Безье между портами (как связи в n8n) и её середина для подписи. */
function curve(a: { x: number; y: number }, as: Side, b: { x: number; y: number }, bs: Side) {
  const k = Math.max(40, Math.min(160, Math.hypot(b.x - a.x, b.y - a.y) * 0.45));
  const c1 = { x: a.x + NORMAL[as][0] * k, y: a.y + NORMAL[as][1] * k };
  const c2 = { x: b.x + NORMAL[bs][0] * k, y: b.y + NORMAL[bs][1] * k };
  return {
    d: `M${a.x},${a.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${b.x},${b.y}`,
    mid: { x: (a.x + 3 * c1.x + 3 * c2.x + b.x) / 8, y: (a.y + 3 * c1.y + 3 * c2.y + b.y) / 8 },
  };
}

interface EdgeDef { key: FlowEdgeKey; from: NodeId; fs: Side; to: NodeId; ts: Side; label: keyof Dict["flow"]["edges"]; tone?: "error" }
const EDGES: EdgeDef[] = [
  { key: "agentToRules", from: "agents", fs: "r", to: "rules", ts: "l", label: "incidents" },
  { key: "rulesToChief", from: "rules", fs: "b", to: "chief", ts: "l", label: "triage" },
  { key: "operatorToChief", from: "operator", fs: "r", to: "chief", ts: "b", label: "questions" },
  { key: "rulesToGate", from: "rules", fs: "r", to: "gate", ts: "l", label: "runbookActions" },
  { key: "chiefToGate", from: "chief", fs: "r", to: "gate", ts: "l", label: "proposals" },
  { key: "operatorToGate", from: "operator", fs: "r", to: "gate", ts: "b", label: "requests" },
  { key: "gateToHuman", from: "gate", fs: "r", to: "human", ts: "l", label: "needsApproval" },
  { key: "gateToAgent", from: "gate", fs: "r", to: "exec", ts: "l", label: "allowed" },
  { key: "humanToAgent", from: "human", fs: "b", to: "exec", ts: "t", label: "approved" },
];
/** Тупики: отказ Gate и отказ человека — короткая красная ветка вверх от узла. */
const STUBS: { key: FlowEdgeKey; at: NodeId; label: keyof Dict["flow"]["edges"] }[] = [
  { key: "gateDenied", at: "gate", label: "denied" },
  { key: "humanRejected", at: "human", label: "rejected" },
];

function useFitScale(width: number) {
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setScale(Math.min(1, el.clientWidth / width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [width]);
  return { box, scale };
}

function maxTs(...xs: (string | null | undefined)[]) {
  const v = xs.filter((x): x is string => !!x).sort().at(-1);
  return v ?? null;
}

function Scheme({ stats, pulse }: { stats: FlowStats | null; pulse: Pulse | null }) {
  const L = useL();
  const ago = useAgo();
  const { box, scale } = useFitScale(W);
  const prev = useRef<Record<string, number> | null>(null);
  const [sparks, setSparks] = useState<{ id: number; key: FlowEdgeKey }[]>([]);
  const reduced = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Огонёк — только если счётчик линии вырос (новое реальное событие), не по таймеру.
  useEffect(() => {
    if (!stats) return;
    const before = prev.current;
    prev.current = { ...stats.edges, hours: stats.hours };
    if (!before || before.hours !== stats.hours || reduced) return;
    const grown = EDGES.filter((e) => stats.edges[e.key] > (before[e.key] ?? 0)).map((e) => e.key);
    if (!grown.length) return;
    const id = Date.now();
    setSparks((s) => [...s, ...grown.map((key, i) => ({ id: id + i, key }))]);
    // Без отмены в cleanup: смена периода не должна оставить огонёк застывшим на конце линии.
    setTimeout(() => setSparks((s) => s.filter((x) => x.id < id || x.id >= id + grown.length)), 1600);
  }, [stats]);

  const e = stats?.edges;
  const la = stats?.lastActivity ?? {};
  const hostSeen = maxTs(...(pulse?.hosts ?? []).map((h) => h.last_seen));
  const last: Record<NodeId, string | null> = {
    agents: hostSeen, operator: null, rules: maxTs(la.incident, la.runbook), chief: la.chief ?? null,
    gate: la.gate ?? null, human: la.human ?? null, exec: la.agent ?? null,
  };
  const nodeStatus = (id: NodeId): "ok" | "warn" | "error" | "muted" => {
    if (!pulse) return "muted";
    if (id === "agents") return pulse.hosts.length === 0 ? "muted" : pulse.hosts.some((h) => !h.online) ? "error" : pulse.hosts.some((h) => !h.adb_ok) ? "warn" : "ok";
    if (id === "chief") return pulse.chief.available ? (pulse.chief.thinking ? "ok" : "ok") : "error";
    if (id === "human") return pulse.waiting > 0 ? "warn" : "ok";
    if (id === "rules") return pulse.incidents.high ? "error" : pulse.incidents.open ? "warn" : "ok";
    if (id === "gate") return pulse.emergency.length ? "error" : "ok";
    if (id === "exec") return (e?.agentFailed ?? 0) > 0 ? "warn" : "ok";
    return "ok";
  };
  const extra = (id: NodeId) => {
    if (!pulse || !e) return null;
    if (id === "agents") return `${pulse.devices.total - pulse.devices.problem} / ${pulse.devices.total}`;
    if (id === "rules") return e.runbooks ? `${L.flow.edges.runbookActions}: ${e.runbooks}` : null;
    if (id === "chief") return pulse.chief.thinking ? L.sphere.thinking : pulse.chief.available ? null : L.sphere.off(pulse.chief.reason ?? "");
    if (id === "human") return pulse.waiting ? L.sphere.waiting(pulse.waiting) : null;
    if (id === "gate") return pulse.emergency.length ? `${L.emergency.banner} ${pulse.emergency.map((s) => L.emergency.switches[s as keyof Dict["emergency"]["switches"]] ?? s).join(", ")}` : null;
    if (id === "exec") return `${L.flow.edges.done}: ${e.agentDone} · ${L.flow.edges.failed}: ${e.agentFailed}`;
    return null;
  };

  const ids = Object.keys(POS) as NodeId[];
  return (
    <>
      <div className="flow-fit" ref={box} style={{ height: H * scale }}>
        <div className="flow-canvas dot-grid" style={{ width: W, height: H, transform: `scale(${scale})` }} role="group" aria-label={L.flow.schemeAria}>
          <svg width={W} height={H} className="flow-svg" aria-hidden="true">
            <defs>
              <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className="arrow-head" />
              </marker>
              <marker id="arrow-on" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className="arrow-head on" />
              </marker>
            </defs>
            {EDGES.map((ed) => {
              const { d } = curve(port(ed.from, ed.fs), ed.fs, port(ed.to, ed.ts), ed.ts);
              const n = e?.[ed.key] ?? 0;
              return (
                <g key={ed.key}>
                  <path d={d} className={`edge ${n > 0 ? "on" : "off"}`} style={{ strokeWidth: n > 0 ? 1.5 + Math.min(3, Math.log10(n + 1) * 2) : 1.25 }} markerEnd={`url(#${n > 0 ? "arrow-on" : "arrow"})`} />
                  {sparks.filter((s) => s.key === ed.key).map((s) => (
                    <circle key={s.id} r="5" className="spark"><animateMotion dur="1.4s" repeatCount="1" fill="freeze" path={d} /></circle>
                  ))}
                </g>
              );
            })}
            {STUBS.map((s) => {
              const p = port(s.at, "t");
              const n = e?.[s.key] ?? 0;
              return <path key={s.key} d={`M${p.x},${p.y} L${p.x},${p.y - 30}`} className={`edge stub ${n > 0 ? "denied" : "off"}`} />;
            })}
          </svg>
          {EDGES.map((ed) => {
            const { mid } = curve(port(ed.from, ed.fs), ed.fs, port(ed.to, ed.ts), ed.ts);
            const n = e?.[ed.key] ?? 0;
            return (
              <span key={ed.key} className={`edge-label ${n > 0 ? "on" : ""}`} style={{ left: mid.x, top: mid.y }} aria-hidden="true">
                <b>{n}</b> {L.flow.edges[ed.label]}
              </span>
            );
          })}
          {STUBS.map((s) => {
            const p = port(s.at, "t");
            const n = e?.[s.key] ?? 0;
            return <span key={s.key} className={`edge-label stub ${n > 0 ? "denied" : ""}`} style={{ left: p.x, top: p.y - 42 }} aria-hidden="true">✕ <b>{n}</b> {L.flow.edges[s.label]}</span>;
          })}
          {ids.map((id) => (
            <a key={id} href={HREF[id]} className={`flow-node tone-${nodeStatus(id)}`} style={{ left: POS[id].x, top: POS[id].y, width: NW, height: NH }}>
              <span className="fn-head"><span className="fn-icon"><Icon name={ICON[id]} size={16} /></span><span className="fn-title">{L.flow.nodes[id]}</span><span className="dot" /></span>
              <span className="fn-hint">{L.flow.nodeHints[id]}</span>
              {extra(id) && <span className="fn-extra">{extra(id)}</span>}
              <span className="fn-last">{last[id] ? L.flow.lastAt(ago(last[id])) : id === "operator" ? "" : L.flow.noActivity}</span>
              <span className="port in" aria-hidden="true" /><span className="port out" aria-hidden="true" />
              <span className="sr-only">
                {EDGES.filter((ed) => ed.from === id).map((ed) => `${L.flow.edgeAria(L.flow.nodes[ed.from], L.flow.nodes[ed.to], L.flow.edges[ed.label], e?.[ed.key] ?? 0)}. `).join("")}
                {STUBS.filter((st) => st.at === id).map((st) => `${L.flow.edges[st.label]}: ${e?.[st.key] ?? 0}. `).join("")}
              </span>
            </a>
          ))}
        </div>
      </div>
      {/* Узкий экран: холст не читается — та же схема списком. */}
      <div className="flow-list">
        <ul className="flow-nodes-list">
          {ids.map((id) => (
            <li key={id}>
              <a href={HREF[id]} className={`flow-chip tone-${nodeStatus(id)}`}><Icon name={ICON[id]} size={16} /><strong>{L.flow.nodes[id]}</strong>
                <span className="small muted">{last[id] ? L.flow.lastAt(ago(last[id])) : ""}{extra(id) ? ` · ${extra(id)}` : ""}</span></a>
              <ul className="flow-edges-list">
                {EDGES.filter((ed) => ed.from === id).map((ed) => (
                  <li key={ed.key} className="small">{L.flow.edgeAria(L.flow.nodes[ed.from], L.flow.nodes[ed.to], L.flow.edges[ed.label], e?.[ed.key] ?? 0)}</li>
                ))}
                {STUBS.filter((s) => s.at === id).map((s) => <li key={s.key} className="small">✕ {L.flow.edges[s.label]}: {e?.[s.key] ?? 0}</li>)}
              </ul>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

// ── Трассы: каждая — маленький холст: источник → Шеф → ветки Gate → человек → телефон ───────────────
const TW = 200;
const TH = 86;
const GX = 52;
const GY = 18;
type Kind = keyof Dict["flow"]["kinds"];
interface Placed { n: TraceNode; kind: Kind; col: number; row: number; key: string }

function placeTrace(t: Trace): { nodes: Placed[]; links: [string, string][]; cols: number; rows: number; empty: boolean } {
  const nodes: Placed[] = [];
  const links: [string, string][] = [];
  const srcKind: Kind = t.type === "runbook" ? "runbook" : t.source.link?.startsWith("#/incidents") ? "incident" : "question";
  nodes.push({ n: t.source, kind: srcKind, col: 0, row: 0, key: "s" });
  let head = "s";
  let col = 1;
  if (t.middle) { nodes.push({ n: t.middle, kind: "chief", col: 1, row: 0, key: "m" }); links.push(["s", "m"]); head = "m"; col = 2; }
  const attempts = t.branches.filter((b) => !(b.nodes.length === 1 && b.nodes[0]!.meta && "outcome" in b.nodes[0]!.meta));
  const outcome = t.branches.find((b) => !attempts.includes(b))?.nodes[0];
  let maxCol = col - 1;
  attempts.forEach((b, row) => {
    let prev = head;
    b.nodes.forEach((n, i) => {
      const key = `b${row}:${i}`;
      nodes.push({ n, kind: n.kind === "source" ? "outcome" : (n.kind as Kind), col: col + i, row, key });
      links.push([prev, key]);
      prev = key;
      maxCol = Math.max(maxCol, col + i);
    });
  });
  if (outcome) {
    const key = "o";
    nodes.push({ n: outcome, kind: "outcome", col: maxCol + 1, row: 0, key });
    attempts.forEach((b, row) => links.push([`b${row}:${b.nodes.length - 1}`, key]));
    if (!attempts.length) links.push([head, key]);
    maxCol += 1;
  }
  return { nodes, links, cols: maxCol + 1, rows: Math.max(1, attempts.length), empty: !attempts.length && !outcome };
}

/** Метки фактов [D-…]/[I-…] в превью узла → подписи объектов (ссылки — в панели подробностей). */
const refsOf = (n: TraceNode): Ref[] => (Array.isArray(n.meta?.refs) ? (n.meta!.refs as Ref[]) : []);
function plainRefs(text: string, refs: Ref[]) {
  const map = new Map(refs.map((r) => [r.token, r.label]));
  return text.replace(/\[([A-Z]-?[0-9a-z-]+|\?)\]/g, (_, t: string) => (map.has(t) ? `«${map.get(t)}»` : "")).replace(/\s{2,}/g, " ").trim();
}

function nodeText(L: Dict, p: Placed): { title: string; detail: string } {
  const { n } = p;
  const meta = n.meta ?? {};
  switch (p.kind) {
    case "incident":
      return { title: n.title, detail: meta.trigger === "auto" ? L.flow.triageAuto : n.detail };
    case "question":
      return { title: n.title, detail: [n.detail, meta.channel === "telegram" ? "Telegram" : ""].filter(Boolean).join(" · ") };
    case "runbook":
      return { title: `${L.runbooks[meta.runbook as keyof Dict["runbooks"]] ?? String(meta.runbook ?? "")} · ${n.title}`, detail: n.detail };
    case "chief":
      return { title: n.title, detail: plainRefs(n.detail, refsOf(n)) };
    case "gate": {
      const decision = String(meta.decision ?? n.detail);
      const d = L.flow.gate[decision as keyof Dict["flow"]["gate"]] ?? decision;
      return { title: L.actions[n.title as keyof Dict["actions"]] ?? n.title, detail: decision === "deny" ? `${d}: ${gateReason(L, n.detail)}` : d };
    }
    case "human":
      return n.status === "pending" ? { title: L.flow.waitingHuman, detail: "" }
        : { title: n.detail === "approved" ? L.flow.approvedBy(n.title) : L.flow.rejectedBy(n.title), detail: "" };
    case "agent":
      return { title: L.actionStatus[n.title as keyof Dict["actionStatus"]] ?? n.title, detail: n.detail };
    case "outcome":
      return { title: L.runStatus[n.title as keyof Dict["runStatus"]] ?? n.title, detail: n.detail === "incident" ? L.incidents.title : "" };
  }
}

const KIND_ICON: Record<Kind, IconName> = { question: "chat", incident: "incidents", runbook: "rules", chief: "chief", gate: "gate", human: "approvals", agent: "agent", outcome: "flow" };
const TONE: Record<string, string> = { ok: "ok", warn: "warn", error: "error", pending: "warn", info: "info" };

export function TraceCanvas({ t, selected, onSelect }: { t: Trace; selected: string | null; onSelect: (key: string, p: Placed) => void }) {
  const L = useL();
  const { lang } = useLang();
  const lay = useMemo(() => placeTrace(t), [t]);
  const at = (p: Placed) => ({ x: p.col * (TW + GX), y: p.row * (TH + GY) });
  const byKey = new Map(lay.nodes.map((p) => [p.key, p]));
  const width = lay.cols * (TW + GX) - GX;
  const height = lay.rows * (TH + GY) - GY;
  return (
    <div className="trace-scroll">
      <div className="trace-canvas" style={{ width: width + (lay.empty ? 220 : 0), height }}>
        <svg width={width + (lay.empty ? 220 : 0)} height={height} className="flow-svg" aria-hidden="true">
          {lay.links.map(([a, b]) => {
            const pa = byKey.get(a)!, pb = byKey.get(b)!;
            const A = at(pa), B = at(pb);
            const { d } = curve({ x: A.x + TW, y: A.y + TH / 2 }, "r", { x: B.x, y: B.y + TH / 2 }, "l");
            const tone = pb.n.status === "error" ? "denied" : pb.n.status === "pending" ? "wait" : "on";
            return <path key={`${a}-${b}`} d={d} className={`edge ${tone}`} />;
          })}
          {lay.empty && <path d={`M${width},${TH / 2} L${width + 40},${TH / 2}`} className="edge off" />}
        </svg>
        {lay.nodes.map((p) => {
          const { x, y } = at(p);
          const tx = nodeText(L, p);
          const id = `${t.id}/${p.key}`;
          return (
            <button key={p.key} type="button" className={`trace-node tone-${TONE[p.n.status] ?? "muted"} ${selected === id ? "selected" : ""}`}
              style={{ left: x, top: y, width: TW, height: TH }} onClick={() => onSelect(id, p)} aria-pressed={selected === id}
              aria-label={`${L.flow.kinds[p.kind]}: ${tx.title}${tx.detail ? `. ${tx.detail}` : ""}`}>
              <span className="tn-kind"><Icon name={KIND_ICON[p.kind]} size={14} />{L.flow.kinds[p.kind]}{p.n.at && <span className="tn-time">{fmtDateTime(lang, p.n.at)}</span>}</span>
              <span className="tn-title">{tx.title || "—"}</span>
              {tx.detail && <span className="tn-detail">{tx.detail}</span>}
            </button>
          );
        })}
        {lay.empty && <span className="trace-end small muted" style={{ left: width + 48, top: TH / 2 }}>{L.flow.noProposals}</span>}
      </div>
    </div>
  );
}

function Detail({ sel, onClose }: { sel: { id: string; p: Placed }; onClose: () => void }) {
  const L = useL();
  const { lang } = useLang();
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    addEventListener("keydown", onKey);
    box.current?.focus();
    return () => removeEventListener("keydown", onKey);
  }, [sel.id]);
  const { p } = sel;
  const tx = nodeText(L, p);
  const meta = p.n.meta ?? {};
  return (
    <aside className="card trace-detail" ref={box} tabIndex={-1} role="dialog" aria-modal="false" aria-label={`${L.flow.kinds[p.kind]}: ${tx.title}`}>
      <div className="card-head"><h2><Icon name={KIND_ICON[p.kind]} size={16} /> {L.flow.kinds[p.kind]}</h2><button className="icon-btn" onClick={onClose} aria-label={L.common.close}><Icon name="close" /></button></div>
      <p className="detail-title">{tx.title}</p>
      {p.kind === "chief" ? <p className="detail-text"><WithRefs text={p.n.detail} refs={refsOf(p.n)} /></p> : tx.detail && <p className="detail-text">{tx.detail}</p>}
      <dl className="kv small">
        {p.n.at && <><dt>{L.flow.at}</dt><dd>{fmtDateTime(lang, p.n.at)}</dd></>}
        {p.kind === "chief" && <><dt>{L.flow.model}</dt><dd className="mono">{p.n.title}</dd></>}
        {p.kind === "chief" && typeof meta.costUsd === "number" && <><dt>{L.flow.cost}</dt><dd>{fmtMoney(meta.costUsd)}</dd></>}
      </dl>
      {p.kind === "chief" && meta.unsupported === true && <p className="warn-text small">⚠ {L.flow.noRefsWarn}</p>}
      {p.n.link && <a href={p.n.link} className="small">{L.flow.openSource} →</a>}
    </aside>
  );
}

function Traces() {
  const L = useL();
  const ago = useAgo();
  const [type, setType] = useState<"" | "chief" | "runbook">("");
  const [list, setList] = useState<Trace[] | null>(null);
  const [sel, setSel] = useState<{ id: string; p: Placed } | null>(null);
  useEffect(() => {
    const load = () => api<{ traces: Trace[] }>(`/v1/flow/traces?limit=30${type ? `&type=${type}` : ""}`).then((r) => setList(r.traces)).catch(() => {});
    void load();
    const t = setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => clearInterval(t);
  }, [type]);
  return (
    <>
      <div className="seg" role="radiogroup" aria-label={L.flow.filter}>
        {([["", L.flow.filterAll], ["chief", L.flow.filterChief], ["runbook", L.flow.filterRunbook]] as const).map(([v, label]) => (
          <button key={v} role="radio" aria-checked={type === v} className={type === v ? "on" : ""} onClick={() => setType(v)}>{label}</button>
        ))}
      </div>
      {!list ? <p className="muted">{L.common.loading}</p> : list.length === 0 ? <Empty icon="flow" title={L.flow.emptyTraces} /> : (
        <div className="traces-grid">
          <p className="small muted">{L.flow.selectHint}</p>
          <ol className="trace-list">
            {list.map((t) => (
              <li key={t.id} className="card trace dot-grid">
                <p className="trace-meta small muted">{t.type === "chief" ? L.flow.kinds.chief : L.flow.kinds.runbook} · {ago(t.at)}</p>
                <TraceCanvas t={t} selected={sel?.id ?? null} onSelect={(id, p) => setSel(sel?.id === id ? null : { id, p })} />
              </li>
            ))}
          </ol>
          {sel && <Detail sel={sel} onClose={() => setSel(null)} />}
        </div>
      )}
    </>
  );
}

export function FlowPage({ tab }: { tab: "scheme" | "traces" }) {
  const L = useL();
  const { pulse } = usePulse();
  const [hours, setHours] = useState(() => { try { return Number(localStorage.getItem("pfo.flow.hours")) || 24; } catch { return 24; } });
  const [stats, setStats] = useState<FlowStats | null>(null);
  useEffect(() => {
    if (tab !== "scheme") return;
    const load = () => api<FlowStats>(`/v1/flow/stats?hours=${hours}`).then(setStats).catch(() => {});
    void load();
    const t = setInterval(() => { if (!document.hidden) void load(); }, 3000);
    return () => clearInterval(t);
  }, [hours, tab]);
  const pick = (h: number) => { setHours(h); setStats(null); try { localStorage.setItem("pfo.flow.hours", String(h)); } catch { /* приватный режим */ } };
  return (
    <>
      <PageHead title={L.flow.title} icon="flow">
        <div className="seg" role="tablist" aria-label={L.flow.title}>
          <a role="tab" aria-selected={tab === "scheme"} className={tab === "scheme" ? "on" : ""} href="#/flow">{L.flow.tabScheme}</a>
          <a role="tab" aria-selected={tab === "traces"} className={tab === "traces" ? "on" : ""} href="#/flow?tab=traces">{L.flow.tabTraces}</a>
        </div>
        {tab === "scheme" && (
          <div className="seg" role="radiogroup" aria-label={L.flow.period}>
            {[1, 24, 168].map((h) => <button key={h} role="radio" aria-checked={hours === h} className={hours === h ? "on" : ""} onClick={() => pick(h)}>{L.flow.periods[h]}</button>)}
          </div>
        )}
      </PageHead>
      <p className="muted small lead">{L.flow.lead}</p>
      {tab === "scheme" ? <Scheme stats={stats} pulse={pulse} /> : <Traces />}
    </>
  );
}
