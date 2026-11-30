import { useEffect, useState } from "react";
import { api, type ActionRow, type Apk, type Device, type Me } from "../api";
import { useL } from "../i18n";
import type { Dict } from "../i18n/ru";
import { usePulse } from "../pulse";
import { Card, Empty, PageHead, useAgo } from "../ui/kit";

export function ApprovalsPage({ me }: { me: Me }) {
  const L = useL();
  const A = L.approvals;
  const ago = useAgo();
  const { refresh } = usePulse();
  const [rows, setRows] = useState<ActionRow[] | null>(null);
  const [devices, setDevices] = useState<Map<string, Device>>(new Map());
  const [apks, setApks] = useState<Map<string, Apk>>(new Map());
  const [totp, setTotp] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState("");
  const load = async () => {
    const [a, d, k] = await Promise.all([
      api<{ actions: ActionRow[] }>("/v1/actions?status=awaiting_approval"),
      api<{ devices: Device[] }>("/v1/devices?retired=1"),
      api<{ apks: Apk[] }>("/v1/apks"),
    ]);
    setRows(a.actions);
    setDevices(new Map(d.devices.map((x) => [x.id, x])));
    setApks(new Map(k.apks.map((x) => [x.sha256, x])));
  };
  useEffect(() => { void load().catch((e) => setMsg(e.message)); const t = setInterval(() => load().catch(() => {}), 5000); return () => clearInterval(t); }, []);

  const decide = async (a: ActionRow, decision: "approve" | "reject") => {
    try {
      await api(`/v1/actions/${a.id}/${decision}`, { body: totp[a.id] ? { totp: totp[a.id] } : {} });
      setMsg(decision === "approve" ? A.approved : A.rejected);
      await load();
      refresh();
    } catch (e) {
      setMsg((e as Error).message === "totp required" ? A.totpRequired : (e as Error).message);
    }
  };
  if (!rows) return <p className="muted">{L.common.loading}</p>;
  return (
    <>
      <PageHead title={A.title} icon="approvals" />
      {msg && <p className="small" role="status">{msg}</p>}
      {rows.length === 0 ? <Card><Empty icon="approvals" title={A.empty} /></Card> : rows.map((a) => {
        const apk = a.params?.apkSha256 ? apks.get(a.params.apkSha256) : undefined;
        const canApprove = me.role === "owner" || !a.requires_totp;
        const who = L.actors[a.actor.split(":")[0] as keyof Dict["actors"]] ?? a.actor;
        return (
          <Card key={a.id} title={L.actions[a.type as keyof Dict["actions"]] ?? a.type} className="approval">
            <p>{A.devices(a.device_ids.map((id) => devices.get(id)?.name ?? id).join(", "))}</p>
            {apk && <p>{A.apk}: <strong>{apk.package}</strong> {apk.version_name} (code {apk.version_code}) · {A.signature} {apk.signature} · <span className="mono small">{apk.sha256}</span></p>}
            {a.params?.packageName && <p>{A.pkg}: <span className="mono">{a.params.packageName}</span></p>}
            <p className="muted small">{A.requested(who, ago(a.created_at), a.reason)}</p>
            <div className="row">
              {a.requires_totp && <input inputMode="numeric" maxLength={6} placeholder={A.totpPh} aria-label={A.totpAria} value={totp[a.id] ?? ""} onChange={(e) => setTotp({ ...totp, [a.id]: e.target.value.replace(/\D/g, "") })} />}
              <button className="primary" disabled={!canApprove} onClick={() => decide(a, "approve")}>{A.approve}</button>
              <button onClick={() => decide(a, "reject")}>{A.reject}</button>
              {!canApprove && <span className="muted small">{A.ownerOnly}</span>}
            </div>
          </Card>
        );
      })}
    </>
  );
}
