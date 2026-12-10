import {
  contractErrorText,
  errorOriginText,
  keeperErrorText,
  keeperRunText,
  submissionErrorText,
  txStatusText,
} from "@/content/customerText";
import { isOutsideFootprint, type RaisedError } from "@/lib/contractErrorOrigin";
import { shortAddress } from "@/lib/format";

/** The contract that raised an error. The vault and the asset contract share the codes 10 to 15. */
export type ErrorOrigin = "vault" | "asset" | "adapter" | "soroswap" | "aquarius";

type CustomerError =
  | "invalidAmount"
  | "overPosition"
  | "priceFeed"
  | "noPriceHistory"
  | "floorReached"
  | "depositCap"
  | "paused"
  | "balance"
  | "trustline";

export interface ErrorRow {
  origin: ErrorOrigin;
  code: number;
  /** The name in the source of the contract. */
  name: string;
  /** Not in vault v3 on testnet: the contract source after v3, or plan Appendix A2. */
  v4?: true;
  customer?: CustomerError;
}

function rows(origin: ErrorOrigin, list: [number, string, CustomerError?, "v4"?][]): ErrorRow[] {
  return list.map(([code, name, customer, v4]) => ({
    origin,
    code,
    name,
    ...(customer ? { customer } : {}),
    ...(v4 ? { v4: true as const } : {}),
  }));
}

export const CONTRACT_ERRORS: readonly ErrorRow[] = [
  // contracts/strategy-vault/src/errors.rs, and the codes that plan Appendix A2 adds.
  ...rows("vault", [
    [10, "InvalidDepositAmount", "invalidAmount"],
    [11, "InvalidWithdrawAmount", "invalidAmount"],
    [12, "InsufficientShares", "overPosition"],
    [13, "InvalidMintAmount", "invalidAmount"],
    [14, "InvalidRedeemAmount", "invalidAmount"],
    [15, "InsufficientAllowance"],
    [16, "InsufficientBalance", "overPosition"],
    [20, "UnauthorizedOperator"],
    [21, "TokenNotAllowed"],
    [22, "TradeSizeExceeded"],
    [23, "CooldownNotElapsed"],
    [24, "SlippageExceeded"],
    [25, "UnauthorizedGuardian"],
    [26, "NonceMismatch"],
    [27, "DeadlineExpired"],
    [28, "FloorBreached"],
    [29, "RouterNotAllowed"],
    [30, "MathOverflow"],
    [31, "AlreadyInitialized"],
    [32, "InvalidConfig", undefined, "v4"],
    [33, "ImmutableConfig", undefined, "v4"],
    [34, "TokenStillHeld", undefined, "v4"],
    [35, "NoPendingAdmin", undefined, "v4"],
    [36, "CodeLocked", undefined, "v4"],
    [40, "OracleStale", "priceFeed"],
    [41, "OracleDeviation", "priceFeed"],
    [42, "PriceUnavailable", "priceFeed"],
    [43, "SlippageCapExceeded"],
    [44, "StrategyStopped", "floorReached"],
    [45, "EpochNotStarted"],
    [46, "EpochActive"],
    [47, "StrategyNotStopped"],
    [48, "RestartTooEarly", undefined, "v4"],
    [49, "DepositCapExceeded", "depositCap", "v4"],
    [50, "NoShares", undefined, "v4"],
    [51, "NoPriceHistory", "noPriceHistory", "v4"],
    // The pausable module of stellar-contract-utils 0.8.0 raises these inside the vault.
    [1000, "EnforcedPause", "paused"],
    [1001, "ExpectedPause"],
  ]),
  // Stellar asset contract: soroban-env-host builtin_contracts/contract_error.rs.
  ...rows("asset", [
    [2, "OperationNotSupportedError"],
    [3, "AlreadyInitializedError"],
    [4, "UnauthorizedError"],
    [5, "AuthenticationError"],
    [6, "AccountMissingError"],
    [7, "AccountIsNotClassic"],
    [8, "NegativeAmountError"],
    [9, "AllowanceError"],
    [10, "BalanceError", "balance"],
    [11, "BalanceDeauthorizedError"],
    [12, "OverflowError"],
    [13, "TrustlineMissingError", "trustline"],
    [14, "InsufficientAccountReserve"],
    [15, "TooManyAccountSubentries"],
  ]),
  // contracts/aquarius-adapter/src/lib.rs.
  ...rows("adapter", [
    [7001, "InvalidAmount"],
    [7002, "SameToken"],
    [7003, "TokenNotInPool"],
    [7004, "InvalidPool"],
  ]),
  // The venue codes that a vault trade can meet. Both adapters ask the venue for a minimum
  // output of 0 and set the deadline in the same ledger, so the slippage and deadline codes
  // of the venues cannot come.
  ...rows("soroswap", [[205, "PairDoesNotExist"]]),
  ...rows("aquarius", [[206, "SwapKilled"]]),
];

export function findErrorRow(origin: ErrorOrigin, code: number): ErrorRow | undefined {
  return CONTRACT_ERRORS.find((row) => row.origin === origin && row.code === code);
}

/** The row of a code with no known origin: only a code that one row alone has gives a row. */
export function uniqueErrorRow(code: number): ErrorRow | undefined {
  const found = CONTRACT_ERRORS.filter((row) => row.code === code);
  return found.length === 1 ? found[0] : undefined;
}

/** The contracts that a deposit or a withdrawal calls. */
export interface KnownContracts {
  vault: string;
  /** The Stellar asset contract of the base asset (native XLM). */
  baseAsset: string;
  baseSymbol: string;
  /** The contract of the safe asset, which an exit in kind pays. */
  safeAsset?: string;
  safeSymbol?: string;
}

export function errorOrigin(contractId: string | null, known: KnownContracts): ErrorOrigin | null {
  if (contractId === known.vault) return "vault";
  if (contractId === known.baseAsset) return "asset";
  if (known.safeAsset && contractId === known.safeAsset) return "asset";
  return null;
}

/** The symbol of the asset contract that raised an error. */
function assetSymbol(contractId: string | null, known: KnownContracts): string | null {
  if (known.safeAsset && contractId === known.safeAsset) return known.safeSymbol ?? null;
  return known.baseSymbol;
}

function originName(origin: ErrorOrigin, assetSymbol: string | null): string {
  switch (origin) {
    case "vault":
      return errorOriginText.vault;
    case "asset":
      return errorOriginText.asset(assetSymbol);
    case "adapter":
      return errorOriginText.adapter;
    case "soroswap":
    case "aquarius":
      return errorOriginText.venue;
  }
}

/** The words in brackets of an unknown error, e.g. "vault error 30" or "contract CB3T...OV2F error 5". */
export function errorReason(error: RaisedError, known: KnownContracts): string {
  if (error.kind === "host") return errorOriginText.reason(error.type, error.code);
  const origin = errorOrigin(error.contractId, known);
  const name = origin
    ? originName(origin, assetSymbol(error.contractId, known))
    : errorOriginText.contract(error.contractId ? shortAddress(error.contractId) : null);
  return errorOriginText.reason(name, error.code);
}

export interface ErrorTextContext {
  action: "deposit" | "withdraw";
  symbol: string;
  /** The amount that the wallet can withdraw now, formatted. */
  available?: string | null;
  /** The room under the deposit limit, formatted. */
  roomLeft?: string | null;
}

/** Which asset contract raised the error, for the texts that name the asset. */
type RaisingAsset = { side: "base" | "safe" | "other"; symbol: string | null };

/** The customer text of a row, or null when the text does not fit the action. */
function customerText(key: CustomerError, context: ErrorTextContext, asset: RaisingAsset): string | null {
  const deposit = context.action === "deposit";
  switch (key) {
    case "invalidAmount":
      return contractErrorText.invalidAmount;
    case "overPosition":
      return contractErrorText.overPosition;
    case "priceFeed":
      return contractErrorText.priceFeed;
    case "noPriceHistory":
      return deposit ? contractErrorText.noPriceHistory : null;
    case "floorReached":
      return deposit ? contractErrorText.floorReached : null;
    case "depositCap":
      return deposit ? contractErrorText.depositCap(context.roomLeft ?? null, context.symbol) : null;
    case "paused":
      return deposit ? contractErrorText.paused : null;
    case "balance":
      if (asset.side !== "base") return null;
      return deposit
        ? contractErrorText.walletShortOfXlm
        : contractErrorText.vaultShortOfXlm(context.available ?? null, context.symbol);
    case "trustline":
      return asset.side === "safe" && asset.symbol ? contractErrorText.trustlineMissing(asset.symbol) : null;
  }
}

/**
 * The customer text for a vault call that failed. "simulation": nothing was sent.
 * "ledger": the transaction is in a ledger with the result FAILED, so the fee was charged.
 */
export function vaultCallErrorText(
  error: RaisedError | null,
  stage: "simulation" | "ledger",
  known: KnownContracts,
  context: ErrorTextContext
): string {
  if (error?.kind === "contract") {
    const origin = errorOrigin(error.contractId, known);
    const row = origin ? findErrorRow(origin, error.code) : undefined;
    const asset: RaisingAsset =
      error.contractId === known.baseAsset
        ? { side: "base", symbol: known.baseSymbol }
        : known.safeAsset && error.contractId === known.safeAsset
          ? { side: "safe", symbol: known.safeSymbol ?? null }
          : { side: "other", symbol: null };
    const text = row?.customer ? customerText(row.customer, context, asset) : null;
    if (text) return stage === "ledger" ? `${text} ${contractErrorText.feeCharged}` : text;
  }
  const reason = error ? errorReason(error, known) : null;
  return stage === "ledger"
    ? contractErrorText.unknownInLedger(reason)
    : contractErrorText.unknownBeforeSigning(reason);
}

// A vault call in a ledger with no contract error. The first text shows over a new preview,
// the second when no new preview could be prepared.
export function retryNoteText(error: RaisedError | null): string {
  return isOutsideFootprint(error) ? txStatusText.priceDataChanged : txStatusText.staleState;
}

export function notAppliedText(error: RaisedError | null): string {
  return isOutsideFootprint(error)
    ? txStatusText.priceDataChangedStartAgain
    : contractErrorText.unknownInLedger(null);
}

/**
 * The customer text for a transaction that the network refused when the app sent it (status
 * ERROR). Such a transaction is in no ledger, so no fee was charged. The caller handles txBadAuth.
 */
export function submissionRefusalText(resultCode: string | null): string {
  switch (resultCode) {
    case "txBadSeq":
      return submissionErrorText.badSequence;
    case "txInsufficientFee":
      return submissionErrorText.feeTooLow;
    case "txInsufficientBalance":
      return submissionErrorText.walletShortOfFee;
    case "txTooLate":
      return submissionErrorText.expired;
    default:
      return submissionErrorText.other(resultCode);
  }
}

const KEEPER_LABELS: Partial<Record<ErrorOrigin, Record<number, string>>> = {
  vault: keeperErrorText.vault,
  asset: keeperErrorText.asset,
  adapter: keeperErrorText.adapter,
};

/**
 * The result cell of a keeper run. The indexer gives the code and not the contract, so a code
 * gets a label only when one row alone has it. With an origin, the row of that origin is used.
 */
export function keeperRunResult(
  status: string,
  errorCode: number | null,
  origin: ErrorOrigin | null = null
): string {
  const statusText = Object.hasOwn(keeperRunText.status, status)
    ? keeperRunText.status[status]
    : keeperRunText.otherStatus;
  if (errorCode == null) return statusText;
  const row = origin ? findErrorRow(origin, errorCode) : uniqueErrorRow(errorCode);
  if (row && (row.origin === "soroswap" || row.origin === "aquarius") && status === "rejected") {
    return keeperRunText.refusedByVenue(errorCode);
  }
  const label = row ? KEEPER_LABELS[row.origin]?.[errorCode] : undefined;
  const reason =
    label ??
    keeperErrorText.unknown(
      row
        ? errorOriginText.reason(originName(row.origin, null), errorCode)
        : errorOriginText.codeOnly(errorCode)
    );
  return keeperRunText.withReason(statusText, reason);
}
