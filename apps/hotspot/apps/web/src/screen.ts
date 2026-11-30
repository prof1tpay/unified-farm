/**
 * Клиент экрана телефона: WebSocket → H.264 (Annex B) → WebCodecs VideoDecoder → canvas.
 * Ввод: касание/свайп по canvas → координаты в кадре видео → {t:"input"} → API → Policy Gate → агент.
 * Ничего не рисуем «от себя»: нет кадра — нет картинки, нет связи — так и пишем.
 */

export const PKT = { SESSION: 1, CONFIG: 2, KEY: 3, DELTA: 4 } as const;

export type Input =
  | { kind: "tap"; x: number; y: number; frame: { w: number; h: number } }
  | { kind: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs: number; frame: { w: number; h: number } }
  | { kind: "text"; text: string }
  | { kind: "key"; keycode: number };

export type ScreenState = "connecting" | "starting" | "live" | "stopped" | "error";

export interface ScreenHandlers {
  onState(state: ScreenState, reason?: string): void;
  /** Ввод исполнен на телефоне: полное время от отправки из браузера до доклада агента. */
  onInputDone(r: { rid: number; ok: boolean; detail: string; clientMs: number; serverMs: number; via?: string }): void;
  onInputDenied(reason: string): void;
}

/** codec string из SPS: avc1.PPCCLL (profile, constraints, level). */
export function codecFromConfig(config: Uint8Array): string | null {
  for (let i = 0; i + 4 < config.length; i++) {
    const sc3 = config[i] === 0 && config[i + 1] === 0 && config[i + 2] === 1;
    if (!sc3) continue;
    const nal = config[i + 3]!;
    if ((nal & 0x1f) === 7 && i + 6 < config.length) {
      const hex = (b: number) => b.toString(16).padStart(2, "0");
      return `avc1.${hex(config[i + 4]!)}${hex(config[i + 5]!)}${hex(config[i + 6]!)}`;
    }
  }
  return null;
}

/** Точка в CSS-пикселях элемента → пиксели кадра видео. */
export function toFrame(px: number, py: number, rect: { width: number; height: number }, frame: { w: number; h: number }) {
  const x = Math.round((px / rect.width) * frame.w);
  const y = Math.round((py / rect.height) * frame.h);
  return { x: Math.min(frame.w - 1, Math.max(0, x)), y: Math.min(frame.h - 1, Math.max(0, y)) };
}

/** Тап, если палец почти не сдвинулся и быстро отпущен; иначе свайп с реальной длительностью жеста. */
export function gesture(a: { x: number; y: number; t: number }, b: { x: number; y: number; t: number }, frame: { w: number; h: number }): Input {
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const dt = b.t - a.t;
  if (dist < Math.max(8, frame.w * 0.02) && dt < 500) return { kind: "tap", x: a.x, y: a.y, frame };
  return { kind: "swipe", x1: a.x, y1: a.y, x2: b.x, y2: b.y, durationMs: Math.round(Math.min(10_000, Math.max(50, dt))), frame };
}

export class ScreenClient {
  private ws?: WebSocket;
  private decoder?: VideoDecoder;
  private config?: Uint8Array;
  private codec?: string;
  private needKey = true;
  private rid = 0;
  private sent = new Map<number, number>();
  private down?: { x: number; y: number; t: number };
  frame: { w: number; h: number } | null = null;
  private ctx: CanvasRenderingContext2D;

  constructor(private readonly deviceId: string, private readonly canvas: HTMLCanvasElement, private readonly h: ScreenHandlers) {
    this.ctx = canvas.getContext("2d")!;
  }

  static supported() { return typeof VideoDecoder !== "undefined"; }

  connect() {
    this.h.onState("connecting");
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/v1/devices/${this.deviceId}/screen`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onmessage = (e) => (typeof e.data === "string" ? this.onText(e.data) : this.onPacket(new Uint8Array(e.data)));
    ws.onclose = () => this.h.onState("stopped", "closed");
    ws.onerror = () => this.h.onState("error", "apiDown");
    this.bindPointer();
  }

  close() {
    this.ws?.close();
    if (this.decoder?.state !== "closed") this.decoder?.close();
  }

  send(input: Input) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const rid = ++this.rid;
    this.sent.set(rid, performance.now());
    this.ws.send(JSON.stringify({ t: "input", rid, input }));
  }

  private onText(s: string) {
    const m = JSON.parse(s);
    if (m.t === "status") this.h.onState(m.state, m.reason);
    else if (m.t === "input_ack" && m.decision !== "allow") {
      this.sent.delete(m.rid);
      this.h.onInputDenied(m.reason);
    } else if (m.t === "input_done") {
      const t0 = this.sent.get(m.rid);
      this.sent.delete(m.rid);
      this.h.onInputDone({ rid: m.rid, ok: m.ok, detail: m.detail, clientMs: t0 === undefined ? -1 : performance.now() - t0, serverMs: m.serverMs, via: m.via });
    }
  }

  private onPacket(p: Uint8Array) {
    const type = p[0];
    const body = p.subarray(1);
    if (type === PKT.SESSION) {
      const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
      this.frame = { w: v.getUint32(0), h: v.getUint32(4) };
      this.canvas.width = this.frame.w;
      this.canvas.height = this.frame.h;
      this.needKey = true;
    } else if (type === PKT.CONFIG) {
      this.config = body.slice();
      const codec = codecFromConfig(this.config);
      if (codec && codec !== this.codec) this.configure(codec);
      this.needKey = true;
    } else if (type === PKT.KEY || type === PKT.DELTA) {
      const d = this.decoder;
      if (!d || d.state !== "configured") return;
      const key = type === PKT.KEY;
      if (!key && (this.needKey || d.decodeQueueSize > 8)) { this.needKey = true; return; } // отстаём — ждём ключевой кадр
      const view = new DataView(body.buffer, body.byteOffset, 8);
      const pts = Number(view.getBigUint64(0));
      let data = body.subarray(8);
      if (key && this.config) { // в Annex B без description SPS/PPS идут вместе с ключевым кадром
        const joined = new Uint8Array(this.config.length + data.length);
        joined.set(this.config, 0);
        joined.set(data, this.config.length);
        data = joined;
      }
      try {
        d.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: pts, data }));
        if (key) this.needKey = false;
      } catch {
        this.needKey = true;
      }
    }
  }

  private errors: number[] = [];

  private configure(codec: string) {
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.codec = codec;
    this.needKey = true;
    this.decoder = new VideoDecoder({
      output: (f) => { this.ctx.drawImage(f, 0, 0, this.canvas.width, this.canvas.height); f.close(); },
      // Сбой декодера (битый кадр) — пересоздаём и ждём ключевой кадр. Только если сбои повторяются — показываем ошибку.
      error: (e) => {
        const now = performance.now();
        this.errors = [...this.errors.filter((t) => now - t < 10_000), now];
        if (this.errors.length > 3) { this.h.onState("error", `decoder:${e.message}`); return; }
        this.configure(codec);
      },
    });
    this.decoder.configure({ codec, optimizeForLatency: true });
  }

  private point(e: PointerEvent) {
    const r = this.canvas.getBoundingClientRect();
    return { ...toFrame(e.clientX - r.left, e.clientY - r.top, r, this.frame!), t: performance.now() };
  }

  private bindPointer() {
    const c = this.canvas;
    c.onpointerdown = (e) => {
      if (!this.frame) return;
      c.setPointerCapture(e.pointerId);
      this.down = this.point(e);
    };
    c.onpointerup = (e) => {
      if (!this.frame || !this.down) return;
      this.send(gesture(this.down, this.point(e), this.frame));
      this.down = undefined;
    };
    c.onpointercancel = () => { this.down = undefined; };
  }
}
