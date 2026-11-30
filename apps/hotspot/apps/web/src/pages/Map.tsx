import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Account, type Device } from "../api";
import { useL } from "../i18n";
import type { Dict } from "../i18n/ru";
import { usePulse } from "../pulse";
import { Icon, type IconName } from "../ui/Icon";
import { Empty, PageHead, StateBadge, TONE, useAgo } from "../ui/kit";

/**
 * Карта фермы — дерево Mac → группа → телефон → аккаунты (WAI-ARIA tree: стрелки, Home/End, Enter).
 * Цвет — состояние телефона из реестра; ничего не дорисовываем.
 */
interface TNode { id: string; label: string; icon: IconName; href?: string; tone?: string; meta?: React.ReactNode; children: TNode[] }

function buildTree(L: Dict, hosts: { id: string; name: string; online: boolean }[], devices: Device[], accounts: Account[], ago: (s: string | null) => string): TNode[] {
  const byDevice = new Map<string, Account[]>();
  for (const a of accounts) if (a.device_id) byDevice.set(a.device_id, [...(byDevice.get(a.device_id) ?? []), a]);
  const hostIds = [...new Set([...hosts.map((h) => h.id), ...devices.map((d) => d.hostId)])];
  return hostIds.map((hid) => {
    const host = hosts.find((h) => h.id === hid);
    const ds = devices.filter((d) => d.hostId === hid);
    const groups = new Map<string, { name: string; list: Device[] }>();
    for (const d of ds) {
      const g = d.groups[0];
      const k = g?.id ?? "";
      groups.set(k, { name: g?.name ?? L.map.noGroup, list: [...(groups.get(k)?.list ?? []), d] });
    }
    return {
      id: `h:${hid}`, label: host?.name ?? hid, icon: "host" as IconName, tone: host ? (host.online ? "ok" : "error") : "muted",
      meta: <span className="small muted">{host ? (host.online ? L.map.hostOnline : L.map.hostOffline) : ""} · {L.map.phones(ds.length)}</span>,
      children: [...groups.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name)).map(([gid, g]) => ({
        id: `g:${hid}:${gid}`, label: g.name, icon: "group" as IconName,
        meta: <span className="small muted">{L.map.phones(g.list.length)}</span>,
        children: g.list.sort((a, b) => (a.name ?? a.serial).localeCompare(b.name ?? b.serial)).map((d) => {
          const acc = byDevice.get(d.id) ?? [];
          return {
            id: `d:${d.id}`, label: d.name ?? d.model ?? d.serial, icon: "devices" as IconName, href: `#/devices/${d.id}`, tone: TONE[d.state] ?? "muted",
            meta: <><StateBadge state={d.state} /> <span className="small muted">{acc.length ? `${L.map.accounts(acc.length)} · ` : ""}{ago(d.lastSeen)}</span></>,
            children: acc.map((a) => ({
              id: `a:${a.id}`, label: `${L.platforms[a.platform as keyof Dict["platforms"]] ?? a.platform} · ${a.handle}`, icon: "accounts" as IconName,
              href: `#/accounts?device=${d.id}`, meta: <span className="small muted">{L.accountStatus[a.status as keyof Dict["accountStatus"]] ?? a.status}</span>, children: [],
            })),
          };
        }),
      })),
    };
  });
}

export function MapPage() {
  const L = useL();
  const ago = useAgo();
  const { pulse } = usePulse();
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [open, setOpen] = useState<Set<string> | null>(null);
  const [focus, setFocus] = useState<string>("");
  const refs = useRef(new Map<string, HTMLLIElement>());
  useEffect(() => {
    const load = () => Promise.all([api<{ devices: Device[] }>("/v1/devices"), api<{ accounts: Account[] }>("/v1/accounts")])
      .then(([d, a]) => { setDevices(d.devices); setAccounts(a.accounts); }).catch(() => {});
    void load();
    const t = setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => clearInterval(t);
  }, []);
  const tree = useMemo(() => buildTree(L, pulse?.hosts ?? [], devices ?? [], accounts, ago), [L, pulse?.hosts, devices, accounts]);
  // По умолчанию раскрыты Mac и группы — телефоны видны сразу; аккаунты — по запросу.
  const expanded = open ?? new Set(tree.flatMap((h) => [h.id, ...h.children.map((g) => g.id)]));
  const visible: { n: TNode; level: number; parent: string | null }[] = [];
  const walk = (ns: TNode[], level: number, parent: string | null) => {
    for (const n of ns) {
      visible.push({ n, level, parent });
      if (n.children.length && expanded.has(n.id)) walk(n.children, level + 1, n.id);
    }
  };
  walk(tree, 1, null);
  const current = visible.find((v) => v.n.id === focus) ? focus : visible[0]?.n.id ?? "";

  const toggle = (id: string, v?: boolean) => {
    const s = new Set(expanded);
    if (v ?? !s.has(id)) s.add(id); else s.delete(id);
    setOpen(s);
  };
  const move = (id: string) => { setFocus(id); refs.current.get(id)?.focus(); };
  const onKey = (e: React.KeyboardEvent) => {
    const i = visible.findIndex((v) => v.n.id === current);
    const v = visible[i];
    if (!v) return;
    const has = v.n.children.length > 0;
    const k = e.key;
    if (k === "ArrowDown") move(visible[Math.min(visible.length - 1, i + 1)]!.n.id);
    else if (k === "ArrowUp") move(visible[Math.max(0, i - 1)]!.n.id);
    else if (k === "Home") move(visible[0]!.n.id);
    else if (k === "End") move(visible.at(-1)!.n.id);
    else if (k === "ArrowRight") { if (has && !expanded.has(v.n.id)) toggle(v.n.id, true); else if (has) move(v.n.children[0]!.id); }
    else if (k === "ArrowLeft") { if (has && expanded.has(v.n.id)) toggle(v.n.id, false); else if (v.parent) move(v.parent); }
    else if (k === "Enter" || k === " ") { if (v.n.href && k === "Enter") location.hash = v.n.href; else if (has) toggle(v.n.id); }
    else return;
    e.preventDefault();
  };

  const render = (ns: TNode[], level: number): React.ReactNode => ns.map((n, i) => {
    const has = n.children.length > 0;
    const isOpen = expanded.has(n.id);
    return (
      <li key={n.id} role="treeitem" aria-level={level} aria-setsize={ns.length} aria-posinset={i + 1} aria-expanded={has ? isOpen : undefined}
        aria-selected={current === n.id} tabIndex={current === n.id ? 0 : -1} ref={(el) => { if (el) refs.current.set(n.id, el); else refs.current.delete(n.id); }}
        onFocus={(e) => { if (e.target === e.currentTarget) setFocus(n.id); }} className={`tree-item level-${level}`}>
        <div className={`tree-row tone-${n.tone ?? "none"}`} onClick={() => { setFocus(n.id); if (has) toggle(n.id); }}>
          <span className="tree-twist" aria-hidden="true">{has ? <Icon name={isOpen ? "down" : "expand"} size={14} /> : null}</span>
          <span className="tree-dot" aria-hidden="true" />
          <Icon name={n.icon} size={16} />
          {n.href ? <a href={n.href} tabIndex={-1} onClick={(e) => e.stopPropagation()} className="tree-label">{n.label}</a> : <span className="tree-label">{n.label}</span>}
          <span className="tree-meta">{n.meta}</span>
        </div>
        {has && isOpen && <ul role="group">{render(n.children, level + 1)}</ul>}
      </li>
    );
  });

  const all = () => setOpen(new Set(visibleIds(tree)));
  return (
    <>
      <PageHead title={L.map.title} icon="map">
        <button onClick={all}>{L.map.expandAll}</button>
        <button onClick={() => setOpen(new Set())}>{L.map.collapseAll}</button>
      </PageHead>
      <p className="muted small lead">{L.map.lead}</p>
      {devices === null ? <p className="muted">{L.common.loading}</p> : tree.length === 0 || devices.length === 0 ? <div className="card"><Empty icon="map" title={L.map.empty} /></div> : (
        <div className="card tree-card">
          <ul role="tree" aria-label={L.map.tree} className="tree" onKeyDown={onKey}>{render(tree, 1)}</ul>
          <p className="legend small" aria-label={L.map.legend}>
            {(["online", "degraded", "offline", "incident", "maintenance", "pending_enroll"] as const).map((s) => <StateBadge key={s} state={s} />)}
          </p>
        </div>
      )}
    </>
  );
}

function visibleIds(ns: TNode[]): string[] {
  return ns.flatMap((n) => (n.children.length ? [n.id, ...visibleIds(n.children)] : []));
}
