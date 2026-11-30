import { useEffect, useState } from "react";
import { api, type Me, type SecretMeta } from "../api";
import { useL } from "../i18n";
import type { Dict } from "../i18n/ru";
import { useAgo } from "../ui/kit";

const SHOW_SECONDS = 30;

/** Один секрет: «Показать» по свежему коду TOTP, значение видно 30 с и скрывается само. */
function SecretRow({ s, me, onChanged }: { s: SecretMeta; me: Me; onChanged: () => void }) {
  const L = useL();
  const S = L.secrets;
  const ago = useAgo();
  const kind = L.secretKinds[s.kind as keyof Dict["secretKinds"]] ?? s.kind;
  const [asking, setAsking] = useState(false);
  const [code, setCode] = useState("");
  const [value, setValue] = useState<string | null>(null);
  const [left, setLeft] = useState(0);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    if (value === null) return;
    const t = setInterval(() => setLeft((n) => { if (n <= 1) { setValue(null); return 0; } return n - 1; }), 1000);
    return () => clearInterval(t);
  }, [value]);

  const reveal = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const r = await api<{ value: string }>(`/v1/secrets/${s.id}/reveal`, { body: { totp: code } });
      setValue(r.value);
      setLeft(SHOW_SECONDS);
      setAsking(false);
      setCode("");
      setMsg("");
      onChanged();
    } catch (err) {
      setMsg((err as Error).message);
      setCode("");
    }
  };
  const remove = async () => {
    if (!confirm(S.deleteConfirm(`${kind}${s.label ? ` · ${s.label}` : ""}`))) return;
    try { await api(`/v1/secrets/${s.id}/delete`, { body: {} }); onChanged(); } catch (err) { setMsg((err as Error).message); }
  };
  return (
    <li className="secret">
      <div className="secret-head">
        <strong>{kind}</strong>{s.label && <span className="muted"> · {s.label}</span>}
        <span className="muted small">{S.meta(ago(s.updatedAt), s.revealCount, s.lastRevealedAt ? ago(s.lastRevealedAt) : null)}</span>
      </div>
      {value !== null ? (
        <div className="secret-value">
          <code className="mono">{value}</code>
          <button onClick={() => navigator.clipboard?.writeText(value)}>{S.copy}</button>
          <button onClick={() => setValue(null)}>{S.hide(left)}</button>
        </div>
      ) : asking ? (
        <form className="row" onSubmit={reveal}>
          <input autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder={S.totpPh} aria-label={S.totpAria}
            value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
          <button className="primary" disabled={code.length !== 6}>{S.show}</button>
          <button type="button" onClick={() => { setAsking(false); setMsg(""); }}>{L.common.cancel}</button>
        </form>
      ) : (
        <div className="row">
          <span className="mono muted" aria-hidden="true">••••••••</span>
          <button onClick={() => setAsking(true)}>{S.show}</button>
          {me.role === "owner" && <button className="link" onClick={remove}>{L.common.delete}</button>}
        </div>
      )}
      {msg && <p className="error-text small" role="alert">{msg}</p>}
    </li>
  );
}

/** Секреты аккаунта или SIM. Значение только записывается; увидеть — по коду TOTP, каждый показ в журнале. */
export function SecretsPanel({ ownerType, ownerId, secrets, me, kinds, onChanged }: {
  ownerType: "account" | "sim"; ownerId: string; secrets: SecretMeta[]; me: Me; kinds: (keyof Dict["secretKinds"])[]; onChanged: () => void;
}) {
  const L = useL();
  const S = L.secrets;
  const [kind, setKind] = useState<string>(kinds[0]!);
  const [label, setLabel] = useState("");
  const [value, setValue] = useState("");
  const [msg, setMsg] = useState("");
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const r = await api<{ replaced: boolean }>("/v1/secrets", { body: { ownerType, ownerId, kind, label, value } });
      setValue("");
      setLabel("");
      setMsg(r.replaced ? S.replaced : L.common.saved);
      onChanged();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };
  return (
    <div className="secrets">
      <h3>{S.vault}</h3>
      {secrets.length === 0 ? <p className="muted small">{S.empty}</p> : <ul className="secret-list">{secrets.map((s) => <SecretRow key={s.id} s={s} me={me} onChanged={onChanged} />)}</ul>}
      <form className="row" onSubmit={save} autoComplete="off">
        <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label={S.kind}>
          {kinds.map((k) => <option key={k} value={k}>{L.secretKinds[k]}</option>)}
        </select>
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={S.labelPh} maxLength={64} aria-label={S.label} />
        <input type="password" autoComplete="new-password" value={value} onChange={(e) => setValue(e.target.value)} placeholder={S.valuePh} aria-label={S.value} maxLength={4096} />
        <button disabled={!value}>{L.common.save}</button>
      </form>
      <p className="muted small">{S.hint}</p>
      {msg && <p className="small" role="status">{msg}</p>}
    </div>
  );
}
