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
import { baseAssetContractId } from "./vaultReads";

export type VaultAction = "deposit" | "withdraw";

/** Seconds that a built transaction stays valid, from the clock of the browser. */
export const TX_VALIDITY_SECONDS = 120;

export interface VaultCallPreview {
  action: VaultAction;
  contractId: string;
  network: StellarNetwork;
  /** Base units of the asset: sent on a deposit, received on a withdrawal. Exact. */
  amount: bigint;
  /** The simulated result: shares received on a deposit, shares given back on a withdrawal. */
  shares: bigint | null;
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
  amount: bigint;
  /** Symbol and limits of the page, for the error texts. */
  errorContext: Omit<ErrorTextContext, "action">;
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
  request: Pick<VaultCallRequest, "contractId" | "errorContext">
): string {
  const known = {
    vault: request.contractId,
    baseAsset: baseAssetContractId(),
    baseSymbol: request.errorContext.symbol,
  };
  return vaultCallErrorText(error, stage, known, { ...request.errorContext, action });
}

function simulatedShares(result: rpc.Api.SimulateTransactionSuccessResponse["result"]): bigint | null {
  if (!result) return null;
  try {
    const value = scValToNative(result.retval);
    return typeof value === "bigint" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Builds `deposit(from, assets, receiver)` or `withdraw(owner, assets, receiver)` with the wallet
 * as both addresses, simulates it and assembles it. The preview comes from that simulation.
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
        action,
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
      amount: request.amount,
      shares: simulatedShares(simulation.result),
      fee: BigInt(transaction.fee),
      validUntil: Number(transaction.timeBounds?.maxTime ?? 0),
    },
  };
}
