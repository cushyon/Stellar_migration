import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  checkNetworkConfig,
  isContractId,
  isStandInContractId,
  rpcPassphraseProblem,
} from "./networkConfigCheck";

const VAULT = "CAT5JPUQQAM6QBAHVTJX642S5UN3DFS5BGF3INQCNIU4OBEW4Y33FRTP";
// A valid id made in the test. It is not a deployed contract.
const OTHER_VAULT = StrKey.encodeContract(Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)));
const entries = {
  testnet: { vaults: [{ vaultId: "cushion", contractId: VAULT }] },
  mainnet: { vaults: [{ vaultId: "cushion", contractId: OTHER_VAULT }] },
};
const testnet = {
  network: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  indexerUrl: "https://indexer.example.org",
};
const mainnet = {
  network: "mainnet",
  rpcUrl: "https://rpc.example.org",
  indexerUrl: "https://indexer.example.org",
};

describe("checkNetworkConfig", () => {
  it("accepts a complete configuration", () => {
    expect(checkNetworkConfig(testnet, entries)).toEqual([]);
    expect(checkNetworkConfig(mainnet, entries)).toEqual([]);
  });

  it("names each variable that is not set", () => {
    const none = { network: undefined, rpcUrl: undefined, indexerUrl: "" };
    expect(checkNetworkConfig(none, entries)).toEqual([
      'NEXT_PUBLIC_STELLAR_NETWORK is not set. Set it to "testnet" or "mainnet".',
      "NEXT_PUBLIC_SOROBAN_RPC_URL is not set.",
      "NEXT_PUBLIC_INDEXER_URL is not set.",
    ]);
  });

  it("refuses an unknown network", () => {
    for (const network of ["foo", "Testnet", "public", " testnet"]) {
      expect(checkNetworkConfig({ ...testnet, network }, entries)).toEqual([
        `NEXT_PUBLIC_STELLAR_NETWORK is "${network}". Set it to "testnet" or "mainnet".`,
      ]);
    }
  });

  it("refuses a value that is not a URL", () => {
    expect(checkNetworkConfig({ ...testnet, rpcUrl: "soroban-testnet" }, entries)).toEqual([
      'NEXT_PUBLIC_SOROBAN_RPC_URL is not a URL: "soroban-testnet".',
    ]);
  });

  it("permits http only for localhost on testnet", () => {
    const local = "http://localhost:8080";
    const https = "NEXT_PUBLIC_INDEXER_URL must use https. Only a localhost URL on testnet can use http.";
    expect(checkNetworkConfig({ ...testnet, indexerUrl: local }, entries)).toEqual([]);
    expect(checkNetworkConfig({ ...testnet, indexerUrl: "http://127.0.0.1:8080" }, entries)).toEqual([]);
    expect(checkNetworkConfig({ ...testnet, indexerUrl: "http://indexer.example.org" }, entries)).toEqual([https]);
    expect(checkNetworkConfig({ ...mainnet, indexerUrl: local }, entries)).toEqual([https]);
  });

  it("refuses a URL that names the other network", () => {
    expect(checkNetworkConfig({ ...mainnet, rpcUrl: testnet.rpcUrl }, entries)).toEqual([
      "NEXT_PUBLIC_SOROBAN_RPC_URL names testnet, but the network is mainnet.",
    ]);
    expect(
      checkNetworkConfig({ ...testnet, indexerUrl: "https://indexer-mainnet.example.org" }, entries)
    ).toEqual(["NEXT_PUBLIC_INDEXER_URL names mainnet, but the network is testnet."]);
  });

  it("refuses a network with no vault", () => {
    expect(checkNetworkConfig(mainnet, { ...entries, mainnet: { vaults: [] } })).toEqual([
      "The mainnet entry has no vault.",
    ]);
  });

  it("refuses a wrong contract id and a vault id that occurs two times", () => {
    const wrong = `${VAULT.slice(0, -1)}Q`;
    const vaults = [
      { vaultId: "cushion", contractId: VAULT },
      { vaultId: "cushion", contractId: wrong },
    ];
    expect(checkNetworkConfig(testnet, { ...entries, testnet: { vaults } })).toEqual([
      'The testnet entry has two vaults with the id "cushion".',
      `Vault "cushion" on testnet: "${wrong}" is not a contract id.`,
    ]);
  });
});

describe("checkNetworkConfig with a mainnet vault id that is not ready", () => {
  const withMainnetId = (contractId: string) => ({
    ...entries,
    mainnet: { vaults: [{ vaultId: "cushion", contractId }] },
  });

  it("stops while the mainnet vault has no contract id", () => {
    for (const empty of ["", "  "]) {
      expect(checkNetworkConfig(mainnet, withMainnetId(empty))).toEqual([
        'Vault "cushion" on mainnet has no contract id. Set its contractId in src/config/networkConfig.ts to the id of the deployed vault.',
      ]);
    }
  });

  it("stops on a stand-in id", () => {
    const zeros = StrKey.encodeContract(Buffer.alloc(32));
    const ones = StrKey.encodeContract(Buffer.alloc(32, 0xff));
    for (const standIn of [zeros, ones]) {
      expect(checkNetworkConfig(mainnet, withMainnetId(standIn))).toEqual([
        `Vault "cushion" on mainnet: "${standIn}" is a stand-in, not the id of a deployed vault.`,
      ]);
    }
  });

  it("stops on the id of a testnet vault", () => {
    expect(checkNetworkConfig(mainnet, withMainnetId(VAULT))).toEqual([
      `Vault "cushion" on mainnet: "${VAULT}" is the contract id of a testnet vault.`,
    ]);
  });

  it("does not let an empty mainnet id stop a testnet build", () => {
    expect(checkNetworkConfig(testnet, withMainnetId(""))).toEqual([]);
  });
});

describe("isStandInContractId", () => {
  it("is true only for a valid id with one byte value in its hash", () => {
    expect(isStandInContractId(StrKey.encodeContract(Buffer.alloc(32)))).toBe(true);
    expect(isStandInContractId(StrKey.encodeContract(Buffer.alloc(32, 7)))).toBe(true);
    expect(isStandInContractId(VAULT)).toBe(false);
    expect(isStandInContractId(OTHER_VAULT)).toBe(false);
    expect(isStandInContractId("")).toBe(false);
    expect(isStandInContractId(`C${"A".repeat(55)}`)).toBe(false);
  });
});

describe("isContractId", () => {
  it("agrees with the Stellar SDK", () => {
    const samples = [VAULT, "", "C", VAULT.toLowerCase(), `${VAULT}A`, VAULT.slice(1)];
    for (let i = 0; i < 200; i++) {
      const raw = Buffer.from(Array.from({ length: 32 }, (_, j) => (i * 37 + j * 101 + i * j) % 256));
      const contract = StrKey.encodeContract(raw);
      const at = 1 + (i % 55);
      const changed = contract.slice(0, at) + (contract[at] === "A" ? "B" : "A") + contract.slice(at + 1);
      samples.push(contract, changed, StrKey.encodeEd25519PublicKey(raw));
    }
    for (const sample of samples) {
      expect(isContractId(sample), sample).toBe(StrKey.isValidContract(sample));
    }
    expect(isContractId(VAULT)).toBe(true);
  });
});

describe("rpcPassphraseProblem", () => {
  const TESTNET = "Test SDF Network ; September 2015";
  const PUBLIC = "Public Global Stellar Network ; September 2015";

  it("gives no problem for the passphrase of the configuration", () => {
    expect(rpcPassphraseProblem(TESTNET, TESTNET)).toBeNull();
  });

  it("gives a problem for another passphrase", () => {
    expect(rpcPassphraseProblem(TESTNET, PUBLIC)).toBe(
      `The RPC reports the network "${PUBLIC}". The configuration has "${TESTNET}".`
    );
  });

  it("gives no problem when the RPC gave no passphrase", () => {
    for (const reported of [undefined, null, "", 30, {}]) {
      expect(rpcPassphraseProblem(TESTNET, reported)).toBeNull();
    }
  });
});
