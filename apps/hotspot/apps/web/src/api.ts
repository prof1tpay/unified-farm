/** Тонкая обёртка над API. Все запросы — через прокси /api (тот же origin, cookie сессии SameSite=Strict). Подписи — в i18n. */
export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: init.body === undefined ? {} : { "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: "same-origin",
  });
  const data = await r.json().catch(() => ({}));
  // Сессия истекла или отозвана — оболочка возвращает на экран входа, а не показывает «нет связи».
  if (r.status === 401 && path !== "/v1/auth/login" && path !== "/v1/me") dispatchEvent(new Event(UNAUTHORIZED));
  if (!r.ok) throw new ApiError(r.status, data.error ?? `HTTP ${r.status}`);
  return data as T;
}

export const UNAUTHORIZED = "pfo-unauthorized";

export async function uploadApk(file: File) {
  const r = await fetch("/api/v1/apks", {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-pfo-upload": "1", "x-file-name": encodeURIComponent(file.name).slice(0, 120) },
    body: file,
    credentials: "same-origin",
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, data.error ?? `HTTP ${r.status}`);
  return data;
}

export interface Me { id: string; username: string; role: "owner" | "operator" }

export interface Device {
  id: string; serial: string; name: string | null; state: string; stateReason: string; stateChangedAt: string;
  adbState: string | null; lastSeen: string | null; model: string | null; android: string | null; tags: string[];
  groups: { id: string; name: string }[]; hostId: string;
  watchedPackages: string[];
  openIncidents: number;
  telemetry: { snapshot: { batteryPct: number | null; charging: boolean | null; tempC: number | null; net: string | null; memFreeMb: number | null; diskFreeMb: number | null; appsMissing: string[] | null } };
}

export interface ActionRow {
  id: string; type: string; device_ids: string[]; params: any; actor: string; decision: string; reason: string;
  status: string; requires_totp: boolean; created_at: string; updated_at: string; result: { detail?: string; serverMs?: number } | null;
}

export interface Apk { sha256: string; package: string; version_code: number | null; version_name: string | null; size: number; signature: string; file_name: string; created_at: string }

export interface IncidentRow {
  id: string; device_id: string | null; device_name: string | null; host_id: string | null; rule: string; severity: "low" | "medium" | "high";
  status: "open" | "resolved"; title: string; occurrences: number; first_seen: string; last_seen: string;
  resolved_at: string | null; resolved_by: string | null; resolution: string | null;
}

export interface Switch { name: string; label: string; active: boolean; changed_by: string | null; changed_at: string; reason: string | null }

export interface SecretMeta { id: string; kind: string; label: string; updatedAt: string; lastRevealedAt: string | null; revealCount: number }
export interface Account {
  id: string; platform: string; handle: string; display_name: string; device_id: string | null; device_name: string | null;
  sim_id: string | null; sim_msisdn: string | null; status: string; notes: string; created_at: string; updated_at: string; secrets: SecretMeta[];
}
export interface Sim {
  id: string; msisdn: string | null; iccid: string | null; operator: string; device_id: string | null; device_name: string | null;
  slot: 1 | 2 | null; status: string; notes: string; accounts: number; secrets: SecretMeta[];
}

export interface Pulse {
  chief: { available: boolean; reason?: string; spentUsd: number; budgetUsd: number; thinking: boolean };
  waiting: number;
  incidents: { open: number; high: number; medium: number };
  devices: Record<string, number> & { total: number; problem: number };
  hosts: { id: string; name: string; online: boolean; adb_ok: boolean; last_seen: string }[];
  emergency: string[];
  lastAdvice: { id: string; ts: string; kind: string; trigger: string; text: string; proposals: { type: string; decision: string }[] } | null;
  lastEventId: number;
  work: { queued: number; sent: number };
  chiefActions: { id: string; type: string; status: string; deviceIds: string[]; createdAt: string; updatedAt: string }[];
  hostDevices: { hostId: string; state: string; n: number }[];
  serverTime: string;
}

export type FlowNodeKind = "source" | "chief" | "gate" | "human" | "agent";
export type FlowNodeStatus = "ok" | "warn" | "error" | "pending" | "info";
export interface TraceNode { kind: FlowNodeKind; title: string; detail: string; status: FlowNodeStatus; at?: string; link?: string; meta?: Record<string, unknown> }
export interface Trace { id: string; type: "chief" | "runbook"; at: string; source: TraceNode; middle: TraceNode | null; branches: { nodes: TraceNode[] }[] }
export type FlowEdgeKey =
  | "agentToRules" | "rulesToChief" | "operatorToChief" | "rulesToGate" | "chiefToGate" | "operatorToGate" | "gateToHuman"
  | "gateDenied" | "humanToAgent" | "humanRejected" | "gateToAgent" | "agentDone" | "agentFailed" | "runbooks";
export interface FlowStats {
  hours: number;
  edges: Record<FlowEdgeKey, number>;
  lastActivity: Partial<Record<"incident" | "chief" | "gate" | "human" | "agent" | "runbook", string | null>>;
}
