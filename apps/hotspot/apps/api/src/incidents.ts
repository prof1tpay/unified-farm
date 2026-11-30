import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import { appendEvent } from "./events.js";

type Db = pg.Pool | pg.PoolClient;

export type Severity = "low" | "medium" | "high";

export interface OpenIncident {
  rule: string;
  severity: Severity;
  title: string;
  /** Пока инцидент с этим ключом открыт, повтор только увеличивает счётчик («дубли склеиваются»). */
  dedupKey: string;
  deviceId?: string | null;
  hostId?: string | null;
  dossier?: Record<string, unknown>;
}

/**
 * Открыть инцидент или посчитать повтор. Возвращает created=true только для нового —
 * досье (скриншот, logcat) собираем один раз, а не на каждый повтор.
 */
export async function openIncident(db: Db, i: OpenIncident): Promise<{ id: string; created: boolean }> {
  const { rows } = await db.query<{ id: string; created: boolean }>(
    `INSERT INTO incident(id, device_id, host_id, rule, severity, title, dedup_key, dossier)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (dedup_key) WHERE status = 'open'
       DO UPDATE SET occurrences = incident.occurrences + 1, last_seen = now()
     RETURNING id, (xmax = 0) AS created`,
    [randomUUID(), i.deviceId ?? null, i.hostId ?? null, i.rule, i.severity, i.title, i.dedupKey, JSON.stringify(i.dossier ?? {})],
  );
  const r = rows[0]!;
  if (r.created) {
    await appendEvent(db, {
      actor: "system", type: "incident.opened",
      payload: { id: r.id, rule: i.rule, severity: i.severity, title: i.title, device: i.deviceId ?? undefined, host: i.hostId ?? undefined },
    });
  }
  return r;
}

/** Закрыть открытые инциденты по ключу (проблема ушла сама или её решили). */
export async function resolveByKey(db: Db, dedupKey: string, by: string, resolution: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string; rule: string; device_id: string | null }>(
    `UPDATE incident SET status='resolved', resolved_at=now(), resolved_by=$2, resolution=$3
      WHERE dedup_key=$1 AND status='open' RETURNING id, rule, device_id`,
    [dedupKey, by, resolution],
  );
  for (const r of rows) {
    await appendEvent(db, { actor: by, type: "incident.resolved", payload: { id: r.id, rule: r.rule, device: r.device_id ?? undefined, resolution } });
  }
  return rows.map((r) => r.id);
}

export async function resolveById(db: Db, id: string, by: string, resolution: string, audit = true) {
  const { rows } = await db.query(
    `UPDATE incident SET status='resolved', resolved_at=now(), resolved_by=$2, resolution=$3 WHERE id=$1 AND status='open' RETURNING id, rule, device_id`,
    [id, by, resolution],
  );
  if (rows[0]) await appendEvent(db, { actor: by, type: "incident.resolved", payload: { id, rule: rows[0].rule, device: rows[0].device_id ?? undefined, resolution }, audit });
  return rows[0] as { id: string; rule: string; device_id: string | null } | undefined;
}

/** Дописать в досье (поверх существующих полей). */
export async function mergeDossier(db: Db, id: string, patch: Record<string, unknown>) {
  await db.query(`UPDATE incident SET dossier = dossier || $2::jsonb WHERE id=$1`, [id, JSON.stringify(patch)]);
}

export const INCIDENT_FILE = /^(screenshot|logcat)-[0-9a-f-]{36}\.(png|txt)$/;

/** Файл досье от агента: кладём рядом с инцидентом, ссылку — в dossier.files. */
export async function attachFile(db: pg.Pool, dataDir: string, incidentId: string, actionId: string, kind: "screenshot" | "logcat", data: Buffer) {
  const name = `${kind}-${actionId}.${kind === "screenshot" ? "png" : "txt"}`;
  const dir = path.join(dataDir, "incidents", incidentId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), data);
  const file = { name, kind, size: data.length, at: new Date().toISOString() };
  await db.query(
    `UPDATE incident SET dossier = jsonb_set(dossier, '{files}', coalesce(dossier->'files', '[]'::jsonb) || $2::jsonb)
                                   || CASE WHEN $3::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('logcatExcerpt', $3::text) END
      WHERE id=$1`,
    [incidentId, JSON.stringify([file]), kind === "logcat" ? data.toString("utf8").slice(-4000) : null],
  );
  await appendEvent(db, { actor: "agent", type: "incident.file_added", payload: { id: incidentId, kind, size: data.length } });
  return file;
}

export async function listIncidents(db: pg.Pool, status: "open" | "resolved" | "all", deviceId?: string) {
  const { rows } = await db.query(
    `SELECT i.id, i.device_id, d.name AS device_name, i.host_id, i.rule, i.severity, i.status, i.title, i.occurrences,
            i.first_seen, i.last_seen, i.resolved_at, i.resolved_by, i.resolution
       FROM incident i LEFT JOIN device d ON d.id = i.device_id
      WHERE ($1 = 'all' OR i.status = $1) AND ($2::text IS NULL OR i.device_id = $2)
      ORDER BY i.status = 'open' DESC, CASE i.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, i.last_seen DESC
      LIMIT 200`,
    [status, deviceId ?? null],
  );
  return rows;
}

export async function getIncident(db: pg.Pool, id: string) {
  const { rows } = await db.query(
    `SELECT i.*, d.name AS device_name FROM incident i LEFT JOIN device d ON d.id = i.device_id WHERE i.id=$1`, [id],
  );
  const inc = rows[0];
  if (!inc) return null;
  // Попытки runbook-ов, приведших к инциденту, — с итогом каждого действия.
  const runs = await db.query(
    `SELECT r.id, r.runbook, r.status, r.reason, r.attempts, r.started_at, r.finished_at FROM runbook_run r
      WHERE r.incident_id = $1 OR (r.device_id = $2 AND r.started_at BETWEEN $3::timestamptz - interval '1 hour' AND coalesce($4::timestamptz, now()))
      ORDER BY r.started_at`,
    [id, inc.device_id, inc.first_seen, inc.resolved_at],
  );
  const actionIds = runs.rows.flatMap((r) => (r.attempts as { actionId?: string }[]).map((a) => a.actionId).filter(Boolean));
  const actions = actionIds.length
    ? (await db.query(`SELECT id, type, status, decision, reason, result FROM action WHERE id = ANY($1)`, [actionIds])).rows
    : [];
  return { ...inc, runs: runs.rows, actions };
}

/** Ретенция: закрытые больше 30 дней назад — вместе с файлами досье. */
export async function incidentRetention(db: pg.Pool, dataDir: string) {
  const old = await db.query<{ id: string }>(`SELECT id FROM incident WHERE status='resolved' AND resolved_at < now() - interval '30 days'`);
  for (const r of old.rows) await rm(path.join(dataDir, "incidents", r.id), { recursive: true, force: true });
  return (await db.query(`SELECT incident_retention() AS n`)).rows[0].n as number;
}
