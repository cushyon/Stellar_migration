import { Networks, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { NETWORK_ENTRIES, readNetworkConfig } from "./networkConfig";

describe("NETWORK_ENTRIES", () => {
  it("has the network passphrases of the Stellar SDK", () => {
    expect(NETWORK_ENTRIES.testnet.networkPassphrase).toBe(Networks.TESTNET);
    expect(NETWORK_ENTRIES.mainnet.networkPassphrase).toBe(Networks.PUBLIC);
  });

  it("has valid contract ids", () => {
    for (const entry of Object.values(NETWORK_ENTRIES)) {
      for (const vault of entry.vaults) {
        expect(StrKey.isValidContract(vault.contractId), vault.vaultId).toBe(true);
      }
    }
  });
});

describe("readNetworkConfig", () => {
  it("gives the testnet configuration", () => {
    const { problems, config } = readNetworkConfig({
      network: "testnet",
      rpcUrl: "https://soroban-testnet.stellar.org",
      indexerUrl: "https://indexer.example.org/",
    });
    expect(problems).toEqual([]);
    expect(config).toMatchObject({
      network: "testnet",
      networkPassphrase: Networks.TESTNET,
      rpcUrl: "https://soroban-testnet.stellar.org",
      indexerUrl: "https://indexer.example.org",
    });
    expect(config?.vaults.map((v) => v.vaultId)).toEqual(["cushion"]);
  });

  it("gives no configuration when a value is wrong", () => {
    const { problems, config } = readNetworkConfig({
      network: "foo",
      rpcUrl: "https://soroban-testnet.stellar.org",
      indexerUrl: "https://indexer.example.org",
    });
    expect(problems).toHaveLength(1);
    expect(config).toBeNull();
  });
});

describe("readNetworkConfig with values that are not set", () => {
  const INDEXER = "https://indexer.example.org";
  const TESTNET_RPC = "https://soroban-testnet.stellar.org";

  it("uses testnet and gives a warning when the network is not set", () => {
    const { problems, warnings, config } = readNetworkConfig({
      network: undefined,
      rpcUrl: TESTNET_RPC,
      indexerUrl: INDEXER,
    });
    expect(problems).toEqual([]);
    expect(warnings).toEqual(["NEXT_PUBLIC_STELLAR_NETWORK is not set. The app uses testnet."]);
    expect(config?.network).toBe("testnet");
    expect(config?.networkPassphrase).toBe(Networks.TESTNET);
  });

  it("uses each testnet default and gives one warning for each", () => {
    const { problems, warnings, config } = readNetworkConfig({
      network: "testnet",
      rpcUrl: undefined,
      indexerUrl: undefined,
    });
    expect(problems).toEqual([]);
    expect(warnings).toEqual([
      `NEXT_PUBLIC_SOROBAN_RPC_URL is not set. The app uses ${TESTNET_RPC}.`,
      "NEXT_PUBLIC_INDEXER_URL is not set. The app uses http://localhost:8080.",
    ]);
    expect(config).toMatchObject({ rpcUrl: TESTNET_RPC, indexerUrl: "http://localhost:8080" });
  });

  it("gives three warnings and the testnet configuration when no value is set", () => {
    for (const empty of [undefined, "", "  "]) {
      const { problems, warnings, config } = readNetworkConfig({
        network: empty,
        rpcUrl: empty,
        indexerUrl: empty,
      });
      expect(problems).toEqual([]);
      expect(warnings).toHaveLength(3);
      expect(config).toMatchObject({ network: "testnet", rpcUrl: TESTNET_RPC });
    }
  });

  it("gives no warning when each value is set", () => {
    const { warnings } = readNetworkConfig({
      network: "testnet",
      rpcUrl: TESTNET_RPC,
      indexerUrl: INDEXER,
    });
    expect(warnings).toEqual([]);
  });

  it("has no default on mainnet", () => {
    const { problems, warnings, config } = readNetworkConfig({
      network: "mainnet",
      rpcUrl: undefined,
      indexerUrl: undefined,
    });
    expect(problems).toContain("NEXT_PUBLIC_SOROBAN_RPC_URL is not set.");
    expect(problems).toContain("NEXT_PUBLIC_INDEXER_URL is not set.");
    expect(warnings).toEqual([]);
    expect(config).toBeNull();
  });

  it("refuses a network value that is not testnet or mainnet, with no default", () => {
    const { problems, warnings, config } = readNetworkConfig({
      network: "Mainnet",
      rpcUrl: undefined,
      indexerUrl: undefined,
    });
    expect(problems[0]).toBe(
      'NEXT_PUBLIC_STELLAR_NETWORK is "Mainnet". Set it to "testnet" or "mainnet".'
    );
    expect(problems).toHaveLength(3);
    expect(warnings).toEqual([]);
    expect(config).toBeNull();
  });
});
