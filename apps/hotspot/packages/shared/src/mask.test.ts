import { describe, expect, it } from "vitest";
import { maskText } from "./mask.js";

describe("maskText", () => {
  it("hides known secrets and logins", () => {
    const s = maskText("login farm_acc_01 with Hunter2-pass! failed for @farm_acc_01", { secrets: ["Hunter2-pass!"], handles: ["farm_acc_01"] });
    expect(s).not.toContain("Hunter2");
    expect(s).not.toContain("farm_acc_01");
    expect(s).toContain("[секрет]");
    expect(s).toMatch(/@f•+/);
  });
  it("masks phones, emails and long tokens; keeps ordinary numbers", () => {
    const s = maskText("SIM +7 (912) 345-67-89, mail john.doe@gmail.com, key sk-abcdefghijklmnopqrstuvwxyz0123456789, battery 87%, pid 4321");
    expect(s).not.toContain("345-67");
    expect(s).toContain("89");
    expect(s).toContain("j•••@gmail.com");
    expect(s).toContain("[токен]");
    expect(s).toContain("battery 87%");
    expect(s).toContain("pid 4321");
  });
  it("does not touch timestamps and versions", () => {
    expect(maskText("11-03 21:02:11.123 v5.0.1")).toBe("11-03 21:02:11.123 v5.0.1");
  });
});
