import { Address, rpc, scValToNative, StrKey, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { getNetworkConfig } from "@/config/networkConfig";
import { txStatusText } from "@/content/customerText";
import { raisedError, type RaisedError } from "@/lib/contractErrorOrigin";
import { submissionRefusalText } from "@/lib/contractErrorTable";
import {
  assertWalletNetwork,
  checkSignedTransaction,
  isBadAuth,
  unusableSignatureError,
} from "./walletSigning";

/** Opens the wallet for one signature. Nothing is sent here. */
export async function signVaultCall(prepared: Transaction, caller: string): Promise<Transaction> {
  await assertWalletNetwork();
  const { networkPassphrase } = getNetworkConfig();
  const { StellarWalletsKit } = await import("@creit-tech/stellar-wallets-kit");
  let signedTxXdr: string | undefined;
  try {
    ({ signedTxXdr } = await StellarWalletsKit.signTransaction(prepared.toXdr(), {
      networkPassphrase,
      address: caller,
    }));
  } catch {
    throw new Error(txStatusText.noSignature);
  }
  if (!signedTxXdr) throw new Error(txStatusText.noSignature);
  return checkSignedTransaction(prepared, signedTxXdr, caller);
}

export type SendPhase = "sending" | "resending" | "confirming" | "connectionLost";

export type SuccessfulTransaction = rpc.Api.GetSuccessfulTransactionResponse;

export type SendOutcome =
  | { kind: "success"; hash: string; ledger: number; found: SuccessfulTransaction }
  | {
      kind: "failed";
      hash: string;
      ledger: number;
      error: RaisedError | null;
      /** The result code of each operation, e.g. "changeTrustLowReserve". Empty when not readable. */
      operationCodes: string[];
    }
  /** A ledger after the validity does not have the transaction: it can never be applied. */
  | { kind: "expired"; hash: string }
  /** The validity ended by the clock of the browser and the RPC gave no final answer. */
  | { kind: "unknown"; hash: string };

export type SendRpc = Pick<rpc.Server, "sendTransaction" | "getTransaction">;

export interface SendOptions {
  server?: SendRpc;
  onPhase?: (phase: SendPhase) => void;
  pollMs?: number;
  requestTimeoutMs?: number;
  /** Seconds after the validity, by the clock of the browser, before the app stops asking. */
  graceSeconds?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The hash in hex, as the RPC and the explorer write it. */
export function transactionHash(transaction: Transaction): string {
  return Array.from(transaction.hash(), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const NO_ANSWER = Symbol("no answer");

/** The answer of the request, or NO_ANSWER when it fails or takes too long. */
async function ask<T>(request: () => Promise<T>, ms: number): Promise<T | typeof NO_ANSWER> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof NO_ANSWER>((resolve) => {
    timer = setTimeout(() => resolve(NO_ANSWER), ms);
  });
  try {
    return await Promise.race([request().catch((): typeof NO_ANSWER => NO_ANSWER), late]);
  } finally {
    clearTimeout(timer);
  }
}

// The error events of a failed transaction: from the RPC field, else from the transaction meta.
function failureEvents(found: rpc.Api.GetFailedTransactionResponse): xdr.DiagnosticEvent[] | undefined {
  if (found.diagnosticEventsXdr?.length) return found.diagnosticEventsXdr;
  try {
    const meta = found.resultMetaXdr;
    if (meta.type === "v4") return meta.v4.diagnosticEvents;
    if (meta.type === "v3") return meta.v3.sorobanMeta?.diagnosticEvents;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Sends the signed transaction, then asks for its result until the network gives one or until
 * its validity ended. Sending the same signed envelope again is safe: it has one sequence number.
 */
export async function sendVaultCall(
  signed: Transaction,
  caller: string,
  options: SendOptions = {}
): Promise<SendOutcome> {
  const server = options.server ?? new rpc.Server(getNetworkConfig().rpcUrl);
  const pollMs = options.pollMs ?? 2_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  const graceSeconds = options.graceSeconds ?? 30;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const hash = transactionHash(signed);
  const validUntil = Number(signed.timeBounds?.maxTime ?? 0);

  let phase: SendPhase | null = null;
  const show = (next: SendPhase) => {
    if (next !== phase) options.onPhase?.(next);
    phase = next;
  };

  // accepted: the RPC took the transaction. uncertain: a send got no answer, so the RPC can have it.
  let accepted = false;
  let uncertain = false;
  show("sending");
  for (;;) {
    let lost = false;
    if (!accepted) {
      const sent = await ask(() => server.sendTransaction(signed), requestTimeoutMs);
      if (sent === NO_ANSWER) {
        uncertain = true;
        lost = true;
      } else if (sent.status === "ERROR") {
        // After a send with no answer, "bad sequence" can mean that the first send went through.
        if (!uncertain) {
          if (isBadAuth(sent.errorResult)) throw unusableSignatureError(caller);
          throw new Error(submissionRefusalText(sent.errorResult?.result.type ?? null));
        }
        accepted = true;
      } else if (sent.status === "TRY_AGAIN_LATER") {
        show("resending");
      } else {
        accepted = true;
      }
    }

    const found = await ask(() => server.getTransaction(hash), requestTimeoutMs);
    if (found === NO_ANSWER) {
      lost = true;
    } else if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { kind: "success", hash, ledger: found.ledger, found };
    } else if (found.status === rpc.Api.GetTransactionStatus.FAILED) {
      return {
        kind: "failed",
        hash,
        ledger: found.ledger,
        error: raisedError({ events: failureEvents(found) }),
        operationCodes: operationCodes(found.resultXdr),
      };
    } else if (closedAfter(found.latestLedgerCloseTime, validUntil)) {
      // Each ledger that could include the transaction is in the RPC, and none has it.
      return { kind: "expired", hash };
    }

    if (lost && (accepted || uncertain)) show("connectionLost");
    else if (accepted) show("confirming");
    if (now() / 1000 > validUntil + graceSeconds) return { kind: "unknown", hash };
    await sleep(pollMs);
  }
}

/**
 * The result code of each operation of a transaction result: the inner code (for example
 * "changeTrustLowReserve"), or the outer code when the operation did not run (for example
 * "opTooManySubentries").
 */
export function operationCodes(result: xdr.TransactionResult | undefined): string[] {
  type Union = { type?: unknown; value?: unknown };
  const name = (union: unknown): string | null => {
    const type = (union as Union | null)?.type;
    return typeof type === "string" ? type : null;
  };
  try {
    const results = (result as unknown as { result?: Union } | undefined)?.result?.value;
    if (!Array.isArray(results)) return [];
    return results.map((op: Union) => {
      if (name(op) !== "opInner") return name(op) ?? "";
      // opInner holds the operation type, which holds the code of that operation.
      const operation = op.value as Union | undefined;
      return name(operation?.value) ?? name(operation) ?? "";
    });
  } catch {
    return [];
  }
}

// The RPC sends the close time as a string. A value that is not a number proves nothing.
function closedAfter(closeTime: unknown, validUntil: number): boolean {
  const seconds = Number(closeTime);
  return Number.isFinite(seconds) && seconds > validUntil;
}

/** The value that the contract call returned, as a JavaScript value. Null when not readable. */
export function returnedValue(found: SuccessfulTransaction): unknown {
  if (!found.returnValue) return null;
  try {
    return scValToNative(found.returnValue);
  } catch {
    return null;
  }
}

/** The i128 that the contract call returned: shares minted by a deposit, shares burned by a withdrawal. */
export function returnedAmount(found: SuccessfulTransaction): bigint | null {
  if (!found.returnValue) return null;
  try {
    const value: unknown = scValToNative(found.returnValue);
    return typeof value === "bigint" ? value : null;
  } catch {
    return null;
  }
}

/** The amount of an asset that the transaction paid from one address to another, from its events. */
export function paidAmount(
  found: SuccessfulTransaction,
  assetContractId: string,
  from: string,
  to: string
): bigint | null {
  for (const event of found.events?.contractEventsXdr?.flat() ?? []) {
    try {
      if (!event.contractId || StrKey.encodeContract(event.contractId.value) !== assetContractId) {
        continue;
      }
      const [name, source, target] = event.body.v0.topics;
      if (scValToNative(name) !== "transfer") continue;
      if (Address.fromScVal(source).toString() !== from || Address.fromScVal(target).toString() !== to) {
        continue;
      }
      const data: unknown = scValToNative(event.body.v0.data);
      if (typeof data === "bigint") return data;
      if (data && typeof data === "object" && typeof (data as { amount?: unknown }).amount === "bigint") {
        return (data as { amount: bigint }).amount;
      }
    } catch {
      continue;
    }
  }
  return null;
}
