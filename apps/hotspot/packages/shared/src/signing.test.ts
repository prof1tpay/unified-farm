import { describe, expect, it } from "vitest";
import { generateGateKeys, signAction, verifySignedAction } from "./index.js";

const keys = generateGateKeys();
const action = { type: "reboot", deviceId: "d1" } as const;

describe("signed actions", () => {
  it("verifies a fresh envelope", () => {
    const env = signAction(action, keys.privateKey, 1000);
    expect(verifySignedAction(env, keys.publicKey, 2000)).toEqual({ ok: true, action });
  });
  it("rejects tampering", () => {
    const env = signAction(action, keys.privateKey, 1000);
    const tampered = { ...env, action: { type: "factory_reset", deviceId: "d1" } as const };
    expect(verifySignedAction(tampered, keys.publicKey, 2000).ok).toBe(false);
  });
  it("rejects expired envelopes", () => {
    const env = signAction(action, keys.privateKey, 1000);
    expect(verifySignedAction(env, keys.publicKey, 1000 + 61_000)).toEqual({ ok: false, reason: "expired" });
  });
  it("rejects envelopes signed by another key", () => {
    const other = generateGateKeys();
    const env = signAction(action, other.privateKey, 1000);
    expect(verifySignedAction(env, keys.publicKey, 2000).ok).toBe(false);
  });
});
