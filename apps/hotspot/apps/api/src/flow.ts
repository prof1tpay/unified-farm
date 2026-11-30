import type pg from "pg";
import { activeSwitches } from "./emergency.js";
import type { ModelRouter } from "./llm.js";

/**
 * M7: данные для оболочки интерфейса — пульс (верхняя строка, сфера, обзор), поиск (Cmd+K),
 * трассы решений и счётчики схемы (холст в стиле n8n). Всё — из настоящих записей: журнал, советы,
 * запуски runbook-ов, действия и подтверждения. Ни одного узла или линии «для красоты».
 */

export async function pulse(db: pg.Pool, router: ModelRouter) {
  const chief = await router.status();
  const [waiting, inc, dev, hosts, last, maxEv] = await Promise.all([
    db.query(`SELECT count(*)::int n FROM action WHERE status='awaiting_approval'`),
    db.query(`SELECT count(*)::int open, count(*) FILTER (WHERE severity='high')::int high, count(*) FILTER (WHERE severity='medium')::int medium FROM incident WHERE status='open'`),
    db.query(`SELECT state, count(*)::int n FROM device WHERE state <> 'retired' GROUP BY state`),
    db.query(`SELECT id, name, silent_since IS NULL AS online, adb_ok, last_seen FROM host ORDER BY name`),
    db.query(
      `SELECT id, ts, kind, trigger, left(text, 220) AS text, proposed_actions FROM advice
        WHERE ai AND kind <> 'summary' AND ts > now() - interval '2 minutes' ORDER BY ts DESC LIMIT 1`,
    ),
    db.query(`SELECT coalesce(max(id),0)::bigint AS id FROM event`),
  ]);
  // Для состояний Шефа «передаёт агентам / выполняет / завершил» — только реальные действия из таблицы action.
  const [work, chiefActs, hostDev] = await Promise.all([
    db.query(`SELECT count(*) FILTER (WHERE status='queued')::int AS queued, count(*) FILTER (WHERE status='sent')::int AS sent
                FROM action WHERE status IN ('queued','sent') AND type <> 'input'`),
    db.query(`SELECT id, type, status, device_ids AS "deviceIds", created_at AS "createdAt", updated_at AS "updatedAt"
                FROM action WHERE actor LIKE 'chief:%' AND updated_at > now() - interval '2 minutes' ORDER BY updated_at DESC LIMIT 8`),
    db.query(`SELECT host_id AS "hostId", state, count(*)::int AS n FROM device WHERE state <> 'retired' GROUP BY 1, 2`),
  ]);
  const devices = Object.fromEntries(dev.rows.map((r) => [r.state, r.n])) as Record<string, number>;
  const problem = (devices.degraded ?? 0) + (devices.offline ?? 0) + (devices.incident ?? 0);
  const a = last.rows[0];
  return {
    chief: { ...chief, thinking: router.inFlight > 0 },
    waiting: waiting.rows[0].n,
    incidents: inc.rows[0],
    devices: { ...devices, total: Object.values(devices).reduce((x, y) => x + y, 0), problem },
    hosts: hosts.rows,
    emergency: [...(await activeSwitches(db))],
    lastAdvice: a ? {
      id: a.id, ts: a.ts, kind: a.kind, trigger: a.trigger, text: a.text,
      proposals: (a.proposed_actions as { raw: { type?: string }; decision: string }[]).map((p) => ({ type: p.raw?.type ?? "?", decision: p.decision })),
    } : null,
    lastEventId: Number(maxEv.rows[0].id),
    work: work.rows[0] as { queued: number; sent: number },
    chiefActions: chiefActs.rows,
    hostDevices: hostDev.rows,
    serverTime: new Date().toISOString(),
  };
}

export async function search(db: pg.Pool, q: string) {
  const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  const [devices, accounts, incidents] = await Promise.all([
    db.query(`SELECT id, coalesce(name, serial) AS label, state FROM device WHERE state <> 'retired' AND (name ILIKE $1 OR serial ILIKE $1 OR model ILIKE $1) ORDER BY name LIMIT 6`, [like]),
    db.query(`SELECT id, platform, handle AS label, device_id FROM account WHERE handle ILIKE $1 OR display_name ILIKE $1 ORDER BY handle LIMIT 6`, [like]),
    db.query(`SELECT id, title AS label, severity, status FROM incident WHERE title ILIKE $1 ORDER BY status='open' DESC, last_seen DESC LIMIT 6`, [like]),
  ]);
  return { devices: devices.rows, accounts: accounts.rows, incidents: incidents.rows };
}

// ---------- трассы решений ----------

export type NodeKind = "source" | "chief" | "gate" | "human" | "agent";
export type NodeStatus = "ok" | "warn" | "error" | "pending" | "info";
export interface TraceNode { kind: NodeKind; title: string; detail: string; status: NodeStatus; at?: string; link?: string; meta?: Record<string, unknown> }
export interface Branch { nodes: TraceNode[] }
export interface Trace { id: string; type: "chief" | "runbook"; at: string; source: TraceNode; middle: TraceNode | null; branches: Branch[] }

interface ActionInfo { id: string; type: string; decision: string; reason: string; status: string; result: { detail?: string } | null; updated_at: string; approver: string | null; approval: string | null; approved_at: string | null }

async function actionsById(db: pg.Pool, ids: string[]): Promise<Map<string, ActionInfo>> {
  if (!ids.length) return new Map();
  const { rows } = await db.query<ActionInfo>(
    `SELECT a.id, a.type, a.decision, a.reason, a.status, a.result, a.updated_at, u.username AS approver, ap.decision AS approval, ap.ts AS approved_at
       FROM action a LEFT JOIN approval ap ON ap.action_id = a.id LEFT JOIN app_user u ON u.id = ap.decided_by
      WHERE a.id = ANY($1)`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

/** Gate → человек (если нужно) → агент: ветка исполнения одного действия, только по фактам из базы. */
function executionBranch(type: string, decision: string, reason: string, a: ActionInfo | undefined): Branch {
  const nodes: TraceNode[] = [];
  const gateStatus: NodeStatus = decision === "allow" ? "ok" : decision === "needs_approval" ? "pending" : "error";
  nodes.push({ kind: "gate", title: type, detail: decision === "deny" ? reason : decision, status: gateStatus, meta: { decision } });
  if (decision === "needs_approval") {
    if (!a || a.status === "awaiting_approval") nodes.push({ kind: "human", title: "approval", detail: "waiting", status: "pending" });
    else if (a.approval) nodes.push({ kind: "human", title: a.approver ?? "?", detail: a.approval, status: a.approval === "approved" ? "ok" : "error", at: a.approved_at ?? undefined, meta: { decision: a.approval } });
  }
  if (a && ["queued", "sent", "done", "failed"].includes(a.status) && decision !== "deny") {
    const st: NodeStatus = a.status === "done" ? "ok" : a.status === "failed" ? "error" : "pending";
    nodes.push({ kind: "agent", title: a.status, detail: a.result?.detail ?? "", status: st, at: a.updated_at, meta: { actionId: a.id } });
  }
  return { nodes };
}

export async function traces(db: pg.Pool, opts: { limit?: number; type?: "chief" | "runbook" } = {}): Promise<Trace[]> {
  const limit = Math.min(100, opts.limit ?? 40);
  const advice = opts.type === "runbook" ? [] : (await db.query(
    `SELECT a.id, a.ts, a.kind, a.channel, a.trigger, a.question, left(a.text, 600) AS text, a.proposed_actions, a.cost_usd::float AS cost, a.model,
            a.unsupported, a.ai, a.evidence_refs, a.incident_id, i.title AS incident_title, i.severity, u.username
       FROM advice a LEFT JOIN incident i ON i.id = a.incident_id LEFT JOIN app_user u ON u.id = a.user_id
      WHERE a.kind <> 'summary' ORDER BY a.ts DESC LIMIT $1`, [limit],
  )).rows;
  const runs = opts.type === "chief" ? [] : (await db.query(
    `SELECT r.id, r.started_at, r.finished_at, r.runbook, r.reason, r.status, r.attempts, r.incident_id, coalesce(d.name, d.serial) AS device, d.id AS device_id
       FROM runbook_run r JOIN device d ON d.id = r.device_id ORDER BY r.started_at DESC LIMIT $1`, [limit],
  )).rows;
  const ids = [
    ...advice.flatMap((a) => (a.proposed_actions as { actionId?: string }[]).map((p) => p.actionId)),
    ...runs.flatMap((r) => (r.attempts as { actionId?: string }[]).map((x) => x.actionId)),
  ].filter((x): x is string => !!x);
  const acts = await actionsById(db, ids);

  const out: Trace[] = [];
  for (const a of advice) {
    const source: TraceNode = a.incident_id
      ? { kind: "source", title: a.incident_title ?? "incident", detail: a.trigger === "auto" ? "auto" : a.username ?? "", status: a.severity === "high" ? "error" : "warn", link: `#/incidents/${a.incident_id}`, meta: { trigger: a.trigger, severity: a.severity } }
      : { kind: "source", title: a.question ?? "", detail: a.username ?? "", status: "info", meta: { trigger: a.trigger, channel: a.channel } };
    const middle: TraceNode = {
      kind: "chief", title: a.model ?? "", detail: a.text, status: a.unsupported ? "warn" : "ok", at: a.ts,
      meta: { costUsd: a.cost, unsupported: a.unsupported, proposals: (a.proposed_actions as unknown[]).length, refs: a.evidence_refs },
    };
    const branches = (a.proposed_actions as { raw: { type?: string }; decision: string; reason: string; actionId?: string }[])
      .map((p) => executionBranch(p.raw?.type ?? "?", p.decision, p.reason, p.actionId ? acts.get(p.actionId) : undefined));
    out.push({ id: `a:${a.id}`, type: "chief", at: new Date(a.ts).toISOString(), source, middle, branches });
  }
  for (const r of runs) {
    const source: TraceNode = { kind: "source", title: r.device, detail: r.reason, status: "warn", link: `#/devices/${r.device_id}`, meta: { runbook: r.runbook } };
    const branches = (r.attempts as { action: string; decision: string; reason: string; actionId?: string }[])
      .map((x) => executionBranch(x.action, x.decision, x.reason, x.actionId ? acts.get(x.actionId) : undefined));
    const outcome: Branch = {
      nodes: [{
        kind: "source", title: r.status, detail: r.incident_id ? "incident" : "", status: r.status === "succeeded" ? "ok" : r.status === "escalated" ? "error" : r.status === "running" ? "pending" : "info",
        at: r.finished_at ?? undefined, link: r.incident_id ? `#/incidents/${r.incident_id}` : undefined, meta: { outcome: r.status },
      }],
    };
    out.push({ id: `r:${r.id}`, type: "runbook", at: new Date(r.started_at).toISOString(), source, middle: null, branches: [...branches, outcome] });
  }
  return out.sort((x, y) => y.at.localeCompare(x.at)).slice(0, limit);
}

/**
 * Счётчики рёбер схемы за период: откуда приходят запросы, сколько дошло до Шефа, что решил Gate,
 * сколько подтвердил человек, чем кончилось на телефоне.
 */
export async function flowStats(db: pg.Pool, hours: number) {
  const q = async (sql: string) => (await db.query(sql, [hours])).rows;
  const since = `now() - make_interval(hours => $1)`;
  const [incidents, chiefIn, gate, human, exec, runbooks, lastAt] = await Promise.all([
    q(`SELECT count(*)::int n FROM incident WHERE first_seen > ${since}`),
    q(`SELECT trigger, channel, count(*)::int n FROM advice WHERE ts > ${since} AND kind <> 'summary' GROUP BY 1, 2`),
    q(`SELECT split_part(actor, ':', 1) AS who, decision, count(*)::int n FROM action WHERE created_at > ${since} AND type <> 'input' GROUP BY 1, 2`),
    q(`SELECT decision, count(*)::int n FROM approval WHERE ts > ${since} GROUP BY 1`),
    q(`SELECT status, count(*)::int n FROM action WHERE created_at > ${since} AND type <> 'input' AND status IN ('done','failed','sent','queued') GROUP BY 1`),
    q(`SELECT count(*)::int n FROM runbook_run WHERE started_at > ${since}`),
    q(`SELECT max(ts) FILTER (WHERE type LIKE 'incident.%') AS incident, max(ts) FILTER (WHERE type = 'chief.advice') AS chief,
              max(ts) FILTER (WHERE type LIKE 'gate.%') AS gate, max(ts) FILTER (WHERE type IN ('gate.approved','gate.rejected')) AS human,
              max(ts) FILTER (WHERE type IN ('action.done','action.failed')) AS agent, max(ts) FILTER (WHERE type LIKE 'runbook.%') AS runbook
         FROM event WHERE ts > ${since}`),
  ]);
  const sum = (rows: { n: number }[]) => rows.reduce((a, r) => a + r.n, 0);
  const by = (who: string) => gate.filter((r) => r.who === who);
  return {
    hours,
    edges: {
      agentToRules: incidents[0]?.n ?? 0,
      rulesToChief: sum(chiefIn.filter((r) => r.trigger === "auto")),
      operatorToChief: sum(chiefIn.filter((r) => r.trigger === "user")),
      rulesToGate: sum(by("runbook")),
      chiefToGate: sum(by("chief")),
      operatorToGate: sum([...by("owner"), ...by("operator")]),
      gateToHuman: sum(gate.filter((r) => r.decision === "needs_approval")),
      gateDenied: sum(gate.filter((r) => r.decision === "deny")),
      humanToAgent: human.find((r) => r.decision === "approved")?.n ?? 0,
      humanRejected: human.find((r) => r.decision === "rejected")?.n ?? 0,
      gateToAgent: sum(gate.filter((r) => r.decision === "allow")),
      agentDone: exec.find((r) => r.status === "done")?.n ?? 0,
      agentFailed: exec.find((r) => r.status === "failed")?.n ?? 0,
      runbooks: runbooks[0]?.n ?? 0,
    },
    gateByActor: gate,
    lastActivity: lastAt[0] ?? {},
  };
}

/**
 * Память агента за период (приёмка M8 «72 часа без утечек памяти агента»): наклон RSS в МБ/сутки по линейной регрессии,
 * максимум, сколько раз агент перезапускался (uptime уменьшился) и сколько часов покрыто замерами.
 */
export async function agentMemory(db: pg.Pool, hours: number) {
  const { rows } = await db.query(
    `WITH s AS (
       SELECT host_id, ts, rss_mb, heap_mb, uptime_s, lag(uptime_s) OVER (PARTITION BY host_id ORDER BY ts) AS prev_up
         FROM host_sample WHERE ts > now() - make_interval(hours => $1))
     SELECT host_id, count(*)::int AS samples, min(ts) AS "from", max(ts) AS "to",
            round((extract(epoch FROM max(ts) - min(ts)) / 3600)::numeric, 1)::float AS covered_hours,
            round(max(rss_mb)::numeric, 1)::float AS rss_max,
            round((array_agg(rss_mb ORDER BY ts))[1]::numeric, 1)::float AS rss_first,
            round((array_agg(rss_mb ORDER BY ts DESC))[1]::numeric, 1)::float AS rss_last,
            round(coalesce(regr_slope(rss_mb, extract(epoch FROM ts) / 86400), 0)::numeric, 2)::float AS mb_per_day,
            count(*) FILTER (WHERE prev_up IS NOT NULL AND uptime_s < prev_up)::int AS restarts
       FROM s GROUP BY host_id ORDER BY host_id`,
    [hours],
  );
  return rows;
}
