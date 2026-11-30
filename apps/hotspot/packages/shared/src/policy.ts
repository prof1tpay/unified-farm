import type { Action, ActionType, Actor, ActorKind } from "./actions.js";
import { targetsOf } from "./actions.js";

export type Decision =
  | { decision: "allow"; reason: string }
  | { decision: "needs_approval"; reason: string; requiresTotp: boolean }
  | { decision: "deny"; reason: string };

interface Rule {
  /** Кто может инициировать (для chief — только как предложение, исполняется после решения Gate). */
  actors: readonly ActorKind[];
  /** Нужна ли апрув человека. Функция — если зависит от параметров или от того, кто просит. */
  approval: boolean | ((a: Action, actor: Actor) => boolean);
  requiresTotp?: boolean;
  /** Не больше N выполненных действий этого типа на устройство за час. */
  perDevicePerHour?: number;
}

const HUMANS = ["owner", "operator"] as const;

/** Правила из Requirements Lock v1 и Blueprint, раздел E. */
export const POLICY: Record<ActionType, Rule> = {
  reconnect: { actors: [...HUMANS, "chief", "runbook"], approval: false, perDevicePerHour: 6 },
  restart_app: { actors: [...HUMANS, "chief", "runbook"], approval: false, perDevicePerHour: 6 },
  reboot: { actors: [...HUMANS, "chief", "runbook"], approval: false, perDevicePerHour: 2 },
  input: { actors: [...HUMANS, "script"], approval: false },
  install_apk: { actors: [...HUMANS, "chief"], approval: true },
  update_apk: { actors: [...HUMANS, "chief"], approval: true },
  open_play_store_page: { actors: [...HUMANS], approval: false },
  // Человек: на одном телефоне сам, на нескольких — с подтверждением. Шеф скрипты только предлагает (Blueprint H, роли):
  // любой его run_script ждёт человека.
  run_script: {
    actors: [...HUMANS, "chief"],
    approval: (a, actor) => actor.kind === "chief" || (a.type === "run_script" && a.deviceIds.length > 1),
  },
  screenshot: { actors: [...HUMANS, "runbook"], approval: false, perDevicePerHour: 12 },
  collect_logs: { actors: [...HUMANS, "runbook"], approval: false, perDevicePerHour: 12 },
  factory_reset: { actors: ["owner"], approval: true, requiresTotp: true },
  wipe_data: { actors: ["owner"], approval: true, requiresTotp: true },
};

/** Выполненное ранее действие — для лимитов частоты. */
export interface ExecutedAction {
  type: ActionType;
  deviceId: string;
  at: number; // ms epoch
}

const HOUR = 60 * 60 * 1000;

/**
 * Чистая функция решения Gate. Fail-closed: всё, что не разрешено явно, запрещено.
 * Шеф никогда не получает allow на действие, требующее апрува, и никогда не может апрувить сам.
 */
export function evaluate(action: Action, actor: Actor, history: readonly ExecutedAction[], now: number): Decision {
  const rule = POLICY[action.type];
  if (!rule) return { decision: "deny", reason: `unknown action type` };
  if (!rule.actors.includes(actor.kind)) {
    return { decision: "deny", reason: `${actor.kind} is not allowed to perform ${action.type}` };
  }

  if (rule.perDevicePerHour !== undefined) {
    for (const deviceId of targetsOf(action)) {
      const recent = history.filter((h) => h.type === action.type && h.deviceId === deviceId && now - h.at < HOUR).length;
      if (recent >= rule.perDevicePerHour) {
        return { decision: "deny", reason: `rate limit: ${action.type} ≤ ${rule.perDevicePerHour}/h on ${deviceId}` };
      }
    }
  }

  const needsApproval = typeof rule.approval === "function" ? rule.approval(action, actor) : rule.approval;
  if (needsApproval) {
    return { decision: "needs_approval", reason: `${action.type} requires human approval`, requiresTotp: rule.requiresTotp ?? false };
  }
  return { decision: "allow", reason: "policy allows" };
}

/** Может ли этот человек апрувить. Шеф, runbook и script апрувить не могут никогда. */
export function canApprove(action: Action, approver: Actor): boolean {
  if (approver.kind === "owner") return true;
  if (approver.kind === "operator") return POLICY[action.type].requiresTotp !== true;
  return false;
}
