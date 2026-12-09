import { describe, expect, it } from "vitest";
import {
  formatAmount,
  formatPct,
  formatQty,
  formatRatioPct,
  formatUnits,
  fromBaseUnits,
  shortAddress,
  unitsToText,
} from "./format";

describe("fromBaseUnits", () => {
  it("divides the base units by ten to the power of the decimals", () => {
    expect(fromBaseUnits("123400000", 7)).toBe(12.34);
    expect(fromBaseUnits(BigInt(10_000_000), 7)).toBe(1);
    expect(fromBaseUnits("0", 7)).toBe(0);
  });
});

describe("formatAmount", () => {
  it("shows two decimals for an amount below one thousand", () => {
    expect(formatAmount("123400000", 7)).toBe("12.34");
    expect(formatAmount("0", 7)).toBe("0.00");
  });

  it("uses the number of decimals that the caller gives", () => {
    expect(formatAmount("123456789", 7, 4)).toBe("12.3457");
  });

  it("shows thousands with the letter K", () => {
    expect(formatAmount("12340000000", 7)).toBe("1.23K");
  });

  it("shows millions with the letter M", () => {
    expect(formatAmount("12340000000000", 7)).toBe("1.23M");
  });
});

describe("formatQty", () => {
  it("adds the thousands separator and two decimals", () => {
    expect(formatQty(10000)).toBe("10,000.00");
    expect(formatQty(0)).toBe("0.00");
  });

  it("uses the number of decimals that the caller gives", () => {
    expect(formatQty(1234.5, 1)).toBe("1,234.5");
  });
});

describe("formatPct", () => {
  it("shows a sign and two decimals", () => {
    expect(formatPct(0.0514)).toBe("+5.14%");
    expect(formatPct(-0.021)).toBe("-2.10%");
    expect(formatPct(0)).toBe("+0.00%");
  });

  it("shows a hyphen when there is no value", () => {
    expect(formatPct(null)).toBe("-");
    expect(formatPct(undefined)).toBe("-");
  });
});

describe("shortAddress", () => {
  it("keeps the first four and the last four characters", () => {
    expect(shortAddress("GC3ODFHC32QZKAR3FQWSKZHH5QWN5ZDDYS5KLCH5FNDDRXRAVMMH2OX5")).toBe("GC3O...2OX5");
    expect(shortAddress("GABC")).toBe("GABC");
  });
});

describe("unitsToText", () => {
  it("gives the exact decimal text, with no rounding", () => {
    expect(unitsToText(BigInt("998123723"), 10)).toBe("0.0998123723");
    expect(unitsToText(BigInt("99993187689"), 7)).toBe("9999.3187689");
    expect(unitsToText(BigInt("170141183460469231731687303715884105727"), 7)).toBe(
      "17014118346046923173168730371588.4105727"
    );
  });

  it("removes the zeros at the end and the point of a whole number", () => {
    expect(unitsToText(BigInt(12_500_000), 7)).toBe("1.25");
    expect(unitsToText(BigInt(10_000_000), 7)).toBe("1");
    expect(unitsToText(BigInt(0), 7)).toBe("0");
    expect(unitsToText(BigInt(1), 7)).toBe("0.0000001");
  });

  it("keeps the sign of a negative amount", () => {
    expect(unitsToText(BigInt(-12_500_000), 7)).toBe("-1.25");
    expect(unitsToText(BigInt(-1), 7)).toBe("-0.0000001");
  });

  it("accepts an amount with no decimals", () => {
    expect(unitsToText(BigInt(1200), 0)).toBe("1200");
  });
});

describe("formatUnits", () => {
  it("adds thousands separators and shows two decimals or more", () => {
    expect(formatUnits(BigInt("99993187689"), 7)).toBe("9,999.3187689");
    expect(formatUnits(BigInt(10_000_000), 7)).toBe("1.00");
    expect(formatUnits(BigInt(12_000_000), 7)).toBe("1.20");
    expect(formatUnits(BigInt("12345678900000000"), 7)).toBe("1,234,567,890.00");
    expect(formatUnits(BigInt(0), 7)).toBe("0.00");
  });

  it("never rounds a small amount to zero", () => {
    expect(formatUnits(BigInt(1), 7)).toBe("0.0000001");
    expect(formatUnits(BigInt("998123723"), 10)).toBe("0.0998123723");
  });

  it("keeps the sign of a negative amount", () => {
    expect(formatUnits(BigInt(-15_000_000_000), 7)).toBe("-1,500.00");
  });
});

describe("formatRatioPct", () => {
  it("rounds to one decimal, so a floor one unit under 60% shows 60", () => {
    // Testnet vault v3 epoch, read on 2026-12-09: floor and initial share value.
    expect(formatRatioPct(BigInt("7803019354"), BigInt("13005032258"))).toBe("60");
    expect(formatRatioPct(BigInt(605), BigInt(1000))).toBe("60.5");
    expect(formatRatioPct(BigInt(6049), BigInt(10_000))).toBe("60.5");
    expect(formatRatioPct(BigInt(6044), BigInt(10_000))).toBe("60.4");
    expect(formatRatioPct(BigInt(79), BigInt(100))).toBe("79");
  });
});
