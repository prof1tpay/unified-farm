import type pg from "pg";
import { sweepSilentHosts } from "./devices.js";
import { expireActions } from "./gate.js";
import { incidentRetention } from "./incidents.js";
import { RuleEngine } from "./rules.js";

interface Log { error(obj: unknown, msg?: string): void; info(obj: unknown, msg?: string): void }

/**
 * Фоновые задачи API. Всё идемпотентно: перезапуск или двойной вызов ничего не ломает.
 * - каждые 10 с: хосты, замолчавшие > 45 с → их устройства offline; устаревшие действия → failed;
 * - раз в час: партиции телеметрии на ближайшие дни;
 * - каждые 5 с: правила и runbook-и (M4);
 * - раз в минуту: расписание бэкапов (ежедневная копия, внешняя зашифрованная, проверка восстановления);
 * - раз в 6 ч: ретенция журнала (30 дней / аудит 1 год), телеметрии (30 дней сырых → часовые агрегаты), инцидентов (30 дней).
 */
export async function startMaintenance(
  db: pg.Pool, log: Log & { warn(obj: unknown, msg?: string): void }, dataDir: string,
  chief?: { scheduled(): Promise<unknown>; triageNew(): Promise<number> },
  backups?: { tick(): Promise<unknown> },
) {
  const guard = (name: string, fn: () => Promise<unknown>) => async () => {
    try { await fn(); } catch (e) { log.error({ err: e }, `maintenance ${name} failed`); }
  };
  const partitions = guard("partitions", () => db.query(`SELECT telemetry_ensure_partitions()`));
  const sweep = guard("sweep", async () => { await sweepSilentHosts(db); await expireActions(db); });
  const retention = guard("retention", async () => {
    const ev = await db.query(`SELECT run_retention() AS n`);
    const tl = await db.query(`SELECT telemetry_retention() AS n`);
    const inc = await incidentRetention(db, dataDir);
    await db.query(`SELECT chief_retention()`);
    await db.query(`DELETE FROM host_sample WHERE ts < now() - interval '30 days'`);
    await db.query(`DELETE FROM backup_run WHERE started_at < now() - interval '400 days'`);
    log.info({ events: ev.rows[0].n, telemetryPartitions: tl.rows[0].n, incidents: inc }, "retention done");
  });

  await partitions();
  await retention();
  const rules = new RuleEngine(db, log);
  // Правила, затем Шеф разбирает новые инциденты (дешёвой моделью, в пределах бюджета и лимита в час).
  const tick = guard("rules", async () => { await rules.tick(); await chief?.triageNew(); });
  // Сводки Шефа по расписанию (раз в минуту проверяем, не пора ли).
  const summaries = guard("summaries", async () => { await chief?.scheduled(); });
  // Бэкапы (M8): раз в минуту — не пора ли ежедневной/внешней копии или проверки восстановления. Долгие — не ждём.
  const backup = () => { void guard("backup", async () => { await backups?.tick(); })(); };
  const first = setTimeout(backup, 30_000); // после старта (Mac проснулся/перезагрузился) — догнать пропущенное
  const timers = [setInterval(sweep, 10_000), setInterval(tick, 5_000), setInterval(summaries, 60_000), setInterval(backup, 60_000), setInterval(partitions, 3_600_000), setInterval(retention, 6 * 3_600_000)];
  return () => { clearTimeout(first); timers.forEach(clearInterval); rules.close(); };
}
