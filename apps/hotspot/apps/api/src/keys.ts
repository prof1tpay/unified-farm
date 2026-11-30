import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Ключи системы: на macOS — в Keychain пользователя (Blueprint H: «секреты не покидают хост в открытом виде»,
 * в .env их нет). Переменная окружения — только для разработки и CI на Linux.
 *
 * Keychain: служба PhoneFarmOS, учётные записи vault-key / master-key / gate-private-key.
 * Кладёт их scripts/init-secrets.sh (с доступом для /usr/bin/security, чтобы сервис читал без окна запроса).
 */
export const KEYCHAIN_SERVICE = "PhoneFarmOS";
export type KeyName = "vault-key" | "master-key" | "gate-private-key";

export type Reader = (name: KeyName) => Promise<string>;

export const keychainReader: Reader = async (name) => {
  const { stdout } = await run("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"], { timeout: 10_000 });
  return stdout.trim();
};

export async function loadKey(name: KeyName, envValue: string | undefined, platform = process.platform, read: Reader = keychainReader): Promise<string> {
  if (envValue) return envValue;
  if (platform !== "darwin") throw new Error(`${name}: задайте переменную окружения (вне macOS Keychain недоступен)`);
  try {
    const v = await read(name);
    if (!v) throw new Error("empty");
    return v;
  } catch {
    throw new Error(`${name}: нет в Keychain (служба ${KEYCHAIN_SERVICE}). Запустите scripts/init-secrets.sh`);
  }
}
