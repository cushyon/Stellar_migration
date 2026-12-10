import { Asset, Networks, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { NETWORK_ENTRIES, readNetworkConfig } from "./networkConfig";

describe("NETWORK_ENTRIES", () => {
  it("has the network passphrases of the Stellar SDK", () => {
    expect(NETWORK_ENTRIES.testnet.networkPassphrase).toBe(Networks.TESTNET);
    expect(NETWORK_ENTRIES.mainnet.networkPassphrase).toBe(Networks.PUBLIC);
  });

  it("has valid contract ids, or no id yet for the mainnet vault", () => {
    for (const [network, entry] of Object.entries(NETWORK_ENTRIES)) {
      for (const vault of entry.vaults) {
        if (network === "mainnet" && vault.contractId === "") continue;
        expect(StrKey.isValidContract(vault.contractId), vault.vaultId).toBe(true);
      }
    }
  });

  it("has a mainnet vault at the slug of the home page, with XLM as its asset", () => {
    const [vault] = NETWORK_ENTRIES.mainnet.vaults;
    expect(NETWORK_ENTRIES.mainnet.vaults).toHaveLength(1);
    expect(vault).toMatchObject({ vaultId: "cushion", asset: { symbol: "XLM", decimals: 7 } });
    // The XLM asset contract on mainnet, read onchain on 2026-12-10.
    expect(Asset.native().contractId(NETWORK_ENTRIES.mainnet.networkPassphrase)).toBe(
      "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA"
    );
  });

  it("has explorer links of the network", () => {
    expect(NETWORK_ENTRIES.mainnet.explorerTxUrl).toBe("https://stellar.expert/explorer/public/tx");
    expect(NETWORK_ENTRIES.mainnet.explorerContractUrl).toBe("https://stellar.expert/explorer/public/contract");
    expect(NETWORK_ENTRIES.testnet.explorerTxUrl).toBe("https://stellar.expert/explorer/testnet/tx");
    expect(NETWORK_ENTRIES.testnet.explorerContractUrl).toBe("https://stellar.expert/explorer/testnet/contract");
  });
});

describe("readNetworkConfig on mainnet", () => {
  const values = {
    network: "mainnet",
    rpcUrl: "https://rpc.example.org",
    indexerUrl: "https://indexer.example.org",
  };

  it("stops while the mainnet vault has no contract id, and else gives the mainnet configuration", () => {
    const { problems, config } = readNetworkConfig(values);
    if (NETWORK_ENTRIES.mainnet.vaults[0].contractId === "") {
      expect(problems).toEqual([
        'Vault "cushion" on mainnet has no contract id. Set its contractId in src/config/networkConfig.ts to the id of the deployed vault.',
      ]);
      expect(config).toBeNull();
    } else {
      expect(problems).toEqual([]);
      expect(config).toMatchObject({ network: "mainnet", networkPassphrase: Networks.PUBLIC });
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
