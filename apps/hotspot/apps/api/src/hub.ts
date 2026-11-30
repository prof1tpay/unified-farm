import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { FromAgent, PKT, StreamParams, type ToAgent, type ToViewer } from "@pfo/shared";
import type pg from "pg";
import type { WebSocket } from "ws";
import { appendEvent } from "./events.js";
import { dispatchQueued, gateEvents, recordResult } from "./gate.js";

interface Log { info(o: unknown, m?: string): void; warn(o: unknown, m?: string): void; error(o: unknown, m?: string): void }

const OPEN = 1;
const send = (ws: WebSocket, msg: ToViewer | ToAgent) => { if (ws.readyState === OPEN) ws.send(JSON.stringify(msg)); };

export interface ResultEvent { id: string; ok: boolean; detail: string; serverMs?: number; agentMs?: number; via?: string }

/** Управляющие каналы агентов: hostId → WS. Gate решил «в очередь» — сразу толкаем подписанные конверты. */
export class AgentHub extends EventEmitter {
  private agents = new Map<string, WebSocket>();
  private flushing = new Map<string, Promise<void>>();
  screens?: ScreenHub;

  constructor(private readonly db: pg.Pool, private readonly gateKey: string, private readonly log: Log) {
    super();
    const onQueued = () => { for (const h of this.agents.keys()) void this.flush(h); };
    gateEvents.on("queued", onQueued);
    this.once("close", () => gateEvents.off("queued", onQueued));
  }

  isConnected(hostId: string) { return this.agents.get(hostId)?.readyState === OPEN; }

  attach(hostId: string, ws: WebSocket) {
    const old = this.agents.get(hostId);
    if (old && old !== ws) old.close(4000, "replaced by a new connection");
    this.agents.set(hostId, ws);
    this.log.info({ hostId }, "agent control connected");
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let msg: FromAgent;
      try { msg = FromAgent.parse(JSON.parse(data.toString())); } catch { return; }
      if (msg.t === "result") void this.result(hostId, msg).catch((e) => this.log.error({ err: e }, "agent result failed"));
      else if (msg.t === "stream_error") this.screens?.agentError(msg.sid, msg.reason);
    });
    // Новый агент сразу узнаёт, не нажата ли аварийная остановка «всё».
    void this.db.query(`SELECT 1 FROM kill_switch WHERE name='all' AND active`).then((r) => { if (r.rowCount) this.sendTo(hostId, { t: "halt", on: true }); })
      .catch((e) => this.log.error({ err: e }, "halt check failed"));
    ws.on("close", () => {
      if (this.agents.get(hostId) !== ws) return;
      this.agents.delete(hostId);
      this.log.warn({ hostId }, "agent control disconnected");
      this.screens?.hostGone(hostId);
    });
    void this.flush(hostId);
  }

  broadcast(msg: ToAgent) { for (const h of this.agents.keys()) this.sendTo(h, msg); }

  sendTo(hostId: string, msg: ToAgent): boolean {
    const ws = this.agents.get(hostId);
    if (!ws || ws.readyState !== OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  /** Последовательно по хосту: два одновременных flush не перемешают порядок конвертов. */
  flush(hostId: string): Promise<void> {
    const prev = this.flushing.get(hostId) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (!this.isConnected(hostId)) return;
      const actions = await dispatchQueued(this.db, this.gateKey, hostId);
      if (actions.length && !this.sendTo(hostId, { t: "actions", actions })) {
        // Канал закрылся между выборкой и отправкой: конверты протухнут, expireActions закроет их как «нет ответа».
        this.log.warn({ hostId, n: actions.length }, "agent gone while dispatching");
      }
    }).catch((e) => this.log.error({ err: e }, "dispatch failed"));
    this.flushing.set(hostId, next);
    return next;
  }

  private async result(hostId: string, r: Extract<FromAgent, { t: "result" }>) {
    const { recorded, serverMs } = await recordResult(this.db, r.id, hostId, r.ok, r.detail, r.timing);
    if (recorded) this.emit("result", { id: r.id, ok: r.ok, detail: r.detail, serverMs, agentMs: r.timing?.agentMs, via: r.timing?.via } satisfies ResultEvent);
  }

  /** HTTP-путь результата (агент без WS) — тоже оповещает зрителей. */
  notifyResult(e: ResultEvent) { this.emit("result", e); }

  close() { this.emit("close"); for (const ws of this.agents.values()) ws.close(1001); }
}

interface Viewer { ws: WebSocket; userId: string; actor: string; openedAt: number; waitKey: boolean }
interface Stream {
  sid: string; deviceId: string; hostId: string; viewers: Set<Viewer>;
  agentWs?: WebSocket; session?: Buffer; config?: Buffer; live: boolean;
  stopTimer?: NodeJS.Timeout; startTimer?: NodeJS.Timeout;
}

/** Медленный зритель: дальше этого — пропускаем промежуточные кадры до ключевого. Память API не растёт. */
const VIEWER_MAX_BUFFERED = 4 * 1024 * 1024;
const START_TIMEOUT_MS = 12_000;
const IDLE_STOP_MS = 3_000;

/**
 * Трансляции: одна на телефон, сколько угодно зрителей. API видео не хранит и не декодирует — только пересылает
 * и помнит последние SESSION и CONFIG, чтобы новый зритель начал с ближайшего ключевого кадра.
 */
export class ScreenHub {
  private byDevice = new Map<string, Stream>();
  private bySid = new Map<string, Stream>();

  constructor(private readonly db: pg.Pool, private readonly agents: AgentHub, private readonly log: Log, private readonly maxPerHost = 4) {
    agents.screens = this;
  }

  async addViewer(device: { id: string; serial: string; host_id: string }, ws: WebSocket, user: { id: string; role: string }) {
    const actor = `${user.role}:${user.id}`;
    const stop = await this.db.query(`SELECT 1 FROM kill_switch WHERE name IN ('all','streams') AND active`);
    if (stop.rowCount) {
      send(ws, { t: "status", state: "error", reason: "аварийная остановка: трансляции выключены" });
      return ws.close(1013, "emergency stop");
    }
    let s = this.byDevice.get(device.id);
    if (!s) {
      if (!this.agents.isConnected(device.host_id)) {
        send(ws, { t: "status", state: "error", reason: "агент хоста не на связи" });
        return ws.close(1011, "agent offline");
      }
      const perHost = [...this.byDevice.values()].filter((x) => x.hostId === device.host_id).length;
      if (perHost >= this.maxPerHost) {
        send(ws, { t: "status", state: "error", reason: `не больше ${this.maxPerHost} экранов на хост одновременно` });
        return ws.close(1013, "too many streams");
      }
      s = { sid: randomUUID(), deviceId: device.id, hostId: device.host_id, viewers: new Set(), live: false };
      this.byDevice.set(device.id, s);
      this.bySid.set(s.sid, s);
      const stream = s;
      s.startTimer = setTimeout(() => { if (!stream.live) this.end(stream, "error", "телефон не начал трансляцию за 12 с"); }, START_TIMEOUT_MS);
      this.agents.sendTo(device.host_id, { t: "stream_start", sid: s.sid, serial: device.serial, params: StreamParams.parse({}) });
    }
    clearTimeout(s.stopTimer);
    const v: Viewer = { ws, userId: user.id, actor, openedAt: Date.now(), waitKey: true };
    s.viewers.add(v);
    await appendEvent(this.db, { actor, type: "screen.opened", payload: { id: device.id }, audit: true });
    send(ws, { t: "status", state: s.live ? "live" : "starting" });
    if (s.session) ws.send(s.session);
    if (s.config) ws.send(s.config);

    const stream = s;
    ws.on("close", () => {
      stream.viewers.delete(v);
      void appendEvent(this.db, { actor, type: "screen.closed", payload: { id: device.id, seconds: Math.round((Date.now() - v.openedAt) / 1000) }, audit: true })
        .catch((e) => this.log.error({ err: e }, "screen.closed event failed"));
      if (!stream.viewers.size && this.bySid.get(stream.sid) === stream) {
        stream.stopTimer = setTimeout(() => this.end(stream, "stopped", "нет зрителей"), IDLE_STOP_MS);
      }
    });
  }

  attachAgentStream(sid: string, hostId: string, ws: WebSocket) {
    const s = this.bySid.get(sid);
    if (!s || s.hostId !== hostId) return ws.close(4004, "unknown stream");
    s.agentWs = ws;
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return; // {t:"meta"} — справочно
      const buf = data as Buffer;
      const type = buf[0];
      if (type === PKT.SESSION) s.session = buf;
      else if (type === PKT.CONFIG) s.config = buf;
      if (!s.live) {
        s.live = true;
        clearTimeout(s.startTimer);
        for (const v of s.viewers) send(v.ws, { t: "status", state: "live" });
      }
      for (const v of s.viewers) {
        if (v.ws.readyState !== OPEN) continue;
        if (type === PKT.DELTA) {
          if (v.waitKey) continue;
          if (v.ws.bufferedAmount > VIEWER_MAX_BUFFERED) { v.waitKey = true; continue; }
        }
        if (type === PKT.KEY) v.waitKey = false;
        v.ws.send(buf);
      }
    });
    ws.on("close", () => { if (this.bySid.get(sid) === s) this.end(s, "error", "трансляция прервалась на стороне телефона"); });
  }

  agentError(sid: string, reason: string) {
    const s = this.bySid.get(sid);
    if (s) this.end(s, "error", reason);
  }

  hostGone(hostId: string) {
    for (const s of [...this.byDevice.values()]) if (s.hostId === hostId) this.end(s, "error", "агент хоста отключился");
  }

  private end(s: Stream, state: "stopped" | "error", reason: string) {
    if (this.bySid.get(s.sid) !== s) return;
    this.bySid.delete(s.sid);
    this.byDevice.delete(s.deviceId);
    clearTimeout(s.startTimer);
    clearTimeout(s.stopTimer);
    this.agents.sendTo(s.hostId, { t: "stream_stop", sid: s.sid });
    s.agentWs?.close(1000);
    for (const v of s.viewers) {
      send(v.ws, { t: "status", state, reason });
      v.ws.close(1000);
    }
    if (state === "error") this.log.warn({ deviceId: s.deviceId, reason }, "screen stream ended");
  }

  closeAll(reason = "сервер останавливается") { for (const s of [...this.byDevice.values()]) this.end(s, "stopped", reason); }
}
