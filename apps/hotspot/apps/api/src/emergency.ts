import type { Action, Actor } from "@pfo/shared";
import type pg from "pg";
import type { User } from "./auth.js";
import { appendEvent } from "./events.js";

/**
 * Аварийная остановка по пунктам (Requirements Lock: AI / автоматизация / скрипты / трансляции / всё).
 * Включить может любой человек — это кнопка «стоп», она должна быть под рукой. Снять — только Owner.
 * Включение сразу: Gate отклоняет, очередь снимается, трансляции и агент получают сигнал (≤ 2 с).
 */
export const SWITCHES = ["all", "automation", "ai", "scripts", "streams"] as const;
export type Switch = (typeof SWITCHES)[number];

export const SWITCH_LABEL: Record<Switch, string> = {
  all: "всё", automation: "автоматизация (runbook-и)", ai: "AI (Шеф)", scripts: "скрипты", streams: "трансляции экранов",
};

export async function activeSwitches(db: pg.Pool | pg.PoolClient): Promise<Set<Switch>> {
  const { rows } = await db.query<{ name: Switch }>(`SELECT name FROM kill_switch WHERE active`);
  return new Set(rows.map((r) => r.name));
}

/** Почему Gate должен отклонить действие из-за аварийной остановки (или null). */
export function blockedBy(active: Set<Switch>, action: Action, actor: Actor): string | null {
  if (active.has("all")) return "аварийная остановка: всё";
  if (actor.kind === "runbook" && active.has("automation")) return "аварийная остановка: автоматизация";
  if (actor.kind === "chief" && active.has("ai")) return "аварийная остановка: AI";
  if ((actor.kind === "script" || action.type === "run_script") && active.has("scripts")) return "аварийная остановка: скрипты";
  return null;
}

export async function listSwitches(db: pg.Pool) {
  const { rows } = await db.query(`SELECT name, active, changed_by, changed_at, reason FROM kill_switch ORDER BY array_position($1::text[], name)`, [SWITCHES]);
  return rows.map((r) => ({ ...r, label: SWITCH_LABEL[r.name as Switch] }));
}

export type SetResult = { ok: true; changed: boolean } | { ok: false; code: 403; reason: string };

export async function setSwitch(pool: pg.Pool, name: Switch, active: boolean, user: User, reason: string): Promise<SetResult> {
  if (!active && user.role !== "owner") return { ok: false, code: 403, reason: "снять аварийную остановку может только Owner" };
  const actor = `${user.role}:${user.id}`;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await c.query(
      `UPDATE kill_switch SET active=$2, changed_by=$3, changed_at=now(), reason=$4 WHERE name=$1 AND active <> $2`,
      [name, active, actor, reason.slice(0, 300)],
    );
    if (!r.rowCount) { await c.query("ROLLBACK"); return { ok: true, changed: false }; }
    if (active) {
      // Снять то, что ещё не ушло на телефон. Уже отправленное отзывает агент (для «всё»).
      const filter = {
        all: `TRUE`,
        automation: `actor LIKE 'runbook:%'`,
        ai: `actor LIKE 'chief:%'`,
        scripts: `(actor LIKE 'script:%' OR type = 'run_script')`,
        streams: `FALSE`,
      }[name];
      const cancelled = await c.query(
        `UPDATE action SET status='failed', updated_at=now(), result=jsonb_build_object('detail', 'аварийная остановка')
          WHERE status IN ('queued','awaiting_approval') AND ${filter} RETURNING id`,
      );
      if (name === "all" || name === "automation") {
        await c.query(`UPDATE runbook_run SET status='cancelled', finished_at=now() WHERE status='running'`);
      }
      await appendEvent(c, { actor, type: "emergency.activated", payload: { name, label: SWITCH_LABEL[name], reason, cancelledActions: cancelled.rowCount }, audit: true });
    } else {
      await appendEvent(c, { actor, type: "emergency.released", payload: { name, label: SWITCH_LABEL[name], reason }, audit: true });
    }
    await c.query("COMMIT");
    return { ok: true, changed: true };
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
