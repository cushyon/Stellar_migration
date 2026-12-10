import { describe, expect, it } from "vitest";
import {
  chartValues,
  liveTvlPoint,
  PRICE_DAYS_MAX,
  priceAtOrBefore,
  priceDays,
  sameSeries,
  thinSeries,
  withLivePoint,
} from "./chartSeries";

const value = (p: { ts: number; value: number }) => p.value;
const series = (n: number, at: (i: number) => number) => Array.from({ length: n }, (_, i) => ({ ts: i, value: at(i) }));

describe("thinSeries", () => {
  it("returns a short series as it is", () => {
    const points = series(600, (i) => i);
    expect(thinSeries(points, value, 600)).toBe(points);
  });

  it("keeps at most the limit, in time order, with the first and the last point", () => {
    const points = series(122_257, (i) => Math.sin(i / 500) * 10);
    const thin = thinSeries(points, value, 600);
    expect(thin.length).toBeLessThanOrEqual(600);
    expect(thin.length).toBeGreaterThan(500);
    expect(thin[0]).toBe(points[0]);
    expect(thin[thin.length - 1]).toBe(points[points.length - 1]);
    for (let i = 1; i < thin.length; i++) expect(thin[i].ts).toBeGreaterThan(thin[i - 1].ts);
  });

  it("keeps a spike of one point, up or down", () => {
    const points = series(50_000, (i) => (i === 31_337 ? 999 : i === 12_345 ? -999 : 100));
    const thin = thinSeries(points, value, 600);
    expect(thin.some((p) => p.value === 999)).toBe(true);
    expect(thin.some((p) => p.value === -999)).toBe(true);
  });

  it("keeps the highest and the lowest value of the full series", () => {
    const points = series(20_000, (i) => ((i * 7919) % 1000) / 10);
    const thin = thinSeries(points, value, 400);
    const all = points.map(value);
    const kept = thin.map(value);
    expect(Math.max(...kept)).toBe(Math.max(...all));
    expect(Math.min(...kept)).toBe(Math.min(...all));
  });
});

describe("sameSeries", () => {
  it("is true for the same length and the same last point", () => {
    expect(sameSeries([{ ts: "a" }, { ts: "b" }], [{ ts: "a" }, { ts: "b" }])).toBe(true);
    expect(sameSeries([], [])).toBe(true);
  });

  it("is false when a point arrives or the window moves", () => {
    expect(sameSeries([{ ts: 1 }], [{ ts: 1 }, { ts: 2 }])).toBe(false);
    expect(sameSeries([{ ts: 1 }, { ts: 2 }], [{ ts: 2 }, { ts: 3 }])).toBe(false);
  });
});

describe("chart values", () => {
  const point = (day: number, sharePrice: number, nav = "10000000") => ({
    ts: new Date(Date.UTC(2026, 11, day)).toISOString(),
    nav,
    sharePrice,
  });
  const sec = (day: number) => Date.UTC(2026, 11, day) / 1000;

  it("takes the first point of the selected period as the base of the share price and of the return", () => {
    const history = [point(2, 0.002), point(3, 0.0021), point(4, 0.0019)];
    expect(chartValues(history, [], "sharePrice", 7)?.map((p) => Math.round(p.value * 100) / 100)).toEqual([1, 1.05, 0.95]);
    expect(chartValues(history, [], "roi", 7)?.map((p) => Math.round(p.value * 100) / 100)).toEqual([0, 5, -5]);
    expect(chartValues(history, [], "tvl", 7)?.map((p) => p.value)).toEqual([1, 1, 1]);
  });

  it("values the USD return with the price at or before each point", () => {
    const history = [point(2, 0.002), point(3, 0.002)];
    const prices = [
      { ts: sec(1), price: 0.2 },
      { ts: sec(3), price: 0.25 },
      { ts: sec(5), price: 0.3 },
    ];
    expect(chartValues(history, prices, "usdRoi", 7)?.map((p) => Math.round(p.value))).toEqual([0, 25]);
  });

  it("has no USD return when no price exists at or before the first point", () => {
    const history = [point(2, 0.002), point(3, 0.002)];
    expect(chartValues(history, [{ ts: sec(3), price: 0.25 }], "usdRoi", 7)).toBeNull();
    expect(priceAtOrBefore([{ ts: sec(3), price: 0.25 }], sec(2))).toBeNull();
    expect(priceAtOrBefore([{ ts: sec(1), price: 0.2 }, { ts: sec(3), price: 0.25 }], sec(3))).toBe(0.25);
  });

  it("asks for one day of prices more than the period, and for 'all' the days since the first point", () => {
    const now = sec(30);
    expect(priceDays("7d", null, now)).toBe(8);
    expect(priceDays("90d", null, now)).toBe(91);
    expect(priceDays("all", sec(10), now)).toBe(21);
    expect(priceDays("all", null, now)).toBe(31);
    // The price route gives 365 days at most.
    expect(priceDays("all", now - 800 * 86_400, now)).toBe(PRICE_DAYS_MAX);
  });
});

describe("live point of the TVL series", () => {
  // Mainnet figures of 2026-12-10: the history ends at 15 XLM, then a holder withdraws.
  const ms = (iso: string) => new Date(iso).getTime();
  const sec = (iso: string) => Math.floor(ms(iso) / 1000);
  const history = [
    { ts: "2026-12-10T18:21:01.475Z", nav: "130000000", sharePrice: 0.001004004837400186 },
    { ts: "2026-12-10T18:39:31.079Z", nav: "150000000", sharePrice: 0.001004406321896265 },
  ];
  const series = chartValues(history, [], "tvl", 7) ?? [];
  const afterWithdrawal = liveTvlPoint(ms("2026-12-10T18:40:51.300Z"), BigInt(120088144), 7);

  it("values a reading as the chart values a point of the history", () => {
    expect(afterWithdrawal).toEqual({ ts: sec("2026-12-10T18:40:51.000Z"), value: 12.0088144 });
    const fromIndexer = { ts: "2026-12-10T18:41:03.242Z", nav: "120088144", sharePrice: 0.001004406324929192 };
    expect(chartValues([fromIndexer], [], "tvl", 7)?.[0].value).toBe(afterWithdrawal.value);
  });

  it("adds a later reading with another value as the last point", () => {
    const merged = withLivePoint(series, afterWithdrawal);
    expect(merged.map((p) => p.value)).toEqual([13, 15, 12.0088144]);
    expect(merged[2]).toBe(afterWithdrawal);
    // The series itself does not change.
    expect(series).toHaveLength(2);
  });

  it("keeps the series when the reading is not later than its last point", () => {
    const sameSecond = liveTvlPoint(ms("2026-12-10T18:39:31.900Z"), BigInt(120088144), 7);
    expect(withLivePoint(series, sameSecond)).toBe(series);
    // The indexer has the new value: its point is later than the reading.
    const caughtUp = [...series, { ts: sec("2026-12-10T18:41:03.242Z"), value: 12.0088144 }];
    expect(withLivePoint(caughtUp, afterWithdrawal)).toBe(caughtUp);
  });

  it("keeps the series when the reading holds the same value", () => {
    const same = liveTvlPoint(ms("2026-12-10T18:40:51.300Z"), BigInt(150000000), 7);
    expect(withLivePoint(series, same)).toBe(series);
  });

  it("keeps an empty series empty", () => {
    const empty: { ts: number; value: number }[] = [];
    expect(withLivePoint(empty, afterWithdrawal)).toBe(empty);
  });
});
