/**
 * Первый запуск: создать владельца. Использование:
 *   pnpm --filter @pfo/api create-owner <username>
 * Пароль спрашивается без эха. В конце печатается otpauth-ссылка для Google Authenticator (и QR, если установлен qrencode).
 */
import pg from "pg";
import { createInterface } from "node:readline";
import { createUser } from "./auth.js";
import { loadConfig, loadKeys } from "./config.js";

async function askHidden(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const out = rl as unknown as { _writeToOutput: (s: string) => void };
  let muted = false;
  out._writeToOutput = (s: string) => { if (!muted) process.stdout.write(s); };
  return new Promise((res) => {
    rl.question(q, (a) => { rl.close(); process.stdout.write("\n"); res(a); });
    muted = true;
  });
}

const username = process.argv[2];
if (!username) { console.error("usage: create-owner <username>"); process.exit(2); }
const cfg = loadConfig();
const { masterKey } = await loadKeys(cfg);
const db = new pg.Pool({ connectionString: cfg.DATABASE_URL });
const p1 = await askHidden("Пароль (≥ 12 символов): ");
const p2 = await askHidden("Ещё раз: ");
if (p1 !== p2) { console.error("Пароли не совпадают"); process.exit(1); }
try {
  const u = await createUser(db, masterKey, { username, password: p1, role: "owner" });
  console.log("\nВладелец создан. Добавьте в Google Authenticator эту ссылку (или отсканируйте QR):\n");
  console.log(u.otpauth);
  console.log("\nСекрет вручную:", u.secret, "\nСохраните его в надёжном месте — без кода войти нельзя.");
} catch (e) {
  console.error((e as { code?: string }).code === "23505" ? "Владелец уже существует (он может быть только один)." : (e as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
