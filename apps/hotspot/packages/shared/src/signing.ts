import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { ActionSchema, type Action } from "./actions.js";

/**
 * Конверт действия, подписанный Gate (Ed25519). Device Agent исполняет только такие конверты (AR3):
 * даже баг в API не может отправить на телефон то, что Gate не подписал.
 */
export interface SignedAction {
  id: string;
  action: Action;
  issuedAt: number;
  expiresAt: number;
  sig: string; // base64
}

const TTL_MS = 60_000;

function canonical(env: Omit<SignedAction, "sig">): Buffer {
  // Порядок полей фиксирован, чтобы подпись была детерминированной.
  return Buffer.from(JSON.stringify([env.id, env.issuedAt, env.expiresAt, env.action]));
}

export function generateGateKeys(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

export function signAction(action: Action, privateKeyB64: string, now = Date.now(), id: string = randomUUID()): SignedAction {
  const key = createPrivateKey({ key: Buffer.from(privateKeyB64, "base64"), format: "der", type: "pkcs8" });
  const env = { id, action, issuedAt: now, expiresAt: now + TTL_MS };
  return { ...env, sig: sign(null, canonical(env), key).toString("base64") };
}

export type VerifyResult = { ok: true; action: Action } | { ok: false; reason: string };

export function verifySignedAction(env: SignedAction, publicKeyB64: string, now = Date.now()): VerifyResult {
  const parsed = ActionSchema.safeParse(env.action);
  if (!parsed.success) return { ok: false, reason: "invalid action schema" };
  if (now > env.expiresAt) return { ok: false, reason: "expired" };
  if (env.issuedAt > now + 5_000) return { ok: false, reason: "issued in the future" };
  const key = createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
  const { sig, ...rest } = env;
  let valid = false;
  try {
    valid = verify(null, canonical(rest), key, Buffer.from(sig, "base64"));
  } catch {
    valid = false;
  }
  return valid ? { ok: true, action: parsed.data } : { ok: false, reason: "bad signature" };
}
