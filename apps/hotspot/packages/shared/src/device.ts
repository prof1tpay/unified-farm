import { z } from "zod";

/**
 * M2: модель устройства — состояния, переходы, телеметрия, пороги здоровья.
 * Всё здесь детерминированный код (Blueprint, раздел E): никакого AI в определении состояния.
 */

export const DEVICE_STATES = [
  "discovered", "unauthorized", "pending_enroll", "online", "degraded", "offline", "incident", "maintenance", "retired",
] as const;
export type DeviceState = (typeof DEVICE_STATES)[number];

/** Состояния добавленного в реестр устройства (после enrollment). */
export const ENROLLED_STATES: readonly DeviceState[] = ["online", "degraded", "offline", "incident", "maintenance"];
export const isEnrolled = (s: DeviceState) => ENROLLED_STATES.includes(s);

// ---------- телеметрия ----------

/** Группы опроса. battery = уровень и зарядка, thermal = температура, net = сеть, mem/disk = свободная память/диск. */
export const METRICS = ["battery", "thermal", "net", "mem", "disk", "apps"] as const;
export type Metric = (typeof METRICS)[number];

/**
 * Частота опроса (Blueprint E): 30 с — батарея, температура, сеть; 5 мин — память и диск.
 * Наблюдаемые приложения — каждый heartbeat (15 с): один дешёвый `ps`, зато упавшее приложение поднимается за ~30 с, а не за минуту.
 */
export const POLL_MS: Record<Metric, number> = { battery: 30_000, thermal: 30_000, net: 30_000, mem: 300_000, disk: 300_000, apps: 15_000 };

/** Значение старше этого — «нет данных». Старая цифра никогда не выдаётся за текущую. */
export const FRESH_MS: Record<Metric, number> = { battery: 90_000, thermal: 90_000, net: 90_000, mem: 900_000, disk: 900_000, apps: 45_000 };

/** Имя пакета Android (com.example.app). */
export const PackageNameSchema = z.string().max(255).regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/);
/** Сколько приложений на телефоне можно поставить под наблюдение. */
export const MAX_WATCHED = 20;

export const NET_TYPES = ["wifi", "cellular", "ethernet", "vpn", "other", "none"] as const;

/**
 * Один опрос устройства. `polled` — какие группы опрашивали в этот раз.
 * Группа в polled, а значение null — опрос не удался («нет данных»), а не «ноль».
 */
export const SampleSchema = z.object({
  polled: z.array(z.enum(METRICS)).max(METRICS.length),
  batteryPct: z.number().int().min(0).max(100).nullable().optional(),
  charging: z.boolean().nullable().optional(),
  tempC: z.number().min(-40).max(150).nullable().optional(),
  net: z.enum(NET_TYPES).nullable().optional(),
  memFreeMb: z.number().int().min(0).max(10_000_000).nullable().optional(),
  diskFreeMb: z.number().int().min(0).max(100_000_000).nullable().optional(),
  /** Наблюдаемые приложения, которые сейчас не запущены. [] — все работают. */
  appsMissing: z.array(PackageNameSchema).max(MAX_WATCHED).nullable().optional(),
});
export type Sample = z.infer<typeof SampleSchema>;

export const DeviceReportSchema = z.object({
  serial: z.string().min(1).max(128),
  adbState: z.string().max(32),
  props: z.object({ model: z.string().max(128).nullable(), android: z.string().max(32).nullable() }).optional(),
  sample: SampleSchema.optional(),
});
export type DeviceReport = z.infer<typeof DeviceReportSchema>;

export const HeartbeatSchema = z.object({
  hostId: z.string().min(1).max(64),
  hostName: z.string().min(1).max(128),
  os: z.string().max(64),
  agentVersion: z.string().max(32),
  /** false — adb на хосте не ответил: мы не знаем, что с устройствами, и так и показываем. */
  adbOk: z.boolean().default(true),
  devices: z.array(DeviceReportSchema).max(1000),
  /** Память и время работы самого агента — для приёмки «72 часа без утечек» (M8). */
  agent: z.object({
    rssMb: z.number().min(0).max(1_000_000),
    heapMb: z.number().min(0).max(1_000_000),
    uptimeS: z.number().int().min(0).max(10 * 365 * 86_400),
  }).optional(),
});
export type Heartbeat = z.infer<typeof HeartbeatSchema>;

/** Текущие значения. null — нет свежих данных. */
export interface Snapshot {
  batteryPct: number | null;
  charging: boolean | null;
  tempC: number | null;
  net: (typeof NET_TYPES)[number] | null;
  memFreeMb: number | null;
  diskFreeMb: number | null;
  appsMissing: string[] | null;
}

/** Пороги degraded. Hypothesis: подобраны по типичным значениям, уточняем на реальном телефоне. */
export const HEALTH_LIMITS = { maxTempC: 45, minMemFreeMb: 200, minDiskFreeMb: 500 } as const;
/** Выход из degraded — с запасом, чтобы значение на пороге (44.9/45.1 °C) не дёргало состояние и ленту. */
export const RECOVERY_LIMITS = { maxTempC: 43, minMemFreeMb: 250, minDiskFreeMb: 600 } as const;

export type Health = { status: "ok" | "degraded" | "unknown"; reasons: string[] };

/**
 * Здоровье по свежим значениям. Нет ни одного значения — unknown (не «всё хорошо»).
 * Отсутствующая метрика не делает устройство degraded и не делает его ok.
 * wasDegraded = true — применяем пороги выхода (гистерезис).
 */
export function healthOf(s: Snapshot, wasDegraded = false): Health {
  const L = wasDegraded ? RECOVERY_LIMITS : HEALTH_LIMITS;
  const reasons: string[] = [];
  if (s.tempC !== null && s.tempC >= L.maxTempC) reasons.push(`перегрев ${s.tempC.toFixed(1)}°C`);
  if (s.memFreeMb !== null && s.memFreeMb < L.minMemFreeMb) reasons.push(`мало памяти: ${s.memFreeMb} МБ`);
  if (s.diskFreeMb !== null && s.diskFreeMb < L.minDiskFreeMb) reasons.push(`мало места: ${s.diskFreeMb} МБ`);
  if (s.net === "none") reasons.push("нет сети");
  if (reasons.length) return { status: "degraded", reasons };
  // Упавшее приложение — не болезнь телефона: его чинит runbook, а не статус degraded.
  const { appsMissing: _apps, ...device } = s;
  const known = Object.values(device).some((v) => v !== null);
  return { status: known ? "ok" : "unknown", reasons };
}

// ---------- переходы ----------

export type Presence = "authorized" | "unauthorized" | "absent";

/** adb devices: device = доступен; unauthorized = ждёт подтверждения RSA-ключа на телефоне; остальное — недоступен. */
export function presenceOf(adbState: string | undefined): Presence {
  if (adbState === "device") return "authorized";
  if (adbState === "unauthorized") return "unauthorized";
  return "absent";
}

export interface Transition { state: DeviceState; reason: string }

/**
 * Автоматический переход по наблюдению агента. Чистая функция: та же картина — то же состояние,
 * поэтому повторный heartbeat ничего не дублирует.
 * incident, maintenance и retired автоматически не меняются: из них выводит только человек (или runbook в M4).
 */
export function observe(current: DeviceState | null, p: Presence, health: Health, absentReason = "пропал из adb"): Transition {
  const keep = (state: DeviceState, reason = ""): Transition => ({ state, reason });
  switch (current) {
    case null:
    case "discovered":
    case "unauthorized":
    case "pending_enroll":
      if (p === "authorized") return keep("pending_enroll", "ожидает добавления");
      if (p === "unauthorized") return keep("unauthorized", "подтвердите отладку по USB на телефоне");
      return keep(current ?? "discovered", "не на связи");
    case "online":
    case "degraded":
    case "offline": {
      if (p !== "authorized") {
        return keep("offline", p === "unauthorized" ? "отладка по USB не подтверждена" : absentReason);
      }
      if (health.status === "degraded") return keep("degraded", health.reasons.join("; "));
      if (health.status === "ok") return keep("online", current === "offline" ? "снова на связи" : "показатели в норме");
      // Данных о здоровье нет: появился — значит online, а degraded без данных держать не будем.
      return keep("online", current === "offline" ? "снова на связи" : "нет свежей телеметрии");
    }
    default:
      return keep(current);
  }
}

export const MANUAL_TARGETS = ["maintenance", "in_service", "resolve", "retire"] as const;
export type ManualTarget = (typeof MANUAL_TARGETS)[number];

export type ManualResult = { ok: true; state: DeviceState } | { ok: false; reason: string };

/**
 * Ручной перевод состояния человеком. Шеф, runbook и script сюда не попадают — это проверяет API.
 * retire — только Owner (Blueprint E и роли H: «удалять что-либо» — Owner).
 */
export function manualTransition(current: DeviceState, target: ManualTarget, role: "owner" | "operator", present: boolean): ManualResult {
  const back: DeviceState = present ? "online" : "offline";
  switch (target) {
    case "maintenance":
      return ["online", "degraded", "offline", "incident"].includes(current)
        ? { ok: true, state: "maintenance" } : { ok: false, reason: `нельзя из ${current}` };
    case "in_service":
      return current === "maintenance" ? { ok: true, state: back } : { ok: false, reason: `нельзя из ${current}` };
    case "resolve":
      return current === "incident" ? { ok: true, state: back } : { ok: false, reason: `нельзя из ${current}` };
    case "retire":
      if (role !== "owner") return { ok: false, reason: "вывод из эксплуатации — только Owner" };
      return current === "retired" ? { ok: false, reason: "уже выведен" } : { ok: true, state: "retired" };
  }
}

// ---------- метаданные ----------

export const TagSchema = z.string().trim().toLowerCase().pipe(z.string().regex(/^[\p{L}\p{N}_.:-]{1,32}$/u));
export const DeviceNameSchema = z.string().trim().min(1).max(64);
export const GroupNameSchema = z.string().trim().min(1).max(64);

/** Ответ API на heartbeat: id устройств и какие приложения на каком телефоне держать запущенными. */
export interface HeartbeatResponse {
  ok: true;
  devices: { serial: string; id: string }[];
  watch: Record<string, string[]>;
  /** Аварийная остановка «всё»: агент не исполняет ничего, даже если конверт подписан. */
  halt: boolean;
}
