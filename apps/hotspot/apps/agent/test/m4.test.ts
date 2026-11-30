import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateGateKeys, signAction } from "@pfo/shared";
import { Control } from "../src/control.js";
import { Executor } from "../src/executor.js";
import { ActionGuard } from "../src/guard.js";
import { Collector, parsePs, type Exec } from "../src/telemetry.js";

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url));

describe("watched apps", () => {
  it("parses ps output (with and without header)", () => {
    expect([...parsePs("NAME\ninit\ncom.example.app\ncom.example.app:push\n")]).toEqual(["init", "com.example.app", "com.example.app:push"]);
    const old = "USER PID PPID VSIZE RSS WCHAN PC NAME\nroot 1 0 1 1 0 0 S /init\nu0_a1 99 1 1 1 0 0 S com.example.app\n";
    expect(parsePs(old).has("com.example.app")).toBe(true);
  });

  it("polls apps only for phones with a watch list; reports missing ones", async () => {
    const ps = "NAME\ninit\nsystem_server\ncom.android.systemui\ncom.example.app\n";
    const exec: Exec = async (_s, args) => (args.slice(1).join(" ") === "ps -A -o NAME" ? ps : "");
    const c = new Collector(exec);
    expect(c.due("emu", 0)).not.toContain("apps");
    c.setWatched({ emu: ["com.example.app", "com.zhiliaoapp.musically"] });
    const r = await c.collect("emu", 0);
    expect(r.sample?.appsMissing).toEqual(["com.zhiliaoapp.musically"]);
  });

  it("a broken ps is 'no data', not 'everything crashed'", async () => {
    const c = new Collector(async (_s, args) => { if (args[1] === "ps") throw new Error("timeout"); return ""; });
    c.setWatched({ emu: ["com.example.app"] });
    expect((await c.collect("emu", 0)).sample?.appsMissing).toBeNull();
  });
});

describe("dossier", () => {
  const uploads: { id: string; kind: string; size: number; text?: string }[] = [];
  const ex = new Executor({
    exec: async (_s, args) => (args.includes("crash") ? fx("logcat-crash.txt").toString() : "E something"),
    execBuffer: async () => fx("screen.png"),
    uploadFile: async (id, kind, data) => { uploads.push({ id, kind, size: data.length, text: kind === "logcat" ? data.toString() : undefined }); },
    session: () => undefined,
    fetchApk: async () => { throw new Error("no"); },
  });
  const inc = "33333333-3333-4333-8333-333333333333";

  it("screenshot and logcat go to the dossier, bound to the action", async () => {
    expect((await ex.run({ type: "screenshot", deviceId: "d", incidentId: inc }, "s1", "act-1")).ok).toBe(true);
    expect((await ex.run({ type: "collect_logs", deviceId: "d", incidentId: inc }, "s1", "act-2")).ok).toBe(true);
    expect(uploads.map((u) => [u.id, u.kind])).toEqual([["act-1", "screenshot"], ["act-2", "logcat"]]);
    expect(uploads[1]!.text).toMatch(/FATAL EXCEPTION: main/);
  });

  it("refuses a non-PNG screenshot (locked or secure screen)", async () => {
    const bad = new Executor({ exec: async () => "", execBuffer: async () => Buffer.from("error"), uploadFile: async () => {}, session: () => undefined, fetchApk: async () => { throw new Error("no"); } });
    expect((await bad.run({ type: "screenshot", deviceId: "d", incidentId: inc }, "s1", "a")).ok).toBe(false);
  });
});

describe("emergency stop on the agent", () => {
  it("halt rejects even correctly signed actions until released", async () => {
    const keys = generateGateKeys();
    const sent: { ok: boolean; detail: string }[] = [];
    let ran = 0;
    const control = new Control({
      api: "http://127.0.0.1:1", apiWs: "ws://127.0.0.1:1", token: "t", hostId: "h", guard: new ActionGuard(keys.publicKey),
      executor: { run: async () => { ran++; return { ok: true, detail: "ok", via: "adb" as const }; } } as never,
      streams: { stopAll: () => {} } as never,
      log: () => {},
    });
    (control as unknown as { send: (m: { ok: boolean; detail: string }) => void }).send = (m) => sent.push(m);
    control.setHalt(true);
    await control.handle({ ...signAction({ type: "reconnect", deviceId: "d" }, keys.privateKey), serial: "s" });
    expect(sent[0]).toMatchObject({ ok: false, detail: "agent rejected: аварийная остановка" });
    control.setHalt(false);
    await control.handle({ ...signAction({ type: "reconnect", deviceId: "d" }, keys.privateKey), serial: "s" });
    expect(ran).toBe(1);
  });
});
