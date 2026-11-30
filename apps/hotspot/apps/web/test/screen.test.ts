import { describe, expect, it } from "vitest";
import { codecFromConfig, gesture, toFrame } from "../src/screen";

describe("screen client helpers", () => {
  it("codec string from SPS (baseline 3.1)", () => {
    const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xda, 0, 0, 0, 1, 0x68, 0xce]);
    expect(codecFromConfig(sps)).toBe("avc1.42c01f");
    expect(codecFromConfig(new Uint8Array([0, 0, 0, 1, 0x68]))).toBeNull();
  });
  it("maps CSS pixels to video pixels, clamped", () => {
    expect(toFrame(135, 240, { width: 270, height: 480 }, { w: 540, h: 960 })).toEqual({ x: 270, y: 480 });
    expect(toFrame(999, -5, { width: 270, height: 480 }, { w: 540, h: 960 })).toEqual({ x: 539, y: 0 });
  });
  it("tap vs swipe", () => {
    const f = { w: 540, h: 960 };
    expect(gesture({ x: 100, y: 100, t: 0 }, { x: 103, y: 101, t: 120 }, f)).toEqual({ kind: "tap", x: 100, y: 100, frame: f });
    expect(gesture({ x: 100, y: 800, t: 0 }, { x: 100, y: 200, t: 300 }, f)).toEqual({ kind: "swipe", x1: 100, y1: 800, x2: 100, y2: 200, durationMs: 300, frame: f });
    expect(gesture({ x: 1, y: 1, t: 0 }, { x: 1, y: 1, t: 2000 }, f).kind).toBe("swipe"); // долгое нажатие = свайп на месте
  });
});

import { gateReason } from "../src/pages/Chief";
import { en } from "../src/i18n/en";
import { ru } from "../src/i18n/ru";
describe("gate reasons in the interface language", () => {
  it("translates common refusals (RU)", () => {
    expect(gateReason(ru, "chief is not allowed to perform factory_reset")).toBe("Шеф не может выполнять factory_reset — запрещено политикой");
    expect(gateReason(ru, "rate limit: reboot ≤ 2/h on abc")).toBe("лимит: reboot не чаще 2 раз в час");
    expect(gateReason(ru, "invalid action")).toBe("такого действия нет в белом списке");
  });
  it("translates common refusals (EN) and keeps unknown text as is", () => {
    expect(gateReason(en, "chief is not allowed to perform factory_reset")).toBe("Chief may not perform factory_reset — forbidden by policy");
    expect(gateReason(en, "something new")).toBe("something new");
  });
});
