import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  nativeToScVal,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { getNetworkConfig } from "@/config/networkConfig";
import { isMissingFunction, raisedError, type RaisedError } from "@/lib/contractErrorOrigin";
import type { ClassicAsset } from "./accountReads";

/**
 * Why a read gave no value.
 * "missing": the contract has no such function (a v4 read on a v3 vault).
 * "refused": the contract returned an error.
 * "unavailable": the RPC did not answer, or the answer has another form.
 */
export type ReadFailure =
  | { kind: "missing" }
  | { kind: "refused"; error: RaisedError }
  | { kind: "unavailable" };

export type Read<T> = { ok: true; value: T } | { ok: false; failure: ReadFailure };

export type Simulate = (
  contractId: string,
  method: string,
  args: xdr.ScVal[]
) => Promise<rpc.Api.SimulateTransactionResponse>;

export interface EpochRead {
  initial: bigint;
  hwm: bigint;
  floor: bigint;
  active: boolean;
  /** v4 only. Null on a vault that has no such field. */
  stoppedAt: bigint | null;
}

export interface VaultConfigRead {
  safeAsset: string;
  floorBps: number;
  lockinBps: number;
  mgmtFeeBps: number;
  perfFeeBps: number;
  allowedRouters: string[];
  reflectorId: string;
  /** v4 only. Null on a vault that has no such field. */
  entryFeeBps: number | null;
  /** v4 only. Null on a vault that has no such field. */
  restartDelay: bigint | null;
}

export interface VaultStateRead {
  paused: Read<boolean>;
  strategyStopped: Read<boolean>;
  epoch: Read<EpochRead>;
  totalAssets: Read<bigint>;
  totalSupply: Read<bigint>;
  config: Read<VaultConfigRead>;
  /** Base asset that the vault holds: `balance(vault)` on the asset contract. */
  assetHeld: Read<bigint>;
  /** v4 only. */
  depositCap: Read<bigint>;
  /** Value of one share in the safe asset, same scale as the epoch values. */
  shareValueSafe: Read<bigint>;
}

export interface OwnerPositionRead {
  owner: string;
  shares: Read<bigint>;
  /** `preview_redeem(shares)`, in the base asset. */
  value: Read<bigint>;
  maxDeposit: Read<bigint>;
  maxWithdraw: Read<bigint>;
  maxRedeem: Read<bigint>;
}

export interface VaultSnapshot {
  state: VaultStateRead;
  /** Null when no wallet is connected. */
  position: OwnerPositionRead | null;
  /** The oldest ledger that a read of the batch answered from. Null when no read named a ledger. */
  ledger: number | null;
}

/**
 * True when a batch of reads can be older than a transaction of the ledger `minLedger`. A node of
 * the RPC can answer from the ledger before, some moments after another node confirmed the
 * transaction.
 */
export function snapshotIsBehind(snapshot: VaultSnapshot, minLedger: number): boolean {
  return snapshot.ledger === null || snapshot.ledger < minLedger;
}

/** v4 only. */
export interface VaultGovernanceRead {
  codeLocked: Read<boolean>;
  pendingAdmin: Read<string | null>;
}

// A simulation needs a source account. This one holds no funds and signs nothing.
const READ_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const ZERO = BigInt(0);

// Functions that a contract does not have. The page does not ask for them again.
const missingViews = new Set<string>();

export function forgetMissingViews(): void {
  missingViews.clear();
}

export function rpcSimulate(): Simulate {
  const { rpcUrl, networkPassphrase } = getNetworkConfig();
  const server = new rpc.Server(rpcUrl);
  return (contractId, method, args) =>
    server.simulateTransaction(
      new TransactionBuilder(new Account(READ_SOURCE, "0"), { fee: BASE_FEE, networkPassphrase })
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(30)
        .build()
    );
}

/** The base asset of each configured vault is native XLM. */
export function baseAssetContractId(): string {
  return Asset.native().contractId(getNetworkConfig().networkPassphrase);
}

function failed<T>(failure: ReadFailure): Read<T> {
  return { ok: false, failure };
}

function asBigint(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  return typeof value === "number" && Number.isInteger(value) ? BigInt(value) : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asTextList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
}

function field(struct: unknown, name: string): unknown {
  return typeof struct === "object" && struct !== null
    ? (struct as Record<string, unknown>)[name]
    : undefined;
}

/** A v4 field: null when the struct does not have it, undefined when it has another type. */
function optional<T>(value: unknown, decode: (value: unknown) => T | undefined): T | null | undefined {
  return value === undefined ? null : decode(value);
}

export function decodeEpoch(native: unknown): EpochRead | undefined {
  const initial = asBigint(field(native, "initial"));
  const hwm = asBigint(field(native, "hwm"));
  const floor = asBigint(field(native, "floor"));
  const active = asBoolean(field(native, "active"));
  const stoppedAt = optional(field(native, "stopped_at"), asBigint);
  if (
    initial === undefined ||
    hwm === undefined ||
    floor === undefined ||
    active === undefined ||
    stoppedAt === undefined
  ) {
    return undefined;
  }
  return { initial, hwm, floor, active, stoppedAt };
}

export function decodeConfig(native: unknown): VaultConfigRead | undefined {
  const safeAsset = asText(field(native, "safe_asset"));
  const floorBps = asNumber(field(native, "floor_bps"));
  const lockinBps = asNumber(field(native, "lockin_bps"));
  const mgmtFeeBps = asNumber(field(native, "mgmt_fee_bps"));
  const perfFeeBps = asNumber(field(native, "perf_fee_bps"));
  const allowedRouters = asTextList(field(native, "allowed_routers"));
  const reflectorId = asText(field(native, "reflector_id"));
  const entryFeeBps = optional(field(native, "entry_fee_bps"), asNumber);
  const restartDelay = optional(field(native, "restart_delay"), asBigint);
  if (
    safeAsset === undefined ||
    floorBps === undefined ||
    lockinBps === undefined ||
    mgmtFeeBps === undefined ||
    perfFeeBps === undefined ||
    allowedRouters === undefined ||
    reflectorId === undefined ||
    entryFeeBps === undefined ||
    restartDelay === undefined
  ) {
    return undefined;
  }
  return {
    safeAsset,
    floorBps,
    lockinBps,
    mgmtFeeBps,
    perfFeeBps,
    allowedRouters,
    reflectorId,
    entryFeeBps,
    restartDelay,
  };
}

/** One view call by simulation. It never throws. */
export async function readView<T>(
  simulate: Simulate,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  decode: (native: unknown) => T | undefined
): Promise<Read<T>> {
  const key = `${contractId}.${method}`;
  if (missingViews.has(key)) return failed({ kind: "missing" });
  let simulation: rpc.Api.SimulateTransactionResponse;
  try {
    simulation = await simulate(contractId, method, args);
  } catch {
    return failed({ kind: "unavailable" });
  }
  if (rpc.Api.isSimulationError(simulation)) {
    const error = raisedError(simulation);
    if (isMissingFunction(error)) {
      missingViews.add(key);
      return failed({ kind: "missing" });
    }
    return failed(error ? { kind: "refused", error } : { kind: "unavailable" });
  }
  const retval = simulation.result?.retval;
  if (!retval) return failed({ kind: "unavailable" });
  let value: T | undefined;
  try {
    value = decode(scValToNative(retval));
  } catch {
    value = undefined;
  }
  return value === undefined ? failed({ kind: "unavailable" }) : { ok: true, value };
}

function addressArg(address: string): xdr.ScVal {
  return new Address(address).toScVal();
}

/**
 * One batch of reads: the state of the vault and, with an owner, the position and the limits.
 * Each read fails alone.
 */
export async function readVaultSnapshot(
  contractId: string,
  owner: string | null,
  rpcSimulation: Simulate = rpcSimulate()
): Promise<VaultSnapshot> {
  // Each answer names the latest ledger of the node that gave it. The batch is as old as its
  // oldest answer.
  let oldest: number | null = null;
  const simulate: Simulate = async (id, method, args) => {
    const simulation = await rpcSimulation(id, method, args);
    const ledger = simulation.latestLedger;
    if (typeof ledger === "number" && ledger > 0 && (oldest === null || ledger < oldest)) oldest = ledger;
    return simulation;
  };
  const vault = <T>(method: string, args: xdr.ScVal[], decode: (native: unknown) => T | undefined) =>
    readView(simulate, contractId, method, args, decode);

  const stateReads = Promise.all([
    vault("paused", [], asBoolean),
    vault("strategy_stopped", [], asBoolean),
    vault("get_epoch", [], decodeEpoch),
    vault("total_assets", [], asBigint),
    vault("total_supply", [], asBigint),
    vault("get_config", [], decodeConfig),
    readView(simulate, baseAssetContractId(), "balance", [addressArg(contractId)], asBigint),
    vault("get_deposit_cap", [], asBigint),
    vault("share_value_safe", [], asBigint),
  ]);
  const ownerReads = owner
    ? Promise.all([
        vault("balance", [addressArg(owner)], asBigint),
        vault("max_deposit", [addressArg(owner)], asBigint),
        vault("max_withdraw", [addressArg(owner)], asBigint),
        vault("max_redeem", [addressArg(owner)], asBigint),
      ])
    : null;

  const [
    paused,
    strategyStopped,
    epoch,
    totalAssets,
    totalSupply,
    config,
    assetHeld,
    depositCap,
    shareValueSafe,
  ] = await stateReads;
  const state: VaultStateRead = {
    paused,
    strategyStopped,
    epoch,
    totalAssets,
    totalSupply,
    config,
    assetHeld,
    depositCap,
    shareValueSafe,
  };
  if (!owner || !ownerReads) return { state, position: null, ledger: oldest };

  const [shares, maxDeposit, maxWithdraw, maxRedeem] = await ownerReads;
  let value: Read<bigint>;
  if (!shares.ok) {
    value = failed(shares.failure);
  } else if (shares.value === ZERO) {
    value = { ok: true, value: ZERO };
  } else {
    value = await vault("preview_redeem", [nativeToScVal(shares.value, { type: "i128" })], asBigint);
  }
  return { state, position: { owner, shares, value, maxDeposit, maxWithdraw, maxRedeem }, ledger: oldest };
}

/** v4 reads for the vault details. On a v3 vault each one is "missing". */
export async function readVaultGovernance(
  contractId: string,
  simulate: Simulate = rpcSimulate()
): Promise<VaultGovernanceRead> {
  const [codeLocked, pendingAdmin] = await Promise.all([
    readView(simulate, contractId, "code_locked", [], asBoolean),
    readView(simulate, contractId, "get_pending_admin", [], (native) =>
      native === null ? null : asText(native)
    ),
  ]);
  return { codeLocked, pendingAdmin };
}

/** The safe asset of the vault, as its own contract describes it. */
export interface SafeAssetRead {
  contractId: string;
  symbol: string;
  decimals: number;
  /** The code and the issuer of a classic Stellar asset. Null for a contract token, which needs no trustline. */
  classic: ClassicAsset | null;
}

/**
 * The code and the issuer of a classic asset, from the name of its asset contract. The asset
 * contract of a classic asset is named "CODE:ISSUER". The pair must give back the same contract
 * id, so that a contract token with such a name is not taken for a classic asset.
 */
export function classicAssetOf(name: string, contractId: string, networkPassphrase: string): ClassicAsset | null {
  const match = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/.exec(name);
  if (!match || !StrKey.isValidEd25519PublicKey(match[2])) return null;
  try {
    const asset = new Asset(match[1], match[2]);
    return asset.contractId(networkPassphrase) === contractId ? { code: match[1], issuer: match[2] } : null;
  } catch {
    return null;
  }
}

const safeAssetReads = new Map<string, Promise<Read<SafeAssetRead>>>();

/** The symbol, the decimals and the classic form of an asset contract. One read for each contract. */
export function readSafeAsset(contractId: string, simulate: Simulate = rpcSimulate()): Promise<Read<SafeAssetRead>> {
  let read = safeAssetReads.get(contractId);
  if (!read) {
    read = Promise.all([
      readView(simulate, contractId, "name", [], asText),
      readView(simulate, contractId, "symbol", [], asText),
      readView(simulate, contractId, "decimals", [], asNumber),
    ]).then(([name, symbol, decimals]): Read<SafeAssetRead> => {
      if (!name.ok) return failed(name.failure);
      if (!symbol.ok) return failed(symbol.failure);
      if (!decimals.ok) return failed(decimals.failure);
      const { networkPassphrase } = getNetworkConfig();
      return {
        ok: true,
        value: {
          contractId,
          symbol: symbol.value,
          decimals: decimals.value,
          classic: classicAssetOf(name.value, contractId, networkPassphrase),
        },
      };
    });
    // A failed read is asked again on the next call.
    read.then((answer) => {
      if (!answer.ok) safeAssetReads.delete(contractId);
    });
    safeAssetReads.set(contractId, read);
  }
  return read;
}

/** One asset and the amount that an exit pays in it. */
export interface Payout {
  asset: string;
  amount: bigint;
}

/** The result of `redeem_in_kind`: a list of (asset contract, amount). */
export function decodePayouts(native: unknown): Payout[] | undefined {
  if (!Array.isArray(native)) return undefined;
  const payouts: Payout[] = [];
  for (const item of native) {
    if (!Array.isArray(item) || item.length !== 2) return undefined;
    const asset = asText(item[0]);
    const amount = asBigint(item[1]);
    if (asset === undefined || amount === undefined) return undefined;
    payouts.push({ asset, amount });
  }
  return payouts;
}

/** The shares of an owner, read now. */
export function readShares(
  contractId: string,
  owner: string,
  simulate: Simulate = rpcSimulate()
): Promise<Read<bigint>> {
  return readView(simulate, contractId, "balance", [addressArg(owner)], asBigint);
}

/**
 * What `redeem_in_kind` of these shares pays now, by simulation. Nothing is signed or sent.
 * The amounts do not depend on the receiver. A receiver with no trustline for a classic asset
 * makes the simulation fail, so the caller can name another receiver for the quote.
 */
export function quoteExitInKind(
  contractId: string,
  owner: string,
  shares: bigint,
  receiver: string,
  simulate: Simulate = rpcSimulate()
): Promise<Read<Payout[]>> {
  return readView(
    simulate,
    contractId,
    "redeem_in_kind",
    [addressArg(owner), nativeToScVal(shares, { type: "i128" }), addressArg(receiver)],
    decodePayouts
  );
}

// Vault errors OracleStale, OracleDeviation and PriceUnavailable.
const PRICE_FEED_CODES = [40, 41, 42];

/** True when the vault refused a read because it has no usable price. */
export function isPriceFeedFailure(read: Read<unknown>, vaultContractId: string): boolean {
  if (read.ok || read.failure.kind !== "refused") return false;
  const { error } = read.failure;
  return (
    error.kind === "contract" &&
    error.contractId === vaultContractId &&
    PRICE_FEED_CODES.includes(error.code)
  );
}

export interface VaultIdentity {
  assetContractId: string;
  shareDecimals: number;
}

/** A problem only when the vault answers and the answer differs. A read that fails is not a problem. */
export function vaultIdentityProblem(
  asset: Read<string>,
  shareDecimals: Read<number>,
  expected: VaultIdentity
): string | null {
  if (asset.ok && asset.value !== expected.assetContractId) {
    return `The vault reports the asset ${asset.value}. The configuration has ${expected.assetContractId}.`;
  }
  if (shareDecimals.ok && shareDecimals.value !== expected.shareDecimals) {
    return `The vault reports ${shareDecimals.value} share decimals. The configuration has ${expected.shareDecimals}.`;
  }
  return null;
}

const identityChecks = new Map<string, Promise<string | null>>();

/** Compares the asset and the share decimals of the vault with the configuration, one time for each vault. */
export function checkVaultIdentity(
  contractId: string,
  expected: VaultIdentity,
  simulate: Simulate = rpcSimulate()
): Promise<string | null> {
  let check = identityChecks.get(contractId);
  if (!check) {
    check = Promise.all([
      readView(simulate, contractId, "asset", [], asText),
      readView(simulate, contractId, "decimals", [], asNumber),
    ]).then(([asset, shareDecimals]) => vaultIdentityProblem(asset, shareDecimals, expected));
    identityChecks.set(contractId, check);
  }
  return check;
}
