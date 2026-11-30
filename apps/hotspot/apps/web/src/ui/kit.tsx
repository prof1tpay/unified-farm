import type { ReactNode } from "react";
import { plural, useL, useLang } from "../i18n";
import { Icon, type IconName } from "./Icon";

/** «5 мин назад» на языке интерфейса. */
export function useAgo() {
  const { L } = useLang();
  return (iso: string | null | undefined) => {
    if (!iso) return L.common.never;
    const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (s < 60) return L.time.secondsAgo(s);
    if (s < 3600) return L.time.minutesAgo(Math.round(s / 60));
    if (s < 86400) return L.time.hoursAgo(Math.round(s / 3600));
    return L.time.daysAgo(Math.round(s / 86400));
  };
}

export function usePlural() {
  const { lang } = useLang();
  return (n: number, forms: { one: string; few?: string; many?: string; other: string }) => plural(lang, n, forms);
}

export const TONE: Record<string, string> = {
  online: "ok", degraded: "warn", offline: "error", incident: "error", maintenance: "muted", pending_enroll: "info",
  unauthorized: "warn", discovered: "muted", retired: "muted",
};

export function StateBadge({ state }: { state: string }) {
  const L = useL();
  return <span className={`badge tone-${TONE[state] ?? "muted"}`}><span className="dot" aria-hidden="true" />{L.states[state as keyof typeof L.states] ?? state}</span>;
}

export function Badge({ tone, children }: { tone: "ok" | "warn" | "error" | "info" | "muted"; children: ReactNode }) {
  return <span className={`badge tone-${tone}`}>{children}</span>;
}

/** Значение или честное «нет данных». */
export function Val({ v, unit = "" }: { v: number | string | null | undefined; unit?: string }) {
  const L = useL();
  return v === null || v === undefined || v === "" ? <span className="muted">{L.common.noData}</span> : <>{`${v}${unit}`}</>;
}

export function PageHead({ title, icon, children, back }: { title: ReactNode; icon?: IconName; children?: ReactNode; back?: { href: string; label: string } }) {
  return (
    <header className="page-head">
      {back && <a href={back.href} className="back"><Icon name="collapse" size={16} />{back.label}</a>}
      <div className="page-title">
        {icon && <span className="page-icon"><Icon name={icon} size={20} /></span>}
        <h1 tabIndex={-1}>{title}</h1>
      </div>
      {children && <div className="page-actions">{children}</div>}
    </header>
  );
}

export function Card({ title, children, className = "", actions }: { title?: ReactNode; children: ReactNode; className?: string; actions?: ReactNode }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && <div className="card-head">{title && <h2>{title}</h2>}{actions}</div>}
      {children}
    </section>
  );
}

export function Empty({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-icon"><Icon name={icon} size={28} /></span>
      <h2>{title}</h2>
      {children}
    </div>
  );
}

export function Stat({ label, value, tone, href, hint }: { label: string; value: ReactNode; tone?: "ok" | "warn" | "error" | "muted"; href?: string; hint?: string }) {
  const body = (
    <>
      <span className="stat-label">{label}</span>
      <span className={`stat-value ${tone ? `tone-${tone}` : ""}`}>{value}</span>
      {hint && <span className="stat-hint">{hint}</span>}
    </>
  );
  return href ? <a className="stat" href={href}>{body}</a> : <div className="stat">{body}</div>;
}
