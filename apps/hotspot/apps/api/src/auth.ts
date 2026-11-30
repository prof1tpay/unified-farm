import { randomUUID } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { authenticator } from "otplib";
import type pg from "pg";
import { decryptSecret, encryptSecret, newToken, sha256 } from "./crypto.js";
import { appendEvent } from "./events.js";

export type Role = "owner" | "operator";
export interface User { id: string; username: string; role: Role }

const SESSION_HOURS = 12;
const MAX_FAILS = 5;
const LOCK_MIN = 15;
const STEP = 30;

authenticator.options = { step: STEP, window: 1 };

export async function createUser(db: pg.Pool, masterKey: string, u: { username: string; password: string; role: Role }) {
  if (u.password.length < 12) throw new Error("password must be at least 12 characters");
  const secret = authenticator.generateSecret();
  const id = randomUUID();
  await db.query(
    `INSERT INTO app_user(id, username, role, password_hash, totp_secret_enc) VALUES ($1,$2,$3,$4,$5)`,
    [id, u.username, u.role, await hash(u.password), encryptSecret(secret, masterKey)],
  );
  await appendEvent(db, { actor: "system", type: "user.created", payload: { id, username: u.username, role: u.role }, audit: true });
  return { id, secret, otpauth: authenticator.keyuri(u.username, "Phone Farm OS", secret) };
}

/**
 * Проверка TOTP с защитой от повторного кода: принимаем только шаг новее последнего использованного.
 * Возвращает true и запоминает шаг.
 */
export async function checkTotp(db: pg.Pool | pg.PoolClient, masterKey: string, userId: string, code: string, now = Date.now()): Promise<boolean> {
  if (!/^\d{6}$/.test(code)) return false;
  const { rows } = await db.query(`SELECT totp_secret_enc, totp_last_step FROM app_user WHERE id=$1`, [userId]);
  const row = rows[0];
  if (!row) return false;
  const secret = decryptSecret(row.totp_secret_enc, masterKey);
  const cur = Math.floor(now / 1000 / STEP);
  for (const step of [cur - 1, cur, cur + 1]) {
    authenticator.options = { step: STEP, window: 0, epoch: step * STEP * 1000 };
    const ok = authenticator.check(code, secret);
    authenticator.options = { step: STEP, window: 1 };
    if (ok) {
      if (step <= Number(row.totp_last_step)) return false; // код уже использован
      const upd = await db.query(`UPDATE app_user SET totp_last_step=$2 WHERE id=$1 AND totp_last_step < $2`, [userId, step]);
      return upd.rowCount === 1;
    }
  }
  return false;
}

export type LoginResult = { ok: true; token: string; user: User } | { ok: false; reason: "invalid" | "locked" };

export async function login(db: pg.Pool, masterKey: string, username: string, password: string, totp: string, now = Date.now()): Promise<LoginResult> {
  const { rows } = await db.query(`SELECT id, username, role, password_hash, failed_logins, locked_until, disabled FROM app_user WHERE username=$1`, [username]);
  const u = rows[0];
  // Одинаковый ответ на «нет пользователя» и «неверный пароль».
  if (!u || u.disabled) {
    await hash(password); // выравниваем время ответа
    await appendEvent(db, { actor: "anonymous", type: "auth.login_failed", payload: { username }, audit: true });
    return { ok: false, reason: "invalid" };
  }
  if (u.locked_until && new Date(u.locked_until).getTime() > now) {
    await appendEvent(db, { actor: `user:${u.id}`, type: "auth.login_locked", audit: true });
    return { ok: false, reason: "locked" };
  }
  const passOk = await verify(u.password_hash, password);
  const totpOk = passOk && (await checkTotp(db, masterKey, u.id, totp, now));
  if (!passOk || !totpOk) {
    const fails = u.failed_logins + 1;
    await db.query(
      `UPDATE app_user SET failed_logins=$2::int, locked_until = CASE WHEN $2::int >= $3::int THEN to_timestamp($4::bigint/1000.0) + make_interval(mins => $5::int) ELSE locked_until END WHERE id=$1`,
      [u.id, fails, MAX_FAILS, now, LOCK_MIN],
    );
    await appendEvent(db, { actor: `user:${u.id}`, type: "auth.login_failed", payload: { fails }, audit: true });
    return { ok: false, reason: "invalid" };
  }
  await db.query(`UPDATE app_user SET failed_logins=0, locked_until=NULL WHERE id=$1`, [u.id]);
  const token = newToken();
  await db.query(`INSERT INTO session(token_hash, user_id, expires_at) VALUES ($1,$2, to_timestamp($3::bigint/1000.0) + make_interval(hours => $4::int))`, [sha256(token), u.id, now, SESSION_HOURS]);
  await appendEvent(db, { actor: `user:${u.id}`, type: "auth.login", audit: true });
  return { ok: true, token, user: { id: u.id, username: u.username, role: u.role } };
}

export async function userFromToken(db: pg.Pool, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const { rows } = await db.query(
    `SELECT u.id, u.username, u.role FROM session s JOIN app_user u ON u.id=s.user_id
      WHERE s.token_hash=$1 AND s.expires_at > now() AND NOT u.disabled`,
    [sha256(token)],
  );
  return rows[0] ?? null;
}

export async function logout(db: pg.Pool, token: string) {
  await db.query(`DELETE FROM session WHERE token_hash=$1`, [sha256(token)]);
}

/** Аварийная кнопка владельца: отозвать все сессии. */
export async function revokeAllSessions(db: pg.Pool, by: User) {
  await db.query(`DELETE FROM session`);
  await appendEvent(db, { actor: `user:${by.id}`, type: "auth.revoke_all", audit: true });
}
