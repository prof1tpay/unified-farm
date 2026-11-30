import { describe, expect, it } from "vitest";
import { healthOf, manualTransition, observe, presenceOf, type Snapshot } from "./device.js";

const empty: Snapshot = { batteryPct: null, charging: null, tempC: null, net: null, memFreeMb: null, diskFreeMb: null, appsMissing: null };
const ok = healthOf({ ...empty, batteryPct: 80, tempC: 30, net: "wifi" });
const unknown = healthOf(empty);

describe("health", () => {
  it("no data is unknown, not ok", () => {
    expect(unknown.status).toBe("unknown");
    expect(ok.status).toBe("ok");
  });
  it("flags heat, low memory, low disk and no network", () => {
    const h = healthOf({ ...empty, tempC: 47, memFreeMb: 100, diskFreeMb: 100, net: "none" });
    expect(h.status).toBe("degraded");
    expect(h.reasons).toHaveLength(4);
  });
  it("hysteresis: 44 °C keeps a degraded device degraded but does not degrade a healthy one", () => {
    expect(healthOf({ ...empty, tempC: 44 }).status).toBe("ok");
    expect(healthOf({ ...empty, tempC: 44 }, true).status).toBe("degraded");
    expect(healthOf({ ...empty, tempC: 42 }, true).status).toBe("ok");
  });
});

describe("observe", () => {
  it("new authorized device waits for enrollment; unauthorized asks to confirm on phone", () => {
    expect(observe(null, "authorized", unknown).state).toBe("pending_enroll");
    expect(observe(null, "unauthorized", unknown).state).toBe("unauthorized");
    expect(observe("unauthorized", "authorized", unknown).state).toBe("pending_enroll");
    expect(observe(null, presenceOf("recovery"), unknown).state).toBe("discovered");
  });
  it("never enrolls by itself", () => {
    expect(observe("pending_enroll", "authorized", ok).state).toBe("pending_enroll");
  });
  it("enrolled device goes offline when it disappears and back online when it returns", () => {
    expect(observe("online", "absent", ok)).toEqual({ state: "offline", reason: "пропал из adb" });
    expect(observe("offline", "authorized", ok).state).toBe("online");
    expect(observe("online", "unauthorized", ok).state).toBe("offline");
  });
  it("degraded follows health", () => {
    const hot = healthOf({ ...empty, tempC: 50 });
    expect(observe("online", "authorized", hot).state).toBe("degraded");
    expect(observe("degraded", "authorized", ok).state).toBe("online");
  });
  it("incident, maintenance and retired are not changed automatically", () => {
    for (const s of ["incident", "maintenance", "retired"] as const) {
      expect(observe(s, "absent", ok).state).toBe(s);
      expect(observe(s, "authorized", ok).state).toBe(s);
    }
  });
});

describe("manual transitions", () => {
  it("maintenance and back", () => {
    expect(manualTransition("online", "maintenance", "operator", true)).toEqual({ ok: true, state: "maintenance" });
    expect(manualTransition("maintenance", "in_service", "operator", false)).toEqual({ ok: true, state: "offline" });
    expect(manualTransition("online", "in_service", "operator", true).ok).toBe(false);
  });
  it("only owner retires", () => {
    expect(manualTransition("offline", "retire", "operator", false).ok).toBe(false);
    expect(manualTransition("offline", "retire", "owner", false)).toEqual({ ok: true, state: "retired" });
    expect(manualTransition("retired", "maintenance", "owner", false).ok).toBe(false);
  });
});
