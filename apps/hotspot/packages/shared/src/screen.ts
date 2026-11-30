import { z } from "zod";
import { ActionSchema, InputSchema } from "./actions.js";

/**
 * M3: протокол экрана и управления.
 *
 *   телефон (scrcpy-server) ─adb forward─▶ агент ─WS /v1/agent/stream/:sid─▶ API ─WS /v1/devices/:id/screen─▶ браузер
 *   браузер ─{t:"input"}─▶ API ─Policy Gate─▶ подписанный конверт ─WS /v1/agent/ws─▶ агент ─scrcpy control─▶ телефон
 *
 * Видео API не хранит и не декодирует: только пересылает. Ввод — всегда действие через Gate, с записью в аудит.
 */

/** Закреплённая версия scrcpy-server: сервер на телефоне требует точного совпадения версии клиента. */
export const SCRCPY_VERSION = "5.0.1";
/** SHA-256 файла scrcpy-server-v5.0.1 из официального релиза (совпадает с install_release.sh в репозитории scrcpy). */
export const SCRCPY_SERVER_SHA256 = "764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536";

/** Пакеты видео по WS: первый байт — тип. */
export const PKT = {
  /** u32 width, u32 height — размер видео; приходит в начале и после поворота экрана. */
  SESSION: 1,
  /** SPS/PPS (Annex B). */
  CONFIG: 2,
  /** u64 pts (мкс) + кадр. */
  KEY: 3,
  DELTA: 4,
} as const;

export const StreamParams = z.object({
  maxSize: z.number().int().min(240).max(4096).default(1024),
  maxFps: z.number().int().min(1).max(60).default(30),
  bitRate: z.number().int().min(250_000).max(20_000_000).default(4_000_000),
});
export type StreamParams = z.infer<typeof StreamParams>;

export const ActionTiming = z.object({
  /** Как исполнено: через scrcpy control (быстро) или adb shell (запасной путь). */
  via: z.enum(["scrcpy", "adb", "none"]),
  /** От получения конверта агентом до конца исполнения, мс. */
  agentMs: z.number().nonnegative(),
});

// ---- агент ↔ API (управляющий канал) ----

export const ToAgent = z.discriminatedUnion("t", [
  z.object({
    t: z.literal("actions"),
    actions: z.array(z.object({
      id: z.string(), action: ActionSchema, issuedAt: z.number(), expiresAt: z.number(), sig: z.string(),
      serial: z.string().min(1).max(128),
    })),
  }),
  z.object({ t: z.literal("stream_start"), sid: z.string().uuid(), serial: z.string().min(1).max(128), params: StreamParams }),
  z.object({ t: z.literal("stream_stop"), sid: z.string().uuid() }),
  /** Аварийная остановка «всё»: агент перестаёт исполнять что-либо до снятия. */
  z.object({ t: z.literal("halt"), on: z.boolean() }),
]);
export type ToAgent = z.infer<typeof ToAgent>;

export const FromAgent = z.discriminatedUnion("t", [
  z.object({
    t: z.literal("result"), id: z.string().uuid(), ok: z.boolean(), detail: z.string().max(5000).default(""),
    timing: ActionTiming.optional(),
  }),
  z.object({ t: z.literal("stream_error"), sid: z.string().uuid(), reason: z.string().max(500) }),
]);
export type FromAgent = z.infer<typeof FromAgent>;

// ---- браузер ↔ API ----

export const FromViewer = z.object({ t: z.literal("input"), rid: z.number().int().nonnegative(), input: InputSchema });
export type FromViewer = z.infer<typeof FromViewer>;

export type ToViewer =
  | { t: "status"; state: "starting" | "live" | "stopped" | "error"; reason?: string }
  | { t: "input_ack"; rid: number; decision: "allow" | "needs_approval" | "deny"; reason: string; actionId: string }
  | { t: "input_done"; rid: number; ok: boolean; detail: string; serverMs: number; agentMs?: number; via?: string };
