"use client";

import { useState } from "react";
import Image from "next/image";
import { Button } from "@/components/ui/button";
import { ExpandableLine } from "@/components/ExpandableLine";
import { DetailRow, TxStatusRow, type TxProgress } from "@/components/TxPreviewPanel";
import { networkNameText, trustlineText, txPreviewText } from "@/content/customerText";
import { formatUnits, shortAddress } from "@/lib/format";
import type { TrustlinePreview } from "@/services/trustlineTx";

// The network fee and the reserve are always in XLM.
const XLM_DECIMALS = 7;

/**
 * Step 1 of the exit in two assets: one classic transaction that lets the wallet hold the safe
 * asset. The wallet opens only after the button.
 */
export function TrustlineStep({
  preview,
  safeIcon,
  problem,
  progress,
  onContinue,
  onBack,
}: {
  preview: TrustlinePreview;
  safeIcon: string;
  /** A reason that the transaction cannot go through now, e.g. a low balance. It hides the button. */
  problem: string | null;
  /** Null while the customer reads the step. */
  progress: TxProgress | null;
  onContinue: () => void;
  onBack: () => void;
}) {
  const [whyOpen, setWhyOpen] = useState(false);
  const { code, issuer } = preview.asset;
  const reserveText = formatUnits(preview.reserve, XLM_DECIMALS);

  return (
    <div className="flex grow flex-col gap-4 text-sm text-gray-300">
      <h4 className="mt-2 text-base font-semibold text-gray-100">{trustlineText.title(code)}</h4>

      <div className="flex items-center gap-3 rounded-2xl border border-[#2a3142] bg-[#2a3142]/40 px-4 py-3">
        <Image src={safeIcon} alt="" width={28} height={28} />
        <div className="min-w-0">
          <p className="text-sm font-medium text-gray-100">{code}</p>
          <p className="text-xs leading-5 text-gray-400">{trustlineText.lead(code)}</p>
        </div>
      </div>

      <dl className="flex flex-col gap-2 text-xs">
        <DetailRow label={trustlineText.issuer} value={shortAddress(issuer)} />
        <DetailRow label={trustlineText.reserve} value={`${reserveText} XLM`} />
        <DetailRow label={txPreviewText.networkFee} value={`${formatUnits(preview.fee, XLM_DECIMALS)} XLM`} />
        <DetailRow label={txPreviewText.network} value={networkNameText[preview.network]} />
      </dl>

      <div className="border-t border-[#2a3142]">
        <ExpandableLine title={trustlineText.why} open={whyOpen} onToggle={() => setWhyOpen(!whyOpen)}>
          {trustlineText.whyDetail(code, reserveText)}
        </ExpandableLine>
      </div>

      {problem && (
        <p className="rounded-xl border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs leading-5 text-yellow-200">
          {problem}
        </p>
      )}

      <div className="grow" />

      {progress ? (
        <TxStatusRow progress={progress} />
      ) : (
        <div className="flex flex-col gap-1">
          {!problem && (
            <Button
              onClick={onContinue}
              className="w-full rounded-full text-white bg-[linear-gradient(90deg,#091BCD_0%,#123FFC_35%,#0B3FE8_64%,#4571F4_100%)]"
            >
              {trustlineText.button(code)}
            </Button>
          )}
          <button
            onClick={onBack}
            className="w-full rounded-full px-3 py-2 text-sm text-gray-400 transition-colors hover:text-gray-200"
          >
            {txPreviewText.back}
          </button>
        </div>
      )}
    </div>
  );
}
