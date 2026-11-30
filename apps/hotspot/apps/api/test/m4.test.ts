import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { authenticator } from "otplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateGateKeys } from "@pfo/shared";
import { buildApp } from "../src/app.js";
import { createUser } from "../src/auth.js";
import { incidentRetention, openIncident } from "../src/incidents.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";
import { RuleEngine } from "../src/rules.js";

const url = process.env.TEST_DATABASE_URL;
const AGENT = "d".repeat(40);
const masterKey = randomBytes(32).toString("base64");
const agentHdr = { authorization: `Bearer ${AGENT}`, "x-host-id": "mac1" };
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function codeAt(secret: string, stepOffset: number) {
  const t = (Math.floor(Date.now() / 30000) + stepOffset) * 30000;
  authenticator.options = { step: 30, window: 0, epoch: t };
  const c = authenticator.generate(secret);
  authenticator.options = { step: 30, window: 1 };
  return c;
}

const A = "aaaaaaaa-0000-4000-8000-000000000001"; // приложения
const B = "aaaaaaaa-0000-4000-8000-000000000002"; // пропадает
const C = "aaaaaaaa-0000-4000-8000-000000000003"; // зависает
const D = "aaaaaaaa-0000-4000-8000-000000000004"; // лимит перезагрузок
const PKG = "com.example.app";

describe.skipIf(!url)("M4: runbooks, incidents, emergency stop", () => {
  let db: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let rules: RuleEngine;
  let dataDir = "";
  let op: Record<string, string>;
  let own: Record<string, string>;

  /** Heartbeat хоста mac1. Кого нет в списке — тот «пропал из adb». */
  const beat = (reports: object[], extra: object = {}) =>
    app.inject({ method: "POST", url: "/v1/agent/heartbeat", headers: agentHdr, payload: { hostId: "mac1", hostName: "Mac", os: "darwin", agentVersion: "t", devices: reports, ...extra } });
  const dev = (serial: string, sample?: object) => ({ serial, adbState: "device", ...(sample ? { sample } : {}) });
  const apps = (missing: string[] | null) => ({ polled: ["apps"], appsMissing: missing });
  const ALL = (overrides: Record<string, object | undefined> = {}) =>
    ["SA", "SB", "SC", "SD"].filter((s) => !(s in overrides) || overrides[s] !== undefined).map((s) => dev(s, overrides[s]));
  const http = (method: string, u: string, payload?: object, cookies = op) => app.inject({ method: method as "GET", url: u, payload, cookies }).then((r) => ({ status: r.statusCode, body: r.json() }));
  const events = async (type: string) => (await db.query(`SELECT payload FROM event WHERE type=$1 ORDER BY id`, [type])).rows.map((r) => r.payload);
  const state = async (id: string) => (await db.query(`SELECT state, state_reason FROM device WHERE id=$1`, [id])).rows[0];
  const due = (key: string) => db.query(`UPDATE runbook_run SET next_at = now() - interval '1 second' WHERE key=$1 AND status='running'`, [key]);
  const actions = async (type: string, device: string) => (await db.query(`SELECT id, actor, status, params FROM action WHERE type=$1 AND $2 = ANY(device_ids) ORDER BY created_at`, [type, device])).rows;

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: url });
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, MIGRATIONS_DIR);
    const o = await createUser(db, masterKey, { username: "owner", password: "correct horse battery", role: "owner" });
    const p = await createUser(db, masterKey, { username: "colleague", password: "another long pass", role: "operator" });
    await db.query(`INSERT INTO host(id, name, os, agent_version) VALUES ('mac1','Mac','darwin','t')`);
    for (const [id, serial, name] of [[A, "SA", "Pixel A"], [B, "SB", "Pixel B"], [C, "SC", "Pixel C"], [D, "SD", "Pixel D"]]) {
      await db.query(`INSERT INTO device(id, serial, host_id, name, state, adb_state, enrolled_at) VALUES ($1,$2,'mac1',$3,'online','device',now())`, [id, serial, name]);
    }
    dataDir = mkdtempSync(path.join(os.tmpdir(), "pfo-m4-"));
    app = buildApp({ db, agentToken: AGENT, masterKey, gatePrivateKey: generateGateKeys().privateKey, dataDir });
    rules = new RuleEngine(db, app.log);
    const login = async (username: string, password: string, secret: string) => {
      const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password, totp: codeAt(secret, 0) } });
      return { pfo_session: r.cookies.find((c) => c.name === "pfo_session")!.value };
    };
    op = await login("colleague", "another long pass", p.secret);
    own = await login("owner", "correct horse battery", o.secret);
  });
  afterAll(async () => { rules?.close(); await app?.close(); await db?.end(); });

  it("the agent learns which apps to watch; app telemetry is stored", async () => {
    expect((await http("POST", `/v1/devices/${A}`, { watchedPackages: [PKG, "bad pkg"] })).status).toBe(400);
    expect((await http("POST", `/v1/devices/${A}`, { watchedPackages: [PKG] })).status).toBe(200);
    const r = (await beat(ALL({ SA: apps([]) }))).json();
    expect(r).toMatchObject({ watch: { SA: [PKG] }, halt: false });
    expect((await http("GET", `/v1/devices/${A}`)).body.device.telemetry.snapshot.appsMissing).toEqual([]);
  });

  it("a killed app is restarted by a runbook, and the feed says why", async () => {
    await beat(ALL({ SA: apps([PKG]) }));
    await rules.tick();
    expect(await actions("restart_app", A)).toHaveLength(0); // один замер — ещё не повод
    await beat(ALL({ SA: apps([PKG]) }));
    await rules.tick();
    const restarts = await actions("restart_app", A);
    expect(restarts).toHaveLength(1);
    expect(restarts[0]).toMatchObject({ actor: "runbook:app_restart", status: "queued", params: { packageName: PKG } });
    expect((await events("runbook.started")).at(-1)).toMatchObject({ runbook: "app_restart", device: "«Pixel A»", reason: `приложение ${PKG} не запущено (2 замера подряд, ≥ 15 с)` });
    expect((await events("runbook.attempt")).at(-1)).toMatchObject({ action: "restart_app", decision: "allow", n: 1 });

    await new Promise((r) => setTimeout(r, 20));
    await beat(ALL({ SA: apps([]) })); // приложение снова работает
    await rules.tick();
    expect((await events("runbook.succeeded")).at(-1)).toMatchObject({ runbook: "app_restart", note: `${PKG} снова работает` });
  });

  it("an app that won't come back → incident with a dossier (screenshot + logcat requested)", async () => {
    await db.query(`DELETE FROM runbook_run`); // чистый счёт для «падает снова и снова»
    await beat(ALL({ SA: apps([PKG]) }));
    await beat(ALL({ SA: apps([PKG]) }));
    await rules.tick(); // попытка 1
    await due(`app:${A}:${PKG}`);
    await rules.tick(); // попытка 2
    await due(`app:${A}:${PKG}`);
    await rules.tick(); // эскалация
    const inc = (await db.query(`SELECT * FROM incident WHERE rule='app_crash_loop'`)).rows[0];
    expect(inc).toMatchObject({ severity: "medium", status: "open", device_id: A });
    expect(inc.title).toMatch(/не запускается после 2 перезапусков/);
    expect(inc.dossier.runbook.attempts).toHaveLength(2);
    expect(inc.dossier.telemetry).toBeTruthy();
    const dossierActions = (await db.query(`SELECT type, actor, params FROM action WHERE params->>'incidentId' = $1`, [inc.id])).rows;
    expect(dossierActions.map((a) => a.type).sort()).toEqual(["collect_logs", "screenshot"]);
    expect(dossierActions[0].actor).toBe("runbook:dossier");

    // агент забирает действия досье и загружает файлы
    const sent = (await app.inject({ method: "GET", url: "/v1/agent/actions", headers: agentHdr })).json().actions;
    const shot = sent.find((a: { action: { type: string } }) => a.action.type === "screenshot");
    const logs = sent.find((a: { action: { type: string } }) => a.action.type === "collect_logs");
    const upload = (id: string, kind: string, body: Buffer) =>
      app.inject({ method: "POST", url: `/v1/agent/actions/${id}/file?kind=${kind}`, headers: { ...agentHdr, "content-type": "application/octet-stream" }, payload: body });
    expect((await upload(shot.id, "logcat", Buffer.from("x"))).statusCode).toBe(409); // не тот тип
    expect((await upload(shot.id, "screenshot", Buffer.from("not png"))).statusCode).toBe(400);
    expect((await upload(shot.id, "screenshot", PNG)).statusCode).toBe(200);
    expect((await upload(logs.id, "logcat", Buffer.from("FATAL EXCEPTION: main\nProcess: com.example.app"))).statusCode).toBe(200);
    const full = (await http("GET", `/v1/incidents/${inc.id}`)).body.incident;
    expect(full.dossier.files.map((f: { kind: string }) => f.kind)).toEqual(["screenshot", "logcat"]);
    expect(full.dossier.logcatExcerpt).toMatch(/FATAL EXCEPTION/);
    expect(full.runs[0].attempts).toHaveLength(2);
    const img = await app.inject({ method: "GET", url: `/v1/incidents/${inc.id}/files/${full.dossier.files[0].name}`, cookies: op });
    expect(img.headers["content-type"]).toBe("image/png");
    expect((await app.inject({ method: "GET", url: `/v1/incidents/${inc.id}/files/${full.dossier.files[0].name}` })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: `/v1/incidents/${inc.id}/files/..%2F..%2Fetc%2Fpasswd`, cookies: op })).statusCode).toBe(400);

    // пока инцидент открыт — новых перезапусков нет
    const before = (await actions("restart_app", A)).length;
    await rules.tick();
    expect((await actions("restart_app", A)).length).toBe(before);
    await http("POST", `/v1/incidents/${inc.id}/resolve`, { note: "переустановили приложение" });
  });

  it("an app crashing again and again stops being restarted", async () => {
    for (let i = 0; i < 3; i++) {
      await db.query(`INSERT INTO runbook_run(id, key, runbook, device_id, reason, status, started_at, finished_at) VALUES ($1,$2,'app_restart',$3,'t','succeeded', now() - interval '5 minutes', now())`, [randomUUID(), `app:${A}:${PKG}`, A]);
    }
    const before = (await actions("restart_app", A)).length;
    await beat(ALL({ SA: apps([PKG]) }));
    await beat(ALL({ SA: apps([PKG]) }));
    await rules.tick();
    expect((await actions("restart_app", A)).length).toBe(before);
    const inc = (await db.query(`SELECT title FROM incident WHERE rule='app_crash_loop' AND status='open'`)).rows[0];
    expect(inc.title).toMatch(/падает снова: 3 раза за 30 мин/);
    await beat(ALL({ SA: apps([]) }));
  });

  it("a lost phone: reconnect now, +30 s, +2 min → incident and state 'incident'; back → closed by itself", async () => {
    await beat(ALL({ SB: undefined }));
    expect((await state(B)).state).toBe("offline");
    await rules.tick();
    for (let n = 2; n <= 3; n++) {
      await due(`reconnect:${B}`);
      await rules.tick();
    }
    const attempts = (await db.query(`SELECT attempts FROM runbook_run WHERE key=$1`, [`reconnect:${B}`])).rows[0].attempts;
    expect(attempts.map((a: { action: string; decision: string }) => `${a.action}:${a.decision}`)).toEqual(["reconnect:allow", "reconnect:allow", "reconnect:allow"]);
    await due(`reconnect:${B}`);
    await rules.tick();
    expect(await state(B)).toEqual({ state: "incident", state_reason: "не на связи после 3 реконнектов" });
    const inc = (await db.query(`SELECT * FROM incident WHERE dedup_key=$1`, [`device_offline:${B}`])).rows[0];
    expect(inc).toMatchObject({ severity: "high", status: "open" });
    expect((await events("runbook.escalated")).at(-1)).toMatchObject({ runbook: "reconnect", incident: inc.id });

    await rules.tick();
    expect((await db.query(`SELECT count(*)::int n FROM runbook_run WHERE key=$1`, [`reconnect:${B}`])).rows[0].n).toBe(1); // не начинает заново

    await beat(ALL());
    await rules.tick();
    expect((await state(B)).state).toBe("online");
    expect((await db.query(`SELECT status, resolution FROM incident WHERE id=$1`, [inc.id])).rows[0]).toEqual({ status: "resolved", resolution: "телефон снова на связи" });
  });

  it("a silent host is ONE incident, and no per-phone runbooks start", async () => {
    await db.query(`UPDATE host SET last_seen = now() - interval '1 minute', silent_since = now()`);
    await db.query(`UPDATE device SET state='offline' WHERE id IN ($1,$2)`, [C, D]);
    const before = (await db.query(`SELECT count(*)::int n FROM runbook_run`)).rows[0].n;
    await rules.tick();
    await rules.tick();
    const host = (await db.query(`SELECT rule, occurrences FROM incident WHERE status='open' AND rule='host_silent'`)).rows;
    expect(host).toEqual([{ rule: "host_silent", occurrences: 2 }]); // дубль склеился
    expect((await db.query(`SELECT count(*)::int n FROM runbook_run`)).rows[0].n).toBe(before);
    await beat(ALL());
    await rules.tick();
    expect((await db.query(`SELECT status FROM incident WHERE rule='host_silent'`)).rows[0].status).toBe("resolved");
  });

  it("the third reboot within an hour is refused by Gate and opens an incident", async () => {
    for (let i = 0; i < 2; i++) expect((await http("POST", "/v1/actions", { action: { type: "reboot", deviceId: D } })).body.decision).toBe("allow");
    const third = await http("POST", "/v1/actions", { action: { type: "reboot", deviceId: D } });
    expect(third.body).toMatchObject({ decision: "deny" });
    expect(third.body.reason).toMatch(/rate limit/);
    await new Promise((r) => setTimeout(r, 200));
    const inc = (await db.query(`SELECT severity, title, dossier FROM incident WHERE dedup_key=$1`, [`reboot_limit:${D}`])).rows[0];
    expect(inc.severity).toBe("high");
    expect(inc.title).toMatch(/Третья перезагрузка «Pixel D» за час отклонена Gate/);
  });

  it("a frozen phone (in adb, but every poll fails) is rebooted; not back in 5 min → incident", async () => {
    const dead = { polled: ["battery", "thermal", "net"], batteryPct: null, tempC: null, net: null };
    for (let i = 0; i < 3; i++) await beat(ALL({ SC: dead }));
    await rules.tick();
    const reboots = await actions("reboot", C);
    expect(reboots).toHaveLength(1);
    expect(reboots[0].actor).toBe("runbook:reboot");
    expect((await events("runbook.started")).at(-1).reason).toMatch(/3 опроса подряд без данных/);
    await due(`reboot:${C}`);
    await rules.tick();
    expect((await db.query(`SELECT rule FROM incident WHERE dedup_key=$1`, [`reboot_no_return:${C}`])).rows[0].rule).toBe("reboot_no_return");
  });

  it("degraded for more than 15 minutes is an incident; back to normal closes it", async () => {
    await db.query(`UPDATE device SET state='degraded', state_reason='перегрев 47.0°C', state_changed_at = now() - interval '16 minutes' WHERE id=$1`, [A]);
    await rules.tick();
    expect((await db.query(`SELECT title FROM incident WHERE dedup_key=$1 AND status='open'`, [`degraded:${A}`])).rows[0].title).toBe("«Pixel A»: перегрев 47.0°C — дольше 15 мин");
    await db.query(`UPDATE device SET state='online' WHERE id=$1`, [A]);
    await rules.tick();
    expect((await db.query(`SELECT status FROM incident WHERE dedup_key=$1`, [`degraded:${A}`])).rows[0].status).toBe("resolved");
  });

  it("emergency stop: anyone stops, only the owner resumes; automation and 'all' are enforced", async () => {
    await beat(ALL({ SB: undefined }));
    expect((await http("POST", "/v1/emergency", { name: "automation", active: true, reason: "тест" })).status).toBe(200);
    await rules.tick();
    expect((await db.query(`SELECT count(*)::int n FROM runbook_run WHERE key=$1 AND status='running'`, [`reconnect:${B}`])).rows[0].n).toBe(0);
    expect((await http("POST", "/v1/emergency", { name: "automation", active: false })).status).toBe(403);
    expect((await http("POST", "/v1/emergency", { name: "automation", active: false }, own)).status).toBe(200);
    await rules.tick();
    const queued = await actions("reconnect", B);
    expect(queued.at(-1).status).toBe("queued");

    // «всё»: снимает очередь, Gate отклоняет даже людей, агент получает halt
    await http("POST", "/v1/emergency", { name: "all", active: true, reason: "что-то пошло не так" });
    expect((await db.query(`SELECT status, result FROM action WHERE id=$1`, [queued.at(-1).id])).rows[0]).toMatchObject({ status: "failed", result: { detail: "аварийная остановка" } });
    expect((await http("POST", "/v1/actions", { action: { type: "reconnect", deviceId: A } }, own)).body.reason).toBe("аварийная остановка: всё");
    expect((await beat(ALL())).json().halt).toBe(true);
    const audit = await db.query(`SELECT count(*)::int n FROM event WHERE type IN ('emergency.activated','emergency.released') AND is_audit`);
    expect(audit.rows[0].n).toBe(3);
    await http("POST", "/v1/emergency", { name: "all", active: false }, own);
    expect((await beat(ALL())).json().halt).toBe(false);
  });

  it("duplicates merge; closed incidents and their files are removed after 30 days", async () => {
    const a = await openIncident(db, { rule: "t", severity: "low", title: "t", dedupKey: "dup:1" });
    const b = await openIncident(db, { rule: "t", severity: "low", title: "t", dedupKey: "dup:1" });
    expect(a.id).toBe(b.id);
    expect(b.created).toBe(false);
    const inc = (await db.query(`SELECT id FROM incident WHERE rule='app_crash_loop' AND dossier ? 'files'`)).rows[0];
    await db.query(`UPDATE incident SET status='resolved', resolved_at = now() - interval '31 days' WHERE id=$1`, [inc.id]);
    expect(existsSync(path.join(dataDir, "incidents", inc.id))).toBe(true);
    expect(await incidentRetention(db, dataDir)).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(dataDir, "incidents", inc.id))).toBe(false);
  });
});
