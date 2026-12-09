import { readFileSync } from "node:fs";
import {
  Account,
  Address,
  Asset,
  Keypair,
  nativeToScVal,
  rpc,
  scValToNative,
  SorobanDataBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { contractErrorText, testnetFaucetText } from "@/content/customerText";
import { buildVaultCall, TX_VALIDITY_SECONDS, VaultCallError, type BuildRpc } from "./vaultTxBuild";

const fixtures = JSON.parse(
  readFileSync(new URL("../lib/contractErrorOrigin.fixtures.json", import.meta.url), "utf8")
) as { vault: string; failures: Record<string, { error: string; events: string[] }> };

const CALLER = Keypair.random().publicKey();
const RESOURCE_FEE = 5_812_345;

function passingSimulation(result: bigint | xdr.ScVal) {
  const retval = typeof result === "bigint" ? nativeToScVal(result, { type: "i128" }) : result;
  return rpc.parseRawSimulation({
    id: "1",
    latestLedger: 1,
    minResourceFee: String(RESOURCE_FEE),
    transactionData: new SorobanDataBuilder().setResourceFee(RESOURCE_FEE).build().toXdr("base64"),
    results: [{ auth: [], xdr: retval.toXdr("base64") }],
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

describe("buildVaultCall for the exits of all shares", () => {
  const XLM = Asset.native().contractId("Test SDF Network ; September 2015");
  const USDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
  const shares = { ...request, amount: BigInt(998_123_723) };

  function callOf(tx: Transaction) {
    const fn = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
    const call = (fn as unknown as { value: xdr.InvokeContractArgs }).value;
    const raw = call as unknown as { functionName: unknown; args: xdr.ScVal[] };
    return { name: String(raw.functionName), args: raw.args.map((arg) => scValToNative(arg)) };
  }

  it("calls redeem with all the shares and previews the simulated XLM", async () => {
    const { server, simulated } = standIn({ simulateTransaction: async () => passingSimulation(BigInt(995_761)) });
    const { preview } = await buildVaultCall("redeemAll", shares, server);
    expect(preview).toMatchObject({ action: "redeemAll", shares: BigInt(998_123_723), amount: BigInt(995_761), payouts: null });
    expect(callOf(simulated[0])).toEqual({ name: "redeem", args: [CALLER, BigInt(998_123_723), CALLER] });
  });

  it("calls redeem_in_kind and previews the amount of each asset", async () => {
    const payout = xdr.ScVal.scvVec([
      xdr.ScVal.scvVec([new Address(XLM).toScVal(), nativeToScVal(BigInt(700), { type: "i128" })]),
      xdr.ScVal.scvVec([new Address(USDC).toScVal(), nativeToScVal(BigInt(55), { type: "i128" })]),
    ]);
    const { server, simulated } = standIn({ simulateTransaction: async () => passingSimulation(payout) });
    const { preview } = await buildVaultCall("redeemInKind", shares, server);
    expect(preview).toMatchObject({
      action: "redeemInKind",
      shares: BigInt(998_123_723),
      amount: BigInt(700),
      payouts: [
        { asset: XLM, amount: BigInt(700) },
        { asset: USDC, amount: BigInt(55) },
      ],
    });
    expect(callOf(simulated[0])).toEqual({ name: "redeem_in_kind", args: [CALLER, BigInt(998_123_723), CALLER] });
  });

  it("gives the trustline text when the safe asset contract refuses with code 13", async () => {
    const { vaultErrorText } = await import("./vaultTxBuild");
    const text = vaultErrorText({ kind: "contract", contractId: USDC, code: 13 }, "simulation", "redeemInKind", {
      ...shares,
      safeAsset: { contractId: USDC, symbol: "USDC" },
    });
    expect(text).toBe(contractErrorText.trustlineMissing("USDC"));
    // Code 10 of the safe asset contract is not the "vault short of XLM" case.
    const balance = vaultErrorText({ kind: "contract", contractId: USDC, code: 10 }, "simulation", "redeemInKind", {
      ...shares,
      safeAsset: { contractId: USDC, symbol: "USDC" },
    });
    expect(balance).toBe(contractErrorText.unknownBeforeSigning("USDC contract error 10"));
  });
});
