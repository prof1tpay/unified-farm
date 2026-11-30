#!/usr/bin/env node
// Фейковый scrcpy-server v5 для тестов и сквозных прогонов без телефона.
// Протокол как у настоящего (tunnel_forward): 1-е соединение = видео (пустой байт, codec id, сессия, пакеты),
// 2-е = управление (разбираем и пишем в журнал с меткой времени — для замера задержки).
// Использование: node fake-scrcpy.mjs <port>
//   FAKE_SCRCPY_H264 — Annex B файл (ffmpeg); без него шлём синтетические пакеты
//   FAKE_SCRCPY_SIZE — WxH видео (по умолчанию 540x960)
//   FAKE_SCRCPY_CONTROL_LOG — куда писать полученные сообщения управления (JSON lines)
import { appendFileSync, readFileSync } from "node:fs";
import net from "node:net";

const port = Number(process.argv[2]);
const [W, H] = (process.env.FAKE_SCRCPY_SIZE ?? "540x960").split("x").map(Number);
const LOG = process.env.FAKE_SCRCPY_CONTROL_LOG;

function units(file) {
  const b = readFileSync(file);
  const starts = [];
  for (let i = 0; i + 3 < b.length; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && (b[i + 2] === 1 || (b[i + 2] === 0 && b[i + 3] === 1))) {
      starts.push(i);
      i += 2;
    }
  }
  const nals = starts.map((s, k) => b.subarray(s, starts[k + 1] ?? b.length));
  const hdr = (n) => (n[2] === 1 ? 3 : 4);
  const type = (n) => n[hdr(n)] & 0x1f;
  // Кадр (access unit) = все слайсы одного изображения, как буфер MediaCodec у настоящего scrcpy.
  // Новый кадр начинается со слайса, у которого first_mb_in_slice = 0 (первый бит ue(v) = 1).
  const config = [], frames = [];
  let cur = null, pre = [];
  for (const n of nals) {
    const t = type(n);
    if (t === 7 || t === 8) { if (!frames.length && !cur) config.push(n); continue; }
    if (t === 1 || t === 5) {
      const firstMb0 = (n[hdr(n) + 1] & 0x80) !== 0;
      if (firstMb0 || !cur) {
        if (cur) frames.push({ key: cur.key, data: Buffer.concat(cur.parts) });
        cur = { key: t === 5, parts: [...pre] };
        pre = [];
      }
      cur.parts.push(n);
    } else if (t !== 9) pre.push(n); // SEI и т.п. — к следующему кадру; AUD не нужен
  }
  if (cur) frames.push({ key: cur.key, data: Buffer.concat(cur.parts) });
  return { config: Buffer.concat(config), frames };
}

const src = process.env.FAKE_SCRCPY_H264
  ? units(process.env.FAKE_SCRCPY_H264)
  : { config: Buffer.from([0, 0, 0, 1, 0x67, 1, 2, 3]), frames: Array.from({ length: 30 }, (_, i) => ({ key: i % 30 === 0, data: Buffer.from([0, 0, 0, 1, i % 30 === 0 ? 0x65 : 0x41, i]) })) };

const header = (ptsFlags, size) => { const h = Buffer.alloc(12); h.writeBigUInt64BE(ptsFlags, 0); h.writeUInt32BE(size, 8); return h; };
const session = () => { const h = Buffer.alloc(12); h.writeUInt32BE(0x80000000, 0); h.writeUInt32BE(W, 4); h.writeUInt32BE(H, 8); return h; };

function parseControl(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const t = buf[i];
    if (t === 2 && buf.length - i >= 32) {
      out.push({ type: "touch", action: buf[i + 1], x: buf.readInt32BE(i + 10), y: buf.readInt32BE(i + 14), w: buf.readUInt16BE(i + 18), h: buf.readUInt16BE(i + 20), pressure: buf.readUInt16BE(i + 22) });
      i += 32;
    } else if (t === 0 && buf.length - i >= 14) {
      out.push({ type: "key", action: buf[i + 1], keycode: buf.readInt32BE(i + 2) }); i += 14;
    } else if (t === 1 && buf.length - i >= 5 && buf.length - i >= 5 + buf.readUInt32BE(i + 1)) {
      const n = buf.readUInt32BE(i + 1); out.push({ type: "text", text: buf.subarray(i + 5, i + 5 + n).toString() }); i += 5 + n;
    } else if (t === 9 && buf.length - i >= 14 && buf.length - i >= 14 + buf.readUInt32BE(i + 10)) {
      const n = buf.readUInt32BE(i + 10); out.push({ type: "clipboard", paste: buf[i + 9] === 1, text: buf.subarray(i + 14, i + 14 + n).toString() }); i += 14 + n;
    } else break;
  }
  return { msgs: out, rest: buf.subarray(i) };
}

let video = null;
const server = net.createServer((s) => {
  s.setNoDelay(true);
  if (!video) {
    video = s;
    s.write(Buffer.from([0])); // пустой байт: признак, что на том конце действительно сервер
    s.on("error", () => process.exit(0));
    s.on("close", () => process.exit(0));
    return;
  }
  // управление подключено — начинаем видео
  let rest = Buffer.alloc(0);
  s.on("data", (d) => {
    const r = parseControl(Buffer.concat([rest, d]));
    rest = r.rest;
    if (LOG) for (const m of r.msgs) appendFileSync(LOG, JSON.stringify({ ts: Date.now(), ...m }) + "\n");
  });
  s.on("close", () => process.exit(0));
  const codec = Buffer.alloc(4); codec.writeUInt32BE(0x68323634, 0);
  video.write(Buffer.concat([codec, session(), header(1n << 62n, src.config.length), src.config]));
  let i = 0;
  const tick = () => {
    const f = src.frames[i % src.frames.length];
    const pts = BigInt(i) * 33333n;
    video.write(Buffer.concat([header(f.key ? pts | (1n << 61n) : pts, f.data.length), f.data]));
    i++;
  };
  // ровно с первого кадра последовательности (ключевого), дальше по кругу
  tick();
  setInterval(tick, 33);
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
