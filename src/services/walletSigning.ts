import { FeeBumpTransaction, TransactionBuilder, type rpc, type Transaction } from "@stellar/stellar-sdk";
import { getNetworkConfig } from "@/config/networkConfig";
import { networkBadgeText, walletText } from "@/content/customerText";
import { shortAddress } from "@/lib/format";

export function unusableSignatureError(address: string): Error {
  return new Error(walletText.unusableSignature(shortAddress(address)));
}

/** Stops when the wallet reports another network. Only Freighter and Klever report their network. */
export async function assertWalletNetwork(): Promise<void> {
  const { network, networkPassphrase } = getNetworkConfig();
  const { StellarWalletsKit } = await import("@creit-tech/stellar-wallets-kit");
  let reported: unknown;
  try {
    reported = (await StellarWalletsKit.getNetwork()).networkPassphrase;
  } catch {
    return;
  }
  if (typeof reported === "string" && reported !== "" && reported !== networkPassphrase) {
    throw new Error(walletText.otherNetwork(networkBadgeText[network].label));
  }
}

/** The signed transaction, only when it has the hash of the prepared transaction. */
export function checkSignedTransaction(
  prepared: Transaction,
  signedTxXdr: string,
  address: string
): Transaction {
  let signed: Transaction | FeeBumpTransaction;
  try {
    signed = TransactionBuilder.fromXdr(signedTxXdr, prepared.networkPassphrase);
  } catch {
    throw unusableSignatureError(address);
  }
  if (signed instanceof FeeBumpTransaction) throw unusableSignatureError(address);
  const expected = prepared.hash();
  const hash = signed.hash();
  if (hash.length !== expected.length || hash.some((byte, i) => byte !== expected[i])) {
    throw unusableSignatureError(address);
  }
  return signed;
}

/** True when the network refused the transaction at submission for its signatures. No fee then. */
export function isBadAuth(errorResult: rpc.Api.SendTransactionResponse["errorResult"]): boolean {
  return errorResult?.result.type === "txBadAuth";
}
