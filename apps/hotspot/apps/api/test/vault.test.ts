import { describe, expect, it } from "vitest";
import { loadKey } from "../src/keys.js";
import { Vault } from "../src/vault.js";

describe("vault (libsodium XChaCha20-Poly1305)", () => {
  it("round-trips Unicode; each seal uses a new nonce", async () => {
    const v = await Vault.create(await Vault.generateKey());
    const aad = Vault.aad({ id: "s1", ownerType: "account", ownerId: "a1", kind: "password" });
    const a = v.seal("Пароль-123!", aad);
    const b = v.seal("Пароль-123!", aad);
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.toString("utf8")).not.toContain("Пароль");
    expect(v.open(a.ciphertext, a.nonce, aad)).toBe("Пароль-123!");
  });
  it("refuses a ciphertext moved to another row or kind, a wrong key and tampering", async () => {
    const v = await Vault.create(await Vault.generateKey());
    const aad = Vault.aad({ id: "s1", ownerType: "account", ownerId: "a1", kind: "password" });
    const { ciphertext, nonce } = v.seal("secret", aad);
    expect(() => v.open(ciphertext, nonce, Vault.aad({ id: "s2", ownerType: "account", ownerId: "a1", kind: "password" }))).toThrow();
    expect(() => v.open(ciphertext, nonce, Vault.aad({ id: "s1", ownerType: "account", ownerId: "a1", kind: "pin" }))).toThrow();
    const other = await Vault.create(await Vault.generateKey());
    expect(() => other.open(ciphertext, nonce, aad)).toThrow();
    const bad = Buffer.from(ciphertext);
    bad[0] ^= 1;
    expect(() => v.open(bad, nonce, aad)).toThrow();
    await expect(Vault.create(Buffer.alloc(16).toString("base64"))).rejects.toThrow(/32 bytes/);
  });
});

describe("key loading", () => {
  it("env wins (dev); macOS reads Keychain; elsewhere a missing key stops the service", async () => {
    expect(await loadKey("vault-key", "ENVKEY", "darwin", async () => "KC")).toBe("ENVKEY");
    expect(await loadKey("vault-key", undefined, "darwin", async (n) => `from-keychain:${n}`)).toBe("from-keychain:vault-key");
    await expect(loadKey("vault-key", undefined, "darwin", async () => { throw new Error("not found"); })).rejects.toThrow(/нет в Keychain/);
    await expect(loadKey("vault-key", undefined, "linux")).rejects.toThrow(/переменную окружения/);
  });
});
