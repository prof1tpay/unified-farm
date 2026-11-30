import { Fragment, useEffect, useState } from "react";
import { api, type Account, type Device, type Me, type Sim } from "../api";
import { useL } from "../i18n";
import type { Dict } from "../i18n/ru";
import { Card, Empty, PageHead } from "../ui/kit";
import { ACCOUNT_TONE } from "./Device";
import { SecretsPanel } from "./Secrets";

const PLATFORMS = ["tiktok", "instagram", "youtube", "facebook", "google", "telegram", "other"] as const;
const STATUSES = ["active", "paused", "restricted", "banned", "retired"] as const;

interface Form { platform: string; handle: string; displayName: string; deviceId: string; simId: string; status: string; notes: string }
const EMPTY: Form = { platform: "tiktok", handle: "", displayName: "", deviceId: "", simId: "", status: "active", notes: "" };

function AccountForm({ initial, devices, sims, onSave, onCancel, submitLabel }: {
  initial: Form; devices: Device[]; sims: Sim[]; onSave: (f: Form) => Promise<void>; onCancel?: () => void; submitLabel: string;
}) {
  const L = useL();
  const A = L.accounts;
  const [f, setF] = useState(initial);
  const [msg, setMsg] = useState("");
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  return (
    <form className="account-form" onSubmit={async (e) => { e.preventDefault(); try { await onSave(f); setMsg(""); } catch (err) { setMsg((err as Error).message); } }}>
      <label>{A.platform}<select value={f.platform} onChange={set("platform")}>{PLATFORMS.map((p) => <option key={p} value={p}>{L.platforms[p]}</option>)}</select></label>
      <label>{A.login}<input value={f.handle} onChange={set("handle")} required maxLength={128} autoComplete="off" /></label>
      <label>{A.name}<input value={f.displayName} onChange={set("displayName")} maxLength={128} /></label>
      <label>{A.device}<select value={f.deviceId} onChange={set("deviceId")}><option value="">{A.notLinked}</option>{devices.map((d) => <option key={d.id} value={d.id}>{d.name ?? d.serial}</option>)}</select></label>
      <label>{A.sim}<select value={f.simId} onChange={set("simId")}><option value="">—</option>{sims.map((s) => <option key={s.id} value={s.id}>{s.msisdn ?? s.iccid ?? s.id.slice(0, 8)} {s.operator}</option>)}</select></label>
      <label>{A.status}<select value={f.status} onChange={set("status")}>{STATUSES.map((s) => <option key={s} value={s}>{L.accountStatus[s]}</option>)}</select></label>
      <label className="wide">{A.notes}<textarea value={f.notes} onChange={set("notes")} maxLength={2000} rows={2} /></label>
      <div className="row wide">
        <button className="primary">{submitLabel}</button>
        {onCancel && <button type="button" onClick={onCancel}>{L.common.cancel}</button>}
        {msg && <span className="error-text small" role="alert">{msg}</span>}
      </div>
    </form>
  );
}

const toBody = (f: Form) => ({ ...f, deviceId: f.deviceId || null, simId: f.simId || null });

export function AccountsPage({ me, device = "" }: { me: Me; device?: string }) {
  const L = useL();
  const A = L.accounts;
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [sims, setSims] = useState<Sim[]>([]);
  const [filter, setFilter] = useState({ platform: "", status: "", device, q: "" });
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const load = async () => {
    const qs = new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();
    const [a, d, s] = await Promise.all([
      api<{ accounts: Account[] }>(`/v1/accounts${qs ? `?${qs}` : ""}`), api<{ devices: Device[] }>("/v1/devices"), api<{ sims: Sim[] }>("/v1/sims"),
    ]);
    setAccounts(a.accounts); setDevices(d.devices); setSims(s.sims);
  };
  useEffect(() => { void load().catch(() => {}); }, [filter]);

  const create = async (f: Form) => { await api("/v1/accounts", { body: toBody(f) }); setAdding(false); await load(); };
  const update = async (id: string, f: Form) => { await api(`/v1/accounts/${id}`, { body: toBody(f) }); await load(); };
  const remove = async (a: Account) => {
    if (!confirm(A.deleteConfirm(a.handle))) return;
    try { await api(`/v1/accounts/${a.id}/delete`, { body: {} }); setOpen(null); await load(); } catch (e) { alert((e as Error).message); }
  };
  const C = A.cols;
  return (
    <>
      <PageHead title={A.title} icon="accounts">
        <button className="primary" onClick={() => setAdding(!adding)} aria-expanded={adding}>{adding ? L.common.close : A.new}</button>
      </PageHead>
      <p className="muted small lead">{A.lead}</p>
      {adding && <Card><AccountForm initial={EMPTY} devices={devices} sims={sims} onSave={create} submitLabel={L.common.add} /></Card>}
      <div className="row filters">
        <select aria-label={A.platform} value={filter.platform} onChange={(e) => setFilter({ ...filter, platform: e.target.value })}><option value="">{A.allPlatforms}</option>{PLATFORMS.map((p) => <option key={p} value={p}>{L.platforms[p]}</option>)}</select>
        <select aria-label={A.status} value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })}><option value="">{A.allStatuses}</option>{STATUSES.map((s) => <option key={s} value={s}>{L.accountStatus[s]}</option>)}</select>
        <select aria-label={A.device} value={filter.device} onChange={(e) => setFilter({ ...filter, device: e.target.value })}><option value="">{A.allDevices}</option>{devices.map((d) => <option key={d.id} value={d.id}>{d.name ?? d.serial}</option>)}</select>
        <input aria-label={A.search} placeholder={A.searchPh} value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} />
      </div>
      {!accounts ? <p className="muted">{L.common.loading}</p> : accounts.length === 0 ? <Card><Empty icon="accounts" title={A.empty} /></Card> : (
        <div className="table-wrap card">
          <table className="table">
            <thead><tr><th>{C.platform}</th><th>{C.login}</th><th>{C.device}</th><th>{C.sim}</th><th>{C.status}</th><th>{C.secrets}</th></tr></thead>
            <tbody>
              {accounts.map((a) => (
                <Fragment key={a.id}>
                  <tr className="clickable" onClick={() => setOpen(open === a.id ? null : a.id)} aria-expanded={open === a.id}>
                    <td>{L.platforms[a.platform as keyof Dict["platforms"]] ?? a.platform}</td>
                    <td><button type="button" className="link row-toggle" aria-expanded={open === a.id} onClick={(e) => { e.stopPropagation(); setOpen(open === a.id ? null : a.id); }}><strong>{a.handle}</strong></button>{a.display_name && <div className="muted small">{a.display_name}</div>}</td>
                    <td>{a.device_id ? <a href={`#/devices/${a.device_id}`} onClick={(e) => e.stopPropagation()}>{a.device_name}</a> : <span className="muted">—</span>}</td>
                    <td className="small">{a.sim_msisdn ?? "—"}</td>
                    <td><span className={`state badge tone-${ACCOUNT_TONE[a.status] ?? "muted"}`}>{L.accountStatus[a.status as keyof Dict["accountStatus"]] ?? a.status}</span></td>
                    <td className="small">{a.secrets.length ? a.secrets.map((s) => L.secretKinds[s.kind as keyof Dict["secretKinds"]] ?? s.kind).join(", ") : "—"}</td>
                  </tr>
                  {open === a.id && (
                    <tr>
                      <td colSpan={6} className="expanded">
                        <AccountForm
                          initial={{ platform: a.platform, handle: a.handle, displayName: a.display_name, deviceId: a.device_id ?? "", simId: a.sim_id ?? "", status: a.status, notes: a.notes }}
                          devices={devices} sims={sims} onSave={(f) => update(a.id, f)} submitLabel={L.common.save} onCancel={() => setOpen(null)}
                        />
                        <SecretsPanel ownerType="account" ownerId={a.id} secrets={a.secrets} me={me} kinds={["password", "totp_seed", "backup_codes", "other"]} onChanged={load} />
                        {me.role === "owner" && <button className="danger" onClick={() => remove(a)}>{A.delete}</button>}
                      </td>
                    </tr>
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
