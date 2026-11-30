import { randomBytes } from "node:crypto";
import { authenticator } from "otplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateGateKeys } from "@pfo/shared";
import { buildApp } from "../src/app.js";
import { createUser } from "../src/auth.js";
import { sweepSilentHosts } from "../src/devices.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";

const url = process.env.TEST_DATABASE_URL;
const AGENT = "b".repeat(40);
const masterKey = randomBytes(32).toString("base64");
const agentHdr = { authorization: `Bearer ${AGENT}` };

function codeAt(secret: string, stepOffset: number) {
  const t = (Math.floor(Date.now() / 30000) + stepOffset) * 30000;
  authenticator.options = { step: 30, window: 0, epoch: t };
  const c = authenticator.generate(secret);
  authenticator.options = { step: 30, window: 1 };
  return c;
}

const FULL = { polled: ["battery", "thermal", "net", "mem", "disk"], batteryPct: 87, charging: true, tempC: 31, net: "wifi", memFreeMb: 1500, diskFreeMb: 70000 };
const FAST = { polled: ["battery", "thermal", "net"], batteryPct: 86, charging: true, tempC: 32, net: "wifi" };
const emu = (sample?: object, adbState = "device") => ({
  serial: "emulator-5554", adbState, props: { model: "sdk_gphone64", android: "14" }, ...(sample ? { sample } : {}),
});

describe.skipIf(!url)("M2: registry and telemetry", () => {
  let db: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let own: Record<string, string>;
  let op: Record<string, string>;
  let deviceId = "";
  let groupId = "";

  const beat = (devices: object[], extra: object = {}, hostId = "mac1") =>
    app.inject({ method: "POST", url: "/v1/agent/heartbeat", headers: agentHdr,
      payload: { hostId, hostName: "MacBook", os: "darwin", agentVersion: "0.2.0", devices, ...extra } });
  const get = (path: string, cookies = op) => app.inject({ method: "GET", url: path, cookies }).then((r) => ({ status: r.statusCode, body: r.json() }));
  const post = (path: string, payload: object, cookies = op) =>
    app.inject({ method: "POST", url: path, payload, cookies }).then((r) => ({ status: r.statusCode, body: r.json() }));
  const device = async () => (await get(`/v1/devices/${deviceId}`)).body.device;
  const stateEvents = async () => (await db.query(`SELECT payload FROM event WHERE type='device.state_changed' ORDER BY id`)).rows.map((r) => r.payload.to);

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: url });
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, MIGRATIONS_DIR);
    const o = await createUser(db, masterKey, { username: "owner", password: "correct horse battery", role: "owner" });
    const p = await createUser(db, masterKey, { username: "colleague", password: "another long pass", role: "operator" });
    app = buildApp({ db, agentToken: AGENT, masterKey, gatePrivateKey: generateGateKeys().privateKey });
    const login = async (username: string, password: string, secret: string) => {
      const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password, totp: codeAt(secret, 0) } });
      return { pfo_session: r.cookies.find((c) => c.name === "pfo_session")!.value };
    };
    own = await login("owner", "correct horse battery", o.secret);
    op = await login("colleague", "another long pass", p.secret);
  });
  afterAll(async () => { await app?.close(); await db?.end(); });

  it("registry needs a session; heartbeat needs the agent token", async () => {
    expect((await app.inject({ method: "GET", url: "/v1/devices" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/v1/agent/heartbeat", payload: {} })).statusCode).toBe(401);
    expect((await beat([{ serial: "x", adbState: "device", sample: { polled: ["battery"], batteryPct: 900 } }])).statusCode).toBe(400);
  });

  it("an unauthorized phone shows up asking to confirm USB debugging, then waits for enrollment", async () => {
    await beat([emu(undefined, "unauthorized")]);
    const list = (await get("/v1/devices")).body.devices;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ serial: "emulator-5554", state: "unauthorized" });
    deviceId = list[0].id;

    await beat([emu(FULL)]);
    const d = await device();
    expect(d).toMatchObject({ state: "pending_enroll", model: "sdk_gphone64", android: "14", name: null });
    const ev = await db.query(`SELECT count(*)::int AS n FROM event WHERE type='device.discovered'`);
    expect(ev.rows[0].n).toBe(1);
  });

  it("does not enroll by itself; enrollment needs a name and an existing group", async () => {
    await beat([emu(FAST)]);
    expect((await device()).state).toBe("pending_enroll");
    expect((await post(`/v1/devices/${deviceId}/enroll`, { name: "Pixel 1", groupIds: [] })).status).toBe(400);
    expect((await post(`/v1/devices/${deviceId}/enroll`, { name: "Pixel 1", groupIds: ["7b0c6a4e-1f7e-4a77-9b39-3d2a7b9d1e11"] })).status).toBe(400);

    const g = await post("/v1/groups", { name: "Стойка A" });
    expect(g.status).toBe(200);
    groupId = g.body.id;
    expect((await post("/v1/groups", { name: "стойка a" })).status).toBe(409);

    const r = await post(`/v1/devices/${deviceId}/enroll`, { name: "Pixel 1", groupIds: [groupId], tags: ["TikTok", "test", "test"] });
    expect(r).toMatchObject({ status: 200, body: { state: "online" } });
    const d = await device();
    expect(d).toMatchObject({ name: "Pixel 1", tags: ["tiktok", "test"], groups: [{ id: groupId, name: "Стойка A" }] });
    expect((await post(`/v1/devices/${deviceId}/enroll`, { name: "Again", groupIds: [groupId] })).status).toBe(409);
    const audit = await db.query(`SELECT is_audit FROM event WHERE type='device.enrolled'`);
    expect(audit.rows[0].is_audit).toBe(true);
  });

  it("shows fresh telemetry with timestamps", async () => {
    const t = (await device()).telemetry;
    expect(t.snapshot).toEqual({ batteryPct: 86, charging: true, tempC: 32, net: "wifi", memFreeMb: 1500, diskFreeMb: 70000, appsMissing: null });
    expect(t.metrics.battery.ok).toBe(true);
    expect(Date.now() - Date.parse(t.metrics.battery.at)).toBeLessThan(60_000);
  });

  it("a failed poll is 'no data', and stale values are never returned as current", async () => {
    await beat([emu({ polled: ["battery"], batteryPct: null, charging: null })]);
    let t = (await device()).telemetry;
    expect(t.snapshot.batteryPct).toBeNull();
    expect(t.metrics.battery.ok).toBe(false);

    // Состарим все замеры на 2 минуты: быстрые метрики (свежесть 90 с) должны пропасть, медленные (15 мин) — остаться.
    await db.query(`UPDATE telemetry SET ts = ts - interval '2 minutes'`);
    t = (await device()).telemetry;
    expect(t.snapshot).toMatchObject({ batteryPct: null, tempC: null, net: null, memFreeMb: 1500, diskFreeMb: 70000 });
    expect(t.metrics.net).toBeNull();
  });

  it("unplugged cable → offline on the next heartbeat; plugged back → online", async () => {
    await beat([emu(FAST)]);
    await beat([]);
    let d = await device();
    expect(d).toMatchObject({ state: "offline", stateReason: "пропал из adb" });
    expect(d.telemetry.snapshot.batteryPct).toBeNull(); // у отключённого нет «текущих» цифр
    await beat([emu(FAST)]);
    d = await device();
    expect(d).toMatchObject({ state: "online", stateReason: "снова на связи" });
  });

  it("repeated identical heartbeats don't create duplicate events", async () => {
    const before = (await stateEvents()).length;
    for (let i = 0; i < 3; i++) await beat([emu(FAST)]);
    expect((await stateEvents()).length).toBe(before);
  });

  it("overheating → degraded with a reason; recovery uses hysteresis", async () => {
    await beat([emu({ ...FAST, tempC: 47.5 })]);
    expect(await device()).toMatchObject({ state: "degraded", stateReason: "перегрев 47.5°C" });
    await beat([emu({ ...FAST, tempC: 44 })]);
    expect((await device()).state).toBe("degraded");
    await beat([emu({ ...FAST, tempC: 40 })]);
    expect((await device()).state).toBe("online");
  });

  it("adb failing on the host is reported as such", async () => {
    await beat([], { adbOk: false });
    expect(await device()).toMatchObject({ state: "offline", stateReason: "adb на хосте не отвечает" });
    await beat([emu(FAST)]);
    expect((await device()).state).toBe("online");
  });

  it("a silent host (agent dead, laptop asleep) takes its devices offline once", async () => {
    await db.query(`UPDATE host SET last_seen = now() - interval '50 seconds'`);
    expect(await sweepSilentHosts(db)).toBe(1);
    expect(await sweepSilentHosts(db)).toBe(0);
    expect(await device()).toMatchObject({ state: "offline", stateReason: "агент хоста не на связи" });
    const hosts = (await get("/v1/hosts")).body.hosts;
    expect(hosts[0].silent_since).not.toBeNull();
    const silentEvents = await db.query(`SELECT count(*)::int AS n FROM event WHERE type='host.silent'`);
    expect(silentEvents.rows[0].n).toBe(1);

    await beat([emu(FAST)]);
    expect((await device()).state).toBe("online");
    expect((await get("/v1/hosts")).body.hosts[0].silent_since).toBeNull();
  });

  it("maintenance is manual and survives heartbeats; only the owner retires", async () => {
    expect((await post(`/v1/devices/${deviceId}/transition`, { to: "maintenance" })).body.state).toBe("maintenance");
    await beat([]);
    expect((await device()).state).toBe("maintenance");
    expect((await post(`/v1/devices/${deviceId}/transition`, { to: "in_service" })).body.state).toBe("offline");
    await beat([emu(FAST)]);
    expect((await device()).state).toBe("online");

    expect((await post(`/v1/devices/${deviceId}/transition`, { to: "retire" })).status).toBe(403);
    expect((await post(`/v1/groups/${groupId}/delete`, {})).status).toBe(403);
  });

  it("edits names, tags and groups; names stay unique among active devices", async () => {
    await beat([emu(FAST), { serial: "R58M", adbState: "device" }]);
    const other = (await get("/v1/devices?state=pending_enroll")).body.devices[0];
    expect(other.serial).toBe("R58M");
    expect((await post(`/v1/devices/${other.id}/enroll`, { name: "pixel 1", groupIds: [groupId] })).status).toBe(409);
    expect((await post(`/v1/devices/${other.id}/enroll`, { name: "Pixel 2", groupIds: [groupId], tags: ["box"] })).status).toBe(200);

    expect((await post(`/v1/devices/${deviceId}`, { tags: ["main"] })).status).toBe(200);
    expect((await get("/v1/devices?tag=main")).body.devices.map((d: { id: string }) => d.id)).toEqual([deviceId]);
    expect((await get(`/v1/devices?group=${groupId}`)).body.devices).toHaveLength(2);
    expect((await get("/v1/devices?state=bogus")).status).toBe(400);
  });

  it("owner retires a device and deletes a group; the device leaves the default list", async () => {
    expect((await post(`/v1/devices/${deviceId}/transition`, { to: "retire" }, own)).body.state).toBe("retired");
    await beat([emu(FAST)]);
    expect((await device()).state).toBe("retired");
    expect((await get("/v1/devices")).body.devices.map((d: { serial: string }) => d.serial)).toEqual(["R58M"]);
    expect((await get("/v1/devices?retired=1")).body.devices).toHaveLength(2);
    expect((await post(`/v1/groups/${groupId}/delete`, {}, own)).status).toBe(200);
    expect((await device()).groups).toEqual([]);
  });

  it("serves history for charts and the event feed", async () => {
    const s = (await get(`/v1/devices/${deviceId}/telemetry?hours=1`)).body;
    expect(s.bucketSec).toBe(30);
    expect(s.points.length).toBeGreaterThan(0);
    expect(s.points[0]).toHaveProperty("battery_pct");
    const feed = (await get(`/v1/events?type=device.&device=${deviceId}&limit=500`)).body.events;
    expect(feed.length).toBeGreaterThan(5);
    expect(feed[0].id).toBeGreaterThan(feed[1].id);
  });

  it("retention rolls raw telemetry older than 30 days into hourly aggregates and drops the partition", async () => {
    await db.query(`CREATE TABLE telemetry_p20000101 PARTITION OF telemetry FOR VALUES FROM ('2000-01-01 00:00Z') TO ('2000-01-02 00:00Z')`);
    await db.query(
      `INSERT INTO telemetry(device_id, ts, polled, battery_pct, temp_c, net) VALUES
         ($1, '2000-01-01 10:05Z', '{battery,thermal,net}', 80, 30, 'wifi'),
         ($1, '2000-01-01 10:35Z', '{battery,thermal,net}', 70, 36, 'none')`,
      [deviceId],
    );
    expect((await db.query(`SELECT telemetry_retention() AS n`)).rows[0].n).toBe(1);
    expect((await db.query(`SELECT to_regclass('telemetry_p20000101') AS t`)).rows[0].t).toBeNull();
    const h = (await db.query(`SELECT samples, battery_avg, battery_min, temp_max, net_none FROM telemetry_hourly`)).rows;
    expect(h).toEqual([{ samples: 2, battery_avg: 75, battery_min: 70, temp_max: 36, net_none: 1 }]);
    expect((await db.query(`SELECT telemetry_ensure_partitions() AS n`)).rows[0].n).toBe(0); // идемпотентно
  });
});
