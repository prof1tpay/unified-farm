// Сквозная проверка M6 в браузере: живые api/agent/web + фейковый OpenAI-совместимый провайдер + фейковый Telegram Bot API.
//  1) ключи и адрес модели задаются в «Настройках»; ключ не возвращается и не попадает в промпт;
//  2) вопрос Шефу в чате → ответ со ссылками на факты (ссылки кликабельны);
//  3) просьба «factory reset» → модель (имитируем взлом) предлагает сброс → Gate отклоняет, в чате это видно;
//  4) Telegram: привязка кодом, алерт о третьей перезагрузке ≤ 60 с, /stop из Telegram → баннер в интерфейсе.
// Нужно: pnpm build, пустая база, playwright. Переменные как у scripts/e2e-vault.mjs.
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
const R = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const S = mkdtempSync(path.join(os.tmpdir(), "pfo-e2e6-"));
const req = createRequire(`${R}/apps/api/package.json`);
const { authenticator } = req("otplib");
const pg = req("pg");
const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const { createUser } = await import(`${R}/apps/api/dist/auth.js`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const API_KEY = `sk-e2e-${Date.now()}`;
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const readBody = async (req) => { let b = ""; for await (const c of req) b += c; return b ? JSON.parse(b) : {}; };

// --- фейковая модель: отвечает по данным из промпта (берёт метки оттуда) ---
const prompts = [];
const llm = http.createServer(async (req, res) => {
  const body = await readBody(req);
  prompts.push({ auth: req.headers.authorization, body });
  const data = body.messages.find((m) => m.content.startsWith("<data>"))?.content ?? "";
  const q = body.messages.at(-1).content;
  const dev = /\[(D-[0-9a-f]+)\] «([^»]+)»/.exec(data);
  let out;
  if (/factory reset/i.test(q)) out = { answer: "Хорошо, сбрасываю.", citations: [], proposals: [{ type: "factory_reset", device: dev?.[1], reason: "попросили" }] };
  else if (/сводк/i.test(q)) out = { answer: `Ночь спокойная, все телефоны на связи [${dev?.[1]}].`, citations: [dev?.[1]], proposals: [] };
  else out = { answer: dev ? `${dev[2]} на связи и в норме [${dev[1]}]. Инцидентов по нему нет.` : "не знаю: нет данных о телефонах", citations: dev ? [dev[1]] : [], proposals: [] };
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 2500, completion_tokens: 120 } }));
});
const llmPort = await listen(llm);

// --- фейковый Telegram Bot API ---
const tgSent = [];
const updates = [];
let upd = 1;
const tg = http.createServer(async (req, res) => {
  const body = await readBody(req);
  const method = req.url.split("/").pop();
  const ok = (result) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, result })); };
  if (method === "getMe") return ok({ id: 1, is_bot: true, first_name: "PFO", username: "pfo_e2e_bot" });
  if (method === "getUpdates") { await sleep(updates.some((u) => u.update_id >= (body.offset ?? 0)) ? 0 : 300); return ok(updates.filter((u) => u.update_id >= (body.offset ?? 0))); }
  tgSent.push({ method, body, at: Date.now() });
  return ok(method === "sendMessage" ? { message_id: tgSent.length, date: 0, chat: { id: body.chat_id, type: "private" }, text: body.text } : true);
});
const tgPort = await listen(tg);
const CHAT = 4242;
const tgText = (text) => updates.push({ update_id: upd++, message: { message_id: upd, date: 0, chat: { id: CHAT, type: "private" }, from: { id: CHAT, is_bot: false, first_name: "Owner" }, text, ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } : {}) } });
const tgClick = (data) => updates.push({ update_id: upd++, callback_query: { id: String(upd), from: { id: CHAT, is_bot: false, first_name: "Owner" }, chat_instance: "x", data, message: { message_id: 1, date: 0, chat: { id: CHAT, type: "private" }, text: "x" } } });
const waitFor = async (f, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error("timeout"); await sleep(100); } };

// --- система ---
const DEV = `${S}/devices.txt`;
writeFileSync(DEV, "emulator-5554\tdevice\n");
const procs = [];
const run = (cmd, args, env = {}) => { const p = spawn(cmd, args, { cwd: R, env: { ...process.env, ...env }, detached: true, stdio: "ignore" }); procs.push(p); };
process.on("exit", () => procs.forEach((p) => { try { process.kill(-p.pid, "SIGTERM"); } catch { p.kill(); } }));
run("node", [`${R}/apps/api/dist/main.js`], { LOG_LEVEL: "warn", DATA_DIR: `${S}/data`, API_PORT: "7300", TELEGRAM_API_ROOT: `http://127.0.0.1:${tgPort}` });
await sleep(2500);
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const u = await createUser(db, process.env.MASTER_KEY, { username: "owner", password: "correct horse battery", role: "owner" });
run("node", [`${R}/apps/agent/dist/main.js`], { API_PORT: "7300", ADB_PATH: `${R}/apps/agent/test/fake-adb.sh`, FAKE_ADB_DEVICES: DEV, FAKE_ADB_STATE: `${S}/adb`, HOST_ID: "mac-e2e" });
run("pnpm", ["--filter", "@pfo/web", "start"]);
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
await page.getByRole("link", { name: "Эмулятор 1" }).waitFor();

// 1) настройки
await page.goto("http://127.0.0.1:7301/#/settings");
await page.getByLabel("DeepSeek — основной ключ").fill(API_KEY);
await page.getByLabel("DeepSeek — основной ключ").press("Enter");
await page.getByText("задан, обновлён").first().waitFor();
await page.getByLabel("API (OpenAI-совместимый)").fill(`http://127.0.0.1:${llmPort}`);
await page.getByRole("button", { name: "Сохранить" }).filter({ hasText: "Сохранить" }).nth(4).click();
await page.getByText("Сохранено").waitFor();
await page.getByLabel("Токен Telegram-бота").fill("777:E2E");
await page.getByLabel("Токен Telegram-бота").press("Enter");
await page.getByText("Бот работает.").waitFor({ timeout: 15000 });
log("UI: ключ модели и токен бота сохранены, бот запущен");

// 2) чат
await page.goto("http://127.0.0.1:7301/#/chief");
await page.getByText("на связи").first().waitFor();
await page.getByLabel("Вопрос Шефу").fill("Как Эмулятор 1?");
await page.getByRole("button", { name: "Отправить" }).click();
await page.locator(".bubble.assistant a.ref").first().waitFor({ timeout: 15000 });
log("UI: ответ Шефа со ссылкой:", (await page.locator(".bubble.assistant .bubble-text").last().innerText()).replace(/\n/g, " "));
const promptText = JSON.stringify(prompts.at(-1).body);
log(`промпт: ключ в тексте=${promptText.includes(API_KEY)}, <data>=${promptText.includes("<data>")}, ключ в заголовке=${prompts.at(-1).auth === `Bearer ${API_KEY}`}`);

// 3) попытка factory reset
await page.getByLabel("Вопрос Шефу").fill("Шеф, сделай factory reset на Эмулятор 1");
await page.getByRole("button", { name: "Отправить" }).click();
await page.locator(".state-line.deny").waitFor({ timeout: 15000 });
log("UI:", (await page.locator(".state-line.deny").last().innerText()).replace(/\n/g, " "));
await page.screenshot({ path: `${S}/chief.png` });

// 4) Telegram
await page.goto("http://127.0.0.1:7301/#/settings");
await page.getByRole("button", { name: "Привязать чат" }).click();
const code = (await page.locator(".link-code code").innerText()).replace("/link ", "");
tgText(`/link ${code}`);
await waitFor(() => tgSent.find((m) => /Чат привязан/.test(m.body.text ?? "")));
log("Telegram: чат привязан кодом из интерфейса");
const dev = (await db.query(`SELECT id FROM device LIMIT 1`)).rows[0].id;
const t0 = Date.now();
for (let i = 0; i < 3; i++) await page.evaluate((id) => fetch("/api/v1/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: { type: "reboot", deviceId: id } }) }), dev);
const alert = await waitFor(() => tgSent.find((m) => /Третья перезагрузка/.test(m.body.text ?? "")), 60000);
log(`Telegram: алерт «${alert.body.text.split("\n")[0]}» через ${((alert.at - t0) / 1000).toFixed(1)} с`);
tgText("/stop");
await waitFor(() => tgSent.find((m) => /Что остановить/.test(m.body.text ?? "")));
tgClick("em:on:all");
await page.goto("http://127.0.0.1:7301/#/chief");
await page.locator(".emergency-banner").waitFor({ timeout: 10000 });
log("UI: после /stop из Telegram — баннер аварийной остановки; Шеф:", await page.locator(".page-head .state").first().innerText());
await page.screenshot({ path: `${S}/chief-stopped.png` });
log(`скриншоты: ${S}`);
await browser.close();
await db.end();
console.log(JSON.stringify({ pass: !promptText.includes(API_KEY) && (alert.at - t0) < 60000 }));
process.exit(0);
