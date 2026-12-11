"use client";

import { use, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import Link from "next/link";
import {
  explorerTxUrl,
  getNetworkConfig,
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
  useIndexerReachable,
  useStrategyRuns,
  useEventFeed,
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
  exitInKindText,
  inviteStepText,
  readText,
  submissionErrorText,
  transferFormText,
  trustlineText,
  txPreviewText,
  txStatusText,
  vaultPageText,
  vaultStatText,
} from "@/content/customerText";
import { formatAmount, formatRatioPct, formatUnits, unitsToText } from "@/lib/format";
import { ConfigErrorScreen } from "@/components/ConfigErrorScreen";
import { VaultPositionPanel } from "@/components/VaultPositionPanel";
import { StellarVaultChart } from "@/components/StellarVaultChart";
import { UserPositionChart } from "@/components/UserPositionChart";
import {
  fetchReferralSummary,
  fetchStrategyEvents,
  type VaultStats,
  type UserPosition,
  type StrategyRun,
} from "@/services/indexer";
import { activityRows, TRADE_PAGE, type AssetInfo } from "@/lib/vaultEventRows";
import { AllocationBar } from "@/components/AllocationBar";
import { VaultDetailsPanel } from "@/components/VaultDetailsPanel";
import { StrategyActivity } from "@/components/StrategyActivity";
import { ReferralCard } from "@/components/ReferralCard";
import { TxPreviewPanel, type InvitePreview, type PayoutAsset, type TxProgress } from "@/components/TxPreviewPanel";
import { inviteState } from "@/lib/referralDepositStep";
import { acceptInvitation } from "@/services/referralSigning";
import { TrustlineStep } from "@/components/TrustlineStep";
import { ExitInKindOffer, payoutWords } from "@/components/ExitInKindOffer";
import { useExitInKindOffer } from "@/hooks/useExitInKindOffer";
import { notAppliedText, retryNoteText } from "@/lib/contractErrorTable";
import { exitOptions, isStopped } from "@/lib/vaultExitOptions";
import { vaultUiState, type VaultUiState } from "@/lib/vaultUiState";
import { VaultStateBanner } from "@/components/VaultStateBanner";
import { readTrustline } from "@/services/accountReads";
import { buildTrustline, trustlineShortfall, type PreparedTrustline } from "@/services/trustlineTx";
import type { Transaction } from "@stellar/stellar-sdk";
import { parseAmount, type AmountProblem } from "@/lib/amountParse";
import {
  baseAssetContractId,
  decodePayouts,
  readSafeAsset,
  readShares,
  type SafeAssetRead,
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
  returnedValue,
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
  { value: "VaultPerformance", label: vaultPageText.vaultTab },
  { value: "UserPerformance", label: vaultPageText.userTab },
];

/* ── Stat card ── */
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
      className="flex flex-1 flex-col gap-1 border-[#2a3142] even:border-l even:pl-4 sm:border-l sm:px-5 sm:first:border-l-0 sm:first:pl-0 sm:last:pr-0"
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

/** The safe asset contract, read onchain once for each contract. */
function useSafeAssetRead(contractId: string | null): SafeAssetRead | null {
  const [asset, setAsset] = useState<SafeAssetRead | null>(null);
  useEffect(() => {
    if (!contractId) return;
    let active = true;
    readSafeAsset(contractId).then((read) => {
      if (active) setAsset(read.ok ? read.value : null);
    });
    return () => {
      active = false;
    };
  }, [contractId]);
  return asset;
}

/* ── Vault Performance panel ── */
function VaultPerformancePanel({
  config,
  stats,
  runs,
  latestRun,
  onchain,
  indexerUp,
  inviteCode,
  inviteVersion,
}: {
  config: StellarVaultConfig;
  stats: VaultStats | null;
  runs: StrategyRun[];
  latestRun: StrategyRun | null;
  onchain: VaultOnchainState;
  indexerUp: boolean | null;
  /** The invite code of the link, until the wallet accepts it or deposits without it. */
  inviteCode: string | null;
  /** A new value tells the invite card to read its facts again. */
  inviteVersion: number;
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
  // The last trade the vault actually accepted, not a promised cadence.
  const lastRebalance = lastAcceptedTrade(runs);
  // One measure only: the return since the first snapshot of the vault.
  const returnSinceLaunch = stats?.performance.inception ?? null;

  // The onchain trades of the vault, from the indexed events.
  const trades = useEventFeed(fetchStrategyEvents, config.contractId, TRADE_PAGE);
  const vaultSettings = onchain.snapshot?.state.config;
  const safeAsset = useSafeAssetRead(vaultSettings?.ok ? vaultSettings.value.safeAsset : null);
  const baseId = baseAssetContractId();
  const assets: Record<string, AssetInfo> = { [baseId]: { symbol, decimals } };
  if (safeAsset) assets[safeAsset.contractId] = { symbol: safeAsset.symbol, decimals: safeAsset.decimals };
  const activity = activityRows({
    // The route answers 404 until the backend of step 9 is live: the keeper rows then show.
    events: trades.available === false ? null : (trades.rows ?? []),
    more: trades.more,
    runs,
    baseId,
    safeId: safeAsset?.contractId ?? null,
    assets,
    symbol,
    safeSymbol: safeAsset?.symbol ?? config.safeSymbol,
  });

  // Under md this wrapper does not make a box, so that its two parts take their own place in
  // the page: the stats first, then the form, then the rest (order classes).
  return (
    <div className="contents md:flex md:w-full md:flex-col md:gap-6">
      {/* Stats row */}
      <div className="order-1 grid w-full grid-cols-2 gap-4 rounded-[20px] bg-neutral-900 p-5 sm:flex sm:gap-0 md:order-none">
        <StatCard
          label={vaultStatText.returnLabel}
          value={returnSinceLaunch != null ? (returnSinceLaunch * 100).toFixed(2) : ""}
          suffix="%"
          note={returnSinceLaunch != null ? undefined : readText.notAvailable}
          caption={vaultStatText.returnUnit(symbol)}
          hover={vaultStatText.returnHover(symbol, config.safeSymbol)}
        />
        <StatCard
          label={vaultStatText.tvlLabel}
          value={totalAssets?.ok ? formatAmount(totalAssets.value, decimals) : ""}
          suffix={symbol}
          note={readNote(totalAssets)}
          hover={vaultStatText.tvlHover(config.safeSymbol)}
        />
        <StatCard label={vaultStatText.floorLabel} {...floor} />
        <StatCard
          label={vaultStatText.lastTradeLabel}
          value={lastRebalance.value}
          suffix={lastRebalance.suffix}
        />
      </div>

      <div className="order-3 flex w-full min-w-0 flex-col gap-6 md:order-none">
        {/* Vault chart */}
        <StellarVaultChart
          contractId={config.contractId}
          symbol={symbol}
          decimals={decimals}
          liveAssets={totalAssets?.ok ? totalAssets.value : null}
          liveReadAt={onchain.readAt}
        />

        <AllocationBar
          stats={stats}
          stopped={onchain.snapshot ? isStopped(onchain.snapshot.state) : false}
          symbol={symbol}
          icon={config.asset.icon}
          safeSymbol={config.safeSymbol}
          safeIcon={config.safeIcon}
          decimals={decimals}
          epoch={onchain.snapshot?.state.epoch}
          shareValueSafe={onchain.snapshot?.state.shareValueSafe}
        />

        <VaultDetailsPanel config={config} vaultConfig={onchain.snapshot?.state.config} />

        <StrategyActivity
          rows={activity}
          loading={trades.available == null}
          latestRun={latestRun}
          indexerUp={indexerUp}
          more={trades.available === true && trades.more}
          loadingOlder={trades.loadingOlder}
          olderFailed={trades.olderFailed}
          onLoadOlder={trades.loadOlder}
        />

        <ReferralCard
          vaultId={config.vaultId}
          contractId={config.contractId}
          address={address}
          shareDecimals={config.shareDecimals}
          shares={onchain.snapshot?.position?.shares}
          pendingCode={inviteCode}
          reloadKey={inviteVersion}
        />
      </div>
    </div>
  );
}

/** Where the referral code of the link waits for the first deposit of the wallet. One key for each network. */
const refStorageKey = () => `cushion.referral.code.${getNetworkConfig().network}`;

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
        window.localStorage.setItem(refStorageKey(), fromUrl);
        setCode(fromUrl);
        return;
      }
      setCode(valid(window.localStorage.getItem(refStorageKey())));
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
  if (hours < 1) {
    return { value: Math.max(1, Math.round(hours * 60)).toString(), suffix: vaultStatText.lastTradeMinutes };
  }
  if (hours < 48) return { value: Math.round(hours).toString(), suffix: vaultStatText.lastTradeHours };
  return { value: Math.round(hours / 24).toString(), suffix: vaultStatText.lastTradeDays };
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

      {/* Position value history */}
      <UserPositionChart
        contractId={config.contractId}
        symbol={symbol}
        decimals={decimals}
      />
    </div>
  );
}

/* ── Deposit / Withdraw form ── */
/**
 * A line over the figures of a preview, and a title in place of the default one. `invite`: the
 * invite code of the link for this deposit. With no value, the preview reads it again.
 */
type PreviewExtras = {
  note: string | null;
  noteTone?: "warning" | "info";
  title?: string | null;
  invite?: InvitePreview | null;
};

type TxFlow =
  | { step: "idle" }
  | { step: "building" }
  | ({ step: "preview"; call: PreparedVaultCall; request: VaultCallRequest } & PreviewExtras)
  | ({ step: "running"; call: PreparedVaultCall; request: VaultCallRequest; progress: TxProgress } & PreviewExtras)
  | { step: "trustline"; prepared: PreparedTrustline; problem: string | null; progress: TxProgress | null };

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
  ui,
  inviteCode,
  onInviteSettled,
}: {
  config: StellarVaultConfig;
  onchain: VaultOnchainState;
  /** The actions that work in the state of the vault. */
  ui: VaultUiState;
  /** The invite code of the link. The first deposit of the wallet asks for its signature. */
  inviteCode: string | null;
  /** The wallet accepted the code, or it deposited without it. */
  onInviteSettled: () => void;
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
  // The check view takes the place of the form.
  const reviewing = flow.step === "preview" || flow.step === "running" || flow.step === "trustline";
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

  // Withdraw all, and the exit in the assets that the vault holds.
  const exits = exitOptions(position, vaultState);
  const offer = useExitInKindOffer(config.contractId, address, onchain.snapshot);
  const safeAsset = offer.safeAsset;
  const safeSymbol = safeAsset?.symbol ?? config.safeSymbol;
  const payoutAssets: Record<string, PayoutAsset> = { [baseAssetContractId()]: { symbol, icon: config.asset.icon, decimals } };
  if (safeAsset) {
    payoutAssets[safeAsset.contractId] = { symbol: safeAsset.symbol, icon: config.safeIcon, decimals: safeAsset.decimals };
  }

  const parsed = parseAmount(inputAmount, decimals);
  const amountBase = parsed.ok ? parsed.value : null;
  const amountProblem = parsed.ok ? null : parsed.problem;
  const overSpendable = isDeposit && amountBase != null && spendable != null && amountBase > spendable;
  const overRoom =
    isDeposit && !overSpendable && amountBase != null && roomLeft != null && amountBase > roomLeft;
  const overAvailable = !isDeposit && amountBase != null && available != null && amountBase > available;
  // With no limit from the chain, the simulation of the transaction decides.
  const actionClosed = isDeposit ? ui.deposit === "closed" : ui.withdraw === "closed";
  const canReview =
    connected && !busy && !actionClosed && amountBase != null && !overSpendable && !overRoom && !overAvailable;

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
    safeAsset: safeAsset ? { contractId: safeAsset.contractId, symbol: safeAsset.symbol } : undefined,
  });

  const finish = (next: TxResult, ledger?: number) => {
    setFlow({ step: "idle" });
    setResult(next);
    // One new batch of reads after each transaction, also after a failed one. With the ledger of
    // the transaction, the batch is not older than the transaction.
    refreshVaultOnchainState(ledger);
  };

  // The invite code of the link applies only to the first deposit of a wallet. The shares come
  // from a new read, and the invite service says whether the wallet accepted a code before.
  // A problem here never stops a deposit: the check view then says that the code does not apply.
  const inviteAtDeposit = async (action: VaultAction, caller: string): Promise<InvitePreview | null> => {
    if (action !== "deposit" || !inviteCode) return null;
    try {
      const [shares, service] = await Promise.all([readShares(config.contractId, caller), fetchReferralSummary(caller)]);
      const state = inviteState({
        code: inviteCode,
        shares: shares.ok ? shares.value : null,
        service: service.ok
          ? { ownCode: service.data.code, acceptedCode: service.data.referredBy?.code ?? null }
          : null,
      });
      return state.kind === "accept" || state.kind === "unknown" ? state : null;
    } catch {
      return { kind: "unknown", code: inviteCode };
    }
  };

  // Build and simulate. The wallet does not open here.
  const review = async (action: VaultAction, request: VaultCallRequest, extras: PreviewExtras) => {
    setFlow({ step: "building" });
    try {
      const [call, invite] = await Promise.all([
        buildVaultCall(action, request),
        extras.invite !== undefined ? extras.invite : inviteAtDeposit(action, request.caller),
      ]);
      setFlow({ step: "preview", call, request, ...extras, invite });
    } catch (e) {
      setFlow({ step: "idle" });
      setResult({ tone: "error", message: messageOf(e), hash: null });
    }
  };

  const handleReview = () => {
    if (!address || !canReview || amountBase == null) return;
    setResult(null);
    void review(formType, callRequest(address, amountBase), { note: null });
  };

  // Withdraw all and the exit in kind give back every share, read again just before the build.
  const reviewAllShares = async (action: "redeemAll" | "redeemInKind", extras: PreviewExtras) => {
    if (!address) return;
    setFlow({ step: "building" });
    const shares = await readShares(config.contractId, address);
    if (!shares.ok || shares.value <= ZERO) {
      setFlow({ step: "idle" });
      const unreachable = !shares.ok && shares.failure.kind === "unavailable";
      setResult({
        tone: "error",
        message: unreachable ? contractErrorText.rpcUnreachable : contractErrorText.unknownBeforeSigning(null),
        hash: null,
      });
      return;
    }
    await review(action, callRequest(address, shares.value), extras);
  };

  const handleWithdrawAll = () => {
    if (!address || busy) return;
    setResult(null);
    void reviewAllShares("redeemAll", { note: null });
  };

  // The trustline step comes first when the wallet cannot receive a classic safe asset yet.
  const openTrustlineStep = async () => {
    const classic = safeAsset?.classic;
    if (!address || !classic) return;
    try {
      const prepared = await buildTrustline(address, classic);
      const problem = trustlineProblem(prepared.preview.fee, prepared.preview.reserve);
      setFlow({ step: "trustline", prepared, problem, progress: null });
    } catch (e) {
      setFlow({ step: "idle" });
      setResult({ tone: "error", message: messageOf(e), hash: null });
    }
  };

  const handleExitInKind = async () => {
    if (!address || busy || !safeAsset) return;
    setResult(null);
    const classic = safeAsset.classic;
    if (classic) {
      setFlow({ step: "building" });
      const trustline = await readTrustline(address, classic);
      if (!trustline.ok) {
        setFlow({ step: "idle" });
        setResult({ tone: "error", message: contractErrorText.rpcUnreachable, hash: null });
        return;
      }
      if (trustline.value.kind === "present" && !trustline.value.authorized) {
        setFlow({ step: "idle" });
        setResult({ tone: "error", message: exitInKindText.notAuthorized(safeAsset.symbol), hash: null });
        return;
      }
      if (trustline.value.kind === "none") {
        await openTrustlineStep();
        return;
      }
    }
    await reviewAllShares("redeemInKind", { note: null });
  };

  /** The text when the wallet cannot pay the reserve and the fee of the trustline. Null when it can. */
  const trustlineProblem = (fee: bigint, reserve: bigint): string | null => {
    if (!account?.exists || !safeAsset) return null;
    const needed = trustlineShortfall(account.spendable, reserve, fee);
    if (needed <= ZERO) return null;
    return [
      trustlineText.lowReserve(formatUnits(needed, decimals), safeAsset.symbol),
      available != null && available > ZERO
        ? trustlineText.lowReserveWithdrawFirst(formatUnits(available, decimals), symbol)
        : null,
    ]
      .filter(Boolean)
      .join(" ");
  };

  const handleTrustlineContinue = async () => {
    if (flow.step !== "trustline" || !address || !safeAsset) return;
    const { prepared } = flow;
    if (Date.now() / 1000 > prepared.preview.validUntil - MIN_SECONDS_TO_SIGN) {
      setFlow({ step: "building" });
      await openTrustlineStep();
      return;
    }
    const code = prepared.preview.asset.code;
    setFlow({ ...flow, progress: { phase: "signing", hash: null } });
    let signed: Transaction;
    try {
      signed = await signVaultCall(prepared.transaction, address);
    } catch (e) {
      setFlow({ step: "idle" });
      setResult({ tone: "error", message: messageOf(e), hash: null });
      return;
    }
    const hash = transactionHash(signed);
    let outcome: SendOutcome;
    try {
      outcome = await sendVaultCall(signed, address, {
        onPhase: (phase) => setFlow({ ...flow, progress: { phase, hash } }),
      });
    } catch (e) {
      finish({ tone: "error", message: messageOf(e), hash: null });
      return;
    }
    if (outcome.kind === "success") {
      refreshVaultOnchainState(outcome.ledger);
      // Step 2: the withdrawal itself, with its own check view.
      await reviewAllShares("redeemInKind", { note: trustlineText.done(code), noteTone: "info", title: txPreviewText.stepTwo });
    } else if (outcome.kind === "expired") {
      finish({ tone: "error", message: submissionErrorText.expired, hash: null });
    } else if (outcome.kind === "unknown") {
      finish({ tone: "info", message: txStatusText.resultUnknown, hash });
    } else {
      const codes = outcome.operationCodes;
      const message = codes.includes("opTooManySubentries")
        ? trustlineText.tooManyEntries
        : codes.includes("changeTrustLowReserve")
          ? trustlineText.lowReserveRefused(code)
          : trustlineText.failed(code);
      finish({ tone: "error", message, hash }, outcome.ledger);
    }
  };

  const confirmedText = (preview: VaultCallPreview, caller: string, found: SuccessfulTransaction) => {
    if (preview.action === "redeemAll") {
      const paid = returnedAmount(found);
      return paid != null ? txStatusText.withdrawConfirmed(formatUnits(paid, decimals), symbol) : txStatusText.confirmed;
    }
    if (preview.action === "redeemInKind") {
      const payouts = decodePayouts(returnedValue(found));
      const words = payouts ? payoutWords(payouts, payoutAssets) : null;
      return words ? txStatusText.inKindConfirmed(words) : txStatusText.confirmed;
    }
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

  // `skipInvite`: the customer sends the deposit with no invitation, after a refusal.
  const handleContinue = async (skipInvite = false) => {
    if (flow.step !== "preview" || !address) return;
    const { call, request, title } = flow;
    const { action } = call.preview;
    const invite = flow.invite ?? null;
    if (Date.now() / 1000 > call.preview.validUntil - MIN_SECONDS_TO_SIGN) {
      await review(action, request, { note: txPreviewText.refreshed, title, invite: skipInvite ? null : undefined });
      return;
    }

    // First deposit with an invite code: the wallet signs the invitation, then the deposit.
    // A deposit never starts while the customer does not know what happened to the invitation.
    let acceptedCode: string | null = null;
    if (invite && invite.kind !== "unknown" && !skipInvite) {
      const { code } = invite;
      setFlow({
        step: "running",
        call,
        request,
        title,
        note: null,
        invite: { kind: "accept", code },
        progress: { phase: "invitation", hash: null },
      });
      const answer = await acceptInvitation(config.contractId, address, code);
      if (!answer.ok) {
        setFlow({ step: "preview", call, request, title, note: null, invite: { kind: "refused", code, reason: answer.text } });
        return;
      }
      acceptedCode = code;
      onInviteSettled();
      // The signature took time. A preview near its end is built again, and the next click signs it.
      if (Date.now() / 1000 > call.preview.validUntil - MIN_SECONDS_TO_SIGN) {
        await review(action, request, { note: inviteStepText.accepted(code), noteTone: "info", title, invite: null });
        return;
      }
    }

    setFlow({ step: "running", call, request, title, note: null, progress: { phase: "signing", hash: null } });
    let signed: Transaction;
    try {
      signed = await signVaultCall(call.transaction, address);
    } catch (e) {
      if (acceptedCode) {
        // The invitation is accepted and the deposit is not signed: the check view stays open.
        setFlow({
          step: "preview",
          call,
          request,
          title,
          note: inviteStepText.accepted(acceptedCode),
          noteTone: "info",
          invite: null,
        });
        return;
      }
      setFlow({ step: "idle" });
      setResult({ tone: "error", message: messageOf(e), hash: null });
      return;
    }

    const hash = transactionHash(signed);
    let outcome: SendOutcome;
    try {
      outcome = await sendVaultCall(signed, address, {
        onPhase: (phase) => setFlow({ step: "running", call, request, title, note: null, progress: { phase, hash } }),
      });
    } catch (e) {
      finish({ tone: "error", message: messageOf(e), hash: null });
      return;
    }

    if (outcome.kind === "success") {
      setInputAmount("");
      // After a deposit the wallet holds shares, so the invite code of the link cannot apply any more.
      if (action === "deposit" && inviteCode) onInviteSettled();
      // tx -> indexer cron -> API poll takes up to ~45s; burst-refresh so the
      // dashboard picks the new snapshot up as soon as the indexer writes it.
      refreshVaultDataAfterTx();
      finish({ tone: "success", message: confirmedText(call.preview, address, outcome.found), hash }, outcome.ledger);
    } else if (outcome.kind === "expired") {
      finish({ tone: "error", message: submissionErrorText.expired, hash: null });
    } else if (outcome.kind === "unknown") {
      finish({ tone: "info", message: txStatusText.resultUnknown, hash });
    } else if (outcome.error?.kind === "contract") {
      finish({ tone: "error", message: vaultErrorText(outcome.error, "ledger", action, request), hash }, outcome.ledger);
    } else {
      // No contract error in the result: a new simulation tells a changed state from a refusal.
      try {
        const fresh = await buildVaultCall(action, request);
        setFlow({ step: "preview", call: fresh, request, title, note: retryNoteText(outcome.error) });
        refreshVaultOnchainState();
      } catch (e) {
        const refused = e instanceof VaultCallError && e.kind === "refused";
        finish({
          tone: "error",
          message: refused
            ? `${messageOf(e)} ${contractErrorText.feeCharged}`
            : notAppliedText(outcome.error),
          hash,
        });
      }
    }
  };

  return (
    <div className="flex w-full grow flex-col gap-2 rounded-[20px] bg-neutral-900 p-5 pb-6 sm:grow-0">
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
          {transferFormText.depositTab}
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
          {transferFormText.withdrawTab}
        </Button>
      </div>

      <div className={`flex-col gap-4 mt-4 ${reviewing ? "hidden" : "flex"}`}>
        <p className="text-sm text-gray-400">
          {isDeposit
            ? ui.deposit === "closed"
              ? ui.depositReasonShown
                ? transferFormText.depositsClosedSeeNotice
                : transferFormText.depositsClosed
              : transferFormText.depositIntro
            : ui.withdraw === "closed"
              ? transferFormText.withdrawalsWait
              : transferFormText.withdrawIntro}
        </p>

        {/* Input: one box with the amount and the asset, in the same form as the check view. */}
        <div className="flex flex-col gap-2">
          <div className="rounded-2xl border border-[#2a3142] bg-[#2a3142]/40 px-4 py-3 transition-colors focus-within:border-[#4571F4]">
            <div className="flex min-h-[22px] items-center justify-between gap-3">
              <label htmlFor="transfer-amount" className="text-xs text-gray-400">
                {transferFormText.amountLabel}
              </label>
              {connected && !isDeposit && exits.redeemAll && ui.withdraw !== "closed" && (
                <button
                  onClick={handleWithdrawAll}
                  disabled={busy}
                  className="rounded-full bg-[#2a3142] px-2.5 py-0.5 text-[11px] text-gray-300 transition-colors hover:bg-[#343c52]"
                >
                  {transferFormText.withdrawAll}
                </button>
              )}
              {connected && isDeposit && maxDeposit != null && (
                <button
                  onClick={() => setInputAmount(unitsToText(maxDeposit, decimals))}
                  disabled={busy}
                  className="rounded-full bg-[#2a3142] px-2.5 py-0.5 text-[11px] text-gray-300 transition-colors hover:bg-[#343c52]"
                >
                  {transferFormText.maxDeposit(formatUnits(maxDeposit, decimals), symbol)}
                </button>
              )}
            </div>
            <div className="mt-1 flex items-center justify-between gap-3">
              <Input
                id="transfer-amount"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                className="h-auto w-full min-w-0 rounded-none border-0 bg-transparent p-0 text-2xl font-semibold text-gray-100 placeholder:text-neutral-500 focus-visible:ring-0 focus-visible:ring-offset-0"
                placeholder={transferFormText.amountPlaceholder}
                value={inputAmount}
                disabled={busy}
                onChange={(e) => setInputAmount(e.target.value)}
              />
              <span className="flex shrink-0 items-center gap-2">
                <Image src={config.asset.icon} alt="" width={24} height={24} />
                <span className="text-sm font-medium text-gray-100">{symbol}</span>
              </span>
            </div>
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

        {/* The exit in the assets that the vault holds, when a simulation says what it pays. */}
        {connected && !isDeposit && offer.payouts && safeAsset && ui.inKind !== "closed" && (
          <ExitInKindOffer
            stopped={exits.stopped}
            value={exits.value}
            vaultHeld={exits.vaultHeld}
            available={available}
            payouts={offer.payouts}
            payoutAssets={payoutAssets}
            symbol={symbol}
            safeSymbol={safeSymbol}
            decimals={decimals}
            access={offer.access ?? "ready"}
            disabled={busy}
            onStart={() => void handleExitInKind()}
          />
        )}

        {/* A wallet with no testnet XLM cannot deposit: offer the faucet. */}
        {TestnetFaucetButton && connected && address && isDeposit && !walletFunded && (
          <TestnetFaucetButton address={address} funding={funding} onFundingChange={onFundingChange} />
        )}
        {!TestnetFaucetButton && connected && isDeposit && !walletFunded && (
          <p className="rounded-xl bg-[#2a3142]/60 p-3 text-xs leading-5 text-gray-300">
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
      <div className={reviewing ? "hidden" : "grow h-[60px]"} />

      {(flow.step === "preview" || flow.step === "running") && (
        <TxPreviewPanel
          preview={flow.call.preview}
          symbol={symbol}
          icon={config.asset.icon}
          vaultName={config.name}
          decimals={decimals}
          shareDecimals={config.shareDecimals}
          payoutAssets={payoutAssets}
          title={flow.title}
          note={flow.step === "preview" ? flow.note : null}
          noteTone={flow.noteTone}
          invite={flow.invite ?? null}
          progress={flow.step === "running" ? flow.progress : null}
          onContinue={() => void handleContinue()}
          onSkipInvite={() => void handleContinue(true)}
          onBack={() => setFlow({ step: "idle" })}
        />
      )}

      {flow.step === "trustline" && (
        <TrustlineStep
          preview={flow.prepared.preview}
          safeIcon={config.safeIcon}
          problem={flow.problem}
          progress={flow.progress}
          onContinue={() => void handleTrustlineContinue()}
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
          {transferFormText.connect}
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
  // Enough rows that the last trades are in the window: a quiet keeper writes
  // one "hold" row per cycle.
  const runs = useStrategyRuns(vaultConfig?.contractId ?? "", 20, true);
  const latestRuns = useStrategyRuns(vaultConfig?.contractId ?? "", 1);

  // Position, limits and vault state come from the chain. The indexer serves history.
  const onchain = useVaultOnchainState(vaultConfig, address);
  const indexerUp = useIndexerReachable();
  const ui = vaultUiState({
    vaultId: vaultConfig?.contractId ?? "",
    state: onchain.snapshot?.state ?? null,
    maxDeposit: onchain.snapshot?.position?.maxDeposit ?? null,
    indexerReachable: indexerUp,
  });
  const depositCap = onchain.snapshot?.state.depositCap;

  const [activeTab, setActiveTab] = useState<ContentTab>("VaultPerformance");
  // The invite code of the link, for the invite card and for the first deposit.
  const [inviteCode, setInviteCode] = usePendingReferral();
  const [inviteVersion, setInviteVersion] = useState(0);
  const settleInvite = () => {
    setInviteCode(null);
    try {
      window.localStorage.removeItem(refStorageKey());
    } catch {
      // a browser that refuses storage still works
    }
    setInviteVersion((version) => version + 1);
  };

  if (!vaultConfig) {
    const known = getNetworkConfig().vaults[0];
    return (
      <div className="p-8 text-center">
        <h1 className="text-2xl font-bold">{vaultPageText.notFoundTitle}</h1>
        <p className="text-gray-400 mt-2">
          {known ? vaultPageText.notFoundBody : vaultPageText.notFoundBodyNoVault}
        </p>
        {known && (
          <Link href={`/vaults/${known.vaultId}`} className="inline-block mt-4 underline">
            {vaultPageText.openVault}
          </Link>
        )}
      </div>
    );
  }

  if (onchain.identityProblem) {
    return <ConfigErrorScreen problems={[onchain.identityProblem]} />;
  }

  return (
    <div>
      <h1 className="text-2xl font-bold">{vaultConfig.name}</h1>
      <p className="mt-1 max-w-3xl text-gray-400">{vaultConfig.description}</p>

      {/* Tabs */}
      <div className="flex mt-4">
        <ToggleGroup
          type="single"
          value={activeTab}
          onValueChange={(v) => v && setActiveTab(v as ContentTab)}
        >
          {CONTENT_TAB_OPTIONS.map((opt) => (
            <ToggleGroupItem
              key={opt.value}
              value={opt.value}
              className="rounded-full px-4 text-gray-400 data-[state=on]:bg-neutral-900 data-[state=on]:text-gray-100"
            >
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
            runs={runs}
            latestRun={latestRuns[0] ?? null}
            onchain={onchain}
            indexerUp={indexerUp}
            inviteCode={inviteCode}
            inviteVersion={inviteVersion}
          />
        )}
        {activeTab === "UserPerformance" && (
          <UserPerformancePanel config={vaultConfig} position={position} onchain={onchain} />
        )}

        {/* On a phone the form comes right after the stats card (order-2). One form in the page. */}
        <div className="order-2 w-full md:order-none md:max-w-[400px]">
          <VaultStateBanner
            ui={ui}
            symbol={vaultConfig.asset.symbol}
            safeSymbol={vaultConfig.safeSymbol}
            depositCap={depositCap?.ok ? formatUnits(depositCap.value, vaultConfig.asset.decimals) : null}
          />
          <DepositWithdrawForm
            config={vaultConfig}
            onchain={onchain}
            ui={ui}
            inviteCode={inviteCode}
            onInviteSettled={settleInvite}
          />
        </div>
      </div>
    </div>
  );
}
