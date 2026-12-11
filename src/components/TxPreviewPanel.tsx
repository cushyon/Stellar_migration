"use client";

import type { ReactNode } from "react";
import Image from "next/image";
import { ArrowDown, Check, Gift, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { explorerTxUrl } from "@/config/networkConfig";
import { inviteStepText, networkNameText, readText, txPreviewText, txStatusText } from "@/content/customerText";
import { formatUnits } from "@/lib/format";
import type { VaultCallPreview } from "@/services/vaultTxBuild";
import type { SendPhase } from "@/services/vaultTxSend";

// The network fee is always in XLM.
const XLM_DECIMALS = 7;

/** "invitation": the wallet signs the invitation of the link, before the deposit itself. */
export type TxProgress = { phase: "invitation" | "signing" | SendPhase; hash: string | null };

const PHASE_TEXT: Record<TxProgress["phase"], string> = {
  invitation: inviteStepText.signing,
  signing: txStatusText.signing,
  sending: txStatusText.sending,
  confirming: txStatusText.confirming,
  resending: txStatusText.resending,
  connectionLost: txStatusText.connectionLost,
};

// An amount is never cut. A long figure gets a line of its own and smaller type.
const LONG_AMOUNT = 12;

function amountSize(amount: string): string {
  if (amount.length > 22) return "text-base";
  if (amount.length > 18) return "text-xl";
  return "text-2xl";
}

export function AmountBox({
  label,
  amount,
  unit,
  caption,
  icon,
}: {
  /** Empty for a box under another box of the same group. */
  label: string;
  amount: string;
  unit: string;
  caption?: string;
  icon?: string;
}) {
  const long = amount.length > LONG_AMOUNT;
  const figure = (
    <p className={`break-all font-semibold tabular-nums text-gray-100 ${amountSize(amount)}`}>{amount}</p>
  );
  const asset = (
    <div className="flex shrink-0 items-center gap-2">
      {icon && <Image src={icon} alt="" width={long ? 18 : 24} height={long ? 18 : 24} />}
      <div className="text-right">
        <p className="text-sm font-medium text-gray-100">{unit}</p>
        {caption && !long && <p className="text-[11px] leading-4 text-gray-400">{caption}</p>}
      </div>
    </div>
  );
  return (
    <div className="rounded-2xl border border-[#2a3142] bg-[#2a3142]/40 px-4 py-3">
      {long ? (
        <>
          <div className="flex items-center justify-between gap-3">
            {label ? <p className="text-xs text-gray-400">{label}</p> : <span />}
            {asset}
          </div>
          {figure}
        </>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            {label && <p className="text-xs text-gray-400">{label}</p>}
            {figure}
          </div>
          {asset}
        </div>
      )}
    </div>
  );
}

export function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-gray-400">{label}</dt>
      <dd className="text-right font-medium tabular-nums text-gray-100">{value}</dd>
    </div>
  );
}

/** The phase of a transaction that runs, with a spinner. */
export function TxStatusRow({ progress }: { progress: TxProgress }) {
  return (
    <div className="rounded-xl bg-[#2a3142]/60 px-3 py-3 text-xs leading-5 text-gray-100" role="status">
      <div className="flex items-start gap-2">
        <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin text-[#4571F4]" aria-hidden />
        <p>{PHASE_TEXT[progress.phase]}</p>
      </div>
      {progress.phase === "connectionLost" && progress.hash && (
        <a
          href={explorerTxUrl(progress.hash)}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1 block pl-[22px] underline"
        >
          {txStatusText.viewTransaction}
        </a>
      )}
    </div>
  );
}

/** The symbol, the icon and the decimals of an asset that an exit in kind can pay. */
export interface PayoutAsset {
  symbol: string;
  icon?: string;
  decimals: number;
}

/**
 * The invite code of the link in the check view of a first deposit. "accept": the wallet signs
 * the invitation, then the deposit. "unknown": the app cannot check the code, so it does not
 * apply. "refused": the invitation was not accepted, with the reason.
 */
export type InvitePreview =
  | { kind: "accept"; code: string }
  | { kind: "unknown"; code: string }
  | { kind: "refused"; code: string; reason: string };

/** What the transaction does, from its simulation. The wallet opens only after "Continue in wallet". */
export function TxPreviewPanel({
  preview,
  symbol,
  icon,
  vaultName,
  decimals,
  shareDecimals,
  payoutAssets,
  title,
  note,
  noteTone = "warning",
  invite = null,
  progress,
  onContinue,
  onSkipInvite,
  onBack,
}: {
  preview: VaultCallPreview;
  symbol: string;
  icon: string;
  vaultName: string;
  decimals: number;
  shareDecimals: number;
  /** The assets of an exit in kind, by contract id. */
  payoutAssets?: Record<string, PayoutAsset>;
  /** In place of the default title, e.g. "Step 2 of 2: withdraw". */
  title?: string | null;
  /** A line over the figures, e.g. after a transaction that the network did not apply. */
  note: string | null;
  /** "info" for a note that reports a step that went through. */
  noteTone?: "warning" | "info";
  /** The invite code of the link, for a first deposit only. */
  invite?: InvitePreview | null;
  /** Null while the customer reads the preview. */
  progress: TxProgress | null;
  onContinue: () => void;
  /** Sends the deposit with no invitation, after a refusal. */
  onSkipInvite?: () => void;
  onBack: () => void;
}) {
  const deposit = preview.action === "deposit";
  const amount = formatUnits(preview.amount, decimals);
  const shares = preview.shares != null ? formatUnits(preview.shares, shareDecimals) : readText.notAvailable;

  // What leaves the wallet goes on top, what comes back goes under it.
  let top: ReactNode;
  let bottom: ReactNode;
  switch (preview.action) {
    case "deposit":
      top = <AmountBox label={txPreviewText.youSend} amount={amount} unit={symbol} icon={icon} />;
      bottom = (
        <AmountBox label={txPreviewText.sharesReceived} amount={shares} unit={txPreviewText.sharesUnit} caption={vaultName} />
      );
      break;
    case "withdraw":
      top = (
        <AmountBox label={txPreviewText.sharesGivenBack} amount={shares} unit={txPreviewText.sharesUnit} caption={vaultName} />
      );
      bottom = <AmountBox label={txPreviewText.youReceive} amount={amount} unit={symbol} icon={icon} />;
      break;
    case "redeemAll":
      top = (
        <AmountBox label={txPreviewText.allSharesGivenBack} amount={shares} unit={txPreviewText.sharesUnit} caption={vaultName} />
      );
      bottom = <AmountBox label={txPreviewText.receiveEstimate} amount={amount} unit={symbol} icon={icon} />;
      break;
    case "redeemInKind":
      top = (
        <AmountBox label={txPreviewText.sharesGivenBackExact} amount={shares} unit={txPreviewText.sharesUnit} caption={vaultName} />
      );
      bottom = (
        <div className="flex flex-col gap-1.5">
          {(preview.payouts ?? []).map((payout, index) => {
            const asset = payoutAssets?.[payout.asset];
            return (
              <AmountBox
                key={payout.asset}
                label={index === 0 ? txPreviewText.receiveEstimate : ""}
                amount={asset ? formatUnits(payout.amount, asset.decimals) : readText.notAvailable}
                unit={asset?.symbol ?? ""}
                icon={asset?.icon}
              />
            );
          })}
        </div>
      );
      break;
  }

  return (
    <div className="flex grow flex-col gap-4 text-sm text-gray-300">
      <h4 className="mt-2 text-base font-semibold text-gray-100">
        {title ?? (deposit ? txPreviewText.depositTitle : txPreviewText.withdrawTitle)}
      </h4>
      {note &&
        (noteTone === "info" ? (
          <p className="flex items-start gap-2 rounded-xl bg-[#2a3142]/60 px-3 py-2 text-xs leading-5 text-gray-200">
            <Check size={14} className="mt-0.5 shrink-0 text-[#7CBBFF]" aria-hidden />
            {note}
          </p>
        ) : (
          <p className="rounded-xl border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs leading-5 text-yellow-200">
            {note}
          </p>
        ))}

      {/* What leaves the wallet is on top, what comes back is under it. */}
      <div className="flex flex-col gap-1.5">
        <div className="relative">
          {top}
          <div className="absolute -bottom-[17px] left-1/2 z-10 flex h-7 w-7 -translate-x-1/2 items-center justify-center rounded-full border border-[#2a3142] bg-neutral-900 text-gray-400">
            <ArrowDown size={14} aria-hidden />
          </div>
        </div>
        {bottom}
      </div>

      <dl className="flex flex-col gap-2 text-xs">
        <DetailRow
          label={txPreviewText.networkFee}
          value={`${formatUnits(preview.fee, XLM_DECIMALS)} XLM`}
        />
        <DetailRow label={txPreviewText.network} value={networkNameText[preview.network]} />
      </dl>

      {invite && (
        <div
          className={`rounded-xl border px-3 py-2.5 text-xs leading-5 ${
            invite.kind === "accept"
              ? "border-[#7CBBFF]/40 bg-[#123FFC]/10 text-gray-300"
              : "border-yellow-500/30 bg-yellow-500/10 text-yellow-200"
          }`}
        >
          <p className="flex items-center gap-2 text-sm font-medium text-gray-100">
            <Gift size={14} className="shrink-0 text-[#7CBBFF]" aria-hidden />
            {inviteStepText.title(invite.code)}
          </p>
          <p className="mt-1">
            {invite.kind === "accept"
              ? inviteStepText.accept
              : invite.kind === "unknown"
                ? inviteStepText.unknown
                : `${invite.reason} ${inviteStepText.refusedAfter}`}
          </p>
        </div>
      )}

      <div className="grow" />

      {progress ? (
        <TxStatusRow progress={progress} />
      ) : (
        <div className="flex flex-col gap-1">
          <Button
            onClick={onContinue}
            className="w-full rounded-full text-white bg-[linear-gradient(90deg,#091BCD_0%,#123FFC_35%,#0B3FE8_64%,#4571F4_100%)]"
          >
            {txPreviewText.continue}
          </Button>
          {invite?.kind === "refused" && onSkipInvite && (
            <Button
              onClick={onSkipInvite}
              className="w-full rounded-full bg-[#343c52] text-gray-100 hover:bg-[#3d4661]"
            >
              {inviteStepText.skip}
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
