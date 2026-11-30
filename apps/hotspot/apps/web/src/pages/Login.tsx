import { useState } from "react";
import { api, ApiError, type Me } from "../api";
import { useL } from "../i18n";
import { Chamber } from "../chief/Chamber";

export function Login({ onDone }: { onDone: (u: Me) => void }) {
  const L = useL();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await api<{ user: Me }>("/v1/auth/login", { body: { username, password, totp } });
      onDone(r.user);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 423 ? L.login.locked : L.login.invalid);
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="login force-dark" id="main">
      <div className="login-scene" aria-hidden="true"><Chamber state="idle" label={L.app.name} nodes={[]} show={{ constellation: false, core: false }}><div className="login-light" /></Chamber></div>
      <form className="card login-card" onSubmit={submit}>
        <span className="eyebrow">{L.app.tagline}</span>
        <h1 className="display">{L.app.name}</h1>
        <p className="muted">{L.login.lead}</p>
        <label>{L.login.username}<input autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required /></label>
        <label>{L.login.password}<input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        <label>{L.login.totp}
          <input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={totp} onChange={(e) => setTotp(e.target.value.replace(/\D/g, ""))} required />
        </label>
        {error && <p className="error-text" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? L.login.checking : L.login.submit}</button>
      </form>
    </main>
  );
}
