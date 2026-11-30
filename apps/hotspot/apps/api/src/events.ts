import type pg from "pg";

export async function appendEvent(
  db: pg.Pool | pg.PoolClient,
  e: { actor: string; type: string; payload?: unknown; audit?: boolean },
): Promise<void> {
  await db.query(`INSERT INTO event(actor, type, payload, is_audit) VALUES ($1,$2,$3,$4)`, [
    e.actor, e.type, JSON.stringify(e.payload ?? {}), e.audit ?? false,
  ]);
}

/** Человекочитаемый автор события: owner:<uuid> / user:<uuid> → имя пользователя, остальное как есть. */
export const ACTOR_JOIN_SQL = `LEFT JOIN app_user u ON e.actor IN (u.role || ':' || u.id::text, 'user:' || u.id::text)`;
export const ACTOR_NAME_SQL = `coalesce(u.username, e.actor)`;
