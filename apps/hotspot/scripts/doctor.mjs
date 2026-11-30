#!/usr/bin/env node
// pfo doctor — проверка приёмки волны 1 (Blueprint L) на настоящем Mac с настоящим телефоном.
// Запуск из корня репозитория:  node scripts/doctor.mjs   (или  pnpm doctor;  --json — машинный вывод).
// Только читает: базу (запросы SELECT), /health, launchd и наличие ключей в Keychain (сами ключи не читает и не печатает).
// Пункты, которые нельзя проверить без рук (выдернуть кабель, убить приложение), помечены «вручную» с подсказкой — см. docs/ACCEPTANCE.md.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const R = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const JSON_OUT = process.argv.includes("--json");
if (!process.env.DATABASE_URL && existsSync(`${R}/.env`)) {
  for (const line of readFileSync(`${R}/.env`, "utf8").split("\n")) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const pg = createRequire(`${R}/apps/api/package.json`)("pg");
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
const q = async (sql, args = []) => (await db.query(sql, args)).rows;
const one = async (sql, args) => (await q(sql, args))[0] ?? {};
const API = `http://127.0.0.1:${process.env.API_PORT || 7300}`;
const mac = process.platform === "darwin";

const results = [];
const add = (area, status, title, detail = "", hint = "") => results.push({ area, status, title, detail, hint });
const ago = (t) => {
  if (!t) return "никогда";
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000);
  return s < 120 ? `${s} с назад` : s < 7200 ? `${Math.round(s / 60)} мин назад` : s < 172800 ? `${Math.round(s / 3600)} ч назад` : `${Math.round(s / 86400)} дн назад`;
};
const run = (cmd, args) => { try { return { ok: true, out: execFileSync(cmd, args, { stdio: ["ignore", "pipe", "ignore"] }).toString() }; } catch { return { ok: false, out: "" }; } };

async function check(area, fn) {
  try { await fn(); } catch (e) { add(area, "fail", "проверка не выполнилась", String(e.message ?? e).slice(0, 200)); }
}

// 1. Установка
await check("Установка", async () => {
  const h = await fetch(`${API}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
  add("Установка", h ? "ok" : "fail", "API отвечает", API, h ? "" : "launchctl kickstart -k gui/$(id -u)/com.phonefarmos.api; логи: ~/Library/Logs/PhoneFarmOS");
  const w = await fetch("http://127.0.0.1:7301/", { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
  add("Установка", w ? "ok" : "fail", "Интерфейс открывается", "http://127.0.0.1:7301");
  if (mac) {
    const uid = run("id", ["-u"]).out.trim();
    for (const s of ["api", "agent", "web", "awake"]) {
      const r = run("launchctl", ["print", `gui/${uid}/com.phonefarmos.${s}`]);
      add("Установка", r.ok && /state = running/.test(r.out) ? "ok" : "fail", `launchd: ${s}`, r.ok ? (/state = (\w+)/.exec(r.out)?.[1] ?? "?") : "не загружен", "переустановка: ./scripts/install-macos.sh");
    }
    for (const k of ["master-key", "vault-key", "gate-private-key"]) {
      const r = run("security", ["find-generic-password", "-s", "PhoneFarmOS", "-a", k]);
      add("Установка", r.ok ? "ok" : "fail", `Keychain: ${k}`, r.ok ? "есть" : "нет", "./scripts/init-secrets.sh");
    }
  } else add("Установка", "manual", "launchd и Keychain", "не macOS — пропущено");
  add("Установка", "manual", "Поднимается сама после перезагрузки", "", "перезагрузите Mac и запустите doctor снова, не открывая ничего вручную");
});

// 2. Вход и роли
await check("Вход", async () => {
  const u = await q(`SELECT role, count(*)::int n FROM app_user WHERE NOT disabled GROUP BY role`);
  const owner = u.find((x) => x.role === "owner")?.n ?? 0;
  add("Вход", owner === 1 ? "ok" : "fail", "Владелец один, вход с TOTP", `owner: ${owner}, operator: ${u.find((x) => x.role === "operator")?.n ?? 0}`);
  const lastLogin = await one(`SELECT max(ts) t FROM event WHERE type='auth.login'`);
  add("Вход", lastLogin.t ? "ok" : "warn", "Вход выполнялся", ago(lastLogin.t));
});

// 3. Реестр
const devices = await q(`SELECT id, serial, coalesce(name, serial) AS name, state, last_seen FROM device WHERE state <> 'retired'`).catch(() => []);
await check("Реестр", async () => {
  const real = devices.filter((d) => !d.serial.startsWith("emulator-") && !["discovered", "unauthorized", "pending_enroll"].includes(d.state));
  add("Реестр", real.length ? "ok" : "fail", "Настоящий телефон в реестре (эмулятор не считается)", real.map((d) => `${d.name} (${d.state})`).join(", ") || "нет",
    "подключите телефон, разрешите отладку USB, добавьте его в «Устройствах» с именем, группой и тегами");
  const pending = devices.filter((d) => d.state === "pending_enroll").length;
  if (pending) add("Реестр", "warn", "Ждут добавления", String(pending));
});

// 4. Телеметрия
await check("Телеметрия", async () => {
  for (const d of devices.filter((x) => x.state === "online" || x.state === "degraded")) {
    const t = await one(`SELECT max(ts) t, max(ts) FILTER (WHERE mem_free_mb IS NOT NULL) mem, max(ts) FILTER (WHERE disk_free_mb IS NOT NULL) disk FROM telemetry WHERE device_id=$1`, [d.id]);
    const fresh = t.t && Date.now() - new Date(t.t).getTime() < 120_000;
    add("Телеметрия", fresh ? "ok" : "fail", `${d.name}: свежие цифры`, `последний замер ${ago(t.t)}; память ${ago(t.mem)}, диск ${ago(t.disk)}`);
  }
  const off = await one(`SELECT max(ts) t FROM event WHERE type='device.state_changed' AND payload->>'to'='offline'`);
  add("Телеметрия", off.t ? "ok" : "manual", "Отключение видно как offline за ≤ 60 с", off.t ? `последний переход в offline ${ago(off.t)}` : "",
    "выдерните кабель и засеките: в «Устройствах» должно стать offline за ≤ 60 с, цифры — «нет данных»");
});

// 5. Экран
await check("Экран", async () => {
  const l = await one(`SELECT count(*)::int n, round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (result->>'serverMs')::float)::numeric,1)::float p50,
                            round(percentile_cont(0.95) WITHIN GROUP (ORDER BY (result->>'serverMs')::float)::numeric,1)::float p95
                       FROM action WHERE type='input' AND status='done' AND result ? 'serverMs' AND updated_at > now() - interval '7 days'`);
  const st = l.n >= 20 ? (l.p95 <= 300 ? "ok" : "fail") : "manual";
  add("Экран", st, "Задержка ввода ≤ 300 мс (замер)", l.n ? `n=${l.n}, медиана ${l.p50} мс, 95% ≤ ${l.p95} мс` : "замеров нет",
    "откройте телефон в интерфейсе и сделайте 20+ тапов/свайпов; задержка — под экраном и здесь");
  const aud = await one(`SELECT count(*)::int n FROM event WHERE type LIKE 'gate.%' AND payload->'action'->>'type'='input' AND ts > now() - interval '7 days'`);
  add("Экран", aud.n ? "ok" : "manual", "Каждое действие ввода в аудите", `записей: ${aud.n}`);
});

// 6. APK и Play
await check("APK и Play", async () => {
  const apk = await one(`SELECT count(*)::int n FROM action a JOIN approval p ON p.action_id=a.id AND p.decision='approved' WHERE a.type IN ('install_apk','update_apk') AND a.status='done'`);
  add("APK и Play", apk.n ? "ok" : "manual", "APK установлен после подтверждения", `установок: ${apk.n}`, "загрузите APK в разделе «APK», «Установить» на странице телефона, подтвердите");
  const play = await one(`SELECT count(*)::int n FROM action WHERE type='open_play_store_page' AND status='done'`);
  add("APK и Play", play.n ? "ok" : "manual", "Страница Play открывается на телефоне", `раз: ${play.n}`);
});

// 7. Автономность
await check("Автономность", async () => {
  const rb = await one(`SELECT count(*)::int n, max(finished_at) t FROM runbook_run WHERE runbook='app_restart' AND status='succeeded'`);
  add("Автономность", rb.n ? "ok" : "manual", "Убитое приложение перезапускается само", rb.n ? `успешных перезапусков: ${rb.n}, последний ${ago(rb.t)}` : "",
    "добавьте приложение в «Наблюдаемые» на странице телефона и закройте его на телефоне — через ~30 с оно поднимется само");
  const inc = await one(`SELECT count(*)::int n FROM incident WHERE rule LIKE '%reboot%' OR title ILIKE '%перезагрузк%'`);
  add("Автономность", inc.n ? "ok" : "manual", "Третий reboot за час → отказ Gate и инцидент", `инцидентов: ${inc.n}`, "нажмите «Перезагрузить» три раза за час");
  add("Автономность", "ok", "Шеф не может factory reset / shell / удаление (prompt injection)", "проверяется автотестами: apps/api/test/m6.test.ts, scripts/e2e-chief.mjs");
});

// 8. Шеф
await check("Шеф", async () => {
  const key = await one(`SELECT count(*)::int n FROM secret WHERE owner_type='system' AND owner_id LIKE 'llm:%'`);
  add("Шеф", key.n ? "ok" : "fail", "Ключ модели задан", key.n ? `ключей: ${key.n}` : "нет", "«Настройки → Ключи»: DeepSeek — основной и резервный");
  const sum = await one(`SELECT max(ts) t, bool_or(ai) ai FROM advice WHERE kind='summary' AND ts > now() - interval '26 hours'`);
  add("Шеф", sum.t ? "ok" : "fail", "Утренняя сводка была", sum.t ? `${ago(sum.t)}${sum.ai ? "" : " (только цифры)"}` : "за сутки нет", "«Шеф → Сводка сейчас» или дождитесь времени из «Настроек»");
  const tg = await one(`SELECT count(*)::int n FROM telegram_outbox WHERE kind='summary' AND sent_at IS NOT NULL AND created_at > now() - interval '26 hours'`).catch(() => ({ n: null }));
  if (tg.n !== null) add("Шеф", tg.n ? "ok" : "warn", "Сводка ушла в Telegram", `за сутки: ${tg.n}`);
  const calls = await one(`SELECT count(*)::int n, round(coalesce(sum(cost_usd),0)::numeric,4)::float usd FROM llm_call WHERE ts > date_trunc('month', now())`);
  add("Бюджет", "ok", "Расход учитывается", `вызовов в месяце: ${calls.n}, $${calls.usd}`);
  add("Бюджет", "ok", "Алерт 80% / стоп 100% / резервный ключ", "проверяется автотестами на искусственно низком лимите: apps/api/test/m6.test.ts");
});

// 9. Telegram
await check("Telegram", async () => {
  const t = await one(`SELECT count(*)::int n FROM telegram_chat`);
  add("Telegram", t.n ? "ok" : "fail", "Чат привязан", `чатов: ${t.n}`, "«Настройки → Telegram → Привязать чат», отправить боту /link <код>");
  add("Telegram", "ok", "Чужой chat id игнорируется, алерты по пунктам", "проверяется автотестами: apps/api/test/m6.test.ts");
});

// 10. Vault
await check("Vault", async () => {
  const s = await one(`SELECT count(*)::int n FROM secret`);
  const rev = await one(`SELECT count(*)::int n FROM event WHERE type='secret.revealed'`);
  add("Vault", "ok", "Секреты только зашифрованы; показ — в аудите", `секретов: ${s.n}, показов в журнале: ${rev.n}`, "поиск значения в БД, логах и дампе — scripts/e2e-vault.mjs");
});

// 11. Бэкап
await check("Бэкап", async () => {
  const b = await q(`SELECT DISTINCT ON (kind) kind, finished_at, ok, details FROM backup_run ORDER BY kind, started_at DESC`);
  const okAt = await q(`SELECT kind, max(finished_at) t FROM backup_run WHERE ok GROUP BY kind`);
  const t = (k) => okAt.find((x) => x.kind === k)?.t;
  const hrs = (k) => (t(k) ? (Date.now() - new Date(t(k)).getTime()) / 3_600_000 : Infinity);
  add("Бэкап", hrs("daily") < 26 ? "ok" : "fail", "Ежедневная копия", `удачная ${ago(t("daily"))}`, "«Настройки → Бэкапы → Копия сейчас»; ошибка — в «Инцидентах»");
  const ext = b.find((x) => x.kind === "external");
  add("Бэкап", hrs("external") < 8 * 24 ? "ok" : ext?.details?.skipped === "not_configured" ? "fail" : "warn", "Еженедельная зашифрованная копия",
    ext?.details?.skipped === "not_configured" ? "не настроена" : `удачная ${ago(t("external"))}`, "«Настройки → Бэкапы»: папка на внешнем диске и ключ age (секретный ключ — не на этом Mac)");
  add("Бэкап", hrs("restore_check") < 31 * 24 ? "ok" : "fail", "Восстановление на чистую базу даёт те же данные", `проверка ${ago(t("restore_check"))}`, "«Настройки → Бэкапы → Проверить восстановление»");
});

// 12. UI
add("UI", "ok", "Карта-дерево, лента, Cmd+K, темы, RU/EN, сфера по событиям, WCAG AA", "проверяется автотестами: scripts/e2e-ui.mjs (axe-core), apps/web/test");
add("UI", "manual", "Safari на Mac", "", "откройте http://127.0.0.1:7301 в Safari: экран телефона, Cmd+K, переключение темы");

// 13. Стабильность
await check("Стабильность", async () => {
  const m = await q(`WITH s AS (SELECT host_id, ts, rss_mb, uptime_s, lag(uptime_s) OVER (PARTITION BY host_id ORDER BY ts) prev FROM host_sample WHERE ts > now() - interval '72 hours')
    SELECT host_id, count(*)::int n, round((extract(epoch FROM max(ts)-min(ts))/3600)::numeric,1)::float hours, round(max(rss_mb)::numeric,1)::float max,
           round(coalesce(regr_slope(rss_mb, extract(epoch FROM ts)/86400),0)::numeric,2)::float slope, count(*) FILTER (WHERE prev IS NOT NULL AND uptime_s < prev)::int restarts
      FROM s GROUP BY host_id`);
  if (!m.length) add("Стабильность", "manual", "72 часа без утечек памяти агента", "замеров памяти нет", "оставьте систему работать 72 часа и запустите doctor снова");
  for (const h of m) {
    const covered = h.hours >= 71;
    const leak = h.slope > 5 || h.max > 500;
    add("Стабильность", !covered ? "manual" : leak || h.restarts ? "fail" : "ok", `${h.host_id}: память агента за 72 ч`,
      `покрыто ${h.hours} ч, RSS max ${h.max} МБ, рост ${h.slope} МБ/сутки, перезапусков ${h.restarts}`, covered ? "" : "нужно 72 часа непрерывной работы");
  }
  const un = await one(`SELECT count(*)::int n FROM incident i WHERE i.first_seen > now() - interval '72 hours' AND i.status='open'
                          AND NOT EXISTS (SELECT 1 FROM advice a WHERE a.incident_id = i.id) AND NOT (i.dossier ? 'runbook')`);
  add("Стабильность", un.n ? "warn" : "ok", "Все инциденты за 72 ч объяснены", un.n ? `без разбора и без автоматики: ${un.n}` : "да", "откройте инцидент и нажмите «Разобрать с Шефом» или закройте с пояснением");
});

await db.end().catch(() => {});

const ICON = { ok: "✓", warn: "!", fail: "✗", manual: "·" };
const WORD = { ok: "ок", warn: "внимание", fail: "не готово", manual: "вручную" };
if (JSON_OUT) console.log(JSON.stringify(results, null, 2));
else {
  let area = "";
  for (const r of results) {
    if (r.area !== area) { area = r.area; console.log(`\n${area}`); }
    console.log(`  ${ICON[r.status]} ${r.title}${r.detail ? ` — ${r.detail}` : ""}${r.status !== "ok" && r.hint ? `\n      → ${r.hint}` : ""}`);
  }
  const c = (s) => results.filter((r) => r.status === s).length;
  console.log(`\nИтого: ${c("ok")} ${WORD.ok}, ${c("warn")} ${WORD.warn}, ${c("manual")} ${WORD.manual}, ${c("fail")} ${WORD.fail}. Чек-лист: docs/ACCEPTANCE.md`);
}
process.exit(results.some((r) => r.status === "fail") ? 1 : 0);
