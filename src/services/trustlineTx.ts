import { Asset, BASE_FEE, Operation, rpc, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { getNetworkConfig } from "@/config/networkConfig";
import type { StellarNetwork } from "@/config/networkConfigCheck";
import { configErrorText, contractErrorText, testnetFaucetText, transferFormText } from "@/content/customerText";
import type { ClassicAsset } from "./accountReads";
import { rpcNetworkProblem } from "./rpcNetworkCheck";
import { TX_VALIDITY_SECONDS, VaultCallError } from "./vaultTxBuild";

const ZERO = BigInt(0);

export interface TrustlinePreview {
  asset: ClassicAsset;
  network: StellarNetwork;
  /** Stroops: the fee field of the transaction, the most that the network can charge. */
  fee: bigint;
  /** Stroops: the base reserve of the latest ledger, which the new entry keeps in the wallet. */
  reserve: bigint;
  /** Unix seconds: the last ledger close time that can include the transaction. */
  validUntil: number;
}

export interface PreparedTrustline {
  preview: TrustlinePreview;
  transaction: Transaction;
}

/**
 * The XLM that the wallet still needs before it can add a trustline: one base reserve for the new
 * entry plus the fee, minus the XLM that it can spend now. 0 when it has enough.
 */
export function trustlineShortfall(spendable: bigint, baseReserve: bigint, fee: bigint): bigint {
  const needed = baseReserve + fee - spendable;
  return needed > ZERO ? needed : ZERO;
}

/**
 * Builds one classic `changeTrust` operation for the asset, with the default limit. A classic
 * operation has no simulation: the network checks it when it applies the transaction.
 */
export async function buildTrustline(
  caller: string,
  asset: ClassicAsset,
  server: Pick<rpc.Server, "getAccount" | "getLatestLedger"> = new rpc.Server(getNetworkConfig().rpcUrl)
): Promise<PreparedTrustline> {
  // No transaction when the RPC is on another network.
  if (rpcNetworkProblem()) throw new VaultCallError(configErrorText.title, "config");
  const { network, networkPassphrase } = getNetworkConfig();

  let account;
  try {
    account = await server.getAccount(caller);
  } catch (e) {
    if (!(e instanceof Error && e.message.startsWith("Account not found"))) {
      throw new VaultCallError(contractErrorText.rpcUnreachable, "rpc");
    }
    const text = network === "testnet" ? testnetFaucetText.noXlm : transferFormText.noAccountMainnet;
    throw new VaultCallError(text, "account");
  }

  let reserve: bigint;
  try {
    reserve = BigInt((await server.getLatestLedger()).headerXdr.baseReserve);
  } catch {
    throw new VaultCallError(contractErrorText.rpcUnreachable, "rpc");
  }

  const transaction = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset(asset.code, asset.issuer) }))
    .setTimeout(TX_VALIDITY_SECONDS)
    .build();
  return {
    transaction,
    preview: {
      asset,
      network,
      fee: BigInt(transaction.fee),
      reserve,
      validUntil: Number(transaction.timeBounds?.maxTime ?? 0),
    },
  };
}
