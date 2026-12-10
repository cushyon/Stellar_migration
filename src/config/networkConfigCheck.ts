export type StellarNetwork = "testnet" | "mainnet";

export type NetworkConfigValues = {
  /** NEXT_PUBLIC_STELLAR_NETWORK */
  network: string | undefined;
  /** NEXT_PUBLIC_SOROBAN_RPC_URL */
  rpcUrl: string | undefined;
  /** NEXT_PUBLIC_INDEXER_URL */
  indexerUrl: string | undefined;
};

type VaultList = { vaults: readonly { vaultId: string; contractId: string }[] };

export function isStellarNetwork(value: string | undefined): value is StellarNetwork {
  return value === "testnet" || value === "mainnet";
}

/** Fills the testnet defaults. Each default in use gives one warning. Mainnet has no default. */
export function applyTestnetDefaults(
  values: NetworkConfigValues,
  defaults: { rpcUrl: string; indexerUrl: string }
): { values: NetworkConfigValues; warnings: string[] } {
  const warnings: string[] = [];
  let network = values.network?.trim() || undefined;
  let rpcUrl = values.rpcUrl?.trim() || undefined;
  let indexerUrl = values.indexerUrl?.trim() || undefined;
  if (!network) {
    network = "testnet";
    warnings.push("NEXT_PUBLIC_STELLAR_NETWORK is not set. The app uses testnet.");
  }
  if (network === "testnet" && !rpcUrl) {
    rpcUrl = defaults.rpcUrl;
    warnings.push(`NEXT_PUBLIC_SOROBAN_RPC_URL is not set. The app uses ${rpcUrl}.`);
  }
  if (network === "testnet" && !indexerUrl) {
    indexerUrl = defaults.indexerUrl;
    warnings.push(`NEXT_PUBLIC_INDEXER_URL is not set. The app uses ${indexerUrl}.`);
  }
  return { values: { network, rpcUrl, indexerUrl }, warnings };
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** True for a Soroban contract id: version byte, 32-byte hash and CRC16 checksum in base32. */
export function isContractId(value: string): boolean {
  return contractHash(value) !== null;
}

/** True for a valid id whose 32 hash bytes are all the same, as "CAAA...", a stand-in and not a deployed contract. */
export function isStandInContractId(value: string): boolean {
  const hash = contractHash(value);
  return hash !== null && hash.every((byte) => byte === hash[0]);
}

/** The 32 hash bytes of a valid contract id, or null. */
function contractHash(value: string): number[] | null {
  if (!/^C[A-Z2-7]{55}$/.test(value)) return null;
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of value) {
    acc = (acc << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(acc >> bits);
      acc &= (1 << bits) - 1;
    }
  }
  if (bytes[0] !== 2 << 3) return null;
  let crc = 0;
  for (const byte of bytes.slice(0, 33)) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
    }
  }
  return bytes[33] === (crc & 0xff) && bytes[34] === crc >> 8 ? bytes.slice(1, 33) : null;
}

function urlProblems(
  name: string,
  value: string | undefined,
  network: StellarNetwork | null
): string[] {
  if (!value) return [`${name} is not set.`];
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return [`${name} is not a URL: "${value}".`];
  }
  if (!network) return [];
  const problems: string[] = [];
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const localTestnet = url.protocol === "http:" && local && network === "testnet";
  if (url.protocol !== "https:" && !localTestnet) {
    problems.push(`${name} must use https. Only a localhost URL on testnet can use http.`);
  }
  const otherNetwork = network === "mainnet" ? "testnet" : "mainnet";
  if (value.toLowerCase().includes(otherNetwork)) {
    problems.push(`${name} names ${otherNetwork}, but the network is ${network}.`);
  }
  return problems;
}

/** Lists each missing or wrong value. An empty list means that the configuration is valid. */
export function checkNetworkConfig(
  values: NetworkConfigValues,
  entries: Record<StellarNetwork, VaultList>
): string[] {
  const problems: string[] = [];
  const network = isStellarNetwork(values.network) ? values.network : null;
  if (!network) {
    problems.push(
      values.network
        ? `NEXT_PUBLIC_STELLAR_NETWORK is "${values.network}". Set it to "testnet" or "mainnet".`
        : `NEXT_PUBLIC_STELLAR_NETWORK is not set. Set it to "testnet" or "mainnet".`
    );
  }
  problems.push(...urlProblems("NEXT_PUBLIC_SOROBAN_RPC_URL", values.rpcUrl, network));
  problems.push(...urlProblems("NEXT_PUBLIC_INDEXER_URL", values.indexerUrl, network));
  if (!network) return problems;

  const { vaults } = entries[network];
  if (vaults.length === 0) problems.push(`The ${network} entry has no vault.`);
  const otherNetwork = network === "mainnet" ? "testnet" : "mainnet";
  const otherIds = new Set(entries[otherNetwork].vaults.map((v) => v.contractId));
  const seen = new Set<string>();
  for (const vault of vaults) {
    if (seen.has(vault.vaultId)) {
      problems.push(`The ${network} entry has two vaults with the id "${vault.vaultId}".`);
    }
    seen.add(vault.vaultId);
    const where = `Vault "${vault.vaultId}" on ${network}`;
    if (vault.contractId.trim() === "") {
      problems.push(
        `${where} has no contract id. Set its contractId in src/config/networkConfig.ts to the id of the deployed vault.`
      );
    } else if (!isContractId(vault.contractId)) {
      problems.push(`${where}: "${vault.contractId}" is not a contract id.`);
    } else if (isStandInContractId(vault.contractId)) {
      problems.push(`${where}: "${vault.contractId}" is a stand-in, not the id of a deployed vault.`);
    } else if (otherIds.has(vault.contractId)) {
      problems.push(`${where}: "${vault.contractId}" is the contract id of a ${otherNetwork} vault.`);
    }
  }
  return problems;
}

/** A problem only when the RPC reports another passphrase. No answer is not a mismatch. */
export function rpcPassphraseProblem(expected: string, reported: unknown): string | null {
  if (typeof reported !== "string" || reported === "" || reported === expected) return null;
  return `The RPC reports the network "${reported}". The configuration has "${expected}".`;
}
