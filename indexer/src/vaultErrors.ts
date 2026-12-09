/// The error codes of the vault. Codes 10 to 51 are the enum `VaultError` of
/// contracts/strategy-vault/src/errors.rs. Codes 1000 and 1001 come from the
/// pausable module of OpenZeppelin `stellar-contract-utils`. A test compares this
/// table with errors.rs, so a new code of the contract fails the test until it is here.
/// Vault v3 has the same codes with the same names, except the codes that v4 adds.
export const VAULT_ERRORS: Readonly<Record<number, string>> = {
  10: "InvalidDepositAmount",
  11: "InvalidWithdrawAmount",
  12: "InsufficientShares",
  13: "InvalidMintAmount",
  14: "InvalidRedeemAmount",
  15: "InsufficientAllowance",
  16: "InsufficientBalance",
  20: "UnauthorizedOperator",
  21: "TokenNotAllowed",
  22: "TradeSizeExceeded",
  23: "CooldownNotElapsed",
  24: "SlippageExceeded",
  25: "UnauthorizedGuardian",
  26: "NonceMismatch",
  27: "DeadlineExpired",
  28: "FloorBreached",
  29: "RouterNotAllowed",
  30: "MathOverflow",
  31: "AlreadyInitialized",
  32: "InvalidConfig",
  33: "ImmutableConfig",
  34: "TokenStillHeld",
  35: "NoPendingAdmin",
  36: "CodeLocked",
  40: "OracleStale",
  41: "OracleDeviation",
  42: "PriceUnavailable",
  43: "SlippageCapExceeded",
  44: "StrategyStopped",
  45: "EpochNotStarted",
  46: "EpochActive",
  47: "StrategyNotStopped",
  48: "RestartTooEarly",
  49: "DepositCapExceeded",
  50: "NoShares",
  51: "NoPriceHistory",
  1000: "EnforcedPause",
  1001: "ExpectedPause",
};

/// The codes of the pausable module. They are not in errors.rs.
export const PAUSABLE_CODES: readonly number[] = [1000, 1001];

/// A strict price view refuses the price with one of these codes: the price is
/// outside the limit of its reference (41), or it has too few recent records (51).
/// On vault v4 a trade into the safe asset can still go (de_risk_state).
export const PRICE_CHECK_CODES: readonly number[] = [41, 51];

/// Error code of a contract revert, for example `Error(Contract, #26)` -> 26.
export function contractErrorCode(message: string): number | null {
  const match = /Error\(Contract, #(\d+)\)/.exec(message);
  return match ? Number(match[1]) : null;
}

/// The name and the code, as "OracleDeviation (41)". A code that is not in the table: "error 99".
export function describeVaultError(code: number | null): string {
  if (code === null) return "no error code";
  const name = VAULT_ERRORS[code];
  return name ? `${name} (${code})` : `error ${code}`;
}

/// True when the code says that the strict price check refused the price.
export function isPriceCheckCode(code: number | null): boolean {
  return code !== null && PRICE_CHECK_CODES.includes(code);
}

/// A contract call that did not go through. `submitted` says whether the
/// transaction reached the network: after that point the trade may be onchain,
/// so a caller must never report it as rejected.
export class ContractCallError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly submitted: boolean,
    readonly hash?: string
  ) {
    super(message);
    this.name = "ContractCallError";
  }
}
