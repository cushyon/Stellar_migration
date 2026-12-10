/**
 * At most `maxPoints` points of a series, for a chart that is some hundred pixels wide.
 * The series is cut into equal parts, in order. Each part keeps its lowest and its highest
 * point, so a short spike stays on the chart. The first and the last point always stay.
 */
export function thinSeries<T>(points: T[], valueOf: (point: T) => number, maxPoints = 600): T[] {
  if (points.length <= maxPoints || maxPoints < 4) return points;
  const parts = Math.floor((maxPoints - 2) / 2);
  const inner = points.length - 2;
  const kept: T[] = [points[0]];
  for (let part = 0; part < parts; part++) {
    const from = 1 + Math.floor((part * inner) / parts);
    const to = 1 + Math.floor(((part + 1) * inner) / parts);
    if (to <= from) continue;
    let low = from;
    let high = from;
    for (let i = from + 1; i < to; i++) {
      if (valueOf(points[i]) < valueOf(points[low])) low = i;
      if (valueOf(points[i]) > valueOf(points[high])) high = i;
    }
    if (low === high) kept.push(points[low]);
    else if (low < high) kept.push(points[low], points[high]);
    else kept.push(points[high], points[low]);
  }
  kept.push(points[points.length - 1]);
  return kept;
}

/** True when a new answer holds the same series: the same length and the same last point. */
export function sameSeries<T extends { ts: string | number }>(a: T[], b: T[]): boolean {
  return a.length === b.length && (a.length === 0 || a[a.length - 1].ts === b[b.length - 1].ts);
}

/* ── Values of the vault chart ── */

export type ChartType = "tvl" | "sharePrice" | "roi" | "usdRoi";
export type ChartPeriod = "7d" | "30d" | "90d" | "all";

export interface HistoryPoint {
  ts: string;
  nav: string;
  sharePrice: number;
}

export interface PriceAt {
  ts: number;
  price: number;
}

// The price route of the indexer gives at most 365 days.
export const PRICE_DAYS_MAX = 365;
const DAY_SECONDS = 86_400;

/**
 * The days of XLM prices that the chart asks for. One day more than the period, so that a
 * price exists at or before the first point. For "all", the days since the first point of the
 * vault; before the history answers, 31.
 */
export function priceDays(period: ChartPeriod, firstPointSec: number | null, nowSec: number): number {
  const days =
    period === "7d"
      ? 7
      : period === "30d"
        ? 30
        : period === "90d"
          ? 90
          : firstPointSec == null
            ? 30
            : Math.ceil(Math.max(0, nowSec - firstPointSec) / DAY_SECONDS);
  return Math.min(days + 1, PRICE_DAYS_MAX);
}

/** The last price at or before a time. Null when every price is later. The prices are in time order. */
export function priceAtOrBefore(prices: PriceAt[], tsSec: number): number | null {
  let found: number | null = null;
  for (const point of prices) {
    if (point.ts > tsSec) break;
    found = point.price;
  }
  return found;
}

const seconds = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const tvlValue = (nav: bigint, decimals: number) => Number(nav) / 10 ** decimals;

/**
 * The values of the chart. The base of the share price and of both returns is the first point
 * of the selected period. The USD return needs the XLM price at that first point: with no price
 * at or before it, the answer is null, and the chart says that the value is not available.
 */
export function chartValues(
  history: HistoryPoint[],
  prices: PriceAt[],
  type: ChartType,
  decimals: number
): { ts: number; value: number }[] | null {
  const first = history.find((h) => h.sharePrice > 0);
  const firstSharePrice = first?.sharePrice ?? 0;
  let firstUsd = 0;
  if (type === "usdRoi" && first) {
    const price = priceAtOrBefore(prices, seconds(first.ts));
    if (price == null || !(price > 0)) return null;
    firstUsd = first.sharePrice * price;
  }

  // The prices and the points are in time order, so one walk values every point in USD.
  let priceIndex = -1;
  const priceAt = (tsSec: number): number => {
    while (priceIndex + 1 < prices.length && prices[priceIndex + 1].ts <= tsSec) priceIndex++;
    return priceIndex >= 0 ? prices[priceIndex].price : 0;
  };

  return history.map((h) => {
    const ts = seconds(h.ts);
    let value: number;
    if (type === "tvl") {
      value = tvlValue(BigInt(h.nav), decimals);
    } else if (type === "sharePrice") {
      // raw NAV/supply is ~10^-decimals_offset; index to 1.0000 at the first point of the period.
      value = firstSharePrice > 0 ? h.sharePrice / firstSharePrice : 1;
    } else if (type === "roi") {
      value = firstSharePrice > 0 ? (h.sharePrice / firstSharePrice - 1) * 100 : 0;
    } else {
      // usdRoi: return on the USD value of a share (vault result and XLM/USD move together).
      const usd = h.sharePrice * priceAt(ts);
      value = firstUsd > 0 && usd > 0 ? (usd / firstUsd - 1) * 100 : 0;
    }
    return { ts, value };
  });
}

/* ── Live point of the TVL series ── */

export interface ChartPoint {
  ts: number;
  value: number;
}

/** A reading of `total_assets` on the chain as a point of the TVL series. */
export function liveTvlPoint(readAtMs: number, totalAssets: bigint, decimals: number): ChartPoint {
  return { ts: Math.floor(readAtMs / 1000), value: tvlValue(totalAssets, decimals) };
}

/**
 * The series with the reading of the chain as its last point. After a transaction the chain has
 * the new value at once, and the indexer has it some seconds later. The reading is added only
 * when it is later than the last point and holds another value. An empty series stays empty.
 */
export function withLivePoint(series: ChartPoint[], live: ChartPoint): ChartPoint[] {
  if (series.length === 0) return series;
  const last = series[series.length - 1];
  if (live.ts <= last.ts || live.value === last.value) return series;
  return [...series, live];
}
