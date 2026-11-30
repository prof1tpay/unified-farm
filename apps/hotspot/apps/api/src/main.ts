import pg from "pg";
import { buildApp } from "./app.js";
import { loadConfig, loadKeys } from "./config.js";
import { Vault } from "./vault.js";
import { startMaintenance } from "./maintenance.js";
import { migrate, MIGRATIONS_DIR } from "./migrate.js";
import path from "node:path";
import { Backups } from "./backup.js";

const cfg = loadConfig();
const keys = await loadKeys(cfg);
const vault = await Vault.create(keys.vaultKey);
const db = new pg.Pool({ connectionString: cfg.DATABASE_URL });
// Postgres перезапустился (обновление, сон Mac) — простаивающее соединение шлёт 'error'. Без обработчика Node завершил бы API;
// пул сам выбросит сломанное соединение и откроет новое при следующем запросе.
db.on("error", (e) => console.error(`postgres idle client error: ${e.message}`));
await migrate(db, MIGRATIONS_DIR);
const backups = new Backups({ db, databaseUrl: cfg.DATABASE_URL, dir: cfg.BACKUP_DIR ?? path.join(cfg.DATA_DIR, "backups"), pgBin: cfg.PG_BIN,
  log: { info: (o, m) => app.log.info(o as object, m), error: (o, m) => app.log.error(o as object, m) } });
const app = buildApp({
  db, agentToken: cfg.AGENT_TOKEN, masterKey: keys.masterKey, gatePrivateKey: keys.gatePrivateKey, vault, secureCookie: cfg.SECURE_COOKIE === "1",
  dataDir: cfg.DATA_DIR, allowedOrigins: cfg.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean),
  maxStreamsPerHost: cfg.MAX_STREAMS_PER_HOST, startTelegram: true, telegramApiRoot: cfg.TELEGRAM_API_ROOT, backups,
});

const stopMaintenance = await startMaintenance(db, app.log, cfg.DATA_DIR, app.pfo.chief, backups);

const shutdown = async () => {
  stopMaintenance();
  await app.close();
  await db.end();
  process.exit(0);
};
// Страховка для 72-часовой работы: случайная ошибка базы в фоновом обработчике не должна ронять API.
process.on("unhandledRejection", (e) => app.log.error({ err: e }, "unhandled rejection"));
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ host: cfg.API_HOST, port: cfg.API_PORT });
