import { useEffect, useState } from "react";
import { api, type Device } from "../api";
import { useL } from "../i18n";
import { Card, Empty, PageHead, StateBadge, useAgo, Val } from "../ui/kit";

function Enroll({ device, groups, onDone }: { device: Device; groups: { id: string; name: string }[]; onDone: () => void }) {
  const L = useL();
  const E = L.devices.enroll;
  const [name, setName] = useState(device.model ?? "");
  const [groupIds, setGroupIds] = useState<string[]>(groups[0] ? [groups[0].id] : []);
  const [newGroup, setNewGroup] = useState("");
  const [tags, setTags] = useState("");
  const [error, setError] = useState("");
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    try {
      let ids = groupIds;
      if (newGroup.trim()) ids = [...ids, (await api<{ id: string }>("/v1/groups", { body: { name: newGroup.trim() } })).id];
      await api(`/v1/devices/${device.id}/enroll`, { body: { name, groupIds: ids, tags: tags.split(",").map((t) => t.trim()).filter(Boolean) } });
      onDone();
    } catch (err) {
      setError((err as Error).message === "name already used" ? E.nameTaken : (err as Error).message);
    }
  };
  return (
    <form className="enroll" onSubmit={submit}>
      <label>{E.name}<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={64} /></label>
      <fieldset>
        <legend>{E.groups}</legend>
        {groups.map((g) => (
          <label key={g.id} className="check">
            <input type="checkbox" checked={groupIds.includes(g.id)} onChange={(e) => setGroupIds(e.target.checked ? [...groupIds, g.id] : groupIds.filter((x) => x !== g.id))} />
            {g.name}
          </label>
        ))}
        <input placeholder={E.newGroup} aria-label={E.newGroup} value={newGroup} onChange={(e) => setNewGroup(e.target.value)} maxLength={64} />
      </fieldset>
      <label>{E.tags}<input value={tags} onChange={(e) => setTags(e.target.value)} placeholder={E.tagsPh} /></label>
      {error && <p className="error-text" role="alert">{error}</p>}
      <button className="primary" disabled={!name || (!groupIds.length && !newGroup.trim())}>{E.submit}</button>
    </form>
  );
}

export function DevicesPage() {
  const L = useL();
  const ago = useAgo();
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [groups, setGroups] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState("");
  const load = async () => {
    try {
      const [d, g] = await Promise.all([api<{ devices: Device[] }>("/v1/devices"), api<{ groups: { id: string; name: string }[] }>("/v1/groups")]);
      setDevices(d.devices);
      setGroups(g.groups);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => { void load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, []);

  if (error && !devices) return <p className="error-text">{L.common.apiDown(error)}</p>;
  if (!devices) return <p className="muted">{L.common.loading}</p>;
  const waiting = devices.filter((d) => d.state === "pending_enroll" || d.state === "unauthorized" || d.state === "discovered");
  const enrolled = devices.filter((d) => !waiting.includes(d));
  const C = L.devices.cols;
  return (
    <>
      <PageHead title={L.devices.title} icon="devices">{error && <span className="error-text small">{L.common.stale}</span>}</PageHead>
      {waiting.length > 0 && (
        <Card title={L.devices.newPhones}>
          {waiting.map((d) => (
            <div key={d.id} className="waiting">
              <div><strong>{d.model ?? d.serial}</strong> <span className="muted mono">{d.serial}</span> <StateBadge state={d.state} /></div>
              {d.state === "pending_enroll" ? <Enroll device={d} groups={groups} onDone={load} /> : <p className="muted">{d.stateReason || L.devices.waitHint}</p>}
            </div>
          ))}
        </Card>
      )}
      {enrolled.length === 0 && waiting.length === 0 ? (
        <Card><Empty icon="devices" title={L.devices.emptyTitle}><p className="muted">{L.devices.emptyText}</p></Empty></Card>
      ) : enrolled.length > 0 && (
        <div className="table-wrap card">
          <table className="table">
            <thead><tr><th>{C.name}</th><th>{C.state}</th><th>{C.battery}</th><th>{C.temp}</th><th>{C.net}</th><th>{C.groups}</th><th>{C.seen}</th></tr></thead>
            <tbody>
              {enrolled.map((d) => {
                const s = d.telemetry.snapshot;
                return (
                  <tr key={d.id} onClick={() => (location.hash = `#/devices/${d.id}`)} className="clickable">
                    <td><a href={`#/devices/${d.id}`}>{d.name}</a><div className="muted small">{d.model} · {L.devices.android(d.android ?? "?")}</div></td>
                    <td><StateBadge state={d.state} />{d.openIncidents > 0 && <span className="badge tone-error">{L.devices.incidents(d.openIncidents)}</span>}{d.stateReason && <div className="muted small">{d.stateReason}</div>}</td>
                    <td><Val v={s.batteryPct} unit="%" />{s.charging ? " ⚡" : ""}</td>
                    <td><Val v={s.tempC === null ? null : s.tempC.toFixed(1)} unit="°" /></td>
                    <td><Val v={s.net} /></td>
                    <td>{d.groups.map((g) => g.name).join(", ")}</td>
                    <td className="muted small">{ago(d.lastSeen)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
