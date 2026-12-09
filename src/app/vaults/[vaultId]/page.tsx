"use client";

import { use, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import {
  explorerTxUrl,
  getStellarVaultConfig,
  type StellarVaultConfig,
} from "@/config/networkConfig";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Input } from "@/components/ui/input";
import useStellarWalletStore from "@/stores/useStellarWalletStore";
import {
  useVaultStats,
  useUserPosition,
  useVaultRisk,
  useStrategyRuns,
  refreshVaultDataAfterTx,
} from "@/hooks/useVaultData";
import {
  refreshVaultOnchainState,
  useVaultOnchainState,
  type VaultOnchainState,
} from "@/hooks/useVaultOnchainState";
import {
  amountText,
  contractErrorText,
  readText,
  submissionErrorText,
  transferFormText,
  txPreviewText,
  txStatusText,
  vaultStatText,
} from "@/content/customerText";
import { formatAmount, formatRatioPct, formatUnits, unitsToText } from "@/lib/format";
import { ConfigErrorScreen } from "@/components/ConfigErrorScreen";
import { VaultPositionPanel } from "@/components/VaultPositionPanel";
import { StellarVaultChart } from "@/components/StellarVaultChart";
import { UserPositionChart } from "@/components/UserPositionChart";
import type { VaultStats, UserPosition, VaultRisk, StrategyRun } from "@/services/indexer";
import { AllocationBar } from "@/components/AllocationBar";
import { StrategyActivity } from "@/components/StrategyActivity";
import { ReferralCard } from "@/components/ReferralCard";
import { TxPreviewPanel, type TxProgress } from "@/components/TxPreviewPanel";
import type { Transaction } from "@stellar/stellar-sdk";
import { parseAmount, type AmountProblem } from "@/lib/amountParse";
import {
  baseAssetContractId,
  type EpochRead,
  type Read,
  type VaultConfigRead,
} from "@/services/vaultReads";
import {
  buildVaultCall,
  VaultCallError,
  vaultErrorText,
  type PreparedVaultCall,
  type VaultAction,
  type VaultCallPreview,
  type VaultCallRequest,
} from "@/services/vaultTxBuild";
import {
  paidAmount,
  returnedAmount,
  sendVaultCall,
  signVaultCall,
  transactionHash,
  type SendOutcome,
  type SuccessfulTransaction,
} from "@/services/vaultTxSend";

const ZERO = BigInt(0);

// The literal test keeps the faucet out of a mainnet bundle.
const TestnetFaucetButton =
  process.env.NEXT_PUBLIC_STELLAR_NETWORK !== "mainnet"
    ? dynamic(() => import("@/components/TestnetFaucetButton"), { ssr: false })
    : null;

type ContentTab = "VaultPerformance" | "UserPerformance";

const CONTENT_TAB_OPTIONS: { value: ContentTab; label: string }[] = [
  { value: "VaultPerformance", label: "Vault Performance" },
  { value: "UserPerformance", label: "Your Performance" },
];

/* ── Stat card (standalone, no Drift deps) ── */
function StatCard({
  label,
  value,
  suffix,
  note,
  caption,
  hover,
}: {
  label: string;
  value: string;
  suffix?: string;
  /** Shown in place of the value, for a value that is loading or that the app could not read. */
  note?: string;
  caption?: string;
  hover?: string;
}) {
  return (
    <div
      className="flex flex-col flex-1 gap-1 sm:px-4 first:pl-0 last:pr-0 even:border-l even:pl-4 border-neutral-700"
      title={hover}
    >
      <span className="text-sm text-gray-400">{label}</span>
      {note ? (
        <span className="text-sm text-gray-400">{note}</span>
      ) : (
        <span className="text-2xl font-semibold">
          {value}
          {suffix && (
            <span className="text-sm text-gray-500 ml-1">{suffix}</span>
          )}
        </span>
      )}
      {!note && caption && <span className="text-xs text-gray-500">{caption}</span>}
    </div>
  );
}

/** The text for a read with no value: loading before the first answer, not available after a failure. */
function readNote(read: Read<unknown> | undefined): string | undefined {
  if (!read) return readText.loading;
  return read.ok ? undefined : readText.notAvailable;
}

/** The floor card from `get_epoch()`: the floor as a share of the start value, or "Not active". */
function floorCard(
  epoch: Read<EpochRead> | undefined,
  vaultConfig: Read<VaultConfigRead> | undefined,
  safeSymbol: string
): { value: string; suffix?: string; note?: string; caption?: string; hover?: string } {
  const hover = vaultConfig?.ok
    ? vaultStatText.floorHover(
        safeSymbol,
        `${vaultConfig.value.floorBps / 100}`,
        vaultConfig.value.lockinBps > 0 ? `${vaultConfig.value.lockinBps / 100}` : null
      )
    : undefined;
  if (!epoch?.ok) return { value: "", note: readNote(epoch), hover };
  const { active, floor, initial } = epoch.value;
  if (!active) return { value: vaultStatText.floorNotActive, hover };
  if (initial <= ZERO) return { value: "", note: readText.notAvailable, hover };
  return {
    value: formatRatioPct(floor, initial),
    suffix: "%",
    caption: vaultStatText.floorCaption,
    hover,
  };
}

/* ── Vault Performance panel ── */
function VaultPerformancePanel({
  config,
  stats,
  risk,
  runs,
  onchain,
}: {
  config: StellarVaultConfig;
  stats: VaultStats | null;
  risk: VaultRisk | null;
  runs: StrategyRun[];
  onchain: VaultOnchainState;
}) {
  const symbol = config.asset.symbol;
  const decimals = config.asset.decimals;
  const address = useStellarWalletStore((s) => s.address);
  // The value of the vault and its floor come from the chain, not from the indexer.
  const totalAssets = onchain.snapshot?.state.totalAssets;
  const floor = floorCard(
    onchain.snapshot?.state.epoch,
    onchain.snapshot?.state.config,
    config.safeSymbol
  );
  const [pendingRef, setPendingRef] = usePendingReferral();
  // Prefer return-since-inception (defined from day one) over the trailing
  // windows, which are null until the vault is old enough.
  // The last trade the vault actually accepted, not a promised cadence.
  const lastRebalance = lastAcceptedTrade(runs);
  const roi =
    stats?.performance.inception ??
    stats?.performance.apy ??
    stats?.performance["30d"] ??
    null;

  return (
    <div className="flex flex-col w-full gap-6">
      {/* Stats row */}
      <div className="grid w-full grid-cols-2 gap-4 p-4 rounded sm:flex sm:gap-0 border border-neutral-800 bg-neutral-900">
        <StatCard
          label="ROI"
          value={roi != null ? (roi * 100).toFixed(2) : "-"}
          suffix="%"
        />
        <StatCard
          label="TVL"
          value={totalAssets?.ok ? formatAmount(totalAssets.value, decimals) : ""}
          suffix={symbol}
          note={readNote(totalAssets)}
          hover={vaultStatText.tvlHover(config.safeSymbol)}
        />
        <StatCard label={vaultStatText.floorLabel} {...floor} />
        <StatCard label="Last rebalance" value={lastRebalance.value} suffix={lastRebalance.suffix} />
      </div>

      {/* Performance chart (the product) */}
      <StellarVaultChart
        contractId={config.contractId}
        symbol={symbol}
        decimals={decimals}
      />

      <AllocationBar
        stats={stats}
        risk={risk}
        symbol={symbol}
        icon={config.asset.icon}
        safeSymbol={config.safeSymbol}
        safeIcon={config.safeIcon}
        decimals={decimals}
        floorBps={config.floorBps}
      />

      <StrategyActivity runs={runs} risk={risk} symbol={symbol} safeSymbol={config.safeSymbol} decimals={decimals} />

      <ReferralCard
        vaultId={config.vaultId}
        contractId={config.contractId}
        address={address}
        shareDecimals={config.shareDecimals}
        pendingCode={pendingRef}
        onClaimed={() => {
          setPendingRef(null);
          try {
            window.localStorage.removeItem(REF_STORAGE_KEY);
          } catch {
            // a browser that refuses storage still works
          }
        }}
      />
    </div>
  );
}

/** Where the referral code of the link waits until the wallet confirms it. */
const REF_STORAGE_KEY = "cushion.referral.code";

/**
 * The referral code of the `?ref=` of the URL. It survives a reload and a
 * wallet connection, because the visitor usually arrives before connecting.
 */
function usePendingReferral(): [string | null, (code: string | null) => void] {
  const [code, setCode] = useState<string | null>(null);
  useEffect(() => {
    const valid = (value: string | null) =>
      value && /^[A-Z2-9]{6}$/.test(value) ? value : null;
    try {
      const fromUrl = valid(new URLSearchParams(window.location.search).get("ref")?.toUpperCase() ?? null);
      if (fromUrl) {
        window.localStorage.setItem(REF_STORAGE_KEY, fromUrl);
        setCode(fromUrl);
        return;
      }
      setCode(valid(window.localStorage.getItem(REF_STORAGE_KEY)));
    } catch {
      setCode(null);
    }
  }, []);
  return [code, setCode];
}

/** Time since the last trade the vault accepted, for the stats row. */
function lastAcceptedTrade(runs: StrategyRun[]): { value: string; suffix?: string } {
  const last = runs.find((r) => r.status === "submitted");
  if (!last) return { value: "-" };
  const hours = (Date.now() - new Date(last.ts).getTime()) / 3_600_000;
  if (hours < 1) return { value: Math.max(1, Math.round(hours * 60)).toString(), suffix: "min ago" };
  if (hours < 48) return { value: Math.round(hours).toString(), suffix: "h ago" };
  return { value: Math.round(hours / 24).toString(), suffix: "d ago" };
}

/* ── User Performance panel ── */
function UserPerformancePanel({
  config,
  position,
  onchain,
}: {
  config: StellarVaultConfig;
  position: UserPosition | null;
  onchain: VaultOnchainState;
}) {
  const symbol = config.asset.symbol;
  const decimals = config.asset.decimals;
  const connected = useStellarWalletStore((s) => s.connected);
  // The cost basis is history: net amount contributed, from the indexer.
  // No value from the indexer shows "-", not a 0 that would give a false P&L.
  const deposited = position?.deposited != null ? BigInt(position.deposited) : null;

  return (
    <div className="flex flex-col w-full gap-6">
      <VaultPositionPanel
        contractId={config.contractId}
        symbol={symbol}
        safeSymbol={config.safeSymbol}
        decimals={decimals}
        shareDecimals={config.shareDecimals}
        connected={connected}
        position={onchain.snapshot?.position ?? null}
        deposited={deposited}
      />

      {/* Position value history (parity with the product's depositor graph) */}
      <UserPositionChart
        contractId={config.contractId}
        symbol={symbol}
        decimals={decimals}
      />
    </div>
  );
}

/* ── Deposit / Withdraw form ── */
type TxFlow =
  | { step: "idle" }
  | { step: "building" }
  | { step: "preview"; call: PreparedVaultCall; note: string | null }
  | { step: "running"; call: PreparedVaultCall; progress: TxProgress };

type TxResult = { tone: "success" | "error" | "info"; message: string; hash: string | null };

// A preview with less validity left than this is built again before the wallet opens.
const MIN_SECONDS_TO_SIGN = 45;

function messageOf(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : contractErrorText.unknownBeforeSigning(null);
}

function amountProblemText(problem: AmountProblem, symbol: string, decimals: number): string {
  if (problem === "notNumber") return amountText.notNumber;
  if (problem === "tooManyDecimals") return amountText.tooManyDecimals(symbol, decimals);
  return amountText.zero;
}

function DepositWithdrawForm({
  config,
  onchain,
}: {
  config: StellarVaultConfig;
  onchain: VaultOnchainState;
}) {
  const symbol = config.asset.symbol;
  const decimals = config.asset.decimals;
  const connected = useStellarWalletStore((s) => s.connected);
  const address = useStellarWalletStore((s) => s.address);
  const [formType, setFormType] = useState<VaultAction>("deposit");
  const [inputAmount, setInputAmount] = useState("");
  const [flow, setFlow] = useState<TxFlow>({ step: "idle" });
  const [result, setResult] = useState<TxResult | null>(null);
  const isDeposit = formType === "deposit";
  const busy = flow.step !== "idle";
  const [funding, setFunding] = useState(false);
  const onFundingChange = (busy: boolean) => {
    setFunding(busy);
    if (!busy) refreshVaultOnchainState();
  };

  // A preview belongs to one wallet.
  useEffect(() => {
    setFlow((current) => (current.step === "preview" ? { step: "idle" } : current));
  }, [address]);

  // Wallet balance, position and limits come from the chain. A read with no answer gives null.
  const account = onchain.account?.ok ? onchain.account.value : null;
  const accountFailed = onchain.account != null && !onchain.account.ok;
  // False when the wallet has no account on this network.
  const walletFunded = account ? account.exists : true;
  const position = onchain.snapshot?.position ?? null;
  const vaultState = onchain.snapshot?.state ?? null;
  const feeAllowance = BigInt(config.feeAllowanceStroops);
  const spendable = !account
    ? null
    : account.exists && account.spendable > feeAllowance
      ? account.spendable - feeAllowance
      : ZERO;
  const roomLeft = position?.maxDeposit.ok ? position.maxDeposit.value : null;
  const maxDeposit =
    spendable != null && roomLeft != null ? (spendable < roomLeft ? spendable : roomLeft) : spendable;
  // The vault pays a withdrawal from the XLM that it holds.
  const available =
    position?.maxWithdraw.ok && vaultState?.assetHeld.ok
      ? position.maxWithdraw.value < vaultState.assetHeld.value
        ? position.maxWithdraw.value
        : vaultState.assetHeld.value
      : null;
  const withdrawLimitFailed =
    position != null && vaultState != null && (!position.maxWithdraw.ok || !vaultState.assetHeld.ok);

  const parsed = parseAmount(inputAmount, decimals);
  const amountBase = parsed.ok ? parsed.value : null;
  const amountProblem = parsed.ok ? null : parsed.problem;
  const overSpendable = isDeposit && amountBase != null && spendable != null && amountBase > spendable;
  const overRoom =
    isDeposit && !overSpendable && amountBase != null && roomLeft != null && amountBase > roomLeft;
  const overAvailable = !isDeposit && amountBase != null && available != null && amountBase > available;
  // With no limit from the chain, the simulation of the transaction decides.
  const canReview =
    connected && !busy && amountBase != null && !overSpendable && !overRoom && !overAvailable;

  const handleConnect = async () => {
    const { StellarWalletsKit } = await import(
      "@creit-tech/stellar-wallets-kit"
    );
    await StellarWalletsKit.authModal();
  };

  const callRequest = (caller: string, amount: bigint): VaultCallRequest => ({
    contractId: config.contractId,
    caller,
    amount,
    errorContext: {
      symbol,
      available: available != null ? formatUnits(available, decimals) : null,
      roomLeft: roomLeft != null ? formatUnits(roomLeft, decimals) : null,
    },
  });

  const finish = (next: TxResult) => {
    setFlow({ step: "idle" });
    setResult(next);
    // One new batch of reads after each transaction, also after a failed one.
    refreshVaultOnchainState();
  };

  // Build and simulate. The wallet does not open here.
  const review = async (action: VaultAction, request: VaultCallRequest, note: string | null) => {
    setFlow({ step: "building" });
    try {
      const call = await buildVaultCall(action, request);
      setFlow({ step: "preview", call, note });
    } catch (e) {
      setFlow({ step: "idle" });
      setResult({ tone: "error", message: messageOf(e), hash: null });
    }
  };

  const handleReview = () => {
    if (!address || !canReview || amountBase == null) return;
    setResult(null);
    void review(formType, callRequest(address, amountBase), null);
  };

  const confirmedText = (preview: VaultCallPreview, caller: string, found: SuccessfulTransaction) => {
    if (preview.action === "deposit") {
      const shares = returnedAmount(found);
      return shares != null
        ? txStatusText.depositConfirmed(formatUnits(shares, config.shareDecimals))
        : txStatusText.confirmed;
    }
    const paid = paidAmount(found, baseAssetContractId(), preview.contractId, caller);
    return paid != null
      ? txStatusText.withdrawConfirmed(formatUnits(paid, decimals), symbol)
      : txStatusText.confirmed;
  };

  const handleContinue = async () => {
    if (flow.step !== "preview" || !address) return;
    const { call } = flow;
    const { action } = call.preview;
    const request = callRequest(address, call.preview.amount);
    if (Date.now() / 1000 > call.preview.validUntil - MIN_SECONDS_TO_SIGN) {
      await review(action, request, txPreviewText.refreshed);
      return;
    }

    setFlow({ step: "running", call, progress: { phase: "signing", hash: null } });
    let signed: Transaction;
    try {
      signed = await signVaultCall(call.transaction, address);
    } catch (e) {
      setFlow({ step: "idle" });
      setResult({ tone: "error", message: messageOf(e), hash: null });
      return;
    }

    const hash = transactionHash(signed);
    let outcome: SendOutcome;
    try {
      outcome = await sendVaultCall(signed, address, {
        onPhase: (phase) => setFlow({ step: "running", call, progress: { phase, hash } }),
      });
    } catch (e) {
      finish({ tone: "error", message: messageOf(e), hash: null });
      return;
    }

    if (outcome.kind === "success") {
      setInputAmount("");
      // tx -> indexer cron -> API poll takes up to ~45s; burst-refresh so the
      // dashboard picks the new snapshot up as soon as the indexer writes it.
      refreshVaultDataAfterTx();
      finish({ tone: "success", message: confirmedText(call.preview, address, outcome.found), hash });
    } else if (outcome.kind === "expired") {
      finish({ tone: "error", message: submissionErrorText.expired, hash: null });
    } else if (outcome.kind === "unknown") {
      finish({ tone: "info", message: txStatusText.resultUnknown, hash });
    } else if (outcome.error?.kind === "contract") {
      finish({ tone: "error", message: vaultErrorText(outcome.error, "ledger", action, request), hash });
    } else {
      // No contract error in the result: a new simulation tells a changed state from a refusal.
      try {
        const fresh = await buildVaultCall(action, request);
        setFlow({ step: "preview", call: fresh, note: txStatusText.staleState });
        refreshVaultOnchainState();
      } catch (e) {
        const refused = e instanceof VaultCallError && e.kind === "refused";
        finish({
          tone: "error",
          message: refused
            ? `${messageOf(e)} ${contractErrorText.feeCharged}`
            : contractErrorText.unknownInLedger(null),
          hash,
        });
      }
    }
  };

  return (
    <div className="flex flex-col gap-2 w-full max-w-[347px] p-5 pb-8 rounded-[20px] bg-neutral-900 grow sm:grow-0">
      {/* Deposit / Withdraw toggle */}
      <div className="flex items-center gap-2 p-1 mb-2 bg-[#2a3142] rounded-full">
        <Button
          onClick={() => setFormType("deposit")}
          disabled={busy}
          className={`flex-1 py-3 px-4 rounded-full text-lg font-medium transition-colors ${
            formType === "deposit"
              ? "!bg-[#475569] !text-gray-200"
              : "!bg-[#2a3142] !text-gray-400"
          }`}
        >
          Deposit
        </Button>
        <Button
          onClick={() => setFormType("withdraw")}
          disabled={busy}
          className={`flex-1 py-3 px-4 rounded-full text-lg font-medium transition-colors ${
            formType === "withdraw"
              ? "!bg-[#475569] !text-gray-200"
              : "!bg-[#2a3142] !text-gray-400"
          }`}
        >
          Withdraw
        </Button>
      </div>

      <div className="flex flex-col gap-4 mt-4">
        <p className="text-sm text-gray-400">
          {isDeposit
            ? roomLeft === ZERO
              ? transferFormText.depositsClosed
              : transferFormText.depositIntro
            : available != null
              ? `${transferFormText.withdrawIntro} ${transferFormText.withdrawIntroLimit}`
              : transferFormText.withdrawIntro}
        </p>

        {/* Input */}
        <div className="flex flex-col gap-2">
          {connected && isDeposit && maxDeposit != null && (
            <div className="flex items-center justify-between">
              <button
                onClick={() => setInputAmount(unitsToText(maxDeposit, decimals))}
                disabled={busy}
                className="flex items-center gap-1 bg-[#2a3142] rounded-sm px-2 py-0.5"
              >
                <span className="text-xs text-gray-400">
                  {transferFormText.maxDeposit(formatUnits(maxDeposit, decimals), symbol)}
                </span>
              </button>
            </div>
          )}

          <div className="flex items-center w-full gap-2">
            <div className="flex items-center gap-1 shrink-0">
              <span className="text-sm font-medium">{symbol}</span>
            </div>
            <Input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              className="w-full text-right bg-transparent text-neutral-300 font-semibold text-2xl placeholder:text-neutral-500"
              placeholder="0.0"
              value={inputAmount}
              disabled={busy}
              onChange={(e) => setInputAmount(e.target.value)}
            />
          </div>

          {connected && amountProblem && (
            <p className="text-xs text-red-400">{amountProblemText(amountProblem, symbol, decimals)}</p>
          )}

          {/* The amount that the vault can pay now. A click puts it in the field. */}
          {connected && !isDeposit && available != null && (
            <button
              onClick={() => setInputAmount(unitsToText(available, decimals))}
              disabled={busy}
              className={`self-start text-left text-xs ${overAvailable ? "text-red-400" : "text-gray-400"}`}
            >
              {transferFormText.withdrawLimit(formatUnits(available, decimals), symbol)}
            </button>
          )}
          {connected && !isDeposit && withdrawLimitFailed && (
            <p className="text-xs text-gray-400">{transferFormText.withdrawLimitNotAvailable}</p>
          )}
        </div>

        {/* Wallet balance, from the account entry of the RPC */}
        {connected && account && (
          <p className="text-sm text-gray-400">
            {transferFormText.walletBalance(
              formatUnits(account.exists ? account.balance : ZERO, decimals),
              symbol
            )}
          </p>
        )}
        {connected && accountFailed && (
          <p className="text-sm text-gray-400">{transferFormText.walletBalanceNotAvailable}</p>
        )}

        {/* A wallet with no testnet XLM cannot deposit: offer the faucet. */}
        {TestnetFaucetButton && connected && address && isDeposit && !walletFunded && (
          <TestnetFaucetButton address={address} funding={funding} onFundingChange={onFundingChange} />
        )}
        {!TestnetFaucetButton && connected && isDeposit && !walletFunded && (
          <p className="rounded border border-neutral-700 bg-neutral-900 p-3 text-xs text-gray-300">
            {transferFormText.noAccountMainnet}
          </p>
        )}
        {connected && walletFunded && overSpendable && account?.exists && maxDeposit != null && (
          <p className="text-xs text-red-400">
            {transferFormText.notEnoughXlm(
              formatUnits(account.locked, decimals),
              formatUnits(feeAllowance, decimals),
              formatUnits(maxDeposit, decimals)
            )}
          </p>
        )}
        {connected && overRoom && roomLeft != null && (
          <p className="text-xs text-red-400">
            {roomLeft > ZERO
              ? transferFormText.depositLimit(formatUnits(roomLeft, decimals), symbol)
              : transferFormText.depositsClosed}
          </p>
        )}
      </div>

      {/* Spacer */}
      <div className="grow h-[60px]" />

      {(flow.step === "preview" || flow.step === "running") && (
        <TxPreviewPanel
          preview={flow.call.preview}
          symbol={symbol}
          decimals={decimals}
          shareDecimals={config.shareDecimals}
          note={flow.step === "preview" ? flow.note : null}
          progress={flow.step === "running" ? flow.progress : null}
          onContinue={handleContinue}
          onBack={() => setFlow({ step: "idle" })}
        />
      )}

      {/* The result of the last transaction. The link shows under the text. */}
      {result && (
        <div
          className={`mb-2 text-xs break-words ${
            result.tone === "success"
              ? "text-green-400"
              : result.tone === "info"
                ? "text-gray-300"
                : "text-red-400"
          }`}
        >
          <p>{result.message}</p>
          {result.hash && (
            <a
              href={explorerTxUrl(result.hash)}
              target="_blank"
              rel="noopener noreferrer"
              className="underline"
            >
              {txStatusText.viewTransaction}
            </a>
          )}
        </div>
      )}

      {/* CTA */}
      {!connected ? (
        <Button
          onClick={handleConnect}
          className="w-full rounded-full text-white bg-[linear-gradient(90deg,#091BCD_0%,#123FFC_35%,#0B3FE8_64%,#4571F4_100%)]"
        >
          Connect Wallet
        </Button>
      ) : (
        (flow.step === "idle" || flow.step === "building") && (
          <Button
            onClick={handleReview}
            className="w-full rounded-full text-white bg-[linear-gradient(90deg,#091BCD_0%,#123FFC_35%,#0B3FE8_64%,#4571F4_100%)] disabled:opacity-50"
            disabled={!canReview}
          >
            {flow.step === "building"
              ? readText.loading
              : isDeposit
                ? transferFormText.reviewDeposit
                : transferFormText.reviewWithdraw}
          </Button>
        )
      )}
    </div>
  );
}

/* ── Main page ── */
export default function StellarVaultPage(props: {
  params: Promise<{ vaultId: string }>;
}) {
  const params = use(props.params);
  const vaultConfig = getStellarVaultConfig(params.vaultId);

  const address = useStellarWalletStore((s) => s.address);
  // Hooks run unconditionally (before any early return) - fall back to "" id.
  const { stats } = useVaultStats(vaultConfig?.contractId ?? "");
  const position = useUserPosition(vaultConfig?.contractId ?? "", address);
  const risk = useVaultRisk(vaultConfig?.contractId ?? "");
  // Enough rows that the last trades are in the window: a quiet keeper writes
  // one "hold" row per cycle.
  const runs = useStrategyRuns(vaultConfig?.contractId ?? "", 20, true);

  // Position, limits and vault state come from the chain. The indexer serves history.
  const onchain = useVaultOnchainState(vaultConfig, address);

  const [activeTab, setActiveTab] = useState<ContentTab>("VaultPerformance");

  if (!vaultConfig) {
    return (
      <div className="p-8 text-center">
        <h1 className="text-2xl font-bold">Vault not found</h1>
        <p className="text-gray-400 mt-2">
          No vault configured for ID: {params.vaultId}
        </p>
      </div>
    );
  }

  if (onchain.identityProblem) {
    return <ConfigErrorScreen problems={[onchain.identityProblem]} />;
  }

  return (
    <div>
      <h1 className="text-2xl font-bold">{vaultConfig.name}</h1>
      <p className="text-gray-400 mt-1">{vaultConfig.description}</p>

      {/* Tabs */}
      <div className="flex mt-4">
        <ToggleGroup
          type="single"
          value={activeTab}
          onValueChange={(v) => v && setActiveTab(v as ContentTab)}
        >
          {CONTENT_TAB_OPTIONS.map((opt) => (
            <ToggleGroupItem key={opt.value} value={opt.value}>
              {opt.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>

      {/* Content + Form */}
      <div className="flex flex-col md:flex-row w-full gap-6 mt-4">
        {activeTab === "VaultPerformance" && (
          <VaultPerformancePanel
            config={vaultConfig}
            stats={stats}
            risk={risk}
            runs={runs}
            onchain={onchain}
          />
        )}
        {activeTab === "UserPerformance" && (
          <UserPerformancePanel config={vaultConfig} position={position} onchain={onchain} />
        )}

        <div className="w-full md:max-w-[400px]">
          <DepositWithdrawForm config={vaultConfig} onchain={onchain} />
        </div>
      </div>
    </div>
  );
}
