import { Account, Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { contractErrorText } from "@/content/customerText";
import { buildTrustline, trustlineShortfall } from "./trustlineTx";

const CALLER = Keypair.random().publicKey();
const USDC = { code: "USDC", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" };

function standIn(baseReserve: number | Error = 5_000_000) {
  return {
    getAccount: async () => new Account(CALLER, "41"),
    getLatestLedger: async () => {
      if (baseReserve instanceof Error) throw baseReserve;
      return { headerXdr: { baseReserve } };
    },
  } as unknown as Parameters<typeof buildTrustline>[2];
}

describe("trustlineShortfall", () => {
  it("is the reserve plus the fee minus the spendable XLM, and never under 0", () => {
    expect(trustlineShortfall(BigInt(1_000_000), BigInt(5_000_000), BigInt(100))).toBe(BigInt(4_000_100));
    expect(trustlineShortfall(BigInt(5_000_100), BigInt(5_000_000), BigInt(100))).toBe(BigInt(0));
    expect(trustlineShortfall(BigInt(90_000_000), BigInt(5_000_000), BigInt(100))).toBe(BigInt(0));
  });
});

describe("buildTrustline", () => {
  it("builds one changeTrust operation for the asset, with the reserve of the ledger", async () => {
    const before = Math.floor(Date.now() / 1000);
    const { transaction, preview } = await buildTrustline(CALLER, USDC, standIn());
    expect(transaction.operations).toHaveLength(1);
    const operation = transaction.operations[0];
    expect(operation.type).toBe("changeTrust");
    expect(operation).toMatchObject({ line: { code: "USDC", issuer: USDC.issuer } });
    expect(transaction.source).toBe(CALLER);
    expect(transaction.sequence).toBe("42");
    expect(preview).toMatchObject({ asset: USDC, network: "testnet", fee: BigInt(100), reserve: BigInt(5_000_000) });
    expect(preview.validUntil).toBeGreaterThanOrEqual(before + 120);
  });

  it("says that the network does not answer when the ledger read fails", async () => {
    await expect(buildTrustline(CALLER, USDC, standIn(new Error("down")))).rejects.toMatchObject({
      kind: "rpc",
      message: contractErrorText.rpcUnreachable,
    });
  });
});
