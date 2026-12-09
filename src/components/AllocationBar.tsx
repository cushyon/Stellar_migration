"use client";

import Image from "next/image";
import type { ReactNode } from "react";
import type { VaultStats } from "@/services/indexer";
import { formatAmount, formatRatioPct, unitsToText } from "@/lib/format";
import { allocationText, readText } from "@/content/customerText";
import type { EpochRead, Read } from "@/services/vaultReads";

const ZERO = BigInt(0);

// The floor zone has a hatch, so that it reads as ground and not as a second asset.
const FLOOR_HATCH = "repeating-linear-gradient(135deg, rgba(148,163,184,0.5) 0 2px, transparent 2px 6px)";

type FloorMeter =
  | { kind: "note"; text: string }
  | {
      kind: "meter";
      /** Positions on the bar, in % of its width. */
      floorAt: number;
      valueAt: number | null;
      floorPct: string;
      cushionPct: string | null;
      valuePct: string | null;
    };

const tenths = (pct: string) => Math.round(Number(pct) * 10);

/** The floor and the share value from the chain. Each figure shows only when its read answered. */
function floorMeter(epoch: Read<EpochRead> | undefined, shareValueSafe: Read<bigint> | undefined): FloorMeter {
  if (!epoch) return { kind: "note", text: readText.loading };
  if (!epoch.ok) return { kind: "note", text: readText.notAvailable };
  const { active, floor, initial } = epoch.value;
  if (!active) return { kind: "note", text: allocationText.floorNotActive };
  if (initial <= ZERO) return { kind: "note", text: readText.notAvailable };

  const floorPct = formatRatioPct(floor, initial);
  if (!shareValueSafe?.ok) {
    const end = Math.max(100, Number(floorPct));
    return {
      kind: "meter",
      floorAt: (Number(floorPct) / end) * 100,
      valueAt: null,
      floorPct,
      cushionPct: null,
      valuePct: null,
    };
  }
  const valuePct = formatRatioPct(shareValueSafe.value, initial);
  // The bar ends at the start value, or at the share value when the share value is higher.
  const end = Math.max(100, Number(valuePct), Number(floorPct));
  // From the two rounded figures, so that floor + cushion is exactly the share value on the screen.
  const cushionTenths = Math.max(tenths(valuePct) - tenths(floorPct), 0);
  return {
    kind: "meter",
    floorAt: (Number(floorPct) / end) * 100,
    valueAt: (Number(valuePct) / end) * 100,
    floorPct,
    cushionPct: unitsToText(BigInt(cushionTenths), 1),
    valuePct,
  };
}

function LegendItem({ swatch, label, children }: { swatch: ReactNode; label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="flex items-center gap-2 text-gray-400">
        {swatch}
        {label}
      </span>
      <span className="flex flex-wrap items-baseline gap-x-2 tabular-nums">{children}</span>
    </div>
  );
}

/**
 * How the vault is invested right now, from the indexer copy of the vault balances, and where
 * the share value stands against the floor, from the chain.
 */
export function AllocationBar({
  stats,
  stopped,
  symbol,
  icon,
  safeSymbol,
  safeIcon,
  decimals,
  epoch,
  shareValueSafe,
}: {
  stats: VaultStats | null;
  /** Read onchain: a recorded or a live stop. */
  stopped: boolean;
  symbol: string;
  icon: string;
  safeSymbol: string;
  safeIcon: string;
  decimals: number;
  epoch: Read<EpochRead> | undefined;
  shareValueSafe: Read<bigint> | undefined;
}) {
  const meter = floorMeter(epoch, shareValueSafe);

  return (
    <div className="rounded-[20px] bg-neutral-900 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-lg font-semibold">{allocationText.title}</h3>
        <span className="text-xs text-gray-500">{allocationText.source}</span>
      </div>

      {stopped && <p className="mt-1 text-xs text-red-400">{allocationText.stopped(symbol)}</p>}

      {stats ? (
        <Holdings
          stats={stats}
          stopped={stopped}
          symbol={symbol}
          icon={icon}
          safeSymbol={safeSymbol}
          safeIcon={safeIcon}
          decimals={decimals}
        />
      ) : (
        <p className="mt-2 text-sm text-gray-400">{readText.notAvailable}</p>
      )}

      <div className="mt-5 border-t border-[#2a3142] pt-5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h3 className="text-lg font-semibold">{allocationText.floorTitle}</h3>
          {meter.kind === "meter" && <span className="text-xs text-gray-500">{allocationText.floorUnit}</span>}
        </div>

        {meter.kind === "note" ? (
          <p className="mt-2 text-sm text-gray-400">{meter.text}</p>
        ) : (
          <>
            {/* The floor, then the cushion over it. Together they are the share value. */}
            <div className="relative mt-4 h-3 w-full rounded-full bg-neutral-800">
              <div
                className="absolute inset-y-0 left-0 rounded-l-full bg-slate-500/25"
                style={{ width: `${meter.floorAt}%`, backgroundImage: FLOOR_HATCH }}
              />
              {meter.valueAt != null && meter.valueAt > meter.floorAt && (
                <div
                  className="absolute inset-y-0 rounded-r-full bg-[linear-gradient(90deg,#123FFC_0%,#7CBBFF_100%)]"
                  style={{ left: `${meter.floorAt}%`, width: `${meter.valueAt - meter.floorAt}%` }}
                />
              )}
              <div
                className="absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-gray-100"
                style={{ left: `${meter.floorAt}%` }}
              />
              {meter.valueAt != null && (
                <div
                  className={`absolute top-1/2 h-[18px] w-[18px] -translate-x-1/2 -translate-y-1/2 rounded-full border-[3px] border-neutral-900 ${
                    stopped ? "bg-red-500" : "bg-white"
                  }`}
                  style={{ left: `${meter.valueAt}%` }}
                />
              )}
            </div>

            <div className="mt-3 grid grid-cols-2 gap-4 text-sm sm:grid-cols-3">
              <LegendItem
                swatch={
                  <span className="h-3 w-3 rounded-[3px] bg-slate-500/40" style={{ backgroundImage: FLOOR_HATCH }} />
                }
                label={allocationText.floorLegend}
              >
                <span className="font-semibold text-white">{meter.floorPct}%</span>
              </LegendItem>
              <LegendItem
                swatch={<span className="h-3 w-3 rounded-[3px] bg-[linear-gradient(90deg,#123FFC_0%,#7CBBFF_100%)]" />}
                label={allocationText.cushionLegend}
              >
                <span className="font-semibold text-white">
                  {meter.cushionPct != null ? `${meter.cushionPct}%` : readText.notAvailable}
                </span>
              </LegendItem>
              <LegendItem
                swatch={<span className={`h-3 w-3 rounded-full ${stopped ? "bg-red-500" : "bg-white"}`} />}
                label={allocationText.valueLegend}
              >
                <span className="font-semibold text-white">
                  {meter.valuePct != null ? `${meter.valuePct}%` : readText.notAvailable}
                </span>
              </LegendItem>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Holdings({
  stats,
  stopped,
  symbol,
  icon,
  safeSymbol,
  safeIcon,
  decimals,
}: {
  stats: VaultStats;
  stopped: boolean;
  symbol: string;
  icon: string;
  safeSymbol: string;
  safeIcon: string;
  decimals: number;
}) {
  const safePct = stats.allocation.safePct * 100;
  const strategyPct = stats.allocation.strategyPct * 100;
  // Amounts are in the base asset, whatever the role of each side.
  const safeAmount = stats.allocation.safeIsBase ? stats.allocation.base : stats.allocation.risky;
  const strategyAmount = stats.allocation.safeIsBase ? stats.allocation.risky : stats.allocation.base;

  return (
    <>
      {/* Two segments that sum to the vault, in the colours of the assets: XLM
          white like the Stellar mark, USDC in its blue; red once the strategy has stopped. */}
      <div className="mt-4 flex h-3 w-full gap-0.5 overflow-hidden rounded-full bg-neutral-800">
        <div
          className={`h-full rounded-l-full ${stopped ? "bg-red-500" : "bg-slate-200"}`}
          style={{ width: `${Math.min(Math.max(strategyPct, 0), 100)}%` }}
        />
        <div
          className="h-full rounded-r-full bg-[#2775CA]"
          style={{ width: `${Math.min(Math.max(safePct, 0), 100)}%` }}
        />
      </div>

      <div className="mt-3 grid grid-cols-2 gap-4 text-sm sm:grid-cols-3">
        <LegendItem swatch={<Image src={icon} alt="" width={20} height={20} />} label={allocationText.risky(symbol)}>
          <span className="font-semibold text-white">{strategyPct.toFixed(1)}%</span>
          <span className="text-gray-400">
            {allocationText.riskyAmount(formatAmount(strategyAmount, decimals), symbol)}
          </span>
        </LegendItem>
        <LegendItem swatch={<Image src={safeIcon} alt="" width={20} height={20} />} label={allocationText.safe(safeSymbol)}>
          <span className="font-semibold text-white">{safePct.toFixed(1)}%</span>
          <span className="text-gray-400">
            {allocationText.safeValue(formatAmount(safeAmount, decimals), symbol)}
          </span>
        </LegendItem>
      </div>
    </>
  );
}
