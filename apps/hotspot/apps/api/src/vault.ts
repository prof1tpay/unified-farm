import sodium from "libsodium-wrappers";

/**
 * Хранилище секретов аккаунтов и SIM (M5). libsodium XChaCha20-Poly1305 (Blueprint H).
 * - Ключ 32 байта — из macOS Keychain (keys.ts), в базе только шифротекст и nonce.
 * - AAD = id секрета + владелец + вид: шифротекст нельзя «пересадить» в другую строку или выдать за другой вид.
 * - Nonce 24 байта случайный: при XChaCha повтор nonce при случайной генерации практически невозможен.
 */
export class Vault {
  private constructor(private readonly key: Uint8Array) {}

  static async create(keyB64: string): Promise<Vault> {
    await sodium.ready;
    const key = Buffer.from(keyB64, "base64");
    if (key.length !== sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES) throw new Error("VAULT_KEY must be 32 bytes base64");
    return new Vault(new Uint8Array(key));
  }

  static async generateKey(): Promise<string> {
    await sodium.ready;
    return Buffer.from(sodium.crypto_aead_xchacha20poly1305_ietf_keygen()).toString("base64");
  }

  static aad(s: { id: string; ownerType: string; ownerId: string; kind: string }) {
    return `pfo-secret|v1|${s.id}|${s.ownerType}|${s.ownerId}|${s.kind}`;
  }

  seal(plaintext: string, aad: string): { ciphertext: Buffer; nonce: Buffer } {
    const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
    const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, null, nonce, this.key);
    return { ciphertext: Buffer.from(ct), nonce: Buffer.from(nonce) };
  }

  open(ciphertext: Buffer, nonce: Buffer, aad: string): string {
    const pt = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, new Uint8Array(ciphertext), aad, new Uint8Array(nonce), this.key);
    return sodium.to_string(pt);
  }
}
