import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { authenticator } from "otplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateGateKeys } from "@pfo/shared";
import { buildApp } from "../src/app.js";
import { createUser } from "../src/auth.js";
import { Backups } from "../src/backup.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";
import { Vault } from "../src/vault.js";

/** Регрессии глобальной проверки проекта (после M8). */
const url = process.env.TEST_DATABASE_URL;
const masterKey = randomBytes(32).toString("base64");

function codeAt(secret: string, stepOffset: number) {
  const t = (Math.floor(Date.now() / 30000) + stepOffset) * 30000;
  authenticator.options = { step: 30, window: 0, epoch: t };
  const c = authenticator.generate(secret);
  authenticator.options = { step: 30, window: 1 };
  return c;
}

describe.skipIf(!url)("global review regressions", { timeout: 30_000 }, () => {
  let db: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let own: Record<string, string>;
  let op: Record<string, string>;
  const http = (method: string, u: string, payload: object | undefined, cookies: Record<string, string>) =>
    app.inject({ method: method as "GET", url: u, payload, cookies }).then((r) => ({ status: r.statusCode, body: r.json(), headers: r.headers }));

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: url });
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, MIGRATIONS_DIR);
    const o = await createUser(db, masterKey, { username: "owner", password: "correct horse battery", role: "owner" });
    const p = await createUser(db, masterKey, { username: "colleague", password: "another long pass", role: "operator" });
    app = buildApp({ db, agentToken: "h".repeat(40), masterKey, gatePrivateKey: generateGateKeys().privateKey, vault: await Vault.create(await Vault.generateKey()) });
    const login = async (username: string, password: string, secret: string) => {
      const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password, totp: codeAt(secret, -1) } });
      return { pfo_session: r.cookies.find((c) => c.name === "pfo_session")!.value };
    };
    own = await login("owner", "correct horse battery", o.secret);
    op = await login("colleague", "another long pass", p.secret);
  });
  afterAll(async () => { await app?.close(); await db?.end(); });

  it("Operator cannot delete the owner's note for the Chief; the author and the owner can; deletion is audited", async () => {
    const ownerNote = (await http("POST", "/v1/chief/notes", { text: "это нормально" }, own)).body.id;
    const opNote = (await http("POST", "/v1/chief/notes", { text: "мой тест" }, op)).body.id;
    expect((await http("POST", `/v1/chief/notes/${ownerNote}/delete`, {}, op)).status).toBe(403);
    expect((await http("POST", `/v1/chief/notes/${opNote}/delete`, {}, op)).status).toBe(200);
    expect((await http("POST", `/v1/chief/notes/${ownerNote}/delete`, {}, own)).status).toBe(200);
    expect((await http("POST", `/v1/chief/notes/${ownerNote}/delete`, {}, own)).status).toBe(404);
    const ev = (await db.query(`SELECT count(*)::int n FROM event WHERE type='chief.note_deleted' AND is_audit`)).rows[0].n;
    expect(ev).toBe(2);
  });

  it("API responses carry nosniff and no-framing headers", async () => {
    const r = await http("GET", "/v1/me", undefined, own);
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("a planted backup manifest cannot make the pruner delete a file outside the backup folder", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "pfo-rv-"));
    const victim = path.join(root, "victim.txt");
    writeFileSync(victim, "keep me");
    const daily = path.join(root, "bk", "daily");
    mkdirSync(daily, { recursive: true });
    writeFileSync(path.join(daily, "pfo-20000101-000000.dump.json"), JSON.stringify({ file: "../../victim.txt", createdAt: "2000-01-01T00:00:00Z", size: 1, sha256: "x", counts: {}, migration: null }));
    const b = new Backups({ db, databaseUrl: url!, dir: path.join(root, "bk"), pgBin: process.env.PG_BIN, log: { info() {}, error() {} } });
    expect(await b.manifests(daily, ".dump")).toEqual([]);
    await db.query(`INSERT INTO setting(key, value) VALUES ('backup', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [JSON.stringify({ keepDaily: 1 })]);
    await b.daily("manual");
    expect(existsSync(victim)).toBe(true);
  });
});
