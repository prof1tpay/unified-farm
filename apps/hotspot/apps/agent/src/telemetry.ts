import { METRICS, POLL_MS, type Metric, type Sample } from "@pfo/shared";

/**
 * Сбор телеметрии через фиксированные команды только на чтение. Это не «shell для действий»:
 * набор команд зашит здесь, аргументы не приходят извне, serial берётся из самого `adb devices`.
 * Любая ошибка разбора = null («нет данных»), никогда не прошлое значение.
 */

export type Exec = (serial: string, args: string[], timeoutMs: number) => Promise<string>;

export interface Props { model: string | null; android: string | null }

const num = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};

/** `dumpsys battery`: level/scale, питание, temperature в десятых °C. */
export function parseBattery(out: string): { pct: number | null; charging: boolean | null; tempC: number | null } {
  const field = (name: string) => new RegExp(`^\\s*${name}:\\s*(\\S+)`, "m").exec(out)?.[1];
  const level = num(field("level"));
  const scale = num(field("scale")) ?? 100;
  const pct = level === null || scale <= 0 ? null : Math.max(0, Math.min(100, Math.round((level / scale) * 100)));
  const powered = ["AC powered", "USB powered", "Wireless powered", "Dock powered"].map(field).filter((v) => v !== undefined);
  const charging = powered.length ? powered.includes("true") : null;
  const t = num(field("temperature"));
  const tempC = t === null ? null : t / 10;
  return { pct, charging, tempC: tempC !== null && tempC > -40 && tempC < 150 ? tempC : null };
}

/**
 * `dumpsys thermalservice`, секция «Current temperatures from HAL». Берём skin (mType=3), иначе battery (mType=2).
 * CPU не берём: он скачет и не говорит о перегреве корпуса. На эмуляторе HAL обычно пуст — тогда null.
 */
export function parseThermal(out: string): number | null {
  const start = out.indexOf("Current temperatures from HAL:");
  if (start < 0) return null;
  const lines = out.slice(start).split("\n").slice(1);
  const byType = new Map<number, number[]>();
  for (const l of lines) {
    if (l.trim() && !/^\s/.test(l)) break; // следующая секция
    const m = /mValue=(-?[\d.]+),\s*mType=(-?\d+)/.exec(l);
    if (!m) continue;
    const v = Number(m[1]);
    const type = Number(m[2]);
    if (Number.isFinite(v) && v > -40 && v < 150) byType.set(type, [...(byType.get(type) ?? []), v]);
  }
  const pick = byType.get(3) ?? byType.get(2);
  return pick?.length ? Math.max(...pick) : null;
}

/**
 * `dumpsys connectivity`: активная сеть по умолчанию и её транспорт.
 * Не нашли транспорт именно этой сети — null, а не догадка по первой попавшейся.
 */
export function parseConnectivity(out: string): Sample["net"] {
  const active = /Active default network:\s*(\S+)/.exec(out)?.[1];
  if (!active) return null;
  if (active === "none") return "none";
  const line = out.split("\n").find((l) => l.includes(`network{${active}}`) && l.includes("Transports:"));
  const t = line ? /Transports:\s*([A-Z_|]+)/.exec(line)?.[1]?.split("|")[0] : undefined;
  if (!t) return null;
  return ({ WIFI: "wifi", CELLULAR: "cellular", ETHERNET: "ethernet", VPN: "vpn" } as const)[t as "WIFI"] ?? "other";
}

/** `/proc/meminfo` → MemAvailable в МБ. Быстрее и стабильнее по формату, чем `dumpsys meminfo`. */
export function parseMeminfo(out: string): number | null {
  const kb = num(/^MemAvailable:\s*(\d+)\s*kB/m.exec(out)?.[1]);
  return kb === null ? null : Math.floor(kb / 1024);
}

/**
 * `df -k /data` → колонка Available в МБ. Читаем с конца строки: «… Available Use% /data».
 * Так не важно, перенесла ли toybox длинное имя файловой системы на отдельную строку.
 */
export function parseDf(out: string): number | null {
  const lines = out.trim().split("\n").filter(Boolean);
  if (lines.length < 2 || !/Avail/i.test(lines[0]!)) return null;
  const cols = lines[lines.length - 1]!.trim().split(/\s+/);
  if (cols.length < 4 || !/^\d+%$/.test(cols[cols.length - 2]!)) return null;
  const kb = num(cols[cols.length - 3]);
  return kb === null ? null : Math.floor(kb / 1024);
}

/**
 * `ps -A -o NAME` (Android 8+) или `ps` (старее): имена процессов. Главный процесс приложения называется как пакет;
 * дочерние — `пакет:имя`, их не считаем.
 */
export function parsePs(out: string): Set<string> {
  const names = new Set<string>();
  const lines = out.trim().split("\n");
  for (const l of lines.slice(1)) {
    const name = l.trim().split(/\s+/).pop();
    if (name) names.add(name);
  }
  // `ps -o NAME` без заголовка на некоторых прошивках — тогда первая строка тоже имя.
  const first = lines[0]?.trim();
  if (first && !/\bNAME\b/.test(first)) names.add(first.split(/\s+/).pop()!);
  return names;
}

/** `getprop` целиком → модель и версия Android. */
export function parseGetprop(out: string): Props {
  const prop = (k: string) => {
    const v = new RegExp(`^\\[${k.replace(/\./g, "\\.")}\\]:\\s*\\[(.*)\\]`, "m").exec(out)?.[1]?.trim();
    return v ? v.slice(0, 128) : null;
  };
  return { model: prop("ro.product.model"), android: prop("ro.build.version.release") };
}

const TIMEOUT = 10_000;

/** Помнит, когда какую группу опрашивал на каждом устройстве, и опрашивает только то, что пора. */
export class Collector {
  private lastPoll = new Map<string, Map<Metric, number>>();
  private props = new Map<string, Props>();
  private watched = new Map<string, string[]>();

  /** Список наблюдаемых приложений приходит из ответа API на heartbeat. */
  setWatched(watch: Record<string, string[]>) {
    this.watched = new Map(Object.entries(watch).filter(([, pkgs]) => pkgs.length));
  }

  constructor(private readonly exec: Exec, private readonly slackMs = 2_000) {}

  /** Устройство пропало — при возвращении опросим всё сразу и перечитаем свойства (телефон могли перепрошить). */
  forget(serial: string) {
    this.lastPoll.delete(serial);
    this.props.delete(serial);
  }

  /** Забыть всех, кого нет в списке: исчезнувшие serial не копятся в памяти агента (критерий «72 часа без утечек»). */
  retain(serials: readonly string[]) {
    const keep = new Set(serials);
    for (const s of [...this.lastPoll.keys(), ...this.props.keys()]) if (!keep.has(s)) this.forget(s);
  }

  due(serial: string, now: number): Metric[] {
    const last = this.lastPoll.get(serial);
    return METRICS.filter((m) => (m !== "apps" || this.watched.has(serial)) && (!last?.has(m) || now - last.get(m)! >= POLL_MS[m] - this.slackMs));
  }

  async collect(serial: string, now = Date.now()): Promise<{ sample?: Sample; props?: Props }> {
    const polled = this.due(serial, now);
    const last = this.lastPoll.get(serial) ?? new Map<Metric, number>();
    for (const m of polled) last.set(m, now); // отмечаем попытку, даже если она не удастся
    this.lastPoll.set(serial, last);

    const run = (args: string[]) => this.exec(serial, ["shell", ...args], TIMEOUT).catch(() => null);
    const want = (m: Metric) => polled.includes(m);
    const [battery, thermal, net, mem, disk, getprop, ps] = await Promise.all([
      want("battery") || want("thermal") ? run(["dumpsys", "battery"]) : null,
      want("thermal") ? run(["dumpsys", "thermalservice"]) : null,
      want("net") ? run(["dumpsys", "connectivity"]) : null,
      want("mem") ? run(["cat", "/proc/meminfo"]) : null,
      want("disk") ? run(["df", "-k", "/data"]) : null,
      this.props.has(serial) ? null : run(["getprop"]),
      want("apps") ? run(["ps", "-A", "-o", "NAME"]).then((o) => (o !== null && o.trim().split("\n").length > 1 ? o : run(["ps"]))) : null,
    ]);

    if (getprop !== null) {
      const p = parseGetprop(getprop);
      if (p.model || p.android) this.props.set(serial, p);
    }

    const sample: Sample = { polled };
    const b = battery === null ? null : parseBattery(battery);
    if (want("battery")) {
      sample.batteryPct = b?.pct ?? null;
      sample.charging = b?.charging ?? null;
    }
    if (want("thermal")) sample.tempC = (thermal === null ? null : parseThermal(thermal)) ?? b?.tempC ?? null;
    if (want("net")) sample.net = net === null ? null : parseConnectivity(net);
    if (want("mem")) sample.memFreeMb = mem === null ? null : parseMeminfo(mem);
    if (want("disk")) sample.diskFreeMb = disk === null ? null : parseDf(disk);
    if (want("apps")) {
      const running = ps === null ? null : parsePs(ps);
      sample.appsMissing = running === null || running.size < 3 ? null : (this.watched.get(serial) ?? []).filter((p) => !running.has(p));
    }

    return { sample: polled.length ? sample : undefined, props: this.props.get(serial) };
  }
}
