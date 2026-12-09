"use client";

import { explorerTxUrl } from "@/config/networkConfig";
import { networkNameText, readText, txPreviewText, txStatusText } from "@/content/customerText";
import { formatUnits, shortAddress } from "@/lib/format";
import type { VaultCallPreview } from "@/services/vaultTxBuild";
import type { SendPhase } from "@/services/vaultTxSend";

// The network fee is always in XLM.
const XLM_DECIMALS = 7;

export type TxProgress = { phase: "signing" | SendPhase; hash: string | null };

const PHASE_TEXT: Record<TxProgress["phase"], string> = {
  signing: txStatusText.signing,
  sending: txStatusText.sending,
  confirming: txStatusText.confirming,
  resending: txStatusText.resending,
  connectionLost: txStatusText.connectionLost,
};

/** What the transaction does, from its simulation. The wallet opens only after "Continue in wallet". */
export function TxPreviewPanel({
  preview,
  symbol,
  decimals,
  shareDecimals,
  note,
  progress,
  onContinue,
  onBack,
}: {
  preview: VaultCallPreview;
  symbol: string;
  decimals: number;
  shareDecimals: number;
  /** A line over the figures, e.g. after a transaction that the network did not apply. */
  note: string | null;
  /** Null while the customer reads the preview. */
  progress: TxProgress | null;
  onContinue: () => void;
  onBack: () => void;
}) {
  const deposit = preview.action === "deposit";
  const amount = formatUnits(preview.amount, decimals);
  const shares = preview.shares != null ? formatUnits(preview.shares, shareDecimals) : readText.notAvailable;

  return (
    <div className="flex flex-col gap-2 rounded border border-neutral-700 bg-neutral-950 p-3 text-sm text-gray-300">
      <h4 className="font-semibold text-gray-100">
        {deposit ? txPreviewText.depositTitle : txPreviewText.withdrawTitle}
      </h4>
      {note && <p className="text-xs text-yellow-300">{note}</p>}
      <p>{deposit ? txPreviewText.youSend(amount, symbol) : txPreviewText.youReceive(amount, symbol)}</p>
      <p>{deposit ? txPreviewText.sharesReceived(shares) : txPreviewText.sharesGivenBack(shares)}</p>
      <p>{txPreviewText.networkFee(formatUnits(preview.fee, XLM_DECIMALS))}</p>
      {/* A line, not a hover: a phone has no hover. */}
      <p className="text-xs text-gray-400">{txPreviewText.feeHover}</p>
      <p>{txPreviewText.network(networkNameText[preview.network])}</p>
      <p className="break-all font-mono text-xs">{txPreviewText.vaultContract(preview.contractId)}</p>
      {deposit && <p className="text-xs text-gray-400">{txPreviewText.depositNote}</p>}
      <p className="text-xs text-gray-400">{txPreviewText.contractCheck(shortAddress(preview.contractId))}</p>

      {progress ? (
        <div className="text-xs text-gray-200">
          <p>{PHASE_TEXT[progress.phase]}</p>
          {progress.phase === "connectionLost" && progress.hash && (
            <a href={explorerTxUrl(progress.hash)} target="_blank" rel="noopener noreferrer" className="underline">
              {txStatusText.viewTransaction}
            </a>
          )}
        </div>
      ) : (
        <div className="mt-1 flex gap-2">
          <button
            onClick={onBack}
            className="flex-1 rounded-full border border-neutral-600 px-3 py-2 text-gray-300"
          >
            {txPreviewText.back}
          </button>
          <button
            onClick={onContinue}
            className="flex-1 rounded-full bg-[#123FFC] px-3 py-2 font-medium text-white"
          >
            {txPreviewText.continue}
          </button>
        </div>
      )}
    </div>
  );
}
