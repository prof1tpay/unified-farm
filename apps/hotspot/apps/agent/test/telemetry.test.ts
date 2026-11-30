import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildHeartbeat } from "../src/beat.js";
import { Collector, parseBattery, parseConnectivity, parseDf, parseGetprop, parseMeminfo, parseThermal, type Exec } from "../src/telemetry.js";

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");

describe("parsers", () => {
  it("battery", () => expect(parseBattery(fx("battery.txt"))).toEqual({ pct: 87, charging: true, tempC: 31.2 }));
  it("thermal prefers skin, ignores cpu; empty HAL = null", () => {
    expect(parseThermal(fx("thermal.txt"))).toBe(36.4);
    expect(parseThermal(fx("thermal-emulator.txt"))).toBeNull();
  });
  it("connectivity reports the active default network's transport", () => {
    expect(parseConnectivity(fx("connectivity.txt"))).toBe("wifi");
    expect(parseConnectivity("Active default network: none\n")).toBe("none");
    expect(parseConnectivity("garbage")).toBeNull();
    expect(parseConnectivity("Active default network: 7\n")).toBeNull(); // не угадываем
  });
  it("meminfo, df (also wrapped), getprop", () => {
    expect(parseMeminfo(fx("meminfo.txt"))).toBe(1500);
    expect(parseDf(fx("df.txt"))).toBe(71162);
    expect(parseDf(fx("df-wrapped.txt"))).toBe(200);
    expect(parseDf("error: closed")).toBeNull();
    expect(parseGetprop(fx("getprop.txt"))).toEqual({ model: "sdk_gphone64_arm64", android: "14" });
  });
});

const outputs: Record<string, string> = {
  "dumpsys battery": fx("battery.txt"),
  "dumpsys thermalservice": fx("thermal-emulator.txt"),
  "dumpsys connectivity": fx("connectivity.txt"),
  "cat /proc/meminfo": fx("meminfo.txt"),
  "df -k /data": fx("df.txt"),
  getprop: fx("getprop.txt"),
};
function fakeExec(fail: string[] = []) {
  const calls: string[] = [];
  const exec: Exec = async (_s, args) => {
    const cmd = args.slice(1).join(" ");
    calls.push(cmd);
    if (fail.includes(cmd)) throw new Error("timeout");
    return outputs[cmd] ?? "";
  };
  return { exec, calls };
}

describe("collector", () => {
  it("polls everything first, then fast metrics every 30 s and slow every 5 min", async () => {
    const { exec, calls } = fakeExec();
    const c = new Collector(exec);
    const first = await c.collect("emu", 0);
    expect(first.sample?.polled).toEqual(["battery", "thermal", "net", "mem", "disk"]);
    expect(first.sample).toMatchObject({ batteryPct: 87, charging: true, tempC: 31.2, net: "wifi", memFreeMb: 1500, diskFreeMb: 71162 });
    expect(first.props).toEqual({ model: "sdk_gphone64_arm64", android: "14" });

    expect((await c.collect("emu", 15_000)).sample).toBeUndefined(); // ещё рано
    expect((await c.collect("emu", 30_000)).sample?.polled).toEqual(["battery", "thermal", "net"]);
    expect((await c.collect("emu", 300_000)).sample?.polled).toEqual(METRICS_ALL);
    expect(calls.filter((x) => x === "getprop")).toHaveLength(1); // свойства читаем один раз
  });

  it("a failed poll is reported as null, never as the previous value", async () => {
    const { exec } = fakeExec();
    const c = new Collector(exec);
    await c.collect("emu", 0);
    const broken = new Collector(fakeExec(["dumpsys battery", "dumpsys connectivity"]).exec);
    const s = (await broken.collect("emu", 0)).sample!;
    expect(s.batteryPct).toBeNull();
    expect(s.net).toBeNull();
    expect(s.tempC).toBeNull(); // HAL пуст, а запасной источник (батарея) тоже не ответил
    expect(s.memFreeMb).toBe(1500);
  });

  it("forgets devices that disappeared", async () => {
    const c = new Collector(fakeExec().exec);
    await c.collect("a", 0);
    c.retain([]);
    expect(c.due("a", 1)).toHaveLength(5);
  });
});

const METRICS_ALL = ["battery", "thermal", "net", "mem", "disk"];

describe("heartbeat", () => {
  const host = { hostId: "h1", hostName: "mac", os: "darwin", agentVersion: "t" };
  it("adb failure is reported as adbOk=false, not as zero devices", async () => {
    const hb = await buildHeartbeat(host, async () => null, new Collector(fakeExec().exec));
    expect(hb).toMatchObject({ adbOk: false, devices: [] });
  });
  it("collects telemetry only for authorized devices", async () => {
    const { exec, calls } = fakeExec();
    const hb = await buildHeartbeat(host, async () => [
      { serial: "emu", adbState: "device" }, { serial: "R58", adbState: "unauthorized" },
    ], new Collector(exec), () => 0);
    expect(hb.devices[0]?.sample?.batteryPct).toBe(87);
    expect(hb.devices[1]).toEqual({ serial: "R58", adbState: "unauthorized" });
    expect(calls.length).toBe(6);
  });
});
