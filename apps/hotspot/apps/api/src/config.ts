import os from "node:os";
import path from "node:path";
import { z } from "zod";

const b64len = (n: number) => z.string().refine((s) => Buffer.from(s, "base64").length === n, `must be ${n} bytes base64`);
/** Пустая строка из .env = «не задано». */
const opt = <T extends z.ZodTypeAny>(t: T) => z.preprocess((v) => (v === "" ? undefined : v), t.optional());

const Env = z.object({
  DATABASE_URL: z.string().url(),
  API_HOST: z.string().default("127.0.0.1"), // наружу не слушаем: удалённо — только через туннель
  API_PORT: z.coerce.number().int().default(7300),
  AGENT_TOKEN: z.string().min(32, "AGENT_TOKEN must be at least 32 chars; run scripts/init-secrets.sh"),
  // Ключи: на macOS — в Keychain (keys.ts), здесь пусто. Переменные — только для разработки и CI.
  MASTER_KEY: opt(b64len(32)),
  GATE_PRIVATE_KEY: opt(z.string().min(40)),
  VAULT_KEY: opt(b64len(32)),
  SECURE_COOKIE: z.enum(["0", "1"]).default("0"),
  // APK и прочие файлы. На Mac — рядом с логами приложения, вне репозитория.
  DATA_DIR: z.preprocess((v) => (v === "" ? undefined : v), z.string().default(process.platform === "darwin" ? path.join(os.homedir(), "Library/Application Support/PhoneFarmOS/data") : path.resolve("data"))),
  // Откуда браузеру можно открыть WebSocket экрана.
  ALLOWED_ORIGINS: z.preprocess((v) => (v === "" ? undefined : v), z.string().default("http://127.0.0.1:7301,http://localhost:7301")),
  // Только для проверок: другой адрес Telegram Bot API (фейковый сервер). В работе не задаётся.
  TELEGRAM_API_ROOT: opt(z.string().url()),
  // Бэкапы (M8): папка ежедневных копий и папка с pg_dump/pg_restore (Homebrew postgresql@16 не в PATH launchd).
  BACKUP_DIR: opt(z.string().min(1)),
  PG_BIN: opt(z.string().min(1)),
  MAX_STREAMS_PER_HOST: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(1).max(32).default(4)),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${msg}`);
  }
  return parsed.data;
}

export interface Keys { masterKey: string; gatePrivateKey: string; vaultKey: string }

/** Ключи из окружения или macOS Keychain. Нет ключа — сервис не стартует (fail-closed). */
export async function loadKeys(cfg: Config): Promise<Keys> {
  const { loadKey } = await import("./keys.js");
  return {
    masterKey: await loadKey("master-key", cfg.MASTER_KEY),
    gatePrivateKey: await loadKey("gate-private-key", cfg.GATE_PRIVATE_KEY),
    vaultKey: await loadKey("vault-key", cfg.VAULT_KEY),
  };
}
