// Сквозная проверка M7 в браузере: оболочка, сфера по реальным событиям, «Решения» (схема и трассы), карта-дерево,
// Cmd+K, темы, RU/EN и аудит доступности axe-core (WCAG 2.1 AA) всех страниц в тёмной и светлой теме.
//  1) живые api/agent/web + фейковый OpenAI-совместимый провайдер (с задержкой — чтобы увидеть «думает»);
//  2) вопрос Шефу из выдвижной панели у сферы → предложение → Gate → трасса на странице «Решения»;
//  3) три перезагрузки → инцидент → Шеф сам разбирает его (авторазбор) → трасса «Инцидент → Шеф»;
//  4) клавиатура: Cmd+K → поиск телефона → Enter; дерево фермы — стрелки и Enter;
//  5) axe-core: нет нарушений serious/critical ни на одной странице ни в одной теме.
// Нужно: pnpm build, пустая база, playwright. Переменные как у scripts/e2e-vault.mjs. Снимки — в $SHOTS (по умолчанию во временную папку).
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
const R = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const S = mkdtempSync(path.join(os.tmpdir(), "pfo-e2e7-"));
const SHOTS = process.env.SHOTS ?? `${S}/shots`;
mkdirSync(SHOTS, { recursive: true });
const req = createRequire(`${R}/apps/api/package.json`);
const { authenticator } = req("otplib");
const pg = req("pg");
const AXE = createRequire(`${R}/package.json`).resolve("axe-core/axe.min.js");
const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const { createUser } = await import(`${R}/apps/api/dist/auth.js`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const readBody = async (rq) => { let b = ""; for await (const c of rq) b += c; return b ? JSON.parse(b) : {}; };
const fail = (m) => { console.error("FAIL:", m); process.exitCode = 1; };

// --- фейковая модель: отвечает только по данным из промпта, с задержкой 1.5 с ---
const llm = http.createServer(async (rq, res) => {
  const body = await readBody(rq);
  await sleep(1500);
  const data = body.messages.find((m) => m.content.startsWith("<data>"))?.content ?? "";
  const q = body.messages.at(-1).content;
  const dev = /\[(D-[0-9a-f]+)\] «([^»]+)»/.exec(data);
  const inc = /\[(I-[0-9a-f]+)\]/.exec(data);
  let out;
  if (/перезапусти/i.test(q)) out = { answer: `Перезапущу приложение на ${dev?.[2]} [${dev?.[1]}].`, citations: [dev?.[1]], proposals: [{ type: "restart_app", device: dev?.[1], packageName: "com.example.app", reason: "попросили" }] };
  else if (inc) out = { answer: `Похоже на зависание: перезагрузки идут подряд [${inc[1]}]. Предлагаю переподключить [${dev?.[1]}].`, citations: [inc[1], dev?.[1]], proposals: [{ type: "reconnect", device: dev?.[1], reason: "сначала мягкое действие" }] };
  else out = { answer: dev ? `${dev[2]} на связи [${dev[1]}].` : "нет данных", citations: dev ? [dev[1]] : [], proposals: [] };
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 2000, completion_tokens: 100 } }));
});
const llmPort = await listen(llm);

// --- система ---
const DEV = `${S}/devices.txt`;
writeFileSync(DEV, "emulator-5554\tdevice\n");
const procs = [];
const run = (cmd, args, env = {}) => { const p = spawn(cmd, args, { cwd: R, env: { ...process.env, ...env }, detached: true, stdio: "ignore" }); procs.push(p); };
process.on("exit", () => procs.forEach((p) => { try { process.kill(-p.pid, "SIGTERM"); } catch { p.kill(); } }));
run("node", [`${R}/apps/api/dist/main.js`], { LOG_LEVEL: "warn", DATA_DIR: `${S}/data`, API_PORT: "7300" });
await sleep(2500);
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const u = await createUser(db, process.env.MASTER_KEY, { username: "owner", password: "correct horse battery", role: "owner" });
run("node", [`${R}/apps/agent/dist/main.js`], { API_PORT: "7300", ADB_PATH: `${R}/apps/agent/test/fake-adb.sh`, FAKE_ADB_DEVICES: DEV, FAKE_ADB_STATE: `${S}/adb`, HOST_ID: "mac-e2e" });
run("pnpm", ["--filter", "@pfo/web", "start"]);
await sleep(4000);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1, colorScheme: "dark", bypassCSP: true }); // axe внедряется инлайн-скриптом
const page = await ctx.newPage();
page.on("dialog", (d) => d.accept());
page.on("pageerror", (e) => fail(`ошибка в странице: ${e.message}`));
const B = "http://127.0.0.1:7301/";
const shot = (name) => page.screenshot({ path: `${SHOTS}/${name}.png` });

await page.goto(B);
await page.getByLabel("Логин").fill("owner");
await page.getByLabel("Пароль").fill("correct horse battery");
await page.getByLabel("Код из Google Authenticator").fill(authenticator.generate(u.secret));
await page.getByRole("button", { name: "Войти" }).click();
await page.getByRole("heading", { name: "Обзор" }).waitFor({ timeout: 20000 });
log("UI: после входа — «Обзор»");

// Телефон в реестр
await page.goto(`${B}#/devices`);
await page.getByText("Новые телефоны").waitFor({ timeout: 20000 });
await page.getByLabel("Имя").fill("Эмулятор 1");
await page.getByPlaceholder("новая группа").fill("Стол");
await page.getByRole("button", { name: "Добавить в реестр" }).click();
await page.getByRole("link", { name: "Эмулятор 1" }).waitFor();

// Ключ и адрес модели
await page.goto(`${B}#/settings`);
await page.getByLabel("DeepSeek — основной ключ").fill(`sk-e2e-${Date.now()}`);
await page.getByLabel("DeepSeek — основной ключ").press("Enter");
await page.getByText("задан, обновлён").first().waitFor();
await page.getByLabel("API (OpenAI-совместимый)").fill(`http://127.0.0.1:${llmPort}`);
await page.getByRole("button", { name: "Сохранить" }).nth(4).click();
await page.getByText("Сохранено").waitFor();
// Бэкапы (M8): копия по кнопке, статус «удачно» появляется сам
await page.getByRole("button", { name: "Копия сейчас", exact: true }).click();
await page.getByText(/удачно/).first().waitFor({ timeout: 30000 });
log("UI: «Настройки → Бэкапы → Копия сейчас» — удачно");

// Сфера: обзор → клик по сфере → чат → «думает» во время запроса → предложение
await page.goto(`${B}#/overview`);
await page.locator(".sphere-dock").waitFor();
const idle = await page.locator(".sphere-dock").getAttribute("aria-label");
log("UI: сфера до вопроса:", idle);
await shot("overview-dark");
await page.locator(".sphere-dock").click();
await page.getByRole("dialog", { name: "Чат с Шефом" }).waitFor();
await page.getByLabel("Вопрос Шефу").fill("Шеф, перезапусти приложение на Эмулятор 1");
await page.getByRole("button", { name: "Отправить" }).click();
const thinking = await page.locator(".drawer .core[data-state=thinking]").waitFor({ timeout: 4000 }).then(() => true).catch(() => false);
if (!thinking) fail("сфера не перешла в «думает» во время запроса к модели");
else log("UI: во время запроса ядро Шефа — «думает» (по /v1/pulse, router.inFlight)");
await shot("drawer-thinking");
await page.locator(".drawer .bubble.assistant .proposals").waitFor({ timeout: 15000 });
log("UI: ответ с предложением:", (await page.locator(".drawer .proposals li").first().innerText()).replace(/\n/g, " "));
await shot("drawer-answer");
await page.keyboard.press("Escape");

// Инцидент: три перезагрузки → Gate отказывает третьей → инцидент → авторазбор Шефом
await page.goto(`${B}#/devices`);
await page.getByRole("link", { name: "Эмулятор 1" }).click();
for (let i = 0; i < 3; i++) { await page.getByRole("button", { name: "Перезагрузить" }).click(); await sleep(400); }
await page.getByText(/Gate отклонил/).waitFor();
const triaged = await (async () => {
  for (let i = 0; i < 60; i++) {
    const r = await db.query(`SELECT count(*)::int n FROM advice WHERE trigger='auto'`);
    if (r.rows[0].n > 0) return true;
    await sleep(500);
  }
  return false;
})();
if (!triaged) fail("Шеф не разобрал новый инцидент сам");
else log("API: новый инцидент разобран Шефом автоматически (advice.trigger='auto')");

// «Решения»: схема и трассы
await page.goto(`${B}#/flow`);
await page.locator(".flow-node").first().waitFor();
await sleep(3500);
const proposals = await page.locator(".edge-label", { hasText: "предложения" }).innerText();
log("UI: схема, линия Шеф → Gate:", proposals.replace(/\s+/g, " "));
if (!/^[1-9]/.test(proposals.trim())) fail("на схеме нет предложений Шефа");
await shot("flow-scheme-dark");
await page.getByRole("tab", { name: "Трассы" }).click();
await page.locator(".trace-node").first().waitFor({ timeout: 10000 });
const kinds = await page.locator(".trace .tn-kind").allInnerTexts();
log("UI: узлы трасс:", [...new Set(kinds.map((k) => k.replace(/\d.*$/, "").trim()))].join(", "));
if (!kinds.some((k) => k.toLowerCase().startsWith("инцидент"))) fail("нет трассы «Инцидент → Шеф»");
await page.locator(".trace-node", { hasText: "Шеф" }).first().click();
await page.locator(".trace-detail .detail-title").waitFor();
await shot("flow-traces-dark");

// Карта: дерево и клавиатура
await page.goto(`${B}#/map`);
await page.getByRole("tree").waitFor();
await page.getByRole("treeitem").first().focus();
await page.keyboard.press("ArrowDown");
await page.keyboard.press("ArrowDown");
const focused = await page.evaluate(() => document.activeElement?.querySelector(".tree-label")?.textContent);
log("UI: дерево, стрелка ↓↓ →", focused);
await page.keyboard.press("Enter");
await page.waitForURL(/#\/devices\//, { timeout: 3000 }).then(() => log("UI: Enter на телефоне → страница телефона")).catch(() => fail("Enter в дереве не открыл телефон"));
await page.goto(`${B}#/map`);
await page.getByRole("tree").waitFor();
await shot("map-dark");

// Cmd+K (мышь убираем с холста, чтобы выбор делала клавиатура)
await page.mouse.move(2, 2);
await page.keyboard.press("Control+k");
await page.getByRole("dialog", { name: "Поиск и команды" }).waitFor();
await page.getByRole("combobox").pressSequentially("Эмул");
await page.getByRole("option", { name: /^Эмулятор 1/ }).waitFor({ timeout: 8000 }).catch(async (e) => {
  await shot("palette-fail");
  console.error("palette:", await page.locator(".palette").innerHTML().catch(() => "?"), "focus:", await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 200)));
  throw e;
});
await shot("palette");
await page.keyboard.press("Enter");
await page.waitForURL(/#\/devices\//, { timeout: 3000 }).then(() => log("UI: Cmd+K → «Эмул» → Enter → телефон")).catch(() => fail("Cmd+K не открыл телефон"));

// axe-core по всем страницам, обе темы
const inc = (await db.query(`SELECT id FROM incident LIMIT 1`)).rows[0]?.id;
const dev = (await db.query(`SELECT id FROM device LIMIT 1`)).rows[0]?.id;
const pages = ["overview", "map", "flow", "flow?tab=traces", "chief", "devices", `devices/${dev}`, "incidents", `incidents/${inc}`, "accounts", "sims", "approvals", "apks", "events", "settings"];
const report = [];
for (const theme of ["dark", "light"]) {
  await page.emulateMedia({ colorScheme: theme });
  for (const p of pages) {
    await page.goto(`${B}#/${p}`);
    await page.locator("main h1").first().waitFor();
    await sleep(700);
    await page.addScriptTag({ path: AXE });
    const res = await page.evaluate(async () => {
      // eslint-disable-next-line no-undef
      const r = await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, resultTypes: ["violations"] });
      return r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, sample: v.nodes[0]?.target?.join(" ") }));
    });
    report.push({ theme, page: p, violations: res });
    const bad = res.filter((v) => v.impact === "serious" || v.impact === "critical");
    if (bad.length) fail(`axe ${theme} #/${p}: ${bad.map((v) => `${v.id}×${v.nodes} (${v.sample})`).join("; ")}`);
  }
  log(`axe: тема ${theme} — ${pages.length} страниц проверено`);
}
writeFileSync(`${SHOTS}/axe-report.json`, JSON.stringify(report, null, 2));
await page.emulateMedia({ colorScheme: "light" });
await page.goto(`${B}#/overview`);
await page.locator("main h1").waitFor();
await sleep(800);
await shot("overview-light");
await page.goto(`${B}#/flow`);
await page.locator(".flow-node").first().waitFor();
await sleep(800);
await shot("flow-scheme-light");

// EN
await page.getByRole("button", { name: /Язык интерфейса/ }).click();
await page.getByRole("heading", { name: "Decisions" }).waitFor();
log("UI: EN — заголовок «Decisions», навигация:", (await page.locator(".nav-list").innerText()).split("\n").slice(0, 4).join(" · "));
await shot("flow-scheme-en");
await page.emulateMedia({ colorScheme: "dark" });

// Узкий экран: схема списком, без горизонтальной прокрутки страницы
await page.setViewportSize({ width: 390, height: 844 });
await page.goto(`${B}#/flow`);
await page.locator(".flow-list").waitFor();
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
if (overflow > 1) fail(`на 390 px страница шире экрана на ${overflow} px`);
else log("UI: 390 px — схема списком, без горизонтальной прокрутки");
await shot("flow-mobile");

await browser.close();
log(`снимки и отчёт axe: ${SHOTS}`);
log(process.exitCode ? "E2E M7: ЕСТЬ ОШИБКИ" : "E2E M7: OK");
process.exit(process.exitCode ?? 0);
