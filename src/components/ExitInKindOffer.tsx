"use client";

import { useState } from "react";
import Image from "next/image";
import { Coins } from "lucide-react";
import { ExpandableLine } from "@/components/ExpandableLine";
import type { PayoutAsset } from "@/components/TxPreviewPanel";
import { exitInKindText } from "@/content/customerText";
import { formatUnits } from "@/lib/format";
import type { Payout } from "@/services/vaultReads";

const ZERO = BigInt(0);

/** "ready": the wallet can receive the safe asset; "missing": step 1 adds it first. */
export type SafeAssetAccess = "ready" | "missing" | "notAuthorized";

/** The payout as words, e.g. "12.50 XLM and 3.20 USDC". */
export function payoutWords(payouts: Payout[], assets: Record<string, PayoutAsset>): string | null {
  const parts: string[] = [];
  for (const payout of payouts) {
    const asset = assets[payout.asset];
    if (!asset) return null;
    parts.push(exitInKindText.amount(formatUnits(payout.amount, asset.decimals), asset.symbol));
  }
  return parts.length > 0 ? parts.join(exitInKindText.and) : null;
}

/**
 * The exit in the assets that the vault holds, in the withdraw tab. It shows only after a
 * simulation of `redeem_in_kind` answered, with the amounts of that simulation.
 */
export function ExitInKindOffer({
  stopped,
  value,
  vaultHeld,
  available,
  payouts,
  payoutAssets,
  symbol,
  safeSymbol,
  decimals,
  access,
  disabled,
  onStart,
}: {
  stopped: boolean;
  /** The value of the position in the base asset. */
  value: bigint | null;
  vaultHeld: bigint | null;
  /** The base asset that the wallet can withdraw now. */
  available: bigint | null;
  payouts: Payout[];
  payoutAssets: Record<string, PayoutAsset>;
  symbol: string;
  safeSymbol: string;
  decimals: number;
  access: SafeAssetAccess;
  disabled: boolean;
  onStart: () => void;
}) {
  const [whyOpen, setWhyOpen] = useState(false);
  const words = payoutWords(payouts, payoutAssets);
  if (!words) return null;

  const why = stopped
    ? exitInKindText.whyStopped(words)
    : value != null && vaultHeld != null
      ? exitInKindText.whyShort(formatUnits(value, decimals), formatUnits(vaultHeld, decimals), words, symbol, safeSymbol)
      : null;
  const baseOnly =
    available != null && available > ZERO ? exitInKindText.baseOnly(formatUnits(available, decimals), symbol) : null;
  const status = stopped
    ? exitInKindText.stoppedLine
    : vaultHeld != null
      ? exitInKindText.vaultHolds(formatUnits(vaultHeld, decimals), symbol, safeSymbol)
      : null;

  return (
    <section className="rounded-2xl border border-[#2a3142] bg-[#2a3142]/40 px-3 pb-2 pt-3 sm:px-4">
      <div className="flex items-start gap-3">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#2a3142] text-[#7CBBFF]">
          <Coins size={15} aria-hidden />
        </span>
        <div className="min-w-0">
          <h5 className="text-[13px] font-medium leading-5 text-gray-100">
            {stopped ? exitInKindText.titleStopped : exitInKindText.title}
          </h5>
          {status && <p className="text-xs leading-5 text-gray-400">{status}</p>}
        </div>
      </div>

      <p className="mt-3 text-xs text-gray-400">{exitInKindText.receiveLabel}</p>
      {/* One row for each asset, so that a long amount keeps all its digits on a phone. */}
      <div className="mt-1.5 flex flex-col gap-1.5">
        {payouts.map((payout) => {
          const asset = payoutAssets[payout.asset];
          return (
            <div key={payout.asset} className="flex min-w-0 items-center justify-between gap-3 rounded-xl bg-[#2a3142] px-3 py-2">
              <span className="flex shrink-0 items-center gap-2">
                {asset.icon && <Image src={asset.icon} alt="" width={18} height={18} />}
                <span className="text-xs text-gray-400">{asset.symbol}</span>
              </span>
              <span className="min-w-0 truncate text-sm font-semibold tabular-nums text-gray-100">
                {formatUnits(payout.amount, asset.decimals)}
              </span>
            </div>
          );
        })}
      </div>

      {access === "notAuthorized" ? (
        <p className="mt-3 rounded-xl border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs leading-5 text-yellow-200">
          {exitInKindText.notAuthorized(safeSymbol)}
        </p>
      ) : (
        <div className="mt-3 flex flex-col gap-1.5">
          <button
            onClick={onStart}
            disabled={disabled}
            className="w-full text-balance rounded-full bg-[#2a3142] px-3 py-2 text-xs font-medium leading-5 text-gray-100 transition-colors hover:bg-[#343c52] disabled:opacity-50 sm:text-[13px]"
          >
            {exitInKindText.button(symbol, safeSymbol)}
          </button>
          {access === "missing" && (
            <p className="text-center text-[11px] leading-4 text-gray-400">{exitInKindText.trustlineFirst(safeSymbol)}</p>
          )}
        </div>
      )}

      {why && (
        <div className="mt-1 border-t border-[#2a3142]">
          <ExpandableLine title={exitInKindText.why} open={whyOpen} onToggle={() => setWhyOpen(!whyOpen)}>
            {[why, stopped ? null : baseOnly].filter(Boolean).join(" ")}
          </ExpandableLine>
        </div>
      )}
    </section>
  );
}
