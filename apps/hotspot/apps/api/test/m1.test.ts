import { randomBytes } from "node:crypto";
import { authenticator } from "otplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateGateKeys, verifySignedAction, type SignedAction } from "@pfo/shared";
import { buildApp } from "../src/app.js";
import { createUser } from "../src/auth.js";
import { submitAction } from "../src/gate.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";

const url = process.env.TEST_DATABASE_URL;
const AGENT = "a".repeat(40);
const masterKey = randomBytes(32).toString("base64");
const gate = generateGateKeys();
const agentHdr = { authorization: `Bearer ${AGENT}` };

// Код для конкретного шага времени (чтобы не ловить «код уже использован» в одном 30-секундном окне).
function codeAt(secret: string, stepOffset: number) {
  const t = (Math.floor(Date.now() / 30000) + stepOffset) * 30000;
  authenticator.options = { step: 30, window: 0, epoch: t };
  const c = authenticator.generate(secret);
  authenticator.options = { step: 30, window: 1 };
  return c;
}

describe.skipIf(!url)("M1: auth, roles, gate", () => {
  let db: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let owner: { secret: string };
  let operator: { secret: string };
  // Коды одноразовые и только из окна ±1 шаг, поэтому сессии из теста полного цикла переиспользуем дальше.
  let opCookie: Record<string, string> | undefined;
  let ownCookie: Record<string, string> | undefined;

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: url });
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, MIGRATIONS_DIR);
    owner = await createUser(db, masterKey, { username: "owner", password: "correct horse battery", role: "owner" });
    operator = await createUser(db, masterKey, { username: "colleague", password: "another long pass", role: "operator" });
    // Gate (M3) пускает действия только к устройствам из реестра и ставит только загруженные APK.
    await db.query(`INSERT INTO host(id, name, os, agent_version) VALUES ('mac1','Mac','darwin','t')`);
    await db.query(`INSERT INTO device(id, serial, host_id, state, adb_state) VALUES ('d1','S1','mac1','online','device'), ('race','S2','mac1','online','device')`);
    await db.query(`INSERT INTO apk(sha256, package, size, signature, file_name) VALUES ($1,'com.example',1,'v2+','x.apk')`, ["b".repeat(64)]);
    app = buildApp({ db, agentToken: AGENT, masterKey, gatePrivateKey: gate.privateKey });
  });
  afterAll(async () => { await app?.close(); await db?.end(); });

  const loginAs = async (username: string, password: string, totp: string) => {
    const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password, totp } });
    const c = r.cookies.find((c) => c.name === "pfo_session");
    return { status: r.statusCode, cookie: c ? { pfo_session: c.value } : undefined };
  };

  it("only one owner can exist", async () => {
    await expect(createUser(db, masterKey, { username: "owner2", password: "x".repeat(12), role: "owner" })).rejects.toThrow();
  });

  it("login needs password AND a fresh TOTP; a code can't be reused", async () => {
    expect((await loginAs("owner", "wrong password!", codeAt(owner.secret, 0))).status).toBe(401);
    expect((await loginAs("owner", "correct horse battery", "000000")).status).toBe(401);
    const c = codeAt(owner.secret, 0);
    expect((await loginAs("owner", "correct horse battery", c)).status).toBe(200);
    expect((await loginAs("owner", "correct horse battery", c)).status).toBe(401); // повтор того же кода
    expect((await loginAs("nobody", "whatever pass", "123456")).status).toBe(401);
  });

  it("locks the account after 5 failures", async () => {
    await createUser(db, masterKey, { username: "victim", password: "victim password", role: "operator" });
    for (let i = 0; i < 5; i++) await loginAs("victim", "bad password!!", "123456");
    expect((await loginAs("victim", "victim password", "123456")).status).toBe(423);
  });

  it("rejects form posts (CSRF) and unauthenticated access", async () => {
    const r = await app.inject({ method: "POST", url: "/v1/actions", payload: "a=1", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(r.statusCode).toBe(415);
    expect((await app.inject({ method: "GET", url: "/v1/actions" })).statusCode).toBe(401);
  });

  it("full flow: operator asks for APK, owner approves, agent gets a valid signed envelope, reports result", async () => {
    const op = await loginAs("colleague", "another long pass", codeAt(operator.secret, 0));
    const own = await loginAs("owner", "correct horse battery", codeAt(owner.secret, 1));
    expect(op.cookie && own.cookie).toBeTruthy();
    opCookie = op.cookie;
    ownCookie = own.cookie;

    const sub = await app.inject({ method: "POST", url: "/v1/actions", cookies: op.cookie, payload: { action: { type: "install_apk", deviceId: "d1", apkSha256: "b".repeat(64) } } });
    expect(sub.json()).toMatchObject({ decision: "needs_approval", status: "awaiting_approval" });
    const id = sub.json().id as string;

    // пока не апрувнуто — агенту ничего не выдаётся
    expect((await app.inject({ method: "GET", url: "/v1/agent/actions", headers: agentHdr })).json().actions).toEqual([]);

    expect((await app.inject({ method: "POST", url: `/v1/actions/${id}/approve`, cookies: own.cookie, payload: {} })).json()).toEqual({ status: "queued" });
    // второй апрув — конфликт
    expect((await app.inject({ method: "POST", url: `/v1/actions/${id}/approve`, cookies: own.cookie, payload: {} })).statusCode).toBe(409);

    const got = (await app.inject({ method: "GET", url: "/v1/agent/actions", headers: agentHdr })).json().actions as SignedAction[];
    expect(got).toHaveLength(1);
    expect(got[0]!.id).toBe(id);
    expect(verifySignedAction(got[0]!, gate.publicKey).ok).toBe(true);
    // выдаётся один раз
    expect((await app.inject({ method: "GET", url: "/v1/agent/actions", headers: agentHdr })).json().actions).toEqual([]);

    const res = await app.inject({ method: "POST", url: `/v1/agent/actions/${id}/result`, headers: { ...agentHdr, "x-host-id": "mac1" }, payload: { ok: true, detail: "installed" } });
    expect(res.statusCode).toBe(200);
    const row = await db.query(`SELECT status FROM action WHERE id=$1`, [id]);
    expect(row.rows[0].status).toBe("done");
  });

  it("factory reset: operator can't request; owner needs TOTP to approve", async () => {
    const op = { cookie: opCookie };
    const deny = await app.inject({ method: "POST", url: "/v1/actions", cookies: op.cookie, payload: { action: { type: "factory_reset", deviceId: "d1" } } });
    expect(deny.json().decision).toBe("deny");

    const own = { cookie: ownCookie };
    const sub = await app.inject({ method: "POST", url: "/v1/actions", cookies: own.cookie, payload: { action: { type: "factory_reset", deviceId: "d1" } } });
    const id = sub.json().id;
    expect((await app.inject({ method: "POST", url: `/v1/actions/${id}/approve`, cookies: own.cookie, payload: {} })).statusCode).toBe(403);
    // operator не может апрувить TOTP-уровень даже с кодом
    expect((await app.inject({ method: "POST", url: `/v1/actions/${id}/approve`, cookies: op.cookie, payload: {} })).statusCode).toBe(403);
  });

  it("operator cannot add users; owner can", async () => {
    const op = { cookie: opCookie };
    expect((await app.inject({ method: "POST", url: "/v1/users", cookies: op.cookie, payload: { username: "x123", password: "y".repeat(12) } })).statusCode).toBe(403);
    const own = { cookie: ownCookie };
    const r = await app.inject({ method: "POST", url: "/v1/users", cookies: own.cookie, payload: { username: "x123", password: "y".repeat(12) } });
    expect(r.statusCode).toBe(200);
    expect(r.json().otpauth).toMatch(/^otpauth:\/\/totp\//);
  });

  it("parallel reboots can't beat the 2/hour limit", async () => {
    const actor = { kind: "chief" as const, id: "chief" };
    const results = await Promise.all(Array.from({ length: 6 }, () => submitAction(db, { type: "reboot", deviceId: "race" }, actor)));
    expect(results.filter((r) => r.decision === "allow")).toHaveLength(2);
  });

  it("every gate decision and login is in the audit log", async () => {
    const { rows } = await db.query(`SELECT type, count(*)::int n FROM event WHERE is_audit GROUP BY type`);
    const types = rows.map((r) => r.type);
    for (const t of ["auth.login", "auth.login_failed", "gate.allow", "gate.deny", "gate.needs_approval", "gate.approved", "action.done"]) {
      expect(types).toContain(t);
    }
  });
});
