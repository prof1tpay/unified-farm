import { describe, expect, it } from "vitest";
import { generateGateKeys, signAction } from "@pfo/shared";
import { parseAdbDevices } from "../src/adb.js";
import { ActionGuard } from "../src/guard.js";

describe("adb parsing", () => {
  it("parses devices and skips header/blank lines", () => {
    const out = "List of devices attached\nemulator-5554\tdevice\nR58M\tunauthorized\n\n";
    expect(parseAdbDevices(out)).toEqual([
      { serial: "emulator-5554", adbState: "device" },
      { serial: "R58M", adbState: "unauthorized" },
    ]);
  });
});

describe("agent guard", () => {
  const keys = generateGateKeys();
  it("rejects unsigned / foreign-signed, replayed and over-limit actions", () => {
    const g = new ActionGuard(keys.publicKey);
    const foreign = signAction({ type: "reboot", deviceId: "d1" }, generateGateKeys().privateKey, 1000);
    expect(g.accept(foreign, 1000).ok).toBe(false);

    const a = signAction({ type: "reboot", deviceId: "d1" }, keys.privateKey, 1000);
    expect(g.accept(a, 1000).ok).toBe(true);
    expect(g.accept(a, 1001)).toEqual({ ok: false, reason: "replay" });

    const b = signAction({ type: "reboot", deviceId: "d1" }, keys.privateKey, 2000);
    expect(g.accept(b, 2000).ok).toBe(true);
    const c = signAction({ type: "reboot", deviceId: "d1" }, keys.privateKey, 3000);
    expect(g.accept(c, 3000).ok).toBe(false); // третий reboot за час
  });
});
