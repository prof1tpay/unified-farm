import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { authenticator } from "otplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { generateGateKeys, PKT, verifySignedAction, type SignedAction } from "@pfo/shared";
import { buildApp } from "../src/app.js";
import { createUser } from "../src/auth.js";
import { expireActions } from "../src/gate.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";
import { buildApk } from "./apk-fixture.js";

const url = process.env.TEST_DATABASE_URL;
const AGENT = "c".repeat(40);
const masterKey = randomBytes(32).toString("base64");
const gate = generateGateKeys();
const ORIGIN = "http://127.0.0.1:7301";

function codeAt(secret: string, stepOffset: number) {
  const t = (Math.floor(Date.now() / 30000) + stepOffset) * 30000;
  authenticator.options = { step: 30, window: 0, epoch: t };
  const c = authenticator.generate(secret);
  authenticator.options = { step: 30, window: 1 };
  return c;
}

/** Сообщения WS в очередь, чтобы ждать конкретное. */
function inbox(ws: WebSocket) {
  const items: (Record<string, any> | Buffer)[] = [];
  const waiters: (() => void)[] = [];
  ws.on("message", (d, bin) => {
    items.push(bin ? (d as Buffer) : JSON.parse(d.toString()));
    waiters.splice(0).forEach((w) => w());
  });
  return {
    items,
    async next<T = any>(pred: (m: any) => boolean, ms = 3000): Promise<T> {
      const deadline = Date.now() + ms;
      for (;;) {
        const i = items.findIndex(pred);
        if (i >= 0) return items.splice(i, 1)[0] as T;
        if (Date.now() > deadline) throw new Error(`timeout waiting; got ${JSON.stringify(items.map((x) => (Buffer.isBuffer(x) ? `bin:${x[0]}` : x)))}`);
        await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 50); });
      }
    },
  };
}
const open = (ws: WebSocket) => new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });

describe.skipIf(!url)("M3: screen, input through Gate, APK", () => {
  let db: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let base = "";
  let wsBase = "";
  let cookie = "";
  let ownerCookie = "";
  const agentHeaders = { authorization: `Bearer ${AGENT}`, "x-host-id": "mac1" };
  let agent: WebSocket;
  let agentIn: ReturnType<typeof inbox>;
  const DEV = "11111111-1111-4111-8111-111111111111";
  const OFF = "22222222-2222-4222-8222-222222222222";

  const http = async (method: string, p: string, body?: unknown, c = cookie, headers: Record<string, string> = {}) => {
    const r = await fetch(base + p, {
      method, headers: { cookie: c, ...(body !== undefined && !Buffer.isBuffer(body) ? { "content-type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const viewer = (id = DEV, origin = ORIGIN) => new WebSocket(`${wsBase}/v1/devices/${id}/screen`, { headers: { cookie, origin } });

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: url });
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, MIGRATIONS_DIR);
    const op = await createUser(db, masterKey, { username: "colleague", password: "another long pass", role: "operator" });
    const own = await createUser(db, masterKey, { username: "owner", password: "correct horse battery", role: "owner" });
    await db.query(`INSERT INTO host(id, name, os, agent_version) VALUES ('mac1','Mac','darwin','t')`);
    await db.query(`INSERT INTO device(id, serial, host_id, name, state, adb_state) VALUES ($1,'emulator-5554','mac1','Pixel','online','device'), ($2,'R58','mac1','Old','offline',NULL)`, [DEV, OFF]);
    app = buildApp({ db, agentToken: AGENT, masterKey, gatePrivateKey: gate.privateKey, dataDir: mkdtempSync(path.join(os.tmpdir(), "pfo-data-")), allowedOrigins: [ORIGIN] });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as { port: number }).port;
    base = `http://127.0.0.1:${port}`;
    wsBase = `ws://127.0.0.1:${port}`;
    const login = async (username: string, password: string, secret: string) => {
      const r = await fetch(`${base}/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password, totp: codeAt(secret, 0) }) });
      return r.headers.get("set-cookie")!.split(";")[0]!;
    };
    cookie = await login("colleague", "another long pass", op.secret);
    ownerCookie = await login("owner", "correct horse battery", own.secret);
    agent = new WebSocket(`${wsBase}/v1/agent/ws`, { headers: agentHeaders });
    agentIn = inbox(agent);
    await open(agent);
  });
  afterAll(async () => { agent?.close(); await app?.close(); await db?.end(); });

  it("pushes a queued action to the agent immediately, signed, with the serial", async () => {
    const t0 = Date.now();
    const r = await http("POST", "/v1/actions", { action: { type: "reboot", deviceId: DEV } });
    expect(r.body).toMatchObject({ decision: "allow", status: "queued" });
    const msg = await agentIn.next((m) => m.t === "actions");
    expect(Date.now() - t0).toBeLessThan(1000);
    const env = msg.actions[0] as SignedAction & { serial: string };
    expect(env.serial).toBe("emulator-5554");
    expect(verifySignedAction(env, gate.publicKey).ok).toBe(true);
    agent.send(JSON.stringify({ t: "result", id: env.id, ok: true, detail: "reboot sent", timing: { via: "adb", agentMs: 12 } }));
    await new Promise((r) => setTimeout(r, 100));
    const row = (await db.query(`SELECT status, result FROM action WHERE id=$1`, [env.id])).rows[0];
    expect(row.status).toBe("done");
    expect(row.result.serverMs).toBeGreaterThan(0);
  });

  it("Gate refuses unknown and disconnected devices and unknown APKs", async () => {
    expect((await http("POST", "/v1/actions", { action: { type: "reboot", deviceId: "nope" } })).body.reason).toMatch(/unknown device/);
    expect((await http("POST", "/v1/actions", { action: { type: "input", deviceId: OFF, input: { kind: "key", keycode: 4 } } })).body.reason).toMatch(/not connected/);
    expect((await http("POST", "/v1/actions", { action: { type: "install_apk", deviceId: DEV, apkSha256: "e".repeat(64) } })).body.reason).toMatch(/APK/);
  });

  it("screen: rejects foreign origins and unauthenticated viewers", async () => {
    const bad = viewer(DEV, "https://evil.example");
    await expect(open(bad)).rejects.toThrow(/403/);
    const anon = new WebSocket(`${wsBase}/v1/devices/${DEV}/screen`, { headers: { origin: ORIGIN } });
    await expect(open(anon)).rejects.toThrow(/401/);
    const off = viewer(OFF);
    const offIn = inbox(off);
    expect(await offIn.next((m) => m.t === "status")).toMatchObject({ state: "error", reason: "телефон не на связи" });
  });

  it("relays video to viewers, input goes through Gate to the agent and back, text is not logged", async () => {
    const v1 = viewer();
    const in1 = inbox(v1);
    await open(v1);
    expect(await in1.next((m) => m.t === "status")).toMatchObject({ state: "starting" });
    const start = await agentIn.next((m) => m.t === "stream_start");
    expect(start).toMatchObject({ serial: "emulator-5554", params: { maxSize: 1024, maxFps: 30 } });

    const up = new WebSocket(`${wsBase}/v1/agent/stream/${start.sid}`, { headers: agentHeaders });
    await open(up);
    const session = Buffer.from([PKT.SESSION, 0, 0, 2, 0x1c, 0, 0, 3, 0xc0]); // 540x960
    const config = Buffer.from([PKT.CONFIG, 0, 0, 0, 1, 0x67]);
    const key = Buffer.concat([Buffer.from([PKT.KEY, 0, 0, 0, 0, 0, 0, 0, 0]), Buffer.from([0, 0, 0, 1, 0x65])]);
    const delta = Buffer.concat([Buffer.from([PKT.DELTA, 0, 0, 0, 0, 0, 0, 0, 1]), Buffer.from([0, 0, 0, 1, 0x41])]);
    for (const b of [session, config, key, delta]) up.send(b);
    expect(await in1.next((m) => m.t === "status")).toMatchObject({ state: "live" });
    for (const t of [PKT.SESSION, PKT.CONFIG, PKT.KEY, PKT.DELTA]) await in1.next((m) => Buffer.isBuffer(m) && m[0] === t);

    // второй зритель получает кэш SESSION+CONFIG и ждёт ключевой кадр (дельты до него не шлём)
    const v2 = viewer();
    const in2 = inbox(v2);
    await open(v2);
    await in2.next((m) => Buffer.isBuffer(m) && m[0] === PKT.SESSION);
    await in2.next((m) => Buffer.isBuffer(m) && m[0] === PKT.CONFIG);
    up.send(delta);
    up.send(key);
    const first = await in2.next((m) => Buffer.isBuffer(m) && (m[0] === PKT.KEY || m[0] === PKT.DELTA));
    expect(first[0]).toBe(PKT.KEY);

    // ввод: viewer → Gate → агент → результат → viewer
    v1.send(JSON.stringify({ t: "input", rid: 7, input: { kind: "tap", x: 270, y: 480, frame: { w: 540, h: 960 } } }));
    expect(await in1.next((m) => m.t === "input_ack")).toMatchObject({ rid: 7, decision: "allow" });
    const pushed = await agentIn.next((m) => m.t === "actions");
    const env = pushed.actions[0];
    expect(env.action).toMatchObject({ type: "input", deviceId: DEV, input: { kind: "tap", x: 270, y: 480 } });
    agent.send(JSON.stringify({ t: "result", id: env.id, ok: true, detail: "tap", timing: { via: "scrcpy", agentMs: 3 } }));
    const done = await in1.next((m) => m.t === "input_done");
    expect(done).toMatchObject({ rid: 7, ok: true, via: "scrcpy", agentMs: 3 });
    expect(done.serverMs).toBeGreaterThan(0);
    expect(done.serverMs).toBeLessThan(300);

    v1.send(JSON.stringify({ t: "input", rid: 8, input: { kind: "text", text: "my-secret-pass" } }));
    await in1.next((m) => m.t === "input_ack");
    const t = (await agentIn.next((m) => m.t === "actions")).actions[0];
    expect(t.action.input.text).toBe("my-secret-pass"); // агенту — как есть, подписано
    agent.send(JSON.stringify({ t: "result", id: t.id, ok: true, detail: "text 14 chars" }));
    await in1.next((m) => m.t === "input_done");
    const leaked = await db.query(`SELECT count(*)::int AS n FROM event WHERE payload::text LIKE '%my-secret-pass%'`);
    expect(leaked.rows[0].n).toBe(0);
    const stored = await db.query(`SELECT params FROM action WHERE id=$1`, [t.id]);
    expect(stored.rows[0].params.input.text).toBe("[скрыто, 14 симв.]");

    // все зрители ушли → через 3 с агенту stream_stop
    v1.close();
    v2.close();
    const stop = await agentIn.next((m) => m.t === "stream_stop", 5000);
    expect(stop.sid).toBe(start.sid);
    const audit = await db.query(`SELECT type, count(*)::int n FROM event WHERE type LIKE 'screen.%' GROUP BY type ORDER BY type`);
    expect(audit.rows).toEqual([{ type: "screen.closed", n: 2 }, { type: "screen.opened", n: 2 }]);
    up.close();
  });

  it("a stale tap is never delivered later", async () => {
    agent.close();
    await new Promise((r) => setTimeout(r, 100));
    const r = await http("POST", "/v1/actions", { action: { type: "input", deviceId: DEV, input: { kind: "key", keycode: 3 } } });
    await db.query(`UPDATE action SET created_at = now() - interval '20 seconds' WHERE id=$1`, [r.body.id]);
    expect(await expireActions(db)).toBeGreaterThanOrEqual(1);
    expect((await db.query(`SELECT status FROM action WHERE id=$1`, [r.body.id])).rows[0].status).toBe("failed");
    agent = new WebSocket(`${wsBase}/v1/agent/ws`, { headers: agentHeaders });
    agentIn = inbox(agent);
    await open(agent);
    await new Promise((r) => setTimeout(r, 200));
    expect(agentIn.items.filter((m: any) => m.t === "actions")).toHaveLength(0);
  });

  it("APK: upload checks zip, manifest and signature; install needs approval; agent downloads the exact file", async () => {
    const up = (body: Buffer, headers: Record<string, string> = { "x-pfo-upload": "1", "content-type": "application/octet-stream", "x-file-name": "app.apk" }) =>
      http("POST", "/v1/apks", body, cookie, headers);
    expect((await up(buildApk({ v2: true }), { "content-type": "application/octet-stream" })).status).toBe(415); // без заголовка — как CSRF
    expect((await up(Buffer.from("not a zip"))).body.error).toMatch(/не ZIP/);
    expect((await up(buildApk())).body.error).toMatch(/не подписан/);
    const apk = buildApk({ v2: true, pkg: "com.example.app", versionName: "1.2.3" });
    const ok = await up(apk);
    expect(ok.body).toMatchObject({ package: "com.example.app", versionCode: 42, versionName: "1.2.3", signature: "v2+" });
    const sha = ok.body.sha256;
    expect((await http("GET", "/v1/apks")).body.apks[0]).toMatchObject({ sha256: sha, package: "com.example.app" });

    const req = await http("POST", "/v1/actions", { action: { type: "install_apk", deviceId: DEV, apkSha256: sha } });
    expect(req.body).toMatchObject({ decision: "needs_approval" });
    expect((await http("GET", "/v1/actions?status=awaiting_approval")).body.actions[0].params.apkSha256).toBe(sha);
    await http("POST", `/v1/actions/${req.body.id}/approve`, {}, ownerCookie);
    const pushed = await agentIn.next((m) => m.t === "actions");
    expect(pushed.actions[0].action).toMatchObject({ type: "install_apk", apkSha256: sha });

    expect((await fetch(`${base}/v1/agent/apks/${sha}`)).status).toBe(401);
    const file = Buffer.from(await (await fetch(`${base}/v1/agent/apks/${sha}`, { headers: agentHeaders })).arrayBuffer());
    expect(file.equals(apk)).toBe(true);
  });

  it("reports input latency per path", async () => {
    const m = (await http("GET", "/v1/metrics/input-latency?minutes=60")).body;
    expect(m.targetMs).toBe(300);
    expect(m.byPath.find((r: { via: string }) => r.via === "scrcpy")?.n).toBe(1);
  });
});
