import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { en } from "../src/i18n/en";
import { ru } from "../src/i18n/ru";

/**
 * Гигиена интерфейса: все видимые тексты — в словарях (src/i18n), все цвета — в tokens.css.
 * Комментарии на русском разрешены: проверяются только строковые литералы, шаблоны и текст JSX.
 */
const SRC = join(__dirname, "../src");
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : [p];
});
const CYR = /[А-Яа-яЁё]/;

describe("no hard-coded interface text outside i18n", () => {
  const code = files(SRC).filter((f) => /\.(ts|tsx)$/.test(f) && !relative(SRC, f).startsWith("i18n"));
  for (const f of code) {
    it(relative(SRC, f), () => {
      const sf = ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const bad: string[] = [];
      const visit = (n: ts.Node) => {
        if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n)) && CYR.test(n.text)) {
          bad.push(`${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${n.text.trim().slice(0, 60)}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      expect(bad).toEqual([]);
    });
  }
});

describe("no colours outside tokens.css", () => {
  const styled = files(SRC).filter((f) => /\.(css|ts|tsx)$/.test(f) && !f.endsWith("tokens.css"));
  for (const f of styled) {
    it(relative(SRC, f), () => {
      const text = readFileSync(f, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      // Литеральные цвета: #abc/#aabbcc и rgb()/hsl() с числами. Канва сферы собирает rgba() из значений токенов — это разрешено.
      const hits = [...text.matchAll(/(?<![\w&/])#[0-9a-fA-F]{3,8}\b(?![\w-])|rgba?\(\s*[\d.]|hsla?\(\s*[\d.]/g)].map((m) => m[0]);
      expect(hits).toEqual([]);
    });
  }
});

describe("dictionaries", () => {
  const leaves = (o: unknown, p: string[] = []): [string, unknown][] => (o && typeof o === "object" && !Array.isArray(o)
    ? Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => leaves(v, [...p, k]))
    : [[p.join("/"), o]]);
  it("EN has exactly the keys of RU", () => {
    expect(leaves(en).map(([k]) => k).sort()).toEqual(leaves(ru).map(([k]) => k).sort());
  });
  it("EN has no Cyrillic except the language switcher", () => {
    const strings = leaves(en).flatMap(([, v]) => (Array.isArray(v) ? v : [v])).filter((v): v is string => typeof v === "string");
    expect(strings.filter((s) => CYR.test(s) && s !== en.palette.cmdLang)).toEqual([]);
  });
  it("plural forms in RU", () => {
    expect(ru.map.phones(1)).toBe("1 телефон");
    expect(ru.map.phones(3)).toBe("3 телефона");
    expect(ru.map.phones(11)).toBe("11 телефонов");
    expect(ru.time.minutesAgo(21)).toBe("21 минуту назад");
    expect(en.map.phones(1)).toBe("1 phone");
    expect(en.map.phones(2)).toBe("2 phones");
  });
});
