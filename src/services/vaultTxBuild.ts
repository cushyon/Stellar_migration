import {
  Address,
  BASE_FEE,
  Contract,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";
import { getNetworkConfig } from "@/config/networkConfig";
import type { StellarNetwork } from "@/config/networkConfigCheck";
import {
  configErrorText,
  contractErrorText,
  testnetFaucetText,
  transferFormText,
} from "@/content/customerText";
import { raisedError, type RaisedError } from "@/lib/contractErrorOrigin";
import { vaultCallErrorText, type ErrorTextContext } from "@/lib/contractErrorTable";
import { rpcNetworkProblem } from "./rpcNetworkCheck";
import { baseAssetContractId, decodePayouts, type Payout } from "./vaultReads";

/**
 * deposit: `deposit(from, assets, receiver)`. withdraw: `withdraw(owner, assets, receiver)`.
 * redeemAll: `redeem(owner, shares, receiver)` with all the shares. redeemInKind:
 * `redeem_in_kind(owner, shares, receiver)`, paid in the assets that the vault holds.
 */
export type VaultAction = "deposit" | "withdraw" | "redeemAll" | "redeemInKind";

const METHOD: Record<VaultAction, string> = {
  deposit: "deposit",
  withdraw: "withdraw",
  redeemAll: "redeem",
  redeemInKind: "redeem_in_kind",
};

/** The action of the error texts: each exit is a withdrawal. */
export function errorAction(action: VaultAction): "deposit" | "withdraw" {
  return action === "deposit" ? "deposit" : "withdraw";
}

/** Seconds that a built transaction stays valid, from the clock of the browser. */
export const TX_VALIDITY_SECONDS = 120;

export interface VaultCallPreview {
  action: VaultAction;
  contractId: string;
  network: StellarNetwork;
  /**
   * Base units of the asset: sent on a deposit, received on a withdrawal (both exact). On
   * redeemAll: the simulated amount received. On redeemInKind: the base part of the payouts.
   */
  amount: bigint;
  /**
   * Shares received on a deposit and shares given back on a withdrawal: the simulated result.
   * On redeemAll and redeemInKind: the exact shares given back.
   */
  shares: bigint | null;
  /** redeemInKind only: the simulated amount of each asset. */
  payouts: Payout[] | null;
  /** Stroops: the fee field of the transaction, the most that the network can charge. */
  fee: bigint;
  /** Unix seconds: the last ledger close time that can include the transaction. */
  validUntil: number;
}

export interface PreparedVaultCall {
  preview: VaultCallPreview;
  transaction: Transaction;
}

export interface VaultCallRequest {
  contractId: string;
  caller: string;
  /** Base units of the asset on a deposit or a withdrawal. Shares on redeemAll and redeemInKind. */
  amount: bigint;
  /** Symbol and limits of the page, for the error texts. */
  errorContext: Omit<ErrorTextContext, "action">;
  /** The safe asset contract, so that an error that it raises gets its own text. */
  safeAsset?: { contractId: string; symbol: string };
}

/** A call that the app could not prepare. Nothing was signed or sent. */
export class VaultCallError extends Error {
  readonly kind: "config" | "rpc" | "account" | "refused";
  constructor(message: string, kind: VaultCallError["kind"]) {
    super(message);
    this.name = "VaultCallError";
    this.kind = kind;
  }
}

export type BuildRpc = Pick<rpc.Server, "getAccount" | "simulateTransaction">;

/** The customer text for an error of a vault call, with the contract that raised it. */
export function vaultErrorText(
  error: RaisedError | null,
  stage: "simulation" | "ledger",
  action: VaultAction,
  request: Pick<VaultCallRequest, "contractId" | "errorContext" | "safeAsset">
): string {
  const known = {
    vault: request.contractId,
    baseAsset: baseAssetContractId(),
    baseSymbol: request.errorContext.symbol,
    safeAsset: request.safeAsset?.contractId,
    safeSymbol: request.safeAsset?.symbol,
  };
  return vaultCallErrorText(error, stage, known, { ...request.errorContext, action: errorAction(action) });
}

function simulatedResult(result: rpc.Api.SimulateTransactionSuccessResponse["result"]): unknown {
  if (!result) return null;
  try {
    return scValToNative(result.retval);
  } catch {
    return null;
  }
}

/** The figures of the preview, from the call and its simulated result. */
function previewFigures(
  action: VaultAction,
  amount: bigint,
  result: unknown
): Pick<VaultCallPreview, "amount" | "shares" | "payouts"> {
  const number = typeof result === "bigint" ? result : null;
  switch (action) {
    case "deposit":
    case "withdraw":
      return { amount, shares: number, payouts: null };
    case "redeemAll":
      return { amount: number ?? BigInt(0), shares: amount, payouts: null };
    case "redeemInKind": {
      const payouts = decodePayouts(result) ?? null;
      const base = payouts?.find((p) => p.asset === baseAssetContractId())?.amount ?? BigInt(0);
      return { amount: base, shares: amount, payouts };
    }
  }
}

/**
 * Builds the call of the action with the wallet as both addresses, simulates it and assembles it.
 * The preview comes from that simulation.
 */
export async function buildVaultCall(
  action: VaultAction,
  request: VaultCallRequest,
  server: BuildRpc = new rpc.Server(getNetworkConfig().rpcUrl)
): Promise<PreparedVaultCall> {
  // No transaction when the RPC is on another network.
  if (rpcNetworkProblem()) throw new VaultCallError(configErrorText.title, "config");
  const { network, networkPassphrase } = getNetworkConfig();

  let account;
  try {
    account = await server.getAccount(request.caller);
  } catch (e) {
    // The SDK says "Account not found" when the wallet has no account on this network.
    if (!(e instanceof Error && e.message.startsWith("Account not found"))) {
      throw new VaultCallError(contractErrorText.rpcUnreachable, "rpc");
    }
    const text = network === "testnet" ? testnetFaucetText.noXlm : transferFormText.noAccountMainnet;
    throw new VaultCallError(text, "account");
  }

  const wallet = new Address(request.caller).toScVal();
  const draft = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(
      new Contract(request.contractId).call(
        METHOD[action],
        wallet,
        nativeToScVal(request.amount, { type: "i128" }),
        wallet
      )
    )
    .setTimeout(TX_VALIDITY_SECONDS)
    .build();

  let simulation: rpc.Api.SimulateTransactionResponse;
  try {
    simulation = await server.simulateTransaction(draft);
  } catch {
    throw new VaultCallError(contractErrorText.rpcUnreachable, "rpc");
  }
  if (rpc.Api.isSimulationError(simulation)) {
    throw new VaultCallError(
      vaultErrorText(raisedError(simulation), "simulation", action, request),
      "refused"
    );
  }

  // Soroban data, auth and resource fee from the simulation. The fee field becomes the
  // inclusion fee plus the resource fee: the most that the network can charge.
  const transaction = rpc.assembleTransaction(draft, simulation).build();
  return {
    transaction,
    preview: {
      action,
      contractId: request.contractId,
      network,
      ...previewFigures(action, request.amount, simulatedResult(simulation.result)),
      fee: BigInt(transaction.fee),
      validUntil: Number(transaction.timeBounds?.maxTime ?? 0),
    },
  };
}
