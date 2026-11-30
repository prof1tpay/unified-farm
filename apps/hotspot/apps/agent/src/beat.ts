import type { DeviceReport, Heartbeat } from "@pfo/shared";
import type { AdbDevice } from "./adb.js";
import type { Collector } from "./telemetry.js";

const CONCURRENCY = 8;

/** Собирает один heartbeat: список из adb + телеметрия по доступным устройствам (не больше 8 опросов одновременно). */
export async function buildHeartbeat(
  host: Pick<Heartbeat, "hostId" | "hostName" | "os" | "agentVersion">,
  list: () => Promise<AdbDevice[] | null>,
  collector: Collector,
  now = () => Date.now(),
): Promise<Heartbeat> {
  const devices = await list();
  if (devices === null) return { ...host, adbOk: false, devices: [] };

  const reports: DeviceReport[] = devices.map((d) => ({ serial: d.serial, adbState: d.adbState }));
  const queue = reports.filter((r) => r.adbState === "device");
  for (const r of reports) if (r.adbState !== "device") collector.forget(r.serial);

  const worker = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      const { sample, props } = await collector.collect(r.serial, now());
      if (sample) r.sample = sample;
      if (props) r.props = props;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  collector.retain(devices.filter((d) => d.adbState === "device").map((d) => d.serial));
  return { ...host, adbOk: true, devices: reports };
}
