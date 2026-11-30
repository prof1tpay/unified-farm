import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { ActionTiming, DEVICE_STATES, DeviceNameSchema, FromViewer, GroupNameSchema, HeartbeatSchema, MANUAL_TARGETS, MAX_WATCHED, PackageNameSchema, TagSchema, type ToViewer } from "@pfo/shared";
import { listSwitches, setSwitch, SWITCHES } from "./emergency.js";
import { attachFile, getIncident, INCIDENT_FILE, listIncidents, resolveById } from "./incidents.js";
import { ApkError, inspectApkFile } from "./apk.js";
import {
  AccountInput, AccountPatch, ACCOUNT_STATUSES, createAccount, createSim, deleteAccount, deleteSecret, deleteSim, getAccount,
  listAccounts, listSims, listSystemSecrets, PLATFORMS, putSecret, revealSecret, SecretInput, SimInput, SimPatch, updateAccount, updateSim,
} from "./accounts.js";
import type { Vault } from "./vault.js";
import { Chief } from "./chief.js";
import { ModelRouter, readSystemSecret } from "./llm.js";
import { getSetting, putSetting } from "./settings.js";
import { TelegramService } from "./telegram.js";
import { agentMemory, flowStats, pulse, search, traces } from "./flow.js";
import { Backups, generateBackupKey } from "./backup.js";
import { BackupSettings } from "./settings.js";
import type { Switch } from "./emergency.js";
import { AgentHub, ScreenHub, type ResultEvent } from "./hub.js";
import { checkTotp, createUser, login, logout, revokeAllSessions, userFromToken, type User } from "./auth.js";
import { ACTOR_JOIN_SQL, ACTOR_NAME_SQL, appendEvent } from "./events.js";
import { decideAction, dispatchQueued, recordResult, submitAction } from "./gate.js";
import {
  createGroup, deleteGroup, enrollDevice, getDevice, listDevices, listGroups, listHosts, processHeartbeat,
  renameGroup, setState, telemetrySeries, transitionDevice, updateDevice, type Result,
} from "./devices.js";

const Uuid = z.string().uuid();
const Enroll = z.object({
  name: DeviceNameSchema,
  groupIds: z.array(Uuid).min(1).max(50),
  tags: z.array(TagSchema).max(30).default([]),
});
const Watched = z.array(PackageNameSchema).max(MAX_WATCHED);
const UpdateDevice = z.object({
  name: DeviceNameSchema.optional(),
  tags: z.array(TagSchema).max(30).optional(),
  groupIds: z.array(Uuid).max(50).optional(),
  watchedPackages: Watched.optional(),
});
const IncidentsQuery = z.object({ status: z.enum(["open", "resolved", "all"]).default("open"), device: Uuid.optional() });
const ResolveBody = z.object({ note: z.string().trim().min(1).max(500) });
const EmergencyBody = z.object({ name: z.enum(SWITCHES), active: z.boolean(), reason: z.string().trim().max(300).default("") });
const FileKind = z.enum(["screenshot", "logcat"]);
const MAX_DOSSIER_FILE = 10 * 1024 * 1024;
const Transition = z.object({ to: z.enum(MANUAL_TARGETS) });
const GroupBody = z.object({ name: GroupNameSchema });
const DeviceQuery = z.object({
  state: z.enum(DEVICE_STATES).optional(),
  tag: TagSchema.optional(),
  group: Uuid.optional(),
  retired: z.enum(["0", "1"]).default("0"),
});
const SeriesQuery = z.object({ hours: z.coerce.number().int().min(1).max(720).default(24) });
const EventsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  before: z.coerce.number().int().positive().optional(),
  type: z.string().regex(/^[a-z_.]{1,64}$/).optional(),
  device: z.string().max(64).optional(),
});
const Login = z.object({ username: z.string().max(64), password: z.string().max(256), totp: z.string().max(6) });
const Decide = z.object({ totp: z.string().max(6).optional() });
const NewUser = z.object({ username: z.string().regex(/^[a-z0-9_.-]{3,32}$/), password: z.string().min(12).max(256) });
const Result = z.object({ ok: z.boolean(), detail: z.string().max(5000).default(""), timing: ActionTiming.optional() });
const ActionsQuery = z.object({ status: z.enum(["awaiting_approval", "queued", "sent", "done", "failed", "rejected", "denied"]).optional() });
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
const MAX_APK_BYTES = 300 * 1024 * 1024;

const COOKIE = "pfo_session";

export interface AppOptions {
  db: pg.Pool; agentToken: string; masterKey: string; gatePrivateKey: string; secureCookie?: boolean;
  /** Куда класть APK. */
  dataDir?: string;
  /** Origin, с которых браузер может открыть WebSocket экрана (защита от cross-site WebSocket hijacking). */
  allowedOrigins?: string[];
  maxStreamsPerHost?: number;
  /** Хранилище секретов (M5). Без него маршруты секретов отвечают 503. */
  vault?: Vault;
  /** Куда писать лог (тесты проверяют, что секретов в нём нет). */
  logStream?: NodeJS.WritableStream;
  /** HTTP-клиент для LLM (тесты подставляют фейковый провайдер). */
  llmFetch?: typeof fetch;
  /** Адрес Bot API (тесты — фейковый Telegram). */
  telegramApiRoot?: string;
  /** Запускать ли бота при старте, если токен есть в хранилище. */
  startTelegram?: boolean;
  /** Бэкапы (M8). Без них маршруты /v1/backup отвечают 503. */
  backups?: Backups;
}

export const DEFAULT_ORIGINS = ["http://127.0.0.1:7301", "http://localhost:7301"];

declare module "fastify" {
  interface FastifyRequest { user?: User; hostId?: string }
  interface FastifyInstance { pfo: { chief: Chief; telegram: TelegramService; router: ModelRouter } }
}

function tokenOk(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function buildApp(opts: AppOptions): FastifyInstance {
  const { db } = opts;
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      redact: ["req.headers.authorization", "req.headers.cookie", "req.body.value", "req.body.password", "req.body.totp"],
      ...(opts.logStream ? { stream: opts.logStream } : {}),
    },
    bodyLimit: 1_000_000,
  });
  app.register(cookie);
  app.register(websocket, { options: { maxPayload: 16 * 1024 * 1024 } });
  const agents = new AgentHub(db, opts.gatePrivateKey, app.log);
  const screens = new ScreenHub(db, agents, app.log, opts.maxStreamsPerHost ?? 4);
  app.addHook("onClose", async () => { screens.closeAll(); agents.close(); });
  const dataDir = opts.dataDir ?? path.resolve("data");
  const origins = new Set(opts.allowedOrigins ?? DEFAULT_ORIGINS);
  const uiBase = [...origins][0] ?? "http://127.0.0.1:7301";

  // Побочные эффекты аварийной остановки — одинаково из UI и из Telegram.
  const applyEmergency = (name: Switch, active: boolean) => {
    if (active && (name === "all" || name === "streams")) screens.closeAll("аварийная остановка");
    if (name === "all") agents.broadcast({ t: "halt", on: active });
  };
  const router = new ModelRouter(db, opts.vault, opts.llmFetch ?? fetch);
  const chief = new Chief(db, router);
  const telegram = new TelegramService({ db, chief, onEmergency: applyEmergency, uiBase, apiRoot: opts.telegramApiRoot, log: app.log });
  app.decorate("pfo", { chief, telegram, router });
  const startTelegram = async () => {
    if (!opts.vault) return;
    const token = await readSystemSecret(db, opts.vault, "telegram:bot");
    if (!token) { await telegram.stop(); return; }
    await telegram.start(token).catch((e) => app.log.error({ err: e }, "telegram start failed"));
  };
  if (opts.startTelegram) app.addHook("onReady", async () => { void startTelegram(); });
  app.addHook("onClose", async () => { await telegram.stop(); });

  // CSRF: изменяющие запросы принимаем только как JSON — обычная HTML-форма с чужого сайта так не умеет. Плюс SameSite=Strict.
  // Исключение — загрузка APK: бинарное тело, но с собственным заголовком, который чужой сайт без CORS не пришлёт.
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "POST") return;
    const isUpload = req.url === "/v1/apks" && req.headers["x-pfo-upload"] === "1";
    // Агент ходит с Bearer-токеном в заголовке — браузер с чужого сайта так не может, CSRF тут не применим.
    const isAgent = req.url.startsWith("/v1/agent/") && String(req.headers.authorization ?? "").startsWith("Bearer ");
    if (!isUpload && !isAgent && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
      return reply.code(415).send({ error: "json only" });
    }
  });
  app.addContentTypeParser(["application/vnd.android.package-archive", "application/octet-stream"], (_req, payload, done) => done(null, payload));
  // Заголовки безопасности: ответы API не встраиваются в чужие страницы и не «угадываются» браузером как HTML (logcat — text/plain).
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    return payload;
  });

  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await userFromToken(db, req.cookies[COOKIE]);
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    req.user = user;
  };
  const requireOwner = async (req: FastifyRequest, reply: FastifyReply) => {
    await requireUser(req, reply);
    if (reply.sent) return;
    if (req.user?.role !== "owner") return reply.code(403).send({ error: "owner only" });
  };
  const requireAgent = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!tokenOk(req.headers.authorization, opts.agentToken)) return reply.code(401).send({ error: "unauthorized" });
  };

  app.get("/health", async () => {
    await db.query("SELECT 1");
    return { ok: true };
  });

  // ---- вход ----
  app.post("/v1/auth/login", async (req, reply) => {
    const b = Login.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    const r = await login(db, opts.masterKey, b.data.username, b.data.password, b.data.totp);
    if (!r.ok) return reply.code(r.reason === "locked" ? 423 : 401).send({ error: r.reason });
    reply.setCookie(COOKIE, r.token, { httpOnly: true, sameSite: "strict", secure: opts.secureCookie ?? false, path: "/", maxAge: 12 * 3600 });
    return { user: r.user };
  });
  app.post("/v1/auth/logout", { preHandler: requireUser }, async (req, reply) => {
    await logout(db, req.cookies[COOKIE]!);
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });
  app.get("/v1/me", { preHandler: requireUser }, async (req) => ({ user: req.user }));
  app.post("/v1/auth/revoke-all", { preHandler: requireOwner }, async (req) => {
    await revokeAllSessions(db, req.user!);
    return { ok: true };
  });

  // ---- пользователи: добавлять может только владелец ----
  app.post("/v1/users", { preHandler: requireOwner }, async (req, reply) => {
    const b = NewUser.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    try {
      const u = await createUser(db, opts.masterKey, { ...b.data, role: "operator" });
      await appendEvent(db, { actor: `owner:${req.user!.id}`, type: "user.added", payload: { id: u.id }, audit: true });
      return { id: u.id, otpauth: u.otpauth }; // показывается один раз — для QR в Google Authenticator
    } catch (e) {
      if ((e as { code?: string }).code === "23505") return reply.code(409).send({ error: "username taken" });
      throw e;
    }
  });

  // ---- действия: только через Gate ----
  app.post("/v1/actions", { preHandler: requireUser }, async (req) => {
    const u = req.user!;
    return submitAction(db, (req.body as { action?: unknown })?.action, { kind: u.role, id: u.id });
  });
  app.get("/v1/actions", { preHandler: requireUser }, async (req, reply) => {
    const q = ActionsQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: "bad request" });
    const { rows } = await db.query(
      `SELECT id, type, device_ids, params, actor, decision, reason, status, requires_totp, created_at, updated_at, result
         FROM action WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT 200`,
      [q.data.status ?? null],
    );
    return { actions: rows };
  });
  for (const decision of ["approved", "rejected"] as const) {
    const path = decision === "approved" ? "approve" : "reject";
    app.post(`/v1/actions/:id/${path}`, { preHandler: requireUser }, async (req, reply) => {
      const id = (req.params as { id: string }).id;
      if (!z.string().uuid().safeParse(id).success) return reply.code(400).send({ error: "bad id" });
      const b = Decide.safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: "bad request" });
      const u = req.user!;
      const totpOk = b.data.totp ? await checkTotp(db, opts.masterKey, u.id, b.data.totp) : false;
      const r = await decideAction(db, id, { kind: u.role, id: u.id, userId: u.id }, decision, totpOk);
      if (!r.ok) return reply.code(r.code).send({ error: r.reason });
      return { status: r.status };
    });
  }

  // ---- реестр устройств (M2) ----
  const send = (reply: FastifyReply, r: Result<object>) => {
    if (!r.ok) return reply.code(r.code).send({ error: r.reason });
    const { ok: _ok, ...rest } = r;
    return { ok: true, ...rest };
  };
  const idParam = (req: FastifyRequest) => {
    const id = (req.params as { id: string }).id;
    return Uuid.safeParse(id).success ? id : null;
  };

  app.get("/v1/hosts", { preHandler: requireUser }, async () => ({ hosts: await listHosts(db) }));

  app.get("/v1/devices", { preHandler: requireUser }, async (req, reply) => {
    const q = DeviceQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: "bad request" });
    return { devices: await listDevices(db, { state: q.data.state, tag: q.data.tag, groupId: q.data.group, includeRetired: q.data.retired === "1" }) };
  });
  app.get("/v1/devices/:id", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    if (!id) return reply.code(400).send({ error: "bad id" });
    const d = await getDevice(db, id);
    return d ? { device: d } : reply.code(404).send({ error: "not found" });
  });
  app.get("/v1/devices/:id/telemetry", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    const q = SeriesQuery.safeParse(req.query);
    if (!id || !q.success) return reply.code(400).send({ error: "bad request" });
    return telemetrySeries(db, id, q.data.hours);
  });
  app.post("/v1/devices/:id/enroll", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    const b = Enroll.safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: "bad request" });
    return send(reply, await enrollDevice(db, id, { ...b.data, tags: [...new Set(b.data.tags)] }, req.user!));
  });
  app.post("/v1/devices/:id", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    const b = UpdateDevice.safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: "bad request" });
    const tags = b.data.tags ? [...new Set(b.data.tags)] : undefined;
    return send(reply, await updateDevice(db, id, { ...b.data, tags }, req.user!));
  });
  app.post("/v1/devices/:id/transition", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    const b = Transition.safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: "bad request" });
    return send(reply, await transitionDevice(db, id, b.data.to, req.user!));
  });

  app.get("/v1/groups", { preHandler: requireUser }, async () => ({ groups: await listGroups(db) }));
  app.post("/v1/groups", { preHandler: requireUser }, async (req, reply) => {
    const b = GroupBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    return send(reply, await createGroup(db, b.data.name, req.user!));
  });
  app.post("/v1/groups/:id", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    const b = GroupBody.safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: "bad request" });
    return send(reply, await renameGroup(db, id, b.data.name, req.user!));
  });
  app.post("/v1/groups/:id/delete", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    if (!id) return reply.code(400).send({ error: "bad id" });
    return send(reply, await deleteGroup(db, id, req.user!));
  });

  // Лента событий: источник для UI (M7) и Шефа (M6). Только реальные записи журнала.
  app.get("/v1/events", { preHandler: requireUser }, async (req, reply) => {
    const q = EventsQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: "bad request" });
    const { rows } = await db.query(
      `SELECT e.id, e.ts, e.actor, ${ACTOR_NAME_SQL} AS actor_name, e.type, e.payload FROM event e ${ACTOR_JOIN_SQL}
        WHERE ($1::bigint IS NULL OR e.id < $1) AND ($2::text IS NULL OR e.type LIKE $2 || '%')
          AND ($3::text IS NULL OR e.payload->>'id' = $3)
        ORDER BY e.id DESC LIMIT $4`,
      [q.data.before ?? null, q.data.type ?? null, q.data.device ?? null, q.data.limit],
    );
    return { events: rows.map((r) => ({ ...r, id: Number(r.id) })) };
  });

  // ---- агент ----
  app.post("/v1/agent/heartbeat", { preHandler: requireAgent }, async (req, reply) => {
    const body = HeartbeatSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "bad request" });
    return processHeartbeat(db, body.data);
  });
  // Запасной путь, когда WS агента недоступен. С x-host-id — только действия устройств этого хоста.
  app.get("/v1/agent/actions", { preHandler: requireAgent }, async (req) => {
    const host = req.headers["x-host-id"];
    return { actions: await dispatchQueued(db, opts.gatePrivateKey, typeof host === "string" ? host.slice(0, 64) : undefined) };
  });
  app.post("/v1/agent/actions/:id/result", { preHandler: requireAgent }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const b = Result.safeParse(req.body);
    if (!b.success || !z.string().uuid().safeParse(id).success) return reply.code(400).send({ error: "bad request" });
    const hostId = String(req.headers["x-host-id"] ?? "unknown").slice(0, 64);
    const r = await recordResult(db, id, hostId, b.data.ok, b.data.detail, b.data.timing);
    if (!r.recorded) return reply.code(409).send({ error: "not in sent state" });
    agents.notifyResult({ id, ok: b.data.ok, detail: b.data.detail, serverMs: r.serverMs, agentMs: b.data.timing?.agentMs, via: b.data.timing?.via });
    return { ok: true };
  });

  // ---- APK (M3) ----
  app.post("/v1/apks", { preHandler: requireUser }, async (req, reply) => {
    const body = req.body as Readable | undefined;
    if (!body || typeof (body as Readable).pipe !== "function") return reply.code(415).send({ error: "send the APK as application/octet-stream" });
    const name = String(req.headers["x-file-name"] ?? "app.apk").replace(/[^\w.\- ]/g, "_").slice(0, 128);
    await mkdir(path.join(dataDir, "apks"), { recursive: true });
    const tmp = path.join(dataDir, "apks", `.upload-${randomBytes(8).toString("hex")}`);
    const hash = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _e, cb) {
        size += chunk.length;
        if (size > MAX_APK_BYTES) return cb(new ApkError("файл больше 300 МБ"));
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(body, meter, createWriteStream(tmp));
      const info = await inspectApkFile(tmp);
      const sha256 = hash.digest("hex");
      await rename(tmp, path.join(dataDir, "apks", `${sha256}.apk`));
      await db.query(
        `INSERT INTO apk(sha256, package, version_code, version_name, size, signature, file_name, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (sha256) DO NOTHING`,
        [sha256, info.package, info.versionCode, info.versionName, size, info.signature, name, req.user!.id],
      );
      await appendEvent(db, { actor: `${req.user!.role}:${req.user!.id}`, type: "apk.uploaded", payload: { sha256, ...info, size }, audit: true });
      return { sha256, ...info, size };
    } catch (e) {
      await unlink(tmp).catch(() => {});
      if (e instanceof ApkError) return reply.code(400).send({ error: e.message });
      throw e;
    }
  });
  app.get("/v1/apks", { preHandler: requireUser }, async () => {
    const { rows } = await db.query(`SELECT sha256, package, version_code, version_name, size, signature, file_name, created_at FROM apk ORDER BY created_at DESC LIMIT 200`);
    return { apks: rows };
  });
  app.get("/v1/agent/apks/:sha", { preHandler: requireAgent }, async (req, reply) => {
    const sha = (req.params as { sha: string }).sha;
    if (!Sha.safeParse(sha).success) return reply.code(400).send({ error: "bad sha" });
    const known = await db.query(`SELECT 1 FROM apk WHERE sha256=$1`, [sha]);
    const file = path.join(dataDir, "apks", `${sha}.apk`);
    if (!known.rowCount || !(await stat(file).catch(() => null))) return reply.code(404).send({ error: "not found" });
    return reply.type("application/vnd.android.package-archive").send(createReadStream(file));
  });

  // ---- инциденты (M4) ----
  app.get("/v1/incidents", { preHandler: requireUser }, async (req, reply) => {
    const q = IncidentsQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: "bad request" });
    return { incidents: await listIncidents(db, q.data.status, q.data.device) };
  });
  app.get("/v1/incidents/:id", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    if (!id) return reply.code(400).send({ error: "bad id" });
    const inc = await getIncident(db, id);
    return inc ? { incident: inc } : reply.code(404).send({ error: "not found" });
  });
  app.post("/v1/incidents/:id/resolve", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    const b = ResolveBody.safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: "bad request" });
    const u = req.user!;
    const r = await resolveById(db, id, `${u.role}:${u.id}`, b.data.note);
    if (!r) return reply.code(409).send({ error: "not open" });
    // Телефон висел в состоянии incident из-за этого инцидента — вернуть по факту связи.
    if (r.device_id) {
      const d = (await db.query(`SELECT id, serial, host_id, state, state_reason, adb_state FROM device WHERE id=$1`, [r.device_id])).rows[0];
      const others = await db.query(`SELECT 1 FROM incident WHERE device_id=$1 AND status='open' AND rule='device_offline'`, [r.device_id]);
      if (d?.state === "incident" && !others.rowCount) await setState(db, d, d.adb_state === "device" ? "online" : "offline", `инцидент закрыт: ${b.data.note}`, `${u.role}:${u.id}`, true);
    }
    return { ok: true };
  });
  app.get("/v1/incidents/:id/files/:name", { preHandler: requireUser }, async (req, reply) => {
    const { id, name } = req.params as { id: string; name: string };
    if (!Uuid.safeParse(id).success || !INCIDENT_FILE.test(name)) return reply.code(400).send({ error: "bad request" });
    const file = path.join(dataDir, "incidents", id, name);
    if (!(await stat(file).catch(() => null))) return reply.code(404).send({ error: "not found" });
    reply.header("cache-control", "private, no-store");
    return reply.type(name.endsWith(".png") ? "image/png" : "text/plain; charset=utf-8").send(createReadStream(file));
  });
  app.post("/v1/agent/actions/:id/file", { preHandler: requireAgent }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const kind = FileKind.safeParse((req.query as { kind?: string }).kind);
    const body = req.body as Readable | undefined;
    if (!Uuid.safeParse(id).success || !kind.success || !body || typeof body.pipe !== "function") return reply.code(400).send({ error: "bad request" });
    // Файл принимаем только к действию досье, которое сейчас исполняется, и только нужного типа.
    const { rows } = await db.query(`SELECT type, params, status FROM action WHERE id=$1`, [id]);
    const a = rows[0];
    const expected = kind.data === "screenshot" ? "screenshot" : "collect_logs";
    if (!a || a.status !== "sent" || a.type !== expected || !a.params?.incidentId) return reply.code(409).send({ error: "no such dossier action" });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of body) {
      size += (c as Buffer).length;
      if (size > MAX_DOSSIER_FILE) return reply.code(413).send({ error: "too large" });
      chunks.push(c as Buffer);
    }
    const data = Buffer.concat(chunks);
    if (kind.data === "screenshot" && (data.length < 8 || data.readUInt32BE(0) !== 0x89504e47)) return reply.code(400).send({ error: "not a PNG" });
    return { ok: true, file: await attachFile(db, dataDir, a.params.incidentId, id, kind.data, data) };
  });

  // ---- аварийная остановка ----
  app.get("/v1/emergency", { preHandler: requireUser }, async () => ({ switches: await listSwitches(db) }));
  app.post("/v1/emergency", { preHandler: requireUser }, async (req, reply) => {
    const b = EmergencyBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    const r = await setSwitch(db, b.data.name, b.data.active, req.user!, b.data.reason);
    if (!r.ok) return reply.code(r.code).send({ error: r.reason });
    if (r.changed) applyEmergency(b.data.name, b.data.active);
    return { ok: true, switches: await listSwitches(db) };
  });

  // ---- аккаунты, SIM, хранилище (M5) ----
  const AccountsQuery = z.object({ device: Uuid.optional(), platform: z.enum(PLATFORMS).optional(), status: z.enum(ACCOUNT_STATUSES).optional(), q: z.string().max(64).optional() });
  const RevealBody = z.object({ totp: z.string().max(6).optional() });
  const bad = (reply: FastifyReply, e: z.ZodError) => reply.code(400).send({ error: e.issues[0]?.message ?? "bad request" });
  const sendR = (reply: FastifyReply, r: { ok: boolean; code?: number; reason?: string } & Record<string, unknown>) => {
    if (!r.ok) return reply.code(r.code ?? 400).send({ error: r.reason });
    const { ok: _ok, ...rest } = r;
    return { ok: true, ...rest };
  };

  app.get("/v1/accounts/meta", { preHandler: requireUser }, async () => ({ platforms: PLATFORMS, statuses: ACCOUNT_STATUSES }));
  app.get("/v1/accounts", { preHandler: requireUser }, async (req, reply) => {
    const q = AccountsQuery.safeParse(req.query);
    if (!q.success) return bad(reply, q.error);
    return { accounts: await listAccounts(db, { deviceId: q.data.device, platform: q.data.platform, status: q.data.status, q: q.data.q }) };
  });
  app.get("/v1/accounts/:id", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    const a = id ? await getAccount(db, id) : null;
    return a ? { account: a } : reply.code(404).send({ error: "not found" });
  });
  app.post("/v1/accounts", { preHandler: requireUser }, async (req, reply) => {
    const b = AccountInput.safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    return sendR(reply, await createAccount(db, b.data, req.user!));
  });
  app.post("/v1/accounts/:id", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    const b = AccountPatch.safeParse(req.body);
    if (!id) return reply.code(400).send({ error: "bad id" });
    if (!b.success) return bad(reply, b.error);
    return sendR(reply, await updateAccount(db, id, b.data, req.user!));
  });
  app.post("/v1/accounts/:id/delete", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    if (!id) return reply.code(400).send({ error: "bad id" });
    return sendR(reply, await deleteAccount(db, id, req.user!));
  });

  app.get("/v1/sims", { preHandler: requireUser }, async (req, reply) => {
    const device = (req.query as { device?: string }).device;
    if (device !== undefined && !Uuid.safeParse(device).success) return reply.code(400).send({ error: "bad device" });
    return { sims: await listSims(db, { deviceId: device }) };
  });
  app.post("/v1/sims", { preHandler: requireUser }, async (req, reply) => {
    const b = SimInput.safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    return sendR(reply, await createSim(db, b.data, req.user!));
  });
  app.post("/v1/sims/:id", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    const b = SimPatch.safeParse(req.body);
    if (!id) return reply.code(400).send({ error: "bad id" });
    if (!b.success) return bad(reply, b.error);
    return sendR(reply, await updateSim(db, id, b.data, req.user!));
  });
  app.post("/v1/sims/:id/delete", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    if (!id) return reply.code(400).send({ error: "bad id" });
    return sendR(reply, await deleteSim(db, id, req.user!));
  });

  const vault = opts.vault;
  const noVault = (reply: FastifyReply) => reply.code(503).send({ error: "хранилище не настроено (нет VAULT_KEY)" });
  app.post("/v1/secrets", { preHandler: requireUser }, async (req, reply) => {
    if (!vault) return noVault(reply);
    const b = SecretInput.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" }); // без текста ошибки: в нём могло бы быть значение
    const r = await putSecret(db, vault, b.data, req.user!);
    if (r.ok && b.data.ownerType === "system" && b.data.ownerId === "telegram:bot") void startTelegram(); // новый токен — перезапуск бота
    return sendR(reply, r);
  });
  app.get("/v1/secrets/system", { preHandler: requireOwner }, async () => ({ secrets: await listSystemSecrets(db) }));
  app.post("/v1/secrets/:id/reveal", { preHandler: requireUser }, async (req, reply) => {
    if (!vault) return noVault(reply);
    const id = idParam(req);
    const b = RevealBody.safeParse(req.body ?? {});
    if (!id || !b.success) return reply.code(400).send({ error: "bad request" });
    const u = req.user!;
    const r = await revealSecret(db, vault, id, u, (code) => checkTotp(db, opts.masterKey, u.id, code), b.data.totp);
    // Значение не должно оседать в кэшах браузера и прокси.
    reply.header("cache-control", "no-store").header("pragma", "no-cache");
    return sendR(reply, r);
  });
  app.post("/v1/secrets/:id/delete", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    if (!id) return reply.code(400).send({ error: "bad id" });
    return sendR(reply, await deleteSecret(db, id, req.user!));
  });

  // ---- Шеф (M6) ----
  const ChatBody = z.object({ text: z.string().trim().min(1).max(2000) });
  const NoteBody = z.object({ text: z.string().trim().min(1).max(1000), deviceId: Uuid.nullable().default(null) });
  app.get("/v1/chief/status", { preHandler: requireUser }, async () => {
    const st = await router.status();
    const summary = (await db.query(`SELECT id, ts, text, ai, facts->>'period' AS period FROM advice WHERE kind='summary' ORDER BY ts DESC LIMIT 1`)).rows[0] ?? null;
    const calls = (await db.query(`SELECT task, model, status, cost_usd::float AS cost, ts FROM llm_call ORDER BY ts DESC LIMIT 10`)).rows;
    return { ...st, summary, calls };
  });
  app.post("/v1/chief/chat", { preHandler: requireUser }, async (req, reply) => {
    const b = ChatBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    return chief.chat(b.data.text, req.user!, "ui", `ui:${req.user!.id}`);
  });
  app.get("/v1/chief/history", { preHandler: requireUser }, async (req) => {
    const { rows } = await db.query(
      `SELECT m.id, m.role, m.text, m.ts, a.evidence_refs AS refs, a.proposed_actions AS proposals, a.unsupported, a.cost_usd::float AS cost
         FROM chat_message m LEFT JOIN advice a ON a.id = m.advice_id WHERE m.thread=$1 ORDER BY m.id DESC LIMIT 60`,
      [`ui:${req.user!.id}`],
    );
    return { messages: rows.reverse() };
  });
  app.post("/v1/chief/summary", { preHandler: requireUser }, async (req) => {
    const period = (req.body as { period?: string })?.period === "week" ? "week" : "day";
    return chief.summary(period);
  });
  app.post("/v1/incidents/:id/analyze", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    if (!id) return reply.code(400).send({ error: "bad id" });
    return chief.analyzeIncident(id, req.user!);
  });
  app.get("/v1/incidents/:id/advice", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    if (!id) return reply.code(400).send({ error: "bad id" });
    const { rows } = await db.query(`SELECT id, ts, text, evidence_refs AS refs, proposed_actions AS proposals, unsupported, model, cost_usd::float AS cost FROM advice WHERE incident_id=$1 ORDER BY ts DESC`, [id]);
    return { advice: rows };
  });
  app.get("/v1/chief/notes", { preHandler: requireUser }, async () => ({
    notes: (await db.query(`SELECT n.id, n.text, n.device_id, d.name AS device_name, n.created_at FROM chief_note n LEFT JOIN device d ON d.id=n.device_id ORDER BY n.created_at DESC`)).rows,
  }));
  app.post("/v1/chief/notes", { preHandler: requireUser }, async (req, reply) => {
    const b = NoteBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    const id = randomUUID();
    await db.query(`INSERT INTO chief_note(id, device_id, text, created_by) VALUES ($1,$2,$3,$4)`, [id, b.data.deviceId, b.data.text, req.user!.id]);
    await appendEvent(db, { actor: `${req.user!.role}:${req.user!.id}`, type: "chief.note_added", payload: { noteId: id, device: b.data.deviceId ?? undefined }, audit: true });
    return { ok: true, id };
  });
  // Удалить заметку может Owner или её автор (Operator не удаляет чужое — критерий L «Вход»); удаление — в аудите.
  app.post("/v1/chief/notes/:id/delete", { preHandler: requireUser }, async (req, reply) => {
    const id = idParam(req);
    if (!id) return reply.code(400).send({ error: "bad id" });
    const u = req.user!;
    const r = await db.query(`DELETE FROM chief_note WHERE id=$1 AND ($2 OR created_by=$3) RETURNING id`, [id, u.role === "owner", u.id]);
    if (!r.rowCount) {
      const exists = (await db.query(`SELECT 1 FROM chief_note WHERE id=$1`, [id])).rowCount;
      return reply.code(exists ? 403 : 404).send({ error: exists ? "only the owner or the author can delete this note" : "not found" });
    }
    await appendEvent(db, { actor: `${u.role}:${u.id}`, type: "chief.note_deleted", payload: { noteId: id }, audit: true });
    return { ok: true };
  });

  // ---- оболочка интерфейса (M7): пульс, поиск, трассы и схема решений ----
  app.get("/v1/pulse", { preHandler: requireUser }, async () => pulse(db, router));
  app.get("/v1/search", { preHandler: requireUser }, async (req, reply) => {
    const q = String((req.query as { q?: string }).q ?? "").trim();
    if (q.length < 2 || q.length > 64) return reply.code(400).send({ error: "query 2..64 chars" });
    return search(db, q);
  });
  app.get("/v1/flow/traces", { preHandler: requireUser }, async (req) => {
    const qs = req.query as { limit?: string; type?: string };
    const type = qs.type === "chief" || qs.type === "runbook" ? qs.type : undefined;
    return { traces: await traces(db, { limit: Number(qs.limit) || 40, type }) };
  });
  app.get("/v1/flow/stats", { preHandler: requireUser }, async (req) => {
    const hours = Math.min(720, Math.max(1, Number((req.query as { hours?: string }).hours) || 24));
    return flowStats(db, hours);
  });

  // ---- настройки (Owner) ----
  const KEY_NAMES = ["llm:deepseek", "llm:deepseek:backup", "llm:fallback", "telegram:bot"];
  app.get("/v1/settings", { preHandler: requireOwner }, async () => {
    const present = (await db.query(`SELECT owner_id, updated_at FROM secret WHERE owner_type='system' AND owner_id = ANY($1)`, [KEY_NAMES])).rows;
    return {
      llm: await getSetting(db, "llm"), chief: await getSetting(db, "chief"),
      keys: KEY_NAMES.map((k) => ({ name: k, set: present.some((p) => p.owner_id === k), updatedAt: present.find((p) => p.owner_id === k)?.updated_at ?? null })),
      telegram: { running: telegram.running },
    };
  });
  app.post("/v1/settings/:key", { preHandler: requireOwner }, async (req, reply) => {
    const key = (req.params as { key: string }).key;
    if (key !== "llm" && key !== "chief") return reply.code(404).send({ error: "unknown setting" });
    const r = await putSetting(db, key, req.body, req.user!);
    return r.ok ? { ok: true } : reply.code(400).send({ error: r.reason });
  });

  // ---- бэкапы (M8) ----
  const backups = opts.backups;
  app.get("/v1/backup", { preHandler: requireOwner }, async (_req, reply) => (backups ? backups.status() : reply.code(503).send({ error: "backups not configured" })));
  const RunBackup = z.object({ kind: z.enum(["daily", "external", "restore_check"]) });
  app.post("/v1/backup/run", { preHandler: requireOwner }, async (req, reply) => {
    if (!backups) return reply.code(503).send({ error: "backups not configured" });
    const b = RunBackup.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    await appendEvent(db, { actor: `${req.user!.role}:${req.user!.id}`, type: "backup.requested", payload: { kind: b.data.kind }, audit: true });
    // Долго (секунды–минуты): запускаем в фоне, интерфейс смотрит статус.
    const job = b.data.kind === "daily" ? backups.daily("manual") : b.data.kind === "external" ? backups.external("manual") : backups.restoreCheck("manual");
    void job.catch((e) => app.log.error({ err: e }, "backup run failed"));
    return reply.code(202).send({ started: true });
  });
  // Папка и ключ внешней копии решают, кто сможет прочитать бэкап, — меняются только со свежим кодом TOTP.
  const PutBackup = z.object({ value: BackupSettings, totp: z.string().max(6).optional() });
  app.post("/v1/backup/settings", { preHandler: requireOwner }, async (req, reply) => {
    const b = PutBackup.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const u = req.user!;
    const cur = await getSetting(db, "backup");
    const sensitive = cur.externalDir !== b.data.value.externalDir || cur.recipient !== b.data.value.recipient || (cur.externalEnabled && !b.data.value.externalEnabled) || (cur.enabled && !b.data.value.enabled);
    if (sensitive && !(b.data.totp && await checkTotp(db, opts.masterKey, u.id, b.data.totp))) return reply.code(403).send({ error: "totp required" });
    const r = await putSetting(db, "backup", b.data.value, u);
    return r.ok ? { ok: true } : reply.code(400).send({ error: r.reason });
  });
  // Новая пара ключей age: секретный ключ показывается один раз и нигде не сохраняется (ни в базе, ни в журнале).
  app.post("/v1/backup/keygen", { preHandler: requireOwner }, async (req) => {
    const k = await generateBackupKey();
    await appendEvent(db, { actor: `${req.user!.role}:${req.user!.id}`, type: "backup.key_generated", payload: { recipient: k.recipient }, audit: true });
    return k;
  });

  // ---- Telegram ----
  app.post("/v1/telegram/link-code", { preHandler: requireUser }, async (req) => telegram.linkCode(req.user!));
  app.get("/v1/telegram/chats", { preHandler: requireUser }, async (req) => {
    const u = req.user!;
    const { rows } = await db.query(
      `SELECT t.chat_id::text AS chat_id, t.title, t.alerts, t.linked_at, u.username FROM telegram_chat t JOIN app_user u ON u.id=t.user_id
        WHERE $1 OR t.user_id=$2 ORDER BY t.linked_at DESC`, [u.role === "owner", u.id],
    );
    return { chats: rows, running: telegram.running };
  });
  app.post("/v1/telegram/chats/:chatId/delete", { preHandler: requireUser }, async (req, reply) => {
    const chatId = (req.params as { chatId: string }).chatId;
    if (!/^-?\d{1,20}$/.test(chatId)) return reply.code(400).send({ error: "bad chat" });
    const u = req.user!;
    const r = await db.query(`DELETE FROM telegram_chat WHERE chat_id=$1 AND ($2 OR user_id=$3)`, [chatId, u.role === "owner", u.id]);
    if (!r.rowCount) return reply.code(404).send({ error: "not found" });
    await appendEvent(db, { actor: `${u.role}:${u.id}`, type: "telegram.unlinked", payload: { chat: chatId }, audit: true });
    return { ok: true };
  });
  app.post("/v1/telegram/chats/:chatId/alerts", { preHandler: requireUser }, async (req, reply) => {
    const chatId = (req.params as { chatId: string }).chatId;
    const b = z.record(z.boolean()).safeParse(req.body);
    if (!/^-?\d{1,20}$/.test(chatId) || !b.success) return reply.code(400).send({ error: "bad request" });
    const u = req.user!;
    const r = await db.query(`UPDATE telegram_chat SET alerts = alerts || $4::jsonb WHERE chat_id=$1 AND ($2 OR user_id=$3)`, [chatId, u.role === "owner", u.id, JSON.stringify(b.data)]);
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: "not found" });
  });

  // ---- замер задержки ввода (критерий M3: ≤ 300 мс) ----
  app.get("/v1/metrics/input-latency", { preHandler: requireUser }, async (req) => {
    const minutes = Math.min(10_080, Math.max(1, Number((req.query as { minutes?: string }).minutes ?? 60) || 60));
    const { rows } = await db.query(
      `SELECT coalesce(result->'timing'->>'via', 'unknown') AS via, count(*)::int AS n,
              round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (result->>'serverMs')::float)::numeric, 1)::float AS p50_ms,
              round(percentile_cont(0.95) WITHIN GROUP (ORDER BY (result->>'serverMs')::float)::numeric, 1)::float AS p95_ms,
              round(max((result->>'serverMs')::float)::numeric, 1)::float AS max_ms
         FROM action WHERE type='input' AND status='done' AND result ? 'serverMs'
          AND updated_at > now() - make_interval(mins => $1)
        GROUP BY 1 ORDER BY 1`,
      [minutes],
    );
    return { minutes, targetMs: 300, byPath: rows };
  });

  // ---- память агента (приёмка M8: 72 часа без утечек) ----
  app.get("/v1/metrics/agent-memory", { preHandler: requireUser }, async (req) => {
    const hours = Math.min(720, Math.max(1, Number((req.query as { hours?: string }).hours ?? 72) || 72));
    return { hours, hosts: await agentMemory(db, hours) };
  });

  // ---- WebSocket: агент и экран (M3) ----
  app.register(async (ws) => {
    ws.get("/v1/agent/ws", { websocket: true, preHandler: requireAgent }, (socket, req) => {
      const host = String(req.headers["x-host-id"] ?? "").slice(0, 64);
      if (!host) return socket.close(4400, "x-host-id required");
      agents.attach(host, socket);
    });

    ws.get("/v1/agent/stream/:sid", { websocket: true, preHandler: requireAgent }, (socket, req) => {
      const sid = (req.params as { sid: string }).sid;
      if (!Uuid.safeParse(sid).success) return socket.close(4400, "bad sid");
      screens.attachAgentStream(sid, String(req.headers["x-host-id"] ?? ""), socket);
    });

    const checkOrigin = async (req: FastifyRequest, reply: FastifyReply) => {
      const origin = req.headers.origin;
      if (origin && !origins.has(origin)) return reply.code(403).send({ error: "origin not allowed" });
    };
    ws.get("/v1/devices/:id/screen", { websocket: true, preHandler: [checkOrigin, requireUser] }, async (socket, req) => {
      const say = (m: ToViewer) => { if (socket.readyState === 1) socket.send(JSON.stringify(m)); };
      const id = (req.params as { id: string }).id;
      const user = req.user!;
      const { rows } = Uuid.safeParse(id).success
        ? await db.query(`SELECT id, serial, host_id, state, adb_state FROM device WHERE id=$1`, [id])
        : { rows: [] };
      const d = rows[0];
      if (!d || !["online", "degraded", "maintenance", "incident"].includes(d.state) || d.adb_state !== "device") {
        say({ t: "status", state: "error", reason: d ? "телефон не на связи" : "устройство не найдено" });
        return socket.close(1008, "device not available");
      }
      // Ввод с экрана: каждое касание — действие через Gate, в аудите. Ответ «исполнено» — когда агент доложил.
      const pending = new Map<string, number>();
      const onResult = (e: ResultEvent) => {
        const rid = pending.get(e.id);
        if (rid === undefined) return;
        pending.delete(e.id);
        say({ t: "input_done", rid, ok: e.ok, detail: e.detail, serverMs: e.serverMs ?? -1, agentMs: e.agentMs, via: e.via });
      };
      agents.on("result", onResult);
      socket.on("close", () => agents.off("result", onResult));
      socket.on("message", async (data, isBinary) => {
        const receivedAt = performance.now();
        if (isBinary) return;
        let msg: FromViewer;
        try { msg = FromViewer.parse(JSON.parse(data.toString())); } catch { return; }
        const r = await submitAction(db, { type: "input", deviceId: id, input: msg.input }, { kind: user.role, id: user.id }, receivedAt);
        if (r.decision === "allow") pending.set(r.id, msg.rid);
        say({ t: "input_ack", rid: msg.rid, decision: r.decision, reason: r.reason, actionId: r.id });
      });
      await screens.addViewer(d, socket, user);
    });
  });

  return app;
}
