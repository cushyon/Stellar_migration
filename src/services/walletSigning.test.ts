import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertWalletNetwork, checkSignedTransaction, isBadAuth } from "./walletSigning";

const kit = vi.hoisted(() => ({ getNetwork: vi.fn() }));

vi.mock("@creit-tech/stellar-wallets-kit", () => ({ StellarWalletsKit: kit }));
vi.mock("@/config/networkConfig", () => ({
  getNetworkConfig: () => ({
    network: "testnet",
    networkPassphrase: "Test SDF Network ; September 2015",
  }),
}));

const keypair = Keypair.random();
const address = keypair.publicKey();

function payment(sequence: string) {
  return new TransactionBuilder(new Account(address, sequence), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination: address, asset: Asset.native(), amount: "1" }))
    .setTimeout(0)
    .build();
}

function signedCopy(xdrText: string, networkPassphrase: string): string {
  const copy = TransactionBuilder.fromXdr(xdrText, networkPassphrase);
  copy.sign(keypair);
  return copy.toXdr();
}

describe("checkSignedTransaction", () => {
  it("accepts the prepared transaction with a signature", () => {
    const prepared = payment("1");
    const signedXdr = signedCopy(prepared.toXdr(), Networks.TESTNET);
    expect(checkSignedTransaction(prepared, signedXdr, address).signatures).toHaveLength(1);
  });

  it("refuses another transaction", () => {
    const other = signedCopy(payment("2").toXdr(), Networks.TESTNET);
    expect(() => checkSignedTransaction(payment("1"), other, address)).toThrow("could not be used");
  });

  it("refuses a fee bump around the prepared transaction", () => {
    const inner = payment("1");
    inner.sign(keypair);
    const bump = TransactionBuilder.buildFeeBumpTransaction(keypair, "200", inner, Networks.TESTNET);
    bump.sign(keypair);
    expect(() => checkSignedTransaction(payment("1"), bump.toXdr(), address)).toThrow(
      "could not be used"
    );
  });

  it("refuses text that is not a transaction, and names the short address", () => {
    expect(() => checkSignedTransaction(payment("1"), "not a transaction", address)).toThrow(
      `another account than ${address.slice(0, 4)}...${address.slice(-4)}`
    );
  });

  it("cannot see a signature for another network: the network refuses it with txBadAuth", () => {
    const prepared = payment("1");
    const signedXdr = signedCopy(prepared.toXdr(), Networks.PUBLIC);
    expect(checkSignedTransaction(prepared, signedXdr, address).signatures).toHaveLength(1);
  });
});

describe("isBadAuth", () => {
  const result = (base64: string) => xdr.TransactionResult.fromXdr(base64, "base64");

  it("is true only for the txBadAuth result", () => {
    const badAuth = result("AAAAAAAAAAD////6AAAAAA==");
    const badSeq = result("AAAAAAAAAAD////7AAAAAA==");
    expect(badAuth.result.type).toBe("txBadAuth");
    expect(badSeq.result.type).toBe("txBadSeq");
    expect(isBadAuth(badAuth)).toBe(true);
    expect(isBadAuth(badSeq)).toBe(false);
    expect(isBadAuth(undefined)).toBe(false);
  });
});

describe("assertWalletNetwork", () => {
  beforeEach(() => kit.getNetwork.mockReset());

  it("passes when the wallet reports the network of the app", async () => {
    kit.getNetwork.mockResolvedValue({ network: "TESTNET", networkPassphrase: Networks.TESTNET });
    await expect(assertWalletNetwork()).resolves.toBeUndefined();
  });

  it("stops when the wallet reports another network", async () => {
    kit.getNetwork.mockResolvedValue({ network: "PUBLIC", networkPassphrase: Networks.PUBLIC });
    await expect(assertWalletNetwork()).rejects.toThrow("Please switch it to Testnet");
  });

  it("passes when the wallet cannot report its network", async () => {
    kit.getNetwork.mockRejectedValue({ code: -3, message: "not supported" });
    await expect(assertWalletNetwork()).resolves.toBeUndefined();
    kit.getNetwork.mockImplementation(() => {
      throw new Error("no wallet");
    });
    await expect(assertWalletNetwork()).resolves.toBeUndefined();
    kit.getNetwork.mockResolvedValue({});
    await expect(assertWalletNetwork()).resolves.toBeUndefined();
  });
});
