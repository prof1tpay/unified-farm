import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Action } from "@pfo/shared";
import { Executor, mapPoint, parseWmSize, shellQuoteInputText } from "../src/executor.js";
import { encodeClipboardPaste, encodeKey, encodeText, encodeTouch, ScrcpySession, VideoDemuxer, type VideoPacket } from "../src/scrcpy.js";
import { encodePacket } from "../src/streams.js";

describe("scrcpy control messages (layout of ControlMessageReader v5.0.1)", () => {
  it("touch: 32 bytes, finger pointer, position, u16 pressure", () => {
    const b = encodeTouch(0, 100, 200, 540, 960, 1);
    expect(b.length).toBe(32);
    expect(b[0]).toBe(2);
    expect(b[1]).toBe(0);
    expect(b.readBigInt64BE(2)).toBe(-2n);
    expect([b.readInt32BE(10), b.readInt32BE(14), b.readUInt16BE(18), b.readUInt16BE(20)]).toEqual([100, 200, 540, 960]);
    expect(b.readUInt16BE(22)).toBe(0xffff);
    expect(encodeTouch(1, 1, 1, 1, 1, 0).readUInt16BE(22)).toBe(0);
  });
  it("key, text, clipboard paste", () => {
    expect([...encodeKey(1, 4)]).toEqual([0, 1, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0]);
    const t = encodeText("hi");
    expect([...t]).toEqual([1, 0, 0, 0, 2, 104, 105]);
    expect(() => encodeText("x".repeat(301))).toThrow();
    const c = encodeClipboardPaste("Привет");
    expect(c[0]).toBe(9);
    expect(c.readBigUInt64BE(1)).toBe(0n);
    expect(c[9]).toBe(1);
    expect(c.subarray(14).toString()).toBe("Привет");
  });
});

function frameBytes(ptsFlags: bigint, data: number[]) {
  const h = Buffer.alloc(12);
  h.writeBigUInt64BE(ptsFlags, 0);
  h.writeUInt32BE(data.length, 8);
  return Buffer.concat([h, Buffer.from(data)]);
}

describe("video demuxer", () => {
  const codec = Buffer.from([0x68, 0x32, 0x36, 0x34]);
  const session = (w: number, h: number) => { const b = Buffer.alloc(12); b.writeUInt32BE(0x80000000, 0); b.writeUInt32BE(w, 4); b.writeUInt32BE(h, 8); return b; };
  const stream = Buffer.concat([
    codec, session(540, 960),
    frameBytes(1n << 62n, [0, 0, 0, 1, 0x67]),
    frameBytes((1n << 61n) | 1000n, [0, 0, 0, 1, 0x65, 9]),
    frameBytes(34333n, [0, 0, 0, 1, 0x41]),
    session(960, 540),
  ]);
  const expected: VideoPacket[] = [
    { kind: "session", w: 540, h: 960 },
    { kind: "config", data: Buffer.from([0, 0, 0, 1, 0x67]) },
    { kind: "frame", key: true, pts: 1000n, data: Buffer.from([0, 0, 0, 1, 0x65, 9]) },
    { kind: "frame", key: false, pts: 34333n, data: Buffer.from([0, 0, 0, 1, 0x41]) },
    { kind: "session", w: 960, h: 540 },
  ];
  it("parses session (incl. rotation), config, key and delta frames", () => {
    expect(new VideoDemuxer().push(stream)).toEqual(expected);
  });
  it("handles arbitrary chunk boundaries", () => {
    const d = new VideoDemuxer();
    const out: VideoPacket[] = [];
    for (let i = 0; i < stream.length; i += 5) out.push(...d.push(stream.subarray(i, i + 5)));
    expect(out).toEqual(expected);
  });
  it("rejects disabled stream or other codec", () => {
    expect(() => new VideoDemuxer().push(Buffer.from([0, 0, 0, 1]))).toThrow(/disabled/);
    expect(() => new VideoDemuxer().push(Buffer.from([0x00, 0x61, 0x76, 0x31]))).toThrow(/codec/);
  });
  it("wire packets", () => {
    expect([...encodePacket({ kind: "session", w: 2, h: 3 })]).toEqual([1, 0, 0, 0, 2, 0, 0, 0, 3]);
    const k = encodePacket({ kind: "frame", key: true, pts: 5n, data: Buffer.from([7]) });
    expect(k[0]).toBe(3);
    expect(k.readBigUInt64BE(1)).toBe(5n);
    expect(k[9]).toBe(7);
  });
});

describe("coordinates", () => {
  it("scales from the operator's frame to the current video", () => {
    expect(mapPoint(270, 480, { w: 540, h: 960 }, { w: 1080, h: 1920 })).toEqual({ x: 540, y: 960 });
    expect(mapPoint(9999, 9999, { w: 540, h: 960 }, { w: 1080, h: 1920 })).toEqual({ x: 1079, y: 1919 });
  });
  it("refuses a tap if the screen rotated since the operator saw it", () => {
    expect(mapPoint(10, 10, { w: 540, h: 960 }, { w: 960, h: 540 })).toBeNull();
  });
  it("wm size prefers override; shell quoting is safe", () => {
    expect(parseWmSize("Physical size: 1080x2400\nOverride size: 720x1600\n")).toEqual({ w: 720, h: 1600 });
    expect(parseWmSize("Physical size: 1080x2400")).toEqual({ w: 1080, h: 2400 });
    // всё внутри одинарных кавычек: «; reboot» остаётся текстом, а не командой
    expect(shellQuoteInputText("a b'; reboot")).toBe(`'a%sb'\\'';%sreboot'`);
  });
});

describe("executor", () => {
  const calls: string[][] = [];
  const exec = async (_s: string, args: string[]) => {
    calls.push(args);
    if (args.join(" ") === "shell wm size") return "Physical size: 1080x1920";
    if (args[1] === "monkey") return "Events injected: 1";
    if (args[0] === "install") return "Success";
    return "";
  };
  const sent: Buffer[] = [];
  const fakeSession = { live: true, videoSize: { w: 540, h: 960 }, send: (b: Buffer) => { sent.push(b); return true; } };
  const tap = (frame?: { w: number; h: number }): Action => ({ type: "input", deviceId: "d", input: { kind: "tap", x: 270, y: 480, ...(frame ? { frame } : {}) } });

  it("taps through scrcpy when the screen is open, in video coordinates", async () => {
    const ex = new Executor({ exec, session: () => fakeSession as never, fetchApk: async () => { throw new Error("no"); } });
    sent.length = 0;
    expect(await ex.run(tap({ w: 540, h: 960 }), "s1")).toMatchObject({ ok: true, via: "scrcpy" });
    expect(sent.map((b) => [b[1], b.readInt32BE(10), b.readInt32BE(14)])).toEqual([[0, 270, 480], [1, 270, 480]]);
    // без кадра — пиксели устройства (1080x1920) → видео 540x960
    sent.length = 0;
    await ex.run({ type: "input", deviceId: "d", input: { kind: "tap", x: 1000, y: 1800 } }, "s1");
    expect([sent[0]!.readInt32BE(10), sent[0]!.readInt32BE(14)]).toEqual([500, 900]);
  });

  it("Cyrillic text goes through clipboard paste; rotation mismatch fails instead of tapping elsewhere", async () => {
    const ex = new Executor({ exec, session: () => fakeSession as never, fetchApk: async () => { throw new Error("no"); } });
    sent.length = 0;
    await ex.run({ type: "input", deviceId: "d", input: { kind: "text", text: "Привет" } }, "s1");
    expect(sent[0]![0]).toBe(9);
    const r = await ex.run(tap({ w: 960, h: 540 }), "s1");
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/повернулся/);
  });

  it("falls back to adb input in device pixels; refuses non-ASCII text without a screen", async () => {
    const ex = new Executor({ exec, session: () => undefined, fetchApk: async () => { throw new Error("no"); } });
    calls.length = 0;
    expect(await ex.run(tap({ w: 540, h: 960 }), "s1")).toMatchObject({ ok: true, via: "adb" });
    expect(calls).toContainEqual(["shell", "input", "tap", "540", "960"]);
    expect((await ex.run({ type: "input", deviceId: "d", input: { kind: "text", text: "Привет" } }, "s1")).ok).toBe(false);
  });

  it("restart_app, play page, install with verified file; factory reset is refused", async () => {
    let cleaned = false;
    const ex = new Executor({ exec, session: () => undefined, fetchApk: async () => ({ path: "/tmp/x.apk", cleanup: async () => { cleaned = true; } }) });
    calls.length = 0;
    expect((await ex.run({ type: "restart_app", deviceId: "d", packageName: "com.example" }, "s1")).ok).toBe(true);
    expect((await ex.run({ type: "open_play_store_page", deviceId: "d", packageName: "com.example" }, "s1")).ok).toBe(true);
    expect(calls).toContainEqual(["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "'market://details?id=com.example'"]);
    expect((await ex.run({ type: "update_apk", deviceId: "d", apkSha256: "a".repeat(64) }, "s1")).ok).toBe(true);
    expect(calls).toContainEqual(["install", "-r", "/tmp/x.apk"]);
    expect(cleaned).toBe(true);
    expect((await ex.run({ type: "factory_reset", deviceId: "d" }, "s1")).ok).toBe(false);
  });

  it("runs actions of one device strictly in order", async () => {
    const order: string[] = [];
    const slow = async (_s: string, args: string[]) => {
      if (args.includes("tap")) await new Promise((r) => setTimeout(r, 30));
      order.push(args.slice(1, 3).join(" "));
      return "";
    };
    const ex = new Executor({ exec: slow, session: () => undefined, fetchApk: async () => { throw new Error("no"); } });
    await Promise.all([
      ex.run({ type: "input", deviceId: "d", input: { kind: "tap", x: 1, y: 1 } }, "s1"),
      ex.run({ type: "input", deviceId: "d", input: { kind: "key", keycode: 4 } }, "s1"),
    ]);
    expect(order).toEqual(["input tap", "input keyevent"]);
  });
});

describe("scrcpy session against fake adb + fake scrcpy-server", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pfo-scrcpy-"));
  const log = path.join(dir, "control.log");
  const adbLog = path.join(dir, "adb.log");
  writeFileSync(log, "");
  process.env.FAKE_ADB_STATE = dir;
  process.env.FAKE_SCRCPY_CONTROL_LOG = log;
  process.env.FAKE_ADB_LOG = adbLog;
  const adbPath = new URL("./fake-adb.sh", import.meta.url).pathname;
  let s: ScrcpySession | undefined;
  afterAll(() => s?.close());

  it("pushes the server, forwards, waits for the dummy byte, streams video and accepts control", async () => {
    s = new ScrcpySession({ adbPath, serial: "emu", serverPath: "/dev/null", params: { maxSize: 1024, maxFps: 30, bitRate: 4_000_000 } });
    const packets: VideoPacket[] = [];
    s.on("packet", (p: VideoPacket) => packets.push(p));
    await s.start();
    await new Promise((r) => setTimeout(r, 200));
    expect(packets[0]).toEqual({ kind: "session", w: 540, h: 960 });
    expect(packets[1]?.kind).toBe("config");
    expect(packets.some((p) => p.kind === "frame" && p.key)).toBe(true);
    expect(s.videoSize).toEqual({ w: 540, h: 960 });

    s.send(encodeTouch(0, 10, 20, 540, 960, 1));
    await new Promise((r) => setTimeout(r, 100));
    expect(JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0]!)).toMatchObject({ type: "touch", action: 0, x: 10, y: 20, w: 540, h: 960 });

    const cmd = readFileSync(adbLog, "utf8");
    expect(cmd).toMatch(/push \/dev\/null \/data\/local\/tmp\/scrcpy-server.jar/);
    expect(cmd).toMatch(/app_process \/ com.genymobile.scrcpy.Server 5\.0\.1 scid=[0-9a-f]{8} .*tunnel_forward=true control=true/);

    const closed = new Promise((r) => s!.once("close", r));
    s.close();
    await closed;
    await new Promise((r) => setTimeout(r, 100));
    expect(readFileSync(adbLog, "utf8")).toMatch(/forward --remove tcp:\d+/);
  });
});
