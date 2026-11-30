import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";

const url = process.env.TEST_DATABASE_URL;
const TOKEN = "t".repeat(40);

describe.skipIf(!url)("api + db", () => {
  let db: pg.Pool;
  beforeAll(async () => {
    db = new pg.Pool({ connectionString: url });
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, MIGRATIONS_DIR);
  });
  afterAll(async () => db?.end());

  it("migrations are idempotent", async () => {
    expect(await migrate(db, MIGRATIONS_DIR)).toEqual([]);
  });

  it("event table is append-only, deletable only by retention", async () => {
    await db.query(`INSERT INTO event(actor,type,ts) VALUES ('t','old', now() - interval '31 days')`);
    await db.query(`INSERT INTO event(actor,type,ts,is_audit) VALUES ('t','old-audit', now() - interval '31 days', true)`);
    await expect(db.query(`UPDATE event SET type='x'`)).rejects.toThrow(/append-only/);
    await expect(db.query(`DELETE FROM event`)).rejects.toThrow(/retention/);
    const { rows } = await db.query<{ n: number }>(`SELECT run_retention() AS n`);
    expect(rows[0]?.n).toBe(1); // аудит 31 день назад остаётся
    const left = await db.query(`SELECT type FROM event WHERE type LIKE 'old%'`);
    expect(left.rows.map((r) => r.type)).toEqual(["old-audit"]);
  });

  it("heartbeat requires the agent token and registers the host once", async () => {
    const app = buildApp({ db, agentToken: TOKEN });
    const body = { hostId: "mac1", hostName: "MacBook", os: "darwin", agentVersion: "0.0.1", devices: [] };
    const denied = await app.inject({ method: "POST", url: "/v1/agent/heartbeat", payload: body });
    expect(denied.statusCode).toBe(401);
    const wrong = await app.inject({ method: "POST", url: "/v1/agent/heartbeat", payload: body, headers: { authorization: "Bearer " + "x".repeat(40) } });
    expect(wrong.statusCode).toBe(401);
    for (let i = 0; i < 2; i++) {
      const ok = await app.inject({ method: "POST", url: "/v1/agent/heartbeat", payload: body, headers: { authorization: `Bearer ${TOKEN}` } });
      expect(ok.statusCode).toBe(200);
    }
    const ev = await db.query(`SELECT count(*)::int AS n FROM event WHERE type='host.registered'`);
    expect(ev.rows[0].n).toBe(1);
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.json()).toEqual({ ok: true });
    await app.close();
  });
});
