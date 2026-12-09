"use client";

import { positionText, readText } from "@/content/customerText";
import { formatUnits } from "@/lib/format";
import { isPriceFeedFailure, type OwnerPositionRead } from "@/services/vaultReads";

const ZERO = BigInt(0);

/** The position of the connected wallet. Shares and value come from the chain. */
export function VaultPositionPanel({
  contractId,
  symbol,
  safeSymbol,
  decimals,
  shareDecimals,
  connected,
  position,
  deposited,
}: {
  contractId: string;
  symbol: string;
  safeSymbol: string;
  decimals: number;
  shareDecimals: number;
  connected: boolean;
  /** Null until the first read answers. */
  position: OwnerPositionRead | null;
  /** Net amount deposited, from the indexer. Null when the indexer gives no value. */
  deposited: bigint | null;
}) {
  if (!connected) {
    return (
      <div className="rounded border border-neutral-800 bg-neutral-900 p-4">
        <h3 className="text-lg font-semibold mb-3">{positionText.title}</h3>
        <p className="text-sm text-gray-400">{positionText.connect}</p>
      </div>
    );
  }

  const sharesText = !position
    ? readText.loading
    : position.shares.ok
      ? formatUnits(position.shares.value, shareDecimals)
      : readText.notAvailable;

  let valueText: string;
  if (!position) {
    valueText = readText.loading;
  } else if (position.value.ok) {
    valueText = `${formatUnits(position.value.value, decimals)} ${symbol}`;
  } else if (position.shares.ok && isPriceFeedFailure(position.value, contractId)) {
    valueText = positionText.valueWaitsForFeed(formatUnits(position.shares.value, shareDecimals));
  } else {
    valueText = readText.notAvailable;
  }

  const value = position?.value.ok ? position.value.value : null;
  const valueFailed = position != null && !position.value.ok;
  const pnl = value != null && deposited != null ? value - deposited : null;
  const pnlPct =
    pnl != null && deposited != null && deposited > ZERO
      ? Number((pnl * BigInt(10_000)) / deposited) / 100
      : null;
  const pnlColor = pnl != null && pnl < ZERO ? "text-red-400" : "text-green-400";
  // A figure that needs the value is not "-" when the read of the value failed.
  const noFigure = valueFailed && deposited != null ? readText.notAvailable : "-";

  return (
    <div className="rounded border border-neutral-800 bg-neutral-900 p-4">
      <h3 className="text-lg font-semibold mb-3">{positionText.title}</h3>
      <div className="grid grid-cols-2 gap-4 text-sm">
        <div className="flex flex-col gap-1" title={positionText.depositedHover}>
          <span className="text-gray-400">{positionText.deposited}</span>
          <span>{deposited != null ? `${formatUnits(deposited, decimals)} ${symbol}` : "-"}</span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-gray-400">{positionText.currentValue}</span>
          <span>{valueText}</span>
        </div>
        <div className="flex flex-col gap-1" title={positionText.pnlHover(safeSymbol)}>
          <span className="text-gray-400">{positionText.pnl}</span>
          <span className={pnl != null ? pnlColor : ""}>
            {pnl != null ? `${formatUnits(pnl, decimals)} ${symbol}` : noFigure}
          </span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-gray-400">{positionText.shares}</span>
          <span>{sharesText}</span>
        </div>
        <div className="flex flex-col gap-1" title={positionText.pnlHover(safeSymbol)}>
          <span className="text-gray-400">{positionText.pnlPct}</span>
          <span className={pnlPct != null ? pnlColor : ""}>
            {pnlPct != null ? `${pnlPct.toFixed(2)}%` : noFigure}
          </span>
        </div>
      </div>
    </div>
  );
}
