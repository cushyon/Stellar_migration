"use client";

import { memo, useMemo, useState } from "react";
import dayjs from "dayjs";
import {
  ResponsiveContainer,
  AreaChart,
  CartesianGrid,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  ReferenceLine,
  ReferenceDot,
  type TooltipProps,
} from "recharts";
import {
  gradientStops,
  niceScale,
  currentValueLabel,
  LINE_COLOR,
  AREA_COLOR,
  SURFACE_COLOR,
} from "@/lib/graph";
import {
  chartValues,
  liveTvlPoint,
  priceDays,
  thinSeries,
  withLivePoint,
  type ChartPeriod,
  type ChartType,
} from "@/lib/chartSeries";
import { useIndexerReachable, useVaultHistory, usePriceHistory } from "@/hooks/useVaultData";
import { chartText, readText } from "@/content/customerText";

const GRID_STROKE = "hsl(0, 0%, 35%)";
const AXIS_STROKE = "hsl(0, 0%, 45%)";

type GraphType = ChartType;
type Period = ChartPeriod;

const TYPES: { k: GraphType; label: string; info: string }[] = [
  { k: "tvl", ...chartText.tvl },
  {
    k: "sharePrice",
    ...chartText.sharePrice,
  },
  { k: "roi", ...chartText.roi },
  {
    k: "usdRoi",
    ...chartText.usdRoi,
  },
];
const PERIODS: Period[] = ["7d", "30d", "90d", "all"];

const AREA_ID = "cushion-vault-area";

const isRoi = (t: GraphType) => t === "roi" || t === "usdRoi";

function millify(v: number, decimals = 0): string {
  const a = Math.abs(v);
  if (a >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (a >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return v.toFixed(decimals);
}

function fmtValue(type: GraphType, v: number, decimals = 0): string {
  // strip trailing .00 so round ticks read "15%" but the tooltip keeps "9.44%"
  if (isRoi(type)) return `${parseFloat(v.toFixed(2))}%`;
  if (type === "sharePrice") return v.toFixed(4);
  return millify(v, decimals);
}

// Decimals that tell two neighbouring ticks apart: a NAV that moves between
// 100.1 and 100.6 XLM must not read "100, 100, 100" down the axis.
function tickDecimals(ticks: number[]): number {
  if (ticks.length < 2) return 0;
  const step = Math.abs(ticks[1] - ticks[0]);
  if (!(step > 0)) return 0;
  return Math.max(0, Math.ceil(-Math.log10(step)));
}

/**
 * The history of the vault. The parent draws again at each poll, and the series can hold
 * more than 100,000 points: the chart draws only when its own data changes, and it draws
 * some hundred points.
 */
export const StellarVaultChart = memo(function StellarVaultChart({
  contractId,
  symbol,
  decimals,
  liveAssets,
  liveReadAt,
}: {
  contractId: string;
  symbol: string;
  decimals: number;
  /** `total_assets` of the vault from the last reading of the chain. Null with no reading. */
  liveAssets: bigint | null;
  /** The time of that reading, in milliseconds. */
  liveReadAt: number | null;
}) {
  const [type, setType] = useState<GraphType>("tvl");
  const [period, setPeriod] = useState<Period>("30d");
  const loaded = useVaultHistory(contractId, period);
  const indexerUp = useIndexerReachable();
  const firstPoint = loaded && loaded.length > 0 ? Math.floor(new Date(loaded[0].ts).getTime() / 1000) : null;
  const prices = usePriceHistory("XLM", priceDays(period, firstPoint, Math.floor(Date.now() / 1000)));

  // Null: the USD return has no XLM price at the first point of the period.
  const series = useMemo(() => chartValues(loaded ?? [], prices, type, decimals), [loaded, prices, type, decimals]);
  // The chain has a new value before the indexer: the TVL then ends at the reading of the chain.
  // TVL only: the page reads the value and the shares of the vault in two calls, and a share price
  // from two moments can be wrong by the size of a deposit.
  const shown = useMemo(() => {
    if (!series || type !== "tvl" || liveAssets == null || liveReadAt == null) return series;
    return withLivePoint(series, liveTvlPoint(liveReadAt, liveAssets, decimals));
  }, [series, type, liveAssets, liveReadAt, decimals]);
  const data = useMemo(() => (shown ? thinSeries(shown, (point) => point.value) : []), [shown]);
  const noUsdBase = series == null && (loaded?.length ?? 0) > 0;


  const values = data.map((d) => d.value);
  const minY = values.length ? Math.min(...values) : 0;
  const maxY = values.length ? Math.max(...values) : 0;
  const last = data.length ? data[data.length - 1] : null;

  // Round domain + round ticks (Heckbert nice-numbers). ROI charts centre 0
  // (symmetric); others pad a band.
  const maxAbs = Math.max(Math.abs(minY), Math.abs(maxY));
  const { domain: yDomain, ticks: yTicks } = isRoi(type)
    ? niceScale(-maxAbs, maxAbs)
    : niceScale(minY, maxY);
  const yDecimals = tickDecimals(yTicks);

  // Adapt the x-axis to the actual span: a fresh vault covers hours/days, the
  // longer views cover weeks - never repeat the same DD/MM across ticks.
  const spanDays =
    data.length > 1 ? (data[data.length - 1].ts - data[0].ts) / 86_400 : 0;
  const xPattern = spanDays <= 2 ? "HH:mm" : spanDays <= 10 ? "DD/MM HH:mm" : "DD/MM";
  const xFmt = (t: number) => dayjs.unix(t).format(xPattern);
  const tipFmt = (t: number) =>
    dayjs.unix(t).format(spanDays <= 10 ? "D MMM HH:mm" : "D MMM YYYY");

  const info = TYPES.find((t) => t.k === type)?.info ?? "";

  const btn = (active: boolean) =>
    `shrink-0 whitespace-nowrap px-2 py-1 rounded-full text-xs transition-colors sm:px-3 sm:text-sm ${
      active ? "bg-[#475569] text-gray-100" : "text-gray-400"
    }`;

  return (
    <div className="rounded-[20px] bg-neutral-900 p-5">
      {/* type + period selectors */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 max-w-full items-center gap-2">
          {/* On a narrow screen the pills scroll sideways, with no scrollbar. A label never wraps. */}
          <div className="min-w-0 overflow-x-auto rounded-full [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <div className="flex w-max items-center gap-1 p-1 rounded-full bg-[#2a3142]">
              {TYPES.map((t) => (
                <button key={t.k} onClick={() => setType(t.k)} className={btn(type === t.k)}>
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          {/* hover for the metric's definition - styled tooltip, not the
              native `title` attr (1s delay, unstyled → feels broken) */}
          <span className="relative group flex shrink-0 items-center justify-center w-5 h-5 text-xs italic border rounded-full cursor-help text-gray-400 border-neutral-600">
            {chartText.infoMark}
            <span className="absolute top-7 right-0 sm:right-auto sm:left-1/2 sm:-translate-x-1/2 z-10 hidden group-hover:block w-64 p-2 text-xs not-italic text-left rounded border border-neutral-700 bg-neutral-950 text-gray-300">
              {info}
            </span>
          </span>
        </div>
        <div className="flex items-center gap-1 p-1 rounded-full bg-[#2a3142]">
          {PERIODS.map((p) => (
            <button key={p} onClick={() => setPeriod(p)} className={`${btn(period === p)} uppercase`}>
              {chartText.periods[p]}
            </button>
          ))}
        </div>
      </div>

      <div className="w-full h-[266px] mt-4">
        {data.length === 0 ? (
          <div className="flex items-center justify-center h-full text-sm text-gray-500">
            {noUsdBase
              ? chartText.noUsdBase
              : indexerUp === false
                ? readText.notAvailable
                : loaded
                  ? chartText.noHistory
                  : readText.loading}
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <defs>
                <linearGradient id={AREA_ID} x1="0" y1="0" x2="0" y2="1">
                  {gradientStops(AREA_COLOR, 0.6, 0.2)}
                </linearGradient>
              </defs>
              {isRoi(type) && (
                <ReferenceLine y={0} stroke={AXIS_STROKE} strokeDasharray="3 3" />
              )}
              {/* solid stroke, not a gradient: a flat line's bounding box has
                  zero height and a gradient stroke would render invisible. */}
              <Area
                type="monotone"
                dataKey="value"
                strokeWidth={2}
                fill={`url(#${AREA_ID})`}
                stroke={LINE_COLOR}
                isAnimationActive={false}
              />
              {/* live marker: right after a tx the new level is sub-pixel wide
                  on a multi-day axis, so pin the latest value on its point. */}
              {last && (
                <ReferenceDot
                  x={last.ts}
                  y={last.value}
                  r={4}
                  fill={LINE_COLOR}
                  stroke={SURFACE_COLOR}
                  strokeWidth={2}
                  isFront
                  label={currentValueLabel(
                    `${fmtValue(type, last.value, 2)}${type === "tvl" ? ` ${symbol}` : ""}`
                  )}
                />
              )}
              <XAxis
                dataKey="ts"
                tickMargin={8}
                minTickGap={60}
                tickLine={false}
                stroke={AXIS_STROKE}
                tickFormatter={xFmt}
              />
              <YAxis
                dataKey="value"
                tickMargin={8}
                width={64}
                tickLine={false}
                stroke={AXIS_STROKE}
                domain={yDomain}
                ticks={yTicks}
                interval={0}
                tickFormatter={(t: number) => fmtValue(type, t, yDecimals)}
              />
              <Tooltip
                cursor={{ strokeDasharray: "4", stroke: AXIS_STROKE }}
                content={(p: TooltipProps<number, string>) => {
                  if (!p.active || !p.payload?.length) return null;
                  const v = p.payload[0].value ?? 0;
                  const date = tipFmt(p.label as number);
                  return (
                    <div className="flex flex-col gap-1 p-2 rounded border border-neutral-700 bg-neutral-950">
                      <span className="text-xs text-gray-400">{date}</span>
                      <span className="text-sm font-semibold" style={{ color: LINE_COLOR }}>
                        {fmtValue(type, v, 2)}
                        {type === "tvl" ? ` ${symbol}` : ""}
                      </span>
                    </div>
                  );
                }}
              />
            </AreaChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  );
});
