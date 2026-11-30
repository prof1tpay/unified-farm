// Сквозная проверка экрана и ввода (M3) в настоящем браузере без телефона:
// Chromium + WebCodecs ← vite ← API ← агент ← fake adb + fake scrcpy-server (настоящий H.264 от ffmpeg).
// Меряет задержку «клик в браузере → касание дошло до телефона» и проверяет свайп, кириллицу, кнопки.
//
// Нужно: собранный проект (pnpm build), Postgres с пустой базой, ffmpeg, playwright (Chromium), файл scrcpy-server v5.0.1.
//   DATABASE_URL=postgres://pfo:pfo@127.0.0.1:5432/pfo_e2e AGENT_TOKEN=... MASTER_KEY=... GATE_PRIVATE_KEY=... GATE_PUBLIC_KEY=... \
//   SCRCPY_SERVER_PATH=.../scrcpy-server-v5.0.1 node scripts/e2e-screen.mjs
// API слушает 7300, интерфейс 7301 — они должны быть свободны.
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
const R = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const S = mkdtempSync(path.join(os.tmpdir(), "pfo-e2e-"));
const req = createRequire(`${R}/apps/api/package.json`);
const { authenticator } = req("otplib");
const pg = req("pg");
const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const { createUser } = await import(`${R}/apps/api/dist/auth.js`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const DEV = `${S}/devices.txt`, CTRL = `${S}/control.log`;
writeFileSync(DEV, "emulator-5554\tdevice\n");
writeFileSync(CTRL, "");
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=540x960:rate=30", "-t", "6",
  "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0", "-x264-params", "sliced-threads=0:slices=1",
  "-bsf:v", "h264_mp4toannexb", "-f", "h264", `${S}/test.h264`]);
const procs = [];
const run = (name, cmd, args, env = {}) => {
  const p = spawn(cmd, args, { cwd: R, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  p.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(`[${name}] ${d}`));
  p.stderr.on("data", (d) => process.stdout.write(`[${name}!] ${d}`));
  procs.push(p);
  return p;
};
const cleanup = () => procs.forEach((p) => { try { process.kill(-p.pid, "SIGTERM"); } catch { p.kill(); } });
process.on("exit", cleanup);

run("api", "node", [`${R}/apps/api/dist/main.js`], { LOG_LEVEL: "warn", DATA_DIR: `${S}/data`, API_PORT: "7300" });
await sleep(2500);
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const u = await createUser(db, process.env.MASTER_KEY, { username: "owner", password: "correct horse battery", role: "owner" });
run("agent", "node", [`${R}/apps/agent/dist/main.js`], { API_PORT: "7300",
  ADB_PATH: `${R}/apps/agent/test/fake-adb.sh`, FAKE_ADB_DEVICES: DEV, FAKE_ADB_STATE: `${S}/adbstate`, HOST_ID: "mac-e2e",
  SCRCPY_SERVER_PATH: process.env.SCRCPY_SERVER_PATH, FAKE_SCRCPY_H264: `${S}/test.h264`, FAKE_SCRCPY_CONTROL_LOG: CTRL, FAKE_ADB_WM_SIZE: "1080x1920",
});
run("web", "pnpm", ["--filter", "@pfo/web", "start"], {});
await sleep(4000);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark" });
page.on("pageerror", (e) => log("PAGE ERROR", e.message));
await page.goto("http://127.0.0.1:7301/");
await page.getByLabel("Логин").fill("owner");
await page.getByLabel("Пароль").fill("correct horse battery");
await page.getByLabel("Код из Google Authenticator").fill(authenticator.generate(u.secret));
await page.getByRole("button", { name: "Войти" }).click();
await page.getByRole("heading", { name: "Обзор" }).waitFor({ timeout: 20000 }); // M7: после входа — «Обзор»
await page.goto("http://127.0.0.1:7301/#/devices");
await page.getByText("Новые телефоны").waitFor({ timeout: 20000 });
log("UI: телефон появился как «ожидает добавления»");
await page.getByLabel("Имя").fill("Эмулятор 1");
await page.getByPlaceholder("новая группа").fill("Стол");
await page.getByLabel("Теги через запятую").fill("dev, e2e");
await page.getByRole("button", { name: "Добавить в реестр" }).click();
await page.getByRole("link", { name: "Эмулятор 1" }).click();
await page.locator("canvas.screen").waitFor();
await page.waitForFunction(() => !document.querySelector(".screen-overlay"), null, { timeout: 20000 });
log("UI: экран в эфире");
await sleep(1500);
const pixels = await page.evaluate(() => {
  const c = document.querySelector("canvas.screen");
  const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
  let nonBlack = 0;
  for (let i = 0; i < d.length; i += 4 * 97) if (d[i] + d[i + 1] + d[i + 2] > 30) nonBlack++;
  return { w: c.width, h: c.height, nonBlackSamples: nonBlack };
});
log("canvas:", JSON.stringify(pixels));

const box = await page.locator("canvas.screen").boundingBox();
const lat = [];
for (let i = 0; i < 30; i++) {
  const before = readFileSync(CTRL, "utf8").trim().split("\n").filter(Boolean).length;
  const fx = 0.1 + 0.8 * Math.random(), fy = 0.1 + 0.8 * Math.random();
  const t0 = Date.now();
  await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
  let line;
  for (let k = 0; k < 200 && !line; k++) {
    const lines = readFileSync(CTRL, "utf8").trim().split("\n").filter(Boolean);
    line = lines.slice(before).map((l) => JSON.parse(l)).find((m) => m.type === "touch" && m.action === 0);
    if (!line) await sleep(2);
  }
  if (!line) {
    const ui = await page.locator("p.small.muted").filter({ hasText: "Ввод:" }).innerText();
    const acts = await db.query(`SELECT type, status, decision, reason, result FROM action ORDER BY created_at DESC LIMIT 3`);
    log("NO TOUCH. UI:", ui, "actions:", JSON.stringify(acts.rows), "control log:", readFileSync(CTRL, "utf8").slice(-300));
    cleanup(); process.exit(1);
  }
  lat.push(line.ts - t0);
  const ex = Math.round(fx * 540), ey = Math.round(fy * 960);
  if (Math.abs(line.x - ex) > 2 || Math.abs(line.y - ey) > 2) log("COORD MISMATCH", line, ex, ey);
  await sleep(120);
}
lat.sort((a, b) => a - b);
const pct = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))];
log(`tap latency click→phone (n=${lat.length}): p50=${pct(0.5)} ms p95=${pct(0.95)} ms max=${lat.at(-1)} ms`);

// свайп
const beforeSwipe = readFileSync(CTRL, "utf8").trim().split("\n").length;
await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.8);
await page.mouse.down();
await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.3, { steps: 10 });
await sleep(200);
await page.mouse.up();
await sleep(800);
const sw = readFileSync(CTRL, "utf8").trim().split("\n").slice(beforeSwipe).map((l) => JSON.parse(l)).filter((m) => m.type === "touch");
log(`swipe: ${sw.length} touch events, first action=${sw[0]?.action} y=${sw[0]?.y} last action=${sw.at(-1)?.action} y=${sw.at(-1)?.y}`);

await page.getByPlaceholder(/Текст на телефон/).fill("Привет, мир");
await page.getByRole("button", { name: "Ввести" }).click();
await page.getByRole("button", { name: "Назад" }).click();
await sleep(500);
const tail = readFileSync(CTRL, "utf8").trim().split("\n").slice(-3).map((l) => JSON.parse(l));
log("text/key:", JSON.stringify(tail.map(({ ts, ...m }) => m)));
const uiLine = await page.locator("p.small.muted").filter({ hasText: "Ввод:" }).innerText();
log("UI:", uiLine.replace(/\n/g, " | "));
await page.evaluate(() => scrollTo(0, 0));
await page.screenshot({ path: `${S}/device-page.png` });
await page.goto("http://127.0.0.1:7301/#/devices");
await page.getByRole("link", { name: "Эмулятор 1" }).waitFor();
await page.screenshot({ path: `${S}/devices-page.png` });
log(`скриншоты: ${S}`);

const r = await page.evaluate(() => fetch("/api/v1/metrics/input-latency?minutes=60").then((r) => r.json()));
log("API metrics:", JSON.stringify(r.byPath));
const leaked = await db.query(`SELECT count(*)::int n FROM event WHERE payload::text LIKE '%Привет%'`);
log("text in audit log:", leaked.rows[0].n);
await browser.close();
await db.end();
console.log(JSON.stringify({ p50: pct(0.5), p95: pct(0.95), max: lat.at(-1), pass: pct(0.95) <= 300 && pixels.nonBlackSamples > 100 }));
cleanup();
process.exit(0);
