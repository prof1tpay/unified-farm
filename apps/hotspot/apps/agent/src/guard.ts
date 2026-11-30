import { POLICY, targetsOf, verifySignedAction, type SignedAction, type Action } from "@pfo/shared";

const HOUR = 3_600_000;

/**
 * Второй слой защиты (AR3). Агент исполняет только подписанное Gate, не исполняет повторно один и тот же конверт
 * и сам считает лимиты частоты — даже если Control Plane сломан или скомпрометирован.
 */
export class ActionGuard {
  private seen = new Map<string, number>(); // id конверта -> expiresAt
  private executed: { type: string; deviceId: string; at: number }[] = [];

  constructor(private readonly gatePublicKey: string) {}

  accept(env: SignedAction, now = Date.now()): { ok: true; action: Action } | { ok: false; reason: string } {
    const v = verifySignedAction(env, this.gatePublicKey, now);
    if (!v.ok) return v;
    this.gc(now);
    if (this.seen.has(env.id)) return { ok: false, reason: "replay" };

    const limit = POLICY[v.action.type].perDevicePerHour;
    if (limit !== undefined) {
      for (const d of targetsOf(v.action)) {
        const n = this.executed.filter((e) => e.type === v.action.type && e.deviceId === d && now - e.at < HOUR).length;
        if (n >= limit) return { ok: false, reason: `local rate limit ${v.action.type} on ${d}` };
      }
    }
    this.seen.set(env.id, env.expiresAt);
    for (const d of targetsOf(v.action)) this.executed.push({ type: v.action.type, deviceId: d, at: now });
    return { ok: true, action: v.action };
  }

  private gc(now: number) {
    for (const [id, exp] of this.seen) if (exp < now) this.seen.delete(id);
    this.executed = this.executed.filter((e) => now - e.at < HOUR);
  }
}
