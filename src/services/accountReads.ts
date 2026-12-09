import { Asset, Keypair, rpc, xdr } from "@stellar/stellar-sdk";
import { getNetworkConfig } from "@/config/networkConfig";
import type { Read } from "./vaultReads";

export interface AccountNumbers {
  balance: bigint;
  numSubEntries: number;
  numSponsoring: number;
  numSponsored: number;
  sellingLiabilities: bigint;
}

export type AccountBalance =
  | { exists: false }
  | {
      exists: true;
      /** All in stroops. */
      balance: bigint;
      /** The minimum balance of the account plus the XLM in its open offers. */
      locked: bigint;
      spendable: bigint;
      sequence: string;
    };

type AccountServer = Pick<rpc.Server, "getLedgerEntries" | "getLatestLedger">;

const ZERO = BigInt(0);

/** The XLM that the account cannot spend: two base reserves, one for each entry, and its sell offers. */
export function lockedBalance(account: AccountNumbers, baseReserve: bigint): bigint {
  const entries = 2 + account.numSubEntries + account.numSponsoring - account.numSponsored;
  return BigInt(entries) * baseReserve + account.sellingLiabilities;
}

export function spendableBalance(account: AccountNumbers, baseReserve: bigint): bigint {
  const spendable = account.balance - lockedBalance(account, baseReserve);
  return spendable > ZERO ? spendable : ZERO;
}

export function accountNumbers(entry: xdr.AccountEntry): AccountNumbers {
  const v1 = entry.ext.type === "v1" ? entry.ext.v1 : null;
  const v2 = v1 && v1.ext.type === "v2" ? v1.ext.v2 : null;
  return {
    balance: entry.balance,
    numSubEntries: entry.numSubEntries,
    numSponsoring: v2 ? v2.numSponsoring : 0,
    numSponsored: v2 ? v2.numSponsored : 0,
    sellingLiabilities: v1 ? v1.liabilities.selling : ZERO,
  };
}

/**
 * The XLM of an account, from the RPC. An account that is not on the network gives `exists: false`.
 * A request that fails gives "unavailable", not an empty account.
 */
export async function readAccountBalance(
  address: string,
  server: AccountServer = new rpc.Server(getNetworkConfig().rpcUrl)
): Promise<Read<AccountBalance>> {
  try {
    const key = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() })
    );
    const [entries, ledger] = await Promise.all([
      server.getLedgerEntries(key),
      server.getLatestLedger(),
    ]);
    const found = entries.entries[0];
    if (!found) return { ok: true, value: { exists: false } };
    if (found.val.type !== "account") return { ok: false, failure: { kind: "unavailable" } };
    const entry = found.val.value;
    const numbers = accountNumbers(entry);
    const baseReserve = BigInt(ledger.headerXdr.baseReserve);
    return {
      ok: true,
      value: {
        exists: true,
        balance: numbers.balance,
        locked: lockedBalance(numbers, baseReserve),
        spendable: spendableBalance(numbers, baseReserve),
        sequence: entry.seqNum.toString(),
      },
    };
  } catch {
    return { ok: false, failure: { kind: "unavailable" } };
  }
}

/** A classic Stellar asset: a code and the account that issues it. */
export interface ClassicAsset {
  code: string;
  issuer: string;
}

export type TrustlineState =
  | { kind: "none" }
  /** `authorized` is false when the issuer does not allow the account to receive the asset. */
  | { kind: "present"; authorized: boolean };

// The trustline flag AUTHORIZED_FLAG of the Stellar protocol.
const AUTHORIZED_FLAG = 1;

/** The state of a trustline from its ledger entry, or from no entry. */
export function trustlineState(entry: { flags: number } | null): TrustlineState {
  if (!entry) return { kind: "none" };
  return { kind: "present", authorized: (entry.flags & AUTHORIZED_FLAG) !== 0 };
}

/**
 * The trustline of an account for a classic asset, from the RPC. A request that fails gives
 * "unavailable", not "none".
 */
export async function readTrustline(
  address: string,
  asset: ClassicAsset,
  server: Pick<rpc.Server, "getLedgerEntries"> = new rpc.Server(getNetworkConfig().rpcUrl)
): Promise<Read<TrustlineState>> {
  try {
    const key = xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({
        accountId: Keypair.fromPublicKey(address).xdrPublicKey(),
        asset: new Asset(asset.code, asset.issuer).toTrustLineXDRObject(),
      })
    );
    const { entries } = await server.getLedgerEntries(key);
    const found = entries[0];
    if (!found) return { ok: true, value: trustlineState(null) };
    if (found.val.type !== "trustline") return { ok: false, failure: { kind: "unavailable" } };
    return { ok: true, value: trustlineState(found.val.value) };
  } catch {
    return { ok: false, failure: { kind: "unavailable" } };
  }
}
