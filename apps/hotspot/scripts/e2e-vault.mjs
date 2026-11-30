// Сквозная проверка M5 в браузере: SIM → аккаунт → пароль в хранилище → показ по свежему TOTP (30 с) →
// поиск значения в логе живого API, в журнале событий и в pg_dump всей базы (критерий L «Vault»).
// Нужно: pnpm build, пустая база, playwright, pg_dump. Переменные как у scripts/e2e-screen.mjs + VAULT_KEY.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
const R = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const S = mkdtempSync(path.join(os.tmpdir(), "pfo-e2e5-"));
const req = createRequire(`${R}/apps/api/package.json`);
const { authenticator } = req("otplib");
const pg = req("pg");
const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const { createUser } = await import(`${R}/apps/api/dist/auth.js`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const MARKER = `E2e-Pass-${Date.now().toString(36)}-Ключ`;
const DEV = `${S}/devices.txt`;
writeFileSync(DEV, "emulator-5554\tdevice\n");
let apiLog = "";
const procs = [];
const run = (name, cmd, args, env = {}) => {
  const p = spawn(cmd, args, { cwd: R, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  if (name === "api") { p.stdout.on("data", (d) => (apiLog += d)); p.stderr.on("data", (d) => (apiLog += d)); }
  procs.push(p);
};
process.on("exit", () => procs.forEach((p) => { try { process.kill(-p.pid, "SIGTERM"); } catch { p.kill(); } }));
const codeFor = (secret, step) => { authenticator.options = { step: 30, window: 0, epoch: (Math.floor(Date.now() / 30000) + step) * 30000 }; const c = authenticator.generate(secret); authenticator.options = { step: 30, window: 1 }; return c; };

run("api", "node", [`${R}/apps/api/dist/main.js`], { LOG_LEVEL: "info", DATA_DIR: `${S}/data`, API_PORT: "7300" });
await sleep(2500);
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const u = await createUser(db, process.env.MASTER_KEY, { username: "owner", password: "correct horse battery", role: "owner" });
run("agent", "node", [`${R}/apps/agent/dist/main.js`], { API_PORT: "7300", ADB_PATH: `${R}/apps/agent/test/fake-adb.sh`, FAKE_ADB_DEVICES: DEV, FAKE_ADB_STATE: `${S}/adb`, HOST_ID: "mac-e2e" });
run("web", "pnpm", ["--filter", "@pfo/web", "start"]);
await sleep(4000);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark" });
await page.goto("http://127.0.0.1:7301/");
await page.getByLabel("Логин").fill("owner");
await page.getByLabel("Пароль").fill("correct horse battery");
await page.getByLabel("Код из Google Authenticator").fill(codeFor(u.secret, -1));
await page.getByRole("button", { name: "Войти" }).click();
await page.getByRole("heading", { name: "Обзор" }).waitFor({ timeout: 20000 }); // M7: после входа — «Обзор»
await page.goto("http://127.0.0.1:7301/#/devices");
await page.getByText("Новые телефоны").waitFor({ timeout: 20000 });
await page.getByLabel("Имя").fill("Эмулятор 1");
await page.getByPlaceholder("новая группа").fill("Стол");
await page.getByRole("button", { name: "Добавить в реестр" }).click();
await page.getByRole("link", { name: "Эмулятор 1" }).waitFor();

await page.goto("http://127.0.0.1:7301/#/sims");
await page.getByRole("button", { name: "Новая SIM" }).click();
await page.getByLabel("Номер").fill("+79001234567");
await page.getByLabel("Оператор").fill("МТС");
await page.getByLabel("Телефон").selectOption({ label: "Эмулятор 1" });
await page.getByRole("button", { name: "Добавить", exact: true }).click();
await page.getByText("+79001234567").waitFor();
log("UI: SIM добавлена");

await page.goto("http://127.0.0.1:7301/#/accounts");
await page.getByRole("button", { name: "Новый аккаунт" }).click();
await page.getByLabel("Логин", { exact: true }).fill("farm_tt_01");
await page.getByLabel("Телефон").first().selectOption({ label: "Эмулятор 1" });
await page.getByLabel("SIM").selectOption({ index: 1 });
await page.getByRole("button", { name: "Добавить", exact: true }).click();
await page.getByRole("cell", { name: "farm_tt_01" }).click();
await page.getByLabel("Значение секрета").fill(MARKER);
await page.getByRole("button", { name: "Сохранить", exact: true }).last().click();
await page.getByText("Сохранено").waitFor();
log("UI: пароль сохранён в хранилище");
await page.getByRole("button", { name: "Показать" }).click();
await page.getByLabel("Код TOTP для показа").fill("123456");
await page.getByRole("button", { name: "Показать" }).click();
await page.getByText(/неверный или уже использован/).waitFor();
log("UI: неверный код — отказ");
await page.getByLabel("Код TOTP для показа").fill(codeFor(u.secret, 0));
await page.getByRole("button", { name: "Показать" }).click();
await page.getByText(MARKER).waitFor();
log("UI: пароль показан по свежему коду, кнопка:", await page.getByRole("button", { name: /Скрыть/ }).innerText());
await page.screenshot({ path: `${S}/revealed.png` });
await page.getByRole("button", { name: /Скрыть/ }).click();
await page.screenshot({ path: `${S}/accounts.png` });

await page.goto("http://127.0.0.1:7301/#/devices");
await page.getByRole("link", { name: "Эмулятор 1" }).click();
await page.getByText("farm_tt_01").waitFor();
log("UI: аккаунт и SIM видны на странице телефона");

const audit = (await db.query(`SELECT type FROM event WHERE type LIKE 'secret.%' ORDER BY id`)).rows.map((r) => r.type);
log("аудит:", audit.join(", "));
const dump = execFileSync("pg_dump", ["--no-owner", process.env.DATABASE_URL], { maxBuffer: 64 * 1024 * 1024 }).toString();
const inDump = dump.includes(MARKER), inLog = apiLog.includes(MARKER);
const inEvents = (await db.query(`SELECT count(*)::int n FROM event WHERE payload::text LIKE $1`, [`%${MARKER}%`])).rows[0].n;
log(`поиск значения: pg_dump=${inDump ? "НАЙДЕНО" : "нет"} (${Math.round(dump.length / 1024)} KB), лог API=${inLog ? "НАЙДЕНО" : "нет"} (${Math.round(apiLog.length / 1024)} KB), журнал=${inEvents}`);
log(`скриншоты: ${S}`);
await browser.close();
await db.end();
console.log(JSON.stringify({ pass: !inDump && !inLog && inEvents === 0 && audit.includes("secret.revealed") }));
process.exit(0);
