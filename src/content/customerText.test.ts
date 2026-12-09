import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./customerText.ts", import.meta.url), "utf8");

// "not a guarantee" says what the floor is not. The subtitle of the vault is the one place that carries the product claim.
const ALLOWED = /\bnot a guarantee\b|"60% capital protection and profit lock-in"/gi;
const FLOOR_CLAIMS = /\b(guarantee[sd]?|guaranteeing|protect(s|ed|ion|ing)?|safety floor|capital[- ]protected)\b/gi;
const PLACEHOLDERS = /\b(TODO|TBD|FIXME|XXX|lorem ipsum|placeholder)\b|\[\[|\]\]|\{\{|\}\}|<owner>|\?\?\?/gi;

const linesWith = (pattern: RegExp, text: string) =>
  text
    .split("\n")
    .map((line, index) => ({ line: index + 1, text: line.trim() }))
    .filter(({ text: line }) => new RegExp(pattern.source, pattern.flags).test(line));

describe("customerText.ts", () => {
  it("makes no claim that the floor is guaranteed or protected, except in the subtitle of the vault", () => {
    expect(linesWith(FLOOR_CLAIMS, source.replace(ALLOWED, ""))).toEqual([]);
  });

  it("holds no placeholder mark", () => {
    expect(linesWith(PLACEHOLDERS, source)).toEqual([]);
  });

  it("finds a banned word or a placeholder in a sample", () => {
    expect(linesWith(FLOOR_CLAIMS, '"60% capital guarantee"')).toHaveLength(1);
    expect(linesWith(FLOOR_CLAIMS, '"XLM Capital Protected"')).toHaveLength(1);
    expect(linesWith(FLOOR_CLAIMS, '"a protection floor"')).toHaveLength(1);
    expect(linesWith(FLOOR_CLAIMS, '"60% capital protection and profit lock-in"'.replace(ALLOWED, ""))).toEqual([]);
    expect(linesWith(FLOOR_CLAIMS, '"The floor is a target, not a guarantee."'.replace(ALLOWED, ""))).toEqual([]);
    expect(linesWith(PLACEHOLDERS, '"Fees: TBD"')).toHaveLength(1);
    expect(linesWith(PLACEHOLDERS, '"Fees: {{mgmt}}"')).toHaveLength(1);
  });
});
