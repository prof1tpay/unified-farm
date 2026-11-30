import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Decrypter } from "age-encryption";
import { authenticator } from "otplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateGateKeys } from "@pfo/shared";
import { buildApp } from "../src/app.js";
import { createUser } from "../src/auth.js";
import { Backups, generateBackupKey } from "../src/backup.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";
import { Vault } from "../src/vault.js";

const url = process.env.TEST_DATABASE_URL;
const masterKey = randomBytes(32).toString("base64");
const hasPgDump = (() => { try { execFileSync(process.env.PG_BIN ? path.join(process.env.PG_BIN, "pg_dump") : "pg_dump", ["--version"]); return true; } catch { return false; } })();
const hasAgeCli = (() => { try { execFileSync("age", ["--version"]); return true; } catch { return false; } })();
const silent = { info() {}, error() {} };

function codeAt(secret: string, stepOffset: number) {
  const t = (Math.floor(Date.now() / 30000) + stepOffset) * 30000;
  authenticator.options = { step: 30, window: 0, epoch: t };
  const c = authenticator.generate(secret);
  authenticator.options = { step: 30, window: 1 };
  return c;
}

describe.skipIf(!url || !hasPgDump)("M8: backups — daily dump, encrypted external copy, restore check", { timeout: 60_000 }, () => {
  let db: pg.Pool;
  let b: Backups;
  let dir: string;
  let ext: string;
  let ownerSecret: string;
  let app: ReturnType<typeof buildApp>;
  let own: Record<string, string>;
  const http = (method: string, u: string, payload?: object) =>
    app.inject({ method: method as "GET", url: u, payload, cookies: own }).then((r) => ({ status: r.statusCode, body: r.json() }));
  const incidents = async () => (await db.query(`SELECT dedup_key, severity, status FROM incident WHERE rule LIKE 'backup.%' ORDER BY first_seen`)).rows;

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: url });
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, MIGRATIONS_DIR);
    const o = await createUser(db, masterKey, { username: "owner", password: "correct horse battery", role: "owner" });
    ownerSecret = o.secret;
    await db.query(`INSERT INTO host(id, name, os, agent_version) VALUES ('mac1','MacBook','darwin','t')`);
    for (let i = 0; i < 25; i++) await db.query(`INSERT INTO event(actor, type, payload) VALUES ('system','test.fill',$1)`, [JSON.stringify({ i, text: "Привет" })]);
    dir = mkdtempSync(path.join(os.tmpdir(), "pfo-bk-"));
    ext = mkdtempSync(path.join(os.tmpdir(), "pfo-ext-"));
    b = new Backups({ db, databaseUrl: url!, dir, pgBin: process.env.PG_BIN, log: silent });
    app = buildApp({ db, agentToken: "h".repeat(40), masterKey, gatePrivateKey: generateGateKeys().privateKey, vault: await Vault.create(await Vault.generateKey()), backups: b });
    const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username: "owner", password: "correct horse battery", totp: codeAt(o.secret, -1) } });
    own = { pfo_session: r.cookies.find((c) => c.name === "pfo_session")!.value };
  });
  afterAll(async () => { await app?.close(); await db?.end(); });

  it("daily copy: pg_dump with a manifest counted in the same snapshot, file checksum, journal event", async () => {
    const r = await b.daily("manual");
    expect(r).toMatchObject({ ok: true });
    const m = (r as { manifest: { file: string; sha256: string; counts: Record<string, number>; migration: string } }).manifest;
    expect(m.file).toMatch(/^pfo-\d{8}-\d{6}\.dump$/);
    expect(m.counts.app_user).toBe(1);
    expect(m.counts.event).toBeGreaterThanOrEqual(25);
    expect(m.migration).toMatch(/^\d{3}_.+\.sql$/);
    const sha = execFileSync("sha256sum", [path.join(dir, "daily", m.file)]).toString().split(" ")[0];
    expect(sha).toBe(m.sha256);
    const ev = (await db.query(`SELECT payload FROM event WHERE type='backup.created'`)).rows;
    expect(ev[0].payload).toMatchObject({ kind: "daily", file: m.file });
    expect((await db.query(`SELECT ok FROM backup_run WHERE kind='daily'`)).rows[0].ok).toBe(true);
  });

  it("restore check: the dump goes into a fresh database and gives the same rows; the temp database is dropped", async () => {
    const r = await b.restoreCheck("manual");
    expect(r).toMatchObject({ ok: true });
    const d = (r as { details: { tables: number; rows: number; mismatches: unknown[] } }).details;
    expect(d.mismatches).toEqual([]);
    expect(d.tables).toBeGreaterThan(20);
    const left = (await db.query(`SELECT count(*)::int n FROM pg_database WHERE datname LIKE 'pfo_restore_check_%'`)).rows[0].n;
    expect(left).toBe(0);
    const ev = (await db.query(`SELECT payload FROM event WHERE type='backup.restore_checked'`)).rows.at(-1);
    expect(ev.payload.ok).toBe(true);
  });

  it("a damaged dump fails the restore check loudly: high incident, nothing silently passes", async () => {
    const f = readdirSync(path.join(dir, "daily")).find((x) => x.endsWith(".dump"))!;
    const p = path.join(dir, "daily", f);
    const orig = readFileSync(p);
    const bad = Buffer.from(orig);
    bad[bad.length - 10] ^= 0xff;
    writeFileSync(p, bad);
    const r = await b.restoreCheck("manual");
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toMatch(/SHA-256/);
    expect(await incidents()).toContainEqual({ dedup_key: "backup:restore", severity: "high", status: "open" });
    writeFileSync(p, orig);
    expect(await b.restoreCheck("manual")).toMatchObject({ ok: true });
    expect((await incidents()).find((i) => i.dedup_key === "backup:restore")!.status).toBe("resolved");
  });

  it("external copy is never written unencrypted: without folder and key → 'not configured' incident", async () => {
    const r = await b.external("manual");
    expect(r).toMatchObject({ ok: false, error: "not_configured" });
    expect(await incidents()).toContainEqual({ dedup_key: "backup:external:config", severity: "low", status: "open" });
    expect(readdirSync(ext)).toEqual([]);
  });

  it("settings: folder and key change only with a fresh TOTP; keygen shows the secret key once and never stores it", async () => {
    const k = await http("POST", "/v1/backup/keygen", {});
    expect(k.status).toBe(200);
    expect(k.body.identity).toMatch(/^AGE-SECRET-KEY-1/);
    expect(k.body.recipient).toMatch(/^age1/);
    const cur = (await http("GET", "/v1/backup")).body.settings;
    const value = { ...cur, externalDir: ext, recipient: k.body.recipient };
    expect((await http("POST", "/v1/backup/settings", { value })).status).toBe(403);
    expect((await http("POST", "/v1/backup/settings", { value, totp: "000000" })).status).toBe(403);
    expect((await http("POST", "/v1/backup/settings", { value: { ...value, externalDir: "relative/dir" }, totp: codeAt(ownerSecret, 0) })).status).toBe(400);
    const ok = await http("POST", "/v1/backup/settings", { value, totp: codeAt(ownerSecret, 0) });
    expect(ok.status).toBe(200);
    // Секретного ключа нет нигде в базе: ни в настройках, ни в журнале.
    const dump = execFileSync(process.env.PG_BIN ? path.join(process.env.PG_BIN, "pg_dump") : "pg_dump", ["--data-only", url!]).toString();
    expect(dump).not.toContain(k.body.identity);
    expect(dump).toContain(k.body.recipient);
  });

  it("weekly external copy: age-encrypted, decrypts with the owner's key (library and age CLI) to the exact daily dump", async () => {
    const { identity, recipient } = await generateBackupKey();
    await db.query(`UPDATE setting SET value = value || $1 WHERE key='backup'`, [JSON.stringify({ recipient })]);
    const r = await b.external("manual");
    expect(r).toMatchObject({ ok: true });
    const m = (r as { manifest: { file: string; plainSha256: string; sha256: string } }).manifest;
    expect(m.file).toMatch(/\.dump\.age$/);
    const enc = readFileSync(path.join(ext, m.file));
    expect(enc.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    expect(enc.includes(Buffer.from("app_user"))).toBe(false); // содержимое не читается без ключа
    const d = new Decrypter();
    d.addIdentity(identity);
    const plain = Buffer.from(await d.decrypt(new Uint8Array(enc)));
    const daily = readFileSync(path.join(dir, "daily", m.file.replace(/\.age$/, "")));
    expect(plain.equals(daily)).toBe(true);
    if (hasAgeCli) {
      const keyFile = path.join(mkdtempSync(path.join(os.tmpdir(), "pfo-key-")), "key.txt");
      writeFileSync(keyFile, `${identity}\n`, { mode: 0o600 });
      const out = execFileSync("age", ["-d", "-i", keyFile, path.join(ext, m.file)]);
      expect(Buffer.from(out).equals(daily)).toBe(true);
    }
    expect((await incidents()).find((i) => i.dedup_key === "backup:external:config")!.status).toBe("resolved");
  });

  it("schedule: catches up after sleep, runs once per day, then again the next day; prunes to keepDaily", async () => {
    await db.query(`DELETE FROM backup_run`);
    const now = new Date();
    const p2 = (n: number) => String(n).padStart(2, "0");
    const hourAgo = new Date(now.getTime() - 3600_000);
    const isoToday = ((now.getDay() + 6) % 7) + 1;
    await db.query(`UPDATE setting SET value = value || $1 WHERE key='backup'`, [JSON.stringify({
      keepDaily: 2, dailyTime: `${p2(hourAgo.getHours())}:${p2(hourAgo.getMinutes())}`, weeklyDay: (isoToday % 7) + 1,
    })]);
    // Срок прошёл час назад, а копии нет (Mac спал) — делает ежедневную, внешнюю (просрочена) и проверку восстановления.
    expect(await b.tick(now)).toEqual(["daily", "external", "restore_check"]);
    expect(await b.tick(new Date(now.getTime() + 60_000))).toEqual([]);
    // «Прошли сутки»: ежедневная снова нужна, внешняя (не её день) и проверка (раз в 30 дней) — нет.
    await db.query(`UPDATE backup_run SET started_at = started_at - interval '1 day', finished_at = finished_at - interval '1 day'`);
    await new Promise((r) => setTimeout(r, 1100)); // имя файла — до секунды
    expect(await b.tick(now)).toEqual(["daily"]);
    await new Promise((r) => setTimeout(r, 1100));
    await b.daily("manual");
    expect(readdirSync(path.join(dir, "daily")).filter((f) => f.endsWith(".dump"))).toHaveLength(2);
  });

  it("a failing pg_dump: medium incident and journal event; the next success resolves the incident", async () => {
    const failedBefore = (await db.query(`SELECT count(*)::int n FROM event WHERE type='backup.failed'`)).rows[0].n;
    const broken = new Backups({ db, databaseUrl: url!, dir, pgBin: "/nonexistent/bin", log: silent });
    const r = await broken.daily("manual");
    expect(r).toMatchObject({ ok: false });
    expect(await incidents()).toContainEqual({ dedup_key: "backup:daily", severity: "medium", status: "open" });
    expect((await db.query(`SELECT count(*)::int n FROM event WHERE type='backup.failed'`)).rows[0].n).toBe(failedBefore + 1);
    await new Promise((res) => setTimeout(res, 1100));
    expect(await b.daily("manual")).toMatchObject({ ok: true });
    expect((await incidents()).find((i) => i.dedup_key === "backup:daily")!.status).toBe("resolved");
  });

  it("pg_dump of another major version than the server is refused with a clear hint (a 17+ dump would not restore into 16)", async () => {
    const fake = mkdtempSync(path.join(os.tmpdir(), "pfo-pgbin-"));
    writeFileSync(path.join(fake, "pg_dump"), "#!/bin/sh\necho 'pg_dump (PostgreSQL) 99.1'\n", { mode: 0o755 });
    const r = await new Backups({ db, databaseUrl: url!, dir, pgBin: fake, log: silent }).daily("manual");
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toMatch(/pg_dump 99 не совпадает с сервером PostgreSQL \d+: укажите PG_BIN/);
    await new Promise((res) => setTimeout(res, 1100));
    expect(await b.daily("manual")).toMatchObject({ ok: true });
  });

  it("status for the UI and doctor; Operator has no access", async () => {
    const s = await http("GET", "/v1/backup");
    expect(s.status).toBe(200);
    expect(s.body.daily.length).toBeGreaterThan(0);
    expect(s.body.external.length).toBeGreaterThanOrEqual(1);
    expect(s.body.lastOk.map((x: { kind: string }) => x.kind).sort()).toEqual(["daily", "external", "restore_check"]);
    const p = await createUser(db, masterKey, { username: "colleague", password: "another long pass", role: "operator" });
    const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username: "colleague", password: "another long pass", totp: codeAt(p.secret, -1) } });
    const opCookie = { pfo_session: r.cookies.find((c) => c.name === "pfo_session")!.value };
    expect((await app.inject({ method: "GET", url: "/v1/backup", cookies: opCookie })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/v1/backup/run", payload: { kind: "daily" }, cookies: opCookie })).statusCode).toBe(403);
  });

  it("agent memory: one sample per 5 minutes from heartbeats; slope and restarts for the 72-hour acceptance", async () => {
    const hb = (rssMb: number, uptimeS: number) => app.inject({
      method: "POST", url: "/v1/agent/heartbeat", headers: { authorization: `Bearer ${"h".repeat(40)}` },
      payload: { hostId: "mac1", hostName: "MacBook", os: "darwin", agentVersion: "t", adbOk: true, devices: [], agent: { rssMb, heapMb: rssMb / 2, uptimeS } },
    });
    expect((await hb(80, 100)).statusCode).toBe(200);
    expect((await hb(81, 115)).statusCode).toBe(200); // через 15 с — не пишем
    expect((await db.query(`SELECT count(*)::int n FROM host_sample`)).rows[0].n).toBe(1);
    // Трое суток замеров: рост 2 МБ/сутки и один перезапуск агента.
    await db.query(`DELETE FROM host_sample`);
    for (let h = 0; h <= 72; h += 6) {
      await db.query(`INSERT INTO host_sample(host_id, ts, rss_mb, heap_mb, uptime_s) VALUES ('mac1', now() - make_interval(hours => $1), $2, 1, $3)`,
        [72 - h, 80 + (h / 24) * 2, h < 36 ? h * 3600 : (h - 36) * 3600]);
    }
    const r = await http("GET", "/v1/metrics/agent-memory?hours=73");
    expect(r.body.hosts[0]).toMatchObject({ host_id: "mac1", samples: 13, covered_hours: 72, mb_per_day: 2, restarts: 1, rss_max: 86 });
  });
});
