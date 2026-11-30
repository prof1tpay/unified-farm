import { randomBytes, randomUUID } from "node:crypto";
import { authenticator } from "otplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateGateKeys } from "@pfo/shared";
import { buildApp } from "../src/app.js";
import { createUser } from "../src/auth.js";
import { openIncident } from "../src/incidents.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";
import { Vault } from "../src/vault.js";
import { fakeLlm } from "./fakes.js";

const url = process.env.TEST_DATABASE_URL;
const masterKey = randomBytes(32).toString("base64");
const DEV = "dddddddd-1111-4000-8000-000000000001";

function codeAt(secret: string, stepOffset: number) {
  const t = (Math.floor(Date.now() / 30000) + stepOffset) * 30000;
  authenticator.options = { step: 30, window: 0, epoch: t };
  const c = authenticator.generate(secret);
  authenticator.options = { step: 30, window: 1 };
  return c;
}

describe.skipIf(!url)("M7: pulse, search, decision traces, auto triage", { timeout: 30_000 }, () => {
  let db: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let op: Record<string, string>;
  let own: Record<string, string>;
  const llm = fakeLlm();
  const http = (method: string, u: string, payload?: object, cookies = op) =>
    app.inject({ method: method as "GET", url: u, payload, cookies }).then((r) => ({ status: r.statusCode, body: r.json() }));
  const D = () => `D-${DEV.replace(/-/g, "").slice(0, 8)}`;

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: url });
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, MIGRATIONS_DIR);
    const o = await createUser(db, masterKey, { username: "owner", password: "correct horse battery", role: "owner" });
    const p = await createUser(db, masterKey, { username: "colleague", password: "another long pass", role: "operator" });
    await db.query(`INSERT INTO host(id, name, os, agent_version) VALUES ('mac1','MacBook','darwin','t')`);
    await db.query(`INSERT INTO device(id, serial, host_id, name, state, adb_state) VALUES ($1,'S1','mac1','Pixel 50%','online','device')`, [DEV]);
    await db.query(`INSERT INTO apk(sha256, package, size, signature, file_name) VALUES ($1,'com.example',1,'v2+','x.apk')`, ["a".repeat(64)]);
    app = buildApp({ db, agentToken: "h".repeat(40), masterKey, gatePrivateKey: generateGateKeys().privateKey, vault: await Vault.create(await Vault.generateKey()), llmFetch: llm.fetch });
    const login = async (username: string, password: string, secret: string) => {
      const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password, totp: codeAt(secret, -1) } });
      return { pfo_session: r.cookies.find((c) => c.name === "pfo_session")!.value };
    };
    op = await login("colleague", "another long pass", p.secret);
    own = await login("owner", "correct horse battery", o.secret);
    await http("POST", "/v1/secrets", { ownerType: "system", ownerId: "llm:deepseek", kind: "api_key", value: "sk-x" }, own);
    await http("POST", "/v1/accounts", { platform: "tiktok", handle: "farm_100%", deviceId: DEV });
  });
  afterAll(async () => { await app?.close(); await db?.end(); });

  it("the Chief triages new incidents by itself: cheap model, threshold, per-hour limit, and its proposal goes to the Gate", async () => {
    const chief = app.pfo.chief;
    expect(await chief.triageNew()).toBe(0); // первый запуск — только курсор, старое не разбираем
    llm.respond(() => ({ status: 200, content: JSON.stringify({ answer: `Переподключить [${D()}].`, citations: [D()], proposals: [{ type: "reconnect", device: D(), reason: "пропал" }] }) }));
    await openIncident(db, { rule: "t", severity: "low", title: "мелочь", dedupKey: "m7:low", deviceId: DEV });
    const inc = await openIncident(db, { rule: "device_offline", severity: "high", title: "Pixel пропал", dedupKey: "m7:high", deviceId: DEV });
    expect(await chief.triageNew()).toBe(1); // low ниже порога (medium) — пропущен
    expect(llm.calls.at(-1)!.body.model).toBe("deepseek-v4-flash");
    const adv = (await db.query(`SELECT trigger, channel, incident_id, proposed_actions FROM advice`)).rows[0];
    expect(adv).toMatchObject({ trigger: "auto", channel: "system", incident_id: inc.id });
    expect(adv.proposed_actions[0]).toMatchObject({ decision: "allow" });
    expect((await db.query(`SELECT actor FROM action WHERE id=$1`, [adv.proposed_actions[0].actionId])).rows[0].actor).toMatch(/^chief:/);

    await http("POST", "/v1/settings/chief", { summaryTime: "09:00", weeklyReport: true, weeklyDay: 1, autoTriage: true, triageMinSeverity: "medium", triageMaxPerHour: 1 }, own);
    await openIncident(db, { rule: "t", severity: "medium", title: "второй", dedupKey: "m7:m2", deviceId: DEV });
    expect(await chief.triageNew()).toBe(0);
    expect((await db.query(`SELECT payload FROM event WHERE type='chief.triage_skipped'`)).rows[0].payload.why).toBe("лимит разборов в час");
    await http("POST", "/v1/settings/chief", { summaryTime: "09:00", weeklyReport: true, weeklyDay: 1, autoTriage: false, triageMinSeverity: "medium", triageMaxPerHour: 6 }, own);
    await openIncident(db, { rule: "t", severity: "high", title: "третий", dedupKey: "m7:m3", deviceId: DEV });
    const calls = llm.calls.length;
    expect(await chief.triageNew()).toBe(0);
    expect(llm.calls.length).toBe(calls);
  });

  it("pulse: 'thinking' only while a real model call is in flight; counters from the database", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = llm.fetch;
    (app.pfo.router as unknown as { http: typeof fetch }).http = (async (u: string, init: RequestInit) => { await gate; return slow(u, init); }) as typeof fetch;
    llm.respond(() => ({ status: 200, content: JSON.stringify({ answer: "не знаю", citations: [], proposals: [] }) }));
    expect((await http("GET", "/v1/pulse")).body.chief.thinking).toBe(false);
    const pending = http("POST", "/v1/chief/chat", { text: "медленный вопрос" });
    await new Promise((r) => setTimeout(r, 150));
    const during = (await http("GET", "/v1/pulse")).body;
    expect(during.chief.thinking).toBe(true);
    release();
    await pending;
    const after = (await http("GET", "/v1/pulse")).body;
    expect(after.chief.thinking).toBe(false);
    expect(after.incidents).toMatchObject({ open: 4, high: 2 });
    expect(after.devices).toMatchObject({ online: 1, total: 1, problem: 0 });
    expect(after.hosts[0]).toMatchObject({ name: "MacBook", online: true });
    expect(after.lastAdvice).toMatchObject({ kind: "chat", trigger: "user" });
    (app.pfo.router as unknown as { http: typeof fetch }).http = slow;
  });

  it("search for Cmd+K: devices, accounts, incidents; % is literal", async () => {
    const r = (await http("GET", "/v1/search?q=50%25")).body;
    expect(r.devices.map((d: { label: string }) => d.label)).toEqual(["Pixel 50%"]);
    expect((await http("GET", "/v1/search?q=100%25")).body.accounts[0].label).toBe("farm_100%");
    expect((await http("GET", "/v1/search?q=%25%25")).body.devices).toEqual([]); // «%%» — не «всё подряд»
    expect((await http("GET", "/v1/search?q=Pixel")).body.incidents.map((i: { label: string }) => i.label)).toContain("Pixel пропал");
    expect((await http("GET", "/v1/search?q=x")).status).toBe(400);
  });

  it("decision traces: source → Chief → Gate → human → agent, only from real records", async () => {
    llm.respond(() => ({ status: 200, content: JSON.stringify({ answer: `Обновить APK [${D()}].`, citations: [D()], proposals: [{ type: "update_apk", device: D(), apkSha256: "a".repeat(64), reason: "старая версия" }] }) }));
    const chat = (await http("POST", "/v1/chief/chat", { text: "обнови приложение" })).body;
    const actionId = chat.proposals[0].actionId;
    let t = (await http("GET", "/v1/flow/traces?type=chief")).body.traces[0];
    expect(t.source).toMatchObject({ kind: "source", title: "обнови приложение", detail: "colleague" });
    expect(t.middle).toMatchObject({ kind: "chief", title: "deepseek-v4-flash", status: "ok" });
    expect(t.branches[0].nodes.map((n: { kind: string; status: string }) => `${n.kind}:${n.status}`)).toEqual(["gate:pending", "human:pending"]);

    await http("POST", `/v1/actions/${actionId}/approve`, {}, own);
    await db.query(`UPDATE action SET status='done', result='{"detail":"installed"}' WHERE id=$1`, [actionId]);
    t = (await http("GET", "/v1/flow/traces?type=chief")).body.traces[0];
    expect(t.branches[0].nodes.map((n: { kind: string; status: string; title: string }) => `${n.kind}:${n.status}:${n.title}`))
      .toEqual(["gate:pending:update_apk", "human:ok:owner", "agent:ok:done"]);

    // автоматика: причина → попытки → итог со ссылкой на инцидент
    const a1 = (await http("POST", "/v1/actions", { action: { type: "reconnect", deviceId: DEV } })).body.id;
    await db.query(
      `INSERT INTO runbook_run(id, key, runbook, device_id, reason, status, attempts, finished_at) VALUES ($1,'k','reconnect',$2,'телефон не на связи','escalated',$3, now())`,
      [randomUUID(), DEV, JSON.stringify([{ at: new Date().toISOString(), action: "reconnect", actionId: a1, decision: "allow", reason: "policy allows" }])],
    );
    const rt = (await http("GET", "/v1/flow/traces?type=runbook")).body.traces[0];
    expect(rt.source).toMatchObject({ title: "Pixel 50%", detail: "телефон не на связи" });
    expect(rt.middle).toBeNull();
    expect(rt.branches.at(-1).nodes[0]).toMatchObject({ status: "error", meta: { outcome: "escalated" } });
  });

  it("schema counters: requests to the Chief by source, Gate decisions by actor, human approvals, results", async () => {
    const s = (await http("GET", "/v1/flow/stats?hours=24")).body;
    expect(s.edges.rulesToChief).toBe(1);
    expect(s.edges.operatorToChief).toBe(2);
    expect(s.edges.chiefToGate).toBe(2);
    expect(s.edges.gateToHuman).toBe(1);
    expect(s.edges.humanToAgent).toBe(1);
    expect(s.edges.agentDone).toBe(1);
    expect(s.edges.agentToRules).toBe(4);
    expect(s.lastActivity.chief).toBeTruthy();
  });
});
