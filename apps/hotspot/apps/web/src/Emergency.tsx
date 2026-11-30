import { useEffect, useRef, useState } from "react";
import { api, type Me, type Switch } from "./api";
import { useL } from "./i18n";
import { Icon } from "./ui/Icon";
import { useAgo } from "./ui/kit";

/** Аварийная остановка по пунктам. Нажать может любой, снять — только Owner (проверка на сервере). */
export function useSwitches() {
  const [switches, setSwitches] = useState<Switch[]>([]);
  const load = () => api<{ switches: Switch[] }>("/v1/emergency").then((r) => setSwitches(r.switches)).catch(() => {});
  useEffect(() => { void load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, []);
  return { switches, setSwitches };
}

export function EmergencyBanner({ switches, me, onChange }: { switches: Switch[]; me: Me; onChange: (s: Switch[]) => void }) {
  const L = useL();
  const ago = useAgo();
  const active = switches.filter((s) => s.active);
  if (!active.length) return null;
  const release = async (name: string) => {
    try { onChange((await api<{ switches: Switch[] }>("/v1/emergency", { body: { name, active: false, reason: "" } })).switches); } catch (e) { alert((e as Error).message); }
  };
  return (
    <div className="emergency-banner" role="alert">
      <Icon name="stop" />
      <strong>{L.emergency.banner}</strong>
      {active.map((s) => (
        <span key={s.name} className="em-item">
          {L.emergency.switches[s.name as keyof typeof L.emergency.switches] ?? s.name}
          <span className="small">({ago(s.changed_at)}{s.reason ? ` · «${s.reason}»` : ""})</span>
          {me.role === "owner" && <button className="small-btn" onClick={() => release(s.name)}>{L.emergency.release}</button>}
        </span>
      ))}
      {me.role !== "owner" && <span className="small">{L.emergency.ownerOnly}</span>}
    </div>
  );
}

export function EmergencyButton({ switches, onChange, collapsed, open, setOpen }: {
  switches: Switch[]; onChange: (s: Switch[]) => void; collapsed: boolean; open: boolean; setOpen: (v: boolean) => void;
}) {
  const L = useL();
  const [reason, setReason] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    addEventListener("keydown", onKey);
    panel.current?.querySelector<HTMLElement>("input")?.focus();
    return () => removeEventListener("keydown", onKey);
  }, [open]);
  const stop = async (name: string) => {
    try {
      onChange((await api<{ switches: Switch[] }>("/v1/emergency", { body: { name, active: true, reason } })).switches);
      setOpen(false);
      setReason("");
    } catch (e) { alert((e as Error).message); }
  };
  return (
    <div className="emergency">
      <button className="stop" aria-label={L.emergency.stop} aria-expanded={open} aria-haspopup="true" onClick={() => setOpen(!open)} title={L.emergency.stop}>
        <Icon name="stop" />{!collapsed && <span>{L.emergency.stop}</span>}
      </button>
      {open && (
        <div className="em-panel card" ref={panel} role="group" aria-label={L.emergency.title}>
          <p className="small muted">{L.emergency.hint}</p>
          <input aria-label={L.emergency.reason} placeholder={L.emergency.reason} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
          {switches.map((s) => (
            <button key={s.name} disabled={s.active} className={s.name === "all" ? "danger" : ""} onClick={() => stop(s.name)}>
              {L.emergency.stopItem(L.emergency.switches[s.name as keyof typeof L.emergency.switches] ?? s.name)}{s.active ? ` ✓` : ""}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
