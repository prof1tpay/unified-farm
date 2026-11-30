import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Encrypter, generateX25519Identity, identityToRecipient } from "age-encryption";
import pg from "pg";
import { appendEvent } from "./events.js";
import { openIncident, resolveByKey } from "./incidents.js";
import { getSetting, type BackupSettings } from "./settings.js";

/**
 * Бэкапы (Blueprint F, M8).
 *  - Ежедневная копия: pg_dump (формат custom) на этом Mac, хранится keepDaily штук. Рядом манифест: SHA-256 файла и
 *    число строк каждой таблицы, посчитанное в ТОМ ЖЕ снимке базы, что и дамп (pg_export_snapshot), — по нему проверяется восстановление.
 *  - Еженедельная внешняя копия: тот же дамп, зашифрованный age (X25519) на публичный ключ владельца, в папку на внешнем диске
 *    или в облачной папке. Секретного ключа на этом Mac нет — даже с доступом к Mac копию не расшифровать. Без ключа или папки
 *    незашифрованная копия наружу не пишется никогда: вместо неё — инцидент «внешняя копия не настроена».
 *  - Проверка восстановления раз в restoreCheckDays: свежий дамп разворачивается во временную базу, число строк сверяется
 *    с манифестом, временная база удаляется. Результат — в журнал (лента) и инцидент, если не сошлось.
 * Секреты хранилища в дампе только зашифрованные (ключ хранилища — в Keychain), поэтому дамп их не раскрывает.
 */

export interface BackupDeps {
  db: pg.Pool;
  databaseUrl: string;
  /** Папка ежедневных копий (на Mac — ~/Library/Application Support/PhoneFarmOS/data/backups). */
  dir: string;
  /** Папка с pg_dump/pg_restore (Homebrew postgresql@16 — keg-only, его нет в PATH launchd). */
  pgBin?: string;
  log: { info(o: unknown, m?: string): void; error(o: unknown, m?: string): void };
}

export interface Manifest {
  file: string;
  createdAt: string;
  size: number;
  sha256: string;
  counts: Record<string, number>;
  migration: string | null;
  /** Только у внешней копии: хэш расшифрованного содержимого и ключ, на который зашифровано. */
  plainSha256?: string;
  recipient?: string;
}

type Kind = "daily" | "external" | "restore_check";
type Trigger = "schedule" | "manual";

const LOCK = 7_310_118;
const FILE_RE = /^pfo-\d{8}-\d{6}\.dump(\.age)?$/; // pg_advisory_lock: одна операция бэкапа на всю систему

/** Переменные libpq из DATABASE_URL: пароль не попадает в аргументы процесса (их видно в ps). */
export function pgEnv(url: string, database?: string): NodeJS.ProcessEnv {
  const u = new URL(url);
  return {
    PGHOST: u.hostname || "127.0.0.1", PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: database ?? decodeURIComponent(u.pathname.slice(1)),
    PGCONNECT_TIMEOUT: "10",
  };
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (c) => { stderr = (stderr + c).slice(-4000); });
    p.on("error", (e) => resolve({ code: -1, stderr: e.message }));
    p.on("close", (code) => resolve({ code: code ?? -1, stderr: stderr.trim() }));
  });
}

async function sha256File(file: string) {
  const h = createHash("sha256");
  let size = 0;
  for await (const c of createReadStream(file)) { h.update(c as Buffer); size += (c as Buffer).length; }
  return { sha256: h.digest("hex"), size };
}

/** Таблицы схемы public без партиций (строки партиций считаются в родителе). */
async function tableCounts(c: pg.ClientBase): Promise<Record<string, number>> {
  const t = await c.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition ORDER BY 1`,
  );
  const out: Record<string, number> = {};
  for (const { relname } of t.rows) out[relname] = Number((await c.query(`SELECT count(*) AS n FROM public.${pg.escapeIdentifier(relname)}`)).rows[0].n);
  return out;
}

const stamp = (d = new Date()) => {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

/** Новая пара ключей age для внешней копии. Секретный ключ возвращается один раз и НЕ сохраняется. */
export async function generateBackupKey() {
  const identity = await generateX25519Identity();
  return { identity, recipient: await identityToRecipient(identity) };
}

export class Backups {
  private busy = false;
  constructor(private d: BackupDeps) {}

  get dailyDir() { return path.join(this.d.dir, "daily"); }

  /**
   * pg_dump должен быть той же основной версии, что и сервер: более новый пишет в дамп настройки, которых старый сервер
   * не знает (например, transaction_timeout в 17+), и восстановление в ту же базу падает. Несовпадение — понятная ошибка с подсказкой.
   */
  private async checkVersions() {
    const server = Math.floor(Number((await this.d.db.query(`SHOW server_version_num`)).rows[0].server_version_num) / 10000);
    const out = await new Promise<string>((resolve) => {
      const p = spawn(this.bin("pg_dump"), ["--version"], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: ["ignore", "pipe", "ignore"] });
      let o = "";
      p.stdout.on("data", (c) => { o += c; });
      p.on("error", () => resolve(""));
      p.on("close", () => resolve(o));
    });
    const dump = Number(/(\d+)(?:\.\d+)?/.exec(out.replace(/^[^\d]*/, ""))?.[1] ?? NaN);
    if (!out) throw new Error(`pg_dump не найден${this.d.pgBin ? ` в ${this.d.pgBin}` : " в PATH"}: укажите PG_BIN (папка bin postgresql@${server})`);
    if (dump !== server) throw new Error(`pg_dump ${dump} не совпадает с сервером PostgreSQL ${server}: укажите PG_BIN на postgresql@${server}/bin`);
  }
  private bin(name: string) { return this.d.pgBin ? path.join(this.d.pgBin, name) : name; }

  private async begin(kind: Kind, trigger: Trigger) {
    const id = randomUUID();
    await this.d.db.query(`INSERT INTO backup_run(id, kind, trigger) VALUES ($1,$2,$3)`, [id, kind, trigger]);
    return id;
  }
  private async finish(id: string, ok: boolean, f: { file?: string; size?: number; sha256?: string; details?: unknown }) {
    await this.d.db.query(
      `UPDATE backup_run SET finished_at=now(), ok=$2, file=$3, size_bytes=$4, sha256=$5, details=$6 WHERE id=$1`,
      [id, ok, f.file ?? null, f.size ?? null, f.sha256 ?? null, JSON.stringify(f.details ?? {})],
    );
  }

  /** Одна операция за раз — и в процессе, и между процессами (advisory lock). */
  private async exclusive<T>(fn: () => Promise<T>): Promise<T | { skipped: "busy" }> {
    if (this.busy) return { skipped: "busy" };
    this.busy = true;
    const c = await this.d.db.connect();
    try {
      const got = (await c.query(`SELECT pg_try_advisory_lock($1) AS ok`, [LOCK])).rows[0].ok;
      if (!got) return { skipped: "busy" };
      try { return await fn(); } finally { await c.query(`SELECT pg_advisory_unlock($1)`, [LOCK]); }
    } finally {
      c.release();
      this.busy = false;
    }
  }

  async manifests(dir: string, suffix: string): Promise<Manifest[]> {
    const files = await readdir(dir).catch(() => [] as string[]);
    const out: Manifest[] = [];
    for (const f of files.filter((x) => x.startsWith("pfo-") && x.endsWith(`${suffix}.json`))) {
      try {
        const m = JSON.parse(await readFile(path.join(dir, f), "utf8")) as Manifest;
        // Внешняя папка может быть общей (облако): имени файла из манифеста не верим — оно обязано совпасть с именем манифеста
        // и формой pfo-YYYYMMDD-HHMMSS.dump[.age], иначе подложенный манифест мог бы заставить удалить чужой файл.
        if (m.file === f.slice(0, -".json".length) && FILE_RE.test(m.file) && typeof m.sha256 === "string") out.push(m);
      } catch { /* битый манифест пропускаем */ }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private async prune(dir: string, suffix: string, keep: number) {
    const list = await this.manifests(dir, suffix);
    for (const m of list.slice(keep)) {
      await rm(path.join(dir, m.file), { force: true });
      await rm(path.join(dir, `${m.file}.json`), { force: true });
    }
  }

  // ---------- ежедневная копия ----------
  daily(trigger: Trigger = "schedule") { return this.exclusive(() => this.dailyUnlocked(trigger)); }

  private async dailyUnlocked(trigger: Trigger) {
    const t0 = Date.now();
    const id = await this.begin("daily", trigger);
    const s = await getSetting(this.d.db, "backup");
    await mkdir(this.dailyDir, { recursive: true, mode: 0o700 });
    const file = `pfo-${stamp()}.dump`;
    const tmp = path.join(this.dailyDir, `.${file}.tmp`);
    let c: pg.PoolClient | null = null;
    try {
      await this.checkVersions();
      c = await this.d.db.connect();
      // Снимок: pg_dump видит ровно то же, что мы посчитали, — манифест и дамп согласованы.
      await c.query(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`);
      const snap = (await c.query(`SELECT pg_export_snapshot() AS s`)).rows[0].s as string;
      const counts = await tableCounts(c);
      const migration = (await c.query(`SELECT max(name) AS m FROM schema_migrations`)).rows[0].m as string | null;
      const r = await run(this.bin("pg_dump"), ["--format=custom", "--no-owner", "--no-privileges", `--snapshot=${snap}`, `--file=${tmp}`], pgEnv(this.d.databaseUrl));
      await c.query(`COMMIT`);
      if (r.code !== 0) throw new Error(`pg_dump: ${r.stderr || `exit ${r.code}`}`);
      const { sha256, size } = await sha256File(tmp);
      await rename(tmp, path.join(this.dailyDir, file));
      const m: Manifest = { file, createdAt: new Date().toISOString(), size, sha256, counts, migration };
      await writeFile(path.join(this.dailyDir, `${file}.json`), JSON.stringify(m, null, 2), { mode: 0o600 });
      await this.prune(this.dailyDir, ".dump", s.keepDaily);
      await this.finish(id, true, { file, size, sha256, details: { tables: Object.keys(counts).length, ms: Date.now() - t0 } });
      await appendEvent(this.d.db, { actor: "system", type: "backup.created", payload: { kind: "daily", file, size, sha256: sha256.slice(0, 16), tables: Object.keys(counts).length, ms: Date.now() - t0 } });
      await resolveByKey(this.d.db, "backup:daily", "system", "копия создана");
      this.d.log.info({ file, size, ms: Date.now() - t0 }, "backup created");
      return { ok: true as const, manifest: m };
    } catch (e) {
      await c?.query(`ROLLBACK`).catch(() => {});
      await rm(tmp, { force: true });
      return this.failed(id, "daily", "backup:daily", "Ежедневный бэкап не создан", "medium", e);
    } finally {
      c?.release();
    }
  }

  private async failed(id: string, kind: Kind, key: string, title: string, severity: "medium" | "high", e: unknown) {
    const error = (e as Error).message.slice(0, 500);
    await this.finish(id, false, { details: { error } });
    await appendEvent(this.d.db, { actor: "system", type: "backup.failed", payload: { kind, error } });
    await openIncident(this.d.db, { rule: `backup.${kind}`, severity, title, dedupKey: key, dossier: { error } });
    this.d.log.error({ kind, error }, "backup failed");
    return { ok: false as const, error };
  }

  // ---------- внешняя зашифрованная копия ----------
  external(trigger: Trigger = "schedule") { return this.exclusive(() => this.externalUnlocked(trigger)); }

  private async externalUnlocked(trigger: Trigger) {
    const t0 = Date.now();
    const s = await getSetting(this.d.db, "backup");
    const id = await this.begin("external", trigger);
    if (!s.externalEnabled) {
      await this.finish(id, false, { details: { skipped: "disabled" } });
      return { ok: false as const, error: "disabled" };
    }
    if (!s.externalDir || !s.recipient) {
      await this.finish(id, false, { details: { skipped: "not_configured" } });
      await openIncident(this.d.db, {
        rule: "backup.external", severity: "low", dedupKey: "backup:external:config",
        title: "Внешняя зашифрованная копия не настроена: укажите папку и ключ в «Настройках → Бэкапы»",
      });
      return { ok: false as const, error: "not_configured" };
    }
    let tmp = "";
    try {
      await access(s.externalDir, constants.W_OK).catch(() => { throw new Error(`папка ${s.externalDir} недоступна для записи (диск не подключён?)`); });
      // Источник — свежая ежедневная копия; если её нет или ей больше суток — сначала делаем её.
      let src = (await this.manifests(this.dailyDir, ".dump"))[0];
      if (!src || Date.now() - Date.parse(src.createdAt) > 24 * 3600_000) {
        const r = await this.dailyUnlocked(trigger);
        if (!r.ok) throw new Error(`нет свежей ежедневной копии: ${r.error}`);
        src = r.manifest;
      }
      const check = await sha256File(path.join(this.dailyDir, src.file));
      if (check.sha256 !== src.sha256) throw new Error(`ежедневная копия ${src.file} повреждена (SHA-256 не совпал)`);
      const file = `${src.file}.age`;
      tmp = path.join(s.externalDir, `.${file}.tmp`);
      const e = new Encrypter();
      e.addRecipient(s.recipient);
      const enc = await e.encrypt(Readable.toWeb(createReadStream(path.join(this.dailyDir, src.file))) as ReadableStream<Uint8Array>);
      const h = createHash("sha256");
      let size = 0;
      const tap = new Transform({ transform(chunk: Buffer, _e, cb) { h.update(chunk); size += chunk.length; cb(null, chunk); } });
      await pipeline(Readable.fromWeb(enc as unknown as import("node:stream/web").ReadableStream<Uint8Array>), tap, createWriteStream(tmp, { mode: 0o600 }));
      const sha256 = h.digest("hex");
      await rename(tmp, path.join(s.externalDir, file));
      const m: Manifest = { file, createdAt: new Date().toISOString(), size, sha256, counts: src.counts, migration: src.migration, plainSha256: src.sha256, recipient: s.recipient };
      await writeFile(path.join(s.externalDir, `${file}.json`), JSON.stringify(m, null, 2), { mode: 0o600 });
      await this.prune(s.externalDir, ".dump.age", s.keepExternal);
      await this.finish(id, true, { file, size, sha256, details: { dir: s.externalDir, from: src.file, ms: Date.now() - t0 } });
      await appendEvent(this.d.db, { actor: "system", type: "backup.created", payload: { kind: "external", file, size, sha256: sha256.slice(0, 16), ms: Date.now() - t0 } });
      await resolveByKey(this.d.db, "backup:external", "system", "внешняя копия создана");
      await resolveByKey(this.d.db, "backup:external:config", "system", "внешняя копия настроена");
      return { ok: true as const, manifest: m };
    } catch (e) {
      if (tmp) await rm(tmp, { force: true });
      return this.failed(id, "external", "backup:external", "Внешняя зашифрованная копия не создана", "medium", e);
    }
  }

  // ---------- проверка восстановления ----------
  restoreCheck(trigger: Trigger = "schedule") { return this.exclusive(() => this.restoreUnlocked(trigger)); }

  private async restoreUnlocked(trigger: Trigger) {
    const t0 = Date.now();
    const id = await this.begin("restore_check", trigger);
    const src = (await this.manifests(this.dailyDir, ".dump"))[0];
    if (!src) {
      await this.finish(id, false, { details: { skipped: "no_backup" } });
      return { ok: false as const, error: "no_backup" };
    }
    const tmpDb = `pfo_restore_check_${Date.now()}`;
    let created = false;
    try {
      const file = path.join(this.dailyDir, src.file);
      const check = await sha256File(file);
      if (check.sha256 !== src.sha256) throw new Error(`файл ${src.file} повреждён: SHA-256 не совпал с манифестом`);
      await this.d.db.query(`CREATE DATABASE ${pg.escapeIdentifier(tmpDb)}`);
      created = true;
      const r = await run(this.bin("pg_restore"), ["--no-owner", "--no-privileges", "--exit-on-error", `--dbname=${tmpDb}`, file], pgEnv(this.d.databaseUrl, tmpDb));
      if (r.code !== 0) throw new Error(`pg_restore: ${r.stderr || `exit ${r.code}`}`);
      const target = new URL(this.d.databaseUrl);
      target.pathname = `/${tmpDb}`;
      const c = new pg.Client({ connectionString: target.toString() });
      c.on("error", () => {}); // временная база удаляется с FORCE — обрыв этого соединения ожидаем
      await c.connect();
      let restored: Record<string, number>;
      try { restored = await tableCounts(c); } finally { await c.end(); }
      const mismatches = Object.entries(src.counts)
        .filter(([t, n]) => restored[t] !== n)
        .map(([t, n]) => ({ table: t, expected: n, got: restored[t] ?? null }));
      const rows = Object.values(restored).reduce((a, b) => a + b, 0);
      const ext = await this.verifyExternal();
      const details = { file: src.file, tables: Object.keys(src.counts).length, rows, mismatches, external: ext, ms: Date.now() - t0 };
      if (mismatches.length) throw Object.assign(new Error(`после восстановления не сошлось строк: ${mismatches.map((m) => m.table).join(", ")}`), { details });
      await this.finish(id, true, { file: src.file, size: src.size, sha256: src.sha256, details });
      await appendEvent(this.d.db, { actor: "system", type: "backup.restore_checked", payload: { ok: true, ...details } });
      await resolveByKey(this.d.db, "backup:restore", "system", "восстановление проверено");
      return { ok: true as const, details };
    } catch (e) {
      const details = (e as { details?: unknown }).details;
      await appendEvent(this.d.db, { actor: "system", type: "backup.restore_checked", payload: { ok: false, file: src.file, error: (e as Error).message.slice(0, 500), details } });
      return this.failed(id, "restore_check", "backup:restore", "Проверка восстановления бэкапа не прошла", "high", e);
    } finally {
      if (created) await this.d.db.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(tmpDb)} WITH (FORCE)`).catch((e) => this.d.log.error({ err: e }, "drop restore db"));
    }
  }

  /** Внешнюю копию расшифровать здесь нельзя (ключа нет) — проверяем, что файл цел: SHA-256 = манифесту. */
  private async verifyExternal() {
    const s = await getSetting(this.d.db, "backup");
    if (!s.externalDir) return { checked: false, reason: "not_configured" };
    const m = (await this.manifests(s.externalDir, ".dump.age"))[0];
    if (!m) return { checked: false, reason: "no_copy" };
    const h = await sha256File(path.join(s.externalDir, m.file)).catch(() => null);
    return { checked: true, file: m.file, intact: h?.sha256 === m.sha256 };
  }

  // ---------- расписание ----------
  private async last(kind: Kind, okOnly: boolean): Promise<Date | null> {
    const r = await this.d.db.query(
      `SELECT max(coalesce(finished_at, started_at)) AS t FROM backup_run WHERE kind=$1 ${okOnly ? "AND ok" : ""}`, [kind],
    );
    return r.rows[0].t ? new Date(r.rows[0].t) : null;
  }

  /**
   * Раз в минуту: пора ли. Ноутбук спал в 03:30 — копия делается при первой возможности.
   * После неудачи — повтор не чаще раза в 30 минут, чтобы не засыпать журнал.
   */
  async tick(now = new Date()) {
    const s = await getSetting(this.d.db, "backup");
    if (!s.enabled || this.busy) return [];
    const done: string[] = [];
    const [h, mi] = s.dailyTime.split(":").map(Number) as [number, number];
    const due = new Date(now); due.setHours(h, mi, 0, 0);
    const lastDay = due > now ? new Date(due.getTime() - 86_400_000) : due; // последний наступивший срок
    const retryOk = (t: Date | null) => !t || now.getTime() - t.getTime() > 30 * 60_000;

    const okDaily = await this.last("daily", true);
    if ((!okDaily || okDaily < lastDay) && retryOk(await this.last("daily", false))) { await this.daily(); done.push("daily"); }

    const isoDay = ((now.getDay() + 6) % 7) + 1;
    const okExt = await this.last("external", true);
    const tryExt = await this.last("external", false);
    const weekly = isoDay === s.weeklyDay && now >= due && (!tryExt || tryExt < lastDay);
    const overdue = (!okExt || now.getTime() - okExt.getTime() > 8 * 86_400_000) && (!tryExt || now.getTime() - tryExt.getTime() > 24 * 3600_000);
    if (s.externalEnabled && (weekly || overdue)) { await this.external(); done.push("external"); }

    const tryRestore = await this.last("restore_check", false);
    if ((await this.last("daily", true)) && (!tryRestore || now.getTime() - tryRestore.getTime() > s.restoreCheckDays * 86_400_000)) {
      await this.restoreCheck();
      done.push("restore_check");
    }
    return done;
  }

  /** Для интерфейса и pfo doctor: последние попытки и копии. */
  async status() {
    const s = await getSetting(this.d.db, "backup");
    const runs = (await this.d.db.query(
      `SELECT DISTINCT ON (kind) kind, trigger, started_at, finished_at, ok, file, size_bytes, details FROM backup_run ORDER BY kind, started_at DESC`,
    )).rows;
    const lastOk = (await this.d.db.query(
      `SELECT DISTINCT ON (kind) kind, finished_at, file, size_bytes FROM backup_run WHERE ok ORDER BY kind, finished_at DESC`,
    )).rows;
    const daily = (await this.manifests(this.dailyDir, ".dump")).map((m) => ({ file: m.file, createdAt: m.createdAt, size: m.size }));
    const external = s.externalDir ? (await this.manifests(s.externalDir, ".dump.age")).map((m) => ({ file: m.file, createdAt: m.createdAt, size: m.size })) : [];
    const dirExists = await stat(this.d.dir).then(() => true).catch(() => false);
    return { settings: s, runs, lastOk, daily, external, dir: this.d.dir, dirExists, busy: this.busy };
  }
}
