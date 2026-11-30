import { useEffect, useState } from "react";
import { api } from "../api";
import { fmtDateTime, useL, useLang } from "../i18n";
import { Card, Empty, PageHead } from "../ui/kit";

interface Ev { id: number; ts: string; actor: string; actor_name: string; type: string; payload: Record<string, unknown> }

/** Лента — только реальные записи журнала. Полный Agent Activity Center — волна 2. */
export function EventsPage() {
  const L = useL();
  const { lang } = useLang();
  const initial = new URLSearchParams(location.hash.split("?")[1] ?? "").get("type") ?? "";
  const [events, setEvents] = useState<Ev[] | null>(null);
  const [type, setType] = useState(initial in L.journal.types ? initial : "");
  useEffect(() => {
    const load = () => api<{ events: Ev[] }>(`/v1/events?limit=200${type ? `&type=${encodeURIComponent(type)}` : ""}`).then((r) => setEvents(r.events)).catch(() => {});
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [type]);
  const C = L.journal.cols;
  return (
    <>
      <PageHead title={L.journal.title} icon="journal">
        <select value={type} onChange={(e) => setType(e.target.value)} aria-label={L.journal.type}>
          {Object.entries(L.journal.types).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
      </PageHead>
      {events && events.length === 0 ? <Card><Empty icon="journal" title={L.journal.empty} /></Card> : (
        <div className="table-wrap card">
          <table className="table">
            <thead><tr><th>{C.time}</th><th>{C.event}</th><th>{C.who}</th><th>{C.details}</th></tr></thead>
            <tbody>{(events ?? []).map((e) => (
              <tr key={e.id}><td className="small mono nowrap">{fmtDateTime(lang, e.ts)}</td><td>{e.type}</td><td className="small">{e.actor_name}</td><td className="small mono ellipsis">{JSON.stringify(e.payload)}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </>
  );
}
