import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { User } from "./auth.js";
import { appendEvent } from "./events.js";
import { Vault } from "./vault.js";

/**
 * M5: аккаунты, SIM и хранилище секретов.
 * Значение секрета никогда не попадает в ответы списков, журнал, логи и (в M6) промпты Шефа:
 * его можно только записать или показать человеку по свежему TOTP — и каждый показ остаётся в аудите.
 */

export const PLATFORMS = ["tiktok", "instagram", "youtube", "facebook", "google", "telegram", "other"] as const;
export const ACCOUNT_STATUSES = ["active", "paused", "restricted", "banned", "retired"] as const;
export const SIM_STATUSES = ["active", "inactive", "blocked", "retired"] as const;
export const SECRET_KINDS = ["password", "totp_seed", "backup_codes", "pin", "puk", "api_key", "other"] as const;

const Uuid = z.string().uuid();
const DeviceRef = z.string().uuid().nullable();
const Notes = z.string().max(2000);

export const AccountInput = z.object({
  platform: z.enum(PLATFORMS),
  handle: z.string().trim().min(1).max(128),
  displayName: z.string().trim().max(128).default(""),
  deviceId: DeviceRef.default(null),
  simId: Uuid.nullable().default(null),
  status: z.enum(ACCOUNT_STATUSES).default("active"),
  notes: Notes.default(""),
});
export const AccountPatch = AccountInput.partial();

export const SimInput = z.object({
  msisdn: z.string().trim().regex(/^\+?[0-9]{6,15}$/, "номер: только цифры, можно с +").nullable().default(null),
  iccid: z.string().trim().regex(/^[0-9]{18,22}$/).nullable().default(null),
  operator: z.string().trim().max(64).default(""),
  deviceId: DeviceRef.default(null),
  slot: z.union([z.literal(1), z.literal(2)]).nullable().default(null),
  status: z.enum(SIM_STATUSES).default("active"),
  notes: Notes.default(""),
});
export const SimPatch = SimInput.partial();

export const SecretInput = z.object({
  ownerType: z.enum(["account", "sim", "system"]),
  ownerId: z.string().min(1).max(64),
  kind: z.enum(SECRET_KINDS),
  label: z.string().trim().max(64).default(""),
  value: z.string().min(1).max(4096),
});

export type Result<T = object> = ({ ok: true } & T) | { ok: false; code: 400 | 403 | 404 | 409 | 423; reason: string };

const who = (u: User) => `${u.role}:${u.id}`;
/** Логин и номер в журнал — только маской (Blueprint H: маскирование логинов и телефонов в логах). */
export const maskId = (s: string | null | undefined) => (!s ? null : s.length <= 3 ? "•••" : `${s[0]}•••${s.slice(-2)}`);

const isUnique = (e: unknown) => (e as { code?: string }).code === "23505";
const isFk = (e: unknown) => (e as { code?: string }).code === "23503";

// ---------- аккаунты ----------

const ACCOUNT_SELECT = `
  SELECT a.id, a.platform, a.handle, a.display_name, a.device_id, d.name AS device_name, a.sim_id, s.msisdn AS sim_msisdn,
         a.status, a.notes, a.created_at, a.updated_at,
         coalesce((SELECT json_agg(json_build_object('id', x.id, 'kind', x.kind, 'label', x.label, 'updatedAt', x.updated_at,
                                                     'lastRevealedAt', x.last_revealed_at, 'revealCount', x.reveal_count) ORDER BY x.kind, x.label)
                   FROM secret x WHERE x.owner_type = 'account' AND x.owner_id = a.id::text), '[]') AS secrets
    FROM account a LEFT JOIN device d ON d.id = a.device_id LEFT JOIN sim s ON s.id = a.sim_id`;

export async function listAccounts(db: pg.Pool, f: { deviceId?: string; platform?: string; status?: string; q?: string }) {
  const { rows } = await db.query(
    `${ACCOUNT_SELECT}
      WHERE ($1::text IS NULL OR a.device_id = $1) AND ($2::text IS NULL OR a.platform = $2) AND ($3::text IS NULL OR a.status = $3)
        AND ($4::text IS NULL OR a.handle ILIKE '%' || $4 || '%' OR a.display_name ILIKE '%' || $4 || '%')
      ORDER BY a.status = 'retired', a.platform, lower(a.handle) LIMIT 1000`,
    [f.deviceId ?? null, f.platform ?? null, f.status ?? null, f.q ?? null],
  );
  return rows;
}

export async function getAccount(db: pg.Pool, id: string) {
  return (await db.query(`${ACCOUNT_SELECT} WHERE a.id = $1`, [id])).rows[0] ?? null;
}

export async function createAccount(db: pg.Pool, input: z.infer<typeof AccountInput>, u: User): Promise<Result<{ id: string }>> {
  const id = randomUUID();
  try {
    await db.query(
      `INSERT INTO account(id, platform, handle, display_name, device_id, sim_id, status, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, input.platform, input.handle, input.displayName, input.deviceId, input.simId, input.status, input.notes, u.id],
    );
  } catch (e) {
    if (isUnique(e)) return { ok: false, code: 409, reason: "такой аккаунт на этой платформе уже есть" };
    if (isFk(e)) return { ok: false, code: 400, reason: "нет такого телефона или SIM" };
    throw e;
  }
  await appendEvent(db, { actor: who(u), type: "account.created", payload: { accountId: id, platform: input.platform, handle: maskId(input.handle), device: input.deviceId ?? undefined }, audit: true });
  return { ok: true, id };
}

export async function updateAccount(db: pg.Pool, id: string, p: z.infer<typeof AccountPatch>, u: User): Promise<Result> {
  try {
    const r = await db.query(
      `UPDATE account SET platform = COALESCE($2, platform), handle = COALESCE($3, handle), display_name = COALESCE($4, display_name),
              device_id = CASE WHEN $5 THEN $6 ELSE device_id END, sim_id = CASE WHEN $7 THEN $8::uuid ELSE sim_id END,
              status = COALESCE($9, status), notes = COALESCE($10, notes), updated_at = now()
        WHERE id = $1`,
      [id, p.platform ?? null, p.handle ?? null, p.displayName ?? null, p.deviceId !== undefined, p.deviceId ?? null,
       p.simId !== undefined, p.simId ?? null, p.status ?? null, p.notes ?? null],
    );
    if (!r.rowCount) return { ok: false, code: 404, reason: "not found" };
  } catch (e) {
    if (isUnique(e)) return { ok: false, code: 409, reason: "такой аккаунт на этой платформе уже есть" };
    if (isFk(e)) return { ok: false, code: 400, reason: "нет такого телефона или SIM" };
    throw e;
  }
  await appendEvent(db, {
    actor: who(u), type: "account.updated",
    payload: { accountId: id, fields: Object.keys(p), ...(p.status ? { status: p.status } : {}), ...(p.deviceId !== undefined ? { device: p.deviceId } : {}) },
    audit: true,
  });
  return { ok: true };
}

/** Удаление — только Owner (роли, раздел H). Вместе с аккаунтом удаляются его секреты. */
export async function deleteAccount(pool: pg.Pool, id: string, u: User): Promise<Result> {
  if (u.role !== "owner") return { ok: false, code: 403, reason: "удалять может только Owner — Operator может перевести в «выведен»" };
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await c.query(`DELETE FROM account WHERE id=$1 RETURNING platform, handle`, [id]);
    if (!r.rowCount) { await c.query("ROLLBACK"); return { ok: false, code: 404, reason: "not found" }; }
    const s = await c.query(`DELETE FROM secret WHERE owner_type='account' AND owner_id=$1`, [id]);
    await appendEvent(c, { actor: who(u), type: "account.deleted", payload: { accountId: id, platform: r.rows[0].platform, handle: maskId(r.rows[0].handle), secretsDeleted: s.rowCount }, audit: true });
    await c.query("COMMIT");
    return { ok: true };
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

// ---------- SIM ----------

const SIM_SELECT = `
  SELECT s.id, s.msisdn, s.iccid, s.operator, s.device_id, d.name AS device_name, s.slot, s.status, s.notes, s.created_at, s.updated_at,
         (SELECT count(*)::int FROM account a WHERE a.sim_id = s.id) AS accounts,
         coalesce((SELECT json_agg(json_build_object('id', x.id, 'kind', x.kind, 'label', x.label, 'updatedAt', x.updated_at,
                                                     'lastRevealedAt', x.last_revealed_at, 'revealCount', x.reveal_count) ORDER BY x.kind)
                   FROM secret x WHERE x.owner_type = 'sim' AND x.owner_id = s.id::text), '[]') AS secrets
    FROM sim s LEFT JOIN device d ON d.id = s.device_id`;

export async function listSims(db: pg.Pool, f: { deviceId?: string }) {
  return (await db.query(`${SIM_SELECT} WHERE ($1::text IS NULL OR s.device_id = $1) ORDER BY s.status = 'retired', s.operator, s.msisdn`, [f.deviceId ?? null])).rows;
}

export async function createSim(db: pg.Pool, input: z.infer<typeof SimInput>, u: User): Promise<Result<{ id: string }>> {
  const id = randomUUID();
  try {
    await db.query(
      `INSERT INTO sim(id, msisdn, iccid, operator, device_id, slot, status, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, input.msisdn, input.iccid, input.operator, input.deviceId, input.slot, input.status, input.notes, u.id],
    );
  } catch (e) {
    if (isUnique(e)) return { ok: false, code: 409, reason: "SIM с таким номером или ICCID уже есть" };
    if (isFk(e)) return { ok: false, code: 400, reason: "нет такого телефона" };
    throw e;
  }
  await appendEvent(db, { actor: who(u), type: "sim.created", payload: { simId: id, msisdn: maskId(input.msisdn), device: input.deviceId ?? undefined }, audit: true });
  return { ok: true, id };
}

export async function updateSim(db: pg.Pool, id: string, p: z.infer<typeof SimPatch>, u: User): Promise<Result> {
  try {
    const r = await db.query(
      `UPDATE sim SET msisdn = CASE WHEN $2 THEN $3 ELSE msisdn END, iccid = CASE WHEN $4 THEN $5 ELSE iccid END,
              operator = COALESCE($6, operator), device_id = CASE WHEN $7 THEN $8 ELSE device_id END,
              slot = CASE WHEN $9 THEN $10::smallint ELSE slot END, status = COALESCE($11, status), notes = COALESCE($12, notes), updated_at = now()
        WHERE id = $1`,
      [id, p.msisdn !== undefined, p.msisdn ?? null, p.iccid !== undefined, p.iccid ?? null, p.operator ?? null,
       p.deviceId !== undefined, p.deviceId ?? null, p.slot !== undefined, p.slot ?? null, p.status ?? null, p.notes ?? null],
    );
    if (!r.rowCount) return { ok: false, code: 404, reason: "not found" };
  } catch (e) {
    if (isUnique(e)) return { ok: false, code: 409, reason: "SIM с таким номером или ICCID уже есть" };
    if (isFk(e)) return { ok: false, code: 400, reason: "нет такого телефона" };
    throw e;
  }
  await appendEvent(db, { actor: who(u), type: "sim.updated", payload: { simId: id, fields: Object.keys(p) }, audit: true });
  return { ok: true };
}

export async function deleteSim(pool: pg.Pool, id: string, u: User): Promise<Result> {
  if (u.role !== "owner") return { ok: false, code: 403, reason: "удалять может только Owner — Operator может перевести в «выведена»" };
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`UPDATE account SET sim_id = NULL WHERE sim_id = $1`, [id]);
    const r = await c.query(`DELETE FROM sim WHERE id=$1 RETURNING msisdn`, [id]);
    if (!r.rowCount) { await c.query("ROLLBACK"); return { ok: false, code: 404, reason: "not found" }; }
    await c.query(`DELETE FROM secret WHERE owner_type='sim' AND owner_id=$1`, [id]);
    await appendEvent(c, { actor: who(u), type: "sim.deleted", payload: { simId: id, msisdn: maskId(r.rows[0].msisdn) }, audit: true });
    await c.query("COMMIT");
    return { ok: true };
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

// ---------- секреты ----------

async function ownerExists(db: pg.Pool, ownerType: string, ownerId: string) {
  if (ownerType === "system") return /^[a-z0-9_.:-]{2,64}$/.test(ownerId);
  if (!Uuid.safeParse(ownerId).success) return false;
  const table = ownerType === "account" ? "account" : "sim";
  return ((await db.query(`SELECT 1 FROM ${table} WHERE id=$1`, [ownerId])).rowCount ?? 0) > 0;
}

/** Записать (или заменить) секрет. Значение уходит в шифр сразу; ответ — только id. */
export async function putSecret(db: pg.Pool, vault: Vault, input: z.infer<typeof SecretInput>, u: User): Promise<Result<{ id: string; replaced: boolean }>> {
  if ((input.ownerType === "system" || input.kind === "api_key") && u.role !== "owner") {
    return { ok: false, code: 403, reason: "ключи API и системные секреты — только Owner" };
  }
  if (!(await ownerExists(db, input.ownerType, input.ownerId))) return { ok: false, code: 404, reason: "владелец секрета не найден" };
  const existing = await db.query(`SELECT id FROM secret WHERE owner_type=$1 AND owner_id=$2 AND kind=$3 AND label=$4`, [input.ownerType, input.ownerId, input.kind, input.label]);
  const id: string = existing.rows[0]?.id ?? randomUUID();
  const { ciphertext, nonce } = vault.seal(input.value, Vault.aad({ id, ownerType: input.ownerType, ownerId: input.ownerId, kind: input.kind }));
  await db.query(
    `INSERT INTO secret(id, owner_type, owner_id, kind, label, ciphertext, nonce, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (id) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, nonce = EXCLUDED.nonce, updated_at = now()`,
    [id, input.ownerType, input.ownerId, input.kind, input.label, ciphertext, nonce, u.id],
  );
  const replaced = existing.rowCount === 1;
  await appendEvent(db, {
    actor: who(u), type: replaced ? "secret.replaced" : "secret.created",
    payload: { secretId: id, ownerType: input.ownerType, ownerId: input.ownerId, kind: input.kind, label: input.label }, audit: true,
  });
  return { ok: true, id, replaced };
}

export async function listSystemSecrets(db: pg.Pool) {
  const { rows } = await db.query(
    `SELECT id, owner_id, kind, label, updated_at, last_revealed_at, reveal_count FROM secret WHERE owner_type='system' ORDER BY owner_id, kind, label`,
  );
  return rows;
}

const REVEAL_FAILS = 5;
const REVEAL_LOCK_MIN = 15;

/**
 * Показать значение человеку. Нужен свежий TOTP (тот же код дважды не принимается — см. checkTotp);
 * 5 неверных кодов за 15 мин — показ блокируется. Каждый показ и каждый отказ — в аудите.
 */
export async function revealSecret(
  db: pg.Pool, vault: Vault, id: string, u: User, totpOk: (code: string) => Promise<boolean>, totp: string | undefined,
): Promise<Result<{ value: string; kind: string }>> {
  const { rows } = await db.query(`SELECT id, owner_type, owner_id, kind, label, ciphertext, nonce FROM secret WHERE id=$1`, [id]);
  const s = rows[0];
  if (!s) return { ok: false, code: 404, reason: "not found" };
  if ((s.owner_type === "system" || s.kind === "api_key") && u.role !== "owner") return { ok: false, code: 403, reason: "только Owner" };
  const meta = { secretId: id, ownerType: s.owner_type, ownerId: s.owner_id, kind: s.kind, label: s.label };
  const fails = await db.query(
    `SELECT count(*)::int AS n FROM event WHERE type='secret.reveal_denied' AND actor=$1 AND ts > now() - make_interval(mins => $2)`,
    [who(u), REVEAL_LOCK_MIN],
  );
  if (fails.rows[0].n >= REVEAL_FAILS) return { ok: false, code: 423, reason: `слишком много неверных кодов — показ заблокирован на ${REVEAL_LOCK_MIN} мин` };
  if (!totp || !(await totpOk(totp))) {
    await appendEvent(db, { actor: who(u), type: "secret.reveal_denied", payload: { ...meta, why: totp ? "bad or reused code" : "no code" }, audit: true });
    return { ok: false, code: 403, reason: totp ? "код неверный или уже использован — дождитесь следующего" : "нужен код TOTP" };
  }
  const value = vault.open(s.ciphertext, s.nonce, Vault.aad({ id, ownerType: s.owner_type, ownerId: s.owner_id, kind: s.kind }));
  await db.query(`UPDATE secret SET last_revealed_at = now(), reveal_count = reveal_count + 1 WHERE id=$1`, [id]);
  await appendEvent(db, { actor: who(u), type: "secret.revealed", payload: meta, audit: true });
  return { ok: true, value, kind: s.kind };
}

export async function deleteSecret(db: pg.Pool, id: string, u: User): Promise<Result> {
  if (u.role !== "owner") return { ok: false, code: 403, reason: "удалять может только Owner" };
  const r = await db.query(`DELETE FROM secret WHERE id=$1 RETURNING owner_type, owner_id, kind, label`, [id]);
  if (!r.rowCount) return { ok: false, code: 404, reason: "not found" };
  const s = r.rows[0];
  await appendEvent(db, { actor: who(u), type: "secret.deleted", payload: { secretId: id, ownerType: s.owner_type, ownerId: s.owner_id, kind: s.kind, label: s.label }, audit: true });
  return { ok: true };
}
