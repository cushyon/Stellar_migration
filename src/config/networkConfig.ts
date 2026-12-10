import { vaultText } from "../content/customerText";
import {
  applyTestnetDefaults,
  checkNetworkConfig,
  isStellarNetwork,
  type NetworkConfigValues,
  type StellarNetwork,
} from "./networkConfigCheck";

export type StellarAssetConfig = {
  symbol: string;
  decimals: number;
  icon: string;
};

export type StellarVaultConfig = {
  name: string;
  /** URL slug for the dashboard route. */
  vaultId: string;
  /** Onchain Soroban contract id - what the indexer API is keyed on. */
  contractId: string;
  description: string;
  asset: StellarAssetConfig;
  /** Decimals of the share token (`decimals()` of the vault): asset decimals + `decimals_offset`. */
  shareDecimals: number;
  /** Symbol of the safe leg the floor is measured in. */
  safeSymbol: string;
  /** Icon of the safe leg. */
  safeIcon: string;
  /** XLM, in stroops, that the Max of a deposit leaves in the wallet for the network fee. */
  feeAllowanceStroops: number;
};

type NetworkEntry = {
  networkPassphrase: string;
  /** Explorer page of a transaction, without the hash. */
  explorerTxUrl: string;
  /** Explorer page of a contract, without the id. */
  explorerContractUrl: string;
  vaults: StellarVaultConfig[];
};

export type NetworkConfig = NetworkEntry & {
  network: StellarNetwork;
  rpcUrl: string;
  indexerUrl: string;
};

export const NETWORK_ENTRIES: Record<StellarNetwork, NetworkEntry> = {
  testnet: {
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerTxUrl: "https://stellar.expert/explorer/testnet/tx",
    explorerContractUrl: "https://stellar.expert/explorer/testnet/contract",
    vaults: [
      {
        ...vaultText.cushion,
        vaultId: "cushion",
        // Testnet deployment with the STRIDE fixes (2026-11-24): XLM base and risky
        // leg, Soroswap testnet USDC as the safe leg, Reflector oracle, Soroswap adapter.
        contractId: "CAT5JPUQQAM6QBAHVTJX642S5UN3DFS5BGF3INQCNIU4OBEW4Y33FRTP",
        safeSymbol: "USDC",
        safeIcon: "/icons/usdc.svg",
        asset: {
          symbol: "XLM",
          decimals: 7,
          icon: "/icons/xlm.svg",
        },
        shareDecimals: 10,
        // PARAM: fee allowance, set per deployment. The highest network fee seen
        // for a deposit on this vault is 0.58 XLM (2026-12-09).
        feeAllowanceStroops: 10_000_000,
      },
    ],
  },
  mainnet: {
    networkPassphrase: "Public Global Stellar Network ; September 2015",
    explorerTxUrl: "https://stellar.expert/explorer/public/tx",
    explorerContractUrl: "https://stellar.expert/explorer/public/contract",
    vaults: [
      {
        ...vaultText.cushion,
        // The home page and /vaults open /vaults/cushion.
        vaultId: "cushion",
        // Mainnet deployment of 2026-12-10 (release v1.0.0): XLM base and risky leg,
        // Circle USDC as the safe leg, Reflector oracle, Aquarius adapter.
        contractId: "CAWBKLJGJ7LHFHV47D2YLFGSSBVNWV73V5Q5A4WMBPLHBAQCNWQK23ML",
        // The page reads the safe asset of the vault onchain. These two show until that read answers.
        safeSymbol: "USDC",
        safeIcon: "/icons/usdc.svg",
        asset: {
          symbol: "XLM",
          decimals: 7,
          icon: "/icons/xlm.svg",
        },
        // PARAM: share decimals, set per deployment: 7 + decimals_offset of the vault.
        // The page compares it with decimals() of the vault and shows the config error screen on a difference.
        shareDecimals: 10,
        // PARAM: fee allowance, set per deployment. The mainnet inclusion fee was
        // 200 stroops (p99) on 2026-12-10.
        feeAllowanceStroops: 10_000_000,
      },
    ],
  },
};

const TESTNET_DEFAULTS = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  indexerUrl: "http://localhost:8080",
};

export function readNetworkConfig(input: NetworkConfigValues): {
  problems: string[];
  warnings: string[];
  config: NetworkConfig | null;
} {
  const { values, warnings } = applyTestnetDefaults(input, TESTNET_DEFAULTS);
  const problems = checkNetworkConfig(values, NETWORK_ENTRIES);
  const { network, rpcUrl, indexerUrl } = values;
  if (problems.length > 0 || !isStellarNetwork(network) || !rpcUrl || !indexerUrl) {
    return { problems, warnings, config: null };
  }
  return {
    problems,
    warnings,
    config: {
      ...NETWORK_ENTRIES[network],
      network,
      rpcUrl,
      indexerUrl: indexerUrl.replace(/\/$/, ""),
    },
  };
}

// Next.js puts a value in the browser bundle only for a name that is written in full.
const loaded = readNetworkConfig({
  network: process.env.NEXT_PUBLIC_STELLAR_NETWORK,
  rpcUrl: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL,
  indexerUrl: process.env.NEXT_PUBLIC_INDEXER_URL,
});

export const networkConfigProblems = loaded.problems;
export const networkConfigWarnings = loaded.warnings;
export const stellarNetwork = loaded.config?.network ?? null;

export function getNetworkConfig(): NetworkConfig {
  if (!loaded.config) {
    throw new Error(`Network configuration problems:\n${networkConfigProblems.join("\n")}`);
  }
  return loaded.config;
}

/** The explorer page of a transaction, on the network of the build. */
export function explorerTxUrl(hash: string): string {
  return `${getNetworkConfig().explorerTxUrl}/${hash}`;
}

/** The explorer page of a contract, on the network of the build. */
export function explorerContractUrl(contractId: string): string {
  return `${getNetworkConfig().explorerContractUrl}/${contractId}`;
}

export function getStellarVaultConfig(vaultId: string): StellarVaultConfig | undefined {
  return getNetworkConfig().vaults.find((v) => v.vaultId === vaultId);
}
