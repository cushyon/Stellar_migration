import { Address, type xdr } from "@stellar/stellar-sdk";
import { errorSummary } from "./cycle.js";
import { contractErrorCode } from "./vaultErrors.js";

/// The scale of the prices and of the share values that the vault returns (14 decimals).
export const PRICE_SCALE = 100_000_000_000_000n;

/// The vault code that the service talks to. "v4" has the stop latch, `record_stop`
/// and `de_risk_state`. The service calls a v4 entry point only on a "v4" vault.
export type VaultInterface = "v3" | "v4";

/// A read of the vault gave a value that the service cannot use.
export class VaultReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultReadError";
  }
}

/// The config fields that the service reads. The other fields stay in the object.
export interface VaultConfig {
  safe_asset: string;
  max_trade_size: bigint;
  cooldown_period: bigint;
  floor_bps: number;
  lockin_bps: number;
  max_slippage_bps: number;
  [field: string]: unknown;
}

const CONFIG_FIELDS: readonly [string, "address" | "bigint" | "number"][] = [
  ["safe_asset", "address"],
  ["max_trade_size", "bigint"],
  ["cooldown_period", "bigint"],
  ["floor_bps", "number"],
  ["lockin_bps", "number"],
  ["max_slippage_bps", "number"],
];

function fieldFault(value: unknown, kind: "address" | "bigint" | "number" | "boolean"): boolean {
  if (kind === "address") return typeof value !== "string" || value.length !== 56;
  if (kind === "number") return typeof value !== "number" || !Number.isInteger(value);
  return typeof value !== kind;
}

/// Check the fields that the service reads, by name and by type. A field that the
/// service does not know stays. Throws one error that names each bad field.
function checkFields<T>(what: string, raw: unknown, fields: readonly (readonly [string, string])[]): T {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new VaultReadError(`${what}: the vault answer is not a struct`);
  }
  const record = raw as Record<string, unknown>;
  const bad = fields
    .filter(([name, kind]) => !(name in record) || fieldFault(record[name], kind as "number"))
    .map(([name]) => (name in record ? `${name} (wrong type)` : `${name} (missing)`));
  if (bad.length > 0) throw new VaultReadError(`${what}: ${bad.join(", ")}`);
  return record as T;
}

/// The answer of `get_config`, checked by field name. v3 and v4 have these fields.
export function parseVaultConfig(raw: unknown): VaultConfig {
  return checkFields<VaultConfig>("get_config", raw, CONFIG_FIELDS);
}

export interface EpochState {
  initial: bigint;
  hwm: bigint;
  floor: bigint;
  active: boolean;
  /// Ledger time of the recorded stop, 0 when not stopped. Null on vault v3, which has no latch.
  stoppedAt: bigint | null;
}

/// The answer of `get_epoch`. Vault v4 adds the field `stopped_at`.
export function parseEpoch(raw: unknown): EpochState {
  const record = checkFields<Record<string, unknown>>("get_epoch", raw, [
    ["initial", "bigint"],
    ["hwm", "bigint"],
    ["floor", "bigint"],
    ["active", "boolean"],
  ]);
  let stoppedAt: bigint | null = null;
  if ("stopped_at" in record) {
    if (typeof record.stopped_at !== "bigint") throw new VaultReadError("get_epoch: stopped_at (wrong type)");
    stoppedAt = record.stopped_at;
  }
  return {
    initial: record.initial as bigint,
    hwm: record.hwm as bigint,
    floor: record.floor as bigint,
    active: record.active as boolean,
    stoppedAt,
  };
}

/// The interface comes from the epoch struct, which the service reads in each cycle:
/// only vault v4 has `stopped_at`. A v4 vault returns it also after an upgrade from v3.
/// So an upgrade shows in the next cycle, with no extra read and no probe call.
export function vaultInterfaceOf(epoch: EpochState): VaultInterface {
  return epoch.stoppedAt === null ? "v3" : "v4";
}

/// The answer of the v4 view `de_risk_state`: the values of a trade into the safe
/// asset, under the price rule of that trade.
export interface DeRiskState {
  /// Base units.
  nav: bigint;
  /// Share value in the safe asset, scaled by 10^14.
  shareValue: bigint;
  floor: bigint;
  stopped: boolean;
  stoppedAt: bigint;
  /// Base units for one unit of the safe asset, scaled by 10^14.
  safePrice: bigint;
  /// True when each price of the answer is inside the limit of its reference.
  checked: boolean;
}

export function parseDeRiskState(raw: unknown): DeRiskState {
  const record = checkFields<Record<string, unknown>>("de_risk_state", raw, [
    ["nav", "bigint"],
    ["share_value", "bigint"],
    ["floor", "bigint"],
    ["stopped", "boolean"],
    ["stopped_at", "bigint"],
    ["safe_price", "bigint"],
    ["checked", "boolean"],
  ]);
  return {
    nav: record.nav as bigint,
    shareValue: record.share_value as bigint,
    floor: record.floor as bigint,
    stopped: record.stopped as boolean,
    stoppedAt: record.stopped_at as bigint,
    safePrice: record.safe_price as bigint,
    checked: record.checked as boolean,
  };
}

/// A read of the chain, and a supply-consistent group of reads (see `readWithSupply` in stellar.ts).
export interface VaultReads {
  read(contractId: string, method: string, args?: xdr.ScVal[]): Promise<unknown>;
  withSupply<T>(vault: string, reads: () => Promise<T>): Promise<{ supply: bigint; value: T }>;
}

/// The result of the reads that need the oracle.
export interface OracleRead {
  ok: boolean;
  /// The contract error code of the failed read, or null.
  code: number | null;
  /// One short line, for the log and the alert. Null when the reads passed.
  reason: string | null;
}

export interface VaultState {
  vault: string;
  vaultInterface: VaultInterface;
  config: VaultConfig;
  epoch: EpochState;
  paused: boolean;
  supply: bigint;
  /// `total_assets`, base units. 0 when the oracle read failed.
  nav: bigint;
  /// `share_value_safe`, scaled by 10^14. 0 when the oracle read failed.
  valueScaled: bigint;
  /// The base asset balance of the vault.
  baseBalance: bigint;
  oracle: OracleRead;
  /// The answer of `strategy_stopped()`. Null when the oracle read failed.
  stoppedRead: boolean | null;
  /// Vault v4: the stop is recorded (`stopped_at` > 0). It needs no price.
  latched: boolean;
  /// The latch, or `strategy_stopped()` with shares in the vault.
  stopped: boolean;
}

export const addressArg = (address: string): xdr.ScVal => new Address(address).toScVal();

const asBigInt = (value: unknown, what: string): bigint => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  throw new VaultReadError(`${what}: the vault answer is not a whole number`);
};

/// Read the state of the vault. The oracle reads (`total_assets`, `share_value_safe`,
/// `strategy_stopped`) run between two reads of the supply, so the numbers describe
/// one moment. A failed oracle read does not stop the other reads.
export async function readVaultState(reads: VaultReads, vault: string, baseAssetId: string): Promise<VaultState> {
  const config = parseVaultConfig(await reads.read(vault, "get_config"));
  const paused = (await reads.read(vault, "paused")) === true;
  const epoch = parseEpoch(await reads.read(vault, "get_epoch"));
  const vaultInterface = vaultInterfaceOf(epoch);

  const { supply, value } = await reads.withSupply(vault, async () => {
    let nav = 0n;
    let valueScaled = 0n;
    let stoppedRead: boolean | null = null;
    let oracle: OracleRead = { ok: true, code: null, reason: null };
    try {
      nav = asBigInt(await reads.read(vault, "total_assets"), "total_assets");
      valueScaled = asBigInt(await reads.read(vault, "share_value_safe"), "share_value_safe");
      stoppedRead = (await reads.read(vault, "strategy_stopped")) === true;
    } catch (e) {
      if (e instanceof VaultReadError) throw e;
      const message = e instanceof Error ? e.message : String(e);
      oracle = { ok: false, code: contractErrorCode(message), reason: errorSummary(e) };
      nav = 0n;
      valueScaled = 0n;
      stoppedRead = null;
    }
    const baseBalance = asBigInt(await reads.read(baseAssetId, "balance", [addressArg(vault)]), "balance");
    return { nav, valueScaled, stoppedRead, oracle, baseBalance };
  });

  const latched = epoch.stoppedAt !== null && epoch.stoppedAt > 0n;
  // With no share the floor protects nothing, so the stop counts only with shares.
  const stopped = latched || (value.oracle.ok && value.stoppedRead === true && supply > 0n);
  return {
    vault,
    vaultInterface,
    config,
    epoch,
    paused,
    supply,
    nav: value.nav,
    valueScaled: value.valueScaled,
    baseBalance: value.baseBalance,
    oracle: value.oracle,
    stoppedRead: value.stoppedRead,
    latched,
    stopped,
  };
}
