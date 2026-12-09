import { describe, expect, it } from "vitest";
import { parseAmount } from "./amountParse";

describe("parseAmount", () => {
  it("gives exact base units with no float math", () => {
    expect(parseAmount("25", 7)).toEqual({ ok: true, value: BigInt(250000000) });
    expect(parseAmount("25.5", 7)).toEqual({ ok: true, value: BigInt(255000000) });
    expect(parseAmount(".5", 7)).toEqual({ ok: true, value: BigInt(5000000) });
    expect(parseAmount("25.", 7)).toEqual({ ok: true, value: BigInt(250000000) });
    expect(parseAmount(" 0.0000001 ", 7)).toEqual({ ok: true, value: BigInt(1) });
    // 0.1 + 0.2 in floats is 0.30000000000000004: the string math stays exact.
    expect(parseAmount("0.3", 7)).toEqual({ ok: true, value: BigInt(3000000) });
    expect(parseAmount("92233720368.5477580", 7)).toEqual({
      ok: true,
      value: BigInt("922337203685477580"),
    });
  });

  it("refuses extra decimals and does not cut them", () => {
    expect(parseAmount("1.00000001", 7)).toEqual({ ok: false, problem: "tooManyDecimals" });
    expect(parseAmount("1.00000000", 7)).toEqual({ ok: false, problem: "tooManyDecimals" });
  });

  it("refuses a text that is not a plain decimal number", () => {
    for (const text of ["abc", ".", "1,5", "1.2.3", "-1", "+1", "1e3", "0x10", "1 000", "Infinity"]) {
      expect(parseAmount(text, 7), text).toEqual({ ok: false, problem: "notNumber" });
    }
  });

  it("refuses zero, and gives no problem for an empty field", () => {
    expect(parseAmount("0", 7)).toEqual({ ok: false, problem: "zero" });
    expect(parseAmount("0.0000000", 7)).toEqual({ ok: false, problem: "zero" });
    expect(parseAmount("", 7)).toEqual({ ok: false, problem: null });
    expect(parseAmount("   ", 7)).toEqual({ ok: false, problem: null });
  });
});
