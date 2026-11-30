import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SCRCPY_SERVER_SHA256, SCRCPY_VERSION, type HeartbeatResponse } from "@pfo/shared";
import { adbExec, adbExecBuffer, listDevices } from "./adb.js";
import { buildHeartbeat } from "./beat.js";
import { Control } from "./control.js";
import { Executor } from "./executor.js";
import { ActionGuard } from "./guard.js";
import { Streams } from "./streams.js";
import { Collector } from "./telemetry.js";

const API = process.env.API_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 7300}`;
const API_WS = API.replace(/^http/, "ws");
const TOKEN = process.env.AGENT_TOKEN;
const HOST_ID = process.env.HOST_ID ?? os.hostname();
const VERSION = "0.3.0";
const INTERVAL = Number(process.env.HEARTBEAT_MS ?? 15_000);
const ADB = process.env.ADB_PATH ?? "adb";
const log = (msg: string) => console.log(`[agent] ${msg}`);

if (!TOKEN) {
  console.error("AGENT_TOKEN is not set");
  process.exit(1);
}

async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}

/** scrcpy-server ровно той версии, с которой сверен протокол. Чужой файл не отправляем на телефон. */
async function findScrcpyServer(): Promise<string | null> {
  const candidates = [
    process.env.SCRCPY_SERVER_PATH,
    path.join(os.homedir(), "Library/Application Support/PhoneFarmOS", `scrcpy-server-v${SCRCPY_VERSION}`),
  ].filter((p): p is string => !!p && existsSync(p));
  for (const p of candidates) {
    const sum = await sha256File(p);
    if (sum === SCRCPY_SERVER_SHA256) return p;
    log(`scrcpy-server ${p}: SHA-256 не совпадает (${sum.slice(0, 12)}…) — пропускаю`);
  }
  log(`scrcpy-server v${SCRCPY_VERSION} не найден — экран телефона недоступен, ввод пойдёт через adb`);
  return null;
}

async function fetchApk(sha: string) {
  const file = path.join(os.tmpdir(), `pfo-${sha.slice(0, 16)}-${randomBytes(4).toString("hex")}.apk`);
  const cleanup = () => unlink(file).catch(() => {});
  const res = await fetch(`${API}/v1/agent/apks/${sha}`, { headers: { authorization: `Bearer ${TOKEN}`, "x-host-id": HOST_ID } });
  if (!res.ok || !res.body) throw new Error(`APK download failed: ${res.status}`);
  await pipeline(Readable.fromWeb(res.body as never), createWriteStream(file));
  // Ставим ровно тот файл, который одобрил человек: хэш из подписанного Gate действия.
  if ((await sha256File(file)) !== sha) {
    await cleanup();
    throw new Error("APK SHA-256 mismatch — файл не тот, что одобрен");
  }
  return { path: file, cleanup };
}

const exec = adbExec(ADB);
const collector = new Collector(exec);
const serverPath = await findScrcpyServer();
const gateKey = process.env.GATE_PUBLIC_KEY;
if (!gateKey) log("GATE_PUBLIC_KEY не задан — действия будут отклоняться (fail-closed)");

let control: Control;
const streams = new Streams({
  apiWs: API_WS, token: TOKEN, hostId: HOST_ID, adbPath: ADB, serverPath,
  maxStreams: Number(process.env.MAX_STREAMS_PER_HOST || 4),
  onError: (sid, reason) => control.send({ t: "stream_error", sid, reason }),
  log,
});
async function uploadFile(actionId: string, kind: "screenshot" | "logcat", data: Buffer) {
  const res = await fetch(`${API}/v1/agent/actions/${actionId}/file?kind=${kind}`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "x-host-id": HOST_ID, "content-type": "application/octet-stream" },
    body: data,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`upload ${kind} failed: ${res.status}`);
}

const executor = new Executor({ exec, execBuffer: adbExecBuffer(ADB), uploadFile, session: (s) => streams.session(s), fetchApk });
control = new Control({ api: API, apiWs: API_WS, token: TOKEN, hostId: HOST_ID, guard: gateKey ? new ActionGuard(gateKey) : null, executor, streams, log });
control.start();

// Страховка для 72-часовой работы: сбой сети или adb в фоновом обработчике не должен ронять агента.
process.on("unhandledRejection", (e) => console.error(`unhandled rejection: ${(e as Error)?.message ?? e}`));

let stopped = false;
let timer: NodeJS.Timeout | undefined;

async function beat() {
  const hb = await buildHeartbeat({ hostId: HOST_ID, hostName: os.hostname(), os: process.platform, agentVersion: VERSION }, () => listDevices(ADB), collector);
  const mem = process.memoryUsage();
  hb.agent = { rssMb: Math.round(mem.rss / 104_857.6) / 10, heapMb: Math.round(mem.heapUsed / 104_857.6) / 10, uptimeS: Math.floor(process.uptime()) };
  try {
    const res = await fetch(`${API}/v1/agent/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(hb),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error(`heartbeat rejected: ${res.status}`);
    else {
      const r = (await res.json()) as HeartbeatResponse;
      collector.setWatched(r.watch ?? {});
      control.setHalt(r.halt === true);
    }
    if (!hb.adbOk) console.warn("adb unavailable — reporting no device data");
  } catch (e) {
    console.error(`heartbeat failed: ${(e as Error).message}`); // API может перезапускаться — launchd поднимет, мы повторим
  }
}

// Следующий такт — после окончания текущего: медленный телефон не накапливает параллельные опросы.
async function loop() {
  const started = Date.now();
  await beat().catch((e) => console.error(`beat crashed: ${(e as Error).message}`));
  if (!stopped) timer = setTimeout(loop, Math.max(1_000, INTERVAL - (Date.now() - started)));
}

await loop();
const stop = () => { stopped = true; clearTimeout(timer); control.stop(); streams.stopAll("agent stopping"); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
