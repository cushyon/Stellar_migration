import type { PrismaClient } from "@prisma/client";
import { Address, Contract, xdr } from "@stellar/stellar-sdk";
import type { Alert } from "./alerts.js";
import type { StepResult } from "./cycle.js";

// Read only. The keeper does not stop on any of these alerts.

export type ContractRole = "vault" | "adapter" | "pool";

/// What the chain says about one contract. A null live-until ledger: the entry is not found
/// (archived, or no such contract). A null hash with an instance: the contract is not a wasm.
export interface ContractState {
  instanceLiveUntil: number | null;
  /// For a code by reference (CAP-85), the hash that the owner entry of the tag gives at this read.
  wasmHash: string | null;
  codeLiveUntil: number | null;
  /// "owner <id>, tag <tag>" for a code by reference. The owner can change the code of each contract
  /// with this tag in one write, with no change to the instance entry.
  codeRef?: string;
}

export interface WatchReads {
  /// The XLM balance of an account in stroops, or null when the account does not exist.
  accountBalance(address: string): Promise<bigint | null>;
  contracts(ids: string[]): Promise<{ latestLedger: number; states: Map<string, ContractState> }>;
  /// The pool of an adapter (`pool()` of the Aquarius adapter), or null when the adapter has no such read.
  adapterPool(adapter: string): Promise<string | null>;
}

export interface WatchSettings {
  vault: string;
  adapters: string[];
  /// PARAM: risk parameter, set per deployment. No value: the check is off (testnet only).
  operatorMinStroops?: number;
  operator?: string;
  ttlMinLedgers?: number;
  vaultWasmHash?: string;
}

export function instanceKey(contractId: string): xdr.LedgerKey {
  return new Contract(contractId).getFootprint();
}

export function codeKey(wasmHash: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: new Uint8Array(Buffer.from(wasmHash, "hex")) }));
}

/// The executable of a contract instance entry: a wasm hash, a reference to resolve, or none (a
/// Stellar asset contract, or not an instance).
export function executableOf(
  data: xdr.LedgerEntryData
): { hash: string } | { ref: xdr.ContractExecutableExternalRef; label: string } | null {
  if (data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") return null;
  const executable = data.contractData.val.instance.executable;
  if (executable.type === "contractExecutableWasm") return { hash: Buffer.from(executable.wasmHash.value).toString("hex") };
  if (executable.type === "contractExecutableExternalRef") {
    const ref = executable.externalRef;
    const owner = Address.fromScAddress(ref.executableOwner).toString();
    return { ref, label: `owner ${owner}, tag ${Buffer.from(ref.tag.bytes).toString()}` };
  }
  return null;
}

const short = (id: string) => `${id.slice(0, 6)}...${id.slice(-4)}`;
const xlm = (stroops: bigint) => `${stroops / 10_000_000n}.${(stroops % 10_000_000n).toString().padStart(7, "0")} XLM`;

/// The entries under the TTL threshold, with their remaining ledgers (null: not found).
export function lowTtl(
  states: Map<string, ContractState>,
  watched: { id: string; role: ContractRole }[],
  latestLedger: number,
  minLedgers: number
): { label: string; left: number | null }[] {
  const low: { label: string; left: number | null }[] = [];
  for (const { id, role } of watched) {
    const state = states.get(id);
    const entries: [string, number | null][] = [[`${role} ${short(id)} instance`, state?.instanceLiveUntil ?? null]];
    if (state?.wasmHash) entries.push([`${role} ${short(id)} code`, state.codeLiveUntil]);
    for (const [label, liveUntil] of entries) {
      const left = liveUntil === null ? null : liveUntil - latestLedger;
      if (left === null || left < minLedgers) low.push({ label, left });
    }
  }
  return low;
}

/// The alerts of one watch from its reads. `newHashes` are the first hashes to store.
export function watchAlerts(input: {
  settings: WatchSettings;
  operatorBalance: bigint | null | undefined;
  latestLedger: number;
  states: Map<string, ContractState>;
  pools: string[];
  stored: Map<string, string>;
}): { alerts: Alert[]; evaluated: string[]; newHashes: { id: string; role: "adapter" | "pool"; hash: string }[] } {
  const { settings, states, latestLedger } = input;
  const alerts: Alert[] = [];
  const evaluated = ["contract_code_changed"];

  if (settings.operatorMinStroops !== undefined && settings.operator) {
    evaluated.push("operator_balance_low");
    const balance = input.operatorBalance ?? null;
    const min = BigInt(settings.operatorMinStroops);
    if (balance === null) {
      alerts.push({ key: "operator_balance_low", message: `the operator account ${settings.operator} is not found onchain` });
    } else if (balance < min) {
      alerts.push({
        key: "operator_balance_low",
        message: `the operator account ${short(settings.operator)} holds ${xlm(balance)}, under the threshold of ${xlm(min)}. The keeper and the TTL keep-alive pay their fees from it.`,
      });
    }
  }

  if (settings.ttlMinLedgers !== undefined) {
    evaluated.push("ttl_low");
    const watched = [{ id: settings.vault, role: "vault" as const }, ...settings.adapters.map((id) => ({ id, role: "adapter" as const }))];
    const low = lowTtl(states, watched, latestLedger, settings.ttlMinLedgers);
    if (low.length > 0) {
      const list = low.map((e) => (e.left === null ? `${e.label}: not found (archived?)` : `${e.label}: ${e.left} ledgers left`)).join("; ");
      alerts.push({ key: "ttl_low", message: `TTL under ${settings.ttlMinLedgers} ledgers at ledger ${latestLedger}: ${list}` });
    }
  }

  if (settings.vaultWasmHash !== undefined) {
    evaluated.push("vault_code_changed");
    const now = states.get(settings.vault)?.wasmHash ?? null;
    if (now !== settings.vaultWasmHash) {
      alerts.push({
        key: "vault_code_changed",
        message: `the vault ${short(settings.vault)} runs the wasm hash ${now ?? "none (not found)"}, not VAULT_WASM_HASH ${settings.vaultWasmHash}. The keeper does not stop.`,
      });
    }
  }

  const changed: string[] = [];
  const newHashes: { id: string; role: "adapter" | "pool"; hash: string }[] = [];
  const codes = [...settings.adapters.map((id) => ({ id, role: "adapter" as const })), ...input.pools.map((id) => ({ id, role: "pool" as const }))];
  for (const { id, role } of codes) {
    const now = states.get(id)?.wasmHash ?? null;
    const first = input.stored.get(id);
    if (first === undefined) {
      if (now) newHashes.push({ id, role, hash: now });
    } else if (now !== first) {
      const ref = states.get(id)?.codeRef;
      changed.push(`${role} ${id}${ref ? ` (code by reference: ${ref})` : ""}: ${first} at the first read, now ${now ?? "none (not found)"}`);
    }
  }
  if (changed.length > 0) {
    alerts.push({
      key: "contract_code_changed",
      message: `the code of a contract that the vault trades through changed: ${changed.join("; ")}. To accept the new code, delete its row in watched_code.`,
    });
  }
  return { alerts, evaluated, newHashes };
}

/// One watch: the reads, the first hashes, and the alerts. A read that fails makes the step fail.
export async function runChainWatch(
  db: PrismaClient,
  reads: WatchReads,
  settings: WatchSettings,
  pools: Map<string, string | null>
): Promise<StepResult> {
  for (const adapter of settings.adapters) {
    if (!pools.has(adapter)) pools.set(adapter, await reads.adapterPool(adapter));
  }
  const poolIds = [...new Set([...pools.values()].filter((p): p is string => p !== null))];
  const ids = [...new Set([settings.vault, ...settings.adapters, ...poolIds])];
  const { latestLedger, states } = await reads.contracts(ids);
  const operatorBalance =
    settings.operatorMinStroops !== undefined && settings.operator ? await reads.accountBalance(settings.operator) : undefined;
  const stored = new Map(
    (await db.watchedCode.findMany({ where: { contractId: { in: ids } } })).map((row) => [row.contractId, row.wasmHash])
  );
  const result = watchAlerts({ settings, operatorBalance, latestLedger, states, pools: poolIds, stored });
  if (result.newHashes.length > 0) {
    await db.watchedCode.createMany({
      data: result.newHashes.map((h) => ({ contractId: h.id, role: h.role, wasmHash: h.hash, firstLedger: latestLedger })),
      skipDuplicates: true,
    });
  }
  return { alerts: result.alerts, evaluated: result.evaluated };
}
