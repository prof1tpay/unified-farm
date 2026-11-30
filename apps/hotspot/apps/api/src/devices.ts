import { randomUUID } from "node:crypto";
import {
  FRESH_MS, healthOf, isEnrolled, manualTransition, METRICS, observe, presenceOf,
  type DeviceState, type Heartbeat, type ManualTarget, type Metric, type Snapshot,
} from "@pfo/shared";
import type pg from "pg";
import type { User } from "./auth.js";
import { appendEvent } from "./events.js";

/** Хост молчит дольше — его устройства считаем offline. С проверкой раз в 10 с отключение видно за ≤ 55 с (критерий ≤ 60 с). */
export const HOST_SILENT_MS = 45_000;

type Db = pg.Pool | pg.PoolClient;

export interface MetricInfo { at: string; ok: boolean }
export interface TelemetryView { snapshot: Snapshot; metrics: Record<Metric, MetricInfo | null> }

const EMPTY: Snapshot = { batteryPct: null, charging: null, tempC: null, net: null, memFreeMb: null, diskFreeMb: null, appsMissing: null };
const emptyView = (): TelemetryView => ({
  snapshot: { ...EMPTY },
  metrics: Object.fromEntries(METRICS.map((m) => [m, null])) as Record<Metric, null>,
});

/**
 * Текущие значения по устройствам: для каждой группы — последний замер, где её опрашивали, если он свежий.
 * Устаревшее значение не возвращается вовсе (null), неудачный опрос — ok:false и значение null.
 */
export async function telemetryViews(db: Db, deviceIds: string[]): Promise<Map<string, TelemetryView>> {
  const out = new Map<string, TelemetryView>();
  if (!deviceIds.length) return out;
  const { rows } = await db.query(
    `SELECT DISTINCT ON (t.device_id, m) t.device_id, m AS metric, t.ts, extract(epoch FROM now() - t.ts) * 1000 AS age_ms,
            t.battery_pct, t.charging, t.temp_c, t.net, t.mem_free_mb, t.disk_free_mb, t.apps_missing
       FROM telemetry t CROSS JOIN LATERAL unnest(t.polled) AS m
      WHERE t.device_id = ANY($1) AND t.ts > now() - interval '16 minutes'
      ORDER BY t.device_id, m, t.ts DESC`,
    [deviceIds],
  );
  for (const r of rows) {
    const metric = r.metric as Metric;
    if (!METRICS.includes(metric) || Number(r.age_ms) > FRESH_MS[metric]) continue;
    const v = out.get(r.device_id) ?? emptyView();
    const s = v.snapshot;
    let ok: boolean;
    switch (metric) {
      case "battery": s.batteryPct = r.battery_pct; s.charging = r.charging; ok = r.battery_pct !== null; break;
      case "thermal": s.tempC = r.temp_c; ok = r.temp_c !== null; break;
      case "net": s.net = r.net; ok = r.net !== null; break;
      case "mem": s.memFreeMb = r.mem_free_mb; ok = r.mem_free_mb !== null; break;
      case "disk": s.diskFreeMb = r.disk_free_mb; ok = r.disk_free_mb !== null; break;
      case "apps": s.appsMissing = r.apps_missing; ok = r.apps_missing !== null; break;
    }
    v.metrics[metric] = { at: new Date(r.ts).toISOString(), ok };
    out.set(r.device_id, v);
  }
  return out;
}

export interface DeviceRow { id: string; serial: string; host_id: string; state: DeviceState; state_reason: string }

export async function setState(db: Db, d: DeviceRow, to: DeviceState, reason: string, actor: string, audit = false) {
  if (d.state === to && d.state_reason === reason) return;
  await db.query(
    `UPDATE device SET state=$2, state_reason=$3, state_changed_at = CASE WHEN state <> $2 THEN now() ELSE state_changed_at END, updated_at=now() WHERE id=$1`,
    [d.id, to, reason],
  );
  if (d.state !== to) {
    await appendEvent(db, { actor, type: "device.state_changed", payload: { id: d.id, serial: d.serial, from: d.state, to, reason }, audit });
  }
}

/**
 * Heartbeat агента: хост, устройства, телеметрия и переходы — в одной транзакции.
 * Повтор того же heartbeat даёт ту же картину и не плодит событий: переходы — чистая функция observe().
 */
export async function processHeartbeat(pool: pg.Pool, hb: Heartbeat) {
  const actor = `agent:${hb.hostId}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const h = await client.query<{ inserted: boolean; was_silent: Date | null }>(
      `WITH prev AS (SELECT silent_since FROM host WHERE id=$1)
       INSERT INTO host(id, name, os, agent_version, last_seen, adb_ok) VALUES ($1,$2,$3,$4,now(),$5)
       ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, os=EXCLUDED.os, agent_version=EXCLUDED.agent_version, last_seen=now(), silent_since=NULL, adb_ok=EXCLUDED.adb_ok
       RETURNING (xmax = 0) AS inserted, (SELECT silent_since FROM prev) AS was_silent`,
      [hb.hostId, hb.hostName, hb.os, hb.agentVersion, hb.adbOk],
    );
    if (h.rows[0]?.inserted) await appendEvent(client, { actor, type: "host.registered", payload: { id: hb.hostId, name: hb.hostName } });
    else if (h.rows[0]?.was_silent) await appendEvent(client, { actor, type: "host.back", payload: { id: hb.hostId } });
    if (!hb.adbOk) await appendEvent(client, { actor, type: "host.adb_unavailable", payload: { id: hb.hostId } });
    // Память агента — раз в 5 минут (приёмка «72 часа без утечек»).
    if (hb.agent) {
      await client.query(
        `INSERT INTO host_sample(host_id, rss_mb, heap_mb, uptime_s) SELECT $1,$2,$3,$4
          WHERE NOT EXISTS (SELECT 1 FROM host_sample WHERE host_id=$1 AND ts > now() - interval '5 minutes')`,
        [hb.hostId, hb.agent.rssMb, hb.agent.heapMb, hb.agent.uptimeS],
      );
    }

    const serials = hb.devices.map((d) => d.serial);
    const { rows: known } = await client.query<DeviceRow>(
      `SELECT id, serial, host_id, state, state_reason FROM device WHERE serial = ANY($1) OR host_id = $2 ORDER BY id FOR UPDATE`,
      [serials, hb.hostId],
    );
    const bySerial = new Map(known.map((d) => [d.serial, d]));

    // 1. Новые устройства и телеметрия.
    const present: { report: Heartbeat["devices"][number]; row: DeviceRow }[] = [];
    for (const report of hb.devices) {
      let row = bySerial.get(report.serial);
      const presence = presenceOf(report.adbState);
      if (!row) {
        const first = observe(null, presence, { status: "unknown", reasons: [] });
        row = { id: randomUUID(), serial: report.serial, host_id: hb.hostId, state: first.state, state_reason: first.reason };
        await client.query(
          `INSERT INTO device(id, serial, host_id, state, state_reason, adb_state, last_seen) VALUES ($1,$2,$3,$4,$5,$6,now())`,
          [row.id, row.serial, hb.hostId, row.state, row.state_reason, report.adbState],
        );
        await appendEvent(client, { actor, type: "device.discovered", payload: { id: row.id, serial: row.serial, state: row.state } });
        bySerial.set(row.serial, row);
      }
      await client.query(
        `UPDATE device SET adb_state=$2, host_id=$3, last_seen = CASE WHEN $4 THEN now() ELSE last_seen END,
                model = COALESCE($5, model), android = COALESCE($6, android), updated_at=now() WHERE id=$1`,
        [row.id, report.adbState, hb.hostId, presence !== "absent", report.props?.model ?? null, report.props?.android ?? null],
      );
      row.host_id = hb.hostId;
      const s = report.sample;
      if (presence === "authorized" && row.state !== "retired" && s && s.polled.length) {
        await client.query(
          `INSERT INTO telemetry(device_id, polled, battery_pct, charging, temp_c, net, mem_free_mb, disk_free_mb, apps_missing)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [row.id, s.polled, s.batteryPct ?? null, s.charging ?? null, s.tempC ?? null, s.net ?? null, s.memFreeMb ?? null, s.diskFreeMb ?? null, s.appsMissing ?? null],
        );
      }
      present.push({ report, row });
    }

    // 2. Переходы для тех, кто в отчёте.
    const views = await telemetryViews(client, present.filter((p) => presenceOf(p.report.adbState) === "authorized").map((p) => p.row.id));
    for (const { report, row } of present) {
      const health = healthOf(views.get(row.id)?.snapshot ?? EMPTY, row.state === "degraded");
      const t = observe(row.state, presenceOf(report.adbState), health);
      await setState(client, row, t.state, t.reason, actor);
    }

    // 3. Устройства этого хоста, которых нет в отчёте, — пропали из adb (или adb не отвечает).
    const reported = new Set(serials);
    const absentReason = hb.adbOk ? "пропал из adb" : "adb на хосте не отвечает";
    for (const row of known) {
      if (reported.has(row.serial) || row.host_id !== hb.hostId) continue;
      await client.query(`UPDATE device SET adb_state=NULL, updated_at=now() WHERE id=$1 AND adb_state IS NOT NULL`, [row.id]);
      const t = observe(row.state, "absent", { status: "unknown", reasons: [] }, absentReason);
      await setState(client, row, t.state, t.reason, actor);
    }

    // Что держать запущенным на телефонах этого хоста и не нажата ли аварийная остановка «всё».
    const watch = await client.query<{ serial: string; watched_packages: string[] }>(
      `SELECT serial, watched_packages FROM device WHERE host_id=$1 AND cardinality(watched_packages) > 0 AND state <> 'retired'`, [hb.hostId],
    );
    const halt = await client.query(`SELECT 1 FROM kill_switch WHERE name='all' AND active`);
    await client.query("COMMIT");
    return {
      ok: true as const,
      devices: present.map(({ row }) => ({ serial: row.serial, id: row.id })),
      watch: Object.fromEntries(watch.rows.map((r) => [r.serial, r.watched_packages])),
      halt: (halt.rowCount ?? 0) > 0,
    };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/** Хосты, замолчавшие дольше silentMs: событие один раз, их online/degraded устройства — в offline. */
export async function sweepSilentHosts(pool: pg.Pool, silentMs = HOST_SILENT_MS): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const silent = await client.query<{ id: string }>(
      `UPDATE host SET silent_since=now() WHERE silent_since IS NULL AND last_seen < now() - make_interval(secs => $1::float8 / 1000) RETURNING id`,
      [silentMs],
    );
    for (const h of silent.rows) await appendEvent(client, { actor: "system", type: "host.silent", payload: { id: h.id } });
    const { rows } = await client.query<DeviceRow>(
      `SELECT d.id, d.serial, d.host_id, d.state, d.state_reason FROM device d JOIN host h ON h.id = d.host_id
        WHERE h.last_seen < now() - make_interval(secs => $1::float8 / 1000) AND d.state IN ('online','degraded')
        ORDER BY d.id FOR UPDATE OF d`,
      [silentMs],
    );
    for (const d of rows) await setState(client, d, "offline", "агент хоста не на связи", "system");
    // Хост молчит — что с adb, мы не знаем. NULL = «нет данных», а не последнее известное «device».
    await client.query(
      `UPDATE device SET adb_state=NULL WHERE adb_state IS NOT NULL
         AND host_id IN (SELECT id FROM host WHERE last_seen < now() - make_interval(secs => $1::float8 / 1000))`,
      [silentMs],
    );
    await client.query("COMMIT");
    return rows.length;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

// ---------- чтение ----------

export interface DeviceFilter { state?: DeviceState; tag?: string; groupId?: string; includeRetired?: boolean }

const DEVICE_SELECT = `
  SELECT d.id, d.serial, d.name, d.state, d.state_reason, d.state_changed_at, d.adb_state, d.last_seen, d.model, d.android,
         d.tags, d.host_id, d.enrolled_at, d.created_at, d.watched_packages,
         (SELECT count(*)::int FROM incident i WHERE i.device_id = d.id AND i.status = 'open') AS open_incidents,
         coalesce(json_agg(json_build_object('id', g.id, 'name', g.name) ORDER BY g.name) FILTER (WHERE g.id IS NOT NULL), '[]') AS groups
    FROM device d
    LEFT JOIN device_group_member m ON m.device_id = d.id
    LEFT JOIN device_group g ON g.id = m.group_id`;

function toView(r: Record<string, any>, tv: TelemetryView | undefined) {
  // Текущие цифры — только у устройства, которое сейчас в adb. У отключённого «сейчас» нет, история — в /telemetry.
  const live = r.adb_state === "device" && !["offline", "retired"].includes(r.state);
  return {
    id: r.id, serial: r.serial, name: r.name, state: r.state, stateReason: r.state_reason, stateChangedAt: r.state_changed_at,
    adbState: r.adb_state, lastSeen: r.last_seen, model: r.model, android: r.android, tags: r.tags, groups: r.groups,
    hostId: r.host_id, enrolledAt: r.enrolled_at, createdAt: r.created_at,
    watchedPackages: r.watched_packages, openIncidents: r.open_incidents,
    telemetry: live && tv ? tv : emptyView(),
  };
}

export async function listDevices(db: pg.Pool, f: DeviceFilter) {
  const { rows } = await db.query(
    `${DEVICE_SELECT}
      WHERE ($1::text IS NULL OR d.state = $1)
        AND ($2::text IS NULL OR $2 = ANY(d.tags))
        AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM device_group_member x WHERE x.device_id = d.id AND x.group_id = $3))
        AND ($4 OR $1 = 'retired' OR d.state <> 'retired')
      GROUP BY d.id
      ORDER BY d.state IN ('unauthorized','pending_enroll') DESC, d.name NULLS LAST, d.serial`,
    [f.state ?? null, f.tag ?? null, f.groupId ?? null, f.includeRetired ?? false],
  );
  const tv = await telemetryViews(db, rows.map((r) => r.id));
  return rows.map((r) => toView(r, tv.get(r.id)));
}

export async function getDevice(db: pg.Pool, id: string) {
  const { rows } = await db.query(`${DEVICE_SELECT} WHERE d.id = $1 GROUP BY d.id`, [id]);
  if (!rows[0]) return null;
  const tv = await telemetryViews(db, [id]);
  return toView(rows[0], tv.get(id));
}

/** История для графиков: не больше ~500 точек, пустые интервалы остаются пустыми (без интерполяции). */
export async function telemetrySeries(db: pg.Pool, id: string, hours: number) {
  const bucketSec = Math.max(30, Math.ceil((hours * 3600) / 500));
  const { rows } = await db.query(
    `SELECT date_bin(make_interval(secs => $3), ts, timestamptz '2000-01-01') AS t,
            round(avg(battery_pct))::int AS battery_pct, max(temp_c) AS temp_max_c,
            min(mem_free_mb) AS mem_free_min_mb, min(disk_free_mb) AS disk_free_min_mb,
            count(*) FILTER (WHERE net = 'none')::int AS net_none, count(*)::int AS samples
       FROM telemetry WHERE device_id = $1 AND ts > now() - make_interval(hours => $2)
      GROUP BY 1 ORDER BY 1`,
    [id, hours, bucketSec],
  );
  return { bucketSec, points: rows };
}

// ---------- изменения человеком ----------

export type Result<T = object> = ({ ok: true } & T) | { ok: false; code: 400 | 403 | 404 | 409; reason: string };

const who = (u: User) => `${u.role}:${u.id}`;

async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await fn(client);
    await client.query((r as { ok?: boolean }).ok === false ? "ROLLBACK" : "COMMIT");
    return r;
  } catch (e) {
    await client.query("ROLLBACK");
    if ((e as { code?: string }).code === "23505") return { ok: false, code: 409, reason: "name already used" } as T;
    throw e;
  } finally {
    client.release();
  }
}

async function lockDevice(c: pg.PoolClient, id: string) {
  const { rows } = await c.query(`SELECT id, serial, host_id, state, state_reason, adb_state, name, tags FROM device WHERE id=$1 FOR UPDATE`, [id]);
  return rows[0] as (DeviceRow & { adb_state: string | null; name: string | null; tags: string[] }) | undefined;
}

async function groupsExist(c: pg.PoolClient, ids: string[]) {
  if (!ids.length) return true;
  const { rows } = await c.query(`SELECT count(*)::int AS n FROM device_group WHERE id = ANY($1)`, [ids]);
  return rows[0].n === ids.length;
}

async function setGroups(c: pg.PoolClient, deviceId: string, groupIds: string[]) {
  await c.query(`DELETE FROM device_group_member WHERE device_id=$1`, [deviceId]);
  if (groupIds.length) {
    await c.query(`INSERT INTO device_group_member(device_id, group_id) SELECT $1, unnest($2::uuid[])`, [deviceId, groupIds]);
  }
}

/** Enrollment: только из «ожидает добавления», с именем, хотя бы одной группой и тегами (критерий «Реестр» в L). */
export async function enrollDevice(pool: pg.Pool, id: string, input: { name: string; groupIds: string[]; tags: string[] }, user: User): Promise<Result<{ state: DeviceState }>> {
  return tx(pool, async (c) => {
    const d = await lockDevice(c, id);
    if (!d) return { ok: false, code: 404, reason: "not found" };
    if (d.state !== "pending_enroll") return { ok: false, code: 409, reason: `state is ${d.state}` };
    if (!(await groupsExist(c, input.groupIds))) return { ok: false, code: 400, reason: "unknown group" };
    await c.query(`UPDATE device SET name=$2, tags=$3, enrolled_at=now(), updated_at=now() WHERE id=$1`, [id, input.name, input.tags]);
    await setGroups(c, id, input.groupIds);
    const to: DeviceState = d.adb_state === "device" ? "online" : "offline";
    await setState(c, d, to, "добавлен в реестр", who(user), true);
    await appendEvent(c, { actor: who(user), type: "device.enrolled", payload: { id, serial: d.serial, ...input }, audit: true });
    return { ok: true, state: to };
  });
}

export async function updateDevice(pool: pg.Pool, id: string, input: { name?: string; tags?: string[]; groupIds?: string[]; watchedPackages?: string[] }, user: User): Promise<Result> {
  return tx(pool, async (c) => {
    const d = await lockDevice(c, id);
    if (!d) return { ok: false, code: 404, reason: "not found" };
    if (d.state === "retired") return { ok: false, code: 409, reason: "device is retired" };
    if (input.groupIds && !(await groupsExist(c, input.groupIds))) return { ok: false, code: 400, reason: "unknown group" };
    await c.query(
      `UPDATE device SET name=COALESCE($2, name), tags=COALESCE($3, tags), watched_packages=COALESCE($4, watched_packages), updated_at=now() WHERE id=$1`,
      [id, input.name ?? null, input.tags ?? null, input.watchedPackages ?? null],
    );
    if (input.groupIds) await setGroups(c, id, input.groupIds);
    await appendEvent(c, { actor: who(user), type: "device.updated", payload: { id, before: { name: d.name, tags: d.tags }, change: input }, audit: true });
    if (input.watchedPackages) {
      // Сняли приложение с наблюдения — его runbook больше не нужен.
      await c.query(
        `UPDATE runbook_run SET status='cancelled', finished_at=now() WHERE status='running' AND runbook='app_restart' AND device_id=$1
            AND NOT (split_part(key, ':', 3) = ANY($2))`,
        [id, input.watchedPackages],
      );
    }
    return { ok: true };
  });
}

export async function transitionDevice(pool: pg.Pool, id: string, target: ManualTarget, user: User): Promise<Result<{ state: DeviceState }>> {
  return tx(pool, async (c) => {
    const d = await lockDevice(c, id);
    if (!d) return { ok: false, code: 404, reason: "not found" };
    if (!isEnrolled(d.state) && target !== "retire") return { ok: false, code: 409, reason: `state is ${d.state}` };
    const r = manualTransition(d.state, target, user.role, d.adb_state === "device");
    if (!r.ok) return { ok: false, code: r.reason.includes("Owner") ? 403 : 409, reason: r.reason };
    const reason = { maintenance: "на обслуживании", in_service: "возвращён в работу", resolve: "инцидент решён", retire: "выведен из эксплуатации" }[target];
    await setState(c, d, r.state, reason, who(user), true);
    if (target === "resolve" || target === "retire") {
      const closed = await c.query(
        `UPDATE incident SET status='resolved', resolved_at=now(), resolved_by=$2, resolution=$3 WHERE device_id=$1 AND status='open' RETURNING id`,
        [id, who(user), reason],
      );
      for (const i of closed.rows) await appendEvent(c, { actor: who(user), type: "incident.resolved", payload: { id: i.id, device: id, resolution: reason }, audit: true });
    }
    // Обслуживание и вывод из эксплуатации: автоматика с этим телефоном больше ничего не делает.
    if (target === "maintenance" || target === "retire") {
      await c.query(`UPDATE runbook_run SET status='cancelled', finished_at=now() WHERE status='running' AND device_id=$1`, [id]);
    }
    return { ok: true, state: r.state };
  });
}

// ---------- группы ----------

export async function listGroups(db: pg.Pool) {
  const { rows } = await db.query(
    `SELECT g.id, g.name, g.created_at, count(m.device_id)::int AS devices
       FROM device_group g LEFT JOIN device_group_member m ON m.group_id = g.id
      GROUP BY g.id ORDER BY lower(g.name)`,
  );
  return rows;
}

export async function createGroup(pool: pg.Pool, name: string, user: User): Promise<Result<{ id: string }>> {
  return tx(pool, async (c) => {
    const id = randomUUID();
    await c.query(`INSERT INTO device_group(id, name) VALUES ($1,$2)`, [id, name]);
    await appendEvent(c, { actor: who(user), type: "group.created", payload: { id, name }, audit: true });
    return { ok: true, id };
  });
}

export async function renameGroup(pool: pg.Pool, id: string, name: string, user: User): Promise<Result> {
  return tx(pool, async (c) => {
    const r = await c.query(`UPDATE device_group SET name=$2 WHERE id=$1`, [id, name]);
    if (!r.rowCount) return { ok: false, code: 404, reason: "not found" };
    await appendEvent(c, { actor: who(user), type: "group.renamed", payload: { id, name }, audit: true });
    return { ok: true };
  });
}

/** Удаление — только Owner (роли, раздел H). Устройства остаются, теряют лишь членство в группе. */
export async function deleteGroup(pool: pg.Pool, id: string, user: User): Promise<Result> {
  if (user.role !== "owner") return { ok: false, code: 403, reason: "owner only" };
  return tx(pool, async (c) => {
    const r = await c.query(`DELETE FROM device_group WHERE id=$1 RETURNING name`, [id]);
    if (!r.rowCount) return { ok: false, code: 404, reason: "not found" };
    await appendEvent(c, { actor: who(user), type: "group.deleted", payload: { id, name: r.rows[0].name }, audit: true });
    return { ok: true };
  });
}

export async function listHosts(db: pg.Pool) {
  const { rows } = await db.query(
    `SELECT h.id, h.name, h.os, h.agent_version, h.last_seen, h.silent_since,
            count(d.id) FILTER (WHERE d.state <> 'retired')::int AS devices
       FROM host h LEFT JOIN device d ON d.host_id = h.id GROUP BY h.id ORDER BY h.name`,
  );
  return rows;
}
