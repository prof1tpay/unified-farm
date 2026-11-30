import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { authenticator } from "otplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateGateKeys } from "@pfo/shared";
import { buildApp } from "../src/app.js";
import { createUser } from "../src/auth.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";
import { Vault } from "../src/vault.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;
const masterKey = randomBytes(32).toString("base64");
const DEV = "bbbbbbbb-0000-4000-8000-000000000001";
const MARKER = `Pa55-${randomBytes(6).toString("hex")}-секрет`;

/** Код TOTP на заданный 30-секундный шаг: каждый показ секрета требует нового, ещё не использованного кода. */
function codeAt(secret: string, stepOffset: number) {
  const t = (Math.floor(Date.now() / 30000) + stepOffset) * 30000;
  authenticator.options = { step: 30, window: 0, epoch: t };
  const c = authenticator.generate(secret);
  authenticator.options = { step: 30, window: 1 };
  return c;
}

describe.skipIf(!url)("M5: accounts, SIM, vault", () => {
  let db: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let op: Record<string, string>;
  let own: Record<string, string>;
  let opSecret = "";
  let ownSecret = "";
  let accountId = "";
  let simId = "";
  let secretId = "";
  const logs: string[] = [];

  const http = (method: string, u: string, payload?: object, cookies = op) =>
    app.inject({ method: method as "GET", url: u, payload, cookies }).then((r) => ({ status: r.statusCode, body: r.json(), headers: r.headers }));

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: url });
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, MIGRATIONS_DIR);
    const o = await createUser(db, masterKey, { username: "owner", password: "correct horse battery", role: "owner" });
    const p = await createUser(db, masterKey, { username: "colleague", password: "another long pass", role: "operator" });
    opSecret = p.secret;
    ownSecret = o.secret;
    await db.query(`INSERT INTO host(id, name, os, agent_version) VALUES ('mac1','Mac','darwin','t')`);
    await db.query(`INSERT INTO device(id, serial, host_id, name, state, adb_state) VALUES ($1,'S1','mac1','Pixel 1','online','device')`, [DEV]);
    const stream = new PassThrough();
    stream.on("data", (d) => logs.push(d.toString()));
    app = buildApp({ db, agentToken: "e".repeat(40), masterKey, gatePrivateKey: generateGateKeys().privateKey, vault: await Vault.create(await Vault.generateKey()), logStream: stream });
    const login = async (username: string, password: string, secret: string) => {
      const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password, totp: codeAt(secret, -1) } });
      return { pfo_session: r.cookies.find((c) => c.name === "pfo_session")!.value };
    };
    op = await login("colleague", "another long pass", p.secret);
    own = await login("owner", "correct horse battery", o.secret);
  });
  afterAll(async () => { await app?.close(); await db?.end(); });

  it("SIM and account are entities linked to a phone; handles are unique per platform", async () => {
    const sim = await http("POST", "/v1/sims", { msisdn: "+79123456789", operator: "МТС", deviceId: DEV, slot: 1 });
    expect(sim.status).toBe(200);
    simId = sim.body.id;
    expect((await http("POST", "/v1/sims", { msisdn: "+79123456789" })).status).toBe(409);
    expect((await http("POST", "/v1/sims", { msisdn: "call me" })).status).toBe(400);

    const acc = await http("POST", "/v1/accounts", { platform: "tiktok", handle: "farm_acc_01", deviceId: DEV, simId });
    expect(acc.status).toBe(200);
    accountId = acc.body.id;
    expect((await http("POST", "/v1/accounts", { platform: "tiktok", handle: "FARM_ACC_01" })).status).toBe(409);
    expect((await http("POST", "/v1/accounts", { platform: "tiktok", handle: "x", deviceId: "cccccccc-0000-4000-8000-000000000009" })).status).toBe(400);
    expect((await http("POST", "/v1/accounts", { platform: "myspace", handle: "x" })).status).toBe(400);

    const list = (await http("GET", `/v1/accounts?device=${DEV}`)).body.accounts;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ handle: "farm_acc_01", device_name: "Pixel 1", sim_msisdn: "+79123456789", status: "active", secrets: [] });
    expect((await http("POST", `/v1/accounts/${accountId}`, { status: "restricted", notes: "лимит публикаций" })).status).toBe(200);
    expect((await http("GET", `/v1/accounts/${accountId}`)).body.account.status).toBe("restricted");

    // в журнале логин и номер — только маской
    const ev = await db.query(`SELECT payload::text AS p FROM event WHERE type IN ('account.created','sim.created')`);
    expect(ev.rows.map((r) => r.p).join(" ")).not.toMatch(/farm_acc_01|9123456789/);
  });

  it("a secret is write-only: the value never comes back on write or in lists", async () => {
    const r = await http("POST", "/v1/secrets", { ownerType: "account", ownerId: accountId, kind: "password", value: MARKER });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain(MARKER);
    secretId = r.body.id;
    const acc = (await http("GET", `/v1/accounts/${accountId}`)).body.account;
    expect(acc.secrets).toEqual([expect.objectContaining({ id: secretId, kind: "password", revealCount: 0 })]);
    expect(JSON.stringify(acc)).not.toContain(MARKER);
    // замена — тот же id, новое значение
    const again = await http("POST", "/v1/secrets", { ownerType: "account", ownerId: accountId, kind: "password", value: MARKER });
    expect(again.body).toMatchObject({ id: secretId, replaced: true });
    expect((await http("POST", "/v1/secrets", { ownerType: "account", ownerId: "cccccccc-0000-4000-8000-000000000009", kind: "password", value: "x" })).status).toBe(404);
  });

  it("revealing needs a fresh TOTP code; every reveal and refusal is audited", async () => {
    expect((await http("POST", `/v1/secrets/${secretId}/reveal`, {})).body.error).toBe("нужен код TOTP");
    expect((await http("POST", `/v1/secrets/${secretId}/reveal`, { totp: "000000" })).status).toBe(403);
    const ok = await http("POST", `/v1/secrets/${secretId}/reveal`, { totp: codeAt(opSecret, 0) });
    expect(ok.status).toBe(200);
    expect(ok.body.value).toBe(MARKER);
    expect(ok.headers["cache-control"]).toBe("no-store");
    // тот же код второй раз — нельзя
    expect((await http("POST", `/v1/secrets/${secretId}/reveal`, { totp: codeAt(opSecret, 0) })).status).toBe(403);
    const audit = await db.query(`SELECT type, is_audit, payload FROM event WHERE type LIKE 'secret.reveal%' ORDER BY id`);
    expect(audit.rows.map((r) => r.type)).toEqual(["secret.reveal_denied", "secret.reveal_denied", "secret.revealed", "secret.reveal_denied"]);
    expect(audit.rows.every((r) => r.is_audit)).toBe(true);
    expect(audit.rows[2].payload).toMatchObject({ secretId, ownerType: "account", ownerId: accountId, kind: "password" });
    expect((await db.query(`SELECT reveal_count FROM secret WHERE id=$1`, [secretId])).rows[0].reveal_count).toBe(1);
  });

  it("five wrong codes lock revealing for 15 minutes", async () => {
    await http("POST", `/v1/secrets/${secretId}/reveal`, { totp: "111111" }); // 4-й отказ (3 уже были)
    await http("POST", `/v1/secrets/${secretId}/reveal`, { totp: "222222" }); // 5-й
    const locked = await http("POST", `/v1/secrets/${secretId}/reveal`, { totp: codeAt(opSecret, 1) });
    expect(locked.status).toBe(423);
    // блокировка у одного пользователя не мешает другому
    expect((await http("POST", `/v1/secrets/${secretId}/reveal`, { totp: codeAt(ownSecret, 0) }, own)).status).toBe(200);
  });

  it("API keys and system secrets are owner-only; deleting is owner-only", async () => {
    expect((await http("POST", "/v1/secrets", { ownerType: "system", ownerId: "llm:deepseek", kind: "api_key", value: "sk-test" })).status).toBe(403);
    expect((await http("POST", "/v1/secrets", { ownerType: "system", ownerId: "llm:deepseek", kind: "api_key", value: "sk-test" }, own)).status).toBe(200);
    expect((await http("GET", "/v1/secrets/system")).status).toBe(403);
    expect((await http("GET", "/v1/secrets/system", undefined, own)).body.secrets[0]).toMatchObject({ owner_id: "llm:deepseek", kind: "api_key" });
    const pin = await http("POST", "/v1/secrets", { ownerType: "sim", ownerId: simId, kind: "pin", value: "1234" });
    expect(pin.status).toBe(200);
    expect((await http("POST", `/v1/secrets/${pin.body.id}/delete`, {})).status).toBe(403);
    expect((await http("POST", `/v1/accounts/${accountId}/delete`, {})).status).toBe(403);
    expect((await http("POST", `/v1/sims/${simId}/delete`, {})).status).toBe(403);
  });

  it("the secret is not findable in the database dump, the event log or the server log (acceptance L: Vault)", async () => {
    const { stdout } = await run("pg_dump", ["--no-owner", url!], { maxBuffer: 64 * 1024 * 1024 });
    expect(stdout).toContain("farm_acc_01"); // дамп настоящий: логин аккаунта в нём есть
    expect(stdout).not.toContain(MARKER);
    expect(stdout).not.toContain(Buffer.from(MARKER).toString("hex"));
    const ev = await db.query(`SELECT count(*)::int AS n FROM event WHERE payload::text LIKE $1`, [`%${MARKER}%`]);
    expect(ev.rows[0].n).toBe(0);
    expect(logs.length).toBeGreaterThan(5);
    expect(logs.join("")).not.toContain(MARKER);
  });

  it("owner deletes an account together with its secrets", async () => {
    expect((await http("POST", `/v1/accounts/${accountId}/delete`, {}, own)).status).toBe(200);
    expect((await db.query(`SELECT count(*)::int n FROM secret WHERE owner_type='account' AND owner_id=$1`, [accountId])).rows[0].n).toBe(0);
    expect((await http("POST", `/v1/sims/${simId}/delete`, {}, own)).status).toBe(200);
  });
});
