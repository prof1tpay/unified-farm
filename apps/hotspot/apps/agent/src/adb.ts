import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface AdbDevice { serial: string; adbState: string }

/** Разбор `adb devices`: строки "<serial>\t<state>". */
export function parseAdbDevices(stdout: string): AdbDevice[] {
  return stdout
    .split("\n")
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [serial, adbState] = l.split(/\s+/);
      return { serial: serial ?? "", adbState: adbState ?? "unknown" };
    })
    .filter((d) => d.serial.length > 0);
}

/** null = adb недоступен (не «0 устройств»): UI покажет «нет данных», а не «всё ок». */
export async function listDevices(adbPath = process.env.ADB_PATH ?? "adb"): Promise<AdbDevice[] | null> {
  try {
    const { stdout } = await run(adbPath, ["devices"], { timeout: 10_000 });
    return parseAdbDevices(stdout);
  } catch {
    return null;
  }
}

/** Команда на конкретном устройстве: `adb -s <serial> <args>`. execFile — без shell на хосте, аргументы не склеиваются. */
export function adbExec(adbPath = process.env.ADB_PATH ?? "adb") {
  return async (serial: string, args: string[], timeoutMs: number): Promise<string> => {
    const { stdout } = await run(adbPath, ["-s", serial, ...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  };
}

/** То же, но stdout как Buffer — для бинарного вывода (`exec-out screencap -p`). */
export function adbExecBuffer(adbPath = process.env.ADB_PATH ?? "adb") {
  return async (serial: string, args: string[], timeoutMs: number): Promise<Buffer> => {
    const { stdout } = await run(adbPath, ["-s", serial, ...args], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
    return stdout;
  };
}
