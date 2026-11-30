import { PKT, type StreamParams } from "@pfo/shared";
import WebSocket from "ws";
import { ScrcpySession, type VideoPacket } from "./scrcpy.js";

/** Видео → WS-пакет: [тип][...]. Формат описан в shared/screen.ts. */
export function encodePacket(p: VideoPacket): Buffer {
  switch (p.kind) {
    case "session": {
      const b = Buffer.alloc(9);
      b.writeUInt8(PKT.SESSION, 0);
      b.writeUInt32BE(p.w, 1);
      b.writeUInt32BE(p.h, 5);
      return b;
    }
    case "config":
      return Buffer.concat([Buffer.from([PKT.CONFIG]), p.data]);
    case "frame": {
      const head = Buffer.alloc(9);
      head.writeUInt8(p.key ? PKT.KEY : PKT.DELTA, 0);
      head.writeBigUInt64BE(p.pts, 1);
      return Buffer.concat([head, p.data]);
    }
  }
}

/** Больше — сеть не успевает: выбрасываем промежуточные кадры до следующего ключевого (память не растёт). */
const MAX_BUFFERED = 8 * 1024 * 1024;

export interface StreamsOptions {
  apiWs: string;
  token: string;
  hostId: string;
  adbPath: string;
  serverPath: string | null;
  maxStreams: number;
  onError: (sid: string, reason: string) => void;
  log: (msg: string) => void;
}

interface Live { sid: string; serial: string; session: ScrcpySession; ws: WebSocket }

export class Streams {
  private bySid = new Map<string, Live>();
  private bySerial = new Map<string, Live>();

  constructor(private readonly o: StreamsOptions) {}

  session(serial: string): ScrcpySession | undefined {
    return this.bySerial.get(serial)?.session;
  }

  get count() { return this.bySid.size; }

  async start(sid: string, serial: string, params: StreamParams) {
    if (!this.o.serverPath) return this.o.onError(sid, "scrcpy-server не установлен или не той версии — см. install-macos.sh");
    const old = this.bySerial.get(serial);
    if (old) this.stop(old.sid, "replaced");
    if (this.bySid.size >= this.o.maxStreams) return this.o.onError(sid, `не больше ${this.o.maxStreams} трансляций на хост`);

    const session = new ScrcpySession({ adbPath: this.o.adbPath, serial, serverPath: this.o.serverPath, params });
    const ws = new WebSocket(`${this.o.apiWs}/v1/agent/stream/${sid}`, {
      headers: { authorization: `Bearer ${this.o.token}`, "x-host-id": this.o.hostId },
    });
    const live: Live = { sid, serial, session, ws };
    this.bySid.set(sid, live);
    this.bySerial.set(serial, live);

    let waitKey = false;
    session.on("packet", (p: VideoPacket) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (p.kind === "frame" && !p.key) {
        if (waitKey) return;
        if (ws.bufferedAmount > MAX_BUFFERED) { waitKey = true; return; }
      }
      if (p.kind === "frame" && p.key) waitKey = false;
      ws.send(encodePacket(p), { binary: true });
    });
    session.once("close", (reason: string) => {
      this.o.log(`stream ${sid} closed: ${reason}`);
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, reason.slice(0, 120));
      this.forget(live);
    });
    ws.once("close", () => { session.close("viewer side closed"); this.forget(live); });
    ws.on("error", (e) => this.o.log(`stream ${sid} ws error: ${e.message}`));

    try {
      await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
      await session.start();
      ws.send(JSON.stringify({ t: "meta", codec: "h264" }));
    } catch (e) {
      const reason = (e as Error).message.slice(0, 400);
      this.o.onError(sid, reason);
      session.close(reason);
      ws.terminate();
      this.forget(live);
    }
  }

  stop(sid: string, reason = "stopped") {
    const l = this.bySid.get(sid);
    if (!l) return;
    l.session.close(reason);
    l.ws.close(1000);
    this.forget(l);
  }

  stopAll(reason: string) {
    for (const sid of [...this.bySid.keys()]) this.stop(sid, reason);
  }

  private forget(l: Live) {
    if (this.bySid.get(l.sid) === l) this.bySid.delete(l.sid);
    if (this.bySerial.get(l.serial) === l) this.bySerial.delete(l.serial);
  }
}
