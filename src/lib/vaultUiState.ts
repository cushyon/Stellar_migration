import type { Read, VaultStateRead } from "@/services/vaultReads";
import { isStopped } from "./vaultExitOptions";

/**
 * The vault states that the page names, in the order of the page: the first one is the most
 * important. Each one has one notice.
 */
export type VaultNotice =
  | "priceFeedAll"
  | "stopped"
  | "paused"
  | "noEpoch"
  | "depositsClosedByTeam"
  | "capFull"
  | "priceFeedDeposits"
  | "indexerDown";

/** "unknown" until the reads answer: the page then lets the simulation decide. */
export type ActionState = "open" | "closed" | "unknown";

export interface VaultUiState {
  notices: VaultNotice[];
  deposit: ActionState;
  /** The exit in XLM: withdraw and redeem. */
  withdraw: ActionState;
  /** The exit in the assets that the vault holds: redeem_in_kind. */
  inKind: ActionState;
  /** True when a notice on the page says why deposits are closed. */
  depositReasonShown: boolean;
}

export interface VaultUiInput {
  vaultId: string;
  /** Null until the first batch of reads answers. */
  state: VaultStateRead | null;
  /** `max_deposit` of the wallet. Null with no wallet. */
  maxDeposit: Read<bigint> | null;
  /** Null until the indexer answered or failed once. */
  indexerReachable: boolean | null;
}

const ZERO = BigInt(0);

// Vault errors OracleStale, OracleDeviation and PriceUnavailable: no usable price.
const NO_PRICE = [40, 41, 42];
// NoPriceHistory (v4): a deposit needs enough price records, an exit does not.
const NO_PRICE_HISTORY = 51;

function refusedBy(read: Read<unknown> | null, vaultId: string, codes: number[]): boolean {
  if (!read || read.ok || read.failure.kind !== "refused") return false;
  const { error } = read.failure;
  return error.kind === "contract" && error.contractId === vaultId && codes.includes(error.code);
}

// The notices that close deposits.
const CLOSES_DEPOSITS: VaultNotice[] = [
  "priceFeedAll",
  "stopped",
  "paused",
  "depositsClosedByTeam",
  "capFull",
  "priceFeedDeposits",
];

/**
 * The notices of the page and the actions that work, from the onchain reads and the indexer.
 * Pure: no read here. The rules follow the state table of the v4 contract: a pause stops
 * deposits only; each exit works when stopped; with no price, v4 refuses deposits and exits.
 */
export function vaultUiState({ vaultId, state, maxDeposit, indexerReachable }: VaultUiInput): VaultUiState {
  const notices: VaultNotice[] = [];
  if (state) {
    // The value read needs a price. When it fails for that reason, no deposit and no exit passes.
    const priceFeedAll = refusedBy(state.totalAssets, vaultId, NO_PRICE);
    const stopped = isStopped(state);
    const paused = state.paused.ok && state.paused.value;
    const noEpoch = !stopped && state.epoch.ok && !state.epoch.value.active;
    const cap = state.depositCap.ok ? state.depositCap.value : null;
    const closedByTeam = cap != null && cap === ZERO;
    const capFull = cap != null && cap > ZERO && state.totalAssets.ok && state.totalAssets.value >= cap;
    // The value reads pass, but a read that a deposit also needs fails on the price.
    const priceFeedDeposits =
      !priceFeedAll &&
      (refusedBy(state.strategyStopped, vaultId, [...NO_PRICE, NO_PRICE_HISTORY]) ||
        refusedBy(maxDeposit, vaultId, [...NO_PRICE, NO_PRICE_HISTORY]));

    if (priceFeedAll) notices.push("priceFeedAll");
    if (stopped) notices.push("stopped");
    if (paused) notices.push("paused");
    if (noEpoch) notices.push("noEpoch");
    if (closedByTeam) notices.push("depositsClosedByTeam");
    if (capFull) notices.push("capFull");
    if (priceFeedDeposits) notices.push("priceFeedDeposits");
  }
  if (indexerReachable === false) notices.push("indexerDown");

  const depositReasonShown = notices.some((notice) => CLOSES_DEPOSITS.includes(notice));
  const walletRoom = maxDeposit?.ok ? maxDeposit.value : null;
  const deposit: ActionState = depositReasonShown || walletRoom === ZERO ? "closed" : state ? "open" : "unknown";
  const exit: ActionState = !state ? "unknown" : notices.includes("priceFeedAll") ? "closed" : "open";
  return { notices, deposit, withdraw: exit, inKind: exit, depositReasonShown };
}
