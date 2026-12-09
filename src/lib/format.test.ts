import { describe, expect, it } from "vitest";
import { formatAmount, formatPct, formatQty, fromBaseUnits, shortAddress } from "./format";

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
