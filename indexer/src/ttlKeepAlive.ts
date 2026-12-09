import { Prisma, type PrismaClient } from "@prisma/client";
import type { Alert } from "./alerts.js";
import { errorSummary, type StepResult } from "./cycle.js";

// The row is written before the send. Each send follows a new TTL read in the same cycle.

export type LogLine = { info: (m: string) => void; warn: (m: string) => void };

export interface VaultTtl {
  latestLedger: number;
  /// Null when the entry is not found (archived): an extension cannot reach it, it needs a restore.
  instanceLiveUntil: number | null;
  wasmHash: string | null;
  codeLiveUntil: number | null;
}

export type TxResult =
  | { status: "success"; ledger: number }
  | { status: "failed"; ledger: number }
  /// Times in unix seconds.
  | { status: "not_found"; latestCloseTime: number; oldestLedger: number };

export interface KeepAliveReads {
  vaultTtl(vault: string): Promise<VaultTtl>;
  result(hash: string): Promise<TxResult>;
  /// The network maximum of a TTL (`maxEntryTtl` of the state archival settings).
  maxEntryTtl(): Promise<number>;
}

export interface PreparedExtension {
  hash: string;
  /// Unix seconds: the end of the time bounds.
  validUntil: number;
  fee: bigint;
  send(): Promise<{ status: string }>;
}

export interface KeepAliveSender {
  /// Build, simulate and sign the extension. Nothing is sent.
  prepare(vault: string, wasmHash: string, extendTo: number): Promise<PreparedExtension>;
}

export interface KeepAliveSettings {
  vault: string;
  /// PARAM: risk parameter, set per deployment.
  belowLedgers: number;
  /// PARAM: risk parameter, set per deployment.
  extendTo: number;
  /// PARAM: risk parameter, set per deployment.
  maxFeeStroops: bigint;
}

export interface ExtensionRow {
  id: number;
  status: string;
  instanceLiveUntil: number;
  codeLiveUntil: number;
  txHash: string;
  resolution: string | null;
}

export type KeepAliveDecision =
  | { action: "none"; left: number }
  | { action: "archived"; note: string }
  | { action: "wait"; row: ExtensionRow }
  | { action: "blocked"; row: ExtensionRow }
  | { action: "send"; left: number };

/// The decision from a new read and the recent rows (newest first).
export function keepAliveDecision(ttl: VaultTtl, belowLedgers: number, rows: readonly ExtensionRow[]): KeepAliveDecision {
  if (ttl.instanceLiveUntil === null || ttl.wasmHash === null || ttl.codeLiveUntil === null) {
    const note =
      ttl.instanceLiveUntil === null
        ? "the instance entry of the vault is not found"
        : ttl.wasmHash === null
          ? "the vault is not a wasm contract"
          : "the code entry of the vault is not found";
    return { action: "archived", note };
  }
  const left = Math.min(ttl.instanceLiveUntil, ttl.codeLiveUntil) - ttl.latestLedger;
  if (left >= belowLedgers) return { action: "none", left };
  const open = rows.find((row) => row.status === "sending");
  if (open) return { action: "wait", row: open };
  const last = rows[0];
  if (
    last?.status === "failed" &&
    last.resolution === null &&
    last.instanceLiveUntil === ttl.instanceLiveUntil &&
    last.codeLiveUntil === ttl.codeLiveUntil
  ) {
    return { action: "blocked", row: last };
  }
  return { action: "send", left };
}

/// The status of a sent row from the chain, or null while it can still reach a ledger.
/// Not found after the time bounds: `expired` when the RPC server has each ledger from the read, else `unknown`.
/// Neither blocks a new try: the next read of the TTL says if the extension is in the ledger.
export function rowResult(
  row: { validUntil: Date; readLedger: number },
  result: TxResult
): { status: "success" | "failed" | "expired" | "unknown"; ledger: number | null } | null {
  if (result.status === "success" || result.status === "failed") return { status: result.status, ledger: result.ledger };
  if (result.latestCloseTime <= Math.floor(row.validUntil.getTime() / 1000)) return null;
  return { status: result.oldestLedger <= row.readLedger ? "expired" : "unknown", ledger: null };
}

const KEY = "ttl_keep_alive";

/// One run of the keep-alive in the cycle.
export async function runKeepAlive(
  db: PrismaClient,
  reads: KeepAliveReads,
  sender: KeepAliveSender,
  settings: KeepAliveSettings,
  log: LogLine
): Promise<StepResult> {
  const vault = settings.vault;
  const alert = (message: string): StepResult => ({ alerts: [{ key: KEY, message }] as Alert[], evaluated: [KEY] });

  for (const row of await db.ttlExtension.findMany({ where: { contractId: vault, status: "sending" } })) {
    const result = rowResult(row, await reads.result(row.txHash));
    if (!result) continue;
    await db.ttlExtension.update({
      where: { id: row.id },
      data: { status: result.status, ledger: result.ledger, resolvedAt: new Date() },
    });
    const line = `[ttl] extension ${row.id} (tx ${row.txHash}) is ${result.status}${result.ledger ? ` at ledger ${result.ledger}` : ""}`;
    if (result.status === "success") log.info(line);
    else log.warn(line);
  }

  const ttl = await reads.vaultTtl(vault);
  const rows = await db.ttlExtension.findMany({ where: { contractId: vault }, orderBy: { id: "desc" }, take: 5 });
  const decision = keepAliveDecision(ttl, settings.belowLedgers, rows);
  if (decision.action === "none") return { evaluated: [KEY] };
  if (decision.action === "archived") return alert(`${decision.note}. An extension cannot reach it; it needs a restore.`);
  if (decision.action === "wait") return { evaluated: [KEY] };
  if (decision.action === "blocked") {
    return alert(
      `the extension ${decision.row.id} (tx ${decision.row.txHash}) failed onchain, and the TTL of the vault did not change since. ` +
        "No new try until a person writes a resolution on that row of ttl_extension."
    );
  }

  const max = await reads.maxEntryTtl();
  if (settings.extendTo > max - 1) {
    return alert(`TTL_EXTEND_TO_LEDGERS (${settings.extendTo}) is over the network maximum of ${max - 1} ledgers. Nothing is sent.`);
  }
  const prepared = await sender.prepare(vault, ttl.wasmHash!, settings.extendTo);
  if (prepared.fee > settings.maxFeeStroops) {
    return alert(
      `the extension of the vault costs ${prepared.fee} stroops, over TTL_EXTEND_MAX_FEE_STROOPS (${settings.maxFeeStroops}). ` +
        `Nothing is sent. ${decision.left} ledgers are left.`
    );
  }
  const row = await db.ttlExtension.create({
    data: {
      contractId: vault,
      wasmHash: ttl.wasmHash!,
      instanceLiveUntil: ttl.instanceLiveUntil!,
      codeLiveUntil: ttl.codeLiveUntil!,
      readLedger: ttl.latestLedger,
      extendTo: settings.extendTo,
      feeStroops: new Prisma.Decimal(prepared.fee.toString()),
      txHash: prepared.hash,
      status: "sending",
      validUntil: new Date(prepared.validUntil * 1000),
    },
  });
  log.info(
    `[ttl] ${decision.left} ledgers left: extension ${row.id} of the vault instance and of the code ${ttl.wasmHash} to ${settings.extendTo} ledgers, ` +
      `fee ${prepared.fee} stroops, tx ${prepared.hash}`
  );
  try {
    const sent = await prepared.send();
    if (sent.status === "ERROR") log.warn(`[ttl] the RPC server refused extension ${row.id}; the row waits for the end of its time bounds`);
  } catch (e) {
    await db.ttlExtension.update({ where: { id: row.id }, data: { detail: `send: ${errorSummary(e)}` } });
    log.warn(`[ttl] extension ${row.id}: the send gave no answer; the next cycle reads the result by its hash`);
  }
  return { evaluated: [KEY] };
}
