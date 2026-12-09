import { readFileSync } from "node:fs";
import { Account, Keypair, nativeToScVal, rpc, SorobanDataBuilder, type Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { contractErrorText, testnetFaucetText } from "@/content/customerText";
import { buildVaultCall, TX_VALIDITY_SECONDS, VaultCallError, type BuildRpc } from "./vaultTxBuild";

const fixtures = JSON.parse(
  readFileSync(new URL("../lib/contractErrorOrigin.fixtures.json", import.meta.url), "utf8")
) as { vault: string; failures: Record<string, { error: string; events: string[] }> };

const CALLER = Keypair.random().publicKey();
const RESOURCE_FEE = 5_812_345;

function passingSimulation(shares: bigint) {
  return rpc.parseRawSimulation({
    id: "1",
    latestLedger: 1,
    minResourceFee: String(RESOURCE_FEE),
    transactionData: new SorobanDataBuilder().setResourceFee(RESOURCE_FEE).build().toXdr("base64"),
    results: [{ auth: [], xdr: nativeToScVal(shares, { type: "i128" }).toXdr("base64") }],
  } as rpc.Api.RawSimulateTransactionResponse);
}

function recordedFailure(name: string) {
  const raw = fixtures.failures[name];
  return rpc.parseRawSimulation({
    id: "1",
    latestLedger: 1,
    error: raw.error,
    events: raw.events,
  } as rpc.Api.RawSimulateTransactionResponse);
}

function standIn(answers: Partial<Record<keyof BuildRpc, () => Promise<unknown>>>) {
  const simulated: Transaction[] = [];
  const server = {
    getAccount: answers.getAccount ?? (async () => new Account(CALLER, "41")),
    simulateTransaction: async (tx: Transaction) => {
      simulated.push(tx);
      return (answers.simulateTransaction ?? (async () => passingSimulation(BigInt(1))))();
    },
  } as unknown as BuildRpc;
  return { server, simulated };
}

const request = {
  contractId: fixtures.vault,
  caller: CALLER,
  amount: BigInt(100_000_000),
  errorContext: { symbol: "XLM" },
};

describe("buildVaultCall", () => {
  it("previews the simulated result, the exact amount and the fee field of the assembled transaction", async () => {
    const { server, simulated } = standIn({
      simulateTransaction: async () => passingSimulation(BigInt("99876543210")),
    });
    const before = Math.floor(Date.now() / 1000);
    const { preview, transaction } = await buildVaultCall("deposit", request, server);
    expect(preview).toMatchObject({
      action: "deposit",
      contractId: fixtures.vault,
      network: "testnet",
      amount: BigInt(100_000_000),
      shares: BigInt("99876543210"),
      fee: BigInt(100 + RESOURCE_FEE),
    });
    expect(transaction.fee).toBe(String(100 + RESOURCE_FEE));
    expect(preview.validUntil).toBeGreaterThanOrEqual(before + TX_VALIDITY_SECONDS);
    expect(preview.validUntil).toBeLessThanOrEqual(before + TX_VALIDITY_SECONDS + 2);
    // The call: deposit(from, assets, receiver) on the vault, with the wallet as both addresses.
    const call = simulated[0].operations[0];
    expect(call.type).toBe("invokeHostFunction");
    expect(transaction.source).toBe(CALLER);
    expect(transaction.sequence).toBe("42");
  });

  it("gives the table text when the simulation refuses the call", async () => {
    const { server } = standIn({ simulateTransaction: async () => recordedFailure("depositZero") });
    const error = await buildVaultCall("deposit", request, server).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VaultCallError);
    expect(error).toMatchObject({ kind: "refused", message: contractErrorText.invalidAmount });
  });

  it("tells a missing account from an RPC that does not answer", async () => {
    const missing = standIn({
      getAccount: async () => {
        throw new Error(`Account not found: ${CALLER}`);
      },
    });
    await expect(buildVaultCall("deposit", request, missing.server)).rejects.toMatchObject({
      kind: "account",
      message: testnetFaucetText.noXlm,
    });
    const down = standIn({
      getAccount: async () => {
        throw new Error("Network Error");
      },
    });
    await expect(buildVaultCall("deposit", request, down.server)).rejects.toMatchObject({
      kind: "rpc",
      message: contractErrorText.rpcUnreachable,
    });
    const simulationDown = standIn({
      simulateTransaction: async () => {
        throw new Error("timeout");
      },
    });
    await expect(buildVaultCall("withdraw", request, simulationDown.server)).rejects.toMatchObject({
      kind: "rpc",
      message: contractErrorText.rpcUnreachable,
    });
  });
});
