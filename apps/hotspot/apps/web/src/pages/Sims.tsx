import { Fragment, useEffect, useState } from "react";
import { api, type Device, type Me, type Sim } from "../api";
import { useL } from "../i18n";
import type { Dict } from "../i18n/ru";
import { Card, Empty, PageHead } from "../ui/kit";
import { SecretsPanel } from "./Secrets";

interface Form { msisdn: string; iccid: string; operator: string; deviceId: string; slot: string; status: string; notes: string }
const EMPTY: Form = { msisdn: "", iccid: "", operator: "", deviceId: "", slot: "", status: "active", notes: "" };
const toBody = (f: Form) => ({ ...f, msisdn: f.msisdn || null, iccid: f.iccid || null, deviceId: f.deviceId || null, slot: f.slot ? Number(f.slot) : null });
const STATUSES = ["active", "inactive", "blocked", "retired"] as const;

function SimForm({ initial, devices, onSave, submitLabel }: { initial: Form; devices: Device[]; onSave: (f: Form) => Promise<void>; submitLabel: string }) {
  const L = useL();
  const S = L.sims;
  const [f, setF] = useState(initial);
  const [msg, setMsg] = useState("");
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  return (
    <form className="account-form" onSubmit={async (e) => { e.preventDefault(); try { await onSave(f); setMsg(""); } catch (err) { setMsg((err as Error).message); } }}>
      <label>{S.number}<input value={f.msisdn} onChange={set("msisdn")} placeholder="+79001234567" inputMode="tel" /></label>
      <label>{S.iccid}<input value={f.iccid} onChange={set("iccid")} inputMode="numeric" /></label>
      <label>{S.operator}<input value={f.operator} onChange={set("operator")} maxLength={64} /></label>
      <label>{S.device}<select value={f.deviceId} onChange={set("deviceId")}><option value="">{S.notInserted}</option>{devices.map((d) => <option key={d.id} value={d.id}>{d.name ?? d.serial}</option>)}</select></label>
      <label>{S.slot}<select value={f.slot} onChange={set("slot")}><option value="">—</option><option value="1">1</option><option value="2">2</option></select></label>
      <label>{S.status}<select value={f.status} onChange={set("status")}>{STATUSES.map((k) => <option key={k} value={k}>{L.simStatus[k]}</option>)}</select></label>
      <div className="row wide"><button className="primary">{submitLabel}</button>{msg && <span className="error-text small" role="alert">{msg}</span>}</div>
    </form>
  );
}

export function SimsPage({ me }: { me: Me }) {
  const L = useL();
  const S = L.sims;
  const [sims, setSims] = useState<Sim[] | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const load = async () => {
    const [s, d] = await Promise.all([api<{ sims: Sim[] }>("/v1/sims"), api<{ devices: Device[] }>("/v1/devices")]);
    setSims(s.sims); setDevices(d.devices);
  };
  useEffect(() => { void load().catch(() => {}); }, []);
  const C = S.cols;
  return (
    <>
      <PageHead title={S.title} icon="sim"><button className="primary" onClick={() => setAdding(!adding)} aria-expanded={adding}>{adding ? L.common.close : S.new}</button></PageHead>
      {adding && <Card><SimForm initial={EMPTY} devices={devices} submitLabel={L.common.add} onSave={async (f) => { await api("/v1/sims", { body: toBody(f) }); setAdding(false); await load(); }} /></Card>}
      {!sims ? <p className="muted">{L.common.loading}</p> : sims.length === 0 ? <Card><Empty icon="sim" title={S.empty} /></Card> : (
        <div className="table-wrap card">
          <table className="table">
            <thead><tr><th>{C.number}</th><th>{C.operator}</th><th>{C.device}</th><th>{C.status}</th><th>{C.accounts}</th></tr></thead>
            <tbody>
              {sims.map((s) => (
                <Fragment key={s.id}>
                  <tr className="clickable" onClick={() => setOpen(open === s.id ? null : s.id)}>
                    <td><button type="button" className="link row-toggle" aria-expanded={open === s.id} onClick={(e) => { e.stopPropagation(); setOpen(open === s.id ? null : s.id); }}><strong>{s.msisdn ?? "—"}</strong></button>{s.iccid && <div className="muted small mono">{s.iccid}</div>}</td>
                    <td>{s.operator || "—"}</td>
                    <td>{s.device_id ? <a href={`#/devices/${s.device_id}`} onClick={(e) => e.stopPropagation()}>{s.device_name}</a> : "—"}{s.slot ? <span className="muted small"> · {S.slotN(s.slot)}</span> : null}</td>
                    <td>{L.simStatus[s.status as keyof Dict["simStatus"]] ?? s.status}</td>
                    <td>{s.accounts}</td>
                  </tr>
                  {open === s.id && (
                    <tr><td colSpan={5} className="expanded">
                      <SimForm initial={{ msisdn: s.msisdn ?? "", iccid: s.iccid ?? "", operator: s.operator, deviceId: s.device_id ?? "", slot: s.slot ? String(s.slot) : "", status: s.status, notes: s.notes }}
                        devices={devices} submitLabel={L.common.save} onSave={async (f) => { await api(`/v1/sims/${s.id}`, { body: toBody(f) }); await load(); }} />
                      <SecretsPanel ownerType="sim" ownerId={s.id} secrets={s.secrets} me={me} kinds={["pin", "puk", "other"]} onChanged={load} />
                      {me.role === "owner" && <button className="danger" onClick={async () => { if (confirm(S.deleteConfirm)) { await api(`/v1/sims/${s.id}/delete`, { body: {} }); setOpen(null); await load(); } }}>{S.delete}</button>}
                    </td></tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
