import { useEffect, useRef, useState } from "react";
import { api, type Account, type ActionRow, type Apk, type Device, type IncidentRow, type Me, type Sim } from "../api";
import { useL } from "../i18n";
import type { Dict } from "../i18n/ru";
import { ScreenClient, type ScreenState } from "../screen";
import { Card, PageHead, StateBadge, useAgo, Val } from "../ui/kit";
import { IncidentList } from "./Incidents";

const KEYS: [keyof Dict["screen"]["keys"], number][] = [["back", 4], ["home", 3], ["apps", 187], ["enter", 66], ["backspace", 67], ["volDown", 25], ["volUp", 24], ["power", 26]];

function percentile(xs: number[], p: number) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

/** Причина состояния экрана: коды клиента переводим, текст от агента показываем как есть. */
function screenReason(L: Dict, r?: string) {
  if (!r) return "";
  if (r === "closed") return L.screen.reasons.closed;
  if (r === "apiDown") return L.screen.reasons.apiDown;
  if (r.startsWith("decoder:")) return L.screen.reasons.decoder(r.slice(8));
  return r;
}

function Screen({ device }: { device: Device }) {
  const L = useL();
  const canvas = useRef<HTMLCanvasElement>(null);
  const client = useRef<ScreenClient | null>(null);
  const [state, setState] = useState<{ s: ScreenState; reason?: string }>({ s: "connecting" });
  const [lat, setLat] = useState<number[]>([]);
  const [last, setLast] = useState<{ kind: "done" | "failed" | "denied"; detail: string; ms?: number; via?: string } | null>(null);
  const [text, setText] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!canvas.current || !ScreenClient.supported()) return;
    const c = new ScreenClient(device.id, canvas.current, {
      onState: (s, reason) => setState({ s, reason }),
      onInputDone: (r) => {
        setLast(r.ok ? { kind: "done", detail: r.detail, ms: Math.round(r.clientMs), via: r.via ?? "" } : { kind: "failed", detail: r.detail });
        if (r.ok && r.clientMs >= 0) setLat((xs) => [...xs.slice(-49), r.clientMs]);
      },
      onInputDenied: (reason) => setLast({ kind: "denied", detail: reason }),
    });
    client.current = c;
    c.connect();
    return () => c.close();
  }, [device.id, attempt]);

  if (!ScreenClient.supported()) {
    // WebCodecs есть только в безопасном контексте: http://127.0.0.1 / localhost или HTTPS. По http://<IP в сети> его нет.
    return <div className="screen-box"><div className="screen-overlay"><p>{L.screen.unsupported}</p></div></div>;
  }
  const p50 = percentile(lat, 50);
  const p95 = percentile(lat, 95);
  const lastText = !last ? "" : last.kind === "done" ? L.screen.done(last.detail, last.ms ?? 0, last.via ?? "") : last.kind === "failed" ? L.screen.failed(last.detail) : L.screen.denied(last.detail);
  return (
    <div className="screen-col">
      <div className={`screen-box ${state.s}`}>
        <canvas ref={canvas} className="screen" width={540} height={960} aria-label={L.screen.canvas(device.name ?? device.serial)} />
        {state.s !== "live" && (
          <div className="screen-overlay">
            <p>{L.screen.states[state.s]}{state.reason ? `: ${screenReason(L, state.reason)}` : ""}</p>
            {(state.s === "error" || state.s === "stopped") && <button onClick={() => setAttempt((n) => n + 1)}>{L.screen.reconnect}</button>}
          </div>
        )}
      </div>
      <div className="keys">{KEYS.map(([k, code]) => <button key={code} onClick={() => client.current?.send({ kind: "key", keycode: code })}>{L.screen.keys[k]}</button>)}</div>
      <form className="text-input" onSubmit={(e) => { e.preventDefault(); if (text) { client.current?.send({ kind: "text", text }); setText(""); } }}>
        <input value={text} onChange={(e) => setText(e.target.value)} aria-label={L.screen.text} placeholder={L.screen.text} title={L.screen.textTitle} maxLength={1000} autoComplete="off" />
        <button>{L.screen.type}</button>
      </form>
      <p className="small muted latency" aria-live="polite">
        {p50 === null ? L.screen.latencyNone : L.screen.latency(Math.round(p50), Math.round(p95!), lat.length)}
        {last && <><br />{L.screen.last}: {lastText}</>}
      </p>
    </div>
  );
}

const STATUS_TONE = (s: string) => (s === "done" ? "ok" : s === "failed" || s === "denied" || s === "rejected" ? "error" : "muted");

function Actions({ device, me }: { device: Device; me: Me }) {
  const L = useL();
  const ago = useAgo();
  const D = L.device;
  const [pkg, setPkg] = useState("");
  const [apks, setApks] = useState<Apk[]>([]);
  const [apk, setApk] = useState("");
  const [msg, setMsg] = useState("");
  const [history, setHistory] = useState<ActionRow[]>([]);
  useEffect(() => { api<{ apks: Apk[] }>("/v1/apks").then((r) => { setApks(r.apks); if (r.apks[0]) setApk(r.apks[0].sha256); }).catch(() => {}); }, []);
  useEffect(() => {
    const load = () => api<{ actions: ActionRow[] }>("/v1/actions").then((r) => setHistory(r.actions.filter((a) => a.device_ids.includes(device.id) && a.type !== "input").slice(0, 10))).catch(() => {});
    void load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [device.id]);

  const run = async (action: Record<string, unknown>, confirmText?: string) => {
    if (confirmText && !confirm(confirmText)) return;
    try {
      const r = await api("/v1/actions", { body: { action: { deviceId: device.id, ...action } } });
      setMsg(r.decision === "allow" ? D.sent : r.decision === "needs_approval" ? D.needsApproval : D.denied(r.reason));
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const transition = async (to: string) => {
    try { await api(`/v1/devices/${device.id}/transition`, { body: { to } }); setMsg(L.common.done); } catch (e) { setMsg((e as Error).message); }
  };
  const pkgOk = /^[a-zA-Z0-9_.]+$/.test(pkg);
  return (
    <Card title={D.actions}>
      <div className="row">
        <button onClick={() => run({ type: "reconnect" })}>{D.reconnect}</button>
        <button onClick={() => run({ type: "reboot" }, D.rebootConfirm(device.name ?? device.serial))}>{D.reboot}</button>
        {device.state === "incident" ? <button onClick={() => transition("resolve")}>{D.resolve}</button> : null}
        {device.state === "maintenance"
          ? <button onClick={() => transition("in_service")}>{D.inService}</button>
          : <button onClick={() => transition("maintenance")}>{D.maintenance}</button>}
      </div>
      <div className="row">
        <input value={pkg} onChange={(e) => setPkg(e.target.value.trim())} aria-label={D.pkg} placeholder={D.pkgPh} className="mono" />
        <button disabled={!pkgOk} onClick={() => run({ type: "restart_app", packageName: pkg })}>{D.restartApp}</button>
        <button disabled={!pkgOk} onClick={() => run({ type: "open_play_store_page", packageName: pkg })}>{D.openPlay}</button>
      </div>
      <div className="row">
        <select value={apk} onChange={(e) => setApk(e.target.value)} aria-label="APK">
          {apks.length === 0 && <option value="">{D.noApks}</option>}
          {apks.map((a) => <option key={a.sha256} value={a.sha256}>{a.package} {a.version_name ?? ""} ({a.sha256.slice(0, 8)})</option>)}
        </select>
        <button disabled={!apk} onClick={() => run({ type: "install_apk", apkSha256: apk })}>{D.install}</button>
        <button disabled={!apk} onClick={() => run({ type: "update_apk", apkSha256: apk })}>{D.update}</button>
      </div>
      {me.role === "owner" && <div className="row"><button className="danger" onClick={() => transition("retire").then(() => (location.hash = "#/devices"))}>{D.retire}</button></div>}
      {msg && <p className="small" role="status">{msg}</p>}
      <h3>{D.history}</h3>
      {history.length === 0 ? <p className="muted small">{D.historyEmpty}</p> : (
        <ul className="history">
          {history.map((a) => (
            <li key={a.id}>
              <span>{L.actions[a.type as keyof Dict["actions"]] ?? a.type}</span>{" "}
              <span className={`badge tone-${STATUS_TONE(a.status)}`}>{L.actionStatus[a.status as keyof Dict["actionStatus"]] ?? a.status}</span>{" "}
              <span className="muted small">{ago(a.created_at)}{a.result?.detail ? ` · ${a.result.detail}` : ""}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Приложения, которые должны работать: упало — runbook перезапускает, падает снова и снова — инцидент. */
function WatchedApps({ device, onSaved }: { device: Device; onSaved: () => void }) {
  const L = useL();
  const D = L.device;
  const [pkg, setPkg] = useState("");
  const [msg, setMsg] = useState("");
  const missing = device.telemetry.snapshot.appsMissing;
  const save = async (list: string[]) => {
    try { await api(`/v1/devices/${device.id}`, { body: { watchedPackages: list } }); setMsg(""); onSaved(); } catch (e) { setMsg((e as Error).message === "bad request" ? D.badPkg : (e as Error).message); }
  };
  return (
    <Card title={D.watched}>
      <p className="small muted">{D.watchedHint}</p>
      {device.watchedPackages.length === 0 ? <p className="small muted">{D.watchedEmpty}</p> : (
        <ul className="history">
          {device.watchedPackages.map((p) => (
            <li key={p} className="watched">
              <span className="mono">{p}</span>
              {missing === null ? <span className="muted small">{L.common.noData}</span>
                : missing.includes(p) ? <span className="state error badge tone-error">{D.notRunning}</span> : <span className="state ok badge tone-ok">{D.running}</span>}
              <button className="link" onClick={() => save(device.watchedPackages.filter((x) => x !== p))}>{L.common.remove}</button>
            </li>
          ))}
        </ul>
      )}
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (pkg) void save([...new Set([...device.watchedPackages, pkg])]).then(() => setPkg("")); }}>
        <input className="mono" aria-label={D.watchAria} value={pkg} onChange={(e) => setPkg(e.target.value.trim())} placeholder="com.zhiliaoapp.musically" />
        <button disabled={!pkg}>{L.common.add}</button>
      </form>
      {msg && <p className="error-text small" role="alert">{msg}</p>}
    </Card>
  );
}

/** Аккаунты и SIM этого телефона (учёт; пароли — в разделе «Аккаунты» по коду TOTP). */
function DeviceAccounts({ id }: { id: string }) {
  const L = useL();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [sims, setSims] = useState<Sim[]>([]);
  useEffect(() => {
    void Promise.all([api<{ accounts: Account[] }>(`/v1/accounts?device=${id}`), api<{ sims: Sim[] }>(`/v1/sims?device=${id}`)])
      .then(([a, s]) => { setAccounts(a.accounts); setSims(s.sims); }).catch(() => {});
  }, [id]);
  return (
    <Card title={L.device.accounts}>
      {sims.length > 0 && <p className="small">{L.device.sims(sims.map((s) => `${s.msisdn ?? s.iccid ?? "?"}${s.slot ? ` (${L.device.slot(s.slot)})` : ""}`).join(", "))}</p>}
      {accounts.length === 0 ? <p className="muted small">{L.device.noAccounts}</p> : (
        <ul className="history">
          {accounts.map((a) => <li key={a.id}>{L.platforms[a.platform as keyof Dict["platforms"]] ?? a.platform} · <strong>{a.handle}</strong> <span className={`badge tone-${ACCOUNT_TONE[a.status] ?? "muted"}`}>{L.accountStatus[a.status as keyof Dict["accountStatus"]] ?? a.status}</span></li>)}
        </ul>
      )}
      <p className="small"><a href={`#/accounts?device=${id}`}>{L.device.openAccounts} →</a></p>
    </Card>
  );
}

export const ACCOUNT_TONE: Record<string, string> = { active: "ok", paused: "muted", restricted: "warn", banned: "error", retired: "muted" };

function DeviceIncidents({ id }: { id: string }) {
  const L = useL();
  const [rows, setRows] = useState<IncidentRow[]>([]);
  useEffect(() => {
    const load = () => api<{ incidents: IncidentRow[] }>(`/v1/incidents?status=open&device=${id}`).then((r) => setRows(r.incidents)).catch(() => {});
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [id]);
  if (!rows.length) return null;
  return <Card title={L.device.openIncidents} className="incident-card"><IncidentList rows={rows} /></Card>;
}

export function DevicePage({ id, me }: { id: string; me: Me }) {
  const L = useL();
  const ago = useAgo();
  const D = L.device;
  const [d, setD] = useState<Device | null>(null);
  const [error, setError] = useState("");
  const load = () => api<{ device: Device }>(`/v1/devices/${id}`).then((r) => { setD(r.device); setError(""); }).catch((e) => setError(e.message));
  useEffect(() => {
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [id]);
  if (!d) return <p className={error ? "error-text" : "muted"}>{error || L.common.loading}</p>;
  const s = d.telemetry.snapshot;
  const canView = d.adbState === "device" && ["online", "degraded", "maintenance", "incident"].includes(d.state);
  return (
    <>
      <PageHead title={d.name ?? d.serial} icon="devices" back={{ href: "#/devices", label: D.back }}>
        <StateBadge state={d.state} />
        <span className="muted small">{d.stateReason}</span>
      </PageHead>
      <div className="device-grid">
        {canView ? <Screen device={d} /> : <div className="screen-col"><div className="screen-box error"><div className="screen-overlay"><p>{D.offline}</p></div></div></div>}
        <div className="side-col">
          <DeviceIncidents id={d.id} />
          <Card title={D.telemetry}>
            <dl className="kv">
              <dt>{D.battery}</dt><dd><Val v={s.batteryPct} unit="%" />{s.charging ? ` · ${D.charging}` : ""}</dd>
              <dt>{D.temp}</dt><dd><Val v={s.tempC === null ? null : s.tempC.toFixed(1)} unit={D.celsius} /></dd>
              <dt>{D.net}</dt><dd><Val v={s.net} /></dd>
              <dt>{D.mem}</dt><dd><Val v={s.memFreeMb} unit={D.mb} /></dd>
              <dt>{D.disk}</dt><dd><Val v={s.diskFreeMb === null ? null : (s.diskFreeMb / 1024).toFixed(1)} unit={D.gb} /></dd>
              <dt>{D.model}</dt><dd>{d.model ?? "—"} · {L.devices.android(d.android ?? "?")}</dd>
              <dt>{D.serial}</dt><dd className="mono">{d.serial}</dd>
              <dt>{D.seen}</dt><dd>{ago(d.lastSeen)}</dd>
              <dt>{D.groups}</dt><dd>{d.groups.map((g) => g.name).join(", ") || "—"}</dd>
              <dt>{D.tags}</dt><dd>{d.tags.join(", ") || "—"}</dd>
            </dl>
          </Card>
          <WatchedApps device={d} onSaved={load} />
          <DeviceAccounts id={d.id} />
          <Actions device={d} me={me} />
        </div>
      </div>
    </>
  );
}
