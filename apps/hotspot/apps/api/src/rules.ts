import { randomUUID } from "node:crypto";
import type { Action, Actor } from "@pfo/shared";
import type pg from "pg";
import { setState, telemetryViews, type DeviceRow } from "./devices.js";
import { activeSwitches } from "./emergency.js";
import { ACTOR_JOIN_SQL, ACTOR_NAME_SQL, appendEvent } from "./events.js";
import { gateEvents, submitAction } from "./gate.js";
import { mergeDossier, openIncident, resolveByKey, type OpenIncident } from "./incidents.js";

/**
 * Правила и runbook-и (M4). Только детерминированный код, никакого LLM (Blueprint C: «без LLM внутри runbook»).
 * Каждое действие — через Policy Gate от имени runbook:*, каждый шаг — событие с причиной («в ленте видно почему»).
 *
 *  телефон пропал       → reconnect сразу, через 30 с, через 2 мин → не помогло: инцидент, состояние incident
 *  приложение не запущено 2 замера подряд (опрос 15 с) → restart_app, повтор через 60 с → не помогло: инцидент + досье
 *  приложение падает 3 раза за 30 мин    → больше не перезапускаем, инцидент «падает снова и снова»
 *  телефон в adb, но 3 опроса подряд без данных → reboot (Gate: ≤ 2/ч) → не вернулся за 5 мин: инцидент
 *  третий reboot за час                  → Gate отклоняет → инцидент
 *  хост молчит / adb на хосте не отвечает → один инцидент на хост, runbook-и его телефонов не запускаются
 *  degraded дольше 15 мин                → инцидент (без действий: перегрев кнопкой не лечится)
 */

interface Log { info(o: unknown, m?: string): void; warn(o: unknown, m?: string): void; error(o: unknown, m?: string): void }

export const RULES = {
  reconnectBackoffSec: [30, 120, 120],
  reconnectAttempts: 3,
  appAttempts: 2,
  appRecheckSec: 60,
  appLoopRuns: 3,
  appLoopWindowMin: 30,
  unresponsiveSamples: 3,
  rebootWaitSec: 300,
  degradedMin: 15,
};

interface Dev extends DeviceRow { name: string | null; adb_state: string | null; watched_packages: string[] }
interface Run { id: string; key: string; runbook: string; device_id: string; reason: string; attempts: Attempt[]; due: boolean; started_at: Date }
interface Attempt { at: string; action: string; actionId: string; decision: string; reason: string }

const label = (d: { name: string | null; serial: string }) => `«${d.name ?? d.serial}»`;
const DEV_COLS = `d.id, d.serial, d.host_id, d.state, d.state_reason, d.name, d.adb_state, d.watched_packages`;

/** Колонка телеметрии для группы опроса — чтобы понять, «опрос был, а данных нет». */
const COLUMN: Record<string, string> = { battery: "battery_pct", thermal: "temp_c", net: "net", mem: "mem_free_mb", disk: "disk_free_mb", apps: "apps_missing" };

export class RuleEngine {
  private busy = false;
  private readonly onDenied = (e: { action: Action; actor: Actor; reason: string }) => { void this.denied(e).catch((err) => this.log.error({ err }, "rule on deny failed")); };

  constructor(private readonly db: pg.Pool, private readonly log: Log) {
    gateEvents.on("denied", this.onDenied);
  }

  close() { gateEvents.off("denied", this.onDenied); }

  /** Один проход всех правил. Повторный вызов во время прохода пропускается. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const sw = await activeSwitches(this.db);
      const auto = !sw.has("all") && !sw.has("automation");
      await this.hosts();
      await this.recovered();
      await this.progress(auto);
      if (auto) {
        await this.startReconnects();
        await this.startAppRestarts();
        await this.startReboots();
      }
      await this.degraded();
    } finally {
      this.busy = false;
    }
  }

  // ---------- общие шаги ----------

  private async device(id: string): Promise<Dev | undefined> {
    return (await this.db.query<Dev>(`SELECT ${DEV_COLS} FROM device d WHERE d.id=$1`, [id])).rows[0];
  }

  private async startRun(key: string, runbook: string, d: Dev, reason: string): Promise<Run | null> {
    const { rows } = await this.db.query(
      `INSERT INTO runbook_run(id, key, runbook, device_id, reason) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (key) WHERE status = 'running' DO NOTHING RETURNING id, started_at`,
      [randomUUID(), key, runbook, d.id, reason],
    );
    if (!rows[0]) return null;
    await appendEvent(this.db, { actor: `runbook:${runbook}`, type: "runbook.started", payload: { run: rows[0].id, runbook, id: d.id, device: label(d), reason } });
    return { id: rows[0].id, key, runbook, device_id: d.id, reason, attempts: [], due: true, started_at: rows[0].started_at };
  }

  private async attempt(run: Run, d: Dev, action: Action, nextInSec: number): Promise<Attempt> {
    const r = await submitAction(this.db, action, { kind: "runbook", id: run.runbook });
    const a: Attempt = { at: new Date().toISOString(), action: action.type, actionId: r.id, decision: r.decision, reason: r.reason };
    run.attempts.push(a);
    await this.db.query(
      `UPDATE runbook_run SET attempts = attempts || $2::jsonb, next_at = now() + make_interval(secs => $3) WHERE id=$1`,
      [run.id, JSON.stringify([a]), nextInSec],
    );
    await appendEvent(this.db, {
      actor: `runbook:${run.runbook}`, type: "runbook.attempt",
      payload: { run: run.id, runbook: run.runbook, id: d.id, device: label(d), n: run.attempts.length, action: action.type, decision: r.decision, reason: r.reason },
    });
    return a;
  }

  private async finish(run: Run, d: Dev, status: "succeeded" | "escalated" | "cancelled", note: string, incidentId?: string) {
    const r = await this.db.query(
      `UPDATE runbook_run SET status=$2, finished_at=now(), incident_id=$3 WHERE id=$1 AND status='running'`,
      [run.id, status, incidentId ?? null],
    );
    if (!r.rowCount) return;
    await appendEvent(this.db, {
      actor: `runbook:${run.runbook}`, type: `runbook.${status}`,
      payload: { run: run.id, runbook: run.runbook, id: d.id, device: label(d), attempts: run.attempts.length, note, incident: incidentId },
    });
  }

  /** Инцидент по устройству + досье: телеметрия, последние события, попытки; если телефон доступен — скриншот и logcat. */
  private async incident(d: Dev, i: Omit<OpenIncident, "deviceId" | "hostId">, run?: Run) {
    const inc = await openIncident(this.db, { ...i, deviceId: d.id, hostId: d.host_id });
    if (!inc.created) return inc.id;
    const tv = (await telemetryViews(this.db, [d.id])).get(d.id);
    const events = await this.db.query(
      `SELECT e.ts, ${ACTOR_NAME_SQL} AS actor, e.type, e.payload FROM event e ${ACTOR_JOIN_SQL}
        WHERE e.payload->>'id' = $1 ORDER BY e.id DESC LIMIT 15`, [d.id],
    );
    await mergeDossier(this.db, inc.id, {
      device: { id: d.id, name: d.name, serial: d.serial, state: d.state, reason: d.state_reason },
      telemetry: tv?.snapshot ?? null,
      recentEvents: events.rows,
      ...(run ? { runbook: { runbook: run.runbook, reason: run.reason, attempts: run.attempts } } : {}),
    });
    const fresh = await this.device(d.id);
    if (fresh?.adb_state === "device" && ["online", "degraded", "incident", "maintenance"].includes(fresh.state)) {
      for (const type of ["screenshot", "collect_logs"] as const) {
        await submitAction(this.db, { type, deviceId: d.id, incidentId: inc.id }, { kind: "runbook", id: "dossier" });
      }
    }
    return inc.id;
  }

  // ---------- хосты: один инцидент на хост, а не по телефону ----------

  private async hosts() {
    const { rows } = await this.db.query(`SELECT id, name, silent_since, adb_ok FROM host`);
    for (const h of rows) {
      if (h.silent_since) {
        await openIncident(this.db, {
          rule: "host_silent", severity: "high", hostId: h.id, dedupKey: `host_silent:${h.id}`,
          title: `Агент хоста «${h.name}» не на связи — все его телефоны без данных`,
          dossier: { host: h.id, since: h.silent_since },
        });
      } else {
        await resolveByKey(this.db, `host_silent:${h.id}`, "system", "агент снова на связи");
      }
      if (!h.silent_since && !h.adb_ok) {
        await openIncident(this.db, {
          rule: "adb_unavailable", severity: "high", hostId: h.id, dedupKey: `adb_unavailable:${h.id}`,
          title: `adb на хосте «${h.name}» не отвечает`, dossier: { host: h.id },
        });
      } else if (h.adb_ok) {
        await resolveByKey(this.db, `adb_unavailable:${h.id}`, "system", "adb снова отвечает");
      }
    }
  }

  /** Телефон в состоянии incident снова в adb — закрыть инцидент «не на связи» и вернуть в работу. */
  private async recovered() {
    const { rows } = await this.db.query<Dev>(`SELECT ${DEV_COLS} FROM device d WHERE d.state='incident' AND d.adb_state='device'`);
    for (const d of rows) {
      const closed = await resolveByKey(this.db, `device_offline:${d.id}`, "system", "телефон снова на связи");
      if (closed.length) await setState(this.db, d, "online", "снова на связи — инцидент закрыт автоматически", "system");
    }
  }

  // ---------- ход запущенных runbook-ов ----------

  private async progress(auto: boolean) {
    const { rows } = await this.db.query<Run>(
      `SELECT id, key, runbook, device_id, reason, attempts, next_at <= now() AS due, started_at FROM runbook_run WHERE status='running' ORDER BY started_at`,
    );
    for (const run of rows) {
      const d = await this.device(run.device_id);
      if (!d || d.state === "retired" || d.state === "maintenance") {
        if (d) await this.finish(run, d, "cancelled", d.state === "maintenance" ? "телефон на обслуживании" : "выведен из эксплуатации");
        continue;
      }
      if (run.runbook === "reconnect") await this.progressReconnect(run, d, auto);
      else if (run.runbook === "app_restart") await this.progressApp(run, d, auto);
      else if (run.runbook === "reboot") await this.progressReboot(run, d);
    }
  }

  private async hostDown(hostId: string) {
    const { rows } = await this.db.query(`SELECT silent_since IS NOT NULL OR NOT adb_ok AS down FROM host WHERE id=$1`, [hostId]);
    return rows[0]?.down === true;
  }

  // ---------- реконнект ----------

  private async startReconnects() {
    const { rows } = await this.db.query<Dev>(
      `SELECT ${DEV_COLS} FROM device d JOIN host h ON h.id = d.host_id
        WHERE d.state = 'offline' AND h.silent_since IS NULL AND h.adb_ok
          AND NOT EXISTS (SELECT 1 FROM runbook_run r WHERE r.status='running' AND r.device_id=d.id AND r.runbook IN ('reconnect','reboot'))
          AND NOT EXISTS (SELECT 1 FROM incident i WHERE i.status='open' AND i.dedup_key = 'device_offline:' || d.id)`,
    );
    for (const d of rows) {
      const run = await this.startRun(`reconnect:${d.id}`, "reconnect", d, `телефон не на связи: ${d.state_reason || "пропал из adb"}`);
      if (run) await this.attempt(run, d, { type: "reconnect", deviceId: d.id }, RULES.reconnectBackoffSec[0]!);
    }
  }

  private async progressReconnect(run: Run, d: Dev, auto: boolean) {
    if (["online", "degraded"].includes(d.state)) return this.finish(run, d, "succeeded", `снова на связи после ${run.attempts.length} попыт.`);
    if (await this.hostDown(d.host_id)) return this.finish(run, d, "cancelled", "хост недоступен — инцидент по хосту");
    if (!run.due || !auto) return;
    if (run.attempts.length < RULES.reconnectAttempts) {
      await this.attempt(run, d, { type: "reconnect", deviceId: d.id }, RULES.reconnectBackoffSec[run.attempts.length] ?? 120);
      return;
    }
    const id = await this.incident(d, {
      rule: "device_offline", severity: "high", dedupKey: `device_offline:${d.id}`,
      title: `${label(d)} не на связи: ${RULES.reconnectAttempts} попытки переподключения не помогли`,
    }, run);
    await setState(this.db, d, "incident", `не на связи после ${RULES.reconnectAttempts} реконнектов`, "runbook:reconnect");
    await this.finish(run, d, "escalated", "реконнект не помог", id);
  }

  // ---------- упавшее приложение ----------

  /** Последние замеры приложений: после момента since (ISO) или за последние 100 с. */
  private async appSamples(deviceId: string, since: string | null = null, limit = 2) {
    const { rows } = await this.db.query<{ ts: Date; apps_missing: string[] | null }>(
      `SELECT ts, apps_missing FROM telemetry WHERE device_id=$1 AND 'apps' = ANY(polled)
          AND ts > coalesce($2::timestamptz, now() - interval '100 seconds') ORDER BY ts DESC LIMIT $3`,
      [deviceId, since, limit],
    );
    return rows;
  }

  private async startAppRestarts() {
    const { rows } = await this.db.query<Dev>(
      `SELECT ${DEV_COLS} FROM device d WHERE d.state IN ('online','degraded') AND d.adb_state='device' AND cardinality(d.watched_packages) > 0`,
    );
    for (const d of rows) {
      const samples = await this.appSamples(d.id);
      // Два замера подряд: ручной перезапуск оператором или мгновенный рестарт самой системой не вызывают runbook.
      if (samples.length < 2 || samples.some((s) => s.apps_missing === null)) continue;
      const missing = d.watched_packages.filter((p) => samples.every((s) => s.apps_missing!.includes(p)));
      for (const pkg of missing) {
        const key = `app:${d.id}:${pkg}`;
        const busy = await this.db.query(
          `SELECT 1 FROM runbook_run WHERE key=$1 AND status='running'
           UNION ALL SELECT 1 FROM incident WHERE dedup_key=$2 AND status='open'`, [key, `app_crash_loop:${d.id}:${pkg}`],
        );
        if (busy.rowCount) continue;
        const recent = await this.db.query(
          `SELECT count(*)::int AS n FROM runbook_run WHERE key=$1 AND status <> 'cancelled' AND started_at > now() - make_interval(mins => $2)`,
          [key, RULES.appLoopWindowMin],
        );
        if (recent.rows[0].n >= RULES.appLoopRuns) {
          // Перезапуск не лечит: приложение падает снова и снова. Дальше решает человек (или Шеф с советом).
          await this.incident(d, {
            rule: "app_crash_loop", severity: "medium", dedupKey: `app_crash_loop:${d.id}:${pkg}`,
            title: `${pkg} на ${label(d)} падает снова: ${RULES.appLoopRuns} раза за ${RULES.appLoopWindowMin} мин — автоперезапуск остановлен`,
          });
          continue;
        }
        const run = await this.startRun(key, "app_restart", d, `приложение ${pkg} не запущено (2 замера подряд, ≥ 15 с)`);
        if (run) await this.attempt(run, d, { type: "restart_app", deviceId: d.id, packageName: pkg }, RULES.appRecheckSec);
      }
    }
  }

  private async progressApp(run: Run, d: Dev, auto: boolean) {
    const pkg = run.key.split(":").slice(2).join(":");
    if (!d.watched_packages.includes(pkg)) return this.finish(run, d, "cancelled", "приложение снято с наблюдения");
    if (!["online", "degraded"].includes(d.state)) return this.finish(run, d, "cancelled", `телефон ${d.state} — этим занимаются другие правила`);
    const last = run.attempts.at(-1);
    if (last) {
      const after = await this.appSamples(d.id, last.at, 1);
      if (after[0] && after[0].apps_missing !== null && !after[0].apps_missing.includes(pkg)) {
        return this.finish(run, d, "succeeded", `${pkg} снова работает`);
      }
    }
    if (!run.due || !auto) return;
    if (run.attempts.length < RULES.appAttempts) {
      await this.attempt(run, d, { type: "restart_app", deviceId: d.id, packageName: pkg }, RULES.appRecheckSec);
      return;
    }
    const id = await this.incident(d, {
      rule: "app_crash_loop", severity: "medium", dedupKey: `app_crash_loop:${d.id}:${pkg}`,
      title: `${pkg} на ${label(d)} не запускается после ${RULES.appAttempts} перезапусков`,
    }, run);
    await this.finish(run, d, "escalated", "перезапуск не помог", id);
  }

  // ---------- зависший телефон → перезагрузка ----------

  private async startReboots() {
    const { rows } = await this.db.query<Dev>(
      `SELECT ${DEV_COLS} FROM device d WHERE d.state IN ('online','degraded') AND d.adb_state='device'
          AND NOT EXISTS (SELECT 1 FROM runbook_run r WHERE r.status='running' AND r.device_id=d.id AND r.runbook IN ('reboot','reconnect'))`,
    );
    for (const d of rows) {
      const { rows: samples } = await this.db.query(
        `SELECT polled, battery_pct, temp_c, net, mem_free_mb, disk_free_mb, apps_missing FROM telemetry
          WHERE device_id=$1 AND ts > now() - interval '150 seconds' ORDER BY ts DESC LIMIT $2`,
        [d.id, RULES.unresponsiveSamples],
      );
      if (samples.length < RULES.unresponsiveSamples) continue;
      const dead = samples.every((s) => s.polled.length > 0 && s.polled.every((m: string) => s[COLUMN[m]!] === null || s[COLUMN[m]!] === undefined));
      if (!dead) continue;
      const run = await this.startRun(`reboot:${d.id}`, "reboot", d, `телефон в adb, но ${RULES.unresponsiveSamples} опроса подряд без данных — завис`);
      if (!run) continue;
      const a = await this.attempt(run, d, { type: "reboot", deviceId: d.id }, RULES.rebootWaitSec);
      if (a.decision !== "allow") {
        const inc = await this.db.query(`SELECT id FROM incident WHERE dedup_key=$1 AND status='open'`, [`reboot_limit:${d.id}`]);
        await this.finish(run, d, "escalated", `Gate отклонил перезагрузку: ${a.reason}`, inc.rows[0]?.id);
      }
    }
  }

  private async progressReboot(run: Run, d: Dev) {
    const last = run.attempts.at(-1);
    if (last && ["online", "degraded"].includes(d.state)) {
      const ok = await this.db.query(
        `SELECT 1 FROM telemetry WHERE device_id=$1 AND ts > $2::timestamptz + interval '20 seconds'
            AND (battery_pct IS NOT NULL OR temp_c IS NOT NULL OR net IS NOT NULL OR mem_free_mb IS NOT NULL) LIMIT 1`,
        [d.id, last.at],
      );
      if (ok.rowCount) return this.finish(run, d, "succeeded", "после перезагрузки телефон отвечает");
    }
    if (!run.due) return;
    const id = await this.incident(d, {
      rule: "reboot_no_return", severity: "high", dedupKey: `reboot_no_return:${d.id}`,
      title: `${label(d)} не ожил за ${RULES.rebootWaitSec / 60} мин после перезагрузки`,
    }, run);
    await this.finish(run, d, "escalated", "перезагрузка не помогла", id);
  }

  // ---------- долгий degraded ----------

  private async degraded() {
    const { rows } = await this.db.query<Dev>(
      `SELECT ${DEV_COLS} FROM device d WHERE d.state='degraded' AND d.state_changed_at < now() - make_interval(mins => $1)`, [RULES.degradedMin],
    );
    for (const d of rows) {
      await this.incident(d, {
        rule: "degraded_prolonged", severity: "medium", dedupKey: `degraded:${d.id}`,
        title: `${label(d)}: ${d.state_reason} — дольше ${RULES.degradedMin} мин`,
      });
    }
    const { rows: open } = await this.db.query(
      `SELECT i.dedup_key FROM incident i JOIN device d ON d.id = i.device_id WHERE i.status='open' AND i.rule='degraded_prolonged' AND d.state <> 'degraded'`,
    );
    for (const r of open) await resolveByKey(this.db, r.dedup_key, "system", "показатели в норме");
  }

  // ---------- отказ Gate ----------

  /** «Третий reboot за час отклоняется Gate и создаёт инцидент» (критерий L). Любой лимит runbook-а — тоже инцидент. */
  private async denied(e: { action: Action; actor: Actor; reason: string }) {
    if (!e.reason.startsWith("rate limit") || e.action.type === "run_script") return;
    const d = await this.device(e.action.deviceId);
    if (!d) return;
    const who = e.actor.kind === "owner" || e.actor.kind === "operator"
      ? (await this.db.query(`SELECT username FROM app_user WHERE id::text = $1`, [e.actor.id])).rows[0]?.username ?? e.actor.id
      : `${e.actor.kind}:${e.actor.id}`;
    if (e.action.type === "reboot") {
      await this.incident(d, {
        rule: "reboot_limit", severity: "high", dedupKey: `reboot_limit:${d.id}`,
        title: `Третья перезагрузка ${label(d)} за час отклонена Gate (запросил ${who})`,
        dossier: { denied: { actor: e.actor, actorName: who, reason: e.reason } },
      });
    } else if (e.actor.kind === "runbook" && e.action.type !== "screenshot" && e.action.type !== "collect_logs") {
      await this.incident(d, {
        rule: "runbook_limit", severity: "medium", dedupKey: `runbook_limit:${d.id}:${e.action.type}`,
        title: `Лимит действия ${e.action.type} для ${label(d)} исчерпан — автоматика упёрлась в Gate`,
        dossier: { denied: { actor: e.actor, actorName: who, reason: e.reason } },
      });
    }
  }
}
