import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { randomInt } from "node:crypto";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SCRCPY_VERSION, type StreamParams } from "@pfo/shared";

const run = promisify(execFile);

/**
 * Клиент протокола scrcpy v5.0.1 (сверено с исходниками: ControlMessageReader, Streamer, DesktopConnection).
 * Сервер работает на телефоне через app_process; видео H.264 и сокет управления идут через `adb forward`.
 */

// ---------- сообщения управления (клиент → телефон) ----------

export const CTRL = { INJECT_KEYCODE: 0, INJECT_TEXT: 1, INJECT_TOUCH: 2, SET_CLIPBOARD: 9 } as const;
export const TOUCH = { DOWN: 0, UP: 1, MOVE: 2 } as const;
export const KEY = { DOWN: 0, UP: 1 } as const;
/** POINTER_ID_GENERIC_FINGER: обычный палец (не мышь). */
const POINTER_FINGER = -2n;
export const INJECT_TEXT_MAX = 300;

/** 32 байта: type, action, pointerId(8), x(4), y(4), w(2), h(2), pressure(u16 fixed), actionButton(4), buttons(4). */
export function encodeTouch(action: number, x: number, y: number, w: number, h: number, pressure: number): Buffer {
  const b = Buffer.alloc(32);
  b.writeUInt8(CTRL.INJECT_TOUCH, 0);
  b.writeUInt8(action, 1);
  b.writeBigInt64BE(POINTER_FINGER, 2);
  b.writeInt32BE(Math.round(x), 10);
  b.writeInt32BE(Math.round(y), 14);
  b.writeUInt16BE(w, 18);
  b.writeUInt16BE(h, 20);
  b.writeUInt16BE(pressure >= 1 ? 0xffff : Math.max(0, Math.round(pressure * 0x10000)), 22);
  b.writeInt32BE(0, 24);
  b.writeInt32BE(0, 28);
  return b;
}

/** 14 байт: type, action, keycode(4), repeat(4), metaState(4). */
export function encodeKey(action: number, keycode: number): Buffer {
  const b = Buffer.alloc(14);
  b.writeUInt8(CTRL.INJECT_KEYCODE, 0);
  b.writeUInt8(action, 1);
  b.writeInt32BE(keycode, 2);
  b.writeInt32BE(0, 6);
  b.writeInt32BE(0, 10);
  return b;
}

/** INJECT_TEXT: type, len(4), utf8. Сервер вводит посимвольно через раскладку — годится только для ASCII. */
export function encodeText(text: string): Buffer {
  const data = Buffer.from(text, "utf8");
  if (data.length > INJECT_TEXT_MAX) throw new Error("text too long for INJECT_TEXT");
  const b = Buffer.alloc(5 + data.length);
  b.writeUInt8(CTRL.INJECT_TEXT, 0);
  b.writeUInt32BE(data.length, 1);
  data.copy(b, 5);
  return b;
}

/** SET_CLIPBOARD с paste=true: любой Unicode (кириллица). type, sequence(8)=0 (без подтверждения), paste(1), len(4), utf8. */
export function encodeClipboardPaste(text: string): Buffer {
  const data = Buffer.from(text, "utf8");
  const b = Buffer.alloc(14 + data.length);
  b.writeUInt8(CTRL.SET_CLIPBOARD, 0);
  b.writeBigUInt64BE(0n, 1);
  b.writeUInt8(1, 9);
  b.writeUInt32BE(data.length, 10);
  data.copy(b, 14);
  return b;
}

export const isPlainAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

// ---------- видеопоток (телефон → клиент) ----------

export const CODEC_H264 = 0x68323634; // "h264"
const FLAG_SESSION = 1n << 63n;
const FLAG_CONFIG = 1n << 62n;
const FLAG_KEY = 1n << 61n;
const PTS_MASK = FLAG_KEY - 1n;
const MAX_PACKET = 16 * 1024 * 1024;

export type VideoPacket =
  | { kind: "session"; w: number; h: number }
  | { kind: "config"; data: Buffer }
  | { kind: "frame"; key: boolean; pts: bigint; data: Buffer };

/**
 * Пошаговый разбор: 4 байта codec id, затем 12-байтные заголовки.
 * Старший бит заголовка = сессия (u32 флаги, u32 ширина, u32 высота, без тела) — в начале и после поворота.
 * Иначе: u64 pts с флагами config/key + u32 размер, затем тело.
 */
export class VideoDemuxer {
  private buf: Buffer = Buffer.alloc(0);
  private codecSeen = false;

  push(chunk: Buffer): VideoPacket[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: VideoPacket[] = [];
    if (!this.codecSeen) {
      if (this.buf.length < 4) return out;
      const codec = this.buf.readUInt32BE(0);
      if (codec === 0 || codec === 1) throw new Error(codec === 1 ? "video stream disabled by device (error)" : "video stream disabled by device");
      if (codec !== CODEC_H264) throw new Error(`unexpected codec 0x${codec.toString(16)}`);
      this.codecSeen = true;
      this.buf = this.buf.subarray(4);
    }
    for (;;) {
      if (this.buf.length < 12) break;
      const head = this.buf.readBigUInt64BE(0);
      if (head & FLAG_SESSION) {
        out.push({ kind: "session", w: this.buf.readUInt32BE(4), h: this.buf.readUInt32BE(8) });
        this.buf = this.buf.subarray(12);
        continue;
      }
      const size = this.buf.readUInt32BE(8);
      if (size > MAX_PACKET) throw new Error(`packet too large: ${size}`);
      if (this.buf.length < 12 + size) break;
      const data = Buffer.from(this.buf.subarray(12, 12 + size)); // копия: исходный буфер дальше режется
      this.buf = this.buf.subarray(12 + size);
      if (head & FLAG_CONFIG) out.push({ kind: "config", data });
      else out.push({ kind: "frame", key: (head & FLAG_KEY) !== 0n, pts: head & PTS_MASK, data });
    }
    return out;
  }
}

// ---------- сессия ----------

export interface SessionOptions {
  adbPath: string;
  serial: string;
  serverPath: string;
  params: StreamParams;
  connectTimeoutMs?: number;
}

const DEVICE_JAR = "/data/local/tmp/scrcpy-server.jar";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Одна трансляция с одного телефона. События: "packet" (VideoPacket), "close" (reason).
 * В режиме forward соединение с портом adb принимает сразу, даже если сервер ещё не запущен,
 * поэтому ждём «пустой» байт — только он подтверждает, что на том конце scrcpy.
 */
export class ScrcpySession extends EventEmitter {
  videoSize: { w: number; h: number } | null = null;
  private proc?: ChildProcess;
  private video?: net.Socket;
  private control?: net.Socket;
  private port = 0;
  private closed = false;
  private stderr = "";

  constructor(private readonly o: SessionOptions) {
    super();
  }

  private adb(args: string[], timeout = 15_000) {
    return run(this.o.adbPath, ["-s", this.o.serial, ...args], { timeout });
  }

  async start(): Promise<void> {
    const { params } = this.o;
    await this.adb(["push", this.o.serverPath, DEVICE_JAR], 30_000);
    this.port = await freePort();
    const scid = randomInt(0, 0x7fffffff).toString(16).padStart(8, "0");
    await this.adb(["forward", `tcp:${this.port}`, `localabstract:scrcpy_${scid}`]);
    // Аргументы — наши константы и числа из схемы; внешних строк в командной строке нет.
    this.proc = spawn(this.o.adbPath, [
      "-s", this.o.serial, "shell",
      `CLASSPATH=${DEVICE_JAR}`, "app_process", "/", "com.genymobile.scrcpy.Server", SCRCPY_VERSION,
      `scid=${scid}`, "log_level=info", "audio=false", "video_codec=h264",
      `max_size=${params.maxSize}`, `max_fps=${params.maxFps}`, `video_bit_rate=${params.bitRate}`,
      "tunnel_forward=true", "control=true", "send_device_meta=false", "clipboard_autosync=false", "cleanup=true",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    const keep = (d: Buffer) => { this.stderr = (this.stderr + d.toString()).slice(-2000); };
    this.proc.stdout?.on("data", keep);
    this.proc.stderr?.on("data", keep);
    this.proc.once("exit", (code) => this.close(`scrcpy-server exited (${code}): ${this.stderr.trim().split("\n").slice(-3).join(" | ")}`));

    const { socket, rest } = await this.connectFirst(this.o.connectTimeoutMs ?? 8_000);
    this.video = socket;
    this.control = await this.connect();
    this.control.on("data", () => {}); // сообщения с телефона (буфер обмена и т.п.) не нужны — просто вычитываем
    this.control.on("error", () => {});
    this.control.on("close", () => this.close("control socket closed"));

    const demux = new VideoDemuxer();
    const feed = (chunk: Buffer) => {
      try {
        for (const p of demux.push(chunk)) {
          if (p.kind === "session") this.videoSize = { w: p.w, h: p.h };
          this.emit("packet", p);
        }
      } catch (e) {
        this.close(`bad video stream: ${(e as Error).message}`);
      }
    };
    if (rest.length) feed(rest);
    socket.on("data", feed);
    socket.resume();
    socket.on("error", () => {});
    socket.on("close", () => this.close("video socket closed"));
  }

  private connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const s = net.connect(this.port, "127.0.0.1");
      s.setNoDelay(true);
      s.once("connect", () => resolve(s));
      s.once("error", reject);
    });
  }

  private async connectFirst(timeoutMs: number): Promise<{ socket: net.Socket; rest: Buffer }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.closed) throw new Error(`scrcpy-server failed: ${this.stderr.trim().slice(-300)}`);
      const r = await new Promise<{ socket: net.Socket; rest: Buffer } | null>((resolve) => {
        const s = net.connect(this.port, "127.0.0.1");
        s.setNoDelay(true);
        const fail = () => { s.destroy(); resolve(null); };
        const timer = setTimeout(fail, 1_000);
        const onClose = () => { clearTimeout(timer); resolve(null); };
        s.once("data", (d: Buffer) => {
          clearTimeout(timer);
          s.removeListener("close", onClose);
          // Пауза до подключения обработчика в start(): иначе следующий кусок видео уйдёт в пустоту.
          s.pause();
          if (d[0] !== 0) { s.destroy(); resolve(null); return; }
          resolve({ socket: s, rest: d.subarray(1) });
        });
        s.once("error", () => { clearTimeout(timer); fail(); });
        s.once("close", onClose);
      });
      if (r) return r;
      await sleep(150);
    }
    throw new Error(`scrcpy-server did not answer in ${timeoutMs} ms ${this.stderr.trim().slice(-300)}`);
  }

  get live() { return !this.closed && !!this.control; }

  send(msg: Buffer): boolean {
    if (!this.control || this.closed) return false;
    this.control.write(msg);
    return true;
  }

  close(reason = "stopped") {
    if (this.closed) return;
    this.closed = true;
    this.video?.destroy();
    this.control?.destroy();
    this.proc?.kill("SIGTERM");
    if (this.port) this.adb(["forward", "--remove", `tcp:${this.port}`]).catch(() => {});
    this.emit("close", reason);
  }
}
