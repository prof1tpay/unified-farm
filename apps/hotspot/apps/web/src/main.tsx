import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, UNAUTHORIZED, type Me } from "./api";
import { EmergencyBanner, EmergencyButton, useSwitches } from "./Emergency";
import { fmtMoney, LangProvider, useL, useLang } from "./i18n";
import { AccountsPage } from "./pages/Accounts";
import { ApksPage } from "./pages/Apks";
import { ApprovalsPage } from "./pages/Approvals";
import { ChiefChat, ChiefPage } from "./pages/Chief";
import { DevicePage } from "./pages/Device";
import { DevicesPage } from "./pages/Devices";
import { EventsPage } from "./pages/Events";
import { FlowPage } from "./pages/Flow";
import { IncidentPage, IncidentsPage } from "./pages/Incidents";
import { Login } from "./pages/Login";
import { MapPage } from "./pages/Map";
import { OverviewPage } from "./pages/Overview";
import { SettingsPage } from "./pages/Settings";
import { SimsPage } from "./pages/Sims";
import { PulseProvider, usePulse } from "./pulse";
import { ThemeProvider, useTheme } from "./theme";
import { CommandPalette } from "./ui/CommandPalette";
import { Icon } from "./ui/Icon";
import { NAV } from "./ui/nav";
import { ChiefCore } from "./chief/ChiefCore";
import { ShellCtx, useChief } from "./ui/shell";
import "./tokens.css";
import "./app.css";

/** Маршрут из hash: #/overview, #/devices/<id>, #/flow?tab=traces … */
function useRoute() {
  const read = () => {
    const h = (location.hash || "#/overview").slice(2);
    const [path, query = ""] = h.split("?");
    return { parts: path!.split("/"), query: new URLSearchParams(query) };
  };
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return route;
}

function ThemeToggle() {
  const L = useL();
  const { mode, setMode } = useTheme();
  const next = mode === "system" ? "dark" : mode === "dark" ? "light" : "system";
  return (
    <button className="icon-btn" onClick={() => setMode(next)} aria-label={`${L.shell.themeLabel}: ${L.shell.theme[mode]}`} title={`${L.shell.themeLabel}: ${L.shell.theme[mode]}`}>
      <Icon name={mode === "dark" ? "moon" : mode === "light" ? "sun" : "monitor"} />
    </button>
  );
}

function LangToggle() {
  const L = useL();
  const { lang, setLang } = useLang();
  return (
    <button className="icon-btn lang-btn" onClick={() => setLang(lang === "ru" ? "en" : "ru")} aria-label={`${L.shell.langLabel}: ${lang.toUpperCase()}`} title={L.shell.langLabel}>
      <Icon name="globe" size={16} /><span>{lang.toUpperCase()}</span>
    </button>
  );
}

/** Верхняя строка: только факты из /v1/pulse. Нет данных — так и показываем. */
function TopBar({ me, onSearch, onLogout }: { me: Me; onSearch: () => void; onLogout: () => void }) {
  const L = useL();
  const { pulse, error } = usePulse();
  const hosts = pulse?.hosts ?? [];
  const badHost = hosts.find((h) => !h.online) ?? hosts.find((h) => !h.adb_ok);
  const host = badHost ?? hosts[0];
  const hostText = !pulse ? "" : !host ? L.shell.noHost : !host.online ? L.shell.hostDown(host.name) : !host.adb_ok ? L.shell.hostNoAdb(host.name) : hosts.length > 1 ? `${L.shell.hostOk(host.name)} +${hosts.length - 1}` : L.shell.hostOk(host.name);
  const hostTone = !host ? "muted" : !host.online ? "error" : !host.adb_ok ? "warn" : "ok";
  const chief = pulse?.chief;
  const pct = chief && chief.budgetUsd > 0 ? chief.spentUsd / chief.budgetUsd : 0;
  return (
    <header className="topbar">
      <button className="search-btn" onClick={onSearch} aria-keyshortcuts="Control+K Meta+K">
        <Icon name="search" size={16} /><span>{L.shell.search}</span><kbd>⌘K</kbd>
      </button>
      <ul className="chips" aria-label={L.shell.status}>
        {error && <li className="chip tone-error"><span className="dot" aria-hidden="true" />{L.shell.pulseLost}</li>}
        {pulse && <li className={`chip tone-${hostTone}`}><Icon name="host" size={14} />{hostText}</li>}
        {chief && (
          <li><a href="#/chief" className={`chip tone-${!chief.available ? "error" : pct >= 0.8 ? "warn" : "muted"}`}>
            <Icon name="chief" size={14} />{chief.available ? L.shell.chiefBudget(fmtMoney(chief.spentUsd), fmtMoney(chief.budgetUsd)) : L.shell.chiefOff}
          </a></li>
        )}
        {pulse && pulse.waiting > 0 && <li><a href="#/approvals" className="chip tone-warn"><Icon name="approvals" size={14} />{L.shell.approvals(pulse.waiting)}</a></li>}
        {pulse && pulse.incidents.open > 0 && <li><a href="#/incidents" className={`chip tone-${pulse.incidents.high ? "error" : "warn"}`}><Icon name="incidents" size={14} />{L.shell.incidents(pulse.incidents.open)}</a></li>}
      </ul>
      <div className="topbar-right">
        <ThemeToggle />
        <LangToggle />
        <span className="user small"><span className="user-name">{me.username}</span> <span className="muted">· {L.roles[me.role]}</span></span>
        <button className="icon-btn" onClick={onLogout} aria-label={L.shell.logout} title={L.shell.logout}><Icon name="logout" /></button>
      </div>
    </header>
  );
}

function SideBar({ head, collapsed, setCollapsed, emergency }: { head: string; collapsed: boolean; setCollapsed: (v: boolean) => void; emergency: React.ReactNode }) {
  const L = useL();
  const { pulse } = usePulse();
  const badge = (key: string) =>
    key === "approvals" && pulse && pulse.waiting > 0 ? <span className="nav-badge tone-warn">{pulse.waiting}</span>
      : key === "incidents" && pulse && pulse.incidents.open > 0 ? <span className={`nav-badge tone-${pulse.incidents.high ? "error" : "warn"}`}>{pulse.incidents.open}</span>
      : null;
  return (
    <nav className="side" aria-label={L.shell.sections}>
      <div className="brand">
        <span className="brand-mark" aria-hidden="true" />
        {!collapsed && <span className="brand-name">{L.app.name}</span>}
      </div>
      <ul className="nav-list">
        {NAV.map((n) => (
          <li key={n.key}>
            <a href={`#/${n.key}`} className={head === n.key ? "active" : ""} aria-current={head === n.key ? "page" : undefined} title={collapsed ? L.nav[n.key] : undefined}>
              <Icon name={n.icon} />
              <span className="nav-label">{L.nav[n.key]}</span>
              {badge(n.key)}
            </a>
          </li>
        ))}
      </ul>
      <div className="side-foot">
        {emergency}
        <button className="icon-btn collapse-btn" onClick={() => setCollapsed(!collapsed)} aria-label={collapsed ? L.shell.expand : L.shell.collapse} aria-expanded={!collapsed}>
          <Icon name={collapsed ? "expand" : "collapse"} />{!collapsed && <span>{L.shell.collapse}</span>}
        </button>
      </div>
    </nav>
  );
}

/** Ядро Шефа в углу и выдвижной чат. Состояние — из реальных данных (deriveChiefState). */
function SphereDock({ open, setOpen, hidden }: { open: boolean; setOpen: (v: boolean) => void; hidden: boolean }) {
  const L = useL();
  const { state, name } = useChief();
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    addEventListener("keydown", onKey);
    return () => { removeEventListener("keydown", onKey); opener.current?.focus?.(); };
  }, [open]);
  if (hidden) return null;
  return (
    <>
      {open && (
        <aside className="drawer" ref={panel} role="dialog" aria-modal="false" aria-label={L.sphere.drawer}>
          <div className="drawer-head">
            <ChiefCore state={state} size={40} label={name} quality={1.4} />
            <div className="drawer-title"><h2>{L.sphere.drawer}</h2><span className="small muted" aria-live="polite">{name}</span></div>
            <button className="icon-btn" onClick={() => setOpen(false)} aria-label={L.common.close}><Icon name="close" /></button>
          </div>
          <ChiefChat compact autoFocus />
          <a className="small drawer-foot" href="#/chief" onClick={() => setOpen(false)}>{L.sphere.fullPage} →</a>
        </aside>
      )}
      {!open && (
        <button type="button" className="sphere-dock" data-state={state} onClick={() => setOpen(true)} aria-label={`${L.sphere.open}. ${name}`} title={`${L.sphere.open}. ${name}`}>
          <ChiefCore state={state} size={64} label={name} quality={1.3} />
        </button>
      )}
    </>
  );
}

function Shell({ me, onLogout }: { me: Me; onLogout: () => void }) {
  const { parts, query } = useRoute();
  const { switches, setSwitches } = useSwitches();
  const [palette, setPalette] = useState(false);
  const [chat, setChat] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [collapsed, setCollapsedState] = useState(() => { try { return localStorage.getItem("pfo.sidebar") === "collapsed"; } catch { return false; } });
  const setCollapsed = (v: boolean) => { setCollapsedState(v); try { localStorage.setItem("pfo.sidebar", v ? "collapsed" : "open"); } catch { /* приватный режим */ } };
  const main = useRef<HTMLElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPalette((v) => !v); }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  // Новая страница — фокус на её заголовок, чтобы скринридер и клавиатура начинали сверху.
  const key = parts.join("/");
  useEffect(() => { main.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true }); window.scrollTo(0, 0); }, [key]);

  const logout = async () => { await api("/v1/auth/logout", { body: {} }).catch(() => {}); onLogout(); };
  const [p0 = "overview", p1] = parts;
  const page = p0 === "devices" && p1 ? <DevicePage id={p1} me={me} />
    : p0 === "devices" ? <DevicesPage />
    : p0 === "incidents" && p1 ? <IncidentPage id={p1} />
    : p0 === "incidents" ? <IncidentsPage />
    : p0 === "accounts" ? <AccountsPage me={me} device={query.get("device") ?? ""} />
    : p0 === "sims" ? <SimsPage me={me} />
    : p0 === "chief" ? <ChiefPage />
    : p0 === "settings" ? <SettingsPage me={me} />
    : p0 === "approvals" ? <ApprovalsPage me={me} />
    : p0 === "apks" ? <ApksPage />
    : p0 === "events" ? <EventsPage />
    : p0 === "flow" ? <FlowPage tab={query.get("tab") === "traces" ? "traces" : "scheme"} />
    : p0 === "map" ? <MapPage />
    : <OverviewPage />;
  const L = useL();
  return (
    <ShellCtx.Provider value={{ openChat: () => setChat(true) }}>
      <a href="#main" className="skip" onClick={(e) => { e.preventDefault(); main.current?.querySelector<HTMLElement>("h1")?.focus(); }}>{L.shell.skip}</a>
      <div className={`shell ${collapsed ? "collapsed" : ""}`}>
        <SideBar head={p0} collapsed={collapsed} setCollapsed={setCollapsed}
          emergency={<EmergencyButton switches={switches} onChange={setSwitches} collapsed={collapsed} open={stopOpen} setOpen={setStopOpen} />} />
        <div className="main-col">
          <TopBar me={me} onSearch={() => setPalette(true)} onLogout={logout} />
          <EmergencyBanner switches={switches} me={me} onChange={setSwitches} />
          <main className="content" id="main" ref={main}>
            <div className="page" key={key}>{page}</div>
          </main>
        </div>
      </div>
      <SphereDock open={chat} setOpen={setChat} hidden={p0 === "chief"} />
      <CommandPalette open={palette} onClose={() => setPalette(false)} onStop={() => setStopOpen(true)} onLogout={logout} />
    </ShellCtx.Provider>
  );
}

function App() {
  const L = useL();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  useEffect(() => { api<{ user: Me }>("/v1/me").then((r) => setMe(r.user)).catch(() => setMe(null)); }, []);
  useEffect(() => {
    const out = () => setMe(null);
    addEventListener(UNAUTHORIZED, out);
    return () => removeEventListener(UNAUTHORIZED, out);
  }, []);
  if (me === undefined) return <main className="login" id="main"><p className="muted">{L.login.connecting}</p></main>;
  if (me === null) return <Login onDone={setMe} />;
  return <PulseProvider><Shell me={me} onLogout={() => setMe(null)} /></PulseProvider>;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode><ThemeProvider><LangProvider><App /></LangProvider></ThemeProvider></StrictMode>,
);
