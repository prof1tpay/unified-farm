import { FromAgent, ToAgent, type SignedAction } from "@pfo/shared";
import WebSocket from "ws";
import type { ActionGuard } from "./guard.js";
import type { Executor } from "./executor.js";
import type { Streams } from "./streams.js";

type Envelope = SignedAction & { serial: string };

export interface ControlOptions {
  api: string;
  apiWs: string;
  token: string;
  hostId: string;
  guard: ActionGuard | null;
  executor: Executor;
  streams: Streams;
  log: (msg: string) => void;
}

/**
 * Управляющий канал агента: постоянный WS к API. Gate толкает подписанные действия сюда сразу после решения,
 * поэтому тап доходит до телефона за миллисекунды, а не за период опроса.
 * Канал упал — агент опрашивает очередь по HTTP раз в 3 с и переподключается с паузой до 10 с.
 */
export class Control {
  private ws?: WebSocket;
  private backoff = 1_000;
  private stopped = false;
  private poller?: NodeJS.Timeout;
  /** Аварийная остановка «всё» (из WS или ответа на heartbeat). */
  halted = false;

  constructor(private readonly o: ControlOptions) {}

  get connected() { return this.ws?.readyState === WebSocket.OPEN; }

  start() {
    this.connect();
    this.poller = setInterval(() => { if (!this.connected) void this.poll(); }, 3_000);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.poller);
    this.ws?.close();
  }

  private connect() {
    if (this.stopped) return;
    const ws = new WebSocket(`${this.o.apiWs}/v1/agent/ws`, {
      headers: { authorization: `Bearer ${this.o.token}`, "x-host-id": this.o.hostId },
    });
    this.ws = ws;
    ws.on("open", () => { this.backoff = 1_000; this.o.log("control channel connected"); });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let msg: ToAgent;
      try {
        msg = ToAgent.parse(JSON.parse(data.toString()));
      } catch {
        this.o.log("control: bad message ignored");
        return;
      }
      if (msg.t === "actions") for (const env of msg.actions) void this.handle(env);
      else if (msg.t === "stream_start") void this.o.streams.start(msg.sid, msg.serial, msg.params);
      else if (msg.t === "stream_stop") this.o.streams.stop(msg.sid);
      else if (msg.t === "halt") this.setHalt(msg.on);
    });
    ws.on("close", () => {
      // Без канала управления видео бесполезно (ввода не будет) — закрываем трансляции, API их перезапросит.
      this.o.streams.stopAll("control channel lost");
      if (this.stopped) return;
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 10_000);
    });
    ws.on("error", (e) => this.o.log(`control ws: ${e.message}`));
  }

  setHalt(on: boolean) {
    if (on === this.halted) return;
    this.halted = on;
    this.o.log(on ? "АВАРИЙНАЯ ОСТАНОВКА: действия не исполняются" : "аварийная остановка снята");
    if (on) this.o.streams.stopAll("emergency stop");
  }

  send(msg: FromAgent) {
    const parsed = FromAgent.parse(msg);
    if (this.connected) {
      this.ws!.send(JSON.stringify(parsed));
      return;
    }
    if (parsed.t === "result") void this.postResult(parsed);
  }

  private async postResult(r: Extract<FromAgent, { t: "result" }>) {
    try {
      await fetch(`${this.o.api}/v1/agent/actions/${r.id}/result`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.o.token}`, "x-host-id": this.o.hostId },
        body: JSON.stringify({ ok: r.ok, detail: r.detail, timing: r.timing }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      this.o.log(`result post failed: ${(e as Error).message}`);
    }
  }

  private async poll() {
    try {
      const res = await fetch(`${this.o.api}/v1/agent/actions`, {
        headers: { authorization: `Bearer ${this.o.token}`, "x-host-id": this.o.hostId },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return;
      const { actions } = (await res.json()) as { actions: Envelope[] };
      for (const env of actions) void this.handle(env);
    } catch {
      /* API недоступен — повторим через 3 с */
    }
  }

  /** Подпись, повтор и лимиты проверяет guard (второй слой, AR3). Без ключа Gate агент не исполняет ничего. */
  async handle(env: Envelope) {
    const received = performance.now();
    if (!this.o.guard) return this.send({ t: "result", id: env.id, ok: false, detail: "агенту не задан GATE_PUBLIC_KEY — действия отклоняются" });
    if (this.halted) return this.send({ t: "result", id: env.id, ok: false, detail: "agent rejected: аварийная остановка" });
    const v = this.o.guard.accept(env);
    if (!v.ok) return this.send({ t: "result", id: env.id, ok: false, detail: `agent rejected: ${v.reason}` });
    const r = await this.o.executor.run(v.action, env.serial, env.id);
    this.send({ t: "result", id: env.id, ok: r.ok, detail: r.detail, timing: { via: r.via, agentMs: Math.round((performance.now() - received) * 10) / 10 } });
  }
}
