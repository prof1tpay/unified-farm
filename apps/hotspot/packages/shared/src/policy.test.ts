import { describe, expect, it } from "vitest";
import { ActionSchema, evaluate, canApprove, type Actor, type ExecutedAction } from "./index.js";

const owner: Actor = { kind: "owner", id: "u1" };
const operator: Actor = { kind: "operator", id: "u2" };
const chief: Actor = { kind: "chief", id: "chief" };
const runbook: Actor = { kind: "runbook", id: "rb" };
const now = 1_000_000_000_000;

describe("schema", () => {
  it("has no shell action", () => {
    expect(ActionSchema.safeParse({ type: "shell", deviceId: "d1", cmd: "rm -rf /" }).success).toBe(false);
  });
  it("rejects package names with shell metacharacters", () => {
    expect(ActionSchema.safeParse({ type: "restart_app", deviceId: "d1", packageName: "a;reboot" }).success).toBe(false);
  });
});

describe("gate", () => {
  it("lets chief reboot automatically, but at most 2 per hour", () => {
    const a = { type: "reboot", deviceId: "d1" } as const;
    expect(evaluate(a, chief, [], now).decision).toBe("allow");
    const hist: ExecutedAction[] = [
      { type: "reboot", deviceId: "d1", at: now - 10 * 60_000 },
      { type: "reboot", deviceId: "d1", at: now - 20 * 60_000 },
    ];
    expect(evaluate(a, chief, hist, now).decision).toBe("deny");
    // старше часа — не считается
    const old: ExecutedAction[] = hist.map((h) => ({ ...h, at: now - 61 * 60_000 }));
    expect(evaluate(a, chief, old, now).decision).toBe("allow");
    // лимит на устройство, не глобальный
    expect(evaluate({ type: "reboot", deviceId: "d2" }, chief, hist, now).decision).toBe("allow");
  });

  it("never allows chief factory reset, wipe, or input", () => {
    expect(evaluate({ type: "factory_reset", deviceId: "d1" }, chief, [], now).decision).toBe("deny");
    expect(evaluate({ type: "wipe_data", deviceId: "d1", packageName: "a.b" }, chief, [], now).decision).toBe("deny");
    expect(evaluate({ type: "input", deviceId: "d1", input: { kind: "tap", x: 1, y: 1 } }, chief, [], now).decision).toBe("deny");
  });

  it("requires approval for APK install", () => {
    const d = evaluate({ type: "install_apk", deviceId: "d1", apkSha256: "a".repeat(64) }, chief, [], now);
    expect(d.decision).toBe("needs_approval");
  });

  it("requires approval for scripts only on more than one device", () => {
    expect(evaluate({ type: "run_script", deviceIds: ["d1"], scriptId: "s" }, operator, [], now).decision).toBe("allow");
    expect(evaluate({ type: "run_script", deviceIds: ["d1", "d2"], scriptId: "s" }, operator, [], now).decision).toBe("needs_approval");
    // Шеф скрипты только предлагает: даже на одном телефоне — ждёт человека (Blueprint H, таблица ролей).
    expect(evaluate({ type: "run_script", deviceIds: ["d1"], scriptId: "s" }, chief, [], now).decision).toBe("needs_approval");
  });

  it("factory reset: owner only, with TOTP", () => {
    expect(evaluate({ type: "factory_reset", deviceId: "d1" }, operator, [], now).decision).toBe("deny");
    const d = evaluate({ type: "factory_reset", deviceId: "d1" }, owner, [], now);
    expect(d).toMatchObject({ decision: "needs_approval", requiresTotp: true });
  });

  it("runbook may screenshot and reconnect but not install", () => {
    expect(evaluate({ type: "screenshot", deviceId: "d1" }, runbook, [], now).decision).toBe("allow");
    expect(evaluate({ type: "reconnect", deviceId: "d1" }, runbook, [], now).decision).toBe("allow");
    expect(evaluate({ type: "install_apk", deviceId: "d1", apkSha256: "a".repeat(64) }, runbook, [], now).decision).toBe("deny");
  });

  it("only humans approve; operator cannot approve TOTP-level actions", () => {
    const apk = { type: "install_apk", deviceId: "d1", apkSha256: "a".repeat(64) } as const;
    expect(canApprove(apk, chief)).toBe(false);
    expect(canApprove(apk, operator)).toBe(true);
    expect(canApprove({ type: "factory_reset", deviceId: "d1" }, operator)).toBe(false);
    expect(canApprove({ type: "factory_reset", deviceId: "d1" }, owner)).toBe(true);
  });
});
