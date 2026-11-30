import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Контраст WCAG 2.1 по токенам обеих тем: текст ≥ 4.5:1, границы элементов и фокус ≥ 3:1 (1.4.3, 1.4.11). */
const css = readFileSync(new URL("../src/tokens.css", import.meta.url), "utf8");

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1]!, m[2]!]));
}

const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
export const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

const themes = { dark: block(':root, :root[data-theme="dark"], .force-dark'), light: block(':root[data-theme="light"]') };
const TEXT = ["text", "muted", "link", "ok", "warn", "error", "info"];
const BACKS = ["bg", "surface", "surface-2", "surface-hover"];

describe.each(Object.entries(themes))("%s theme", (_name, t) => {
  it("has all tokens", () => {
    for (const k of [...TEXT, ...BACKS, "primary", "on-primary", "line-strong", "focus", "accent"]) expect(t[k], k).toMatch(/^#/);
  });
  it.each(TEXT.flatMap((f) => BACKS.map((b) => [f, b])))("text %s on %s ≥ 4.5:1", (f, b) => {
    expect(contrast(t[f]!, t[b]!)).toBeGreaterThanOrEqual(4.5);
  });
  it("white on primary buttons ≥ 4.5:1; accent text ≥ 4.5:1", () => {
    expect(contrast(t["on-primary"]!, t.primary!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t["on-primary"]!, t["primary-hover"]!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t.accent!, t.bg!)).toBeGreaterThanOrEqual(4.5);
  });
  it.each(BACKS.map((b) => [b]))("input borders and focus ring on %s ≥ 3:1", (b) => {
    expect(contrast(t["line-strong"]!, t[b]!)).toBeGreaterThanOrEqual(3);
    expect(contrast(t.focus!, t[b]!)).toBeGreaterThanOrEqual(3);
  });
});

it("light block and the system-light media block are identical", () => {
  const media = css.slice(css.indexOf("@media (prefers-color-scheme: light)"));
  const m = Object.fromEntries([...media.matchAll(/--([\w-]+):\s*(#[0-9A-Fa-f]{6})/g)].map((x) => [x[1]!, x[2]!]));
  expect(m).toEqual(themes.light);
});
