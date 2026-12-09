import { Keypair, rpc, xdr } from "@stellar/stellar-sdk";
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
