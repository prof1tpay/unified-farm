import { useEffect, useState } from "react";
import { api, type IncidentRow } from "../api";
import { fmtDateTime, fmtMoney, fmtTime, useL, useLang } from "../i18n";
import type { Dict } from "../i18n/ru";
import { Card, PageHead, useAgo } from "../ui/kit";
import { gateReason, Proposals, WithRefs, type Proposal, type Ref } from "./Chief";

interface Advice { id: string; ts: string; text: string; refs: Ref[]; proposals: Proposal[]; unsupported: boolean; model: string; cost: number; trigger?: string }

/** Разбор инцидента Шефом: гипотеза причины со ссылками и предложения (их решает Gate). Бывает по кнопке и автоматически. */
function ChiefAnalysis({ id }: { id: string }) {
  const L = useL();
  const ago = useAgo();
  const [list, setList] = useState<Advice[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const load = () => api<{ advice: Advice[] }>(`/v1/incidents/${id}/advice`).then((r) => setList(r.advice)).catch(() => {});
  useEffect(() => { void load(); const t = setInterval(load, 10_000); return () => clearInterval(t); }, [id]);
  const run = async () => {
    setBusy(true); setMsg("");
    try {
      const r = await api<{ unavailable?: string; text: string }>(`/v1/incidents/${id}/analyze`, { body: {} });
      if (r.unavailable) setMsg(r.text);
      await load();
    } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Card title={L.incidents.analysis}>
      {list.map((a) => (
        <div key={a.id} className="analysis">
          <p className="bubble-text"><WithRefs text={a.text} refs={a.refs} /></p>
          <Proposals list={a.proposals} />
          {a.unsupported && <p className="warn-text small">⚠ {L.chief.noRefs}</p>}
          <p className="muted small">{ago(a.ts)} · {a.model} · {fmtMoney(a.cost)}{a.trigger === "auto" ? ` · ${L.incidents.auto}` : ""}</p>
        </div>
      ))}
      <button onClick={run} disabled={busy}>{busy ? L.incidents.analyzing : list.length ? L.incidents.again : L.incidents.analyze}</button>
      {msg && <p className="small" role="status">{msg}</p>}
    </Card>
  );
}

const SEVERITY_TONE: Record<string, string> = { high: "error", medium: "warn", low: "muted" };

export function SeverityBadge({ severity }: { severity: string }) {
  const L = useL();
  return <span className={`state badge tone-${SEVERITY_TONE[severity] ?? "muted"}`}>{L.severity[severity as keyof Dict["severity"]] ?? severity}</span>;
}

export function IncidentList({ rows }: { rows: IncidentRow[] }) {
  const L = useL();
  const ago = useAgo();
  if (!rows.length) return <p className="muted small">{L.incidents.empty}</p>;
  return (
    <ul className="incidents">
      {rows.map((i) => (
        <li key={i.id}>
          <a href={`#/incidents/${i.id}`}>{i.title}</a>
          <div className="small muted">
            <SeverityBadge severity={i.severity} /> {i.status === "open" ? L.incidents.openState : L.incidents.closedWith(i.resolution ?? "")}
            {" · "}{i.occurrences > 1 ? `${L.incidents.repeated(i.occurrences)} · ` : ""}{L.incidents.lastSeen(ago(i.last_seen))}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function IncidentsPage() {
  const L = useL();
  const [status, setStatus] = useState<"open" | "resolved">("open");
  const [rows, setRows] = useState<IncidentRow[] | null>(null);
  useEffect(() => {
    const load = () => api<{ incidents: IncidentRow[] }>(`/v1/incidents?status=${status}`).then((r) => setRows(r.incidents)).catch(() => {});
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [status]);
  return (
    <>
      <PageHead title={L.incidents.title} icon="incidents">
        <div className="seg" role="radiogroup" aria-label={L.incidents.filter}>
          <button role="radio" aria-checked={status === "open"} className={status === "open" ? "on" : ""} onClick={() => setStatus("open")}>{L.incidents.open}</button>
          <button role="radio" aria-checked={status === "resolved"} className={status === "resolved" ? "on" : ""} onClick={() => setStatus("resolved")}>{L.incidents.resolved}</button>
        </div>
      </PageHead>
      <Card>{rows ? <IncidentList rows={rows} /> : <p className="muted">{L.common.loading}</p>}</Card>
    </>
  );
}

interface Attempt { at: string; action: string; actionId: string; decision: string; reason: string }
interface Detail extends IncidentRow {
  dossier: {
    files?: { name: string; kind: string; size: number; at: string }[];
    logcatExcerpt?: string;
    telemetry?: Record<string, unknown> | null;
    runbook?: { runbook: string; reason: string; attempts: Attempt[] };
    denied?: { actor: { kind: string; id: string }; actorName?: string; reason: string };
    recentEvents?: { ts: string; type: string; actor: string; payload: Record<string, unknown> }[];
  };
  runs: { id: string; runbook: string; status: string; reason: string; attempts: Attempt[]; started_at: string }[];
  actions: { id: string; type: string; status: string; result: { detail?: string } | null }[];
}

export function IncidentPage({ id }: { id: string }) {
  const L = useL();
  const { lang } = useLang();
  const ago = useAgo();
  const I = L.incidents;
  const [inc, setInc] = useState<Detail | null>(null);
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState("");
  const load = () => api<{ incident: Detail }>(`/v1/incidents/${id}`).then((r) => setInc(r.incident)).catch((e) => setMsg(e.message));
  useEffect(() => { void load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [id]);
  if (!inc) return <p className={msg ? "error-text" : "muted"}>{msg || L.common.loading}</p>;
  const byAction = new Map(inc.actions.map((a) => [a.id, a]));
  const shot = inc.dossier.files?.filter((f) => f.kind === "screenshot").at(-1);
  const resolve = async (e: React.FormEvent) => {
    e.preventDefault();
    try { await api(`/v1/incidents/${id}/resolve`, { body: { note } }); setNote(""); await load(); } catch (err) { setMsg((err as Error).message); }
  };
  return (
    <>
      <PageHead title={inc.title} icon="incidents" back={{ href: "#/incidents", label: I.back }} />
      <Card>
        <dl className="kv">
          <dt>{I.severity}</dt><dd><SeverityBadge severity={inc.severity} /></dd>
          <dt>{I.status}</dt><dd>{inc.status === "open" ? I.openState : I.closedAt(ago(inc.resolved_at), inc.resolved_by ?? "", inc.resolution ?? "")}</dd>
          <dt>{I.device}</dt><dd>{inc.device_id ? <a href={`#/devices/${inc.device_id}`}>{inc.device_name ?? inc.device_id}</a> : inc.host_id ? I.host(inc.host_id) : "—"}</dd>
          <dt>{I.rule}</dt><dd className="mono">{inc.rule}</dd>
          <dt>{I.first}</dt><dd>{fmtDateTime(lang, inc.first_seen)}</dd>
          <dt>{I.repeats}</dt><dd>{I.repeatsVal(inc.occurrences, ago(inc.last_seen))}</dd>
        </dl>
        {inc.status === "open" && (
          <form className="row resolve-form" onSubmit={resolve}>
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={I.notePh} aria-label={I.notePh} required maxLength={500} />
            <button className="primary">{I.closeBtn}</button>
          </form>
        )}
        {msg && <p className="error-text small" role="alert">{msg}</p>}
      </Card>

      {inc.runs.length > 0 && (
        <Card title={I.automation}>
          <p className="small muted">{I.automationHint}</p>
          {inc.runs.map((r) => (
            <div key={r.id} className="run">
              <p><strong>{L.runbooks[r.runbook as keyof Dict["runbooks"]] ?? r.runbook}</strong> · {L.runStatus[r.status as keyof Dict["runStatus"]] ?? r.status} · <span className="muted">{r.reason}</span></p>
              <ol className="attempts">
                {r.attempts.map((a, n) => {
                  const act = byAction.get(a.actionId);
                  return (
                    <li key={n}>
                      {fmtTime(lang, a.at)} — {L.actions[a.action as keyof Dict["actions"]] ?? a.action}: {a.decision === "allow" ? I.gateAllowed : I.gateRefused(gateReason(L, a.reason))}
                      {act && <span className="muted"> · {L.actionStatus[act.status as keyof Dict["actionStatus"]] ?? act.status}{act.result?.detail ? `: ${act.result.detail}` : ""}</span>}
                    </li>
                  );
                })}
              </ol>
            </div>
          ))}
        </Card>
      )}

      <ChiefAnalysis id={id} />

      {inc.dossier.denied && (
        <Card title={I.deniedTitle}><p>{I.deniedText(inc.dossier.denied.actorName ?? `${inc.dossier.denied.actor.kind}:${inc.dossier.denied.actor.id}`, gateReason(L, inc.dossier.denied.reason))}</p></Card>
      )}

      {(shot || inc.dossier.logcatExcerpt) && (
        <Card title={I.dossier} className="dossier">
          <div className="dossier-grid">
            {shot && <figure><img src={`/api/v1/incidents/${id}/files/${shot.name}`} alt={I.screenshotAlt} /><figcaption className="small muted">{I.screenshot(ago(shot.at))}</figcaption></figure>}
            {inc.dossier.logcatExcerpt && <div><h3>{I.logcat}</h3><pre className="logcat" tabIndex={0}>{inc.dossier.logcatExcerpt}</pre></div>}
          </div>
        </Card>
      )}

      {inc.dossier.recentEvents && inc.dossier.recentEvents.length > 0 && (
        <Card title={I.eventsBefore}>
          <ul className="history">{inc.dossier.recentEvents.map((e, n) => <li key={n} className="small"><span className="mono">{fmtTime(lang, e.ts)}</span> {e.type} <span className="muted">{e.actor}</span></li>)}</ul>
        </Card>
      )}
    </>
  );
}
