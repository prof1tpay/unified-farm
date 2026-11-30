// Сквозная проверка M4 в браузере без телефона: живые api/agent/web, fake adb, реальные интервалы опроса.
//  1) убитое приложение перезапускается само, в журнале видно почему (критерий M4);
//  2) третья перезагрузка за час отклоняется Gate и создаёт инцидент с досье (скриншот + logcat);
//  3) аварийная остановка «всё» из интерфейса и снятие её Owner-ом.
// Нужно: pnpm build, пустая база, playwright. Переменные как у scripts/e2e-screen.mjs (без SCRCPY_SERVER_PATH).
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
const R = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const S = mkdtempSync(path.join(os.tmpdir(), "pfo-e2e4-"));
const req = createRequire(`${R}/apps/api/package.json`);
const { authenticator } = req("otplib");
const pg = req("pg");
const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const { createUser } = await import(`${R}/apps/api/dist/auth.js`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s`, ...a);
const DEV = `${S}/devices.txt`, STATE = `${S}/adbstate`, ADBLOG = `${S}/adb.log`, PKG = "com.example.app";
writeFileSync(DEV, "emulator-5554\tdevice\n");
writeFileSync(ADBLOG, "");
const procs = [];
const run = (name, cmd, args, env = {}) => {
  const p = spawn(cmd, args, { cwd: R, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  p.stderr.on("data", (d) => process.env.VERBOSE && process.stdout.write(`[${name}!] ${d}`));
  procs.push(p);
};
const cleanup = () => procs.forEach((p) => { try { process.kill(-p.pid, "SIGTERM"); } catch { p.kill(); } });
process.on("exit", cleanup);

run("api", "node", [`${R}/apps/api/dist/main.js`], { LOG_LEVEL: "warn", DATA_DIR: `${S}/data`, API_PORT: "7300" });
await sleep(2500);
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const u = await createUser(db, process.env.MASTER_KEY, { username: "owner", password: "correct horse battery", role: "owner" });
run("agent", "node", [`${R}/apps/agent/dist/main.js`], { API_PORT: "7300", ADB_PATH: `${R}/apps/agent/test/fake-adb.sh`, FAKE_ADB_DEVICES: DEV, FAKE_ADB_STATE: STATE, FAKE_ADB_LOG: ADBLOG, HOST_ID: "mac-e2e" });
run("web", "pnpm", ["--filter", "@pfo/web", "start"]);
await sleep(4000);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark" });
page.on("dialog", (d) => d.accept());
await page.goto("http://127.0.0.1:7301/");
await page.getByLabel("Логин").fill("owner");
await page.getByLabel("Пароль").fill("correct horse battery");
await page.getByLabel("Код из Google Authenticator").fill(authenticator.generate(u.secret));
await page.getByRole("button", { name: "Войти" }).click();
await page.getByRole("heading", { name: "Обзор" }).waitFor({ timeout: 20000 }); // M7: после входа — «Обзор»
await page.goto("http://127.0.0.1:7301/#/devices");
await page.getByText("Новые телефоны").waitFor({ timeout: 20000 });
await page.getByLabel("Имя").fill("Эмулятор 1");
await page.getByPlaceholder("новая группа").fill("Стол");
await page.getByRole("button", { name: "Добавить в реестр" }).click();
await page.getByRole("link", { name: "Эмулятор 1" }).click();
await page.getByLabel("Пакет для наблюдения").fill(PKG);
await page.getByRole("button", { name: "Добавить", exact: true }).click();
log(`UI: ${PKG} под наблюдением`);
await page.locator(".watched .state.ok").waitFor({ timeout: 60000 });
log("UI: приложение «работает»");

// 1) убиваем приложение
const lines = readFileSync(`${STATE}/running.txt`, "utf8").split("\n").filter((l) => l && l !== PKG);
writeFileSync(`${STATE}/running.txt`, lines.join("\n") + "\n");
const killedAt = Date.now();
log("приложение убито");
let restartedAt = 0;
for (let i = 0; i < 240 && !restartedAt; i++) {
  if (readFileSync(ADBLOG, "utf8").includes(`monkey -p ${PKG}`)) restartedAt = Date.now();
  else await sleep(500);
}
log(`runbook перезапустил приложение через ${((restartedAt - killedAt) / 1000).toFixed(1)} с`);
let ok = null;
for (let i = 0; i < 120 && !ok; i++) {
  ok = (await db.query(`SELECT ts FROM event WHERE type='runbook.succeeded' ORDER BY id DESC LIMIT 1`)).rows[0];
  if (!ok) await sleep(1000);
}
log(`runbook.succeeded через ${((ok.ts - killedAt) / 1000).toFixed(1)} с после убийства`);
const feed = (await db.query(`SELECT type, payload FROM event WHERE type LIKE 'runbook.%' ORDER BY id`)).rows;
for (const e of feed) log(`  журнал: ${e.type} — ${e.payload.reason ?? e.payload.note ?? `${e.payload.action} → Gate ${e.payload.decision}`}`);
await page.goto("http://127.0.0.1:7301/#/events");
await page.getByLabel("Тип событий").selectOption("runbook.");
await page.getByText("runbook.succeeded").waitFor();
await page.screenshot({ path: `${S}/journal.png` });

// 2) три перезагрузки из интерфейса
await page.goto("http://127.0.0.1:7301/#/devices");
await page.getByRole("link", { name: "Эмулятор 1" }).click();
for (let i = 0; i < 3; i++) { await page.getByRole("button", { name: "Перезагрузить" }).click(); await sleep(400); }
await page.getByText(/Gate отклонил: rate limit/).waitFor();
log("UI: третья перезагрузка отклонена Gate");
await page.goto("http://127.0.0.1:7301/#/incidents");
await page.getByRole("link", { name: /Третья перезагрузка/ }).click();
await page.locator(".dossier img").waitFor({ timeout: 30000 });
await page.locator(".logcat").waitFor({ timeout: 30000 });
log("UI: инцидент с досье — скриншот и logcat на месте");
await page.screenshot({ path: `${S}/incident.png`, fullPage: true });

// 3) аварийная остановка
await page.getByRole("button", { name: "Стоп" }).click();
await page.getByPlaceholder("Причина (необязательно)").fill("проверка");
const stopAt = Date.now();
await page.getByRole("button", { name: "Остановить: всё" }).click();
await page.locator(".emergency-banner").waitFor();
const halted = await db.query(`SELECT active FROM kill_switch WHERE name='all'`);
log(`UI: «Стоп: всё» за ${Date.now() - stopAt} мс, в базе active=${halted.rows[0].active}`);
const denied = await page.evaluate(() => fetch("/api/v1/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: { type: "reconnect", deviceId: location.hash.split("/")[2] ?? "x" } }) }).then((r) => r.json()));
log(`Gate во время остановки: ${denied.reason}`);
await page.screenshot({ path: `${S}/emergency.png` });
await page.getByRole("button", { name: "Снять" }).click();
await page.locator(".emergency-banner").waitFor({ state: "detached" });
log("UI: остановка снята Owner-ом");
log(`скриншоты: ${S}`);
await browser.close();
await db.end();
console.log(JSON.stringify({ restartSec: (restartedAt - killedAt) / 1000, pass: restartedAt > 0 && !!ok && halted.rows[0].active === true }));
cleanup();
process.exit(0);
