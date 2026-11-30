import { useEffect, useState } from "react";
import { api, type IncidentRow, type Trace } from "../api";
import { useL } from "../i18n";
import { usePulse } from "../pulse";
import { Card, Empty, PageHead, Stat, useAgo } from "../ui/kit";
import { ChiefCore } from "../chief/ChiefCore";
import { useChief, useShell } from "../ui/shell";
import { stripRefs } from "./Chief";
import { TraceCanvas } from "./Flow";
import { IncidentList } from "./Incidents";

interface Summary { id: string; ts: string; text: string; ai: boolean; period: string }

/** Обзор: сфера и слово Шефа, три главных числа, открытые инциденты и последние решения — всё из реальных данных. */
export function OverviewPage() {
  const L = useL();
  const ago = useAgo();
  const { pulse } = usePulse();
  const { openChat } = useShell();
  const { state, name, desc } = useChief();
  const [summary, setSummary] = useState<Summary | null | undefined>(undefined);
  const [incidents, setIncidents] = useState<IncidentRow[]>([]);
  const [traces, setTraces] = useState<Trace[]>([]);
  useEffect(() => {
    const load = () => {
      void api<{ summary: Summary | null }>("/v1/chief/status").then((s) => setSummary(s.summary)).catch(() => setSummary(null));
      void api<{ incidents: IncidentRow[] }>("/v1/incidents?status=open").then((r) => setIncidents(r.incidents.slice(0, 5))).catch(() => {});
      void api<{ traces: Trace[] }>("/v1/flow/traces?limit=3").then((r) => setTraces(r.traces)).catch(() => {});
    };
    load();
    const t = setInterval(() => { if (!document.hidden) load(); }, 10_000);
    return () => clearInterval(t);
  }, []);

  const d = pulse?.devices;
  const pending = (d?.pending_enroll ?? 0) + (d?.unauthorized ?? 0) + (d?.discovered ?? 0);
  const noPhones = pulse !== null && (d?.total ?? 0) === 0;

  return (
    <>
      <PageHead title={L.overview.title} icon="overview" />
      <section className="hero force-dark" data-core-host>
        <div className="hero-arches" aria-hidden="true" />
        <a href="#/chief" className="hero-core" aria-label={`${L.nav.chief}: ${name}`}>
          <ChiefCore state={state} size={240} label={name} interactive />
        </a>
        <div className="hero-text">
          <span className="eyebrow">{L.chamber.eyebrow}</span>
          <h2 className="display hero-state" aria-live="polite">{name}</h2>
          <p className="hero-desc">{desc}</p>
          {summary === undefined ? <p className="muted">{L.common.loading}</p>
            : summary ? (
              <>
                <p className="small muted">{L.overview.summaryAt(ago(summary.ts))}{summary.ai ? "" : ` · ${L.overview.onlyNumbers}`}</p>
                <pre className="summary hero-summary">{stripRefs(summary.text)}</pre>
              </>
            ) : <p className="muted small">{L.overview.noSummary}</p>}
          <div className="row">
            <button className="primary" onClick={openChat}>{L.overview.ask}</button>
            <a className="btn-link" href="#/chief">{L.sphere.fullPage} →</a>
          </div>
        </div>
      </section>

      {noPhones ? (
        <Card>
          <Empty icon="devices" title={L.overview.emptyTitle}>
            <ol className="steps">{L.overview.emptySteps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          </Empty>
        </Card>
      ) : (
        <>
          {pending > 0 && (
            <p className="notice"><a href="#/devices">{L.overview.newPhones(pending)} → {L.overview.enroll}</a></p>
          )}
          <div className="stats">
            <Stat label={L.overview.problemDevices} value={d ? d.problem : "—"} tone={d && d.problem > 0 ? "error" : "ok"} href="#/devices" />
            <Stat label={L.overview.waitingApprovals} value={pulse ? pulse.waiting : "—"} tone={pulse && pulse.waiting > 0 ? "warn" : undefined} href="#/approvals" />
            <Stat label={L.overview.payback} value="—" tone="muted" hint={L.overview.paybackHint} />
          </div>
          <div className="stats small-stats">
            <Stat label={L.overview.devices} value={d ? d.total : "—"} hint={d ? L.overview.devicesHint(d.online ?? 0, d.total) : undefined} href="#/map" />
            <Stat label={L.overview.incidents} value={pulse ? pulse.incidents.open : "—"} tone={pulse?.incidents.high ? "error" : undefined} hint={pulse ? L.overview.incidentsHint(pulse.incidents.high) : undefined} href="#/incidents" />
          </div>
        </>
      )}

      <div className="overview-grid">
        <Card title={L.overview.openIncidents} actions={<a className="small" href="#/incidents">{L.nav.incidents} →</a>}>
          {incidents.length ? <IncidentList rows={incidents} /> : <p className="muted small">{L.overview.noIncidents}</p>}
        </Card>
        <Card title={L.overview.recent} actions={<a className="small" href="#/flow?tab=traces">{L.overview.allDecisions} →</a>}>
          {traces.length === 0 ? <p className="muted small">{L.overview.recentEmpty}</p> : (
            <ol className="trace-list compact">
              {traces.map((t) => (
                <li key={t.id} className="trace dot-grid">
                  <p className="trace-meta small muted">{ago(t.at)}</p>
                  <TraceCanvas t={t} selected={null} onSelect={() => { location.hash = "#/flow?tab=traces"; }} />
                </li>
              ))}
            </ol>
          )}
        </Card>
      </div>
    </>
  );
}
