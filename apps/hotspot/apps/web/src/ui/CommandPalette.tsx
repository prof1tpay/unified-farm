import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { LANG_NAMES, useL, useLang } from "../i18n";
import { useTheme } from "../theme";
import { Icon, type IconName } from "./Icon";
import { NAV } from "./nav";

/**
 * Cmd/Ctrl+K: переход к разделам, поиск телефонов, аккаунтов и инцидентов, команды (стоп, тема, язык, выход).
 * Паттерн combobox + listbox (ARIA), управление стрелками, Enter, Esc.
 */
interface Item { id: string; group: string; label: string; hint?: string; icon: IconName; run: () => void }

export function CommandPalette({ open, onClose, onStop, onLogout }: { open: boolean; onClose: () => void; onStop: () => void; onLogout: () => void }) {
  const L = useL();
  const { lang, setLang } = useLang();
  const { mode, setMode } = useTheme();
  const [q, setQ] = useState("");
  const [found, setFound] = useState<{ devices: { id: string; label: string; state: string }[]; accounts: { id: string; label: string; platform: string; device_id: string | null }[]; incidents: { id: string; label: string; severity: string; status: string }[] }>({ devices: [], accounts: [], incidents: [] });
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const restore = useRef<Element | null>(null);

  useEffect(() => {
    if (!open) return;
    restore.current = document.activeElement;
    setQ("");
    setActive(0);
    input.current?.focus();
    return () => { (restore.current as HTMLElement | null)?.focus?.(); };
  }, [open]);

  useEffect(() => {
    if (q.trim().length < 2) { setFound({ devices: [], accounts: [], incidents: [] }); return; }
    const t = setTimeout(() => { void api(`/v1/search?q=${encodeURIComponent(q.trim())}`).then(setFound).catch(() => {}); }, 150);
    return () => clearTimeout(t);
  }, [q]);

  const go = (hash: string) => () => { location.hash = hash; onClose(); };
  const items: Item[] = useMemo(() => {
    const nq = q.trim().toLowerCase();
    const pages: Item[] = NAV.filter((n) => !nq || L.nav[n.key].toLowerCase().includes(nq)).map((n) => ({ id: `p:${n.key}`, group: L.palette.pages, label: L.nav[n.key], icon: n.icon, run: go(`#/${n.key}`) }));
    const commands: Item[] = [
      { id: "c:stop", group: L.palette.commands, label: L.palette.cmdStop, icon: "stop" as IconName, run: () => { onClose(); onStop(); } },
      { id: "c:theme", group: L.palette.commands, label: L.palette.cmdTheme, hint: L.shell.theme[mode], icon: "sun" as IconName, run: () => setMode(mode === "dark" ? "light" : mode === "light" ? "system" : "dark") },
      { id: "c:lang", group: L.palette.commands, label: L.palette.cmdLang, hint: LANG_NAMES[lang === "ru" ? "en" : "ru"], icon: "globe" as IconName, run: () => setLang(lang === "ru" ? "en" : "ru") },
      { id: "c:logout", group: L.palette.commands, label: L.palette.cmdLogout, icon: "logout" as IconName, run: () => { onClose(); onLogout(); } },
    ].filter((c) => !nq || c.label.toLowerCase().includes(nq));
    return [
      ...found.devices.map((d) => ({ id: `d:${d.id}`, group: L.palette.devices, label: d.label, hint: L.states[d.state as keyof typeof L.states] ?? d.state, icon: "devices" as IconName, run: go(`#/devices/${d.id}`) })),
      ...found.incidents.map((i) => ({ id: `i:${i.id}`, group: L.palette.incidents, label: i.label, hint: i.status === "open" ? L.severity[i.severity as keyof typeof L.severity] : L.incidents.closed, icon: "incidents" as IconName, run: go(`#/incidents/${i.id}`) })),
      ...found.accounts.map((a) => ({ id: `a:${a.id}`, group: L.palette.accounts, label: a.label, hint: a.platform, icon: "accounts" as IconName, run: go(a.device_id ? `#/accounts?device=${a.device_id}` : "#/accounts") })),
      ...pages,
      ...commands,
    ];
  }, [q, found, L, lang, mode]);

  useEffect(() => { if (active >= items.length) setActive(0); }, [items.length]);
  if (!open) return null;

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); onClose(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => (a + 1) % Math.max(1, items.length)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => (a - 1 + items.length) % Math.max(1, items.length)); }
    else if (e.key === "Enter") { e.preventDefault(); items[active]?.run(); }
  };
  let lastGroup = "";
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label={L.palette.title} onKeyDown={onKey}>
        <div className="palette-input">
          <Icon name="search" />
          <input ref={input} autoFocus role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={items[active] ? `pi-${items[active]!.id}` : undefined}
            aria-label={L.palette.placeholder} placeholder={L.palette.placeholder} value={q} onChange={(e) => { setQ(e.target.value); setActive(0); }} />
          <kbd>Esc</kbd>
        </div>
        <ul id="palette-list" role="listbox" aria-label={L.palette.title} className="palette-list">
          {items.length === 0 && <li className="palette-empty" role="presentation">{L.palette.empty}</li>}
          {items.map((it, i) => {
            const head = it.group !== lastGroup;
            lastGroup = it.group;
            return [
              head ? <li key={`g:${it.group}`} role="presentation" className="palette-group">{it.group}</li> : null,
              <li key={it.id} id={`pi-${it.id}`} role="option" aria-selected={i === active} className={i === active ? "active" : ""}
                onMouseEnter={() => setActive(i)} onMouseDown={(e) => { e.preventDefault(); it.run(); }}>
                <Icon name={it.icon} /><span className="pl-label">{it.label}</span>{it.hint && <span className="pl-hint">{it.hint}</span>}
              </li>,
            ];
          })}
        </ul>
        <p className="palette-foot small muted">{L.palette.hint}</p>
      </div>
    </div>
  );
}
