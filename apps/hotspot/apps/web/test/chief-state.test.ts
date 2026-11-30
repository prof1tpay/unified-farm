import { describe, expect, it } from "vitest";
import type { Pulse } from "../src/api";
import { CORE_PARAMS, CHIEF_STATES, deriveChiefState, lerpParams } from "../src/chief/state";

/** Состояние Шефа выводится только из фактов /v1/pulse: без факта — нет и состояния. */
const NOW = Date.parse("2026-11-04T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
function pulse(over: Partial<Pulse> = {}): Pulse {
  return {
    chief: { available: true, spentUsd: 0, budgetUsd: 30, thinking: false },
    waiting: 0, incidents: { open: 0, high: 0, medium: 0 }, devices: { total: 3, problem: 0, online: 3 } as Pulse["devices"],
    hosts: [], emergency: [], lastAdvice: null, lastEventId: 1, work: { queued: 0, sent: 0 }, chiefActions: [], hostDevices: [],
    serverTime: new Date(NOW).toISOString(), ...over,
  };
}
const act = (status: string, updatedMsAgo: number) => ({ id: "a", type: "reboot", status, deviceIds: ["d"], createdAt: ago(updatedMsAgo), updatedAt: ago(updatedMsAgo) });

describe("deriveChiefState", () => {
  it("no data or Chief unavailable → off", () => {
    expect(deriveChiefState(null, NOW)).toBe("off");
    expect(deriveChiefState(pulse({ chief: { available: false, reason: "no key", spentUsd: 0, budgetUsd: 30, thinking: false } }), NOW)).toBe("off");
  });
  it("emergency or a high incident → critical, above everything else", () => {
    expect(deriveChiefState(pulse({ emergency: ["all"], chief: { available: true, spentUsd: 0, budgetUsd: 30, thinking: true } }), NOW)).toBe("critical");
    expect(deriveChiefState(pulse({ incidents: { open: 1, high: 1, medium: 0 } }), NOW)).toBe("critical");
  });
  it("model request in flight → thinking", () => {
    expect(deriveChiefState(pulse({ chief: { available: true, spentUsd: 0, budgetUsd: 30, thinking: true } }), NOW)).toBe("thinking");
  });
  it("a Chief action queued or just sent → delegating; any action running → executing", () => {
    expect(deriveChiefState(pulse({ chiefActions: [act("queued", 1000)] }), NOW)).toBe("delegating");
    expect(deriveChiefState(pulse({ chiefActions: [act("sent", 2000)] }), NOW)).toBe("delegating");
    expect(deriveChiefState(pulse({ chiefActions: [act("sent", 9000)], work: { queued: 0, sent: 1 } }), NOW)).toBe("executing");
  });
  it("fresh advice with proposals → planning; stale advice → not", () => {
    const adv = (msAgo: number) => ({ id: "x", ts: ago(msAgo), kind: "chat", trigger: "user", text: "", proposals: [{ type: "reboot", decision: "allow" }] });
    expect(deriveChiefState(pulse({ lastAdvice: adv(5000) }), NOW)).toBe("planning");
    expect(deriveChiefState(pulse({ lastAdvice: adv(60_000) }), NOW)).toBe("monitoring");
  });
  it("a Chief action done in the last 15 s → completed, then back to monitoring", () => {
    expect(deriveChiefState(pulse({ chiefActions: [act("done", 4000)] }), NOW)).toBe("completed");
    expect(deriveChiefState(pulse({ chiefActions: [act("done", 30_000)] }), NOW)).toBe("monitoring");
  });
  it("open incidents, approvals or problem phones → warning; no phones → idle", () => {
    expect(deriveChiefState(pulse({ waiting: 1 }), NOW)).toBe("warning");
    expect(deriveChiefState(pulse({ devices: { total: 2, problem: 1 } as Pulse["devices"] }), NOW)).toBe("warning");
    expect(deriveChiefState(pulse({ devices: { total: 0, problem: 0 } as Pulse["devices"] }), NOW)).toBe("idle");
  });
  it("ages are measured on the server clock (a skewed browser clock does not fake states)", () => {
    const skewed = NOW + 10 * 60_000; // часы браузера спешат на 10 минут
    expect(deriveChiefState(pulse({ chiefActions: [act("done", 4000)] }), skewed)).toBe("completed");
  });
});

describe("core parameters", () => {
  it("every state has its own material, and transitions interpolate", () => {
    for (const s of CHIEF_STATES) expect(CORE_PARAMS[s]).toBeDefined();
    const mid = lerpParams(CORE_PARAMS.idle, CORE_PARAMS.critical, 0.5);
    expect(mid.speed).toBeCloseTo((CORE_PARAMS.idle.speed + CORE_PARAMS.critical.speed) / 2);
    expect(CORE_PARAMS.off.dark).toBeGreaterThan(0.5);
  });
});
