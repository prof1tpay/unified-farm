import { useEffect, useState } from "react";
import { api, uploadApk, type Apk } from "../api";
import { useL } from "../i18n";
import { Card, Empty, PageHead, useAgo } from "../ui/kit";

export function ApksPage() {
  const L = useL();
  const A = L.apks;
  const ago = useAgo();
  const [apks, setApks] = useState<Apk[] | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api<{ apks: Apk[] }>("/v1/apks").then((r) => setApks(r.apks)).catch((e) => setMsg(e.message));
  useEffect(() => { void load(); }, []);
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true);
    setMsg(A.checking);
    try {
      const r = await uploadApk(f);
      setMsg(A.uploaded(r.package, r.versionName ?? "", r.signature));
      await load();
    } catch (e) {
      setMsg(A.rejected((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <PageHead title={A.title} icon="apk" />
      <Card>
        <p className="muted small">{A.hint}</p>
        <label className="upload">{A.upload}<input type="file" accept=".apk,application/vnd.android.package-archive" disabled={busy} onChange={(e) => onFile(e.target.files?.[0])} /></label>
        {msg && <p className="small" role="status">{msg}</p>}
      </Card>
      {apks && apks.length === 0 ? <Card><Empty icon="apk" title={A.empty} /></Card> : apks && (
        <div className="table-wrap card">
          <table className="table">
            <thead><tr><th>{A.cols.pkg}</th><th>{A.cols.version}</th><th>{A.cols.signature}</th><th>{A.cols.size}</th><th>{A.cols.sha}</th><th>{A.cols.at}</th></tr></thead>
            <tbody>{apks.map((a) => (
              <tr key={a.sha256}><td>{a.package}<div className="muted small">{a.file_name}</div></td><td>{a.version_name ?? "—"} ({a.version_code ?? "?"})</td><td>{a.signature}</td><td>{A.mb((a.size / 1048576).toFixed(1))}</td><td className="mono small">{a.sha256.slice(0, 16)}…</td><td className="muted small">{ago(a.created_at)}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </>
  );
}
