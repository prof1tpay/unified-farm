import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { ActionSchema, canApprove, evaluate, signAction, targetsOf, type Action, type Actor, type SignedAction } from "@pfo/shared";
import type pg from "pg";
import { activeSwitches, blockedBy } from "./emergency.js";
import { appendEvent } from "./events.js";

export interface SubmitResult { id: string; decision: "allow" | "needs_approval" | "deny"; reason: string; status: string }

const actorStr = (a: Actor) => `${a.kind}:${a.id}`;

/** «В очереди появилось действие» — хаб агентов сразу толкает его по WS (без ожидания опроса). */
export const gateEvents = new EventEmitter();

/** Когда API получил запрос действия (performance.now) — для замера задержки «запрос → исполнено на телефоне». */
export const actionStartedAt = new Map<string, number>();

/** Ввод старше этого не отправляем: устаревший тап хуже потерянного. */
export const INPUT_TTL_SEC = 15;

const PRESENT_STATES = ["online", "degraded", "maintenance", "incident"];
const ENROLLED = [...PRESENT_STATES, "offline"];

/** Набранный текст может быть паролем: в журнал — только длина (критерий Vault: секрета нет в БД и логах). */
export function redactForLog(action: Action): Action {
  if (action.type === "input" && action.input.kind === "text") {
    return { ...action, input: { kind: "text", text: `[скрыто, ${action.input.text.length} симв.]` } };
  }
  return action;
}

const REDACT_TEXT_SQL = `UPDATE action SET params = jsonb_set(params, '{input,text}', to_jsonb('[скрыто, ' || length(params->'input'->>'text') || ' симв.]'))
  WHERE id = ANY($1) AND type='input' AND params->'input'->>'kind' = 'text' AND status IN ('done','failed','rejected','denied')`;

/** Проверки, которых нет в чистой политике: устройство существует и в реестре, APK загружен. */
async function precheck(c: pg.PoolClient, action: Action, actor: Actor, devices: string[]): Promise<string | null> {
  const stop = blockedBy(await activeSwitches(c), action, actor);
  if (stop) return stop;
  const { rows } = await c.query<{ id: string; state: string; adb_state: string | null }>(
    `SELECT id, state, adb_state FROM device WHERE id = ANY($1)`, [devices],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of devices) {
    const d = byId.get(id);
    if (!d) return `unknown device ${id}`;
    if (d.state === "retired") return `device ${id} is retired`;
    if (!ENROLLED.includes(d.state)) return `device ${id} is not enrolled (${d.state})`;
    if (action.type === "input" && (d.adb_state !== "device" || !PRESENT_STATES.includes(d.state))) return `device ${id} is not connected`;
  }
  if (action.type === "install_apk" || action.type === "update_apk") {
    const apk = await c.query(`SELECT 1 FROM apk WHERE sha256=$1`, [action.apkSha256]);
    if (!apk.rowCount) return "APK is not uploaded";
  }
  return null;
}

/**
 * Единственный путь действия к устройству. Решение и запись — в одной транзакции под advisory lock
 * по каждому устройству, чтобы два параллельных запроса не обошли лимит частоты.
 */
export async function submitAction(db: pg.Pool, raw: unknown, actor: Actor, receivedAt = performance.now()): Promise<SubmitResult> {
  const parsed = ActionSchema.safeParse(raw);
  if (!parsed.success) {
    await appendEvent(db, { actor: actorStr(actor), type: "gate.invalid", payload: { error: parsed.error.issues.slice(0, 3).map((i) => i.message) }, audit: true });
    return { id: "", decision: "deny", reason: "invalid action", status: "denied" };
  }
  const action: Action = parsed.data;
  const devices = [...new Set(targetsOf(action))].sort();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    for (const d of devices) await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [d]);
    const { rows } = await client.query<{ type: Action["type"]; device_id: string; at: Date }>(
      `SELECT a.type, d AS device_id, a.created_at AS at FROM action a, unnest(a.device_ids) d
        WHERE a.created_at > now() - interval '1 hour' AND a.type=$1 AND d = ANY($2)
          AND a.status NOT IN ('denied','rejected')`,
      [action.type, devices],
    );
    const history = rows.map((r) => ({ type: r.type, deviceId: r.device_id, at: r.at.getTime() }));
    const pre = await precheck(client, action, actor, devices);
    const d = pre ? ({ decision: "deny", reason: pre } as const) : evaluate(action, actor, history, Date.now());
    const status = d.decision === "allow" ? "queued" : d.decision === "needs_approval" ? "awaiting_approval" : "denied";
    const id = randomUUID();
    await client.query(
      `INSERT INTO action(id, type, device_id, device_ids, params, actor, decision, reason, status, requires_totp)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, action.type, devices.length === 1 ? devices[0] : null, devices, JSON.stringify(action), actorStr(actor),
       d.decision, d.reason, status, d.decision === "needs_approval" && d.requiresTotp],
    );
    await appendEvent(client, { actor: actorStr(actor), type: `gate.${d.decision}`, payload: { id, action: redactForLog(action), reason: d.reason }, audit: true });
    if (status === "denied") await client.query(REDACT_TEXT_SQL, [[id]]);
    await client.query("COMMIT");
    if (status === "queued") {
      actionStartedAt.set(id, receivedAt);
      gateEvents.emit("queued");
    }
    // Отказ — повод для правил (M4): третья перезагрузка за час → инцидент.
    if (d.decision === "deny") gateEvents.emit("denied", { id, action, actor, reason: d.reason });
    return { id, decision: d.decision, reason: d.reason, status };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export type ApproveResult = { ok: true; status: string } | { ok: false; code: 400 | 403 | 404 | 409; reason: string };

/** Решение человека по действию. totpOk проверяется снаружи (в роуте), здесь только факт. */
export async function decideAction(
  db: pg.Pool, id: string, approver: Actor & { userId: string }, decision: "approved" | "rejected", totpOk: boolean,
): Promise<ApproveResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT params, status, requires_totp, actor FROM action WHERE id=$1 FOR UPDATE`, [id]);
    const row = rows[0];
    if (!row) { await client.query("ROLLBACK"); return { ok: false, code: 404, reason: "not found" }; }
    if (row.status !== "awaiting_approval") { await client.query("ROLLBACK"); return { ok: false, code: 409, reason: `status is ${row.status}` }; }
    const action = ActionSchema.parse(row.params);
    if (decision === "approved") {
      if (!canApprove(action, approver)) { await client.query("ROLLBACK"); return { ok: false, code: 403, reason: "not allowed to approve" }; }
      if (row.requires_totp && !totpOk) { await client.query("ROLLBACK"); return { ok: false, code: 403, reason: "totp required" }; }
    }
    const status = decision === "approved" ? "queued" : "rejected";
    await client.query(`UPDATE action SET status=$2, updated_at=now() WHERE id=$1`, [id, status]);
    await client.query(`INSERT INTO approval(action_id, decided_by, decision) VALUES ($1,$2,$3)`, [id, approver.userId, decision]);
    await appendEvent(client, { actor: actorStr(approver), type: `gate.${decision}`, payload: { id }, audit: true });
    await client.query("COMMIT");
    if (status === "queued") gateEvents.emit("queued");
    return { ok: true, status };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export type Dispatched = SignedAction & { serial: string };

/**
 * Выдача агенту. Конверт подписывается в момент выдачи (TTL 60 с), поэтому долго лежавшее в очереди действие
 * всё равно приходит свежим, а перехваченный конверт быстро протухает. hostId — только действия устройств этого хоста.
 * Ввод старше INPUT_TTL_SEC не выдаётся вовсе (его закроет expireActions).
 */
export async function dispatchQueued(db: pg.Pool, gatePrivateKey: string, hostId?: string, limit = 50): Promise<Dispatched[]> {
  const { rows } = await db.query(
    `WITH picked AS (
       SELECT a.id, d.serial FROM action a JOIN device d ON d.id = a.device_ids[1]
        WHERE a.status = 'queued' AND ($2::text IS NULL OR d.host_id = $2)
          AND NOT (a.type = 'input' AND a.created_at < now() - make_interval(secs => $3))
        ORDER BY a.created_at LIMIT $1 FOR UPDATE OF a SKIP LOCKED)
     UPDATE action a SET status='sent', updated_at=now() FROM picked WHERE a.id = picked.id
     RETURNING a.id, a.params, a.created_at, picked.serial`,
    [limit, hostId ?? null, INPUT_TTL_SEC],
  );
  rows.sort((x, y) => x.created_at - y.created_at);
  return rows.map((r) => ({ ...signAction(ActionSchema.parse(r.params), gatePrivateKey, Date.now(), r.id), serial: r.serial }));
}

/** Закрыть то, что уже не исполнится: устаревший ввод, долго лежащее в очереди, отправленное без ответа агента. */
export async function expireActions(db: pg.Pool): Promise<number> {
  const { rows } = await db.query(
    `UPDATE action SET status='failed', updated_at=now(),
            result = jsonb_build_object('detail', CASE WHEN status='sent' THEN 'нет ответа агента' ELSE 'устарело: не отправлено вовремя' END)
      WHERE (status='queued' AND type='input' AND created_at < now() - make_interval(secs => $1))
         OR (status='queued' AND created_at < now() - interval '1 hour')
         OR (status='sent' AND updated_at < now() - interval '2 minutes')
      RETURNING id, type`,
    [INPUT_TTL_SEC],
  );
  if (rows.length) await db.query(REDACT_TEXT_SQL, [rows.map((r) => r.id)]);
  for (const r of rows) {
    actionStartedAt.delete(r.id);
    await appendEvent(db, { actor: "system", type: "action.expired", payload: { id: r.id, type: r.type }, audit: true });
  }
  // Подстраховка от утечки: замеры старше 5 минут не нужны.
  const cutoff = performance.now() - 300_000;
  for (const [id, t] of actionStartedAt) if (t < cutoff) actionStartedAt.delete(id);
  return rows.length;
}

export async function recordResult(
  db: pg.Pool, id: string, hostId: string, ok: boolean, detail: string, timing?: { via: string; agentMs: number },
): Promise<{ recorded: boolean; serverMs?: number }> {
  const started = actionStartedAt.get(id);
  actionStartedAt.delete(id);
  const serverMs = started === undefined ? undefined : Math.round((performance.now() - started) * 10) / 10;
  const res = await db.query(
    `UPDATE action SET status=$2, result=$3, updated_at=now() WHERE id=$1 AND status='sent'`,
    [id, ok ? "done" : "failed", JSON.stringify({ detail: detail.slice(0, 2000), timing, serverMs })],
  );
  if (res.rowCount) await appendEvent(db, { actor: `agent:${hostId}`, type: ok ? "action.done" : "action.failed", payload: { id, detail: detail.slice(0, 500) }, audit: true });
  if (res.rowCount) await db.query(REDACT_TEXT_SQL, [[id]]);
  return { recorded: res.rowCount === 1, serverMs };
}
